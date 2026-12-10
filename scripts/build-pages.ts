import fs from 'node:fs';
import path from 'node:path';
import type { RepoManifest } from '../packages/lint-core/index.js';
import { copyTree, readTextUtf8, writeTextUtf8 } from './fs-utils.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const DIST = path.join(ROOT, 'dist-pages');

function main(): void {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  // Publish lightweight hot-update meta, raw templates, and portraits to gh-pages
  copyTree(path.join(ROOT, 'meta'), path.join(DIST, 'meta'));
  copyTree(path.join(ROOT, 'templates', 'story'), path.join(DIST, 'templates', 'story'));
  if (fs.existsSync(path.join(ROOT, 'assets'))) {
    copyTree(path.join(ROOT, 'assets'), path.join(DIST, 'assets'));
  }

  // Also publish human stories & AI story CSVs so Studio can preview uploaded translations & export AI drafts via fast mirrors
  if (fs.existsSync(path.join(ROOT, 'data', 'story'))) {
    copyTree(path.join(ROOT, 'data', 'story'), path.join(DIST, 'data', 'story'));
  }
  copyTree(path.join(ROOT, 'ai', 'story'), path.join(DIST, 'ai', 'story'));

  const manifest = JSON.parse(readTextUtf8(path.join(ROOT, 'meta', 'manifest.json'))) as RepoManifest;
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SCTranslationData-zh · 闪耀色彩新一代中文汉化资源仓</title>
  <style>
    body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 760px; margin: 48px auto; padding: 0 20px; color: #0f172a; line-height: 1.65; }
    .card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px 24px; margin: 20px 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-top: 12px; }
    .stat { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px; }
    .num { font-size: 1.5rem; font-weight: 700; color: #0284c7; }
    code { background: #e2e8f0; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }
    a { color: #0284c7; }
  </style>
</head>
<body>
  <h1>SCTranslationData-zh 汉化资源索引服务</h1>
  <p>本站点为 <strong>SC Translation Studio</strong> 与 <strong>ShinyColors-zh</strong> 提供实时热更新目录索引与未译剧情原文模板服务。</p>
  <div class="card">
    <strong>当前资源快照</strong>（版本 <code>${manifest.version}</code> · 提交 <code>${manifest.commit}</code> · 更新于 <code>${manifest.generatedAt}</code>）
    <div class="grid">
      <div class="stat"><div class="num">${manifest.stats.totalStories}</div><div>总收录剧情</div></div>
      <div class="stat"><div class="num">${manifest.stats.humanFull}</div><div>人工全译</div></div>
      <div class="stat"><div class="num">${manifest.stats.humanPartial}</div><div>人工部分译</div></div>
      <div class="stat"><div class="num">${manifest.stats.aiOnly}</div><div>纯 AI 待补翻</div></div>
      <div class="stat"><div class="num">${manifest.stats.withTemplate}</div><div>可导出原文模板</div></div>
    </div>
  </div>
  <ul>
    <li><a href="./meta/manifest.json">meta/manifest.json</a>（启动热更新校验清单）</li>
    <li><a href="./meta/catalog-status.json">meta/catalog-status.json</a>（全量时序分类与译者状态索引）</li>
    <li><a href="./meta/ownership.json">meta/ownership.json</a>（译者归属保护账本）</li>
    <li><a href="https://github.com/Yiyiko/SCTranslationData-zh">GitHub 主仓库</a> · <a href="https://github.com/Yiyiko/SCTranslationStudio">桌面端工具</a> · <a href="https://github.com/Yiyiko/ShinyColors-zh">网页端汉化插件</a></li>
  </ul>
</body>
</html>
`;
  writeTextUtf8(path.join(DIST, 'index.html'), html);
  writeTextUtf8(path.join(DIST, '.nojekyll'), '');
  console.info('[build:pages] Built dist-pages/ successfully.');
}

main();
