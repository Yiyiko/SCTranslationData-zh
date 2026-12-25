import {
  buildFallbackUrls,
  CATALOG_GROUPS,
  createEmptyAnnounceCatalogStore,
  createEmptyAnnounceSearchIndexStore,
  createEmptyOverrideStore,
  guessContentType,
  isLikelyInvalidAssetPayload,
  isValidBearerToken,
  mergeAnnounceCatalogEntries,
  mergeAnnounceSearchIndex,
  mergeCatalogResponses,
  parseByteRange,
  sanitizeAssetPath,
  upsertOverrideEntry,
  type AnnounceCatalogEntry,
  type AnnounceCatalogStore,
  type AnnounceSearchIndexStore,
  type CatalogGroupKey,
  type CatalogOverrideStore,
  type ScvCatalogResponse,
  type ScvEntry,
} from './core';

export interface R2HttpMetadataLike {
  contentType?: string;
}

export interface R2ObjectLike {
  size: number;
  httpMetadata?: R2HttpMetadataLike;
  customMetadata?: Record<string, string>;
  httpEtag?: string;
  uploaded?: Date;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ListedObjectLike extends R2ObjectLike {
  key: string;
}

export interface R2ListResultLike {
  objects: R2ListedObjectLike[];
  truncated: boolean;
  cursor?: string;
  delimitedPrefixes?: string[];
}

export interface R2BucketLike {
  head(key: string): Promise<R2ObjectLike | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string | ReadableStream<Uint8Array>,
    options?: {
      httpMetadata?: R2HttpMetadataLike;
      customMetadata?: Record<string, string>;
    },
  ): Promise<R2ObjectLike | null>;
  list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
    delimiter?: string;
  }): Promise<R2ListResultLike>;
}

export interface GatewayEnv {
  ASSETS_BUCKET: R2BucketLike;
  ADMIN_TOKEN?: string;
  ALLOW_FALLBACK_ARCHIVE?: string;
  FALLBACK_CUSTOM_BASE?: string;
  FALLBACK_CACHE_BASE?: string;
  FALLBACK_CATALOG_URL?: string;
  MAX_UPLOAD_BYTES?: string;
  CATALOG_CACHE_TTL_SEC?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

const OVERRIDES_KEY = 'meta/catalog-overrides.json';
const BASE_CATALOG_KEY = 'meta/catalog-base.json';
const ANNOUNCES_CATALOG_KEY = 'meta/announces-catalog.json';
const ANNOUNCES_SEARCH_KEY = 'meta/announces-search.json';
const WHISPER_ASSET_PREFIX = 'assets/sounds/voice/whisper/';
const WHISPER_META_PREFIX = 'meta/whisper/';
const WHISPER_AUDIO_EXT_RE = /\.(?:m4a|mp3|ogg|wav)$/i;
const SUPPORT_IDOL_ID_RE = /^\d{6,12}$/;
const DEFAULT_MAX_UPLOAD_BYTES = 90 * 1024 * 1024;
const DEFAULT_CATALOG_TTL_SEC = 1800;

function corsHeaders(extra: Record<string, string> = {}): Headers {
  const h = new Headers(extra);
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Allow-Methods', 'GET, HEAD, PUT, POST, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, Cache-Control, Accept');
  h.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, X-Asset-Source, X-Catalog-Source');
  h.set('Accept-Ranges', 'bytes');
  return h;
}

function jsonResponse(payload: unknown, status = 200, extra: Record<string, string> = {}): Response {
  const h = corsHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    ...extra,
  });
  return new Response(JSON.stringify(payload), { status, headers: h });
}

function errorResponse(status: number, message: string): Response {
  return jsonResponse({ ok: false, error: message }, status);
}

function isFallbackEnabled(env: GatewayEnv): boolean {
  return (env.ALLOW_FALLBACK_ARCHIVE ?? 'true').toLowerCase() !== 'false';
}

