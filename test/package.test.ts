import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildExperiencePackage,
  canonicalJson,
  parseExperiencePackage,
  parseExperiencePackageText,
  serializeExperiencePackage,
} from '../src/engine/package.ts';
import {
  EXPERIENCE_PACKAGE_FORMAT,
  EXPERIENCE_PACKAGE_FORMAT_VERSION,
  EXPERIENCE_PACKAGE_KIND,
  EXPERIENCE_PACKAGE_PLUGIN_ID,
  MAX_PACKAGE_SKILLS,
  sanitizeFileNamePart,
  suggestPackageFileName,
} from '../src/shared/package.ts';
import type { LearnedSkill } from '../src/shared/types.ts';

function makeSkill(overrides: Partial<LearnedSkill> = {}): LearnedSkill {
  return {
    id: 'skill-1',
    name: 'learned-weekly-report',
    title: '周报整理流程',
    description: '把本周工作记录整理成结构化周报',
    tags: ['周报', '汇报'],
    triggers: ['周报', '工作总结'],
    searchHints: ['周报怎么写', 'weekly report', '工作小结'],
    body: '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展\n2. 列出风险',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    sourceSessionId: 'session-secret',
    sourcePrompt: '帮我整理本周周报，按项目汇总进展',
    enabled: true,
    matchMode: 'inherit',
    needsOptimization: false,
    version: 3,
    stats: { matched: 9, injected: 5, useful: 3, useless: 1, lastUsedAt: 1_700_000_200_000 },
    ...overrides,
  };
}

function sealPackage(raw: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'integrity') continue;
    payload[key] = value;
  }
  raw['integrity'] = {
    algorithm: 'sha256',
    value: createHash('sha256')
      .update(canonicalJson(payload), 'utf8')
      .digest('hex'),
  };
  return raw;
}

function buildRaw(skillOverrides: Partial<LearnedSkill>[] = [{}]): Record<string, unknown> {
  const fixedNow = 1_765_000_000_000;
  const pkg = buildExperiencePackage(
    skillOverrides.map((override) => makeSkill(override)),
    fixedNow,
  );
  return JSON.parse(serializeExperiencePackage(pkg)) as Record<string, unknown>;
}

