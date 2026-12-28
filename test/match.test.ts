import { describe, expect, it } from 'vitest';
import {
  evaluateRecall,
  extractTokens,
  promptFeedbackKey,
  round2,
  scoreSkill,
  stripNegatedClauses,
  tagMatches,
  triggerMatches,
} from '../src/engine/match.ts';
import type { LearnedSkill } from '../src/shared/types.ts';

function makeSkill(
  overrides: Partial<LearnedSkill> & { title: string },
): LearnedSkill {
  const {
    stats: statsOverride,
    title,
    ...rest
  } = overrides;
  return {
    id: 'skill-1',
    name: 'learned-demo',
    title,
    description: '',
    tags: [],
    triggers: [],
    searchHints: [],
    body: '正文',
    createdAt: 1,
    updatedAt: 1,
    sourceSessionId: 'session-1',
    sourcePrompt: '',
    enabled: true,
    matchMode: 'inherit',
    needsOptimization: false,
    version: 1,
    ...rest,
    stats: {
      matched: 0,
      injected: 0,
      useful: 0,
      useless: 0,
      ...statsOverride,
    },
  };
}

const weekly = makeSkill({
  title: '周报整理流程',
  description: '把本周工作记录整理成结构化的周报',
  tags: ['周报', '汇报'],
  triggers: ['周报', '工作总结'],
});

describe('extractTokens', () => {
  it('提取英文词并过滤停用词，中文按词切分', () => {
    const tokens = extractTokens('Please write SQL report 周报整理');
    expect(tokens).toContain('sql');
    expect(tokens).toContain('report');
    expect(tokens).not.toContain('please');
    expect(tokens).toContain('周报');
    expect(tokens).toContain('整理');
    expect(tokens).not.toContain('周报整理');
  });

  it('中文分词不产生跨词 2-gram 噪声', () => {
    const promptTokens = extractTokens('用ws --help email 看看邮箱的命令');
    expect(promptTokens).toContain('email');
    expect(promptTokens).toContain('邮箱');
    expect(promptTokens).toContain('命令');
    expect(promptTokens).not.toContain('看邮');

    const descriptionTokens = extractTokens(
      '当用户要求查看邮箱最近的邮件、收件箱前几封或做邮件摘要时使用',
    );
    expect(descriptionTokens).toContain('邮箱');
    expect(descriptionTokens).toContain('邮件');
    expect(descriptionTokens).not.toContain('看邮');
  });

  it('去重并忽略空串', () => {
    const tokens = extractTokens('sql SQL sql');
    expect(tokens.filter((token) => token === 'sql')).toHaveLength(1);
    expect(extractTokens('')).toEqual([]);
  });

  it('保留有实际含义的单字领域词，不保留虚词、量词与泛动词', () => {
    const tokens = extractTokens('帮我查下xsk00000000000000001这张卡的状态');
    expect(tokens).toContain('xsk00000000000000001');
    expect(tokens).toContain('卡');
    expect(tokens).toContain('状态');
    for (const noise of ['帮', '我', '查', '下', '这', '张', '的']) {
      expect(tokens).not.toContain(noise);
    }
  });
});

