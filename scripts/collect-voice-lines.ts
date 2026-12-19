/**
 * Collect Japanese voice-bubble lines (no translations) for AI translation:
 *  - wikiwiki.jp/shinycolors generic serif pages + per-idol pages (tables with a "ボイス" header)
 *  - optional static voice JSONs already mirrored in R2 (`--r2 sounds/json/.../mypage_comments.json ...`)
 * Output: meta/voice-untranslated.csv (text,trans) with lines absent from existing type-text CSVs.
 *
 * Usage: pnpm tsx scripts/collect-voice-lines.ts [--r2 <relPath> ...] [--no-wiki] [--delay=1200]
 */
import fs from 'node:fs';
import path from 'node:path';
import Papa from 'papaparse';
import { readTextUtf8, writeTextUtf8 } from './fs-utils.js';

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);
const WIKI_BASE = 'https://wikiwiki.jp/shinycolors/';
const R2_BASE = (process.env.SC_ASSET_BASE_URL ?? 'https://assets.283-studio.org/assets').replace(/\/+$/, '');
const UA = 'SCTranslationData-zh-VoiceCollector/1.0 (+https://github.com/Yiyiko/SCTranslationData-zh)';

const GENERIC_PAGES = ['アイドルの汎用セリフ集', 'オーディション時のセリフ集', 'フェス控室のセリフ集'];

const JP_RE = /[\u3040-\u30ff\u4e00-\u9fff]/;

function argList(flag: string): string[] {
  const out: string[] = [];
  const argv = process.argv.slice(2);
  const i = argv.indexOf(flag);
  if (i < 0) return out;
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) out.push(argv[j]);
  return out;
}

const delayMs = Number((process.argv.find((a) => a.startsWith('--delay=')) ?? '--delay=1200').split('=')[1]) || 1200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function compactKey(text: string): string {
  return text.replace(/\\n/g, '').replace(/[\s\u3000]+/g, '').trim();
}

function normalizeLine(raw: string): string {
  return raw
    .replace(/\r?\n/g, '\\n')
    .replace(/(?:\\n)+$/g, '')
    .replace(/^(?:\\n)+/g, '')
    .trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function extractVoiceLinesFromHtml(html: string): string[] {
  const out: string[] = [];
  const tables = html.match(/<table[\s\S]*?<\/table>/g) ?? [];
  for (const table of tables) {
    const rows = table.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
    if (rows.length < 2) continue;
    const cellsOf = (row: string): string[] =>
      [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((m) =>
        decodeEntities(m[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).trim(),
      );
    const header = cellsOf(rows[0] ?? '');
    if (!header.some((h) => h.includes('ボイス'))) continue;
    for (const row of rows.slice(1)) {
      const cells = cellsOf(row);
      for (const cell of cells.slice(1)) {
        const line = normalizeLine(cell);
        if (line && JP_RE.test(line)) out.push(line);
      }
    }
  }
  return out;
}

export function collectCommentStrings(root: unknown, out: string[], depth = 0, seen = new Set<unknown>()): void {
  if (!root || typeof root !== 'object' || depth > 8 || seen.has(root)) return;
  seen.add(root);
  if (Array.isArray(root)) {
    for (const item of root) collectCommentStrings(item, out, depth + 1, seen);
    return;
  }
  const rec = root as Record<string, unknown>;
  if (typeof rec.comment === 'string' && rec.comment.trim()) out.push(normalizeLine(rec.comment));
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object') collectCommentStrings(v, out, depth + 1, seen);
  }
}

function loadKnownKeys(): Set<string> {
  const known = new Set<string>();
  for (const rel of ['data/type-text.csv', 'ai/type-text.csv']) {
    const file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) continue;
    const parsed = Papa.parse<{ text?: string; trans?: string }>(readTextUtf8(file), {
      header: true,
      skipEmptyLines: true,
    });
    for (const row of parsed.data) {
      if (row.text && row.trans && row.trans.trim()) known.add(compactKey(row.text));
    }
  }
  return known;
}

async function fetchText(url: string): Promise<string | null> {
  try {
    let resp = await fetch(url, { headers: { 'User-Agent': UA } });
    for (let retry = 0; resp.status === 429 && retry < 3; retry++) {
      await sleep(5000 * (retry + 1));
      resp = await fetch(url, { headers: { 'User-Agent': UA } });
    }
    if (!resp.ok) {
      console.warn(`[voice] HTTP ${resp.status} ${url}`);
      return null;
    }
    return await resp.text();
  } catch (err) {
    console.warn(`[voice] fetch failed ${url}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function main(): Promise<void> {
  const collected = new Map<string, { text: string; source: string }>();
  const add = (line: string, source: string) => {
    const key = compactKey(line);
    if (key && !collected.has(key)) collected.set(key, { text: line, source });
  };

  if (!process.argv.includes('--no-wiki')) {
    const pages = [...GENERIC_PAGES];
    for (const name of pages) {
      const html = await fetchText(WIKI_BASE + encodeURIComponent(name));
      if (!html) {
        await sleep(delayMs);
        continue;
      }
      const lines = extractVoiceLinesFromHtml(html);
      lines.forEach((l) => add(l, `wiki:${name}`));
      console.info(`[voice] wiki ${name}: ${lines.length} lines`);
      await sleep(delayMs);
    }
  }

  for (const rel of argList('--r2')) {
    const text = await fetchText(`${R2_BASE}/${rel.replace(/^\/+/, '')}`);
    if (!text) continue;
    try {
      const lines: string[] = [];
      collectCommentStrings(JSON.parse(text.replace(/^\uFEFF/, '')), lines);
      lines.forEach((l) => add(l, `r2:${rel}`));
      console.info(`[voice] r2 ${rel}: ${lines.length} lines`);
    } catch {
      console.warn(`[voice] r2 ${rel}: not valid JSON`);
    }
  }

  const known = loadKnownKeys();
  const fresh = [...collected.entries()].filter(([k]) => !known.has(k)).map(([, v]) => v);
  const csv = Papa.unparse(
    { fields: ['text', 'trans'], data: fresh.map((v) => [v.text, '']) },
    { newline: '\n' },
  );
  writeTextUtf8(path.join(ROOT, 'meta', 'voice-untranslated.csv'), `${csv}\n`);
  console.info(
    `[voice] collected=${collected.size} knownTranslated=${known.size} untranslated=${fresh.length} -> meta/voice-untranslated.csv`,
  );
}

if (process.argv[1] && /collect-voice-lines/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
