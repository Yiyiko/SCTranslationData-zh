import fs from 'node:fs';
import path from 'node:path';
import {
  buildCanonicalStoryRelPath,
  exportRawJsonToBlankCsv,
  extractCategoryAndId,
  findCharacterByGameCode,
  isStoryPath,
  normalizeArcOrCardFolder,
  normalizeStoryPath,
  type PlaceholderChapterRecord,
  type RawStoryJsonItem,
  type StoryBaseRecord,
  type StorySubCategory,
} from '../packages/lint-core/index.js';
import { readTextUtf8, writeTextUtf8 } from './fs-utils.js';

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);

const SC_VIEWER_NAME_API = 'https://service.sc-viewer.top/name';
const SC_VIEWER_CACHE_BASE = 'https://service.sc-viewer.top/convert/cache';

const UNIT_ID_BY_SCV: Record<string, string> = {
  '1': 'illumination_stars',
  '2': 'lantica',
  '3': 'houkago_climax_girls',
  '4': 'alstroemeria',
  '5': 'straylight',
  '6': 'noctchill',
  '7': 'shhis',
  '8': 'cometik',
};

interface ScvComm {
  name?: string;
  title?: string;
  jsonPath?: string;
}

interface ScvEntry {
  thumb?: string;
  unitId?: string;
  characterId?: string;
  openAt?: number;
  name?: string;
  communications?: ScvComm[];
}

interface ScvCatalogResponse {
  produceIdolEvents?: ScvEntry[];
  supportIdolEvents?: ScvEntry[];
  gameEvents?: ScvEntry[];
  specialEvents?: ScvEntry[];
  characterEvents?: ScvEntry[];
}

