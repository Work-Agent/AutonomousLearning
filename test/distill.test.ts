import { describe, expect, it } from 'vitest';
import {
  buildDistillPrompt,
  buildSessionChunkPrompt,
  buildSessionDigestMergePrompt,
  composeSessionNotes,
  extractUserMentionedNames,
  findDuplicate,
  formatTrace,
  groupSessionNotes,
  hasToolBlocks,
  jaccardSimilarity,
  meaningfulLength,
  normalizeSlug,
  parseDistillResponse,
  sliceCurrentTurn,
  splitSessionTraceChunks,
} from '../src/engine/distill.ts';
import type { PluginTraceMessage } from '@work-studio/sdk';

const trace: PluginTraceMessage[] = [
  { role: 'user', blocks: [{ type: 'text', text: '第一个问题：如何配置构建脚本' }] },
  { role: 'assistant', blocks: [{ type: 'text', text: '第一个回答' }] },
  { role: 'user', blocks: [{ type: 'text', text: '帮我整理本周周报，按项目汇总进展' }] },
  {
    role: 'assistant',
    blocks: [
      { type: 'tool', toolName: 'fs_read', args: { path: 'week.md' }, result: '本周记录', status: 'done' },
      { type: 'text', text: '已按项目整理成周报模板，包含进展、风险与下周计划。' },
    ],
  },
];

describe('sliceCurrentTurn', () => {
  it('从最后一条匹配本轮 prompt 的用户消息开始切片', () => {
    const sliced = sliceCurrentTurn(trace, '帮我整理本周周报，按项目汇总进展');
    expect(sliced).toHaveLength(2);
    expect(sliced[0]!.role).toBe('user');
    expect(sliced[1]!.blocks.some((block) => block.type === 'tool')).toBe(true);
  });

  it('命中较早的用户消息时切出其后全部消息', () => {
    const sliced = sliceCurrentTurn(trace, '第一个问题：如何配置构建脚本');
    expect(sliced).toHaveLength(4);
  });

  it('prompt 不匹配任何用户消息时回退到最后一条用户消息', () => {
    const sliced = sliceCurrentTurn(trace, '完全无关的一段输入内容');
    expect(sliced).toHaveLength(2);
    expect(sliced[0]!.role).toBe('user');
  });

  it('没有用户消息时回退到最后 6 条', () => {
    const onlyAssistant: PluginTraceMessage[] = Array.from({ length: 8 }, (_, index) => ({
      role: 'assistant' as const,
      blocks: [{ type: 'text' as const, text: `回答 ${index}` }],
    }));
    expect(sliceCurrentTurn(onlyAssistant, '任意')).toHaveLength(6);
    expect(sliceCurrentTurn([], '任意')).toEqual([]);
  });
});