describe('triggerMatches 与 tagMatches', () => {
  const prompt = '帮我整理一下本周的周报';
  const promptNorm = prompt.toLowerCase();
  const tokens = new Set(extractTokens(prompt));

  it('整串包含即命中', () => {
    expect(triggerMatches('周报', promptNorm, tokens)).toBe(true);
  });

  it('按分隔符拆段，任一段命中即可', () => {
    expect(triggerMatches('周报, 工作总结', promptNorm, tokens)).toBe(true);
    expect(triggerMatches('预算, 工作总结', promptNorm, tokens)).toBe(false);
  });

  it('中文逐字或英文逐词命中', () => {
    expect(triggerMatches('周报整理', promptNorm, tokens)).toBe(true);
    expect(triggerMatches('月度预算', promptNorm, tokens)).toBe(false);
    expect(triggerMatches('sql', '写一条 sql 查询', new Set(['sql', '查询']))).toBe(true);
    expect(triggerMatches('a', promptNorm, tokens)).toBe(false);
  });

  it('ASCII 别名忽略连字符与下划线差异', () => {
    const hyphenPrompt = '帮我打开 titan-flow';
    expect(
      triggerMatches('titanflow', hyphenPrompt, new Set(extractTokens(hyphenPrompt))),
    ).toBe(true);
    const compactPrompt = '帮我打开titanflow';
    expect(
      triggerMatches('titan-flow', compactPrompt, new Set(extractTokens(compactPrompt))),
    ).toBe(true);
    expect(
      tagMatches('titan_flow', compactPrompt, new Set(extractTokens(compactPrompt))),
    ).toBe(true);
  });

  it('标签精确包含或按字符/词匹配', () => {
    expect(tagMatches('周报', promptNorm, tokens)).toBe(true);
    expect(tagMatches('汇报', promptNorm, tokens)).toBe(false);
    expect(tagMatches('weekly', 'generate weekly report', new Set(['weekly', 'report']))).toBe(true);
  });

  it('忽略虚词量词与查询动作说法差异，但不会放过缺少对象词的触发词', () => {
    const cardPrompt = '帮我查下xsk00000000000000001这张卡的状态';
    const cardTokens = new Set(extractTokens(cardPrompt));
    expect(triggerMatches('卡状态查询', cardPrompt, cardTokens)).toBe(true);
    expect(tagMatches('状态查询', cardPrompt, cardTokens)).toBe(true);
    expect(triggerMatches('库存查询', cardPrompt, cardTokens)).toBe(false);
    expect(triggerMatches('SIM卡状态', cardPrompt, cardTokens)).toBe(false);

    const emailPrompt = '帮我看看邮箱里的最新邮件';
    expect(
      triggerMatches('看邮箱', emailPrompt, new Set(extractTokens(emailPrompt))),
    ).toBe(true);
    const reportPrompt = '新建报表';
    expect(
      triggerMatches('新建查询', reportPrompt, new Set(extractTokens(reportPrompt))),
    ).toBe(false);
  });
});

