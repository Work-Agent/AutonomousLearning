import { describe, expect, it } from 'vitest';
import {
  effectiveSkillMatchMode,
  normalizeSkillMatchMode,
} from '../src/shared/skillMode.ts';

describe('单条经验匹配方式解析', () => {
  it('缺省或非法值按跟随主设置处理', () => {
    expect(normalizeSkillMatchMode(undefined)).toBe('inherit');
    expect(normalizeSkillMatchMode(null)).toBe('inherit');
    expect(normalizeSkillMatchMode('')).toBe('inherit');
    expect(normalizeSkillMatchMode('list')).toBe('inherit');
    expect(normalizeSkillMatchMode(123)).toBe('inherit');
  });

  it('保留三种合法取值', () => {
    expect(normalizeSkillMatchMode('inherit')).toBe('inherit');
    expect(normalizeSkillMatchMode('inject')).toBe('inject');
    expect(normalizeSkillMatchMode('skill-list')).toBe('skill-list');
  });

  it('生效模式由单条设置覆盖主设置，inherit 跟随主设置', () => {
    expect(effectiveSkillMatchMode({ matchMode: 'inherit' }, 'inject')).toBe(
      'inject',
    );
    expect(
      effectiveSkillMatchMode({ matchMode: 'inherit' }, 'skill-list'),
    ).toBe('skill-list');
    expect(effectiveSkillMatchMode({ matchMode: 'inject' }, 'skill-list')).toBe(
      'inject',
    );
    expect(
      effectiveSkillMatchMode({ matchMode: 'skill-list' }, 'inject'),
    ).toBe('skill-list');
  });
});