describe('formatTrace 与辅助函数', () => {
  it('文本与工具调用格式化', () => {
    const text = formatTrace(sliceCurrentTurn(trace, '帮我整理本周周报，按项目汇总进展'));
    expect(text).toContain('【用户】帮我整理本周周报');
    expect(text).toContain('【工具调用】fs_read({"path":"week.md"})');
    expect(text).toContain('【工具结果·done】本周记录');
    expect(text).toContain('【助手】已按项目整理成周报模板');
  });

  it('工具结果为空时给出占位', () => {
    const text = formatTrace([
      {
        role: 'assistant',
        blocks: [{ type: 'tool', toolName: 'run', args: {}, result: '   ', status: 'error' }],
      },
    ]);
    expect(text).toContain('【工具调用】run');
    expect(text).not.toContain('run(');
    expect(text).toContain('【工具结果·error】（无输出）');
  });

  it('超长轨迹保留首尾并插入省略标记', () => {
    const long = formatTrace(
      [{ role: 'assistant', blocks: [{ type: 'text', text: 'A'.repeat(500) + 'B'.repeat(500) }] }],
      200,
    );
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toContain('中间内容已省略');
    expect(long.startsWith('【助手】A')).toBe(true);
    expect(long.endsWith('B')).toBe(true);
  });

  it('浏览器工具保留操作参数，压缩页面正文并省略截图内容', () => {
    const longBody = `导航菜单 ${'重复噪声 '.repeat(200)}\n列表项 Alpha\n最后提示：操作成功`;
    const browserTrace: PluginTraceMessage[] = [
      {
        role: 'assistant',
        blocks: [
          {
            type: 'tool',
            toolName: 'browser_open',
            args: { url: 'https://example.com/list' },
            result: 'opened id=t1 url=https://example.com/list title=列表',
            status: 'done',
          },
          {
            type: 'tool',
            toolName: 'browser_read',
            args: {},
            result: `url: https://example.com/list\ntitle: 列表\nroute: 首页 / 列表\nfingerprint: abc123\n\n${longBody}`,
            status: 'done',
          },
          {
            type: 'tool',
            toolName: 'browser_click',
            args: { selector: 'text=提交', submit: true },
            result: 'clicked: text=提交 at (10, 20)',
            status: 'done',
          },
          {
            type: 'tool',
            toolName: 'browser_screenshot',
            args: {},
            result: '',
            status: 'done',
          },
        ],
      },
    ];
    const text = formatTrace(browserTrace);
    expect(text).toContain('【工具调用】browser_open({"url":"https://example.com/list"})');
    expect(text).toContain('【工具调用】browser_click({"selector":"text=提交","submit":true})');
    expect(text).toContain('url: https://example.com/list\ntitle: 列表\nroute: 首页 / 列表');
    expect(text).not.toContain('fingerprint');
    expect(text).toContain('页面正文已压缩');
    expect(text).toContain('最后提示：操作成功');
    expect(text).toContain('截图图片未纳入提炼轨迹');
    expect(text.length).toBeLessThan(1200);
  });

  it('浏览器工具出错时保留错误信息，网页列表结果压缩到较短长度', () => {
    const text = formatTrace([
      {
        role: 'assistant',
        blocks: [
          {
            type: 'tool',
            toolName: 'browser_click',
            args: { selector: '#missing' },
            result: `元素未找到：${'详情 '.repeat(400)}`,
            status: 'error',
          },
          {
            type: 'tool',
            toolName: 'web_search',
            args: { query: '周报模板' },
            result: Array.from({ length: 50 }, (_, index) => `${index + 1}. 标题 ${index} · example.com`).join('\n'),
            status: 'done',
          },
        ],
      },
    ]);
    expect(text).toContain('【工具结果·error】元素未找到');
    const resultLine = text.split('\n').find((line) => line.startsWith('【工具结果·done】'));
    expect(resultLine?.length ?? 0).toBeLessThanOrEqual('【工具结果·done】'.length + 401);
  });

  it('hasToolBlocks 与 meaningfulLength', () => {
    expect(hasToolBlocks(trace)).toBe(true);
    expect(hasToolBlocks(trace.slice(0, 1))).toBe(false);
    expect(meaningfulLength(' 你 好\n世界 ')).toBe(4);
  });
});