describe('scoreSkill', () => {
  const prompt = '帮我整理一下本周的周报';
  const promptNorm = prompt.toLowerCase();
  const tokens = new Set(extractTokens(prompt));

  it('四路信号全部命中时给出完整拆解', () => {
    const skill = makeSkill({
      title: weekly.title,
      description: weekly.description,
      tags: weekly.tags,
      triggers: weekly.triggers,
      stats: { matched: 0, injected: 0, useful: 5, useless: 0 },
    });
    const result = scoreSkill(skill, promptNorm, tokens, 0.35);
    expect(result.score).toBe(0.98);
    expect(result.passed).toBe(true);
    expect(result.reasons).toHaveLength(4);
    expect(result.reasons[0]).toContain('触发词命中');
    expect(result.reasons[0]).toContain('+0.40');
    expect(result.reasons[1]).toContain('关键词命中');
    expect(result.reasons[1]).toContain('+0.30');
    expect(result.reasons[2]).toContain('标签命中');
    expect(result.reasons[2]).toContain('+0.15');
    expect(result.reasons[3]).toContain('5 有用 / 0 内容不准');
    expect(result.reasons[3]).toContain('+0.13');
  });

  it('没有历史反馈时按中性 +0.08 计分', () => {
    const result = scoreSkill(weekly, promptNorm, tokens, 0.35);
    expect(result.score).toBe(0.93);
    expect(result.reasons[3]).toContain('暂无历史反馈');
    expect(result.reasons[3]).toContain('+0.08');
  });

  it('负反馈降低得分', () => {
    const skill = makeSkill({
      ...weekly,
      stats: { matched: 0, injected: 0, useful: 0, useless: 5 },
    });
    const result = scoreSkill(skill, promptNorm, tokens, 0.35);
    expect(result.score).toBe(0.87);
    expect(result.reasons[3]).toContain('0 有用 / 5 内容不准');
    expect(result.reasons[3]).toContain('+0.02');
  });

  it('未命中任何信号时仍给出四条 0 分依据', () => {
    const result = scoreSkill(weekly, '今天天气怎么样', new Set(extractTokens('今天天气怎么样')), 0.35);
    expect(result.reasons).toHaveLength(4);
    expect(result.reasons[0]).toBe('未命中触发词 → +0.00');
    expect(result.reasons[1]).toBe('未命中标题/描述/同义问法关键词 → +0.00');
    expect(result.reasons[2]).toBe('未命中标签 → +0.00');
    expect(result.score).toBe(0.08);
    expect(result.passed).toBe(false);
  });

  it('关键词命中 1 个给一半分值 +0.15', () => {
    const skill = makeSkill({
      title: '周报模板',
      description: '生成周报模板',
      triggers: [],
      tags: [],
    });
    const result = scoreSkill(skill, promptNorm, tokens, 0.35);
    expect(result.reasons[1]).toContain('关键词命中 1 个');
    expect(result.reasons[1]).toContain('+0.15');
    expect(result.score).toBe(0.23);
  });

  it('同义问法/检索词并入关键词池并标明命中来源', () => {
    const skill = makeSkill({
      title: '每周工作小结',
      description: '把工作记录汇总成文字',
      triggers: [],
      tags: [],
      searchHints: ['weekly report', '周报整理'],
    });
    const result = scoreSkill(skill, promptNorm, tokens, 0.35);
    // 标题/描述没有字面重叠，仅由同义问法/检索词命中「周报」与「整理」两个词元。
    expect(result.reasons[1]).toContain('关键词命中 2 个');
    expect(result.reasons[1]).toContain('同义问法/检索词');
    expect(result.reasons[1]).toContain('周报');
    expect(result.reasons[1]).toContain('整理');
    expect(result.reasons[1]).toContain('+0.30');
    expect(result.score).toBe(0.38);
  });

  it('自然口语说法无需专门补触发词也能过线：按卡号查卡状态', () => {
    const skill = makeSkill({
      name: 'learned-sim-card-status-query-by-iccid',
      title: '运营平台按ICCID查SIM卡状态',
      description:
        '当用户要查某张 SIM 卡或物联卡的状态（状态、激活时间、出库状态等）时使用：在运营平台 SIM卡库存管理→SIM卡列表页用 ICCID 精确定位并读取该行记录，最后高亮核对。',
      tags: ['SIM卡', '浏览器操作', '库存查询', '状态查询'],
      triggers: [
        'SIM卡状态',
        'ICCID查询',
        'SIM卡列表',
        '卡状态查询',
        '物联卡状态',
        '物联卡',
      ],
      searchHints: [
        '帮我查这张卡现在什么状态',
        '这个ICCID的卡正常吗',
        '查一下SIM卡的激活时间',
        '物联卡在哪个页面能查到',
        '卡号对应的库存记录在哪',
        'SIM卡、ICCID、MSISDN、运营平台、库存管理、车联网卡、连接管理、精确',
      ],
    });
    const prompt = '帮我查下xsk00000000000000001这张卡的状态';
    const result = scoreSkill(
      skill,
      prompt.toLowerCase(),
      new Set(extractTokens(prompt)),
      0.65,
    );
    expect(result.score).toBe(0.93);
    expect(result.passed).toBe(true);
    expect(result.reasons[0]).toContain('卡状态查询');
    expect(result.reasons[1]).toContain('关键词命中 2 个');
    expect(result.reasons[2]).toContain('状态查询');
  });
});

