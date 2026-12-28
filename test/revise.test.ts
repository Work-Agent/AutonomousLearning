import { describe, expect, it } from 'vitest';
import {
  buildRevisionPrompt,
  parseRevisionResponse,
  revisionChangesSkill,
} from '../src/engine/revise.ts';

const originalSkill = {
  name: 'learned-weekly-report',
  title: '周报整理流程',
  description: '把本周工作记录整理成结构化周报',
  tags: ['周报', '汇报'],
  triggers: ['周报', '工作总结'],
  searchHints: ['周报怎么写', 'weekly report'],
  body: '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展',
};

describe('buildRevisionPrompt', () => {
  it('包含原经验字段、触发请求、会话轨迹与修订 JSON 结构', () => {
    const prompt = buildRevisionPrompt({
      now: 1_700_000_000_000,
      userPrompt: '帮我整理本周周报，先核对每个项目的风险',
      traceText: '用户：先核对每个项目的风险\n助手：已按项目核对风险并汇总进展',
      skill: originalSkill,
    });
    expect(prompt.system).toContain('经验修订助手');
    expect(prompt.system).toContain('不要硬造修订');
    expect(prompt.system).toContain('对象简称');
    expect(prompt.system).toContain('不要只换语序重复标题');
    expect(prompt.prompt).toContain('learned-weekly-report');
    expect(prompt.prompt).toContain('周报整理流程');
    expect(prompt.prompt).toContain('把本周工作记录整理成结构化周报');
    expect(prompt.prompt).toContain('每周五整理周报');
    expect(prompt.prompt).toContain('帮我整理本周周报，先核对每个项目的风险');
    expect(prompt.prompt).toContain('已按项目核对风险并汇总进展');
    expect(prompt.prompt).toContain('"type": "revision" 或 "none"');
    expect(prompt.prompt).toContain('"summary"');
  });

  it('原正文过长时截断后再送入提示词', () => {
    const prompt = buildRevisionPrompt({
      now: 1_700_000_000_000,
      userPrompt: '请求',
      traceText: '轨迹',
      skill: { ...originalSkill, body: '甲'.repeat(8_000) },
    });
    expect(prompt.prompt).toContain('原正文已截断');
    expect(prompt.prompt.length).toBeLessThan(10_000);
  });
});

describe('parseRevisionResponse', () => {
  it('解析合法修订并规范化字段', () => {
    const parsed = parseRevisionResponse(
      JSON.stringify({
        type: 'revision',
        reason: '原经验缺少风险核对步骤',
        summary: '补充风险核对与下周计划',
        skill: {
          title: '周报整理流程',
          description: '按项目整理本周周报并核对风险',
          slug: 'Weekly Report 流程',
          tags: ['周报', '风险', '周报'],
          triggers: ['周报', '工作总结'],
          searchHints: ['周报怎么写', 'weekly report'],
          body: '## 步骤\n1. 汇总进展\n2. 核对风险',
          confidence: 1.5,
          evidence: '用户要求先核对风险',
        },
      }),
    );
    expect(parsed?.type).toBe('revision');
    if (parsed?.type !== 'revision') throw new Error('应解析为修订');
    expect(parsed.reason).toBe('原经验缺少风险核对步骤');
    expect(parsed.summary).toBe('补充风险核对与下周计划');
    expect(parsed.skill.title).toBe('周报整理流程');
    expect(parsed.skill.slug).toMatch(/^[a-z0-9-]+$/);
    expect(parsed.skill.tags).toEqual(['周报', '风险']);
    expect(parsed.skill.confidence).toBe(1);
    expect(parsed.skill.evidence).toBe('用户要求先核对风险');
  });

  it('解析 type=none 并保留原因', () => {
    const parsed = parseRevisionResponse(
      JSON.stringify({ type: 'none', reason: '轨迹没有涉及周报整理步骤' }),
    );
    expect(parsed).toEqual({
      type: 'none',
      reason: '轨迹没有涉及周报整理步骤',
    });
  });

  it('非法或缺少必要字段时返回 null', () => {
    expect(parseRevisionResponse('不是 JSON')).toBeNull();
    expect(parseRevisionResponse('[]')).toBeNull();
    expect(parseRevisionResponse(JSON.stringify({ type: 'other' }))).toBeNull();
    expect(
      parseRevisionResponse(JSON.stringify({ type: 'revision', skill: {} })),
    ).toBeNull();
    expect(
      parseRevisionResponse(
        JSON.stringify({
          type: 'revision',
          skill: { title: '标题', description: '', body: '正文' },
        }),
      ),
    ).toBeNull();
  });
});

describe('revisionChangesSkill', () => {
  it('识别标题、正文与列表变化', () => {
    expect(
      revisionChangesSkill(originalSkill, {
        ...originalSkill,
        body: `${originalSkill.body}\n2. 核对风险`,
      }),
    ).toBe(true);
    expect(
      revisionChangesSkill(originalSkill, {
        ...originalSkill,
        triggers: ['周报'],
      }),
    ).toBe(true);
    expect(
      revisionChangesSkill(originalSkill, {
        ...originalSkill,
        title: '新的标题',
      }),
    ).toBe(true);
  });

  it('内容完全一致（忽略首尾空白）时返回 false', () => {
    expect(
      revisionChangesSkill(originalSkill, {
        ...originalSkill,
        title: ` ${originalSkill.title} `,
        body: `\n${originalSkill.body}\n`,
      }),
    ).toBe(false);
  });
});