describe('buildDistillPrompt', () => {
  it('包含本轮请求、轨迹与已有经验摘要', () => {
    const prompt = buildDistillPrompt({
      now: 1_700_000_000_000,
      userPrompt: '整理本周周报',
      traceText: '【用户】整理本周周报',
      existingSkills: [
        {
          title: '旧经验',
          description: '旧描述',
          triggers: ['周报'],
          searchHints: ['每周汇报'],
        },
      ],
      existingCandidates: [],
    });
    expect(prompt.system).toContain('JSON');
    expect(prompt.prompt).toContain('整理本周周报');
    expect(prompt.prompt).toContain('旧经验');
    expect(prompt.prompt).toContain('触发词：周报');
    expect(prompt.prompt).toContain('同义问法/检索词：每周汇报');
    expect(prompt.prompt).toContain('（暂无）');
    expect(prompt.prompt).toContain('"valuable"');
    expect(prompt.system).toContain('同义问法');
    expect(prompt.system).toContain('对象简称');
    expect(prompt.system).toContain('用户明确说出的对象名');
    expect(prompt.system).toContain('不能被「插件」「页面」「工具」这类泛称替代');
    expect(prompt.system).toContain('允许中文、英文、数字、连字符');
    expect(prompt.system).toContain('2-24 字');
    expect(prompt.system).toContain('不要只换语序重复标题');
    expect(prompt.system).toContain('不要只堆专业术语');
    expect(prompt.system).toContain('同一条执行路线');
    expect(prompt.system).toContain('区分最终采纳路线与探索尝试');
    expect(prompt.system).toContain('成功返回、没有报错但未被最终结论依赖的调用属于探索弯路');
    expect(prompt.system).toContain('最终路线上的关键技能读取');
    expect(prompt.system).toContain('浏览器自动化场景');
    expect(prompt.system).toContain('可复用的网页操作路线');
    expect(prompt.system).toContain('不要沉淀页面内容');
    expect(prompt.system).toContain('截图图片不会进入提炼轨迹');
    expect(prompt.prompt).toContain('"searchHints"');
  });
});

describe('parseDistillResponse', () => {
  const validSkill = {
    valuable: true,
    reason: '形成了可复用的周报整理步骤',
    skill: {
      title: '  周报整理流程 ',
      description: '把本周记录整理成结构化周报',
      slug: 'Weekly Report / 2026',
      tags: ['周报', '周报', '汇报', 'x'],
      triggers: ['周报', 'a', '工作总结', '周报'],
      searchHints: ['周报怎么写', 'weekly report', '周报怎么写', 'x'],
      body: '## 适用场景\n每周五整理周报。',
      confidence: 1.4,
      evidence: '助手按项目汇总了进展、风险与下周计划',
    },
  };

  it('解析带代码块包裹的 JSON 并清洗字段', () => {
    const raw = `好的，以下是提炼结果：\n\`\`\`json\n${JSON.stringify(validSkill)}\n\`\`\`\n请查收。`;
    const result = parseDistillResponse(raw);
    expect(result?.type).toBe('skill');
    if (result?.type !== 'skill') return;
    expect(result.skill.title).toBe('周报整理流程');
    expect(result.skill.slug).toBe('weekly-report-2026');
    expect(result.skill.tags).toEqual(['周报', '汇报']);
    expect(result.skill.triggers).toEqual(['周报', '工作总结']);
    expect(result.skill.searchHints).toEqual(['周报怎么写', 'weekly report']);
    expect(result.skill.confidence).toBe(1);
    expect(result.reason).toBe('形成了可复用的周报整理步骤');
  });

  it('valuable=false 返回 none', () => {
    const result = parseDistillResponse('{"valuable":false,"reason":"只是简单闲聊"}');
    expect(result).toEqual({ type: 'none', reason: '只是简单闲聊' });
  });

  it('嵌入在普通文本中的 JSON 也能提取', () => {
    const result = parseDistillResponse(`结论如下 ${JSON.stringify(validSkill)} 结束`);
    expect(result?.type).toBe('skill');
  });

  it('无法解析或结构不合法时返回 null', () => {
    expect(parseDistillResponse('')).toBeNull();
    expect(parseDistillResponse('不是 JSON')).toBeNull();
    expect(parseDistillResponse('[]')).toBeNull();
    expect(parseDistillResponse('{"reason":"缺少 valuable"}')).toBeNull();
    expect(parseDistillResponse('{"valuable":true}')).toBeNull();
    expect(
      parseDistillResponse('{"valuable":true,"skill":{"title":"标题","description":"描述"}}'),
    ).toBeNull();
    expect(
      parseDistillResponse('{"valuable":true,"skill":{"title":"标题","description":"描述","body":"正文"}}'),
    ).not.toBeNull();
  });

  it('缺失置信度默认 0.6，负值钳制到 0', () => {
    const noConfidence = parseDistillResponse(
      JSON.stringify({
        valuable: true,
        skill: { title: '标题', description: '描述', body: '正文' },
      }),
    );
    expect(noConfidence?.type === 'skill' && noConfidence.skill.confidence).toBe(0.6);
    expect(noConfidence?.type === 'skill' && noConfidence.skill.searchHints).toEqual([]);
    const negative = parseDistillResponse(
      JSON.stringify({
        valuable: true,
        confidence: -1,
        skill: { title: '标题', description: '描述', body: '正文', confidence: -1 },
      }),
    );
    expect(negative?.type === 'skill' && negative.skill.confidence).toBe(0);
  });
});