function maxUploadBytes(env: GatewayEnv): number {
  const n = Number.parseInt(env.MAX_UPLOAD_BYTES ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_UPLOAD_BYTES;
}

function catalogTtlMs(env: GatewayEnv): number {
  const sec = Number.parseInt(env.CATALOG_CACHE_TTL_SEC ?? '', 10);
  return (Number.isFinite(sec) && sec > 0 ? sec : DEFAULT_CATALOG_TTL_SEC) * 1000;
}

async function readOverrides(bucket: R2BucketLike): Promise<CatalogOverrideStore> {
  const obj = await bucket.get(OVERRIDES_KEY);
  if (!obj) return createEmptyOverrideStore();
  try {
    const parsed = JSON.parse(await obj.text()) as Partial<CatalogOverrideStore>;
    return {
      version: parsed.version ?? 1,
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
      produceIdolEvents: Array.isArray(parsed.produceIdolEvents) ? parsed.produceIdolEvents : [],
      supportIdolEvents: Array.isArray(parsed.supportIdolEvents) ? parsed.supportIdolEvents : [],
      gameEvents: Array.isArray(parsed.gameEvents) ? parsed.gameEvents : [],
      specialEvents: Array.isArray(parsed.specialEvents) ? parsed.specialEvents : [],
      characterEvents: Array.isArray(parsed.characterEvents) ? parsed.characterEvents : [],
    };
  } catch {
    return createEmptyOverrideStore();
  }
}

async function refreshBaseCatalogToR2(env: GatewayEnv): Promise<ScvCatalogResponse | null> {
  const url = (env.FALLBACK_CATALOG_URL ?? '').trim();
  if (!url) return null;
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'SC-Asset-Gateway/1.0 (+https://assets.283-studio.org)' },
    });
    if (!resp.ok) return null;
    const text = await resp.text();
    const parsed = JSON.parse(text) as ScvCatalogResponse;
    if (!parsed || typeof parsed !== 'object') return null;
    await env.ASSETS_BUCKET.put(BASE_CATALOG_KEY, text, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      customMetadata: { syncedAt: new Date().toISOString() },
    });
    return parsed;
  } catch {
    return null;
  }
}

async function handleGetCatalog(
  env: GatewayEnv,
  ctx: ExecutionContextLike,
): Promise<Response> {
  const [overrides, cachedBaseObj] = await Promise.all([
    readOverrides(env.ASSETS_BUCKET),
    env.ASSETS_BUCKET.get(BASE_CATALOG_KEY),
  ]);

  let baseCatalog: ScvCatalogResponse | null = null;
  let source = 'r2-overrides-only';

  if (cachedBaseObj) {
    try {
      baseCatalog = JSON.parse(await cachedBaseObj.text()) as ScvCatalogResponse;
      source = 'r2-cached';
      const syncedAtMs = Date.parse(cachedBaseObj.customMetadata?.syncedAt ?? '');
      const isStale = !Number.isFinite(syncedAtMs) || Date.now() - syncedAtMs > catalogTtlMs(env);
      if (isStale && isFallbackEnabled(env)) {
        ctx.waitUntil(refreshBaseCatalogToR2(env));
      }
    } catch {
      baseCatalog = null;
    }
  }

  if (!baseCatalog && isFallbackEnabled(env)) {
    baseCatalog = await refreshBaseCatalogToR2(env);
    if (baseCatalog) source = 'fallback-refreshed';
  }

  const merged = mergeCatalogResponses(baseCatalog, overrides);
  return jsonResponse(merged, 200, {
    'Cache-Control': 'public, max-age=300',
    'X-Catalog-Source': source,
  });
}

