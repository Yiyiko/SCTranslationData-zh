import { describe, expect, it } from 'vitest';
import {
  buildFallbackUrls,
  createEmptyOverrideStore,
  isLikelyInvalidAssetPayload,
  isValidBearerToken,
  mergeCatalogResponses,
  parseByteRange,
  sanitizeAssetPath,
  upsertOverrideEntry,
} from '../src/core';
import {
  handleGatewayRequest,
  type ExecutionContextLike,
  type GatewayEnv,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
} from '../src/index';

class MemoryR2Bucket implements R2BucketLike {
  store = new Map<
    string,
    { bytes: Uint8Array; httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
  >();

  async head(key: string): Promise<R2ObjectLike | null> {
    const item = this.store.get(key);
    if (!item) return null;
    return {
      size: item.bytes.byteLength,
      httpMetadata: item.httpMetadata,
      customMetadata: item.customMetadata,
    };
  }

  async get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<R2ObjectBodyLike | null> {
    const item = this.store.get(key);
    if (!item) return null;
    const slice = options?.range
      ? item.bytes.subarray(options.range.offset, options.range.offset + options.range.length)
      : item.bytes;
    return {
      size: item.bytes.byteLength,
      httpMetadata: item.httpMetadata,
      customMetadata: item.customMetadata,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      }),
      async text() {
        return new TextDecoder().decode(slice);
      },
      async arrayBuffer() {
        return slice.slice().buffer;
      },
    };
  }

  async put(
    key: string,
    value: ArrayBuffer | Uint8Array | string | ReadableStream<Uint8Array>,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<R2ObjectLike | null> {
    let bytes: Uint8Array;
    if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof Uint8Array) {
      bytes = value.slice();
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else {
      throw new Error('ReadableStream put not used in tests');
    }
    this.store.set(key, {
      bytes,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata,
    });
    return { size: bytes.byteLength, httpMetadata: options?.httpMetadata };
  }

  async list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
    delimiter?: string;
  }): Promise<R2ListResultLike> {
    const prefix = options?.prefix ?? '';
    const delimiter = options?.delimiter;
    const objects: Array<R2ObjectLike & { key: string }> = [];
    const prefixes = new Set<string>();
    for (const [key, item] of this.store.entries()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (delimiter) {
        const idx = rest.indexOf(delimiter);
        if (idx >= 0) {
          prefixes.add(prefix + rest.slice(0, idx + delimiter.length));
          continue;
        }
      }
      objects.push({
        key,
        size: item.bytes.byteLength,
        httpMetadata: item.httpMetadata,
        customMetadata: item.customMetadata,
      });
    }
    return {
      objects,
      truncated: false,
      delimitedPrefixes: Array.from(prefixes),
    };
  }
}

function makeCtx(): { ctx: ExecutionContextLike; tasks: Promise<unknown>[] } {
  const tasks: Promise<unknown>[] = [];
  return {
    tasks,
    ctx: {
      waitUntil(p) {
        tasks.push(p);
      },
    },
  };
}

