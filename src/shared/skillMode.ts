/**
 * 单条经验匹配方式的通用规则：非法值回退为跟随主设置，生效模式由单条设置覆盖主设置。
 */

import type { LearnedSkill, MatchMode, SkillMatchMode } from './types.ts';

/** 规范化经验单独设置的匹配方式；缺省或非法值按 inherit（跟随主设置）处理。 */
export function normalizeSkillMatchMode(raw: unknown): SkillMatchMode {
  return raw === 'inject' || raw === 'skill-list' ? raw : 'inherit';
}

/** 计算经验的生效匹配方式：单条单独设置优先，inherit 时跟随主设置。 */
export function effectiveSkillMatchMode(
  skill: Pick<LearnedSkill, 'matchMode'>,
  globalMode: MatchMode,
): MatchMode {
  return skill.matchMode === 'inject' || skill.matchMode === 'skill-list'
    ? skill.matchMode
    : globalMode;
}
