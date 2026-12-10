import { describe, expect, it } from 'vitest';
import {
  buildCanonicalStoryRelPath,
  extractCategoryAndId,
  isPureAiTranslator,
  isStoryPath,
  lintStoryCsvContent,
  OFFICIAL_CHARACTERS,
  OFFICIAL_UNITS,
  type AllowlistConfig,
  type CatalogStatusIndex,
  type OwnershipLedger,
} from '../packages/lint-core/index.js';
import { evaluateSubmission } from '../scripts/gatekeeper-check.js';

const sampleCsv = (info: string, translator: string, line2 = '今天也一起加油吧') =>
  `id,name,text,trans\n1000000000001,真乃,おはよう,早上好\n1000000000002,プロデューサー,今日も頑張ろう,${line2}\ninfo,${info},,\n译者,${translator},,\n`;

function makeFixtures() {
  const suggested = buildCanonicalStoryRelPath({
    cat: 'produce_events',
    storyId: '200109901',
    charNameJp: '櫻木真乃',
    cardOrEventName: '【テストカード】櫻木真乃',
    episodeTitle: '第1話',
    part: '01',
  });

  const catalog: CatalogStatusIndex = {
    version: '1.0.0',
    generatedAt: '2026-12-01T00:00:00Z',
    stats: {
      totalStories: 1,
      humanFull: 0,
      humanPartial: 0,
      aiOnly: 1,
      untranslated: 0,
      withTemplate: 1,
      totalChapters: 1,
    },
    units: OFFICIAL_UNITS,
    characters: OFFICIAL_CHARACTERS,
    chapters: [],
    stories: [
      {
        infoPath: 'produce_events/200109901.json',
        storyId: '200109901',
        cat: 'produce_events',
        unitId: 'illumination_stars',
        charId: 'mano',
        charNameJp: '櫻木真乃',
        charNameZh: '樱木真乃',
        subCategory: 'p_card',
        typeLabel: '角色剧情',
        chapterKey: 'pe:mano:【テストカード】櫻木真乃',
        cardOrEventName: '【テストカード】櫻木真乃',
        title: '第1話',
        titleZh: '',
        part: '01',
        releaseDate: '2026-01-01',
        timelineOrder: 1,
        totalLines: 2,
        suggestedPath: suggested,
        status: 'ai_only',
        coveragePct: 100,
        translatedLines: 2,
        translator: 'AI(deepseek-v4.1-flash)',
        ownerGithubId: null,
        ownerGithubLogin: null,
        ownershipSource: 'ai',
        dataRelPath: null,
        aiRelPath: 'ai/story/produce_events/200109901.csv',
        hasTemplate: true,
      },
    ],
  };

  const ledger: OwnershipLedger = {
    version: 1,
    updatedAt: '2026-12-01T00:00:00Z',
    entries: {
      'produce_events/200109901.json': {
        infoPath: 'produce_events/200109901.json',
        storyId: '200109901',
        filePath: 'ai/story/produce_events/200109901.csv',
        source: 'ai',
        translator: 'AI(deepseek-v4.1-flash)',
        ownerGithubId: null,
        ownerGithubLogin: null,
        updatedAt: '2026-12-01T00:00:00Z',
      },
    },
  };

  return { suggested, catalog, ledger };
}