function unixToJstDate(openAt: number | undefined): string | null {
  if (!openAt || openAt <= 0) return null;
  // Convert to JST (UTC+9) YYYY-MM-DD
  const d = new Date((openAt + 9 * 3600) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseArtworkFromThumb(
  groupKey: string,
  thumb: string | undefined,
): {
  cardCode: string | null;
  thumbPath: string | null;
  cardArtPath: string | null;
  fesArtPath: string | null;
} {
  if (!thumb) {
    return { cardCode: null, thumbPath: null, cardArtPath: null, fesArtPath: null };
  }
  const cleanThumb = thumb.replace(/^\/+/, '');
  const idolMatch = /images\/content\/idols\/icon\/(\d+)\.png$/i.exec(cleanThumb);
  if (idolMatch) {
    const code = idolMatch[1];
    return {
      cardCode: code,
      thumbPath: cleanThumb,
      cardArtPath: `images/content/idols/card/${code}.jpg`,
      fesArtPath: `images/content/idols/fes_card/${code}.jpg`,
    };
  }
  const supMatch = /images\/content\/support_idols\/icon\/(\d+)\.png$/i.exec(cleanThumb);
  if (supMatch) {
    const code = supMatch[1];
    return {
      cardCode: code,
      thumbPath: cleanThumb,
      cardArtPath: `images/content/support_idols/card/${code}.jpg`,
      fesArtPath: null,
    };
  }
  const evMatch = /images\/content\/game_event\/banner\/(\d+)\.png$/i.exec(cleanThumb);
  if (evMatch) {
    const code = evMatch[1];
    return {
      cardCode: code,
      thumbPath: cleanThumb,
      cardArtPath: cleanThumb,
      fesArtPath: null,
    };
  }
  const anyCode = /(\d{5,12})\.(?:png|jpg|webp)$/i.exec(cleanThumb);
  return {
    cardCode: anyCode ? anyCode[1] : null,
    thumbPath: cleanThumb,
    cardArtPath: groupKey === 'gameEvents' ? cleanThumb : null,
    fesArtPath: null,
  };
}

function subCatForGroup(groupKey: string, cat: string): StorySubCategory {
  if (groupKey === 'produceIdolEvents') return 'p_card';
  if (groupKey === 'supportIdolEvents') return 's_card';
  if (groupKey === 'gameEvents') return 'event';
  if (groupKey === 'specialEvents' || cat === 'special_communications') return 'special';
  if (cat === 'produce_events') return 'produce_arc';
  return 'daily_misc';
}

function typeLabelForGroup(groupKey: string, cat: string): string {
  if (groupKey === 'gameEvents') return '活动剧情';
  if (groupKey === 'specialEvents' || cat === 'special_communications') return '特别剧情';
  if (cat === 'mypage_communications') return '主页剧情';
  return '角色剧情';
}

async function fetchJsonWithRetry<T>(url: string, retries = 2): Promise<T> {
  let lastErr: Error | null = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'SCTranslationData-zh-Sync/1.1' },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
      return (await resp.json()) as T;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (i < retries) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
  throw lastErr ?? new Error(`Failed to fetch ${url}`);
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const baseCatalogPath = path.join(ROOT, 'meta', 'story-base-catalog.json');
  const baseDoc = JSON.parse(readTextUtf8(baseCatalogPath)) as {
    version: number;
    generatedAt: string;
    stories: StoryBaseRecord[];
    placeholders?: PlaceholderChapterRecord[];
  };
  const byInfo = new Map<string, StoryBaseRecord>(baseDoc.stories.map((s) => [s.infoPath, s]));
  const placeholderMap = new Map<string, PlaceholderChapterRecord>();

  console.info(`[sync:sc-viewer] Fetching master catalog from ${SC_VIEWER_NAME_API} ...`);
  const scv = await fetchJsonWithRetry<ScvCatalogResponse>(SC_VIEWER_NAME_API);

  let cardCodesAttached = 0;
  let datesFilled = 0;
  let datesCorrected = 0;
  let newStoriesAdded = 0;
  const templatesToFetch: Array<{ infoPath: string; cat: string; storyId: string }> = [];

  const groups: Array<{ key: keyof ScvCatalogResponse; list: ScvEntry[] }> = [
    { key: 'produceIdolEvents', list: scv.produceIdolEvents ?? [] },
    { key: 'supportIdolEvents', list: scv.supportIdolEvents ?? [] },
    { key: 'gameEvents', list: scv.gameEvents ?? [] },
    { key: 'specialEvents', list: scv.specialEvents ?? [] },
    { key: 'characterEvents', list: scv.characterEvents ?? [] },
  ];

  for (const { key, list } of groups) {
    for (const item of list) {
      const releaseDate = unixToJstDate(item.openAt);
      const art = parseArtworkFromThumb(key, item.thumb);
      const charCode = item.characterId ? String(item.characterId).padStart(2, '0') : null;
      const charDef = charCode ? findCharacterByGameCode(charCode) : null;
      const unitId = charDef?.unitId ?? (item.unitId ? UNIT_ID_BY_SCV[String(item.unitId)] : undefined) ?? 'other';
      const rawName = (item.name ?? '').trim();
      const comms = item.communications ?? [];

      // If a card/arc on sc-viewer.top has 0 communications yet, create a placeholder chapter record
      // so 100% of cards appear in the catalog with cardCode, date, and HD artwork!
      if (comms.length === 0 && rawName) {
        const cardOrEventName =
          key === 'produceIdolEvents' || key === 'supportIdolEvents'
            ? normalizeArcOrCardFolder(rawName, charDef?.nameJp)
            : rawName;
        const catGuess = key === 'gameEvents' ? 'game_event_communications' : 'produce_events';
        const subCategory = subCatForGroup(key, catGuess);
        const typeLabel = typeLabelForGroup(key, catGuess);
        const placeholderKey = art.cardCode
          ? `placeholder:${key}:${art.cardCode}`
          : `placeholder:${key}:${charDef?.id ?? 'other'}:${cardOrEventName}`;
        placeholderMap.set(placeholderKey, {
          chapterKey: placeholderKey,
          unitId,
          charId: charDef?.id ?? null,
          charNameJp: charDef?.nameJp ?? null,
          charNameZh: charDef?.nameZh ?? null,
          subCategory,
          typeLabel,
          title: cardOrEventName,
          releaseDate,
          cardCode: art.cardCode,
          thumbPath: art.thumbPath,
          cardArtPath: art.cardArtPath,
          fesArtPath: art.fesArtPath,
        });
        continue;
      }

      for (const comm of comms) {
        if (!comm.jsonPath) continue;
        const infoPath = normalizeStoryPath(comm.jsonPath);
        if (!isStoryPath(infoPath)) continue;

        const { cat, storyId } = extractCategoryAndId(infoPath);
        const existing = byInfo.get(infoPath);

        if (existing) {
          // Attach cardCode & HD artwork paths (prefer produceIdolEvents/supportIdolEvents/gameEvents over characterEvents)
          if (art.cardCode && (!existing.cardCode || key !== 'characterEvents')) {
            if (!existing.cardCode) cardCodesAttached += 1;
            existing.cardCode = art.cardCode;
          }
          if (art.thumbPath && (!existing.thumbPath || key !== 'characterEvents')) {
            existing.thumbPath = art.thumbPath;
          }
          if (art.cardArtPath && (!existing.cardArtPath || key !== 'characterEvents')) {
            existing.cardArtPath = art.cardArtPath;
          }
          if (art.fesArtPath && !existing.fesArtPath) {
            existing.fesArtPath = art.fesArtPath;
          }

          // Fix wrong/missing release dates using authoritative openAt timestamp
          if (releaseDate) {
            if (!existing.releaseDate) {
              existing.releaseDate = releaseDate;
              datesFilled += 1;
            } else if (existing.releaseDate !== releaseDate && key !== 'characterEvents') {
              existing.releaseDate = releaseDate;
              datesCorrected += 1;
            }
          }

          // Update card/event/arc name, subCategory, chapterKey, and suggestedPath cleanly
          const isGenericName =
            !existing.cardOrEventName ||
            existing.cardOrEventName === existing.typeLabel ||
            existing.cardOrEventName === '—' ||
            /^(?:角色剧情|活动剧情|特别剧情|培育剧情|主页剧情|其他剧情)$/.test(existing.cardOrEventName) ||
            /^【待命名新卡\s|\b新剧情\s*\(|^待命名/.test(existing.cardOrEventName);

          const authoritativeGroup = key === 'produceIdolEvents' || key === 'supportIdolEvents' || key === 'gameEvents';
          if (rawName && (authoritativeGroup || isGenericName)) {
            existing.cardOrEventName =
              key === 'produceIdolEvents' || key === 'supportIdolEvents'
                ? normalizeArcOrCardFolder(rawName, charDef?.nameJp)
                : rawName;
          }
          if (comm.title && (!existing.title || existing.title === existing.storyId)) {
            existing.title = comm.name ? `${comm.name} ${comm.title}`.trim() : comm.title.trim();
          }

          if (authoritativeGroup || isGenericName) {
            existing.subCategory = subCatForGroup(key, cat);
            existing.typeLabel = typeLabelForGroup(key, cat);
            if (!existing.charId && charDef) {
              existing.charId = charDef.id;
              existing.charNameJp = charDef.nameJp;
              existing.charNameZh = charDef.nameZh;
              existing.unitId = charDef.unitId;
            }
            const nextChapterKey =
              cat === 'game_event_communications'
                ? `event:${existing.cardOrEventName}`
                : cat === 'produce_events'
                  ? `pe:${existing.charId ?? 'other'}:${existing.cardOrEventName}`
                  : cat === 'special_communications' || cat === 'character_special_communications'
                    ? `sp:${existing.cardOrEventName}`
                    : `${cat}:${existing.charId ?? 'other'}:${existing.cardOrEventName}`;
            existing.chapterKey = nextChapterKey;
            existing.suggestedPath = buildCanonicalStoryRelPath({
              cat,
              storyId,
              charNameJp: existing.charNameJp ?? charDef?.nameJp ?? null,
              cardOrEventName: existing.cardOrEventName,
              episodeTitle: existing.title,
              part: existing.part,
            });
          }

          // Ensure template exists on disk
          const tplPath = path.join(ROOT, 'templates', 'story', cat, `${storyId}.csv`);
          if (!fs.existsSync(tplPath)) {
            templatesToFetch.push({ infoPath, cat, storyId });
          }
        } else {
          // Brand-new missing card / event story discovered from sc-viewer.top!
          const cardOrEventName =
            key === 'produceIdolEvents' || key === 'supportIdolEvents'
              ? normalizeArcOrCardFolder(rawName, charDef?.nameJp)
              : rawName || storyId.slice(0, -2);
          const epTitle = comm.name && comm.title
            ? `${comm.name}-${comm.title}`
            : (comm.title || comm.name || storyId).trim();
          const part = storyId.slice(-2).padStart(2, '0');
          const subCategory = subCatForGroup(key, cat);
          const typeLabel = typeLabelForGroup(key, cat);

          const chapterKey =
            cat === 'game_event_communications'
              ? `event:${cardOrEventName}`
              : cat === 'produce_events'
                ? `pe:${charDef?.id ?? 'other'}:${cardOrEventName}`
                : `${cat}:${charDef?.id ?? 'other'}:${cardOrEventName}`;

          const suggestedPath = buildCanonicalStoryRelPath({
            cat,
            storyId,
            charNameJp: charDef?.nameJp ?? null,
            cardOrEventName,
            episodeTitle: epTitle,
            part,
          });

          const newRec: StoryBaseRecord = {
            infoPath,
            storyId,
            cat,
            unitId,
            charId: charDef?.id ?? null,
            charNameJp: charDef?.nameJp ?? null,
            charNameZh: charDef?.nameZh ?? null,
            subCategory,
            typeLabel,
            chapterKey,
            cardOrEventName,
            title: epTitle,
            titleZh: '',
            part,
            releaseDate,
            timelineOrder: 900000,
            totalLines: 0,
            suggestedPath,
            cardCode: art.cardCode,
            thumbPath: art.thumbPath,
            cardArtPath: art.cardArtPath,
            fesArtPath: art.fesArtPath,
          };

          byInfo.set(infoPath, newRec);
          newStoriesAdded += 1;
          if (art.cardCode) cardCodesAttached += 1;
          templatesToFetch.push({ infoPath, cat, storyId });
        }
      }
    }
  }

  // Fetch raw story JSONs for newly discovered or template-missing stories (cap per run at 80 for safety)
  let templatesDownloaded = 0;
  for (const item of templatesToFetch.slice(0, 80)) {
    const tplPath = path.join(ROOT, 'templates', 'story', item.cat, `${item.storyId}.csv`);
    if (fs.existsSync(tplPath)) continue;
    try {
      const rawUrl = `${SC_VIEWER_CACHE_BASE}/json/${item.infoPath}`;
      const entries = await fetchJsonWithRetry<RawStoryJsonItem[]>(rawUrl, 1);
      if (Array.isArray(entries) && entries.length > 0) {
        const blankCsv = exportRawJsonToBlankCsv(entries, item.infoPath, '');
        writeTextUtf8(tplPath, blankCsv);
        const rec = byInfo.get(item.infoPath);
        if (rec && rec.totalLines === 0) {
          rec.totalLines = entries.filter((e) => e.text || e.select).length;
        }
        templatesDownloaded += 1;
      }
    } catch {
      // Raw JSON may not be cached yet on sc-viewer; skip gracefully and retry on next daily sync
    }
  }

  // Anti-collapse safeguard: ensure remaining generic buckets never merge unrelated cards/events together
  for (const rec of byInfo.values()) {
    if (
      rec.chapterKey.endsWith(':角色剧情') ||
      rec.chapterKey === 'sp:特别剧情' ||
      rec.chapterKey === 'event:活动剧情'
    ) {
      const prefix = rec.storyId.length > 2 ? rec.storyId.slice(0, -2) : rec.storyId;
      rec.chapterKey = `${rec.cat}:${rec.charId ?? 'other'}:ch_${prefix}`;
    }
  }

  // Save sorted story-base-catalog.json (including all placeholder cards/arcs)
  const updatedStories = Array.from(byInfo.values()).sort((a, b) => a.infoPath.localeCompare(b.infoPath));
  const placeholders = Array.from(placeholderMap.values()).sort((a, b) =>
    a.chapterKey.localeCompare(b.chapterKey),
  );
  writeTextUtf8(
    baseCatalogPath,
    JSON.stringify(
      {
        version: baseDoc.version ?? 1,
        generatedAt: new Date().toISOString(),
        stories: updatedStories,
        placeholders,
      },
      null,
      2,
    ) + '\n',
  );

  console.info(
    `[sync:sc-viewer] Completed in ${((Date.now() - t0) / 1000).toFixed(1)}s: ` +
      `total=${updatedStories.length}, placeholders=${placeholders.length}, newStories=${newStoriesAdded}, cardCodesAttached=${cardCodesAttached}, ` +
      `datesFilled=${datesFilled}, datesCorrected=${datesCorrected}, templatesDownloaded=${templatesDownloaded}`,
  );
}

main().catch((err) => {
  console.error('[sync:sc-viewer] Failed:', err);
  process.exit(1);
});