async function handleAssetRead(
  req: Request,
  relPath: string,
  env: GatewayEnv,
  ctx: ExecutionContextLike,
): Promise<Response> {
  const key = `assets/${relPath}`;
  const isHead = req.method === 'HEAD';
  const rangeHeader = req.headers.get('Range');
  const isNoticeAsset = relPath.startsWith('announces/');
  const isNoticeHtml = isNoticeAsset && /\.html?$/i.test(relPath);
  const cacheControl =
    relPath.startsWith('json/') || isNoticeHtml || (isNoticeAsset && relPath.endsWith('.json'))
      ? 'public, max-age=300'
      : 'public, max-age=604800';
  const extraSecurityHeaders: Record<string, string> = isNoticeHtml
    ? {
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
      }
    : {};

  // 1. Try R2 directly first
  if (isHead) {
    const headObj = await env.ASSETS_BUCKET.head(key);
    if (headObj) {
      const h = corsHeaders({
        'Content-Type': headObj.httpMetadata?.contentType || guessContentType(relPath),
        'Content-Length': String(headObj.size),
        'Cache-Control': cacheControl,
        'X-Asset-Source': 'r2-hit',
        ...extraSecurityHeaders,
      });
      return new Response(null, { status: 200, headers: h });
    }
  } else {
    if (rangeHeader) {
      const meta = await env.ASSETS_BUCKET.head(key);
      if (meta) {
        const parsedRange = parseByteRange(rangeHeader, meta.size);
        if (parsedRange) {
          const length = parsedRange.end - parsedRange.start + 1;
          const rangedObj = await env.ASSETS_BUCKET.get(key, {
            range: { offset: parsedRange.start, length },
          });
          if (rangedObj) {
            const h = corsHeaders({
              'Content-Type': rangedObj.httpMetadata?.contentType || guessContentType(relPath),
              'Content-Length': String(length),
              'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${meta.size}`,
              'Cache-Control': cacheControl,
              'X-Asset-Source': 'r2-hit',
              ...extraSecurityHeaders,
            });
            return new Response(rangedObj.body, { status: 206, headers: h });
          }
        }
      }
    }

    const obj = await env.ASSETS_BUCKET.get(key);
    if (obj) {
      const h = corsHeaders({
        'Content-Type': obj.httpMetadata?.contentType || guessContentType(relPath),
        'Content-Length': String(obj.size),
        'Cache-Control': cacheControl,
        'X-Asset-Source': 'r2-hit',
        ...extraSecurityHeaders,
      });
      return new Response(obj.body, { status: 200, headers: h });
    }
  }

  // 2. Notice archives live strictly in R2 — never fall back to sc-viewer.top
  if (isNoticeAsset || !isFallbackEnabled(env)) {
    return errorResponse(404, 'Asset not found in R2');
  }

  const fallbackUrls = buildFallbackUrls(
    relPath,
    env.FALLBACK_CUSTOM_BASE ?? '',
    env.FALLBACK_CACHE_BASE ?? '',
  );
  const limit = maxUploadBytes(env);

  for (const remoteUrl of fallbackUrls) {
    try {
      const resp = await fetch(remoteUrl, {
        headers: { 'User-Agent': 'SC-Asset-Gateway/1.0 (+https://assets.283-studio.org)' },
      });
      if (!resp.ok || resp.status !== 200) continue;

      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.byteLength === 0 || bytes.byteLength > limit) continue;

      const upstreamCt = resp.headers.get('Content-Type');
      if (isLikelyInvalidAssetPayload(relPath, upstreamCt, bytes)) continue;

      const finalCt =
        upstreamCt && !upstreamCt.toLowerCase().includes('octet-stream')
          ? upstreamCt
          : guessContentType(relPath);

      // Permanently archive into R2 in the background so future requests are served 100% locally from R2
      ctx.waitUntil(
        env.ASSETS_BUCKET.put(key, bytes.slice(), {
          httpMetadata: { contentType: finalCt },
          customMetadata: {
            source: 'fallback-archive',
            origin: remoteUrl,
            archivedAt: new Date().toISOString(),
          },
        }),
      );

      if (isHead) {
        const h = corsHeaders({
          'Content-Type': finalCt,
          'Content-Length': String(bytes.byteLength),
          'Cache-Control': cacheControl,
          'X-Asset-Source': 'fallback-archived',
        });
        return new Response(null, { status: 200, headers: h });
      }

      const parsedRange = parseByteRange(rangeHeader, bytes.byteLength);
      if (parsedRange) {
        const slice = bytes.subarray(parsedRange.start, parsedRange.end + 1);
        const h = corsHeaders({
          'Content-Type': finalCt,
          'Content-Length': String(slice.byteLength),
          'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${bytes.byteLength}`,
          'Cache-Control': cacheControl,
          'X-Asset-Source': 'fallback-archived',
        });
        return new Response(slice, { status: 206, headers: h });
      }

      const h = corsHeaders({
        'Content-Type': finalCt,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': cacheControl,
        'X-Asset-Source': 'fallback-archived',
      });
      return new Response(bytes, { status: 200, headers: h });
    } catch {
      // Try next fallback candidate
    }
  }

  return errorResponse(404, `Asset not found: ${relPath}`);
}