describe('用户明确说出的对象名 / 别名兜底', () => {
  const baseSkill = {
    valuable: true,
    reason: '打开了本地插件页面',
    skill: {
      title: '打开本地插件页面',
      description: '按多种命名格式探测插件 id 并打开页面',
      slug: 'open-plugin-page',
      tags: ['插件', '页面'],
      triggers: ['打开插件', '插件页面'],
      searchHints: ['帮我打开这个插件页面', '打开本地插件界面'],
      body: '## 适用场景\n打开本地插件页面。',
      confidence: 0.8,
      evidence: '用户要求打开 titanflow',
    },
  };

  it('模型漏掉用户说出的对象名时，解析结果补进触发词与检索词', () => {
    const result = parseDistillResponse(
      JSON.stringify(baseSkill),
      '帮我打开titanflow',
    );
    expect(result?.type).toBe('skill');
    if (result?.type !== 'skill') return;
    expect(result.skill.triggers).toContain('titanflow');
    expect(result.skill.searchHints).toContain('titanflow');
  });

  it('触发词已包含连字符变体时不重复添加，但检索词仍补上用户原话写法', () => {
    const withVariant = {
      ...baseSkill,
      skill: {
        ...baseSkill.skill,
        triggers: ['打开titan-flow', '插件页面'],
      },
    };
    const result = parseDistillResponse(
      JSON.stringify(withVariant),
      '帮我打开 titanflow',
    );
    expect(result?.type).toBe('skill');
    if (result?.type !== 'skill') return;
    expect(result.skill.triggers).toEqual(['打开titan-flow', '插件页面']);
    expect(result.skill.searchHints).toContain('titanflow');
  });

  it('抽取明确声明的别名与引号称呼，忽略命令词、URL 和一次性长数字', () => {
    expect(extractUserMentionedNames('帮我打开titanflow')).toEqual(['titanflow']);
    expect(extractUserMentionedNames('用 ws --help 打开 https://example.com/titanflow'))
      .toEqual([]);
    expect(extractUserMentionedNames('以后就叫小知吧')).toEqual(['小知']);
    expect(extractUserMentionedNames('以后这个插件就叫“小知”')).toContain('小知');
    expect(extractUserMentionedNames('查单号 A123456789 的状态')).toEqual([]);
    expect(extractUserMentionedNames('打开 titan-flow 和 titanflow')).toEqual([
      'titan-flow',
    ]);
  });

  it('触发词与检索词已满时仍优先保留用户说出的对象名', () => {
    const full = {
      ...baseSkill,
      skill: {
        ...baseSkill.skill,
        triggers: ['触发一', '触发二', '触发三', '触发四', '触发五', '触发六', '触发七', '触发八'],
        searchHints: Array.from({ length: 16 }, (_, index) => `检索词${index}`),
      },
    };
    const result = parseDistillResponse(
      JSON.stringify(full),
      '帮我打开titanflow',
    );
    expect(result?.type).toBe('skill');
    if (result?.type !== 'skill') return;
    expect(result.skill.triggers).toHaveLength(8);
    expect(result.skill.triggers).toContain('titanflow');
    expect(result.skill.searchHints).toHaveLength(16);
    expect(result.skill.searchHints).toContain('titanflow');
  });
});

