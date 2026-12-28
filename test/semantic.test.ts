import { describe, expect, it } from 'vitest';
import {
  buildSemanticPrompt,
  parseSemanticResponse,
  toSemanticCandidate,
} from '../src/engine/semantic.ts';
import type { LearnedSkill } from '../src/shared/types.ts';

function makeSkill(overrides: Partial<LearnedSkill> & { id: string; title: string }): LearnedSkill {
  return {
    name: `learned-${overrides.id}`,
    description: '描述',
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
    stats: { matched: 0, injected: 0, useful: 0, useless: 0 },
    ...overrides,
  };
}

describe('buildSemanticPrompt', () => {
  it('包含当前请求与全部候选的摘要字段', () => {
    const skillA = makeSkill({
      id: 'skill-a',
      title: '周报整理流程',
      description: '整理本周工作周报',
      triggers: ['周报', '工作总结'],
      searchHints: ['weekly report', '周报怎么写'],
      tags: ['周报'],
      body: '## 步骤\n1. 汇总进展',
    });
    const skillB = makeSkill({
      id: 'skill-b',
      title: '邮件查询流程',
      triggers: ['看邮箱'],
      body: '## 步骤\n1. 查询收件箱',
    });
    const prompt = buildSemanticPrompt('帮我整理本周周报', [
      toSemanticCandidate(skillA),
      toSemanticCandidate(skillB),
    ]);
    expect(prompt.system).toContain('相关性复核员');
    expect(prompt.system).toContain('JSON 数组');
    expect(prompt.system).toContain('询问某个工具 / 命令怎么用');
    expect(prompt.prompt).toContain('帮我整理本周周报');
    expect(prompt.prompt).toContain('候选 1（id: skill-a）');
    expect(prompt.prompt).toContain('候选 2（id: skill-b）');
    expect(prompt.prompt).toContain('标题：周报整理流程');
    expect(prompt.prompt).toContain('描述：整理本周工作周报');
    expect(prompt.prompt).toContain('触发词：周报、工作总结');
    expect(prompt.prompt).toContain('同义问法/检索词：weekly report、周报怎么写');
    expect(prompt.prompt).toContain('标签：周报');
    expect(prompt.prompt).toContain('## 步骤\n1. 汇总进展');
  });

  it('正文超长时截断，空请求给出占位', () => {
    const skill = makeSkill({
      id: 'skill-long',
      title: '长正文',
      body: '长'.repeat(1_200),
    });
    const prompt = buildSemanticPrompt('', [toSemanticCandidate(skill)]);
    expect(prompt.prompt).toContain('（空请求）');
    expect(prompt.prompt).toContain('…');
    expect(prompt.prompt.length).toBeLessThan(1_500);
  });
});

describe('parseSemanticResponse', () => {
  it('解析 JSON 数组并保留判定与理由', () => {
    const raw = JSON.stringify([
      { id: 'skill-a', relevant: true, reason: '任务目标一致' },
      { id: 'skill-b', relevant: false, reason: '只是共享关键词' },
    ]);
    const verdicts = parseSemanticResponse(raw, ['skill-a', 'skill-b']);
    expect(verdicts?.get('skill-a')).toEqual({
      relevant: true,
      reason: '任务目标一致',
    });
    expect(verdicts?.get('skill-b')).toEqual({
      relevant: false,
      reason: '只是共享关键词',
    });
  });

  it('兼容代码块、前后说明文字与 results 包装', () => {
    const fenced = `以下是判定：\n\`\`\`json\n${JSON.stringify([
      { id: 'skill-a', relevant: true, reason: '适用' },
    ])}\n\`\`\`\n请查收。`;
    expect(parseSemanticResponse(fenced, ['skill-a'])?.get('skill-a')?.relevant).toBe(
      true,
    );
    const wrapped = JSON.stringify({
      results: [{ id: 'skill-a', relevant: false, reason: '不适用' }],
    });
    expect(parseSemanticResponse(wrapped, ['skill-a'])?.get('skill-a')).toEqual({
      relevant: false,
      reason: '不适用',
    });
    const single = JSON.stringify({ id: 'skill-a', relevant: true, reason: '单个对象' });
    expect(parseSemanticResponse(single, ['skill-a'])?.get('skill-a')?.relevant).toBe(
      true,
    );
  });

  it('过滤非法条目与未知 id，重复 id 以第一条为准，缺失理由给出默认值', () => {
    const raw = JSON.stringify([
      { id: 'skill-a', relevant: true, reason: '第一条' },
      { id: 'skill-a', relevant: false, reason: '重复条目应忽略' },
      { id: 'skill-unknown', relevant: true, reason: '不在候选中' },
      { id: 'skill-b', relevant: 'yes', reason: '类型非法' },
      { id: 'skill-c', relevant: false },
      'not-an-object',
    ]);
    const verdicts = parseSemanticResponse(raw, ['skill-a', 'skill-b', 'skill-c']);
    expect(verdicts?.get('skill-a')).toEqual({
      relevant: true,
      reason: '第一条',
    });
    expect(verdicts?.get('skill-b')?.relevant).toBe(false);
    expect(verdicts?.get('skill-b')?.reason).toContain('未返回该候选');
    expect(verdicts?.get('skill-c')).toEqual({
      relevant: false,
      reason: '模型判定不适用于当前请求',
    });
    expect(verdicts?.has('skill-unknown')).toBe(false);
  });

  it('漏掉的候选保守判为不适用', () => {
    const raw = JSON.stringify([
      { id: 'skill-a', relevant: true, reason: '适用' },
    ]);
    const verdicts = parseSemanticResponse(raw, ['skill-a', 'skill-b']);
    expect(verdicts?.get('skill-b')?.relevant).toBe(false);
    expect(verdicts?.get('skill-b')?.reason).toContain('保守按不适用处理');
  });

  it('无法解析或没有任何有效条目时返回 null', () => {
    expect(parseSemanticResponse('', ['skill-a'])).toBeNull();
    expect(parseSemanticResponse('不是 JSON', ['skill-a'])).toBeNull();
    expect(parseSemanticResponse('{}', ['skill-a'])).toBeNull();
    expect(parseSemanticResponse('{"results":[]}', ['skill-a'])).toBeNull();
    expect(parseSemanticResponse('[]', ['skill-a'])).toBeNull();
    expect(
      parseSemanticResponse(
        JSON.stringify([{ id: 'skill-unknown', relevant: true, reason: '未知' }]),
        ['skill-a'],
      ),
    ).toBeNull();
    expect(
      parseSemanticResponse(
        JSON.stringify([{ id: 'skill-a', relevant: 'maybe', reason: '类型错误' }]),
        ['skill-a'],
      ),
    ).toBeNull();
  });
});
