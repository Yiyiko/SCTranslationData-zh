import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AllowlistConfig,
  CatalogStatusIndex,
  OwnershipLedger,
} from '../packages/lint-core/index.js';
import { buildIndex } from './build-index.js';
import { readTextUtf8, writeTextUtf8 } from './fs-utils.js';
import {
  evaluateSubmission,
  type GatekeeperDecision,
  type PrFileInput,
} from './gatekeeper-check.js';

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);

const TOKEN = process.env.GITHUB_TOKEN ?? '';
const REPO_SLUG = process.env.GITHUB_REPOSITORY ?? 'Yiyiko/SCTranslationData-zh';
const [OWNER, REPO] = REPO_SLUG.split('/');

if (!TOKEN) {
  console.error('[process-pr] Missing GITHUB_TOKEN environment variable.');
  process.exit(1);
}

interface GhApiError extends Error {
  status?: number;
  body?: string;
}

async function ghApi<T>(endpoint: string, init: RequestInit = {}): Promise<T> {
  const url = endpoint.startsWith('http') ? endpoint : `https://api.github.com${endpoint}`;
  const resp = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'SCTranslationData-zh-Gatekeeper/2.0',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await resp.text();
  if (!resp.ok) {
    const err = new Error(`GitHub API ${resp.status} ${endpoint}: ${text}`) as GhApiError;
    err.status = resp.status;
    err.body = text;
    throw err;
  }
  return (text ? JSON.parse(text) : {}) as T;
}

interface GhPull {
  number: number;
  state: string;
  title: string;
  merged?: boolean;
  user: { id: number; login: string };
  labels?: Array<{ name: string }>;
  head: { sha: string; repo: { owner: { login: string }; name: string } | null };
  base: { ref: string };
}

interface GhPrFile {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  previous_filename?: string;
}

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function isSafeDataCsvPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (norm.includes('..')) return false;
  if (!norm.toLowerCase().endsWith('.csv')) return false;
  return norm.startsWith('data/story/') || norm.startsWith('data/dict/');
}

