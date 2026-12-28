/**
 * 知鉴经验包（.zhijian.json）的构建、序列化、解析校验与完整性校验。
 *
 * 完整性采用「去掉 integrity 字段后的规范化 JSON（递归按键名排序）→ SHA-256」，
 * 因此对象键顺序与换行格式不影响校验，而任何字段内容变化都会被发现。
 * 本模块只依赖 Node 标准库与纯校验函数，不读写数据库。
 */

import { createHash } from 'node:crypto';
import {
  EXPERIENCE_PACKAGE_FORMAT,
  EXPERIENCE_PACKAGE_FORMAT_VERSION,
  EXPERIENCE_PACKAGE_KIND,
  EXPERIENCE_PACKAGE_PLUGIN_ID,
  EXPERIENCE_PACKAGE_PLUGIN_NAME,
  EXPERIENCE_PACKAGE_PLUGIN_VERSION,
  MAX_PACKAGE_SKILLS,
  PACKAGE_SKILL_LIMITS,
} from '../shared/package.ts';
import { normalizeSkillMatchMode } from '../shared/skillMode.ts';
import type {
  ExperiencePackage,
  ExperiencePackageSkill,
  ExperiencePackageSource,
  LearnedSkill,
} from '../shared/types.ts';
import { isValidSkillName } from './store.ts';

export interface ParsedExperiencePackage {
  exportedAt: number;
  source: ExperiencePackageSource;
  skills: ExperiencePackageSkill[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 递归把对象键按字典序排序，生成稳定的 JSON 文本。 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item !== undefined) sorted[key] = canonicalize(item);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 去掉 integrity 字段后的完整载荷（包含任何扩展字段），用于计算校验值。 */
function integrityPayload(value: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (key === 'integrity') continue;
    payload[key] = value[key];
  }
  return payload;
}

function computeIntegrityValue(value: Record<string, unknown>): string {
  return sha256Hex(canonicalJson(integrityPayload(value)));
}

function cleanTextList(
  items: readonly string[] | undefined,
  limits: { items: number; itemLength: number },
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items ?? []) {
    if (typeof raw !== 'string') continue;
    let text = raw.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.length > limits.itemLength) {
      text = text.slice(0, limits.itemLength).trim();
    }
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (result.length >= limits.items) break;
  }
  return result;
}

function clipSingleLine(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > maxChars
    ? normalized.slice(0, maxChars).trim()
    : normalized;
}

function toPackageSkill(skill: LearnedSkill): ExperiencePackageSkill {
  if (!isValidSkillName(skill.name)) {
    throw new Error(`经验「${skill.title || skill.id}」的技能名非法，无法导出`);
  }
  const title = clipSingleLine(skill.title ?? '', PACKAGE_SKILL_LIMITS.title);
  if (!title) {
    throw new Error(`经验「${skill.id}」缺少标题，无法导出`);
  }
  const description = clipSingleLine(
    skill.description ?? '',
    PACKAGE_SKILL_LIMITS.description,
  );
  if (!description) {
    throw new Error(`经验「${title}」缺少描述，无法导出`);
  }
  let body = (skill.body ?? '').trim();
  if (!body) throw new Error(`经验「${title}」缺少正文，无法导出`);
  if (body.length > PACKAGE_SKILL_LIMITS.body) {
    body = body.slice(0, PACKAGE_SKILL_LIMITS.body);
  }
  return {
    name: skill.name,
    title,
    description,
    triggers: cleanTextList(skill.triggers, PACKAGE_SKILL_LIMITS.triggers),
    searchHints: cleanTextList(
      skill.searchHints,
      PACKAGE_SKILL_LIMITS.searchHints,
    ),
    tags: cleanTextList(skill.tags, PACKAGE_SKILL_LIMITS.tags),
    body,
    version:
      Number.isInteger(skill.version) && skill.version >= 1 ? skill.version : 1,
    enabled: Boolean(skill.enabled),
    matchMode: normalizeSkillMatchMode(skill.matchMode),
    sourcePrompt: String(skill.sourcePrompt ?? '')
      .trim()
      .slice(0, PACKAGE_SKILL_LIMITS.sourcePrompt),
  };
}