describe('经验包格式与完整性校验', () => {
  it('构建、序列化并解析后保留全部可分享字段，不包含本机统计', () => {
    const now = 1_765_000_000_000;
    const pkg = buildExperiencePackage([makeSkill()], now);
    expect(pkg.format).toBe(EXPERIENCE_PACKAGE_FORMAT);
    expect(pkg.formatVersion).toBe(EXPERIENCE_PACKAGE_FORMAT_VERSION);
    expect(pkg.kind).toBe(EXPERIENCE_PACKAGE_KIND);
    expect(pkg.exportedAt).toBe(now);
    expect(pkg.source).toEqual({
      pluginId: EXPERIENCE_PACKAGE_PLUGIN_ID,
      pluginName: '知鉴',
      pluginVersion: '0.1.0',
    });
    expect(pkg.summary).toEqual({ skillCount: 1 });
    expect(pkg.integrity.algorithm).toBe('sha256');
    expect(pkg.integrity.value).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(pkg).sort()).toEqual([
      'exportedAt',
      'format',
      'formatVersion',
      'integrity',
      'kind',
      'skills',
      'source',
      'summary',
    ]);

    const parsed = parseExperiencePackageText(serializeExperiencePackage(pkg));
    expect(parsed.exportedAt).toBe(now);
    expect(parsed.source).toEqual(pkg.source);
    expect(parsed.skills).toHaveLength(1);
    expect(parsed.skills[0]).toEqual({
      name: 'learned-weekly-report',
      title: '周报整理流程',
      description: '把本周工作记录整理成结构化周报',
      triggers: ['周报', '工作总结'],
      searchHints: ['周报怎么写', 'weekly report', '工作小结'],
      tags: ['周报', '汇报'],
      body: '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展\n2. 列出风险',
      version: 3,
      enabled: true,
      matchMode: 'inherit',
      sourcePrompt: '帮我整理本周周报，按项目汇总进展',
    });
    const parsedKeys = Object.keys(parsed.skills[0]!).sort();
    expect(parsedKeys).not.toContain('stats');
    expect(parsedKeys).not.toContain('sourceSessionId');
    expect(parsedKeys).not.toContain('needsOptimization');
  });

  it('导出携带单条匹配方式，旧包缺省或非法值按跟随主设置处理', () => {
    const pkg = buildExperiencePackage([
      makeSkill({ matchMode: 'skill-list' }),
      makeSkill({ id: 'skill-2', name: 'learned-inject', matchMode: 'inject' }),
    ]);
    expect(pkg.formatVersion).toBe(EXPERIENCE_PACKAGE_FORMAT_VERSION);
    expect(pkg.skills.map((item) => item.matchMode)).toEqual([
      'skill-list',
      'inject',
    ]);
    const parsed = parseExperiencePackageText(serializeExperiencePackage(pkg));
    expect(parsed.skills.map((item) => item.matchMode)).toEqual([
      'skill-list',
      'inject',
    ]);

    // 模拟旧版经验包：没有 matchMode 字段，重新签名后应兼容为 inherit。
    const legacyRaw = buildRaw();
    const legacySkills = legacyRaw['skills'] as Array<Record<string, unknown>>;
    delete legacySkills[0]!['matchMode'];
    sealPackage(legacyRaw);
    const legacy = parseExperiencePackage(legacyRaw);
    expect(legacy.skills[0]!.matchMode).toBe('inherit');

    // 非法 matchMode 值时也回退为跟随主设置。
    const invalidRaw = buildRaw();
    const invalidSkills = invalidRaw['skills'] as Array<Record<string, unknown>>;
    invalidSkills[0]!['matchMode'] = 'list';
    sealPackage(invalidRaw);
    expect(parseExperiencePackage(invalidRaw).skills[0]!.matchMode).toBe(
      'inherit',
    );
  });

  it('键顺序、换行与 UTF-8 BOM 不影响完整性校验', () => {
    const raw = buildRaw();
    const reordered = {
      skills: raw['skills'],
      integrity: raw['integrity'],
      summary: raw['summary'],
      source: raw['source'],
      exportedAt: raw['exportedAt'],
      kind: raw['kind'],
      formatVersion: raw['formatVersion'],
      format: raw['format'],
    };
    expect(() => parseExperiencePackage(reordered)).not.toThrow();
    const text = `﻿${JSON.stringify(reordered, null, 4).replace(/\n/g, '\r\n')}`;
    expect(parseExperiencePackageText(text).skills[0]!.title).toBe('周报整理流程');
  });

  it('内容被修改后完整性校验失败', () => {
    const raw = buildRaw();
    const skills = raw['skills'] as Array<Record<string, unknown>>;
    skills[0]!['title'] = '周报整理流程（被篡改）';
    expect(() => parseExperiencePackage(raw)).toThrow('完整性校验失败');
  });

  it('依次校验格式标识、类型、版本与来源插件', () => {
    const wrongFormat = { ...buildRaw(), format: 'other-plugin-package' };
    expect(() => parseExperiencePackage(wrongFormat)).toThrow('无法识别该文件');

    const wrongKind = { ...buildRaw(), kind: 'decisions' };
    expect(() => parseExperiencePackage(wrongKind)).toThrow('不支持的经验包类型');

    const tooNew = { ...buildRaw(), formatVersion: 2 };
    expect(() => parseExperiencePackage(tooNew)).toThrow('请先升级知鉴');

    const badVersion = { ...buildRaw(), formatVersion: 0 };
    expect(() => parseExperiencePackage(badVersion)).toThrow('格式版本无效');

    const otherPlugin = buildRaw();
    (otherPlugin['source'] as Record<string, unknown>)['pluginId'] = 'other-plugin';
    expect(() => parseExperiencePackage(otherPlugin)).toThrow('来源插件不匹配');
  });

  it('校验完整性字段与 JSON 文本', () => {
    expect(() => parseExperiencePackageText('')).toThrow('经验包文件为空');
    expect(() => parseExperiencePackageText('{bad json')).toThrow(
      '不是有效的 JSON 文件',
    );
    expect(() => parseExperiencePackageText('[]')).toThrow('顶层必须是 JSON 对象');

    const missing = buildRaw();
    delete missing['integrity'];
    expect(() => parseExperiencePackage(missing)).toThrow('缺少完整性校验信息');

    const badAlgorithm = buildRaw();
    (badAlgorithm['integrity'] as Record<string, unknown>)['algorithm'] = 'md5';
    expect(() => parseExperiencePackage(badAlgorithm)).toThrow(
      '不支持的经验包完整性校验算法',
    );

    const badValue = buildRaw();
    (badValue['integrity'] as Record<string, unknown>)['value'] = 'not-a-hash';
    expect(() => parseExperiencePackage(badValue)).toThrow(
      '完整性校验值格式无效',
    );
  });

  it('拒绝重复技能名与非法字段，并给出条目位置', () => {
    const pkg = buildExperiencePackage(
      [makeSkill(), makeSkill({ id: 'skill-2', title: '另一条同名技能' })],
      1_765_000_000_000,
    );
    expect(() => parseExperiencePackage(pkg)).toThrow('重复的技能名');

    const rawTitle = buildRaw();
    (rawTitle['skills'] as Array<Record<string, unknown>>)[0]!['title'] = 'x'.repeat(81);
    sealPackage(rawTitle);
    expect(() => parseExperiencePackage(rawTitle)).toThrow('第 1 条经验的标题不能超过 80 字');

    const rawTriggers = buildRaw();
    (rawTriggers['skills'] as Array<Record<string, unknown>>)[0]!['triggers'] = '周报';
    sealPackage(rawTriggers);
    expect(() => parseExperiencePackage(rawTriggers)).toThrow('触发词必须是字符串数组');

    const rawHint = buildRaw();
    (rawHint['skills'] as Array<Record<string, unknown>>)[0]!['searchHints'] = [
      'x'.repeat(41),
    ];
    sealPackage(rawHint);
    expect(() => parseExperiencePackage(rawHint)).toThrow('单项不能超过 40 字');

    const rawVersion = buildRaw();
    (rawVersion['skills'] as Array<Record<string, unknown>>)[0]!['version'] = 0;
    sealPackage(rawVersion);
    expect(() => parseExperiencePackage(rawVersion)).toThrow('版本号无效');

    const rawEnabled = buildRaw();
    (rawEnabled['skills'] as Array<Record<string, unknown>>)[0]!['enabled'] = 'yes';
    sealPackage(rawEnabled);
    expect(() => parseExperiencePackage(rawEnabled)).toThrow('启用状态无效');

    const rawName = buildRaw();
    (rawName['skills'] as Array<Record<string, unknown>>)[0]!['name'] = 'Bad_Name';
    sealPackage(rawName);
    expect(() => parseExperiencePackage(rawName)).toThrow('技能名非法');
  });

  it('摘要条数、空列表与数量上限校验', () => {
    const mismatch = buildRaw();
    mismatch['summary'] = { skillCount: 2 };
    expect(() => parseExperiencePackage(mismatch)).toThrow('摘要中的经验数量');

    const empty = buildRaw();
    empty['skills'] = [];
    sealPackage(empty);
    (empty['summary'] as Record<string, unknown>)['skillCount'] = 0;
    sealPackage(empty);
    expect(() => parseExperiencePackage(empty)).toThrow('没有可导入的经验');

    const many = Array.from({ length: MAX_PACKAGE_SKILLS + 1 }, () => makeSkill());
    expect(() => buildExperiencePackage(many)).toThrow('一次最多导出 500 条经验');
  });

  it('导出时文本列表按上限清理并去重，保证重新导入可解析', () => {
    const pkg = buildExperiencePackage(
      [
        makeSkill({
          title: '  ' + '超'.repeat(90) + '  ',
          triggers: ['  周报  ', '周报', ...Array.from({ length: 20 }, (_, i) => `词${i}`)],
        }),
      ],
      1_765_000_000_000,
    );
    const parsed = parseExperiencePackage(pkg);
    expect(parsed.skills[0]!.title.length).toBe(80);
    expect(parsed.skills[0]!.triggers[0]).toBe('周报');
    expect(parsed.skills[0]!.triggers).toHaveLength(12);
    expect(parsed.skills[0]!.triggers.filter((item) => item === '周报')).toHaveLength(1);
  });
});