async function handleAdminUpload(
  req: Request,
  relPath: string,
  env: GatewayEnv,
): Promise<Response> {
  if (!isValidBearerToken(req.headers.get('Authorization'), env.ADMIN_TOKEN)) {
    return errorResponse(401, 'Unauthorized: invalid or missing Bearer token');
  }

  const limit = maxUploadBytes(env);
  const declaredLen = Number.parseInt(req.headers.get('Content-Length') ?? '', 10);
  if (Number.isFinite(declaredLen) && declaredLen > limit) {
    return errorResponse(413, `Payload too large (max ${limit} bytes)`);
  }

  const buf = await req.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes.byteLength === 0) {
    return errorResponse(400, 'Empty upload body');
  }
  if (bytes.byteLength > limit) {
    return errorResponse(413, `Payload too large (max ${limit} bytes)`);
  }

  const incomingCt = req.headers.get('Content-Type');
  if (isLikelyInvalidAssetPayload(relPath, incomingCt, bytes)) {
    return errorResponse(422, `Payload failed integrity check for ${relPath}`);
  }

  const finalCt =
    incomingCt && !incomingCt.toLowerCase().includes('octet-stream')
      ? incomingCt
      : guessContentType(relPath);

  const key = `assets/${relPath}`;
  await env.ASSETS_BUCKET.put(key, bytes, {
    httpMetadata: { contentType: finalCt },
    customMetadata: {
      source: 'official-upload',
      uploadedAt: new Date().toISOString(),
    },
  });

  return jsonResponse({
    ok: true,
    path: relPath,
    bytes: bytes.byteLength,
    contentType: finalCt,
    publicUrl: `/assets/${relPath}`,
  });
}

async function handleCatalogUpsert(req: Request, env: GatewayEnv): Promise<Response> {
  if (!isValidBearerToken(req.headers.get('Authorization'), env.ADMIN_TOKEN)) {
    return errorResponse(401, 'Unauthorized: invalid or missing Bearer token');
  }

  let body: {
    group?: string;
    entry?: ScvEntry;
    items?: Array<{ group?: string; entry?: ScvEntry }>;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return errorResponse(400, 'Invalid JSON body');
  }

  const updates = Array.isArray(body.items)
    ? body.items
    : body.group && body.entry
      ? [{ group: body.group, entry: body.entry }]
      : [];

  if (updates.length === 0) {
    return errorResponse(400, 'Provide { group, entry } or { items: [...] }');
  }

  let store = await readOverrides(env.ASSETS_BUCKET);
  const beforeTotal = CATALOG_GROUPS.reduce((sum, g) => sum + store[g].length, 0);
  const beforeSerialized = JSON.stringify(
    CATALOG_GROUPS.map((g) => store[g]),
  );
  let applied = 0;

  for (const item of updates) {
    if (!item.group || !CATALOG_GROUPS.includes(item.group as CatalogGroupKey)) continue;
    if (!item.entry || typeof item.entry !== 'object') continue;
    store = upsertOverrideEntry(store, item.group as CatalogGroupKey, item.entry);
    applied += 1;
  }

  if (applied === 0) {
    return errorResponse(400, 'No valid catalog entries found in request');
  }

  const totalOverrides = CATALOG_GROUPS.reduce((sum, g) => sum + store[g].length, 0);
  const added = Math.max(0, totalOverrides - beforeTotal);
  const afterSerialized = JSON.stringify(
    CATALOG_GROUPS.map((g) => store[g]),
  );
  const changed = afterSerialized !== beforeSerialized;

  if (changed) {
    await env.ASSETS_BUCKET.put(OVERRIDES_KEY, JSON.stringify(store, null, 2), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      customMetadata: { updatedAt: store.updatedAt },
    });
  }

  return jsonResponse({
    ok: true,
    applied,
    added,
    changed,
    totalOverrides,
    updatedAt: store.updatedAt,
  });
}

