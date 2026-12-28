import { describe, expect, it } from 'vitest';
import {
  findFixedPathWarnings,
  formatFixedPathSamples,
  formatFixedPathWarning,
} from '../src/shared/fixed-path.ts';

describe('findFixedPathWarnings', () => {
  it('识别常见绝对路径、家目录、盘符与相对路径', () => {
    const examples = [
      '/home/alice/project/scripts/run.sh',
      'C:\\Users\\demo\\report.xlsx',
      '~/.config/app.json',
      './scripts/run.sh',
      'src/app.ts',
      '/opt/tool/bin',
      'file:///tmp/demo.txt',
      '\\\\server\\share\\file.txt',
    ];
    for (const example of examples) {
      const warnings = findFixedPathWarnings(`请执行 ${example} 完成任务`);
      expect(warnings.length, example).toBeGreaterThan(0);
      expect(warnings[0]!.text, example).toBe(example);
    }
  });

  it('不误报普通网址、日期与中文斜杠', () => {
    expect(
      findFixedPathWarnings(
        '参考 https://example.com/docs，2024/12/21 更新，支持新增和/或删除。',
      ),
    ).toEqual([]);
  });

  it('合并多字段文本、去重并限制返回数量', () => {
    expect(findFixedPathWarnings(['标题', '执行 ./a.sh 和 ./a.sh'])).toEqual([
      { type: '相对路径', text: './a.sh' },
    ]);
    const many = findFixedPathWarnings(
      Array.from({ length: 12 }, (_, i) => `/opt/tool${i}/bin`).join('\n'),
    );
    expect(many).toHaveLength(8);
  });

  it('生成提醒文案与片段摘要', () => {
    const warnings = findFixedPathWarnings('/home/alice/a.txt');
    const text = formatFixedPathWarning(warnings);
    expect(text).toContain('/home/alice/a.txt');
    expect(text).toContain('所有工作区共享');
    expect(formatFixedPathWarning([])).toBe('');
    expect(formatFixedPathSamples(warnings)).toContain('绝对路径「/home/alice/a.txt」');
    expect(formatFixedPathSamples([])).toBe('');
  });
});
