export interface ScvComm {
  name?: string;
  title?: string;
  jsonPath?: string;
}

export interface ScvEntry {
  thumb?: string;
  unitId?: string;
  characterId?: string;
  openAt?: number;
  name?: string;
  communications?: ScvComm[];
}

export type CatalogGroupKey =
  | 'produceIdolEvents'
  | 'supportIdolEvents'
  | 'gameEvents'
  | 'specialEvents'
  | 'characterEvents';

export interface ScvCatalogResponse {
  produceIdolEvents?: ScvEntry[];
  supportIdolEvents?: ScvEntry[];
  gameEvents?: ScvEntry[];
  specialEvents?: ScvEntry[];
  characterEvents?: ScvEntry[];
}

export interface CatalogOverrideStore {
  version: number;
  updatedAt: string;
  produceIdolEvents: ScvEntry[];
  supportIdolEvents: ScvEntry[];
  gameEvents: ScvEntry[];
  specialEvents: ScvEntry[];
  characterEvents: ScvEntry[];
}

export const CATALOG_GROUPS: readonly CatalogGroupKey[] = [
  'produceIdolEvents',
  'supportIdolEvents',
  'gameEvents',
  'specialEvents',
  'characterEvents',
];

const INVALID_SEG_RE = /[\u0000-\u001f<>:"\\|?*#%]/;
const DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Strictly validates and normalizes a relative asset path.
 * Blocks path traversal, drive prefixes, backslashes, control chars, and invalid filenames.
 */
export function sanitizeAssetPath(raw: string): string | null {
  if (!raw || raw.length > 512) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;

  const cleanSegments: string[] = [];
  for (const seg of decoded.split('/')) {
    if (!seg) continue;
    if (seg === '.' || seg === '..' || INVALID_SEG_RE.test(seg) || DEVICE_NAME_RE.test(seg)) {
      return null;
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) return null;
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0 || cleanSegments.length > 12) return null;
  return cleanSegments.join('/');
}

export function guessContentType(relPath: string): string {
  const dot = relPath.lastIndexOf('.');
  const ext = dot >= 0 ? relPath.slice(dot + 1).toLowerCase() : '';
  switch (ext) {
    case 'html':
    case 'htm':
      return 'text/html; charset=utf-8';
    case 'css':
      return 'text/css; charset=utf-8';
    case 'json':
      return 'application/json; charset=utf-8';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'atlas':
    case 'txt':
    case 'csv':
      return 'text/plain; charset=utf-8';
    case 'm4a':
      return 'audio/mp4';
    case 'mp3':
      return 'audio/mpeg';
    case 'ogg':
      return 'audio/ogg';
    case 'wav':
      return 'audio/wav';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'woff2':
      return 'font/woff2';
    case 'woff':
      return 'font/woff';
    default:
      return 'application/octet-stream';
  }
}

export function parseByteRange(
  rangeHeader: string | null,
  totalLength: number,
): { start: number; end: number } | null {
  if (!rangeHeader || totalLength <= 0) return null;
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) return null;
  const first = trimmed.slice(6).split(',')[0]?.trim();
  if (!first) return null;
  const dash = first.indexOf('-');
  if (dash < 0) return null;

  const startStr = first.slice(0, dash).trim();
  const endStr = first.slice(dash + 1).trim();

  if (!startStr) {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalLength - suffix);
    return { start, end: totalLength - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalLength) return null;

  const end = endStr
    ? Math.min(totalLength - 1, Number.parseInt(endStr, 10))
    : totalLength - 1;
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end };
}