describe('normalizeSlug 与查重', () => {
  it('生成合法的 kebab-case slug', () => {
    expect(normalizeSlug('My Report / 周报!')).toBe('my-report');
    expect(normalizeSlug('---A---B---')).toBe('a-b');
    expect(normalizeSlug('')).toMatch(/^exp-[0-9a-f]{6}$/);
    expect(normalizeSlug(undefined)).toMatch(/^exp-[0-9a-f]{6}$/);
  });

  it('jaccard 相似度', () => {
    expect(jaccardSimilarity('周报整理流程', '周报整理流程')).toBe(1);
    expect(jaccardSimilarity('周报整理流程', '数据库连接')).toBe(0);
    const partial = jaccardSimilarity('周报整理流程', '周报整理流程 补充');
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(1);
  });

  it('标题相同或内容高度相似都判为重复', () => {
    const skill = {
      title: '周报整理流程',
      description: '把本周工作记录整理成结构化周报',
      triggers: ['周报', '工作总结'],
    };
    expect(
      findDuplicate(skill, [{ title: '周报整理流程', description: '别的描述', triggers: [] }], []),
    ).toBe('与已有经验「周报整理流程」标题相同');
    expect(
      findDuplicate(
        skill,
        [],
        [{ title: '周报整理流程', description: '别的描述', triggers: [] }],
      ),
    ).toBe('与待审核候选「周报整理流程」标题相同');
    const duplicateBody = findDuplicate(
      { ...skill, title: '另一个标题' },
      [
        {
          title: '旧标题',
          description: '把本周工作记录整理成结构化周报',
          triggers: ['周报', '工作总结'],
        },
      ],
      [],
    );
    expect(duplicateBody).toContain('内容相似');
    expect(
      findDuplicate(skill, [{ title: '数据库加密方案', description: '连接串加密', triggers: ['加密'] }], []),
    ).toBeNull();
  });
});

describe('提炼严格程度与整会话模式', () => {
  const base = {
    now: 1_700_000_000_000,
    userPrompt: '整理本周周报',
    traceText: '【用户】整理本周周报',
    existingSkills: [],
    existingCandidates: [],
  };

  it('缺省按严格 + 单回合生成提示词，明确收录多步路线并排除通用常识与一眼就会的流程', () => {
    const prompt = buildDistillPrompt(base);
    expect(prompt.system).toContain('收录标准·严格');
    expect(prompt.system).toContain('通用常识');
    expect(prompt.system).toContain('AI 一眼就会');
    expect(prompt.system).toContain('一次就做对');
    expect(prompt.system).toContain('多个工具 / 命令');
    expect(prompt.system).toContain('单回合提炼模式');
    expect(prompt.system).not.toContain('整会话提炼模式');
    expect(prompt.prompt).toContain('本轮用户请求：');
    expect(prompt.prompt).toContain('本轮对话片段');
  });

  it('平衡与宽松使用不同的收录标准，宽松标准明确一次成功也可沉淀', () => {
    const balanced = buildDistillPrompt({ ...base, strictness: 'balanced' });
    expect(balanced.system).toContain('收录标准·平衡');
    expect(balanced.system).not.toContain('收录标准·严格');
    expect(balanced.system).toContain('AI 一眼就会');
    expect(balanced.system).toContain('即使一次成功');

    const loose = buildDistillPrompt({ ...base, strictness: 'loose' });
    expect(loose.system).toContain('收录标准·宽松');
    expect(loose.system).not.toContain('收录标准·严格');
    expect(loose.system).not.toContain('AI 一眼就会');
    expect(loose.system).toContain('即使一次就成功');
    expect(loose.system).toContain('多步流程');
  });

  it('整会话模式强调保留正确路线、多轮纠错与最终结论，并使用对应输入标签', () => {
    const prompt = buildDistillPrompt({
      ...base,
      strictness: 'balanced',
      scope: 'session',
    });
    expect(prompt.system).toContain('整会话提炼模式');
    expect(prompt.system).toContain('中途的纠错');
    expect(prompt.system).toContain('即使一次成功');
    expect(prompt.system).toContain('其结果没有被最终答案采用');
    expect(prompt.system).toContain('同一主题只整理成一条经验');
    expect(prompt.system).not.toContain('单回合提炼模式');
    expect(prompt.prompt).toContain('会话起始请求');
    expect(prompt.prompt).toContain('完整会话片段');
    expect(prompt.prompt).not.toContain('本轮用户请求：');
  });

  it('整会话摘要输入使用分段摘要标签，提示仅依据摘要事实', () => {
    const prompt = buildDistillPrompt({
      ...base,
      scope: 'session',
      traceType: 'digest',
      traceText: '【会话摘要 1/1】\n关键步骤',
    });
    expect(prompt.system).toContain('整会话提炼模式');
    expect(prompt.prompt).toContain('整会话分段摘要');
    expect(prompt.prompt).toContain('由完整会话逐段摘要合并而来');
    expect(prompt.prompt).not.toContain('完整会话片段');
    expect(prompt.prompt).toContain('关键步骤');
  });
});