describe('gatekeeper-check & lint-core', () => {
  it('detects legacy unprefixed LLM translator labels without catching human rewrites', () => {
    expect(isPureAiTranslator('AI(deepseek-v4.1-flash)')).toBe(true);
    expect(isPureAiTranslator('gpt-4o-2024-05-13')).toBe(true);
    expect(isPureAiTranslator('qwen-max-0125')).toBe(true);
    expect(isPureAiTranslator('deepseek-chat')).toBe(true);
    expect(isPureAiTranslator('gemini-pro')).toBe(true);
    expect(isPureAiTranslator('AI初翻（gpt-4o）+奥術心白重译')).toBe(false);
    expect(isPureAiTranslator('魚見')).toBe(false);
  });

  it('auto-merges valid human claim over AI story with canonical path', () => {
    const { suggested, catalog, ledger } = makeFixtures();
    const res = evaluateSubmission({
      prAuthorId: 1001,
      prAuthorLogin: 'translatorA',
      isMaintainer: false,
      files: [
        {
          filename: suggested,
          status: 'added',
          content: sampleCsv('produce_events/200109901.json', '译者A'),
        },
      ],
      catalog,
      ledger,
    });
    expect(res.verdict).toBe('auto_merge');
    expect(res.claimedStories).toHaveLength(1);
    expect(res.claimedStories[0].mode).toBe('new_owner');
  });

  it('rejects deleting files or touching protected workflows', () => {
    const { suggested, catalog, ledger } = makeFixtures();
    const delRes = evaluateSubmission({
      prAuthorId: 1001,
      prAuthorLogin: 'translatorA',
      isMaintainer: false,
      files: [{ filename: suggested, status: 'removed' }],
      catalog,
      ledger,
    });
    expect(delRes.verdict).toBe('reject');

    const wfRes = evaluateSubmission({
      prAuthorId: 1001,
      prAuthorLogin: 'translatorA',
      isMaintainer: false,
      files: [{ filename: '.github/workflows/ci.yml', status: 'modified', content: 'bad' }],
      catalog,
      ledger,
    });
    expect(wfRes.verdict).toBe('reject');
  });

  it('blocks non-owner from modifying another translator story, while allowing self-update', () => {
    const { suggested, catalog, ledger } = makeFixtures();
    ledger.entries['produce_events/200109901.json'] = {
      infoPath: 'produce_events/200109901.json',
      storyId: '200109901',
      filePath: suggested,
      source: 'human',
      translator: '译者A',
      ownerGithubId: 1001,
      ownerGithubLogin: 'translatorA',
      updatedAt: '2026-12-01T00:00:00Z',
    };

    const otherRes = evaluateSubmission({
      prAuthorId: 2002,
      prAuthorLogin: 'translatorB',
      isMaintainer: false,
      files: [
        {
          filename: suggested,
          status: 'modified',
          content: sampleCsv('produce_events/200109901.json', '译者B'),
        },
      ],
      catalog,
      ledger,
    });
    expect(otherRes.verdict).toBe('reject');
    expect(otherRes.reasons[0]).toContain('归属保护拦截');

    const selfRes = evaluateSubmission({
      prAuthorId: 1001,
      prAuthorLogin: 'translatorA',
      isMaintainer: false,
      files: [
        {
          filename: suggested,
          status: 'modified',
          content: sampleCsv('produce_events/200109901.json', '译者A', '今天也要元气满满哦'),
        },
      ],
      catalog,
      ledger,
    });
    expect(selfRes.verdict).toBe('auto_merge');
    expect(selfRes.claimedStories[0].mode).toBe('self_update');
  });

  it('allows additive gap-fill on legacy partial stories and sends overwrites to admin review', () => {
    const { suggested, catalog, ledger } = makeFixtures();
    ledger.entries['produce_events/200109901.json'] = {
      infoPath: 'produce_events/200109901.json',
      storyId: '200109901',
      filePath: suggested,
      source: 'legacy',
      translator: '老译者',
      ownerGithubId: null,
      ownerGithubLogin: null,
      updatedAt: '2026-12-01T00:00:00Z',
    };
    const prevPartial = sampleCsv('produce_events/200109901.json', '老译者', '');

    const additiveRes = evaluateSubmission({
      prAuthorId: 3003,
      prAuthorLogin: 'helperC',
      isMaintainer: false,
      files: [
        {
          filename: suggested,
          status: 'modified',
          previousContent: prevPartial,
          content: sampleCsv('produce_events/200109901.json', '老译者、helperC', '补齐第二句'),
        },
      ],
      catalog,
      ledger,
    });
    expect(additiveRes.verdict).toBe('auto_merge');
    expect(additiveRes.claimedStories[0].mode).toBe('co_owner_patch');

    const overwriteRes = evaluateSubmission({
      prAuthorId: 3003,
      prAuthorLogin: 'helperC',
      isMaintainer: false,
      files: [
        {
          filename: suggested,
          status: 'modified',
          previousContent: sampleCsv('produce_events/200109901.json', '老译者', '原翻译'),
          content: sampleCsv('produce_events/200109901.json', 'helperC', '彻底重译'),
        },
      ],
      catalog,
      ledger,
    });
    expect(overwriteRes.verdict).toBe('needs_admin_review');
  });

  it('enforces strict and review allowlist modes on non-maintainer submissions', () => {
    const { suggested, catalog, ledger } = makeFixtures();
    const allowlist: AllowlistConfig = {
      version: 1,
      mode: 'strict',
      updatedAt: '2026-12-01T00:00:00Z',
      admins: [
        { id: 361829602, login: 'Yiyiko', enabled: true, addedAt: '2026-12-01T00:00:00Z' },
      ],
      translators: [
        { id: 1001, login: 'translatorA', enabled: true, addedAt: '2026-12-01T00:00:00Z' },
        { id: 1002, login: 'disabledUser', enabled: false, addedAt: '2026-12-01T00:00:00Z' },
      ],
    };

    // Unlisted user rejected & PR marked for auto-close in strict mode
    const strangerStrict = evaluateSubmission({
      prAuthorId: 9999,
      prAuthorLogin: 'stranger',
      isMaintainer: false,
      files: [{ filename: suggested, status: 'added', content: sampleCsv('produce_events/200109901.json', '路人') }],
      catalog,
      ledger,
      allowlist,
    });
    expect(strangerStrict.verdict).toBe('reject');
    expect(strangerStrict.shouldClosePr).toBe(true);

    // Disabled user also blocked
    const disabledRes = evaluateSubmission({
      prAuthorId: 1002,
      prAuthorLogin: 'disabledUser',
      isMaintainer: false,
      files: [{ filename: suggested, status: 'added', content: sampleCsv('produce_events/200109901.json', '禁用者') }],
      catalog,
      ledger,
      allowlist,
    });
    expect(disabledRes.verdict).toBe('reject');

    // Allowlisted user auto-merges cleanly
    const allowedRes = evaluateSubmission({
      prAuthorId: 1001,
      prAuthorLogin: 'translatorA',
      isMaintainer: false,
      files: [{ filename: suggested, status: 'added', content: sampleCsv('produce_events/200109901.json', '译者A') }],
      catalog,
      ledger,
      allowlist,
    });
    expect(allowedRes.verdict).toBe('auto_merge');

    // Review mode routes unlisted users to admin review instead of closing
    const reviewRes = evaluateSubmission({
      prAuthorId: 9999,
      prAuthorLogin: 'stranger',
      isMaintainer: false,
      files: [{ filename: suggested, status: 'added', content: sampleCsv('produce_events/200109901.json', '新人') }],
      catalog,
      ledger,
      allowlist: { ...allowlist, mode: 'review' },
    });
    expect(reviewRes.verdict).toBe('needs_admin_review');
  });

  it('recognizes support_skills paths and generates filesystem-safe canonical CSV paths', () => {
    const info = 'support_skills/001/promise_recover.json';
    expect(isStoryPath(info)).toBe(true);
    const { cat, storyId } = extractCategoryAndId(info);
    expect(cat).toBe('support_skills');
    expect(storyId).toBe('001/promise_recover');
    const relPath = buildCanonicalStoryRelPath({
      cat,
      storyId,
      charNameJp: '櫻木真乃',
      cardOrEventName: '支援技能',
      episodeTitle: '约定恢复',
      part: '01',
    });
    expect(relPath).toBe('data/story/櫻木真乃/支援技能/01_约定恢复_001_promise_recover.csv');
  });

  it('uses relaxed 20-char dialogue and 12-char select line-width warning thresholds', () => {
    const line20 = '一二三四五六七八九十一二三四五六七八九十';
    const line21 = `${line20}一`;
    const sel12 = '一二三四五六七八九十一二';
    const sel13 = `${sel12}三`;

    const okCsv =
      `id,name,text,trans\n1000000000001,真乃,おはよう,${line20}\nselect,,はい,${sel12}\ninfo,produce_events/200109901.json,,\n译者,测试译者,,\n`;
    const okIssues = lintStoryCsvContent(okCsv, 'ok.csv');
    expect(okIssues.some((i) => i.rule === 'text-line-length' || i.rule === 'select-line-length')).toBe(false);

    const warnCsv =
      `id,name,text,trans\n1000000000001,真乃,おはよう,${line21}\nselect,,はい,${sel13}\ninfo,produce_events/200109901.json,,\n译者,测试译者,,\n`;
    const warnIssues = lintStoryCsvContent(warnCsv, 'warn.csv');
    expect(warnIssues.some((i) => i.rule === 'text-line-length' && i.severity === 'warning')).toBe(true);
    expect(warnIssues.some((i) => i.rule === 'select-line-length' && i.severity === 'warning')).toBe(true);
  });
});