describe('asset-gateway core helpers', () => {
  it('sanitizes valid paths and blocks traversal/device names', () => {
    expect(sanitizeAssetPath('/images//content/idols/card/1040010010.jpg')).toBe(
      'images/content/idols/card/1040010010.jpg',
    );
    expect(sanitizeAssetPath('../secret.txt')).toBeNull();
    expect(sanitizeAssetPath('images/../../etc/passwd')).toBeNull();
    expect(sanitizeAssetPath('images\\foo.png')).toBeNull();
    expect(sanitizeAssetPath('images/con.png')).toBeNull();
    expect(sanitizeAssetPath('images/a:b.png')).toBeNull();
  });

  it('parses standard HTTP byte ranges cleanly', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange('bytes=1200-1500', 1000)).toBeNull();
    expect(parseByteRange('invalid', 1000)).toBeNull();
  });

  it('validates Bearer tokens and detects corrupt HTML/empty payloads', () => {
    expect(isValidBearerToken('Bearer super-secret', 'super-secret')).toBe(true);
    expect(isValidBearerToken('Bearer wrong-secret', 'super-secret')).toBe(false);
    expect(isValidBearerToken(null, 'super-secret')).toBe(false);

    const html = new TextEncoder().encode('<!doctype html><html>404</html>');
    const jsonArr = new TextEncoder().encode('[{"id":"1","text":"hi"}]');
    const jpegHead = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    expect(isLikelyInvalidAssetPayload('images/card.jpg', 'text/html', html)).toBe(true);
    expect(isLikelyInvalidAssetPayload('images/card.jpg', 'image/jpeg', html)).toBe(true);
    expect(isLikelyInvalidAssetPayload('images/card.jpg', 'image/jpeg', jpegHead)).toBe(false);
    expect(isLikelyInvalidAssetPayload('json/produce_events/1.json', 'application/json', jsonArr)).toBe(false);
    expect(isLikelyInvalidAssetPayload('json/produce_events/1.json', 'application/json', html)).toBe(true);
  });

  it('orders fallback origins appropriately for JSON/card art vs Spine/audio', () => {
    expect(
      buildFallbackUrls(
        'images/content/idols/card/1040010010.jpg',
        'https://example.com/custom',
        'https://example.com/cache',
      )[0],
    ).toBe('https://example.com/cache/images/content/idols/card/1040010010.jpg');

    expect(
      buildFallbackUrls(
        'spine/idols/stand/1040010010/data.json',
        'https://example.com/custom',
        'https://example.com/cache',
      )[0],
    ).toBe('https://example.com/custom/spine/idols/stand/1040010010/data.json');
  });

  it('merges catalog overrides without losing existing episodes', () => {
    let store = createEmptyOverrideStore();
    store = upsertOverrideEntry(store, 'produceIdolEvents', {
      thumb: 'images/content/idols/icon/1040010990.png',
      characterId: '1',
      name: '【新卡测试】櫻木真乃',
      openAt: 1797000000,
      communications: [{ name: '第1話', title: 'はじまり', jsonPath: 'produce_events/200109901.json' }],
    });

    const merged = mergeCatalogResponses(
      {
        produceIdolEvents: [
          {
            thumb: 'images/content/idols/icon/1040010990.png',
            characterId: '1',
            name: '旧名',
            communications: [{ name: '第0話', title: '序', jsonPath: 'produce_events/200109900.json' }],
          },
        ],
      },
      store,
    );

    expect(merged.produceIdolEvents).toHaveLength(1);
    expect(merged.produceIdolEvents![0].name).toBe('【新卡测试】櫻木真乃');
    expect(merged.produceIdolEvents![0].communications).toHaveLength(2);
  });
});