describe('evaluateRecall', () => {
  const skillA = makeSkill({
    id: 'a',
    name: 'learned-a',
    title: '周报整理流程',
    description: '把本周工作记录整理成周报',
    tags: ['周报'],
    triggers: ['周报'],
    stats: { matched: 0, injected: 0, useful: 1, useless: 0 },
  });
  const skillB = makeSkill({
    id: 'b',
    name: 'learned-b',
    title: '周报模板',
    description: '生成周报模板',
    tags: ['模板'],
    triggers: ['周报'],
  });
  const skillC = makeSkill({
    id: 'c',
    name: 'learned-c',
    title: '会议纪要',
    description: '整理会议纪要',
    tags: [],
    triggers: ['会议'],
  });
  const prompt = '帮我整理一下本周的周报';

  it('经验库为空时返回明确原因', () => {
    const result = evaluateRecall(prompt, [], { threshold: 0.35, maxInject: 2 });
    expect(result.matched).toEqual([]);
    expect(result.considered).toEqual([]);
    expect(result.summary).toBe('没有已启用的经验，未注入任何经验');
  });

  it('按分数排序，阈值以上且在上限内才注入', () => {
    const result = evaluateRecall(prompt, [skillC, skillB, skillA], {
      threshold: 0.35,
      maxInject: 1,
    });
    expect(result.considered.map((row) => row.skillId)).toEqual(['a', 'b', 'c']);
    expect(result.matched.map((item) => item.skill.id)).toEqual(['a']);
    expect(result.considered[0]!.score).toBe(0.95);
    expect(result.considered[0]!.passed).toBe(true);
    expect(result.considered[0]!.injected).toBe(true);
    expect(result.considered[0]!.reasons.at(-1)).toContain('且在每轮上限内');
    expect(result.considered[1]!.passed).toBe(true);
    expect(result.considered[1]!.injected).toBe(false);
    expect(result.considered[1]!.reasons.at(-1)).toContain('超出每轮最多注入 1 条');
    expect(result.considered[2]!.passed).toBe(false);
    expect(result.considered[2]!.reasons.at(-1)).toContain('< 阈值 0.35');
    expect(result.summary).toBe('达标 2 条，按每轮上限注入 1 条（阈值 0.35）');
  });

  it('达标数量不超过上限时直接说明命中条数', () => {
    const result = evaluateRecall(prompt, [skillA, skillB, skillC], {
      threshold: 0.9,
      maxInject: 2,
    });
    expect(result.matched).toHaveLength(1);
    expect(result.summary).toBe('命中 1 条并注入（阈值 0.90）');
  });

  it('全部低于阈值时给出最高分与阈值对比', () => {
    const result = evaluateRecall(prompt, [skillA, skillB], {
      threshold: 0.99,
      maxInject: 2,
    });
    expect(result.matched).toEqual([]);
    expect(result.summary).toBe('最高分 0.95 低于阈值 0.99，未注入');
    expect(result.considered.every((row) => !row.injected)).toBe(true);
  });

  it('considered 最多保留前 8 条明细，但命中统计基于全部经验', () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      makeSkill({
        id: `s-${index}`,
        name: `learned-s-${index}`,
        title: `周报整理流程 ${index}`,
        description: '把本周工作记录整理成周报',
        tags: ['周报'],
        triggers: ['周报'],
      }),
    );
    const result = evaluateRecall(prompt, many, {
      threshold: 0.35,
      maxInject: 2,
    });
    expect(result.considered).toHaveLength(8);
    expect(result.matched).toHaveLength(2);
    expect(result.summary).toContain('达标 10 条');
  });

  it('阈值与分数按两位小数比较', () => {
    expect(round2(0.1 + 0.2)).toBe(0.3);
    const result = evaluateRecall(prompt, [skillB], {
      threshold: 0.63,
      maxInject: 1,
    });
    expect(result.considered[0]!.score).toBe(0.63);
    expect(result.considered[0]!.passed).toBe(true);
  });

  it('否定请求不会命中经验，并在依据中说明已忽略否定分句', () => {
    const result = evaluateRecall('不要帮我进行周报整理', [skillA, skillB, skillC], {
      threshold: 0.35,
      maxInject: 2,
    });
    expect(result.matched).toEqual([]);
    expect(result.considered.every((row) => !row.injected)).toBe(true);
    expect(result.considered[0]!.score).toBeLessThan(0.35);
    expect(result.considered[0]!.reasons[0]).toContain('否定分句');
  });

  it('部分否定只剔除否定分句，肯定部分仍正常命中', () => {
    const result = evaluateRecall(
      '帮我整理一下本周的周报，不要按项目分组',
      [skillA],
      { threshold: 0.35, maxInject: 1 },
    );
    expect(result.matched).toHaveLength(1);
    expect(result.considered[0]!.reasons[0]).toContain('否定分句');
  });

  it('话术屏蔽只跳过指定经验，不改分数并让其他候选顺延注入', () => {
    const result = evaluateRecall(prompt, [skillA, skillB], {
      threshold: 0.35,
      maxInject: 1,
      blockedSkillIds: new Set(['a']),
    });
    expect(result.matched.map((item) => item.skill.id)).toEqual(['b']);
    const blocked = result.considered.find((row) => row.skillId === 'a')!;
    expect(blocked.score).toBe(0.95);
    expect(blocked.passed).toBe(true);
    expect(blocked.injected).toBe(false);
    expect(blocked.reasons.at(-1)).toContain('不该匹配');
    expect(result.considered.find((row) => row.skillId === 'b')!.injected).toBe(
      true,
    );
    expect(result.summary).toContain('话术反馈屏蔽');
  });

  it('全部过线候选都被话术屏蔽时明确说明未注入原因', () => {
    const result = evaluateRecall(prompt, [skillA], {
      threshold: 0.35,
      maxInject: 2,
      blockedSkillIds: new Set(['a']),
    });
    expect(result.matched).toEqual([]);
    expect(result.considered[0]!.score).toBe(0.95);
    expect(result.considered[0]!.passed).toBe(true);
    expect(result.considered[0]!.injected).toBe(false);
    expect(result.summary).toContain('此前已反馈该话术「不该匹配」');
  });

  it('靠前记录被屏蔽时，排在 8 名之外的已注入行仍并入 considered 明细', () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      makeSkill({
        id: `s-${index}`,
        name: `learned-s-${index}`,
        title: `周报整理流程 ${index}`,
        description: '把本周工作记录整理成周报',
        tags: ['周报'],
        triggers: ['周报'],
      }),
    );
    const blocked = new Set(
      Array.from({ length: 8 }, (_, index) => `s-${index}`),
    );
    const result = evaluateRecall(prompt, many, {
      threshold: 0.35,
      maxInject: 1,
      blockedSkillIds: blocked,
    });
    expect(result.matched).toHaveLength(1);
    const injectedId = result.matched[0]!.skill.id;
    expect(blocked.has(injectedId)).toBe(false);
    expect(result.considered).toHaveLength(9);
    const injectedRow = result.considered.find(
      (row) => row.skillId === injectedId,
    );
    expect(injectedRow?.injected).toBe(true);
    expect(result.considered.filter((row) => row.injected)).toHaveLength(1);
  });

  it('低阈值下未命中任何内容信号时，仅靠历史反馈分不会过线', () => {
    const result = evaluateRecall('今天天气怎么样', [skillC], {
      threshold: 0.05,
      maxInject: 1,
    });
    expect(result.matched).toEqual([]);
    expect(result.considered[0]!.score).toBe(0.08);
    expect(result.considered[0]!.passed).toBe(false);
    expect(result.considered[0]!.reasons.at(-1)).toContain('未命中任何内容信号');
    expect(result.summary).toContain('未命中任何内容信号');
  });
});

