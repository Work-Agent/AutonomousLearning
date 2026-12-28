import { describe, expect, it } from 'vitest';
import {
  buildMarkdownExperiencePrompt,
  parseMarkdownExperienceResponse,
} from '../src/engine/markdown.ts';
import {
  formatFileSize,
  isMarkdownFileName,
  MARKDOWN_EXPERIENCE_MAX_BYTES,
  MARKDOWN_EXPERIENCE_MAX_CHARS,
} from '../src/shared/markdown.ts';

describe('Markdown 经验解析提示词与输出解析', () => {
  it('提示词包含文件名、文档原文与 JSON 输出字段要求', () => {
    const { system, prompt } = buildMarkdownExperiencePrompt({
      fileName: '周报整理.md',
      text: '# 周报流程\n\n1. 汇总进展\n2. 核对风险',
    });
    expect(system).toContain('只输出一个 JSON 对象');
    expect(system).toContain('searchHints');
    expect(system).toContain('适用场景');
    expect(prompt).toContain('文件名：周报整理.md');
    expect(prompt).toContain('# 周报流程\n\n1. 汇总进展\n2. 核对风险');
    expect(prompt).toContain('"triggers"');
  });

  it('解析标准 JSON 与代码块包裹的 JSON', () => {
    const payload = {
      title: '周报整理流程',
      description: '把本周记录整理成结构化周报',
      triggers: ['周报', '工作总结'],
      searchHints: ['周报怎么写', 'weekly report'],
      tags: ['周报', '汇报'],
      body: '## 适用场景\n每周五整理周报。'
    };
    expect(parseMarkdownExperienceResponse(JSON.stringify(payload))).toEqual(
      payload,
    );
    const fenced = `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
    expect(parseMarkdownExperienceResponse(fenced)).toEqual(payload);
    const wrapped = `以下是整理结果：\n${JSON.stringify(payload)}\n请查收。`;
    expect(parseMarkdownExperienceResponse(wrapped)).toEqual(payload);
  });

  it('超长字段按编辑上限截断，列表去重、过滤短项并限制条数', () => {
    const parsed = parseMarkdownExperienceResponse(
      JSON.stringify({
        title: '标'.repeat(100),
        description: '描'.repeat(500),
        body: `  ${'文'.repeat(25_000)}  `,
        triggers: [
          '字',
          '周报',
          '周报',
          '周'.repeat(40),
          ...Array.from({ length: 20 }, (_, index) => `触发${index}`),
        ],
        searchHints: Array.from({ length: 30 }, (_, index) => `问法${index}`),
        tags: Array.from({ length: 12 }, (_, index) => `标签${index}`),
      }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.title).toHaveLength(80);
    expect(parsed!.description).toHaveLength(400);
    expect(parsed!.body).toHaveLength(20_000);
    expect(parsed!.body.startsWith('文')).toBe(true);
    expect(parsed!.triggers).toHaveLength(12);
    expect(parsed!.triggers[0]).toBe('周报');
    expect(parsed!.triggers[1]).toHaveLength(30);
    expect(parsed!.triggers).not.toContain('字');
    expect(parsed!.searchHints).toHaveLength(16);
    expect(parsed!.tags).toHaveLength(8);
  });

  it('非法结构或缺少必需字段时返回 null', () => {
    expect(parseMarkdownExperienceResponse('')).toBeNull();
    expect(parseMarkdownExperienceResponse('not json')).toBeNull();
    expect(parseMarkdownExperienceResponse('[1,2,3]')).toBeNull();
    expect(
      parseMarkdownExperienceResponse(
        JSON.stringify({ title: '标题', description: '描述', body: '  ' }),
      ),
    ).toBeNull();
    expect(
      parseMarkdownExperienceResponse(
        JSON.stringify({ description: '描述', body: '正文' }),
      ),
    ).toBeNull();
    expect(
      parseMarkdownExperienceResponse(
        JSON.stringify({ title: '标题', body: '正文' }),
      ),
    ).toBeNull();
  });
});

describe('Markdown 解析共享限制', () => {
  it('仅接受 .md / .markdown 扩展名（忽略大小写）', () => {
    expect(isMarkdownFileName('经验.md')).toBe(true);
    expect(isMarkdownFileName('经验.MARKDOWN')).toBe(true);
    expect(isMarkdownFileName('notes.Md')).toBe(true);
    expect(isMarkdownFileName('经验.txt')).toBe(false);
    expect(isMarkdownFileName('经验.md.txt')).toBe(false);
    expect(isMarkdownFileName('README')).toBe(false);
    expect(isMarkdownFileName('')).toBe(false);
  });

  it('限制常量与文件大小格式化', () => {
    expect(MARKDOWN_EXPERIENCE_MAX_BYTES).toBe(200 * 1024);
    expect(MARKDOWN_EXPERIENCE_MAX_CHARS).toBe(60_000);
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatFileSize(200 * 1024)).toBe('200 KB');
    expect(formatFileSize(1024 * 1024)).toBe('1.0 MB');
  });
});
