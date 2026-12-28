import { describe, expect, it } from 'vitest';
import {
  EXCELLENT_MIN_INJECTIONS,
  EXCELLENT_MIN_USEFUL_PERCENT,
  isExcellentSkill,
  skillUsefulRate,
} from '../src/shared/quality.ts';
import type { LearnedSkillStats } from '../src/shared/types.ts';

function stats(
  injected: number,
  useful: number,
  useless: number,
): LearnedSkillStats {
  return { matched: injected, injected, useful, useless };
}

describe('经验优质判定', () => {
  it('注入不足 10 次时即使全部有用也不算优质', () => {
    expect(isExcellentSkill(stats(0, 0, 0))).toBe(false);
    expect(isExcellentSkill(stats(9, 9, 0))).toBe(false);
    expect(skillUsefulRate(stats(9, 9, 0))).toBe(1);
  });

  it('注入满 10 次且有用率不低于 80% 评为优质', () => {
    expect(isExcellentSkill(stats(10, 8, 0))).toBe(true);
    expect(isExcellentSkill(stats(10, 10, 0))).toBe(true);
    expect(isExcellentSkill(stats(15, 12, 0))).toBe(true);
    expect(isExcellentSkill(stats(20, 16, 1))).toBe(true);
    expect(skillUsefulRate(stats(10, 8, 0))).toBe(0.8);
  });

  it('有用率低于 80% 时注入再多也不优质', () => {
    expect(isExcellentSkill(stats(10, 7, 0))).toBe(false);
    expect(isExcellentSkill(stats(10, 7, 3))).toBe(false);
    expect(isExcellentSkill(stats(20, 15, 5))).toBe(false);
    expect(skillUsefulRate(stats(10, 7, 0))).toBe(0.7);
  });

  it('内容不准与未反馈都会拉低有用率，无注入时有用率为 0', () => {
    expect(isExcellentSkill(stats(10, 8, 2))).toBe(true);
    expect(isExcellentSkill(stats(10, 7, 1))).toBe(false);
    expect(skillUsefulRate(stats(0, 0, 0))).toBe(0);
    expect(skillUsefulRate(stats(10, 8, 2))).toBe(0.8);
  });

  it('阈值常量符合约定', () => {
    expect(EXCELLENT_MIN_INJECTIONS).toBe(10);
    expect(EXCELLENT_MIN_USEFUL_PERCENT).toBe(80);
  });
});