describe('promptFeedbackKey', () => {
  it('忽略大小写、空白与常见中英文标点差异', () => {
    expect(
      promptFeedbackKey('帮我整理周报，按项目汇总！'),
    ).toBe('帮我整理周报 按项目汇总');
    expect(promptFeedbackKey('帮我整理周报,按项目汇总')).toBe(
      promptFeedbackKey('帮我整理周报， 按项目汇总'),
    );
    expect(promptFeedbackKey('  Hello   World  ')).toBe('hello world');
  });
});

describe('stripNegatedClauses', () => {
  it('截断否定词及其后的内容，保留前面的肯定部分', () => {
    expect(stripNegatedClauses('不要帮我进行周报整理')).toBe('');
    expect(stripNegatedClauses('别帮我整理周报')).toBe('');
    expect(stripNegatedClauses('周报不要写太长')).toBe('周报');
    expect(stripNegatedClauses('帮我整理周报，不要按项目分组')).toBe(
      '帮我整理周报，',
    );
  });

  it('按标点分句处理，不误伤其他分句', () => {
    expect(stripNegatedClauses('不要帮我进行周报整理，给我讲讲别的')).toBe(
      '，给我讲讲别的',
    );
    expect(stripNegatedClauses('不用谢，帮我整理周报')).toBe('，帮我整理周报');
  });

  it('不把正反问句和含「别」的普通词误判为否定', () => {
    expect(stripNegatedClauses('是不是该整理周报')).toBe('是不是该整理周报');
    expect(stripNegatedClauses('要不要帮我整理周报')).toBe('要不要帮我整理周报');
    expect(stripNegatedClauses('特别想整理周报')).toBe('特别想整理周报');
    expect(stripNegatedClauses('分别整理周报和月报')).toBe('分别整理周报和月报');
    expect(stripNegatedClauses('别人整理的周报')).toBe('别人整理的周报');
  });
});
