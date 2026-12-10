import Papa from 'papaparse';
import { decodeCsvNewlines, isStoryPath, normalizeStoryPath, stripBom, trimSpaces } from './normalize.js';

export type LintSeverity = 'error' | 'warning';

export interface LintIssue {
  file: string;
  line: number;
  severity: LintSeverity;
  rule: string;
  message: string;
}

const UNTRANSLATED_NAME_PAIRS: ReadonlyArray<[jp: string, zh: string]> = [
  ['櫻木真乃', '樱木真乃'],
  ['風野灯織', '风野灯织'],
  ['八宮めぐる', '八宫巡'],
  ['月岡恋鐘', '月冈恋钟'],
  ['田中摩美々', '田中摩美美'],
  ['白瀬咲耶', '白濑咲耶'],
  ['三峰結華', '三峰结华'],
  ['幽谷霧子', '幽谷雾子'],
  ['小宮果穂', '小宫果穗'],
  ['園田智代子', '园田智代子'],
  ['西城樹里', '西城树里'],
  ['有栖川夏葉', '有栖川夏叶'],
  ['芹沢あさひ', '芹泽朝日'],
  ['黛冬優子', '黛冬优子'],
  ['浅倉透', '浅仓透'],
  ['樋口円香', '樋口圆香'],
  ['市川雛菜', '市川雏菜'],
  ['七草にちか', '七草日花'],
  ['緋田美琴', '绯田美琴'],
  ['斑鳩ルカ', '斑鸠路加'],
  ['鈴木羽那', '铃木羽那'],
  ['郁田はるき', '郁田春希'],
];

export const DIALOGUE_LINE_MAX_LEN = 20;
export const SELECT_LINE_MAX_LEN = 12;

