/**
 * 固定路径提醒：经验库在所有工作区共享，正文里写死工作区相关的绝对路径
 * 或项目文件路径时，切换工作区后容易失效。这里做纯文本规则检测，供页面
 * 在编辑、批准与展示经验时提示用户注意，不自动改写原文。
 */

export interface FixedPathWarning {
  /** 命中类型，例如「绝对路径」「相对路径」。 */
  type: string;
  /** 命中的原文片段。 */
  text: string;
}

interface PathRule {
  type: string;
  pattern: RegExp;
}

const PATH_RULES: readonly PathRule[] = [
  {
    type: 'Windows 路径',
    pattern: /(?<![\w])[A-Za-z]:\\[^\s`"'<>|]+/g,
  },
  {
    type: '网络路径',
    pattern: /\\\\[A-Za-z0-9._-]+\\[^\s`"'<>|]+/g,
  },
  {
    type: '家目录路径',
    pattern: /(?<![\w])~[\\/][^\s`"'<>)\]}，。；：、）】]+/g,
  },
  {
    type: 'file URL',
    pattern: /file:\/\/[^\s`"'<>)\]}，。；：、）】]+/gi,
  },
  {
    type: '绝对路径',
    pattern:
      /(?<![\w:/])\/(?:home|Users|root|opt|var|tmp|etc|mnt|Volumes|usr|srv|data|workspace|workspaces|projects?|Applications)\/[^\s`"'<>)\]}，。；：、）】]+/g,
  },
  {
    type: '绝对路径',
    pattern:
      /(?<![\w:/])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+/g,
  },
  {
    type: '相对路径',
    pattern:
      /(?<![\w:/.-])\.{1,2}\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+/g,
  },
  {
    type: '文件路径',
    pattern:
      /(?<![\w:/.-])(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|py|go|rs|java|kt|kts|css|scss|less|html?|vue|svelte|ya?ml|xml|sh|ps1|bat|cmd|sql|toml|lock|txt|csv|xlsx|docx|pptx|pdf|png|jpe?g|svg)\b/g,
  },
];

const MAX_WARNINGS = 8;

function normalizePiece(text: string): string {
  return text.replace(/[),.;:]+$/g, '');
}

/** 扫描文本中的疑似固定路径，按出现位置去重并最多返回 8 条。 */
export function findFixedPathWarnings(
  input: string | readonly string[],
): FixedPathWarning[] {
  const text = typeof input === 'string' ? input : input.join('\n');
  if (!text) return [];
  const matches: Array<FixedPathWarning & { start: number; end: number }> = [];
  for (const rule of PATH_RULES) {
    rule.pattern.lastIndex = 0;
    for (let match = rule.pattern.exec(text); match; match = rule.pattern.exec(text)) {
      const raw = match[0];
      if (!raw) continue;
      const cleaned = normalizePiece(raw);
      if (!cleaned) continue;
      matches.push({
        type: rule.type,
        text: cleaned,
        start: match.index,
        end: match.index + cleaned.length,
      });
      if (raw.length === 0) rule.pattern.lastIndex += 1;
    }
  }
  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const unique: FixedPathWarning[] = [];
  const seen = new Set<string>();
  let lastEnd = -1;
  for (const item of matches) {
    if (item.start < lastEnd) continue;
    lastEnd = item.end;
    if (seen.has(item.text)) continue;
    seen.add(item.text);
    unique.push({ type: item.type, text: item.text });
    if (unique.length >= MAX_WARNINGS) break;
  }
  return unique;
}

/** 生成给页面展示的提醒文案。 */
export function formatFixedPathWarning(
  warnings: readonly FixedPathWarning[],
): string {
  if (warnings.length === 0) return '';
  const samples = warnings
    .slice(0, 3)
    .map((item) => item.text)
    .join('、');
  const more = warnings.length > 3 ? ` 等 ${warnings.length} 处` : '';
  return `检测到疑似固定路径：${samples}${more}。经验库由所有工作区共享，建议写成与具体工作区无关的通用描述，避免切换工作区后路径失效。`;
}

/** 生成只包含命中片段与类型的简明提示。 */
export function formatFixedPathSamples(
  warnings: readonly FixedPathWarning[],
): string {
  if (warnings.length === 0) return '';
  return warnings
    .slice(0, 3)
    .map((item) => `${item.type}「${item.text}」`)
    .join('、');
}
