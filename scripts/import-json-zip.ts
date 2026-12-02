import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  OFFICIAL_UNITS,
  buildCanonicalStoryRelPath,
  exportRawJsonToBlankCsv,
  extractCategoryAndId,
  findCharacterByAnyName,
  findCharacterByGameCode,
  isStoryPath,
  normalizeStoryPath,
  type PlaceholderChapterRecord,
  type RawStoryJsonItem,
  type StoryBaseRecord,
  type StorySubCategory,
} from '../packages/lint-core/index.js';
import { readTextUtf8, toPosixPath, walkFiles, writeTextUtf8 } from './fs-utils.js';

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);

const UNIT_ID_BY_DIGIT: Record<string, string> = {
  '1': 'illumination_stars',
  '2': 'lantica',
  '3': 'houkago_climax_girls',
  '4': 'alstroemeria',
  '5': 'straylight',
  '6': 'noctchill',
  '7': 'shhis',
  '8': 'cometik',
};

interface JsonSourceItem {
  infoPath: string;
  rawText: string;
}

/**
 * Pure-Node ZIP Central Directory reader (supports Store=0 & Deflate=8, zero external deps).
 */
function readJsonEntriesFromZip(zipPath: string): JsonSourceItem[] {
  const buf = fs.readFileSync(zipPath);
  const minEocd = 22;
  const maxSearch = Math.min(buf.length, 65557);
  let eocdOffset = -1;
  for (let i = buf.length - minEocd; i >= buf.length - maxSearch; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Invalid ZIP archive (EOCD not found): ${zipPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const items: JsonSourceItem[] = [];
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory header at offset ${ptr}`);
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const nameRaw = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (nameRaw.endsWith('/') || !nameRaw.toLowerCase().endsWith('.json')) continue;
    const stripped = nameRaw.replace(/^\/+/, '').replace(/^json\//i, '');
    const infoPath = normalizeStoryPath(stripped);
    if (!isStoryPath(infoPath)) continue;

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local header for ${nameRaw}`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    let rawBuf: Buffer;
    if (method === 0) {
      rawBuf = compSlice;
    } else if (method === 8) {
      rawBuf = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${nameRaw}`);
    }

    items.push({ infoPath, rawText: rawBuf.toString('utf8') });
  }
  return items;
}

function readJsonEntriesFromDir(dirPath: string): JsonSourceItem[] {
  const items: JsonSourceItem[] = [];
  for (const file of walkFiles(dirPath)) {
    if (!file.toLowerCase().endsWith('.json')) continue;
    const rel = toPosixPath(path.relative(dirPath, file)).replace(/^json\//i, '');
    const infoPath = normalizeStoryPath(rel);
    if (!isStoryPath(infoPath)) continue;
    items.push({ infoPath, rawText: readTextUtf8(file) });
  }
  return items;
}

function extractFirstSnippet(entries: RawStoryJsonItem[]): string {
  for (const item of entries) {
    const raw = (item.text ?? item.select ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (raw) {
      return raw.length > 42 ? raw.slice(0, 42) : raw;
    }
  }
  return '';
}

function inferCharacterFromEntries(entries: RawStoryJsonItem[]) {
  for (const item of entries) {
    const rec = item as Record<string, unknown>;
    if (typeof rec.charLabel === 'string') {
      const byLabel = findCharacterByAnyName(rec.charLabel);
      if (byLabel) return byLabel;
    }
    if (typeof rec.charId === 'string' && /^\d{2,3}$/.test(rec.charId)) {
      const byCode = findCharacterByGameCode(rec.charId);
      if (byCode) return byCode;
    }
    if (typeof item.speaker === 'string') {
      const bySpeaker = findCharacterByAnyName(item.speaker);
      if (bySpeaker) return bySpeaker;
    }
  }
  return null;
}

function buildRecordForNewStory(
  infoPath: string,
  entries: RawStoryJsonItem[],
  siblingByPrefix: Map<string, StoryBaseRecord>,
): StoryBaseRecord {
  const { cat, storyId } = extractCategoryAndId(infoPath);
  const totalLines = entries.filter((e) => Boolean(e.text || e.select)).length;

  // 1. support_skills/<charCode3>/<action>.json
  if (cat === 'support_skills') {
    const [charCodeRaw = '', actionRaw = storyId] = storyId.split('/');
    const charDef = findCharacterByGameCode(charCodeRaw) ?? inferCharacterFromEntries(entries);
    const actionLabel =
      actionRaw === 'promise_recover'
        ? '约定恢复'
        : actionRaw === 'promise_reject_recover'
          ? '拒绝约定恢复'
          : actionRaw;
    const part = actionRaw === 'promise_recover' ? '01' : actionRaw === 'promise_reject_recover' ? '02' : '01';
    const title = `${actionLabel} (${actionRaw})`;
    const chapterKey = `support_skills:${charDef?.id ?? (charCodeRaw || 'other')}:支援技能`;

    return {
      infoPath,
      storyId,
      cat,
      unitId: charDef?.unitId ?? 'other',
      charId: charDef?.id ?? null,
      charNameJp: charDef?.nameJp ?? null,
      charNameZh: charDef?.nameZh ?? null,
      subCategory: 'daily_misc',
      typeLabel: '支援技能',
      chapterKey,
      cardOrEventName: '支援技能',
      title,
      titleZh: '',
      part,
      releaseDate: null,
      timelineOrder: 940000,
      totalLines,
      suggestedPath: buildCanonicalStoryRelPath({
        cat,
        storyId,
        charNameJp: charDef?.nameJp ?? null,
        cardOrEventName: '支援技能',
        episodeTitle: actionLabel,
        part,
      }),
    };
  }

  const prefix = storyId.length > 2 ? storyId.slice(0, -2) : storyId;
  const part = storyId.slice(-2).padStart(2, '0');
  const snippet = extractFirstSnippet(entries) || storyId;
  const sibling = siblingByPrefix.get(`${cat}:${prefix}`);

  // 2. Inherit sibling group cleanly when same prefix already exists (e.g., 3000000105 -> 3000000101..04)
  if (sibling) {
    const inferredChar =
      cat === 'special_communications'
        ? findCharacterByGameCode(storyId.slice(-2)) ?? inferCharacterFromEntries(entries)
        : sibling.charId
          ? findCharacterByAnyName(sibling.charId)
          : inferCharacterFromEntries(entries);
    const unitId = inferredChar?.unitId ?? sibling.unitId;
    const charId = inferredChar?.id ?? sibling.charId;
    const charNameJp = inferredChar?.nameJp ?? sibling.charNameJp;
    const charNameZh = inferredChar?.nameZh ?? sibling.charNameZh;
    const chapterKey =
      cat === 'special_communications'
        ? `special_communications:${charId ?? 'other'}:ch_${prefix}`
        : sibling.chapterKey;

    return {
      infoPath,
      storyId,
      cat,
      unitId,
      charId,
      charNameJp,
      charNameZh,
      subCategory: sibling.subCategory,
      typeLabel: sibling.typeLabel,
      chapterKey,
      cardOrEventName: sibling.cardOrEventName,
      title: snippet,
      titleZh: '',
      part,
      releaseDate: sibling.releaseDate,
      timelineOrder: sibling.timelineOrder,
      totalLines,
      suggestedPath: buildCanonicalStoryRelPath({
        cat,
        storyId,
        charNameJp,
        cardOrEventName: sibling.cardOrEventName,
        episodeTitle: snippet,
        part,
      }),
      cardCode: sibling.cardCode ?? null,
      thumbPath: sibling.thumbPath ?? null,
      cardArtPath: sibling.cardArtPath ?? null,
      fesArtPath: sibling.fesArtPath ?? null,
    };
  }

  // 3. 10-digit unit produce series `3000<unitDigit>001<part2>` (e.g., L'Antica 3000200101..07)
  if (cat === 'produce_events' && /^3000([1-8])\d{5}$/.test(storyId)) {
    const unitDigit = storyId[4];
    const unitId = UNIT_ID_BY_DIGIT[unitDigit] ?? 'other';
    const unitDef = OFFICIAL_UNITS.find((u) => u.id === unitId);
    const charDef = inferCharacterFromEntries(entries);
    const cardOrEventName = `${unitDef?.name ?? '283'} 新剧情 (${prefix})`;
    return {
      infoPath,
      storyId,
      cat,
      unitId,
      charId: charDef?.id ?? null,
      charNameJp: charDef?.nameJp ?? null,
      charNameZh: charDef?.nameZh ?? null,
      subCategory: 'produce_arc',
      typeLabel: '角色剧情',
      chapterKey: `produce_events:${unitId}:ch_${prefix}`,
      cardOrEventName,
      title: snippet,
      titleZh: '',
      part,
      releaseDate: null,
      timelineOrder: 910000,
      totalLines,
      suggestedPath: buildCanonicalStoryRelPath({
        cat,
        storyId,
        charNameJp: charDef?.nameJp ?? null,
        cardOrEventName,
        episodeTitle: snippet,
        part,
      }),
    };
  }

  // 4. 9-digit produce_events `2<char3><seq3><part2>` (P-card) or `3<char3><seq3><part2>` (S-card)
  let charDef = inferCharacterFromEntries(entries);
  let subCategory: StorySubCategory = 'daily_misc';
  let typeLabel = '角色剧情';
  let cardOrEventName = `待命名新剧情 (${prefix})`;

  if (cat === 'produce_events') {
    const charMatch = /^([23])(\d{3})\d{5}$/.exec(storyId);
    if (charMatch) {
      const codeChar = findCharacterByGameCode(charMatch[2]);
      if (codeChar) charDef = codeChar;
      subCategory = charMatch[1] === '3' ? 's_card' : 'p_card';
      cardOrEventName = charDef ? `【待命名新卡 ${prefix}】${charDef.nameJp}` : `待命名新卡 (${prefix})`;
    } else {
      subCategory = 'produce_arc';
    }
  } else if (cat === 'game_event_communications') {
    subCategory = 'event';
    typeLabel = '活动剧情';
    cardOrEventName = `待命名活动 (${prefix})`;
  } else if (cat === 'special_communications' || cat === 'character_special_communications') {
    subCategory = 'special';
    typeLabel = '特别剧情';
    cardOrEventName = '特别剧情';
  } else if (cat === 'mypage_communications') {
    typeLabel = '主页剧情';
    cardOrEventName = '主页剧情';
  }

  const chapterKey =
    cat === 'game_event_communications'
      ? `event:ch_${prefix}`
      : `${cat}:${charDef?.id ?? 'other'}:ch_${prefix}`;

  return {
    infoPath,
    storyId,
    cat,
    unitId: charDef?.unitId ?? 'other',
    charId: charDef?.id ?? null,
    charNameJp: charDef?.nameJp ?? null,
    charNameZh: charDef?.nameZh ?? null,
    subCategory,
    typeLabel,
    chapterKey,
    cardOrEventName,
    title: snippet,
    titleZh: '',
    part,
    releaseDate: null,
    timelineOrder: 910000,
    totalLines,
    suggestedPath: buildCanonicalStoryRelPath({
      cat,
      storyId,
      charNameJp: charDef?.nameJp ?? null,
      cardOrEventName,
      episodeTitle: snippet,
      part,
    }),
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const overwriteTemplates = args.includes('--overwrite-templates');
  const dryRun = args.includes('--dry-run');
  const inputPath = args.find((a) => !a.startsWith('--'));

  if (!inputPath) {
    console.error(
      '用法: pnpm run import:json-zip -- <path/to/json.zip|json_dir> [--overwrite-templates] [--dry-run]',
    );
    process.exit(2);
  }

  const resolvedInput = path.resolve(inputPath);
  if (!fs.existsSync(resolvedInput)) {
    console.error(`[import:json-zip] 找不到输入路径: ${resolvedInput}`);
    process.exit(1);
  }

  const t0 = Date.now();
  const stat = fs.statSync(resolvedInput);
  console.info(
    `[import:json-zip] 正在读取 ${stat.isDirectory() ? '目录' : 'ZIP 压缩包'}: ${resolvedInput}`,
  );
  const sourceItems = stat.isDirectory()
    ? readJsonEntriesFromDir(resolvedInput)
    : readJsonEntriesFromZip(resolvedInput);

  const baseCatalogPath = path.join(ROOT, 'meta', 'story-base-catalog.json');
  const baseDoc = JSON.parse(readTextUtf8(baseCatalogPath)) as {
    version: number;
    generatedAt: string;
    stories: StoryBaseRecord[];
    placeholders?: PlaceholderChapterRecord[];
  };

  const byInfo = new Map<string, StoryBaseRecord>(baseDoc.stories.map((s) => [s.infoPath, s]));
  const siblingByPrefix = new Map<string, StoryBaseRecord>();
  for (const s of baseDoc.stories) {
    if (s.cat === 'support_skills') continue;
    const prefix = s.storyId.length > 2 ? s.storyId.slice(0, -2) : s.storyId;
    const key = `${s.cat}:${prefix}`;
    if (!siblingByPrefix.has(key)) siblingByPrefix.set(key, s);
  }

  let newStoriesAdded = 0;
  let templatesCreated = 0;
  let templatesOverwritten = 0;
  let totalLinesUpdated = 0;
  let parseErrors = 0;

  for (const item of sourceItems) {
    let entries: RawStoryJsonItem[];
    try {
      const parsed = JSON.parse(item.rawText) as unknown;
      if (!Array.isArray(parsed)) continue;
      entries = parsed as RawStoryJsonItem[];
    } catch {
      parseErrors += 1;
      continue;
    }

    const tplRel = item.infoPath.replace(/\.json$/i, '.csv');
    const tplPath = path.join(ROOT, 'templates', 'story', ...tplRel.split('/'));
    const tplExists = fs.existsSync(tplPath);

    if (!tplExists || overwriteTemplates) {
      const blankCsv = exportRawJsonToBlankCsv(entries, item.infoPath, '');
      if (!dryRun) {
        writeTextUtf8(tplPath, blankCsv);
      }
      if (!tplExists) templatesCreated += 1;
      else templatesOverwritten += 1;
    }

    const existing = byInfo.get(item.infoPath);
    if (!existing) {
      const newRec = buildRecordForNewStory(item.infoPath, entries, siblingByPrefix);
      byInfo.set(item.infoPath, newRec);
      newStoriesAdded += 1;
    } else if (existing.totalLines === 0) {
      const count = entries.filter((e) => Boolean(e.text || e.select)).length;
      if (count > 0) {
        existing.totalLines = count;
        totalLinesUpdated += 1;
      }
    }
  }

  const updatedStories = Array.from(byInfo.values()).sort((a, b) =>
    a.infoPath.localeCompare(b.infoPath),
  );

  if (!dryRun) {
    writeTextUtf8(
      baseCatalogPath,
      JSON.stringify(
        {
          version: baseDoc.version ?? 1,
          generatedAt: new Date().toISOString(),
          stories: updatedStories,
          placeholders: baseDoc.placeholders ?? [],
        },
        null,
        2,
      ) + '\n',
    );
  }

  console.info(
    `[import:json-zip] ${dryRun ? '(DRY-RUN) ' : ''}完成，用时 ${((Date.now() - t0) / 1000).toFixed(2)}s：` +
      `扫描JSON=${sourceItems.length}, 新增目录条目=${newStoriesAdded}, 新建模板=${templatesCreated}, ` +
      `覆盖模板=${templatesOverwritten}, 补全行数=${totalLinesUpdated}, 解析跳过=${parseErrors}, 总条目=${updatedStories.length}`,
  );
}

main();
