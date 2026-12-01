import type { CharacterDef, UnitDef } from './units.js';

export type StoryTranslationStatus = 'human_full' | 'human_partial' | 'ai_only' | 'untranslated';

export type StorySubCategory =
  | 'p_card'
  | 's_card'
  | 'produce_arc'
  | 'event'
  | 'special'
  | 'daily_misc';

export interface StoryBaseRecord {
  infoPath: string;
  storyId: string;
  cat: string;
  unitId: string;
  charId: string | null;
  charNameJp: string | null;
  charNameZh: string | null;
  subCategory: StorySubCategory;
  typeLabel: string;
  chapterKey: string;
  cardOrEventName: string;
  title: string;
  titleZh: string;
  part: string;
  releaseDate: string | null;
  timelineOrder: number;
  totalLines: number;
  suggestedPath: string;
  /** 10-digit card ID or 5-digit event ID synced from sc-viewer.top */
  cardCode?: string | null;
  /** Relative thumbnail path under https://service.sc-viewer.top/convert/cache/ */
  thumbPath?: string | null;
  /** Relative HD card illustration path under https://service.sc-viewer.top/convert/cache/ */
  cardArtPath?: string | null;
  /** Relative HD Fes awakened illustration path (P-cards only) */
  fesArtPath?: string | null;
}

export interface CatalogStoryEntry extends StoryBaseRecord {
  status: StoryTranslationStatus;
  coveragePct: number;
  translatedLines: number;
  translator: string;
  ownerGithubId: number | null;
  ownerGithubLogin: string | null;
  ownershipSource: 'legacy' | 'human' | 'ai' | 'none';
  dataRelPath: string | null;
  aiRelPath: string | null;
  hasTemplate: boolean;
}

export interface PlaceholderChapterRecord {
  chapterKey: string;
  unitId: string;
  charId: string | null;
  charNameJp: string | null;
  charNameZh: string | null;
  subCategory: StorySubCategory;
  typeLabel: string;
  title: string;
  releaseDate: string | null;
  cardCode: string | null;
  thumbPath: string | null;
  cardArtPath: string | null;
  fesArtPath: string | null;
}

export interface CatalogChapterGroup {
  chapterKey: string;
  unitId: string;
  charId: string | null;
  charNameJp: string | null;
  charNameZh: string | null;
  subCategory: StorySubCategory;
  typeLabel: string;
  title: string;
  releaseDate: string | null;
  year: string;
  timelineOrder: number;
  cardCode?: string | null;
  thumbPath?: string | null;
  cardArtPath?: string | null;
  fesArtPath?: string | null;
  isPlaceholder?: boolean;
  storyIds: string[];
  totalStories: number;
  humanFullCount: number;
  humanPartialCount: number;
  aiOnlyCount: number;
  untranslatedCount: number;
  translators: string[];
}

export interface CatalogStatusIndex {
  version: string;
  generatedAt: string;
  stats: {
    totalStories: number;
    humanFull: number;
    humanPartial: number;
    aiOnly: number;
    untranslated: number;
    withTemplate: number;
    totalChapters: number;
  };
  units: readonly UnitDef[];
  characters: readonly CharacterDef[];
  chapters: CatalogChapterGroup[];
  stories: CatalogStoryEntry[];
}

export interface OwnershipEntry {
  infoPath: string;
  storyId: string;
  filePath: string | null;
  source: 'legacy' | 'human' | 'ai';
  translator: string;
  ownerGithubId: number | null;
  ownerGithubLogin: string | null;
  coOwners?: Array<{ githubId: number; login: string; translator: string }>;
  updatedAt: string;
}

export interface OwnershipLedger {
  version: number;
  updatedAt: string;
  entries: Record<string, OwnershipEntry>;
}

export type AllowlistMode = 'strict' | 'review';

export interface AllowlistEntry {
  id: number | null;
  login: string;
  displayName?: string;
  note?: string;
  enabled: boolean;
  addedAt: string;
  addedBy?: string;
}

export interface AllowlistConfig {
  version: number;
  /**
   * strict: non-allowlisted PRs are rejected and auto-closed immediately.
   * review: non-allowlisted PRs are held for admin review instead of auto-merging.
   */
  mode: AllowlistMode;
  updatedAt: string;
  admins: AllowlistEntry[];
  translators: AllowlistEntry[];
}

export interface RepoManifest {
  repo: string;
  version: string;
  generatedAt: string;
  commit: string;
  stats: CatalogStatusIndex['stats'];
  files: {
    catalogStatus: { path: string; sha256: string; bytes: number };
    ownership: { path: string; sha256: string; bytes: number };
    allowlist?: { path: string; sha256: string; bytes: number };
    assetsManifest?: { path: string; sha256: string; bytes: number };
  };
}