describe('asset-gateway HTTP handler', () => {
  it('enforces Bearer auth on uploads, serves R2 hits + byte ranges, and upserts catalog', async () => {
    const bucket = new MemoryR2Bucket();
    const env: GatewayEnv = {
      ASSETS_BUCKET: bucket,
      ADMIN_TOKEN: 'test-token-123',
      ALLOW_FALLBACK_ARCHIVE: 'false',
    };
    const { ctx } = makeCtx();

    // 1. Health check
    const health = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/health'),
      env,
      ctx,
    );
    expect(health.status).toBe(200);
    expect((await health.json()) as { ok: boolean }).toMatchObject({ ok: true });

    // 2. Reject unauthenticated upload
    const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
    const unauth = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/upload/images/content/idols/card/1040010990.jpg', {
        method: 'PUT',
        body: payload,
      }),
      env,
      ctx,
    );
    expect(unauth.status).toBe(401);

    // 3. Authenticated upload succeeds
    const upload = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/upload/images/content/idols/card/1040010990.jpg', {
        method: 'PUT',
        headers: { Authorization: 'Bearer test-token-123', 'Content-Type': 'image/jpeg' },
        body: payload,
      }),
      env,
      ctx,
    );
    expect(upload.status).toBe(200);

    // 4. Read full asset & Range request
    const fullResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/assets/images/content/idols/card/1040010990.jpg'),
      env,
      ctx,
    );
    expect(fullResp.status).toBe(200);
    expect(fullResp.headers.get('X-Asset-Source')).toBe('r2-hit');
    expect((await fullResp.arrayBuffer()).byteLength).toBe(10);

    const rangeResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/assets/images/content/idols/card/1040010990.jpg', {
        headers: { Range: 'bytes=2-5' },
      }),
      env,
      ctx,
    );
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect((await rangeResp.arrayBuffer()).byteLength).toBe(4);

    // 5. Upsert catalog and verify GET /catalog
    const upsert = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/catalog/upsert', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token-123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          group: 'produceIdolEvents',
          entry: {
            thumb: 'images/content/idols/icon/1040010990.png',
            characterId: '1',
            name: '【自采新卡】櫻木真乃',
            openAt: 1797000000,
            communications: [{ name: '第1話', title: 'テスト', jsonPath: 'produce_events/200109901.json' }],
          },
        }),
      }),
      env,
      ctx,
    );
    expect(upsert.status).toBe(200);
    expect((await upsert.json()) as { added: number; changed: boolean }).toMatchObject({
      added: 1,
      changed: true,
    });

    // Repeat identical upsert reports added=0, changed=false
    const repeatUpsert = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/catalog/upsert', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token-123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          group: 'produceIdolEvents',
          entry: {
            thumb: 'images/content/idols/icon/1040010990.png',
            characterId: '1',
            name: '【自采新卡】櫻木真乃',
            openAt: 1797000000,
            communications: [{ name: '第1話', title: 'テスト', jsonPath: 'produce_events/200109901.json' }],
          },
        }),
      }),
      env,
      ctx,
    );
    expect(repeatUpsert.status).toBe(200);
    expect((await repeatUpsert.json()) as { added: number; changed: boolean }).toMatchObject({
      added: 0,
      changed: false,
    });

    const catResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/catalog'),
      env,
      ctx,
    );
    expect(catResp.status).toBe(200);
    const catJson = (await catResp.json()) as { produceIdolEvents: Array<{ name: string }> };
    expect(catJson.produceIdolEvents).toHaveLength(1);
    expect(catJson.produceIdolEvents[0].name).toBe('【自采新卡】櫻木真乃');
  });

  it('lists archived S-card whisper voices in natural order and merges optional titles', async () => {
    const bucket = new MemoryR2Bucket();
    const env: GatewayEnv = {
      ASSETS_BUCKET: bucket,
      ADMIN_TOKEN: 'whisper-secret',
      ALLOW_FALLBACK_ARCHIVE: 'false',
    };
    const { ctx } = makeCtx();
    const m4aBytes = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 1, 2]);

    for (const name of ['10.m4a', '2.m4a', '1.m4a']) {
      const up = await handleGatewayRequest(
        new Request(`https://assets.283-studio.org/api/upload/sounds/voice/whisper/2040120190/${name}`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer whisper-secret', 'Content-Type': 'audio/mp4' },
          body: m4aBytes,
        }),
        env,
        ctx,
      );
      expect(up.status).toBe(200);
    }

    // Index returns archived supportIdolIds
    const idxResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/whisper/index'),
      env,
      ctx,
    );
    expect(idxResp.status).toBe(200);
    expect((await idxResp.json()) as { supportIdolIds: string[] }).toMatchObject({
      ok: true,
      count: 1,
      supportIdolIds: ['2040120190'],
    });

    // Reject unauthenticated meta update
    const badMeta = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/whisper/2040120190/meta', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ titles: { '1.m4a': 'トラック1' } }),
      }),
      env,
      ctx,
    );
    expect(badMeta.status).toBe(401);

    // Authenticated meta update succeeds
    const okMeta = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/whisper/2040120190/meta', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer whisper-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ titles: { '1.m4a': '序章・ささやき' } }),
      }),
      env,
      ctx,
    );
    expect(okMeta.status).toBe(200);

    // List tracks naturally sorted: 1.m4a, 2.m4a, 10.m4a
    const listResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/whisper/2040120190'),
      env,
      ctx,
    );
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as {
      ok: boolean;
      count: number;
      totalBytes: number;
      tracks: Array<{ filename: string; title: string; url: string }>;
    };
    expect(listJson.count).toBe(3);
    expect(listJson.totalBytes).toBe(30);
    expect(listJson.tracks.map((t) => t.filename)).toEqual(['1.m4a', '2.m4a', '10.m4a']);
    expect(listJson.tracks[0].title).toBe('序章・ささやき');
    expect(listJson.tracks[0].url).toBe('/assets/sounds/voice/whisper/2040120190/1.m4a');

    // Invalid ID rejected
    const badId = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/whisper/not-an-id'),
      env,
      ctx,
    );
    expect(badId.status).toBe(400);
  });

  it('collapses thumbless placeholder entries into real cards sharing jsonPath', () => {
    const placeholder = {
      name: '【待命名新卡 和泉爱依】S卡 #024',
      characterId: '019',
      openAt: 1790000000,
      communications: [
        { name: '第1話', title: 'Episode 01', jsonPath: 'produce_events/301902401.json' },
      ],
    };
    const realCard = {
      name: '【Still blue】和泉愛依',
      thumb: 'images/content/support_idols/icon/2040190220.png',
      characterId: '19',
      openAt: 1797000000,
      communications: [
        { name: '第1話', title: '心配だし', jsonPath: 'produce_events/301902401.json' },
      ],
    };
    const unmatched = {
      name: '【待命名新卡 八宫巡】S卡 #031',
      characterId: '003',
      communications: [
        { name: '第1話', title: 'Episode 01', jsonPath: 'produce_events/300303101.json' },
      ],
    };
    const wrongCharReal = {
      name: '【Other】Wrong',
      thumb: 'images/content/support_idols/icon/2040210999.png',
      characterId: '21',
      communications: [
        { name: '第1話', title: '别的角色', jsonPath: 'produce_events/300303101.json' },
      ],
    };

    // upsertOverrideEntry: placeholder first, real second
    let store = createEmptyOverrideStore();
    store = upsertOverrideEntry(store, 'supportIdolEvents', placeholder);
    store = upsertOverrideEntry(store, 'supportIdolEvents', realCard);
    expect(store.supportIdolEvents).toHaveLength(1);
    expect(store.supportIdolEvents[0].name).toBe('【Still blue】和泉愛依');
    expect(store.supportIdolEvents[0].thumb).toBe(realCard.thumb);
    expect(store.supportIdolEvents[0].openAt).toBe(1797000000);
    expect(store.supportIdolEvents[0].communications?.[0].title).toBe('心配だし');

    // upsertOverrideEntry: real first, placeholder second (never clobbers real fields)
    let storeRev = createEmptyOverrideStore();
    storeRev = upsertOverrideEntry(storeRev, 'supportIdolEvents', realCard);
    storeRev = upsertOverrideEntry(storeRev, 'supportIdolEvents', placeholder);
    expect(storeRev.supportIdolEvents).toHaveLength(1);
    expect(storeRev.supportIdolEvents[0].name).toBe('【Still blue】和泉愛依');
    expect(storeRev.supportIdolEvents[0].openAt).toBe(1797000000);
    expect(storeRev.supportIdolEvents[0].communications?.[0].title).toBe('心配だし');

    // mergeCatalogResponses: keeps unmatched placeholder and blocks cross-character collapse
    const merged = mergeCatalogResponses(
      { supportIdolEvents: [placeholder, unmatched] },
      { ...createEmptyOverrideStore(), supportIdolEvents: [realCard, wrongCharReal] },
    );
    const mergedList = merged.supportIdolEvents ?? [];
    expect(mergedList).toHaveLength(3);
    expect(mergedList.map((e) => e.name)).toEqual([
      '【待命名新卡 八宫巡】S卡 #031',
      '【Still blue】和泉愛依',
      '【Other】Wrong',
    ]);
    const ai = mergedList.find((e) => e.thumb === realCard.thumb);
    expect(ai?.communications?.[0].title).toBe('心配だし');
  });

  it('archives notice HTML/banners strictly in R2 with sandbox CSP and merges notice catalog chronologically', async () => {
    const bucket = new MemoryR2Bucket();
    const env: GatewayEnv = {
      ASSETS_BUCKET: bucket,
      ADMIN_TOKEN: 'notice-secret',
      ALLOW_FALLBACK_ARCHIVE: 'true',
      FALLBACK_CUSTOM_BASE: 'https://example.invalid/custom',
      FALLBACK_CACHE_BASE: 'https://example.invalid/cache',
    };
    const { ctx } = makeCtx();

    // 1. HTML validation boundaries
    const htmlBytes = new TextEncoder().encode('<div class="notice">お知らせ本文</div>');
    const nulBytes = new Uint8Array([0x3c, 0x00, 0x3e]);
    expect(isLikelyInvalidAssetPayload('announces/items/1001/index.html', 'text/html; charset=utf-8', htmlBytes)).toBe(false);
    expect(isLikelyInvalidAssetPayload('announces/items/1001/index.html', 'text/html', nulBytes)).toBe(true);
    expect(isLikelyInvalidAssetPayload('announces/items/1001/listBanner.png', 'text/html', htmlBytes)).toBe(true);

    // 2. Missing announces/* asset returns 404 immediately without fallback
    const missResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/assets/announces/items/9999/index.html'),
      env,
      ctx,
    );
    expect(missResp.status).toBe(404);

    // 3. Upload notice HTML & read back with nosniff + sandbox CSP
    const putResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/upload/announces/items/1001/index.html', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer notice-secret',
          'Content-Type': 'text/html; charset=utf-8',
        },
        body: htmlBytes,
      }),
      env,
      ctx,
    );
    expect(putResp.status).toBe(200);

    const getHtml = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/assets/announces/items/1001/index.html'),
      env,
      ctx,
    );
    expect(getHtml.status).toBe(200);
    expect(getHtml.headers.get('Content-Security-Policy')).toBe('sandbox');
    expect(getHtml.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(getHtml.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(await getHtml.text()).toContain('お知らせ本文');

    // 4. Upsert notice catalog + search index, verify chronological sort and tab union
    const up1 = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/announces/upsert', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer notice-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          items: [
            {
              id: '1001',
              title: '古いお知らせ',
              announceType: 'gasha',
              tabs: ['update'],
              openAt: 1700000000,
              updatedAt: 1700000010,
              htmlPath: 'announces/items/1001/index.html',
            },
            {
              id: '1002',
              title: '新しいお知らせ',
              announceType: 'campaign',
              tabs: ['topics'],
              openAt: 1798000000,
              updatedAt: 1798000010,
              htmlPath: 'announces/items/1002/index.html',
            },
          ],
          searchTexts: {
            '1001': 'ガシャ 開催 の お知らせ',
            '1002': 'HAPPY BIRTHDAY 甘奈 スタンプガシャ',
          },
        }),
      }),
      env,
      ctx,
    );
    expect(up1.status).toBe(200);
    const up1Json = (await up1.json()) as { added: number; totalCount: number; searchIndexed: number };
    expect(up1Json.added).toBe(2);
    expect(up1Json.totalCount).toBe(2);
    expect(up1Json.searchIndexed).toBe(2);

    // Union tabs on existing notice 1002
    const up2 = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/announces/upsert', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer notice-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          items: [
            {
              id: '1002',
              title: '新しいお知らせ',
              announceType: 'campaign',
              tabs: ['update'],
              openAt: 1798000000,
              updatedAt: 1798000010,
              htmlPath: 'announces/items/1002/index.html',
            },
          ],
        }),
      }),
      env,
      ctx,
    );
    expect(up2.status).toBe(200);

    const catResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/announces/catalog'),
      env,
      ctx,
    );
    expect(catResp.status).toBe(200);
    const catJson = (await catResp.json()) as {
      totalCount: number;
      items: Array<{ id: string; tabs: string[] }>;
    };
    expect(catJson.totalCount).toBe(2);
    expect(catJson.items.map((x) => x.id)).toEqual(['1002', '1001']);
    expect(catJson.items[0].tabs).toEqual(['topics', 'update']);

    const searchResp = await handleGatewayRequest(
      new Request('https://assets.283-studio.org/api/announces/search-index'),
      env,
      ctx,
    );
    expect(searchResp.status).toBe(200);
    const searchJson = (await searchResp.json()) as { count: number; texts: Record<string, string> };
    expect(searchJson.count).toBe(2);
    expect(searchJson.texts['1002']).toContain('甘奈');
  });
});
