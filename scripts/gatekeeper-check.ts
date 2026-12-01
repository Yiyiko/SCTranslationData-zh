import fs from 'node:fs';
import path from 'node:path';
import {
  isPureAiTranslator,
  isStoryPath,
  isStrictlyAdditivePatch,
  lintStoryCsvContent,
  parseStoryCsvMeta,
  type AllowlistConfig,
  type AllowlistEntry,
  type CatalogStatusIndex,
  type OwnershipLedger,
} from '../packages/lint-core/index.js';
import { readTextUtf8, writeTextUtf8 } from './fs-utils.js';

export interface PrFileInput {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | string;
  previous_filename?: string;
  content?: string;
  previousContent?: string;
}

export interface GatekeeperInput {
  prAuthorId: number;
  prAuthorLogin: string;
  isMaintainer: boolean;
  files: PrFileInput[];
  ledger: OwnershipLedger;
  catalog: CatalogStatusIndex;
  allowlist?: AllowlistConfig | null;
}

export interface GatekeeperDecision {
  verdict: 'auto_merge' | 'needs_admin_review' | 'reject';
  shouldClosePr?: boolean;
  reasons: string[];
  warnings: string[];
  claimedStories: Array<{
    infoPath: string;
    storyId: string;
    filePath: string;
    translator: string;
    mode: 'new_owner' | 'self_update' | 'co_owner_patch';
  }>;
}

export function isAuthorOnAllowlist(
  allowlist: AllowlistConfig | null | undefined,
  authorId: number,
  authorLogin: string,
): boolean {
  if (!allowlist) return true;
  const loginLower = authorLogin.trim().toLowerCase();
  const match = (entry: AllowlistEntry): boolean => {
    if (!entry.enabled) return false;
    if (entry.id !== null && entry.id === authorId) return true;
    if (entry.id === null && entry.login.trim().toLowerCase() === loginLower) return true;
    return false;
  };
  return allowlist.admins.some(match) || allowlist.translators.some(match);
}

const ALLOWED_STORY_PREFIX = 'data/story/';
const ALLOWED_EXTRA_PATHS = new Set<string>(['data/title.csv', 'data/common.csv']);

