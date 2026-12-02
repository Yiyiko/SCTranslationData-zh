import { findCharacterByAnyName } from './units.js';

export const STORY_PATH_PREFIXES = [
  'produce_events/',
  'produce_communications/',
  'produce_communications_promises/',
  'produce_communication_promise_results/',
  'game_event_communications/',
  'special_communications/',
  'character_special_communications/',
  'mypage_communications/',
  'produce_communication_cheers/',
  'produce_communication_auditions/',
  'produce_communication_judges/',
  'produce_communication_televisions/',
  'business_unit_communication/',
  'poker_produce_events/',
  'support_skills/',
] as const;

export type StoryCategoryPrefix = (typeof STORY_PATH_PREFIXES)[number];

export function trimSpaces(str: string | null | undefined): string {
  if (!str) return '';
  return str.replace(/^[ ]+|[ ]+$/g, '');
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function decodeCsvNewlines(str: string | null | undefined, preserveDouble = false): string {
  const decoded = trimSpaces(str)
    .replace(/(\\r)?\\n/g, '\n')
    .replace(/\\r/g, '\n');
  return preserveDouble ? decoded : decoded.replace(/\n{2,}/g, '\n');
}

export function encodeCsvNewlines(str: string | null | undefined): string {
  if (!str) return '';
  return str.replace(/\r?\n/g, '\\n').replace(/\r/g, '\\n');
}

export function normalizeLookupText(str: string | null | undefined): string {
  return trimSpaces(str).replace(/\r\n?/g, '\n').replace(/\n{2,}/g, '\n');
}

export function normalizeStoryPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^assets\/json\//, '');
}

