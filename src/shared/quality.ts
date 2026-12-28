/**
 * 已沉淀经验的「优质」判定标准。
 *
 * 同时满足以下两个条件才评为优质：
 * - 注入次数达到 10 次（含 10 次）；
 * - 有用率不低于 80%（有用次数 / 注入次数，含 80%）。
 */

import type { LearnedSkillStats } from './types.ts';

/** 评为优质所需的最少注入次数（含本数）。 */
export const EXCELLENT_MIN_INJECTIONS = 10;

/** 评为优质所需的最低有用率百分比（含本数）：有用次数 / 注入次数 >= 80%。 */
export const EXCELLENT_MIN_USEFUL_PERCENT = 80;

function countOf(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** 计算经验的有用率（有用次数 / 注入次数，0–1）；没有注入时返回 0。 */
export function skillUsefulRate(stats: LearnedSkillStats): number {
  const injected = countOf(stats.injected);
  if (injected === 0) return 0;
  return Math.min(1, countOf(stats.useful) / injected);
}

/** 是否达到「优质」标准：注入满 10 次且有用率不低于 80%。 */
export function isExcellentSkill(stats: LearnedSkillStats): boolean {
  const injected = countOf(stats.injected);
  const useful = countOf(stats.useful);
  // 用整数百分比比较，避免 0.8 这类十进制小数在二进制浮点下的精度误差。
  return (
    injected >= EXCELLENT_MIN_INJECTIONS &&
    useful * 100 >= injected * EXCELLENT_MIN_USEFUL_PERCENT
  );
}