export function lintStoryCsvContent(
  csvText: string,
  fileLabel: string,
  options: { requireTranslator?: boolean; disallowAiLabel?: boolean } = {},
): LintIssue[] {
  const issues: LintIssue[] = [];
  const requireTranslator = options.requireTranslator ?? true;
  const disallowAiLabel = options.disallowAiLabel ?? false;
  const clean = stripBom(csvText);

  if (clean.includes('\uFFFD')) {
    issues.push({
      file: fileLabel,
      line: 1,
      severity: 'error',
      rule: 'utf8-encoding',
      message: '文件包含损坏字符 (U+FFFD)，请确认使用 UTF-8 编码保存',
    });
  }

  const parsed = Papa.parse<Record<string, string>>(clean, {
    header: true,
    skipEmptyLines: true,
  });

  if (parsed.errors.length > 0) {
    for (const err of parsed.errors.slice(0, 5)) {
      issues.push({
        file: fileLabel,
        line: (err.row ?? 0) + 2,
        severity: 'error',
        rule: 'csv-parse',
        message: `CSV 解析失败: ${err.message}`,
      });
    }
  }

  const fields = parsed.meta.fields ?? [];
  for (const col of ['id', 'name', 'text', 'trans']) {
    if (!fields.includes(col)) {
      issues.push({
        file: fileLabel,
        line: 1,
        severity: 'error',
        rule: 'csv-columns',
        message: `缺少必需表头列 "${col}"`,
      });
    }
  }

  let hasInfo = false;
  let hasTranslator = false;
  let translatedLineCount = 0;

  parsed.data.forEach((row, idx) => {
    const lineNo = idx + 2;
    const id = trimSpaces(row.id);
    const name = trimSpaces(row.name);
    const transRaw = row.trans ?? '';

    if (id === 'info') {
      if (!name) {
        issues.push({
          file: fileLabel,
          line: lineNo,
          severity: 'error',
          rule: 'info-empty',
          message: '"info" 行逻辑路径为空',
        });
      } else {
        const norm = normalizeStoryPath(name);
        if (!isStoryPath(norm)) {
          issues.push({
            file: fileLabel,
            line: lineNo,
            severity: 'error',
            rule: 'info-invalid-prefix',
            message: `不支持的剧情逻辑路径前缀: ${norm}`,
          });
        } else {
          hasInfo = true;
        }
      }
      return;
    }

    if (id === '译者' || id === 'translator') {
      if (name) {
        hasTranslator = true;
        if (disallowAiLabel && /^AI(?:\(|$|\s)/i.test(name)) {
          issues.push({
            file: fileLabel,
            line: lineNo,
            severity: 'error',
            rule: 'ai-in-human-tier',
            message: '人工译文目录 data/story/ 禁止标注为 AI 译者，请人工校对并署名本人',
          });
        }
      }
      return;
    }

    if (!transRaw.trim()) return;
    translatedLineCount += 1;
    const trans = decodeCsvNewlines(transRaw, true);

    if (/[『』]/.test(trans)) {
      issues.push({
        file: fileLabel,
        line: lineNo,
        severity: 'warning',
        rule: 'punct-quotes',
        message: '建议将日文引号『』改为中文“”或《》',
      });
    }
    if (trans.includes('~')) {
      issues.push({
        file: fileLabel,
        line: lineNo,
        severity: 'warning',
        rule: 'punct-tilde',
        message: '建议使用全角波浪号（～）替代半角 (~)',
      });
    }
    if (/\.\.\./.test(trans) || /(?:^|[^…])…(?:[^…]|$)/.test(trans)) {
      issues.push({
        file: fileLabel,
        line: lineNo,
        severity: 'warning',
        rule: 'punct-ellipsis',
        message: '建议使用双中文省略号（……）',
      });
    }
    if (/[\u4e00-\u9fff],[\u4e00-\u9fff]/.test(trans)) {
      issues.push({
        file: fileLabel,
        line: lineNo,
        severity: 'warning',
        rule: 'punct-comma',
        message: '中文句子间请使用全角逗号（，）',
      });
    }
    if (/[\u4e00-\u9fff](?:酱|桑)(?:[，。！？～…,~!?\s”」]|$)/.test(trans)) {
      issues.push({
        file: fileLabel,
        line: lineNo,
        severity: 'warning',
        rule: 'honorific-style',
        message: '社区规范建议省略 ちゃん/さん，不译为“酱/桑”',
      });
    }

    for (const [jp, zh] of UNTRANSLATED_NAME_PAIRS) {
      if (trans.includes(jp)) {
        issues.push({
          file: fileLabel,
          line: lineNo,
          severity: 'warning',
          rule: 'canonical-name',
          message: `存在未转换日文角色名 "${jp}"，规范译名为 "${zh}"`,
        });
      }
    }

    const maxLen = id === 'select' ? SELECT_LINE_MAX_LEN : DIALOGUE_LINE_MAX_LEN;
    for (const l of trans.split('\n')) {
      let width = 0;
      for (const ch of l) {
        width += ch.charCodeAt(0) <= 0x7f ? 0.5 : 1;
      }
      if (Math.ceil(width) > maxLen) {
        issues.push({
          file: fileLabel,
          line: lineNo,
          severity: 'warning',
          rule: id === 'select' ? 'select-line-length' : 'text-line-length',
          message: `单行视觉宽度 ${Math.ceil(width)} 超过建议上限 ${maxLen} 字，建议用 \\n 断行`,
        });
        break;
      }
    }
  });

  if (!hasInfo) {
    issues.push({
      file: fileLabel,
      line: 1,
      severity: 'error',
      rule: 'missing-info',
      message: '缺少有效的 "info" 逻辑路径行',
    });
  }
  if (requireTranslator && !hasTranslator) {
    issues.push({
      file: fileLabel,
      line: 1,
      severity: 'error',
      rule: 'missing-translator',
      message: '缺少 "译者" 署名行',
    });
  }
  if (translatedLineCount === 0) {
    issues.push({
      file: fileLabel,
      line: 1,
      severity: 'error',
      rule: 'empty-translation',
      message: '译文列 trans 全部为空，未检测到有效翻译内容',
    });
  }

  return issues;
}