export function evaluateSubmission(input: GatekeeperInput): GatekeeperDecision {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const claimedStories: GatekeeperDecision['claimedStories'] = [];
  let needsAdminReview = false;

  // 0. Whitelist gate (enforced on cloud side even if someone bypasses desktop client!)
  if (!input.isMaintainer && input.allowlist) {
    const allowed = isAuthorOnAllowlist(input.allowlist, input.prAuthorId, input.prAuthorLogin);
    if (!allowed) {
      if (input.allowlist.mode === 'strict') {
        return {
          verdict: 'reject',
          shouldClosePr: true,
          reasons: [
            `白名单权限拦截：账号 @${input.prAuthorLogin}（ID: ${input.prAuthorId}）尚未加入本仓库译者白名单。请先在仓库 Issues 提交「申请加入译者白名单」并等待管理员回复 /approve 开通后再上传。`,
          ],
          warnings,
          claimedStories,
        };
      }
      needsAdminReview = true;
      warnings.push(
        `账号 @${input.prAuthorLogin} 尚未在译者白名单中，本次投稿已转交仓库管理员人工复核`,
      );
    }
  }

  const catalogByInfo = new Map(input.catalog.stories.map((s) => [s.infoPath, s]));

  if (input.files.length === 0) {
    return {
      verdict: 'reject',
      reasons: ['PR 未包含任何文件变更'],
      warnings,
      claimedStories,
    };
  }

  for (const file of input.files) {
    const rel = file.filename.replace(/\\/g, '/');

    // Maintainer bypasses contributor file restrictions while still checking CSV syntax when touching stories
    if (!input.isMaintainer) {
      if (file.status === 'removed' || file.status === 'renamed') {
        reasons.push(`禁止删除或重命名已有仓库文件：${rel}`);
        continue;
      }
      const allowed =
        (rel.startsWith(ALLOWED_STORY_PREFIX) && rel.toLowerCase().endsWith('.csv')) ||
        ALLOWED_EXTRA_PATHS.has(rel);
      if (!allowed) {
        reasons.push(`越权路径：普通译者仅允许向 ${ALLOWED_STORY_PREFIX} 提交 .csv 译文，禁止修改 ${rel}`);
        continue;
      }
    }

    if (!rel.startsWith(ALLOWED_STORY_PREFIX) || !rel.toLowerCase().endsWith('.csv')) {
      if (!input.isMaintainer) {
        needsAdminReview = true;
        warnings.push(`字典文件改动需管理员复核：${rel}`);
      }
      continue;
    }

    const content = file.content ?? '';
    if (!content.trim()) {
      reasons.push(`文件内容为空：${rel}`);
      continue;
    }

    // 1. Lint CSV content strictly
    const issues = lintStoryCsvContent(content, rel, {
      requireTranslator: true,
      disallowAiLabel: true,
    });
    const errors = issues.filter((i) => i.severity === 'error');
    const warns = issues.filter((i) => i.severity === 'warning');
    if (errors.length > 0) {
      for (const e of errors.slice(0, 8)) {
        reasons.push(`[Lint Error] ${rel}:${e.line} (${e.rule}) ${e.message}`);
      }
      continue;
    }
    if (warns.length > 0) {
      warnings.push(`${rel} 有 ${warns.length} 条格式建议（不阻断合入）`);
    }

    const parsed = parseStoryCsvMeta(content);
    if (!parsed.infoPath || !isStoryPath(parsed.infoPath)) {
      reasons.push(`无法解析有效 info 逻辑路径：${rel}`);
      continue;
    }
    if (isPureAiTranslator(parsed.translator)) {
      reasons.push(`人工译文区禁止提交纯 AI 译文署名 (${parsed.translator})：${rel}`);
      continue;
    }

    // 2. Canonical path enforcement against catalog
    const catEntry = catalogByInfo.get(parsed.infoPath);
    if (catEntry) {
      const expectedPath = catEntry.dataRelPath ?? catEntry.suggestedPath;
      if (rel !== expectedPath && rel !== catEntry.suggestedPath) {
        reasons.push(
          `文件路径未统一规范：提交路径为 "${rel}"，请按规范重命名为 "${expectedPath}"`,
        );
        continue;
      }
    }

    // 3. Ownership & anti-overwrite check
    const existing = input.ledger.entries[parsed.infoPath];
    const storyId = catEntry?.storyId ?? parsed.infoPath.split('/').pop()?.replace(/\.json$/i, '') ?? '';

    if (!existing || existing.source === 'ai') {
      // Unclaimed or pure-AI story -> allow human claim!
      claimedStories.push({
        infoPath: parsed.infoPath,
        storyId,
        filePath: rel,
        translator: parsed.translator,
        mode: 'new_owner',
      });
      continue;
    }

    // Owned by this exact GitHub user -> allow self-update (still forbid blanking out entire story)
    if (existing.ownerGithubId !== null && existing.ownerGithubId === input.prAuthorId) {
      claimedStories.push({
        infoPath: parsed.infoPath,
        storyId,
        filePath: rel,
        translator: parsed.translator,
        mode: 'self_update',
      });
      continue;
    }

    // Legacy human translation: check if strictly additive gap-fill on partial story
    if (existing.source === 'legacy' && file.previousContent) {
      const patchCheck = isStrictlyAdditivePatch(file.previousContent, content);
      if (patchCheck.additive && patchCheck.modifiedExistingLines === 0) {
        claimedStories.push({
          infoPath: parsed.infoPath,
          storyId,
          filePath: rel,
          translator: parsed.translator,
          mode: 'co_owner_patch',
        });
        continue;
      }
      needsAdminReview = true;
      warnings.push(
        `剧情 ${parsed.infoPath} 已有历史人工译文（${existing.translator}），本次修改了原有译文行，已转交管理员人工复核`,
      );
      continue;
    }

    // Owned by another GitHub translator -> strict block from auto-merge
    if (existing.ownerGithubId !== null && existing.ownerGithubId !== input.prAuthorId) {
      if (input.isMaintainer) {
        claimedStories.push({
          infoPath: parsed.infoPath,
          storyId,
          filePath: rel,
          translator: parsed.translator,
          mode: 'self_update',
        });
      } else {
        reasons.push(
          `归属保护拦截：剧情 ${parsed.infoPath} 归属译者 @${existing.ownerGithubLogin ?? existing.translator}，其他用户不可覆盖或修改他人译文`,
        );
      }
      continue;
    }

    // Legacy human without previousContent (e.g. new path collision) -> admin review
    needsAdminReview = true;
    warnings.push(
      `剧情 ${parsed.infoPath} 已有历史人工译文（${existing.translator}），需管理员复核后合入`,
    );
  }

  if (reasons.length > 0) {
    return { verdict: 'reject', reasons, warnings, claimedStories };
  }
  if (needsAdminReview && !input.isMaintainer) {
    return { verdict: 'needs_admin_review', reasons, warnings, claimedStories };
  }
  return { verdict: 'auto_merge', reasons, warnings, claimedStories };
}

// CLI entrypoint used by GitHub Actions submission-gatekeeper.yml
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirectRun) {
  const payloadPath = process.argv[2];
  const outputPath = process.argv[3];
  if (!payloadPath) {
    console.error('Usage: tsx scripts/gatekeeper-check.ts <payload.json> [decision.json]');
    process.exit(2);
  }
  const rootDir = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..',
  );
  const payload = JSON.parse(readTextUtf8(payloadPath)) as Omit<
    GatekeeperInput,
    'ledger' | 'catalog'
  >;
  const ledger = JSON.parse(readTextUtf8(path.join(rootDir, 'meta', 'ownership.json'))) as OwnershipLedger;
  const catalog = JSON.parse(
    readTextUtf8(path.join(rootDir, 'meta', 'catalog-status.json')),
  ) as CatalogStatusIndex;
  const allowlistPath = path.join(rootDir, 'meta', 'allowlist.json');
  const allowlist = fs.existsSync(allowlistPath)
    ? (JSON.parse(readTextUtf8(allowlistPath)) as AllowlistConfig)
    : null;

  // Populate previousContent from current main branch if not already attached
  for (const f of payload.files) {
    if (!f.previousContent) {
      const localPath = path.join(rootDir, f.filename);
      if (fs.existsSync(localPath)) {
        f.previousContent = readTextUtf8(localPath);
      }
    }
  }

  const decision = evaluateSubmission({
    ...payload,
    ledger,
    catalog,
    allowlist,
  });

  if (outputPath) {
    writeTextUtf8(outputPath, JSON.stringify(decision, null, 2) + '\n');
  }
  console.info(JSON.stringify(decision, null, 2));
}