async function readWhisperTitleMeta(
  bucket: R2BucketLike,
  supportIdolId: string,
): Promise<Record<string, string>> {
  const obj = await bucket.get(`${WHISPER_META_PREFIX}${supportIdolId}.json`);
  if (!obj) return {};
  try {
    const parsed = JSON.parse(await obj.text()) as { titles?: Record<string, unknown> };
    const out: Record<string, string> = {};
    if (parsed?.titles && typeof parsed.titles === 'object') {
      for (const [k, v] of Object.entries(parsed.titles)) {
        if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function handleWhisperIndex(env: GatewayEnv): Promise<Response> {
  const idSet = new Set<string>();
  let cursor: string | undefined;
  let guard = 0;

  while (guard < 20) {
    guard += 1;
    const page = await env.ASSETS_BUCKET.list({
      prefix: WHISPER_ASSET_PREFIX,
      delimiter: '/',
      limit: 1000,
      cursor,
    });
    for (const pref of page.delimitedPrefixes ?? []) {
      const id = pref.slice(WHISPER_ASSET_PREFIX.length).replace(/\/+$/, '');
      if (SUPPORT_IDOL_ID_RE.test(id)) idSet.add(id);
    }
    for (const obj of page.objects ?? []) {
      const rest = obj.key.slice(WHISPER_ASSET_PREFIX.length);
      const id = rest.split('/')[0];
      if (SUPPORT_IDOL_ID_RE.test(id)) idSet.add(id);
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }

  const supportIdolIds = Array.from(idSet).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  return jsonResponse(
    {
      ok: true,
      count: supportIdolIds.length,
      supportIdolIds,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
}

async function handleWhisperList(supportIdolId: string, env: GatewayEnv): Promise<Response> {
  if (!SUPPORT_IDOL_ID_RE.test(supportIdolId)) {
    return errorResponse(400, 'Invalid supportIdolId');
  }
  const prefix = `${WHISPER_ASSET_PREFIX}${supportIdolId}/`;
  const [titleMeta, objects] = await Promise.all([
    readWhisperTitleMeta(env.ASSETS_BUCKET, supportIdolId),
    (async () => {
      const all: R2ListedObjectLike[] = [];
      let cursor: string | undefined;
      let guard = 0;
      while (guard < 20) {
        guard += 1;
        const page = await env.ASSETS_BUCKET.list({
          prefix,
          limit: 500,
          cursor,
        });
        all.push(...(page.objects ?? []));
        if (!page.truncated || !page.cursor) break;
        cursor = page.cursor;
      }
      return all;
    })(),
  ]);

  const tracks = objects
    .map((obj) => {
      const filename = obj.key.slice(prefix.length);
      if (!filename || filename.includes('/') || !WHISPER_AUDIO_EXT_RE.test(filename)) {
        return null;
      }
      const relPath = `sounds/voice/whisper/${supportIdolId}/${filename}`;
      const encodedRel = relPath
        .split('/')
        .map((s) => encodeURIComponent(s))
        .join('/');
      return {
        filename,
        relPath,
        url: `/assets/${encodedRel}`,
        size: obj.size,
        contentType: obj.httpMetadata?.contentType || guessContentType(relPath),
        title: titleMeta[filename] || filename.replace(/\.[^.]+$/, ''),
        uploadedAt: obj.uploaded instanceof Date ? obj.uploaded.toISOString() : undefined,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) =>
      a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' }),
    );

  const totalBytes = tracks.reduce((sum, t) => sum + t.size, 0);
  return jsonResponse(
    {
      ok: true,
      supportIdolId,
      count: tracks.length,
      totalBytes,
      tracks,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
}

async function handleWhisperMetaUpsert(
  req: Request,
  supportIdolId: string,
  env: GatewayEnv,
): Promise<Response> {
  if (!isValidBearerToken(req.headers.get('Authorization'), env.ADMIN_TOKEN)) {
    return errorResponse(401, 'Unauthorized: invalid or missing Bearer token');
  }
  if (!SUPPORT_IDOL_ID_RE.test(supportIdolId)) {
    return errorResponse(400, 'Invalid supportIdolId');
  }
  let body: { titles?: Record<string, unknown> };
  try {
    body = (await req.json()) as { titles?: Record<string, unknown> };
  } catch {
    return errorResponse(400, 'Invalid JSON body');
  }
  if (!body?.titles || typeof body.titles !== 'object') {
    return errorResponse(400, 'Provide { titles: { "<filename>": "<title>" } }');
  }

  const existing = await readWhisperTitleMeta(env.ASSETS_BUCKET, supportIdolId);
  let applied = 0;
  for (const [k, v] of Object.entries(body.titles)) {
    const cleanKey = k.trim();
    if (!cleanKey || cleanKey.includes('/') || cleanKey.includes('\\')) continue;
    if (typeof v === 'string' && v.trim()) {
      existing[cleanKey] = v.trim();
      applied += 1;
    }
  }
  if (applied === 0) {
    return errorResponse(400, 'No valid track titles provided');
  }

  const updatedAt = new Date().toISOString();
  await env.ASSETS_BUCKET.put(
    `${WHISPER_META_PREFIX}${supportIdolId}.json`,
    JSON.stringify({ supportIdolId, updatedAt, titles: existing }, null, 2),
    {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      customMetadata: { updatedAt },
    },
  );
  return jsonResponse({ ok: true, supportIdolId, applied, updatedAt });
}

async function readAnnounceCatalog(bucket: R2BucketLike): Promise<AnnounceCatalogStore> {
  const obj = await bucket.get(ANNOUNCES_CATALOG_KEY);
  if (!obj) return createEmptyAnnounceCatalogStore();
  try {
    const parsed = JSON.parse(await obj.text()) as Partial<AnnounceCatalogStore>;
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    return {
      version: parsed.version ?? 1,
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
      totalCount: items.length,
      items,
    };
  } catch {
    return createEmptyAnnounceCatalogStore();
  }
}

async function readAnnounceSearchIndex(bucket: R2BucketLike): Promise<AnnounceSearchIndexStore> {
  const obj = await bucket.get(ANNOUNCES_SEARCH_KEY);
  if (!obj) return createEmptyAnnounceSearchIndexStore();
  try {
    const parsed = JSON.parse(await obj.text()) as Partial<AnnounceSearchIndexStore>;
    const texts =
      parsed.texts && typeof parsed.texts === 'object' && !Array.isArray(parsed.texts)
        ? (parsed.texts as Record<string, string>)
        : {};
    return {
      version: parsed.version ?? 1,
      updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
      count: Object.keys(texts).length,
      texts,
    };
  } catch {
    return createEmptyAnnounceSearchIndexStore();
  }
}

async function handleGetAnnounceCatalog(env: GatewayEnv): Promise<Response> {
  const store = await readAnnounceCatalog(env.ASSETS_BUCKET);
  return jsonResponse(
    {
      ok: true,
      ...store,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
}

async function handleGetAnnounceSearchIndex(env: GatewayEnv): Promise<Response> {
  const store = await readAnnounceSearchIndex(env.ASSETS_BUCKET);
  return jsonResponse(
    {
      ok: true,
      ...store,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
}

async function handleAnnounceUpsert(req: Request, env: GatewayEnv): Promise<Response> {
  if (!isValidBearerToken(req.headers.get('Authorization'), env.ADMIN_TOKEN)) {
    return errorResponse(401, 'Unauthorized: invalid or missing Bearer token');
  }

  let body: {
    items?: Partial<AnnounceCatalogEntry>[];
    searchTexts?: Record<string, unknown>;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return errorResponse(400, 'Invalid JSON body');
  }

  const incomingItems = Array.isArray(body.items) ? body.items : [];
  const incomingSearch =
    body.searchTexts && typeof body.searchTexts === 'object' && !Array.isArray(body.searchTexts)
      ? body.searchTexts
      : null;

  if (incomingItems.length === 0 && !incomingSearch) {
    return errorResponse(400, 'Provide { items: [...] } and/or { searchTexts: { ... } }');
  }

  const [currentCatalog, currentSearch] = await Promise.all([
    readAnnounceCatalog(env.ASSETS_BUCKET),
    incomingSearch ? readAnnounceSearchIndex(env.ASSETS_BUCKET) : Promise.resolve(null),
  ]);

  const mergedCatalog = mergeAnnounceCatalogEntries(currentCatalog, incomingItems);
  const mergedSearch =
    incomingSearch && currentSearch
      ? mergeAnnounceSearchIndex(currentSearch, incomingSearch)
      : null;

  if (mergedCatalog.applied === 0 && (!mergedSearch || mergedSearch.applied === 0)) {
    return errorResponse(400, 'No valid announce entries or search texts found in request');
  }

  const writes: Promise<unknown>[] = [];
  if (mergedCatalog.changed) {
    writes.push(
      env.ASSETS_BUCKET.put(ANNOUNCES_CATALOG_KEY, JSON.stringify(mergedCatalog.store), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
        customMetadata: { updatedAt: mergedCatalog.store.updatedAt },
      }),
    );
  }
  if (mergedSearch?.changed) {
    writes.push(
      env.ASSETS_BUCKET.put(ANNOUNCES_SEARCH_KEY, JSON.stringify(mergedSearch.store), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
        customMetadata: { updatedAt: mergedSearch.store.updatedAt },
      }),
    );
  }
  if (writes.length > 0) await Promise.all(writes);

  return jsonResponse({
    ok: true,
    applied: mergedCatalog.applied,
    added: mergedCatalog.added,
    updated: mergedCatalog.updated,
    changed: mergedCatalog.changed || Boolean(mergedSearch?.changed),
    totalCount: mergedCatalog.store.totalCount,
    searchIndexed: mergedSearch?.store.count ?? undefined,
    updatedAt: mergedCatalog.store.updatedAt,
  });
}

export async function handleGatewayRequest(
  req: Request,
  env: GatewayEnv,
  ctx: ExecutionContextLike,
): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders({ 'Access-Control-Max-Age': '86400' }) });
  }

  const url = new URL(req.url);
  const pathname = url.pathname;

  if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
    return jsonResponse({
      ok: true,
      service: 'sc-asset-gateway',
      domain: 'assets.283-studio.org',
      fallbackArchive: isFallbackEnabled(env),
      version: '1.2.0',
    });
  }

  if (req.method === 'GET' && pathname === '/api/announces/catalog') {
    return handleGetAnnounceCatalog(env);
  }

  if (req.method === 'GET' && pathname === '/api/announces/search-index') {
    return handleGetAnnounceSearchIndex(env);
  }

  if (req.method === 'POST' && pathname === '/api/announces/upsert') {
    return handleAnnounceUpsert(req, env);
  }

  if (req.method === 'GET' && pathname === '/api/whisper/index') {
    return handleWhisperIndex(env);
  }

  const whisperMatch = pathname.match(/^\/api\/whisper\/([^/]+)(\/meta)?$/);
  if (whisperMatch) {
    const supportIdolId = decodeURIComponent(whisperMatch[1]);
    const isMeta = Boolean(whisperMatch[2]);
    if (!isMeta && req.method === 'GET') {
      return handleWhisperList(supportIdolId, env);
    }
    if (isMeta && req.method === 'PUT') {
      return handleWhisperMetaUpsert(req, supportIdolId, env);
    }
  }

  if (req.method === 'GET' && (pathname === '/catalog' || pathname === '/name')) {
    return handleGetCatalog(env, ctx);
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/assets/')) {
    const relPath = sanitizeAssetPath(pathname.slice('/assets/'.length));
    if (!relPath) return errorResponse(400, 'Invalid asset path');
    return handleAssetRead(req, relPath, env, ctx);
  }

  if (req.method === 'PUT' && pathname.startsWith('/api/upload/')) {
    const relPath = sanitizeAssetPath(pathname.slice('/api/upload/'.length));
    if (!relPath) return errorResponse(400, 'Invalid upload path');
    return handleAdminUpload(req, relPath, env);
  }

  if (req.method === 'POST' && pathname === '/api/catalog/upsert') {
    return handleCatalogUpsert(req, env);
  }

  if (req.method === 'GET' && pathname === '/api/status') {
    if (!isValidBearerToken(req.headers.get('Authorization'), env.ADMIN_TOKEN)) {
      return errorResponse(401, 'Unauthorized: invalid or missing Bearer token');
    }
    const overrides = await readOverrides(env.ASSETS_BUCKET);
    const counts = Object.fromEntries(CATALOG_GROUPS.map((g) => [g, overrides[g].length]));
    return jsonResponse({
      ok: true,
      fallbackArchive: isFallbackEnabled(env),
      overridesUpdatedAt: overrides.updatedAt,
      overrideCounts: counts,
    });
  }

  return errorResponse(404, 'Not Found');
}

export default {
  fetch(req: Request, env: GatewayEnv, ctx: ExecutionContextLike): Promise<Response> {
    return handleGatewayRequest(req, env, ctx);
  },
};