/** 由经验库条目构建可分享经验包；不包含反馈统计、会话记录、话术屏蔽与历史版本。 */
export function buildExperiencePackage(
  skills: readonly LearnedSkill[],
  now = Date.now(),
): ExperiencePackage {
  if (skills.length > MAX_PACKAGE_SKILLS) {
    throw new Error(`一次最多导出 ${MAX_PACKAGE_SKILLS} 条经验`);
  }
  const entries = skills.map(toPackageSkill);
  const payload = {
    format: EXPERIENCE_PACKAGE_FORMAT,
    formatVersion: EXPERIENCE_PACKAGE_FORMAT_VERSION,
    kind: EXPERIENCE_PACKAGE_KIND,
    exportedAt: now,
    source: {
      pluginId: EXPERIENCE_PACKAGE_PLUGIN_ID,
      pluginName: EXPERIENCE_PACKAGE_PLUGIN_NAME,
      pluginVersion: EXPERIENCE_PACKAGE_PLUGIN_VERSION,
    } satisfies ExperiencePackageSource,
    summary: { skillCount: entries.length },
    skills: entries,
  };
  return {
    ...payload,
    integrity: {
      algorithm: 'sha256',
      value: computeIntegrityValue(payload),
    },
  };
}

export function serializeExperiencePackage(pkg: ExperiencePackage): string {
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function readTextList(
  value: unknown,
  label: string,
  limits: { items: number; itemLength: number },
): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label}必须是字符串数组`);
  }
  if (value.length > limits.items) {
    throw new Error(`${label}不能超过 ${limits.items} 项`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      throw new Error(`${label}必须是字符串数组`);
    }
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) throw new Error(`${label}不能包含空内容`);
    if (text.length > limits.itemLength) {
      throw new Error(`${label}的单项不能超过 ${limits.itemLength} 字`);
    }
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function validatePackageSkill(
  raw: unknown,
  index: number,
  seenNames: Set<string>,
): ExperiencePackageSkill {
  const ordinal = `第 ${index + 1} 条经验`;
  if (!isRecord(raw)) throw new Error(`${ordinal}格式无效`);
  const name = raw['name'];
  if (!isValidSkillName(name)) {
    throw new Error(`${ordinal}的技能名非法（需为 2–64 位小写字母、数字或连字符）`);
  }
  if (seenNames.has(name)) {
    throw new Error(`经验包中存在重复的技能名：${name}`);
  }
  seenNames.add(name);

  const rawTitle = raw['title'];
  if (typeof rawTitle !== 'string') throw new Error(`${ordinal}缺少标题`);
  const title = rawTitle.replace(/\s+/g, ' ').trim();
  if (!title) throw new Error(`${ordinal}的标题不能为空`);
  if (title.length > PACKAGE_SKILL_LIMITS.title) {
    throw new Error(`${ordinal}的标题不能超过 ${PACKAGE_SKILL_LIMITS.title} 字`);
  }

  const rawDescription = raw['description'];
  if (typeof rawDescription !== 'string') throw new Error(`${ordinal}缺少描述`);
  const description = rawDescription.replace(/\s+/g, ' ').trim();
  if (!description) throw new Error(`${ordinal}的描述不能为空`);
  if (description.length > PACKAGE_SKILL_LIMITS.description) {
    throw new Error(
      `${ordinal}的描述不能超过 ${PACKAGE_SKILL_LIMITS.description} 字`,
    );
  }

  const rawBody = raw['body'];
  if (typeof rawBody !== 'string') throw new Error(`${ordinal}缺少正文`);
  const body = rawBody.trim();
  if (!body) throw new Error(`${ordinal}的正文不能为空`);
  if (body.length > PACKAGE_SKILL_LIMITS.body) {
    throw new Error(`${ordinal}的正文不能超过 ${PACKAGE_SKILL_LIMITS.body} 字`);
  }

  const triggers = readTextList(
    raw['triggers'],
    `${ordinal}的触发词`,
    PACKAGE_SKILL_LIMITS.triggers,
  );
  const searchHints = readTextList(
    raw['searchHints'],
    `${ordinal}的同义问法 / 检索词`,
    PACKAGE_SKILL_LIMITS.searchHints,
  );
  const tags = readTextList(
    raw['tags'],
    `${ordinal}的标签`,
    PACKAGE_SKILL_LIMITS.tags,
  );

  const version = raw['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new Error(`${ordinal}的版本号无效`);
  }
  const enabled = raw['enabled'];
  if (typeof enabled !== 'boolean') {
    throw new Error(`${ordinal}的启用状态无效`);
  }
  // 旧版经验包没有 matchMode 字段，或值不在允许范围内时统一按跟随主设置处理。
  const matchMode = normalizeSkillMatchMode(raw['matchMode']);
  const rawSourcePrompt = raw['sourcePrompt'];
  if (typeof rawSourcePrompt !== 'string') {
    throw new Error(`${ordinal}缺少来源请求`);
  }
  if (rawSourcePrompt.length > PACKAGE_SKILL_LIMITS.sourcePrompt) {
    throw new Error(
      `${ordinal}的来源请求不能超过 ${PACKAGE_SKILL_LIMITS.sourcePrompt} 字`,
    );
  }

  return {
    name,
    title,
    description,
    triggers,
    searchHints,
    tags,
    body,
    version,
    enabled,
    matchMode,
    sourcePrompt: rawSourcePrompt.trim(),
  };
}

/** 校验经验包对象：格式标识 → 来源插件 → 基础结构 → SHA-256 → 逐条字段。 */
export function parseExperiencePackage(raw: unknown): ParsedExperiencePackage {
  if (!isRecord(raw)) {
    throw new Error('经验包内容格式无效：顶层必须是 JSON 对象');
  }
  if (raw['format'] !== EXPERIENCE_PACKAGE_FORMAT) {
    throw new Error(
      '无法识别该文件：这不是知鉴导出的经验包（需要 .zhijian.json 格式）',
    );
  }
  if (raw['kind'] !== EXPERIENCE_PACKAGE_KIND) {
    const kind = typeof raw['kind'] === 'string' ? raw['kind'] : '未知';
    throw new Error(`不支持的经验包类型：${kind}`);
  }
  const formatVersion = raw['formatVersion'];
  if (
    typeof formatVersion !== 'number' ||
    !Number.isInteger(formatVersion) ||
    formatVersion < 1
  ) {
    throw new Error('经验包格式版本无效');
  }
  if (formatVersion > EXPERIENCE_PACKAGE_FORMAT_VERSION) {
    throw new Error(
      `经验包格式版本 v${formatVersion} 较新，当前知鉴仅支持 v${EXPERIENCE_PACKAGE_FORMAT_VERSION}，请先升级知鉴后再导入`,
    );
  }

  const sourceRaw = raw['source'];
  if (!isRecord(sourceRaw)) throw new Error('经验包缺少来源信息');
  const pluginId = sourceRaw['pluginId'];
  if (typeof pluginId !== 'string' || !pluginId.trim()) {
    throw new Error('经验包缺少来源插件标识');
  }
  if (pluginId !== EXPERIENCE_PACKAGE_PLUGIN_ID) {
    throw new Error(
      `经验包来源插件不匹配：需要 ${EXPERIENCE_PACKAGE_PLUGIN_ID}（知鉴），实际为 ${pluginId}`,
    );
  }
  const pluginName = sourceRaw['pluginName'];
  const pluginVersion = sourceRaw['pluginVersion'];
  if (typeof pluginName !== 'string' || typeof pluginVersion !== 'string') {
    throw new Error('经验包来源信息不完整');
  }
  const source: ExperiencePackageSource = {
    pluginId,
    pluginName,
    pluginVersion,
  };

  const skillsRaw = raw['skills'];
  if (!Array.isArray(skillsRaw)) {
    throw new Error('经验包缺少有效的 skills 列表');
  }
  if (skillsRaw.length === 0) {
    throw new Error('经验包中没有可导入的经验');
  }
  if (skillsRaw.length > MAX_PACKAGE_SKILLS) {
    throw new Error(
      `经验包中的经验数量超过上限（最多 ${MAX_PACKAGE_SKILLS} 条）`,
    );
  }
  const summaryRaw = raw['summary'];
  if (!isRecord(summaryRaw)) throw new Error('经验包缺少 summary 摘要');
  if (summaryRaw['skillCount'] !== skillsRaw.length) {
    throw new Error('经验包摘要中的经验数量与实际条数不一致');
  }
  const exportedAt = raw['exportedAt'];
  if (
    typeof exportedAt !== 'number' ||
    !Number.isFinite(exportedAt) ||
    exportedAt <= 0
  ) {
    throw new Error('经验包导出时间字段无效');
  }

  const integrityRaw = raw['integrity'];
  if (!isRecord(integrityRaw)) {
    throw new Error('经验包缺少完整性校验信息');
  }
  if (integrityRaw['algorithm'] !== 'sha256') {
    const algorithm =
      typeof integrityRaw['algorithm'] === 'string'
        ? integrityRaw['algorithm']
        : '未知';
    throw new Error(`不支持的经验包完整性校验算法：${algorithm}`);
  }
  const integrityValue = integrityRaw['value'];
  if (
    typeof integrityValue !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(integrityValue)
  ) {
    throw new Error('经验包完整性校验值格式无效');
  }
  const actualValue = computeIntegrityValue(raw);
  if (integrityValue.toLowerCase() !== actualValue) {
    throw new Error('经验包完整性校验失败：文件可能已损坏或被修改');
  }

  const seenNames = new Set<string>();
  const skills = skillsRaw.map((item, index) =>
    validatePackageSkill(item, index, seenNames),
  );
  return { exportedAt, source, skills };
}

export function parseExperiencePackageText(text: string): ParsedExperiencePackage {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!clean.trim()) throw new Error('经验包文件为空');
  let raw: unknown;
  try {
    raw = JSON.parse(clean);
  } catch {
    throw new Error('经验包不是有效的 JSON 文件');
  }
  return parseExperiencePackage(raw);
}