/** Constant-time bearer token check. */
export function isValidBearerToken(
  authHeader: string | null,
  expectedToken: string | undefined,
): boolean {
  if (!authHeader || !expectedToken || !expectedToken.trim()) return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const supplied = authHeader.slice(prefix.length).trim();
  const expected = expectedToken.trim();
  if (supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < supplied.length; i += 1) {
    diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Rejects empty bodies, HTML error pages masquerading as assets,
 * or malformed binary/JSON responses before archiving into R2.
 */
export function isLikelyInvalidAssetPayload(
  relPath: string,
  contentType: string | null,
  bytes: Uint8Array,
): boolean {
  if (bytes.byteLength === 0) return true;
  const ctLower = (contentType ?? '').toLowerCase();
  const isAllowedNoticeHtml =
    relPath.startsWith('announces/') && /\.html?$/i.test(relPath);
  if (ctLower.includes('text/html') && !isAllowedNoticeHtml) return true;

  if (isAllowedNoticeHtml) {
    const inspectLen = Math.min(bytes.length, 512);
    for (let i = 0; i < inspectLen; i += 1) {
      if (bytes[i] === 0x00) return true;
    }
    return false;
  }

  const dot = relPath.lastIndexOf('.');
  const ext = dot >= 0 ? relPath.slice(dot + 1).toLowerCase() : '';

  // Inspect leading non-whitespace ASCII byte (ignoring UTF-8 BOM if present)
  let pos = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    pos = 3;
  }
  while (pos < Math.min(bytes.length, 64) && (bytes[pos] === 0x20 || bytes[pos] === 0x09 || bytes[pos] === 0x0a || bytes[pos] === 0x0d)) {
    pos += 1;
  }
  const firstByte = bytes[pos] ?? 0;

  if (ext === 'json') {
    return firstByte !== 0x7b /* { */ && firstByte !== 0x5b /* [ */;
  }

  if (ext === 'atlas' || ext === 'txt' || ext === 'csv') {
    // Reject HTML documents
    return firstByte === 0x3c /* < */;
  }

  // Binary media/font files should never start with '<', '{', or '['
  if (
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'png' ||
    ext === 'webp' ||
    ext === 'gif' ||
    ext === 'm4a' ||
    ext === 'mp3' ||
    ext === 'mp4' ||
    ext === 'webm' ||
    ext === 'woff' ||
    ext === 'woff2'
  ) {
    if (firstByte === 0x3c || firstByte === 0x7b || firstByte === 0x5b) return true;
    if (ext === 'woff2' && !(bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32)) {
      return true;
    }
    if (ext === 'woff' && !(bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x46)) {
      return true;
    }
  }

  return false;
}

/**
 * Determines fallback origin priority:
 * - JSON scripts & card artwork prefer `cacheBase` (`convert/cache`) first, then `customBase` (`custom`).
 * - Spine, UI atlases, backgrounds, audio, and movies prefer `customBase` first, then `cacheBase`.
 */
export function buildFallbackUrls(
  relPath: string,
  customBase: string,
  cacheBase: string,
): string[] {
  const cleanCustom = customBase.trim().replace(/\/+$/, '');
  const cleanCache = cacheBase.trim().replace(/\/+$/, '');
  const encodedRel = relPath
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');

  const preferCache =
    relPath.startsWith('json/') ||
    relPath.startsWith('images/content/idols/') ||
    relPath.startsWith('images/content/support_idols/') ||
    relPath.startsWith('images/content/game_event/');

  const bases = preferCache
    ? [cleanCache, cleanCustom]
    : [cleanCustom, cleanCache];

  const out: string[] = [];
  for (const b of bases) {
    if (!b) continue;
    const url = `${b}/${encodedRel}`;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

export function createEmptyOverrideStore(): CatalogOverrideStore {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    produceIdolEvents: [],
    supportIdolEvents: [],
    gameEvents: [],
    specialEvents: [],
    characterEvents: [],
  };
}

function normalizeCommPath(p: string | undefined): string {
  return (p ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
}

const PLACEHOLDER_ENTRY_NAME_RE = /^(?:【待命名新卡\s|活动剧情\s*#|特别剧情\s*#|待命名)/;
const GENERIC_COMM_TITLE_RE = /^Episode\s+\d+$/i;

function hasThumb(entry: ScvEntry): boolean {
  return Boolean((entry.thumb ?? '').trim());
}

function isPlaceholderCatalogEntry(entry: ScvEntry): boolean {
  if (hasThumb(entry)) return false;
  const name = (entry.name ?? '').trim();
  return !name || PLACEHOLDER_ENTRY_NAME_RE.test(name);
}

function normalizeCharId(id: string | undefined): string {
  const s = (id ?? '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return String(Number.parseInt(s, 10));
  return s;
}

function isCompatibleCharacter(a: ScvEntry, b: ScvEntry): boolean {
  const ca = normalizeCharId(a.characterId);
  const cb = normalizeCharId(b.characterId);
  return !ca || !cb || ca === cb;
}

function entryJsonPaths(entry: ScvEntry): string[] {
  const out: string[] = [];
  for (const c of entry.communications ?? []) {
    const p = normalizeCommPath(c.jsonPath);
    if (p) out.push(p);
  }
  return out;
}

function pickPreferredCommTitle(
  incoming: string | undefined,
  prev: string | undefined,
): string | undefined {
  const inc = incoming?.trim();
  const p = prev?.trim();
  if (!inc) return p || undefined;
  if (!p) return inc;
  if (GENERIC_COMM_TITLE_RE.test(inc) && !GENERIC_COMM_TITLE_RE.test(p)) return p;
  return inc;
}

function entryIdentityKey(entry: ScvEntry): string {
  const thumb = (entry.thumb ?? '').trim().replace(/^\/+/, '');
  if (thumb) return `thumb:${thumb}`;
  const firstJson = normalizeCommPath(entry.communications?.[0]?.jsonPath);
  if (firstJson) return `json:${firstJson}`;
  return `meta:${entry.characterId ?? ''}:${entry.unitId ?? ''}:${(entry.name ?? '').trim()}`;
}

function mergeTwoEntries(base: ScvEntry, override: ScvEntry): ScvEntry {
  const commByPath = new Map<string, ScvComm>();
  const extraComms: ScvComm[] = [];

  for (const c of base.communications ?? []) {
    const key = normalizeCommPath(c.jsonPath);
    if (key) commByPath.set(key, { ...c, jsonPath: key });
    else extraComms.push({ ...c });
  }
  for (const c of override.communications ?? []) {
    const key = normalizeCommPath(c.jsonPath);
    if (key) {
      const prev = commByPath.get(key);
      commByPath.set(key, {
        name: c.name || prev?.name,
        title: pickPreferredCommTitle(c.title, prev?.title),
        jsonPath: key,
      });
    } else {
      extraComms.push({ ...c });
    }
  }

  const preserveBase = hasThumb(base) && isPlaceholderCatalogEntry(override);

  return {
    thumb: override.thumb || base.thumb,
    unitId: preserveBase ? base.unitId || override.unitId : override.unitId || base.unitId,
    characterId: preserveBase
      ? base.characterId || override.characterId
      : override.characterId || base.characterId,
    openAt: preserveBase ? (base.openAt ?? override.openAt) : (override.openAt ?? base.openAt),
    name: preserveBase ? base.name || override.name : override.name || base.name,
    communications: [...commByPath.values(), ...extraComms],
  };
}

function collapsePlaceholderEntries(entries: ScvEntry[]): ScvEntry[] {
  const realIndicesByJson = new Map<string, number[]>();
  const out = entries.slice();
  for (let i = 0; i < out.length; i += 1) {
    const e = out[i];
    if (!hasThumb(e)) continue;
    for (const jp of entryJsonPaths(e)) {
      const arr = realIndicesByJson.get(jp) ?? [];
      arr.push(i);
      realIndicesByJson.set(jp, arr);
    }
  }

  const dropped = new Set<number>();
  for (let i = 0; i < out.length; i += 1) {
    const candidate = out[i];
    if (!isPlaceholderCatalogEntry(candidate)) continue;
    const paths = entryJsonPaths(candidate);
    if (paths.length === 0) continue;

    let targetIdx = -1;
    for (const jp of paths) {
      const matches = realIndicesByJson.get(jp);
      if (!matches) continue;
      const hit = matches.find(
        (idx) => idx !== i && !dropped.has(idx) && isCompatibleCharacter(out[idx], candidate),
      );
      if (hit !== undefined) {
        targetIdx = hit;
        break;
      }
    }
    if (targetIdx >= 0) {
      out[targetIdx] = mergeTwoEntries(out[targetIdx], candidate);
      dropped.add(i);
    }
  }

  return dropped.size === 0 ? out : out.filter((_, idx) => !dropped.has(idx));
}

export function upsertOverrideEntry(
  store: CatalogOverrideStore,
  group: CatalogGroupKey,
  entry: ScvEntry,
): CatalogOverrideStore {
  const list = [...(store[group] ?? [])];
  const key = entryIdentityKey(entry);
  const idx = list.findIndex((e) => entryIdentityKey(e) === key);
  if (idx >= 0) {
    list[idx] = mergeTwoEntries(list[idx], entry);
  } else {
    list.push(mergeTwoEntries({}, entry));
  }

  return {
    ...store,
    updatedAt: new Date().toISOString(),
    [group]: collapsePlaceholderEntries(list),
  };
}

export function mergeCatalogResponses(
  base: ScvCatalogResponse | null,
  overrides: CatalogOverrideStore | null,
): ScvCatalogResponse {
  const result: ScvCatalogResponse = {};

  for (const group of CATALOG_GROUPS) {
    const map = new Map<string, ScvEntry>();
    for (const entry of base?.[group] ?? []) {
      const key = entryIdentityKey(entry);
      const prev = map.get(key);
      map.set(key, prev ? mergeTwoEntries(prev, entry) : entry);
    }
    for (const entry of overrides?.[group] ?? []) {
      const key = entryIdentityKey(entry);
      const prev = map.get(key);
      map.set(key, prev ? mergeTwoEntries(prev, entry) : entry);
    }
    result[group] = collapsePlaceholderEntries(Array.from(map.values()));
  }

  return result;
}

export const ANNOUNCE_TABS = ['topics', 'update', 'problem', 'contents'] as const;
export type AnnounceTabKey = (typeof ANNOUNCE_TABS)[number];

export interface AnnounceCatalogEntry {
  id: string;
  title: string;
  announceType: string;
  tabs: AnnounceTabKey[];
  openAt: number;
  updatedAt: number;
  displayLabelEndAt?: number;
  shouldShowUpdateLabel?: boolean;
  hasThumbnail?: boolean;
  isPickup?: boolean;
  isContent?: boolean;
  hash?: string;
  folderPath?: string;
  htmlPath: string;
  listBannerPath?: string;
  pickupBannerPath?: string;
  contentBannerPath?: string;
  excerpt?: string;
  archivedAt?: string;
}

export interface AnnounceCatalogStore {
  version: number;
  updatedAt: string;
  totalCount: number;
  items: AnnounceCatalogEntry[];
}

export interface AnnounceSearchIndexStore {
  version: number;
  updatedAt: string;
  count: number;
  texts: Record<string, string>;
}

const ANNOUNCE_ID_RE = /^\d{1,12}$/;
const MAX_SEARCH_TEXT_CHARS = 24_000;
const MAX_EXCERPT_CHARS = 260;

export function createEmptyAnnounceCatalogStore(): AnnounceCatalogStore {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    totalCount: 0,
    items: [],
  };
}

export function createEmptyAnnounceSearchIndexStore(): AnnounceSearchIndexStore {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    count: 0,
    texts: {},
  };
}

function normalizeAnnounceTabs(raw: unknown): AnnounceTabKey[] {
  if (!Array.isArray(raw)) return [];
  const set = new Set<AnnounceTabKey>();
  for (const t of raw) {
    if (typeof t === 'string' && (ANNOUNCE_TABS as readonly string[]).includes(t)) {
      set.add(t as AnnounceTabKey);
    }
  }
  return ANNOUNCE_TABS.filter((tab) => set.has(tab));
}

function sanitizeAnnounceEntry(raw: Partial<AnnounceCatalogEntry> | null | undefined): AnnounceCatalogEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim();
  if (!ANNOUNCE_ID_RE.test(id)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const announceType = typeof raw.announceType === 'string' && raw.announceType.trim()
    ? raw.announceType.trim()
    : 'information';
  const htmlPath = typeof raw.htmlPath === 'string' ? sanitizeAssetPath(raw.htmlPath) : null;
  if (!htmlPath || !htmlPath.startsWith('announces/')) return null;

  const openAt = Number.isFinite(Number(raw.openAt)) ? Math.floor(Number(raw.openAt)) : 0;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Math.floor(Number(raw.updatedAt)) : openAt;
  const cleanOptPath = (p: unknown): string | undefined => {
    if (typeof p !== 'string' || !p.trim()) return undefined;
    const s = sanitizeAssetPath(p);
    return s && s.startsWith('announces/') ? s : undefined;
  };

  const out: AnnounceCatalogEntry = {
    id,
    title: title || `お知らせ #${id}`,
    announceType,
    tabs: normalizeAnnounceTabs(raw.tabs),
    openAt,
    updatedAt,
    htmlPath,
  };
  if (Number.isFinite(Number(raw.displayLabelEndAt)) && Number(raw.displayLabelEndAt) > 0) {
    out.displayLabelEndAt = Math.floor(Number(raw.displayLabelEndAt));
  }
  if (typeof raw.shouldShowUpdateLabel === 'boolean') {
    out.shouldShowUpdateLabel = raw.shouldShowUpdateLabel;
  }
  if (typeof raw.hasThumbnail === 'boolean') out.hasThumbnail = raw.hasThumbnail;
  if (typeof raw.isPickup === 'boolean') out.isPickup = raw.isPickup;
  if (typeof raw.isContent === 'boolean') out.isContent = raw.isContent;
  if (typeof raw.hash === 'string' && raw.hash.trim()) out.hash = raw.hash.trim();
  if (typeof raw.folderPath === 'string' && raw.folderPath.trim()) out.folderPath = raw.folderPath.trim();
  const lb = cleanOptPath(raw.listBannerPath);
  if (lb) out.listBannerPath = lb;
  const pb = cleanOptPath(raw.pickupBannerPath);
  if (pb) out.pickupBannerPath = pb;
  const cb = cleanOptPath(raw.contentBannerPath);
  if (cb) out.contentBannerPath = cb;
  if (typeof raw.excerpt === 'string' && raw.excerpt.trim()) {
    out.excerpt = raw.excerpt.trim().slice(0, MAX_EXCERPT_CHARS);
  }
  if (typeof raw.archivedAt === 'string' && raw.archivedAt.trim()) {
    out.archivedAt = raw.archivedAt.trim();
  }
  return out;
}

function sortAnnouncesDesc(a: AnnounceCatalogEntry, b: AnnounceCatalogEntry): number {
  if (b.openAt !== a.openAt) return b.openAt - a.openAt;
  const na = Number(a.id);
  const nb = Number(b.id);
  if (Number.isFinite(na) && Number.isFinite(nb) && nb !== na) return nb - na;
  return b.id.localeCompare(a.id);
}

export function mergeAnnounceCatalogEntries(
  store: AnnounceCatalogStore,
  incomingRaw: ReadonlyArray<Partial<AnnounceCatalogEntry>>,
): {
  store: AnnounceCatalogStore;
  applied: number;
  added: number;
  updated: number;
  changed: boolean;
} {
  const beforeSerialized = JSON.stringify(store.items);
  const map = new Map<string, AnnounceCatalogEntry>();
  for (const existing of store.items ?? []) {
    const clean = sanitizeAnnounceEntry(existing);
    if (clean) map.set(clean.id, clean);
  }

  let applied = 0;
  let added = 0;
  let updated = 0;

  for (const raw of incomingRaw) {
    const next = sanitizeAnnounceEntry(raw);
    if (!next) continue;
    applied += 1;

    const prev = map.get(next.id);
    if (!prev) {
      map.set(next.id, next);
      added += 1;
      continue;
    }

    const tabs = ANNOUNCE_TABS.filter((tab) => prev.tabs.includes(tab) || next.tabs.includes(tab));
    const preferNext = next.updatedAt >= prev.updatedAt;
    const base = preferNext ? next : prev;
    const fallback = preferNext ? prev : next;

    const merged: AnnounceCatalogEntry = {
      ...fallback,
      ...base,
      id: prev.id,
      tabs,
      openAt: base.openAt || fallback.openAt,
      updatedAt: Math.max(prev.updatedAt, next.updatedAt),
      listBannerPath: base.listBannerPath ?? fallback.listBannerPath,
      pickupBannerPath: base.pickupBannerPath ?? fallback.pickupBannerPath,
      contentBannerPath: base.contentBannerPath ?? fallback.contentBannerPath,
      excerpt: base.excerpt ?? fallback.excerpt,
      hash: base.hash ?? fallback.hash,
      folderPath: base.folderPath ?? fallback.folderPath,
      archivedAt: next.archivedAt ?? prev.archivedAt,
    };

    if (JSON.stringify(prev) !== JSON.stringify(merged)) {
      map.set(next.id, merged);
      updated += 1;
    }
  }

  const items = Array.from(map.values()).sort(sortAnnouncesDesc);
  const changed = JSON.stringify(items) !== beforeSerialized;
  return {
    store: {
      version: 1,
      updatedAt: changed ? new Date().toISOString() : store.updatedAt,
      totalCount: items.length,
      items,
    },
    applied,
    added,
    updated,
    changed,
  };
}

export function mergeAnnounceSearchIndex(
  store: AnnounceSearchIndexStore,
  incoming: Record<string, unknown> | null | undefined,
): {
  store: AnnounceSearchIndexStore;
  applied: number;
  changed: boolean;
} {
  const texts: Record<string, string> = { ...(store.texts ?? {}) };
  let applied = 0;
  let changed = false;

  if (incoming && typeof incoming === 'object') {
    for (const [rawId, rawVal] of Object.entries(incoming)) {
      const id = rawId.trim();
      if (!ANNOUNCE_ID_RE.test(id) || typeof rawVal !== 'string') continue;
      const cleaned = rawVal.replace(/\s+/g, ' ').trim().slice(0, MAX_SEARCH_TEXT_CHARS);
      if (!cleaned) continue;
      applied += 1;
      if (texts[id] !== cleaned) {
        texts[id] = cleaned;
        changed = true;
      }
    }
  }

  const count = Object.keys(texts).length;
  return {
    store: {
      version: 1,
      updatedAt: changed ? new Date().toISOString() : store.updatedAt,
      count,
      texts,
    },
    applied,
    changed,
  };
}
