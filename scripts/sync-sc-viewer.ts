import fs from 'node:fs';
import path from 'node:path';
import {
  buildCanonicalStoryRelPath,
  exportRawJsonToBlankCsv,
  extractCategoryAndId,
  findCharacterByAnyName,
  findCharacterByGameCode,
  isStoryPath,
  normalizeArcOrCardFolder,
  normalizeStoryPath,
  type CharacterDef,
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

const AXE8_UNIT_META: Record<
  string,
  { unitId: string; unitLabel: string; releaseDate: string | null; expectedParts: number }
> = {
  '0': { unitId: 'other', unitLabel: 'プロローグ', releaseDate: '2026-08-28', expectedParts: 5 },
  '1': { unitId: 'illumination_stars', unitLabel: 'illumination STARS', releaseDate: '2026-09-07', expectedParts: 7 },
  '2': { unitId: 'lantica', unitLabel: "L'Antica", releaseDate: '2026-11-27', expectedParts: 7 },
  '3': { unitId: 'houkago_climax_girls', unitLabel: '放課後クライマックスガールズ', releaseDate: '2026-09-29', expectedParts: 7 },
  '4': { unitId: 'alstroemeria', unitLabel: 'ALSTROEMERIA', releaseDate: '2026-08-28', expectedParts: 7 },
  '5': { unitId: 'straylight', unitLabel: 'Straylight', releaseDate: null, expectedParts: 7 },
  '6': { unitId: 'noctchill', unitLabel: 'noctchill', releaseDate: '2026-10-30', expectedParts: 7 },
  '7': { unitId: 'shhis', unitLabel: 'SHHis', releaseDate: null, expectedParts: 7 },
  '8': { unitId: 'cometik', unitLabel: 'CoMETIK', releaseDate: null, expectedParts: 7 },
};

/**
 * Known scenario events published after service.sc-viewer.top/name stopped updating gameEvents (4001086).
 * New events discovered via direct cache probing (4001101+) will also be auto-imported automatically.
 */
const KNOWN_EVENT_OVERRIDES: Record<
  string,
  { name: string; releaseDate: string; unitId: string }
> = {
  '4001100': {
    name: '寒空ぽかぽか散歩旅',
    releaseDate: '2026-12-08',
    unitId: 'other',
  },
};

const KNOWN_SEASONAL_SPECIAL_OVERRIDES: Record<
  string,
  { name: string; releaseDate: string; maxIndex: number }
> = {
  '4902900': {
    name: '2026クリスマス スペシャルコミュ (2026圣诞剧情)',
    releaseDate: '2026-12-11',
    maxIndex: 70,
  },
};

function inferCharFromRawEntries(entries: RawStoryJsonItem[]): CharacterDef | null {
  for (const raw of entries) {
    const item = raw as Record<string, unknown>;
    if (typeof item.charLabel === 'string') {
      const byLabel = findCharacterByAnyName(item.charLabel);
      if (byLabel) return byLabel;
    }
    if (typeof item.charId === 'string' && /^\d{2,3}$/.test(item.charId)) {
      const byCode = findCharacterByGameCode(item.charId);
      if (byCode) return byCode;
    }
    if (typeof raw.speaker === 'string') {
      const bySpeaker = findCharacterByAnyName(raw.speaker);
      if (bySpeaker) return bySpeaker;
    }
  }
  return null;
}

function todayJstDate(): string {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function firstTextSnippet(entries: RawStoryJsonItem[], fallback: string): string {
  for (const e of entries) {
    const raw = (e.text ?? e.select ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (raw) return raw.length > 42 ? raw.slice(0, 42) : raw;
  }
  return fallback;
}

async function tryFetchRawStoryJson(infoPath: string): Promise<RawStoryJsonItem[] | null> {
  try {
    const resp = await fetch(`${SC_VIEWER_CACHE_BASE}/json/${infoPath}`, {
      headers: { 'User-Agent': 'SCTranslationData-zh-Sync/1.2' },
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as unknown;
    return Array.isArray(data) && data.length > 0 ? (data as RawStoryJsonItem[]) : null;
  } catch {
    return null;
  }
}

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

  // ---------------------------------------------------------------------------
  // Direct Cache Discovery & Normalization for:
  // 1) A.X.E.8. (AXE8) unit stories: produce_events/3000[0-8]00101..07.json
  // 2) New scenario / cross-unit events: game_event_communications/4001xxx01..12.json
  // (service.sc-viewer.top/name lags behind convert/cache/json/ for these!)
  // ---------------------------------------------------------------------------
  let axe8Normalized = 0;
  const jstToday = todayJstDate();

  // 1A. Probe unreleased or incomplete AXE8 units (e.g. Straylight=5, SHHis=7, CoMETIK=8)
  for (const [digit, meta] of Object.entries(AXE8_UNIT_META)) {
    const existingCount = Array.from(byInfo.keys()).filter((k) =>
      k.startsWith(`produce_events/3000${digit}001`),
    ).length;
    if (existingCount >= meta.expectedParts) continue;

    // Quick-check part 01 first to avoid unnecessary probes for unreleased units
    const ep01Path = `produce_events/3000${digit}00101.json`;
    const ep01Entries = byInfo.has(ep01Path) ? null : await tryFetchRawStoryJson(ep01Path);
    if (!byInfo.has(ep01Path) && !ep01Entries) continue;

    for (let partNum = 1; partNum <= 9; partNum++) {
      const partStr = String(partNum).padStart(2, '0');
      const storyId = `3000${digit}001${partStr}`;
      const infoPath = `produce_events/${storyId}.json`;
      if (byInfo.has(infoPath)) continue;

      const entries = partNum === 1 && ep01Entries ? ep01Entries : await tryFetchRawStoryJson(infoPath);
      if (!entries) {
        if (partNum > meta.expectedParts) break;
        continue;
      }

      const tplPath = path.join(ROOT, 'templates', 'story', 'produce_events', `${storyId}.csv`);
      if (!fs.existsSync(tplPath)) {
        writeTextUtf8(tplPath, exportRawJsonToBlankCsv(entries, infoPath, ''));
        templatesDownloaded += 1;
      }

      const cardOrEventName = `A.X.E.8.編 (AXE8) · ${meta.unitLabel}`;
      const epTitle = firstTextSnippet(entries, `第${partNum}話`);
      const rec: StoryBaseRecord = {
        infoPath,
        storyId,
        cat: 'produce_events',
        unitId: meta.unitId,
        charId: null,
        charNameJp: null,
        charNameZh: null,
        subCategory: 'produce_arc',
        typeLabel: '培育剧情',
        chapterKey: `axe8:${meta.unitId}`,
        cardOrEventName,
        title: epTitle,
        titleZh: '',
        part: partStr,
        releaseDate: meta.releaseDate ?? jstToday,
        timelineOrder: 905000 + Number(digit) * 20 + partNum,
        totalLines: entries.filter((e) => e.text || e.select).length,
        suggestedPath: buildCanonicalStoryRelPath({
          cat: 'produce_events',
          storyId,
          charNameJp: meta.unitLabel,
          cardOrEventName: 'A.X.E.8.編 (AXE8)',
          episodeTitle: epTitle,
          part: partStr,
        }),
      };
      byInfo.set(infoPath, rec);
      newStoriesAdded += 1;
    }
  }

  // 1B. Normalize ALL existing AXE8 stories into clean unified unit chapters under produce_arc
  for (const rec of byInfo.values()) {
    const axeMatch = /^3000([0-8])001(\d{2})$/.exec(rec.storyId);
    if (rec.cat !== 'produce_events' || !axeMatch) continue;
    const digit = axeMatch[1];
    const partStr = axeMatch[2];
    const meta = AXE8_UNIT_META[digit];
    if (!meta) continue;

    const cardOrEventName = `A.X.E.8.編 (AXE8) · ${meta.unitLabel}`;
    rec.unitId = meta.unitId;
    rec.charId = null;
    rec.charNameJp = null;
    rec.charNameZh = null;
    rec.subCategory = 'produce_arc';
    rec.typeLabel = '培育剧情';
    rec.chapterKey = `axe8:${meta.unitId}`;
    rec.cardOrEventName = cardOrEventName;
    rec.part = partStr;
    if (meta.releaseDate) {
      rec.releaseDate = meta.releaseDate;
    } else if (!rec.releaseDate) {
      rec.releaseDate = jstToday;
    }
    rec.suggestedPath = buildCanonicalStoryRelPath({
      cat: 'produce_events',
      storyId: rec.storyId,
      charNameJp: meta.unitLabel,
      cardOrEventName: 'A.X.E.8.編 (AXE8)',
      episodeTitle: rec.title,
      part: partStr,
    });
    axe8Normalized += 1;
  }

  // 2. Auto-discover latest scenario / cross-unit events (4001xxx01..12) directly from cache
  let max4001Prefix = 4001099;
  for (const rec of byInfo.values()) {
    if (rec.cat === 'game_event_communications' && /^4001\d{5}$/.test(rec.storyId)) {
      const p = Number(rec.storyId.slice(0, 7));
      if (p > max4001Prefix) max4001Prefix = p;
    }
  }

  for (let prefixNum = max4001Prefix + 1; prefixNum <= max4001Prefix + 3; prefixNum++) {
    const prefix = String(prefixNum);
    const ep01Path = `game_event_communications/${prefix}01.json`;
    const ep01Entries = await tryFetchRawStoryJson(ep01Path);
    if (!ep01Entries) continue;

    const known = KNOWN_EVENT_OVERRIDES[prefix];
    const eventName = known?.name ?? `新活动剧情 (${prefix})`;
    const eventDate = known?.releaseDate ?? jstToday;
    const eventUnit = known?.unitId ?? 'other';

    for (let epNum = 1; epNum <= 12; epNum++) {
      const partStr = String(epNum).padStart(2, '0');
      const storyId = `${prefix}${partStr}`;
      const infoPath = `game_event_communications/${storyId}.json`;
      if (byInfo.has(infoPath)) continue;

      const entries = epNum === 1 ? ep01Entries : await tryFetchRawStoryJson(infoPath);
      if (!entries) break;

      const tplPath = path.join(ROOT, 'templates', 'story', 'game_event_communications', `${storyId}.csv`);
      if (!fs.existsSync(tplPath)) {
        writeTextUtf8(tplPath, exportRawJsonToBlankCsv(entries, infoPath, ''));
        templatesDownloaded += 1;
      }

      const epTitle = firstTextSnippet(entries, `第${epNum}話`);
      const rec: StoryBaseRecord = {
        infoPath,
        storyId,
        cat: 'game_event_communications',
        unitId: eventUnit,
        charId: null,
        charNameJp: null,
        charNameZh: null,
        subCategory: 'event',
        typeLabel: '活动剧情',
        chapterKey: `event:${eventName}`,
        cardOrEventName: eventName,
        title: epTitle,
        titleZh: '',
        part: partStr,
        releaseDate: eventDate,
        timelineOrder: 906000 + (prefixNum - 4001000) * 20 + epNum,
        totalLines: entries.filter((e) => e.text || e.select).length,
        suggestedPath: buildCanonicalStoryRelPath({
          cat: 'game_event_communications',
          storyId,
          cardOrEventName: eventName,
          episodeTitle: epTitle,
          part: partStr,
        }),
      };
      byInfo.set(infoPath, rec);
      newStoriesAdded += 1;
    }
  }

  // Ensure known event overrides stay cleanly applied if already present
  for (const [prefix, meta] of Object.entries(KNOWN_EVENT_OVERRIDES)) {
    for (const rec of byInfo.values()) {
      if (rec.cat === 'game_event_communications' && rec.storyId.startsWith(prefix)) {
        rec.cardOrEventName = meta.name;
        rec.chapterKey = `event:${meta.name}`;
        rec.releaseDate = meta.releaseDate;
        rec.unitId = meta.unitId;
        rec.subCategory = 'event';
        rec.typeLabel = '活动剧情';
        rec.suggestedPath = buildCanonicalStoryRelPath({
          cat: 'game_event_communications',
          storyId: rec.storyId,
          cardOrEventName: meta.name,
          episodeTitle: rec.title,
          part: rec.part,
        });
      }
    }
  }

  // 3. Auto-discover seasonal special_communications series (e.g., 4902900 = 2026 Christmas, plus future 4903100+)
  let max490Major = 49030;
  for (const rec of byInfo.values()) {
    if (
      (rec.cat === 'special_communications' || rec.cat === 'game_event_communications') &&
      /^490\d{6}$/.test(rec.storyId)
    ) {
      const major = Number(rec.storyId.slice(0, 5));
      if (major > max490Major && major < 49099) max490Major = major;
    }
  }

  const seasonalPrefixesToCheck = new Set<string>(Object.keys(KNOWN_SEASONAL_SPECIAL_OVERRIDES));
  for (let m = max490Major + 1; m <= max490Major + 2; m++) {
    seasonalPrefixesToCheck.add(`${m}00`);
  }

  for (const prefix of seasonalPrefixesToCheck) {
    const known = KNOWN_SEASONAL_SPECIAL_OVERRIDES[prefix];
    // Quick check if opening or ep 01/02 exists before scanning full range
    const existingForPrefix = Array.from(byInfo.keys()).filter(
      (k) =>
        k.startsWith(`special_communications/${prefix}`) ||
        k.startsWith(`game_event_communications/${prefix}`),
    ).length;
    if (!known && existingForPrefix > 0) continue;
    if (known && existingForPrefix >= 61) continue;

    const probePrologue = await tryFetchRawStoryJson(`game_event_communications/${prefix}01.json`);
    const probeEp01 = await tryFetchRawStoryJson(`special_communications/${prefix}01.json`);
    const probeEp02 = await tryFetchRawStoryJson(`special_communications/${prefix}02.json`);
    if (!probePrologue && !probeEp01 && !probeEp02) continue;

    const seriesName = known?.name ?? `季节特别剧情 (${prefix})`;
    const seriesDate = known?.releaseDate ?? jstToday;
    const maxIdx = known?.maxIndex ?? 65;

    // Optional opening in game_event_communications/${prefix}00..01
    for (const opPart of ['00', '01']) {
      const storyId = `${prefix}${opPart}`;
      const infoPath = `game_event_communications/${storyId}.json`;
      if (byInfo.has(infoPath)) continue;
      const entries = opPart === '01' ? probePrologue : await tryFetchRawStoryJson(infoPath);
      if (!entries) continue;

      const tplPath = path.join(ROOT, 'templates', 'story', 'game_event_communications', `${storyId}.csv`);
      if (!fs.existsSync(tplPath)) {
        writeTextUtf8(tplPath, exportRawJsonToBlankCsv(entries, infoPath, ''));
        templatesDownloaded += 1;
      }

      const epTitle = `序章 · ${firstTextSnippet(entries, 'プロローグ')}`;
      byInfo.set(infoPath, {
        infoPath,
        storyId,
        cat: 'game_event_communications',
        unitId: 'other',
        charId: null,
        charNameJp: null,
        charNameZh: null,
        subCategory: 'special',
        typeLabel: '特别剧情',
        chapterKey: `sp:${prefix}:other`,
        cardOrEventName: seriesName,
        title: epTitle,
        titleZh: '',
        part: opPart,
        releaseDate: seriesDate,
        timelineOrder: 907000,
        totalLines: entries.filter((e) => e.text || e.select).length,
        suggestedPath: buildCanonicalStoryRelPath({
          cat: 'special_communications',
          storyId,
          cardOrEventName: seriesName,
          episodeTitle: epTitle,
          part: opPart,
        }),
      });
      newStoriesAdded += 1;
    }

    // Special episodes in special_communications/${prefix}01..maxIdx
    let consecutiveMisses = 0;
    for (let idx = 1; idx <= maxIdx; idx++) {
      const partStr = String(idx).padStart(2, '0');
      const storyId = `${prefix}${partStr}`;
      const infoPath = `special_communications/${storyId}.json`;
      if (byInfo.has(infoPath)) {
        consecutiveMisses = 0;
        continue;
      }

      const entries =
        idx === 1
          ? probeEp01
          : idx === 2
            ? probeEp02
            : await tryFetchRawStoryJson(infoPath);
      if (!entries) {
        consecutiveMisses += 1;
        if (idx > 2 && consecutiveMisses >= 4) break;
        continue;
      }
      consecutiveMisses = 0;

      const tplPath = path.join(ROOT, 'templates', 'story', 'special_communications', `${storyId}.csv`);
      if (!fs.existsSync(tplPath)) {
        writeTextUtf8(tplPath, exportRawJsonToBlankCsv(entries, infoPath, ''));
        templatesDownloaded += 1;
      }

      const charDef = inferCharFromRawEntries(entries);
      const epTitle = firstTextSnippet(entries, `第${idx}話`);
      byInfo.set(infoPath, {
        infoPath,
        storyId,
        cat: 'special_communications',
        unitId: charDef?.unitId ?? 'other',
        charId: charDef?.id ?? null,
        charNameJp: charDef?.nameJp ?? null,
        charNameZh: charDef?.nameZh ?? null,
        subCategory: 'special',
        typeLabel: '特别剧情',
        chapterKey: `sp:${prefix}:${charDef?.id ?? 'other'}`,
        cardOrEventName: seriesName,
        title: epTitle,
        titleZh: '',
        part: partStr,
        releaseDate: seriesDate,
        timelineOrder: 907000 + idx,
        totalLines: entries.filter((e) => e.text || e.select).length,
        suggestedPath: buildCanonicalStoryRelPath({
          cat: 'special_communications',
          storyId,
          charNameJp: charDef?.nameJp ?? null,
          cardOrEventName: seriesName,
          episodeTitle: epTitle,
          part: partStr,
        }),
      });
      newStoriesAdded += 1;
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
      `total=${updatedStories.length}, placeholders=${placeholders.length}, newStories=${newStoriesAdded}, axe8Normalized=${axe8Normalized}, cardCodesAttached=${cardCodesAttached}, ` +
      `datesFilled=${datesFilled}, datesCorrected=${datesCorrected}, templatesDownloaded=${templatesDownloaded}`,
  );
}

main().catch((err) => {
  console.error('[sync:sc-viewer] Failed:', err);
  process.exit(1);
});