function applyOwnershipUpdate(
  decision: GatekeeperDecision,
  prAuthorId: number,
  prAuthorLogin: string,
): void {
  const ledgerPath = path.join(ROOT, 'meta', 'ownership.json');
  const ledger = JSON.parse(readTextUtf8(ledgerPath)) as OwnershipLedger;
  const nowIso = new Date().toISOString();

  for (const item of decision.claimedStories) {
    const prev = ledger.entries[item.infoPath];
    if (item.mode === 'co_owner_patch' && prev) {
      const coOwners = prev.coOwners ?? [];
      if (!coOwners.some((c) => c.githubId === prAuthorId)) {
        coOwners.push({ githubId: prAuthorId, login: prAuthorLogin, translator: item.translator });
      }
      ledger.entries[item.infoPath] = {
        ...prev,
        filePath: item.filePath,
        translator: item.translator,
        coOwners,
        updatedAt: nowIso,
      };
    } else {
      ledger.entries[item.infoPath] = {
        infoPath: item.infoPath,
        storyId: item.storyId,
        filePath: item.filePath,
        source: 'human',
        translator: item.translator,
        ownerGithubId: prAuthorId,
        ownerGithubLogin: prAuthorLogin,
        updatedAt: nowIso,
      };
    }
  }

  ledger.updatedAt = nowIso;
  writeTextUtf8(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
}

async function listAllPrFiles(prNumber: number): Promise<GhPrFile[]> {
  const all: GhPrFile[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await ghApi<GhPrFile[]>(
      `/repos/${OWNER}/${REPO}/pulls/${prNumber}/files?per_page=100&page=${page}`,
    );
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function fetchFileContentFromRef(
  headOwner: string,
  headRepo: string,
  filePath: string,
  ref: string,
): Promise<string> {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const res = await ghApi<{ content?: string; download_url?: string }>(
    `/repos/${headOwner}/${headRepo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
  );
  if (res.content) {
    return Buffer.from(res.content.replace(/\n/g, ''), 'base64').toString('utf8');
  }
  if (res.download_url) {
    const rawResp = await fetch(res.download_url);
    if (rawResp.ok) return await rawResp.text();
  }
  return '';
}

async function processSinglePr(
  prNumber: number,
  isSweepMode: boolean,
): Promise<'merged' | 'needs_admin_review' | 'rejected' | 'skipped'> {
  console.info(`\n[process-pr] === Checking PR #${prNumber} ===`);
  const pr = await ghApi<GhPull>(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`);

  if (pr.state !== 'open' || pr.merged) {
    console.info(`[process-pr] PR #${prNumber} is already ${pr.state} (merged=${Boolean(pr.merged)}), skipping.`);
    return 'skipped';
  }
  if (pr.base.ref !== 'main') {
    console.info(`[process-pr] PR #${prNumber} targets ${pr.base.ref}, skipping.`);
    return 'skipped';
  }
  if (isSweepMode && pr.labels?.some((l) => l.name === 'needs-admin-review')) {
    console.info(`[process-pr] PR #${prNumber} already labeled needs-admin-review, skipping in sweep mode.`);
    return 'skipped';
  }

  // Always sync local working tree with remote main before inspecting/merging
  git(['pull', 'origin', 'main', '--rebase']);

  const prAuthorId = pr.user.id;
  const prAuthorLogin = pr.user.login;

  let isMaintainer = prAuthorLogin.toLowerCase() === OWNER.toLowerCase();
  if (!isMaintainer) {
    try {
      const perm = await ghApi<{ permission: string }>(
        `/repos/${OWNER}/${REPO}/collaborators/${encodeURIComponent(prAuthorLogin)}/permission`,
      );
      if (['admin', 'maintain'].includes(perm.permission)) {
        isMaintainer = true;
      }
    } catch {
      // Non-collaborator
    }
  }

  const prFiles = await listAllPrFiles(prNumber);
  const headOwner = pr.head.repo ? pr.head.repo.owner.login : OWNER;
  const headRepo = pr.head.repo ? pr.head.repo.name : REPO;
  const headSha = pr.head.sha;

  const files: PrFileInput[] = [];
  for (const f of prFiles) {
    let content = '';
    if (f.status !== 'removed' && f.filename.toLowerCase().endsWith('.csv')) {
      try {
        content = await fetchFileContentFromRef(headOwner, headRepo, f.filename, headSha);
      } catch (err) {
        console.warn(`[process-pr] Failed to fetch ${f.filename}: ${String(err)}`);
      }
    }
    const localAbs = path.join(ROOT, ...f.filename.split('/'));
    const previousContent = fs.existsSync(localAbs) ? readTextUtf8(localAbs) : undefined;
    files.push({
      filename: f.filename,
      status: f.status,
      previous_filename: f.previous_filename,
      content,
      previousContent,
    });
  }

  // Handle empty PR or duplicate PR whose files are already byte-for-byte identical on main
  if (files.length === 0) {
    await ghApi(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments`, {
      method: 'POST',
      body: JSON.stringify({
        body: '## ℹ️ 空提交已自动关闭\n\n该 PR 未包含任何文件变更（通常是因为相同内容刚刚已合入主库），已自动关闭。',
      }),
    });
    await ghApi(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'closed' }),
    });
    console.info(`[process-pr] PR #${prNumber} has 0 changed files; closed cleanly.`);
    return 'skipped';
  }

  const allAlreadyIdenticalOnMain = files.every(
    (f) => f.status !== 'removed' && f.previousContent !== undefined && f.previousContent === f.content,
  );
  if (allAlreadyIdenticalOnMain) {
    await ghApi(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments`, {
      method: 'POST',
      body: JSON.stringify({
        body: '## ℹ️ 重复投稿已自动关闭\n\n本 PR 包含的全部译文文件已在主库中存在且内容完全一致，已自动关闭以保持列表整洁。',
      }),
    });
    await ghApi(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'closed' }),
    });
    console.info(`[process-pr] PR #${prNumber} is byte-for-byte identical to main; closed cleanly.`);
    return 'skipped';
  }

  const catalog = JSON.parse(
    readTextUtf8(path.join(ROOT, 'meta', 'catalog-status.json')),
  ) as CatalogStatusIndex;
  const ledger = JSON.parse(
    readTextUtf8(path.join(ROOT, 'meta', 'ownership.json')),
  ) as OwnershipLedger;
  const allowlistPath = path.join(ROOT, 'meta', 'allowlist.json');
  const allowlist = fs.existsSync(allowlistPath)
    ? (JSON.parse(readTextUtf8(allowlistPath)) as AllowlistConfig)
    : undefined;

  const decision = evaluateSubmission({
    prAuthorId,
    prAuthorLogin,
    isMaintainer,
    files,
    catalog,
    ledger,
    allowlist,
  });

  console.info(`[process-pr] PR #${prNumber} verdict=${decision.verdict}`);

  const warnBlock = decision.warnings.length
    ? '\n\n### 提示与建议\n' + decision.warnings.map((w) => `- ${w}`).join('\n')
    : '';

  if (decision.verdict === 'reject') {
    const body =
      `## ❌ 投稿未通过自动门禁校验\n\n` +
      decision.reasons.map((r) => `- ${r}`).join('\n') +
      warnBlock +
      `\n\n请使用 **SC Translation Studio** 核对白名单资格、文件命名与格式后再提交。`;
    await ghApi(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    if (decision.shouldClosePr) {
      await ghApi(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`, {
        method: 'PATCH',
        body: JSON.stringify({ state: 'closed' }),
      });
    }
    return 'rejected';
  }

  if (decision.verdict === 'needs_admin_review') {
    try {
      await ghApi(`/repos/${OWNER}/${REPO}/issues/${prNumber}/labels`, {
        method: 'POST',
        body: JSON.stringify({ labels: ['needs-admin-review'] }),
      });
    } catch {
      // Ignore label error
    }
    const body =
      `## 🛡️ 已通过基础校验，等待仓库管理员复核\n\n` +
      `本次提交涉及已有历史人工译文或公共词典修改，为保护原作者成果已转入人工审批队列。` +
      warnBlock;
    await ghApi(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    });
    return 'needs_admin_review';
  }

  // verdict === 'auto_merge': Merge FIRST, comment AFTER so failed merges never leave false ✅ comments!
  let usedFallback = false;
  let fallbackSha = '';

  try {
    await ghApi(`/repos/${OWNER}/${REPO}/pulls/${prNumber}/merge`, {
      method: 'PUT',
      body: JSON.stringify({
        merge_method: 'squash',
        commit_title: `feat(story): ${pr.title} (#${prNumber})`,
      }),
    });
    console.info(`[process-pr] PR #${prNumber} merged via GitHub squash API.`);
    git(['pull', 'origin', 'main', '--rebase']);
  } catch (err) {
    const apiErr = err as GhApiError;
    const status = apiErr.status ?? 0;
    const isStaleForkOrMergeBlocked =
      status === 403 || status === 405 || status === 409 || String(err).includes('Resource not accessible');

    if (!isStaleForkOrMergeBlocked) {
      throw err;
    }

    console.warn(
      `[process-pr] PR #${prNumber} squash API returned HTTP ${status} (likely stale fork behind .github/workflows update); switching to trusted CSV fallback commit...`,
    );

    // Safety guard: only ever write validated CSVs under data/story/ or data/dict/
    for (const f of files) {
      if (f.status === 'removed' || !isSafeDataCsvPath(f.filename) || !f.content) {
        throw new Error(`Refusing fallback write for unsafe or empty path: ${f.filename}`);
      }
    }

    git(['pull', 'origin', 'main', '--rebase']);
    for (const f of files) {
      const targetAbs = path.join(ROOT, ...f.filename.split('/'));
      writeTextUtf8(targetAbs, f.content!);
      git(['add', '--', f.filename]);
    }

    // Resolve contributor display name so GitHub Contributors graph credits them accurately
    let authorName = prAuthorLogin;
    try {
      const u = await ghApi<{ name?: string | null }>(`/users/${encodeURIComponent(prAuthorLogin)}`);
      if (u.name && u.name.trim()) authorName = u.name.trim();
    } catch {
      // Fallback to login
    }
    const authorEmail = `${prAuthorId}+${prAuthorLogin}@users.noreply.github.com`;

    const diffCached = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();

    if (diffCached) {
      git([
        'commit',
        `--author=${authorName} <${authorEmail}>`,
        '-m',
        `feat(story): ${pr.title} (#${prNumber})`,
      ]);
      git(['push', 'origin', 'main']);
      fallbackSha = git(['rev-parse', '--short', 'HEAD']);
      usedFallback = true;
      console.info(`[process-pr] PR #${prNumber} landed via fallback commit ${fallbackSha} as ${authorName} <${authorEmail}>.`);
    }

    await ghApi(`/repos/${OWNER}/${REPO}/pulls/${prNumber}`, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'closed' }),
    });
  }

  // Update ownership ledger & rebuild index immediately so subsequent PRs in a sweep see live state
  applyOwnershipUpdate(decision, prAuthorId, prAuthorLogin);
  buildIndex(ROOT);

  git(['add', 'meta/ownership.json', 'meta/catalog-status.json', 'meta/manifest.json']);
  const metaDirty = execFileSync('git', ['diff', '--cached', '--name-only'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim();
  if (metaDirty) {
    git([
      'commit',
      '-m',
      `chore(meta): update ownership and index after PR #${prNumber} [skip ci]`,
    ]);
    git(['push', 'origin', 'main']);
  }

  const claimedList = decision.claimedStories
    .map((c) => `- \`${c.infoPath}\` → \`${c.filePath}\`（译者：${c.translator}，模式：\`${c.mode}\`）`)
    .join('\n');

  const headline = usedFallback
    ? `## ✅ 门禁全绿，已通过兼容通道自动合入主库并登记贡献归属（Commit \`${fallbackSha}\`）`
    : `## ✅ 门禁全绿，已自动合入主库并登记贡献归属`;
  const fallbackNote = usedFallback
    ? `\n\n> 注：因你的个人 Fork 分支落后于近期工作流更新，门禁已自动改用安全兼容通道保留你的 GitHub 署名直接合入主库并关闭本 PR，贡献同样计入仓库 Contributors。`
    : '';

  const body =
    `${headline}\n\n` +
    claimedList +
    warnBlock +
    fallbackNote +
    `\n\n感谢 @${prAuthorLogin} 的翻译贡献！合入后将自动计入本仓库 Contributors 留名。`;

  await ghApi(`/repos/${OWNER}/${REPO}/issues/${prNumber}/comments`, {
    method: 'POST',
    body: JSON.stringify({ body }),
  });

  return 'merged';
}

async function main(): Promise<void> {
  const modeArg = (process.argv[2] ?? 'all').trim();

  git(['config', 'user.name', 'sczh-gatekeeper[bot]']);
  git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);

  let prNumbers: number[] = [];
  let isSweepMode = false;

  if (modeArg === 'all' || modeArg === '') {
    isSweepMode = true;
    const openPrs = await ghApi<GhPull[]>(
      `/repos/${OWNER}/${REPO}/pulls?state=open&base=main&per_page=100`,
    );
    prNumbers = openPrs.map((p) => p.number).sort((a, b) => a - b);
    console.info(`[process-pr] Sweep mode found ${prNumbers.length} open PRs: ${prNumbers.join(', ')}`);
  } else {
    prNumbers = modeArg
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  }

  let mergedCount = 0;
  let rejectedCount = 0;

  for (const num of prNumbers) {
    const outcome = await processSinglePr(num, isSweepMode);
    if (outcome === 'merged') mergedCount += 1;
    if (outcome === 'rejected') rejectedCount += 1;
  }

  const outFile = process.env.GITHUB_OUTPUT;
  if (outFile) {
    fs.appendFileSync(outFile, `merged_count=${mergedCount}\n`, 'utf8');
    fs.appendFileSync(outFile, `rejected_count=${rejectedCount}\n`, 'utf8');
  }

  console.info(`[process-pr] Summary: merged=${mergedCount}, rejected=${rejectedCount}, processed=${prNumbers.length}`);

  // In single-PR trigger mode, mark workflow red if the single PR was rejected
  if (!isSweepMode && prNumbers.length === 1 && rejectedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[process-pr] Fatal error:', err);
  process.exit(1);
});
