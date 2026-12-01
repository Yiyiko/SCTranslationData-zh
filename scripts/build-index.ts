import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  OFFICIAL_CHARACTERS,
  OFFICIAL_UNITS,
  buildCanonicalStoryRelPath,
  extractCategoryAndId,
  findCharacterByAnyName,
  isStoryPath,
  parseStoryCsvMeta,
  type CatalogChapterGroup,
  type CatalogStatusIndex,
  type CatalogStoryEntry,
  type OwnershipLedger,
  type PlaceholderChapterRecord,
  type RepoManifest,
  type StoryBaseRecord,
  type StoryTranslationStatus,
} from '../packages/lint-core/index.js';
import { readTextUtf8, sha256File, toPosixPath, walkFiles, writeTextUtf8 } from './fs-utils.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function getGitCommit(): string {
  try {
    return execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'local-dev';
  }
}

export function buildIndex(rootDir = ROOT): {
  catalog: CatalogStatusIndex;
  manifest: RepoManifest;
} {
  const metaDir = path.join(rootDir, 'meta');
  const baseCatalogPath = path.join(metaDir, 'story-base-catalog.json');
  const ownershipPath = path.join(metaDir, 'ownership.json');

  const baseData = fs.existsSync(baseCatalogPath)
    ? (JSON.parse(readTextUtf8(baseCatalogPath)) as {
        stories: StoryBaseRecord[];
        placeholders?: PlaceholderChapterRecord[];
      })
    : { stories: [], placeholders: [] };
  const baseByInfo = new Map<string, StoryBaseRecord>();
  for (const s of baseData.stories) {
    baseByInfo.set(s.infoPath, s);
  }

  const ledger: OwnershipLedger = fs.existsSync(ownershipPath)
    ? (JSON.parse(readTextUtf8(ownershipPath)) as OwnershipLedger)
    : { version: 1, updatedAt: new Date().toISOString(), entries: {} };

  // Scan human stories in data/story/
  const humanMap = new Map<
    string,
    { relPath: string; translator: string; totalLines: number; translatedLines: number; coveragePct: number }
  >();
  for (const file of walkFiles(path.join(rootDir, 'data', 'story'))) {
    if (!file.toLowerCase().endsWith('.csv')) continue;
    const meta = parseStoryCsvMeta(readTextUtf8(file));
    if (!meta.infoPath || !isStoryPath(meta.infoPath)) continue;
    if (!humanMap.has(meta.infoPath)) {
      humanMap.set(meta.infoPath, {
        relPath: toPosixPath(path.relative(rootDir, file)),
        translator: meta.translator || '上游未署名',
        totalLines: meta.totalDialogueLines,
        translatedLines: meta.translatedLines,
        coveragePct: meta.coveragePct,
      });
    }
  }

  // Scan AI stories in ai/story/
  const aiMap = new Map<
    string,
    { relPath: string; translator: string; totalLines: number; translatedLines: number; coveragePct: number }
  >();
  for (const file of walkFiles(path.join(rootDir, 'ai', 'story'))) {
    if (!file.toLowerCase().endsWith('.csv')) continue;
    const meta = parseStoryCsvMeta(readTextUtf8(file));
    if (!meta.infoPath || !isStoryPath(meta.infoPath)) continue;
    if (!aiMap.has(meta.infoPath)) {
      aiMap.set(meta.infoPath, {
        relPath: toPosixPath(path.relative(rootDir, file)),
        translator: meta.translator || 'AI',
        totalLines: meta.totalDialogueLines,
        translatedLines: meta.translatedLines,
        coveragePct: meta.coveragePct,
      });
    }
  }

  // Scan raw templates in templates/story/
  const templateSet = new Set<string>();
  for (const file of walkFiles(path.join(rootDir, 'templates', 'story'))) {
    if (!file.toLowerCase().endsWith('.csv')) continue;
    const rel = toPosixPath(path.relative(path.join(rootDir, 'templates', 'story'), file));
    const infoPath = rel.replace(/\.csv$/i, '.json');
    templateSet.add(infoPath);
  }

  // Union all infoPaths
  const allInfos = new Set<string>([
    ...baseByInfo.keys(),
    ...humanMap.keys(),
    ...aiMap.keys(),
    ...templateSet.keys(),
  ]);

  const stories: CatalogStoryEntry[] = [];
  let humanFull = 0;
  let humanPartial = 0;
  let aiOnly = 0;
  let untranslated = 0;
  let withTemplate = 0;

  for (const infoPath of Array.from(allInfos).sort()) {
    let base = baseByInfo.get(infoPath);
    if (!base) {
      const { cat, storyId } = extractCategoryAndId(infoPath);
      const humanRec = humanMap.get(infoPath);
      const firstDir = humanRec?.relPath.split('/')[2] ?? '';
      const ch = findCharacterByAnyName(firstDir);
      base = {
        infoPath,
        storyId,
        cat,
        unitId: ch?.unitId ?? 'other',
        charId: ch?.id ?? null,
        charNameJp: ch?.nameJp ?? null,
        charNameZh: ch?.nameZh ?? null,
        subCategory: cat === 'game_event_communications' ? 'event' : 'daily_misc',
        typeLabel: cat,
        chapterKey: `${cat}:${ch?.id ?? 'other'}:${storyId.slice(0, -2)}`,
        cardOrEventName: storyId.slice(0, -2),
        title: storyId,
        titleZh: '',
        part: storyId.slice(-2),
        releaseDate: null,
        timelineOrder: 999999,
        totalLines: 0,
        suggestedPath: buildCanonicalStoryRelPath({
          cat,
          storyId,
          charNameJp: ch?.nameJp ?? null,
        }),
      };
    }

    const humanRec = humanMap.get(infoPath);
    const aiRec = aiMap.get(infoPath);
    const own = ledger.entries[infoPath];
    const hasTemplate = templateSet.has(infoPath);
    if (hasTemplate) withTemplate += 1;

    let status: StoryTranslationStatus = 'untranslated';
    let coveragePct = 0;
    let translatedLines = 0;
    let totalLines = base.totalLines;
    let translator = '';

    if (humanRec) {
      totalLines = humanRec.totalLines || base.totalLines;
      translatedLines = humanRec.translatedLines;
      coveragePct = humanRec.coveragePct;
      translator = humanRec.translator;
      if (coveragePct >= 100 || totalLines === 0) {
        status = 'human_full';
        humanFull += 1;
      } else {
        status = 'human_partial';
        humanPartial += 1;
      }
    } else if (aiRec) {
      totalLines = aiRec.totalLines || base.totalLines;
      translatedLines = aiRec.translatedLines;
      coveragePct = aiRec.coveragePct;
      translator = aiRec.translator;
      status = 'ai_only';
      aiOnly += 1;
    } else {
      untranslated += 1;
    }

    stories.push({
      ...base,
      totalLines,
      status,
      coveragePct,
      translatedLines,
      translator,
      ownerGithubId: own?.ownerGithubId ?? null,
      ownerGithubLogin: own?.ownerGithubLogin ?? null,
      ownershipSource: humanRec ? (own?.source === 'human' ? 'human' : 'legacy') : aiRec ? 'ai' : 'none',
      dataRelPath: humanRec?.relPath ?? null,
      aiRelPath: aiRec?.relPath ?? null,
      hasTemplate,
    });
  }

  // Group into chapters (cards / events / produce arcs) sorted by timeline
  const chapterMap = new Map<string, CatalogChapterGroup>();
  for (const s of stories) {
    let ch = chapterMap.get(s.chapterKey);
    if (!ch) {
      const year = s.releaseDate && /^\d{4}/.test(s.releaseDate) ? s.releaseDate.slice(0, 4) : '未归档日期';
      ch = {
        chapterKey: s.chapterKey,
        unitId: s.unitId,
        charId: s.charId,
        charNameJp: s.charNameJp,
        charNameZh: s.charNameZh,
        subCategory: s.subCategory,
        typeLabel: s.typeLabel,
        title: s.cardOrEventName,
        releaseDate: s.releaseDate,
        year,
        timelineOrder: s.timelineOrder,
        cardCode: s.cardCode ?? null,
        thumbPath: s.thumbPath ?? null,
        cardArtPath: s.cardArtPath ?? null,
        fesArtPath: s.fesArtPath ?? null,
        storyIds: [],
        totalStories: 0,
        humanFullCount: 0,
        humanPartialCount: 0,
        aiOnlyCount: 0,
        untranslatedCount: 0,
        translators: [],
      };
      chapterMap.set(s.chapterKey, ch);
    }
    ch.storyIds.push(s.storyId);
    ch.totalStories += 1;
    if (s.status === 'human_full') ch.humanFullCount += 1;
    else if (s.status === 'human_partial') ch.humanPartialCount += 1;
    else if (s.status === 'ai_only') ch.aiOnlyCount += 1;
    else ch.untranslatedCount += 1;

    if (s.releaseDate && (!ch.releaseDate || s.releaseDate < ch.releaseDate)) {
      ch.releaseDate = s.releaseDate;
      ch.year = s.releaseDate.slice(0, 4);
    }
    if (s.timelineOrder < ch.timelineOrder) {
      ch.timelineOrder = s.timelineOrder;
    }
    if (!ch.cardCode && s.cardCode) ch.cardCode = s.cardCode;
    if (!ch.thumbPath && s.thumbPath) ch.thumbPath = s.thumbPath;
    if (!ch.cardArtPath && s.cardArtPath) ch.cardArtPath = s.cardArtPath;
    if (!ch.fesArtPath && s.fesArtPath) ch.fesArtPath = s.fesArtPath;
    if (s.translator && !ch.translators.includes(s.translator)) {
      ch.translators.push(s.translator);
    }
  }

  // Merge placeholder cards/arcs from sc-viewer.top that have 0 linked stories yet
  const existingCardCodes = new Set<string>();
  const existingTitleCharKeys = new Set<string>();
  for (const ch of chapterMap.values()) {
    if (ch.cardCode) existingCardCodes.add(ch.cardCode);
    existingTitleCharKeys.add(`${ch.charId ?? 'other'}::${ch.title}`);
  }
  for (const ph of baseData.placeholders ?? []) {
    if (ph.cardCode && existingCardCodes.has(ph.cardCode)) continue;
    if (!ph.cardCode && existingTitleCharKeys.has(`${ph.charId ?? 'other'}::${ph.title}`)) continue;
    const year = ph.releaseDate && /^\d{4}/.test(ph.releaseDate) ? ph.releaseDate.slice(0, 4) : '未归档日期';
    chapterMap.set(ph.chapterKey, {
      chapterKey: ph.chapterKey,
      unitId: ph.unitId,
      charId: ph.charId,
      charNameJp: ph.charNameJp,
      charNameZh: ph.charNameZh,
      subCategory: ph.subCategory,
      typeLabel: ph.typeLabel,
      title: ph.title,
      releaseDate: ph.releaseDate,
      year,
      timelineOrder: 950000,
      cardCode: ph.cardCode,
      thumbPath: ph.thumbPath,
      cardArtPath: ph.cardArtPath,
      fesArtPath: ph.fesArtPath,
      isPlaceholder: true,
      storyIds: [],
      totalStories: 0,
      humanFullCount: 0,
      humanPartialCount: 0,
      aiOnlyCount: 0,
      untranslatedCount: 0,
      translators: [],
    });
  }

  const chapters = Array.from(chapterMap.values()).sort((a, b) => {
    if (a.releaseDate && b.releaseDate && a.releaseDate !== b.releaseDate) {
      return a.releaseDate.localeCompare(b.releaseDate);
    }
    if (a.releaseDate && !b.releaseDate) return -1;
    if (!a.releaseDate && b.releaseDate) return 1;
    if (a.timelineOrder !== b.timelineOrder) return a.timelineOrder - b.timelineOrder;
    return a.title.localeCompare(b.title);
  });

  const generatedAt = new Date().toISOString();
  const pkg = JSON.parse(readTextUtf8(path.join(rootDir, 'package.json'))) as { version: string };

  const catalog: CatalogStatusIndex = {
    version: pkg.version ?? '1.0.0',
    generatedAt,
    stats: {
      totalStories: stories.length,
      humanFull,
      humanPartial,
      aiOnly,
      untranslated,
      withTemplate,
      totalChapters: chapters.length,
    },
    units: OFFICIAL_UNITS,
    characters: OFFICIAL_CHARACTERS,
    chapters,
    stories,
  };

  const catalogOutPath = path.join(metaDir, 'catalog-status.json');
  writeTextUtf8(catalogOutPath, JSON.stringify(catalog));

  const catalogStat = fs.statSync(catalogOutPath);
  const ownershipStat = fs.existsSync(ownershipPath) ? fs.statSync(ownershipPath) : null;
  const allowlistPath = path.join(metaDir, 'allowlist.json');
  const allowlistStat = fs.existsSync(allowlistPath) ? fs.statSync(allowlistPath) : null;
  const assetsManifestPath = path.join(metaDir, 'assets-manifest.json');
  const assetsStat = fs.existsSync(assetsManifestPath) ? fs.statSync(assetsManifestPath) : null;

  const manifest: RepoManifest = {
    repo: 'Yiyiko/SCTranslationData-zh',
    version: pkg.version ?? '1.0.0',
    generatedAt,
    commit: getGitCommit(),
    stats: catalog.stats,
    files: {
      catalogStatus: {
        path: 'meta/catalog-status.json',
        sha256: sha256File(catalogOutPath).slice(0, 16),
        bytes: catalogStat.size,
      },
      ownership: {
        path: 'meta/ownership.json',
        sha256: ownershipStat ? sha256File(ownershipPath).slice(0, 16) : '',
        bytes: ownershipStat?.size ?? 0,
      },
      ...(allowlistStat
        ? {
            allowlist: {
              path: 'meta/allowlist.json',
              sha256: sha256File(allowlistPath).slice(0, 16),
              bytes: allowlistStat.size,
            },
          }
        : {}),
      ...(assetsStat
        ? {
            assetsManifest: {
              path: 'meta/assets-manifest.json',
              sha256: sha256File(assetsManifestPath).slice(0, 16),
              bytes: assetsStat.size,
            },
          }
        : {}),
    },
  };

  writeTextUtf8(path.join(metaDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  console.info(
    `[build:index] Built catalog-status.json (${(catalogStat.size / 1024 / 1024).toFixed(2)} MB): ` +
      `total=${stories.length}, humanFull=${humanFull}, humanPartial=${humanPartial}, aiOnly=${aiOnly}, untranslated=${untranslated}, templates=${withTemplate}`,
  );
  return { catalog, manifest };
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirectRun) {
  buildIndex(ROOT);
}