describe('跨平台导出文件名', () => {
  it('清理 Windows 非法字符、首尾点与空白', () => {
    expect(sanitizeFileNamePart('周报:整理/流程?*<>|"')).toBe('周报 整理 流程');
    expect(sanitizeFileNamePart('..隐藏. ')).toBe('隐藏');
    expect(sanitizeFileNamePart('   ')).toBe('experience');
    expect(sanitizeFileNamePart('a\u0000b\u001fc')).toBe('a b c');
  });

  it('避开 Windows 保留设备名', () => {
    expect(sanitizeFileNamePart('CON')).toBe('CON_');
    expect(sanitizeFileNamePart('prn')).toBe('prn_');
    expect(sanitizeFileNamePart('COM1')).toBe('COM1_');
    expect(sanitizeFileNamePart('lpt9')).toBe('lpt9_');
  });

  it('限制文件名片段长度并生成单条 / 批量建议名', () => {
    const long = sanitizeFileNamePart('经'.repeat(100));
    expect(Array.from(long)).toHaveLength(60);

    expect(suggestPackageFileName([{ title: '周报:整理' }])).toBe(
      '周报 整理.zhijian.json',
    );
    const stamp = new Date(2026, 11, 23, 12, 0, 0).getTime();
    expect(suggestPackageFileName(undefined, stamp)).toBe(
      'zhijian-experience-20261223.zhijian.json',
    );
    expect(suggestPackageFileName([{ title: 'a' }, { title: 'b' }], stamp)).toBe(
      'zhijian-experience-20261223.zhijian.json',
    );
  });
});
