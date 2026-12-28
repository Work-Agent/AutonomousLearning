/**
 * 知鉴经验包（.zhijian.json）的公共格式常量与跨平台文件名工具。
 *
 * 引擎与页面共用本文件：页面只用常量和默认文件名生成，不接触校验与哈希实现。
 */

export const EXPERIENCE_PACKAGE_FORMAT = 'zhijian-experience-package';
export const EXPERIENCE_PACKAGE_FORMAT_VERSION = 1;
export const EXPERIENCE_PACKAGE_KIND = 'skills';
export const EXPERIENCE_PACKAGE_EXTENSION = '.zhijian.json';

export const EXPERIENCE_PACKAGE_PLUGIN_ID = 'autonomous-learning';
export const EXPERIENCE_PACKAGE_PLUGIN_NAME = '知鉴';
/** 与 package.json 的 version 保持一致。 */
export const EXPERIENCE_PACKAGE_PLUGIN_VERSION = '0.1.0';

/** 单个经验包文件大小上限：5 MB。 */
export const MAX_PACKAGE_FILE_BYTES = 5 * 1024 * 1024;
/** 单个经验包最多容纳的经验条数。 */
export const MAX_PACKAGE_SKILLS = 500;

/** 与编辑表单一致的单条经验字段上限。 */
export const PACKAGE_SKILL_LIMITS = {
  title: 80,
  description: 400,
  body: 20_000,
  triggers: { items: 12, itemLength: 30 },
  searchHints: { items: 16, itemLength: 40 },
  tags: { items: 8, itemLength: 20 },
  sourcePrompt: 4_000,
} as const;

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const MAX_FILENAME_PART_CHARS = 60;

/**
 * 生成在 Linux / macOS / Windows 都安全的文件名片段：
 * - 去掉 Windows 非法字符与控制字符；
 * - 合并空白，去掉首尾点与空格（Windows 会丢弃尾部点 / 空格）；
 * - 避开 CON / PRN / AUX / NUL / COM1-9 / LPT1-9 等保留设备名；
 * - 限制长度，避免路径过长。
 */
export function sanitizeFileNamePart(input: string, fallback = 'experience'): string {
  let text = String(input ?? '')
    .normalize('NFC')
    .replace(ILLEGAL_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/g, '');
  if (!text) text = fallback;
  if (WINDOWS_RESERVED_NAME.test(text)) text = `${text}_`;
  const chars = Array.from(text);
  if (chars.length > MAX_FILENAME_PART_CHARS) {
    text = chars
      .slice(0, MAX_FILENAME_PART_CHARS)
      .join('')
      .replace(/[. ]+$/g, '');
  }
  if (!text) text = fallback;
  if (WINDOWS_RESERVED_NAME.test(text)) text = `${text}_`;
  return text;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * 建议的导出文件名：单条导出用经验标题，批量导出用带日期的统一前缀。
 * 页面先把它传给宿主保存对话框，用户仍可自行改名与选择目录。
 */
export function suggestPackageFileName(
  skills?: readonly { title: string }[],
  now = Date.now(),
): string {
  if (skills && skills.length === 1) {
    const part = sanitizeFileNamePart(skills[0]!.title, 'experience');
    return `${part}${EXPERIENCE_PACKAGE_EXTENSION}`;
  }
  const date = new Date(now);
  const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  return `zhijian-experience-${stamp}${EXPERIENCE_PACKAGE_EXTENSION}`;
}