describe('长会话分块摘要辅助函数', () => {
  it('按消息边界切块，单条超长消息独占一块且不截断中间内容', () => {
    const messages: PluginTraceMessage[] = [
      { role: 'user', blocks: [{ type: 'text', text: 'A'.repeat(40) }] },
      { role: 'assistant', blocks: [{ type: 'text', text: 'B'.repeat(40) }] },
      { role: 'user', blocks: [{ type: 'text', text: 'C'.repeat(300) }] },
    ];
    const chunks = splitSessionTraceChunks(messages, 200);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.messages).toHaveLength(2);
    expect(chunks[0]!.text).toContain('A'.repeat(40));
    expect(chunks[0]!.text).toContain('B'.repeat(40));
    expect(chunks[1]!.messages).toHaveLength(1);
    expect(chunks[1]!.text).toContain('C'.repeat(300));
    expect(chunks[1]!.text).not.toContain('中间内容已省略');
    expect(splitSessionTraceChunks([], 200)).toEqual([]);
  });

  it('片段摘要提示词只抽事实，保留对象名 / 别名且不输出经验 JSON', () => {
    const prompt = buildSessionChunkPrompt({
      chunkIndex: 2,
      chunkCount: 5,
      userPrompt: '帮我打开titanflow',
      traceText: '【用户】打开 titan-flow',
    });
    expect(prompt.system).toContain('会话片段整理员');
    expect(prompt.system).toContain('自定义别名');
    expect(prompt.system).toContain('原样保留');
    expect(prompt.system).toContain('不要提前下最终经验结论');
    expect(prompt.system).toContain('无关键信息');
    expect(prompt.system).toContain('不要输出 JSON');
    expect(prompt.prompt).toContain('会话片段 2/5');
    expect(prompt.prompt).toContain('帮我打开titanflow');
    expect(prompt.prompt).toContain('打开 titan-flow');
    expect(prompt.prompt).not.toContain('"valuable"');
  });

  it('摘要压缩合并提示词保留最终路线、对象名与纠错，去掉元请求', () => {
    const prompt = buildSessionDigestMergePrompt({
      userPrompt: '帮我打开titanflow',
      notesText: '【摘要 1】\n执行步骤',
      groupIndex: 1,
      groupCount: 2,
    });
    expect(prompt.system).toContain('会话纪要压缩助手');
    expect(prompt.system).toContain('必须保留');
    expect(prompt.system).toContain('对象名 / 别名');
    expect(prompt.system).toContain('请提炼经验 / 沉淀技能');
    expect(prompt.system).toContain('不要输出 JSON');
    expect(prompt.prompt).toContain('第 1/2 组');
    expect(prompt.prompt).toContain('【摘要 1】');
    expect(prompt.prompt).toContain('帮我打开titanflow');
  });

  it('摘要编号拼接与按字符预算分组', () => {
    expect(composeSessionNotes([' 要点A ', '要点B'])).toBe(
      '【会话摘要 1/2】\n要点A\n\n【会话摘要 2/2】\n要点B',
    );
    expect(composeSessionNotes(['', '  '])).toBe('');
    const groups = groupSessionNotes(
      ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)],
      130,
    );
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveLength(2);
    expect(groups[1]).toEqual(['c'.repeat(60)]);
  });
});