export function isStoryPath(rawPath: string): boolean {
  const norm = normalizeStoryPath(rawPath);
  return STORY_PATH_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

export function extractCategoryAndId(infoPath: string): { cat: string; storyId: string } {
  const norm = normalizeStoryPath(infoPath);
  const slash = norm.indexOf('/');
  const cat = slash >= 0 ? norm.slice(0, slash) : 'unknown';
  const file = slash >= 0 ? norm.slice(slash + 1) : norm;
  const storyId = file.replace(/\.json$/i, '');
  return { cat, storyId };
}

export function isZeroPlaceholderId(id: string | null | undefined): boolean {
  return !id || /^0+$/.test(id.trim());
}

/**
 * Pure LLM translator names (including legacy unprefixed model IDs like `gpt-4o-2024-05-13`).
 * Human rewrites that mention AI draft (e.g. `AI初翻（gpt-4o）+奥術心白重译`) are explicitly excluded.
 */
export function isPureAiTranslator(translator: string | null | undefined): boolean {
  const t = (translator ?? '').trim();
  if (!t) return false;
  if (/重译|校对|润色|精翻|人工/.test(t)) return false;
  if (/^AI(?:\(|$|\s)/i.test(t)) return true;
  if (/^(?:gpt-|qwen-|deepseek-|gemini-|claude-|o1-|o3-)/i.test(t)) return true;
  return false;
}

export function normalizeAiTranslatorLabel(translator: string): string {
  const t = translator.trim();
  if (/^AI\(/i.test(t)) return t;
  return `AI(${t})`;
}

/**
 * Replace filesystem-unsafe characters with visually clean full-width equivalents
 * so paths work identically across Windows, macOS, Linux, and GitHub URLs.
 */
export function sanitizePathSegment(raw: string, maxLen = 80): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\\/g, '＼')
    .replace(/\//g, '／')
    .replace(/:/g, '：')
    .replace(/\*/g, '＊')
    .replace(/\?/g, '？')
    .replace(/"/g, '”')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/\|/g, '｜')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');

  if (!cleaned) return 'untitled';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim().replace(/[. ]+$/, '') : cleaned;
}

/** Normalize legacy inconsistent arc names like `G.R.A.D.篇` -> `G.R.A.D.編`. */
export function normalizeArcOrCardFolder(rawFolder: string, fallbackCharJp?: string): string {
  let s = rawFolder.normalize('NFC').trim();
  if (!s || s === '—' || s === '-') return '其他剧情';

  // Standardize main produce arcs
  const arcMap: Array<[RegExp, string]> = [
    [/^W\.?I\.?N\.?G\.?[編篇]?$/i, 'W.I.N.G.編'],
    [/^G\.?R\.?A\.?D\.?[編篇]?$/i, 'G.R.A.D.編'],
    [/^Landing\s*Point[編篇]?$/i, 'Landing Point編'],
    [/^S\.?T\.?E\.?P\.?[編篇]?$/i, 'S.T.E.P.編'],
    [/^感謝祭[編篇]?$/i, '感謝祭編'],
    [/^Say\s*["“”]?Halo["“”]?[編篇]?$/i, 'Say Halo編'],
    [/^Morning$/i, 'Morning'],
  ];
  for (const [re, canonical] of arcMap) {
    if (re.test(s)) return canonical;
  }

  // If it's a card name like `【卡名】中文角色名`, normalize trailing character name to canonical JP
  const cardMatch = /^【(.+?)】\s*(.+)$/.exec(s);
  if (cardMatch) {
    const cardTitle = cardMatch[1].trim();
    const charPart = cardMatch[2].trim();
    const ch = findCharacterByAnyName(charPart);
    const charJp = ch ? ch.nameJp : fallbackCharJp || charPart;
    s = `【${cardTitle}】${charJp}`;
  }

  return sanitizePathSegment(s, 72);
}

export interface CanonicalPathInput {
  cat: string;
  storyId: string;
  charNameJp?: string | null;
  cardOrEventName?: string | null;
  episodeTitle?: string | null;
  part?: string | null;
}

/**
 * Deterministic canonical path inside `data/story/...` for human translations.
 * Always ends with `_<storyId>.csv` to guarantee uniqueness while remaining human-readable.
 */
export function buildCanonicalStoryRelPath(input: CanonicalPathInput): string {
  const { cat, storyId } = input;
  const safeStoryId = storyId.replace(/[\\/]+/g, '_');
  const escapedId = safeStoryId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const partStr = (input.part || safeStoryId.slice(-2) || '01').padStart(2, '0');
  const rawTitle = (input.episodeTitle || safeStoryId).trim();
  // Avoid repeating storyId if title already equals storyId
  const titleSeg =
    rawTitle === storyId || rawTitle === safeStoryId
      ? ''
      : sanitizePathSegment(rawTitle, 44).replace(new RegExp(`_?${escapedId}$`), '');
  const fileName = titleSeg ? `${partStr}_${titleSeg}_${safeStoryId}.csv` : `${partStr}_${safeStoryId}.csv`;

  if (cat === 'game_event_communications') {
    const evDir = sanitizePathSegment(input.cardOrEventName || `event_${safeStoryId.slice(0, -2)}`, 72);
    return `data/story/283活动剧情/${evDir}/${fileName}`;
  }

  if (cat === 'business_unit_communication') {
    return `data/story/营业剧情/${fileName}`;
  }

  const charDir = input.charNameJp ? sanitizePathSegment(input.charNameJp, 32) : null;

  if (cat === 'support_skills') {
    const rootChar = charDir || '其他角色';
    return `data/story/${rootChar}/支援技能/${fileName}`;
  }

  if (cat === 'mypage_communications') {
    return charDir ? `data/story/主页剧情/${charDir}/${fileName}` : `data/story/主页剧情/${fileName}`;
  }

  if (cat === 'special_communications' || cat === 'character_special_communications') {
    const sub = input.cardOrEventName && input.cardOrEventName !== '—'
      ? sanitizePathSegment(input.cardOrEventName, 64)
      : charDir || '综合特别剧情';
    return `data/story/特别剧情/${sub}/${fileName}`;
  }

  // Character-owned stories (produce_events, produce_communications, promises, auditions, etc.)
  const rootChar = charDir || '其他角色';
  let subFolder = '其他剧情';
  if (input.cardOrEventName && input.cardOrEventName !== '—') {
    subFolder = normalizeArcOrCardFolder(input.cardOrEventName, charDir ?? undefined);
  } else {
    const fallbackByCat: Record<string, string> = {
      produce_communications: 'Morning与日常',
      produce_communications_promises: '约定剧情',
      produce_communication_promise_results: '约定结果',
      produce_communication_auditions: '试镜剧情',
      produce_communication_cheers: '应援剧情',
      produce_communication_judges: '审查剧情',
      produce_communication_televisions: '电视剧情',
      poker_produce_events: '283舞台剧情',
      produce_events: '其他角色剧情',
    };
    subFolder = fallbackByCat[cat] || '其他剧情';
  }

  return `data/story/${rootChar}/${subFolder}/${fileName}`;
}
