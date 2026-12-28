/**
 * 会话前检索：确定性打分 + 可解释的决策依据。
 *
 * 四路信号（固定权重）：
 *   - 触发词命中      0.40
 *   - 标题/描述/同义问法关键词 0.30（命中 1 个给一半，2 个及以上给满）
 *   - 标签命中        0.15
 *   - 历史反馈        0.15（(有用+1) / (有用+内容不准+2)）
 * 总分与阈值都按两位小数比较，页面展示的拆解之和与总分一致。
 *
 * 反馈分为两层：useful / useless 影响经验级历史反馈分；mismatch 只记录
 * 「当前话术 → 不该匹配这条经验」，由调用方传入 blockedSkillIds 跳过注入，
 * 不改变经验自身的任何评分。
 *
 * 匹配前会做轻量否定过滤：请求中「不要 / 不用 / 别…」等否定词之后的内容
 * 不参与匹配，避免「不要帮我进行周报整理」这类反向请求命中对应经验。
 */

import type { ConsideredSkill, LearnedSkill } from '../shared/types.ts';

export interface RecallOptions {
  threshold: number;
  maxInject: number;
  /** 当前话术已反馈为「不该匹配」而需屏蔽的经验 id；只跳过注入，不影响打分展示。 */
  blockedSkillIds?: ReadonlySet<string>;
}

export interface RecallRow {
  skillId: string;
  name: string;
  title: string;
  score: number;
  passed: boolean;
  injected: boolean;
  reasons: string[];
}

export interface RecallResult {
  considered: ConsideredSkill[];
  matched: Array<{ skill: LearnedSkill; considered: ConsideredSkill }>;
  summary: string;
}

export interface ScoreBreakdown {
  score: number;
  passed: boolean;
  reasons: string[];
}

const ASCII_WORD = /[a-z0-9]+(?:[-_][a-z0-9]+)*/g;
const CJK_RUN = /[一-鿿]+/g;
const CJK_CHAR = /[一-鿿]/;

/** 常见停用词：不参与关键词重叠。 */
const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'have',
  'you',
  'your',
  'can',
  'how',
  'what',
  'are',
  'was',
  'will',
  'please',
  'about',
  'into',
  '然后',
  '如果',
  '因为',
  '所以',
  '但是',
  '或者',
  '以及',
  '通过',
  '进行',
  '使用',
  '需要',
  '可以',
  '应该',
  '什么',
  '怎么',
  '如何',
  '一下',
  '一个',
  '一些',
  '现在',
  '今天',
  '就是',
  '还是',
  '没有',
  '不是',
  '能否',
  '帮忙',
  '处理',
  '问题',
  '内容',
  '东西',
  '文件',
  '文档',
  '信息',
  '数据',
  '工作',
  '看看',
  '我们',
  '你们',
  '他们',
  '她们',
  '它们',
  '咱们',
  '这个',
  '那个',
  '这些',
  '那些',
  '这种',
  '那种',
  '这里',
  '那里',
  '哪里',
  '哪些',
  '哪个',
  '帮我',
  '请问',
  '麻烦',
]);

/**
 * 匹配触发词 / 标签时忽略的独立单字虚词、量词与人称代词。
 * 只在分词结果是独立单字时剔除，避免误伤「目的」「卡片」这类词内字符。
 */
const PHRASE_FILLER_CHARS = new Set(
  '的了着过吗呢吧啊呀哦嗯嘛和与及或是在把将对为于从到给让被叫跟同往向以请帮我你您他她它们这那哪某各每此该其之个张条份只件台辆本页行位次笔批组套种类些点一'.split(
    '',
  ),
);

/** 匹配时忽略的常见填充词。 */
const PHRASE_FILLER_WORDS = new Set([
  '一下',
  '这个',
  '那个',
  '这些',
  '那些',
  '这种',
  '那种',
  '这里',
  '那里',
  '哪里',
  '哪些',
  '哪个',
  '什么',
  '怎么',
  '如何',
  '帮忙',
  '请问',
  '麻烦',
  '可以',
  '能否',
  '帮我',
  '我们',
  '你们',
  '他们',
  '她们',
  '它们',
  '咱们',
  '现在',
  '今天',
]);

/** 关键词分词额外过滤的单字泛动词 / 介词，避免「查 / 看 / 给」等噪声词参与重叠。 */
const SINGLE_CHAR_TOKEN_STOPWORDS = new Set([
  ...PHRASE_FILLER_CHARS,
  ...'查看看用做干搞弄写读说讲问找拿放开打使被由自之其给出让叫来去要能会可想需应得按并而但且若如因所下'.split(
    '',
  ),
]);

/** 常见查询动作说法统一成「查」，避免「查下 / 查询 / 查看 / 看看」互相匹配不上。 */
const QUERY_ACTION_PATTERN =
  /查一查|查一下|查询|查看|查阅|查找|检索|查下|看一看|看一下|看下|看看/g;
const CANONICAL_QUERY_CHAR = '查';

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function formatScore(value: number): string {
  return round2(value).toFixed(2);
}

export function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** ASCII 词比较时忽略连字符与下划线差异，让 titan-flow / titan_flow / titanflow 视为同一别名。 */
export function foldAsciiToken(token: string): string {
  return token.replace(/[-_]/g, '');
}

const PROMPT_KEY_PUNCTUATION = /[，。！？、；：,.!?;:]+/g;

/**
 * 话术级反馈键：只用于判断「是否同一句话术」，忽略大小写、空白与常见标点差异。
 * 不做分词或近似匹配，避免把只是相似的其他话术一并屏蔽。
 */
export function promptFeedbackKey(prompt: string): string {
  return prompt
    .normalize('NFKC')
    .toLowerCase()
    .replace(PROMPT_KEY_PUNCTUATION, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 中文按词切分：避免把「看看邮箱」拆出「看邮」这类跨词 2-gram 噪声。 */
const WORD_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' });

/**
 * 抽词：ASCII 词 + 中文分词后的词（2~8 字）与有实际含义的单字领域词。
 * 单字只过滤虚词、量词、人称代词与泛动词，保留「卡 / 票 / 单 / 码」等对象词，
 * 同时仍不生成跨词 2-gram（不会出现「看邮」这类噪声）。
 */
export function extractTokens(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const match of lower.matchAll(ASCII_WORD)) {
    const word = match[0];
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    tokens.add(word);
  }
  for (const segment of WORD_SEGMENTER.segment(lower)) {
    if (!segment.isWordLike || !CJK_CHAR.test(segment.segment)) continue;
    const word = segment.segment;
    if (word.length === 1) {
      if (!SINGLE_CHAR_TOKEN_STOPWORDS.has(word)) tokens.add(word);
      continue;
    }
    if (word.length > 8) continue;
    if (STOP_WORDS.has(word)) continue;
    tokens.add(word);
  }
  return [...tokens];
}

/**
 * 将短语压缩为用于触发词 / 标签匹配的规范文本：
 * - 忽略常见查询动作说法差异（查下 / 查询 / 查看 / 看看等统一为「查」）；
 * - 去掉独立虚词、量词、人称代词与标点，如「这张卡的状态」→「卡状态」；
 * - 保留 ASCII 词与其余中文词，避免误伤词内字符。
 */
export function compactPhraseText(text: string): string {
  const canonical = normalizeText(text).replace(
    QUERY_ACTION_PATTERN,
    CANONICAL_QUERY_CHAR,
  );
  let output = '';
  for (const segment of WORD_SEGMENTER.segment(canonical)) {
    const raw = segment.segment;
    if (!raw) continue;
    if (/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(raw)) {
      output += raw;
      continue;
    }
    if (!CJK_CHAR.test(raw)) continue;
    if (raw.length === 1) {
      if (PHRASE_FILLER_CHARS.has(raw)) continue;
      output += raw === '看' ? CANONICAL_QUERY_CHAR : raw;
      continue;
    }
    if (PHRASE_FILLER_WORDS.has(raw)) continue;
    output += raw;
  }
  return output;
}

function containsEveryChar(text: string, haystack: string): boolean {
  const cjk = text.match(CJK_RUN)?.join('') ?? '';
  if (cjk.length === 0) return false;
  for (const char of cjk) {
    if (!haystack.includes(char)) return false;
  }
  return true;
}

function asciiTokens(text: string): string[] {
  return (text.toLowerCase().match(ASCII_WORD) ?? []).filter(
    (word) => word.length >= 2,
  );
}

function phraseMatches(
  raw: string,
  compactPrompt: string,
  queryTokens: ReadonlySet<string>,
): boolean {
  if (normalizeText(raw).length < 2) return false;
  const compact = compactPhraseText(raw);
  if (compact.length < 2) return false;
  if (compactPrompt.includes(compact)) return true;
  const ascii = asciiTokens(compact);
  const cjk = compact.match(CJK_RUN)?.join('') ?? '';
  if (cjk.length === 0 && ascii.length === 0) return false;
  const cjkOk =
    cjk.length === 0 ||
    [...cjk].every((char) => compactPrompt.includes(char));
  const foldedQueryTokens = new Set<string>();
  for (const token of queryTokens) {
    foldedQueryTokens.add(token);
    foldedQueryTokens.add(foldAsciiToken(token));
  }
  const asciiOk =
    ascii.length === 0 ||
    ascii.every(
      (word) =>
        foldedQueryTokens.has(word) ||
        foldedQueryTokens.has(foldAsciiToken(word)),
    );
  return cjkOk && asciiOk;
}

/**
 * 触发词：整串出现、按分隔符逐段出现，或中文逐字 / ASCII 逐词出现。
 * 匹配前会忽略虚词量词与常见查询动作说法差异（如「卡状态查询」可命中「这张卡的状态」）。
 */
export function triggerMatches(
  trigger: string,
  promptNorm: string,
  queryTokens: ReadonlySet<string>,
  promptCompact?: string,
): boolean {
  const compactPrompt = promptCompact ?? compactPhraseText(promptNorm);
  const parts = normalizeText(trigger)
    .split(/[\s,，、;；/|]+/)
    .filter(Boolean);
  if (parts.length === 0) return false;
  return parts.some((part) =>
    phraseMatches(part, compactPrompt, queryTokens),
  );
}

/** 标签：整串出现，或中文逐字 / ASCII 逐词都出现；同样忽略虚词与查询动作说法差异。 */
export function tagMatches(
  tag: string,
  promptNorm: string,
  queryTokens: ReadonlySet<string>,
  promptCompact?: string,
): boolean {
  const compactPrompt = promptCompact ?? compactPhraseText(promptNorm);
  return phraseMatches(tag, compactPrompt, queryTokens);
}

function clipLabel(value: string, max = 20): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/** 分句分隔符：按标点切分后逐句做否定过滤，保留分隔符以便原样拼回。 */
const CLAUSE_SPLITTER = /([，。！？；：,.!?;:\n\r]+)/;
/**
 * 含否定词子串、但本身不是否定的常见词：检测前先等长遮蔽，避免误判。
 * 例如「特别」「别人」「区别」「是不是」「要不要」「用不用」「能不能」。
 */
const NON_NEGATION_WORDS =
  /是不是|要不要|用不用|需不需要|能不能|可不可以|想不想|该不该|会不会|有没有|特别|别人|别的|别处|别样|别名|别墅|别致|别具|区别|类别|级别|分别|识别|告别|个别|性别|差别|离别|辨别|鉴别/g;
/** 否定词：命中后从否定词开始到当前分句结束的内容不参与匹配。 */
const NEGATION_WORD =
  /不想要|不需要|没让|不要|不用|不必|无需|没必要|不想|不能|不可以|不应该|不再|别再|停止|取消|禁止|避免|勿|不是|别/;

/**
 * 去掉请求中的否定内容：按标点分句，每句截断到第一个否定词之前，
 * 其余肯定部分拼接返回。仅处理常见中文否定表达，复杂句式可能仍会误判。
 */
export function stripNegatedClauses(text: string): string {
  if (!text) return '';
  const parts = text.split(CLAUSE_SPLITTER);
  const output: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (index % 2 === 1) {
      // 标点分隔符原样保留。
      output.push(part);
      continue;
    }
    const masked = part.replace(NON_NEGATION_WORDS, (word) =>
      '□'.repeat(word.length),
    );
    const found = NEGATION_WORD.exec(masked);
    output.push(found ? part.slice(0, found.index) : part);
  }
  return output.join('');
}

/**
 * 给单条经验打分并生成中文依据。
 * 所有信号行都会写出（含 0 分项），便于页面完整解释「为什么命中 / 没命中」。
 */
export function scoreSkill(
  skill: LearnedSkill,
  promptNorm: string,
  queryTokens: ReadonlySet<string>,
  threshold: number,
): ScoreBreakdown {
  const promptCompact = compactPhraseText(promptNorm);
  const triggerHits = skill.triggers.filter((trigger) =>
    triggerMatches(trigger, promptNorm, queryTokens, promptCompact),
  );
  const baseTokens = extractTokens(`${skill.title} ${skill.description}`);
  // 同义问法与检索关键词并入关键词池，共享 0.30 权重；旧经验为空时行为不变。
  const hintTokens = extractTokens((skill.searchHints ?? []).join(' '));
  const foldedQueryTokens = new Set<string>();
  for (const token of queryTokens) {
    foldedQueryTokens.add(token);
    foldedQueryTokens.add(foldAsciiToken(token));
  }
  const hasQueryToken = (token: string): boolean =>
    foldedQueryTokens.has(token) || foldedQueryTokens.has(foldAsciiToken(token));
  const baseHits = baseTokens.filter(hasQueryToken);
  const hintHits = hintTokens.filter(hasQueryToken);
  const hintHitSet = new Set(hintHits);
  const keywordHits = [...new Set([...baseHits, ...hintHits])];
  const tagHits = skill.tags.filter((tag) =>
    tagMatches(tag, promptNorm, queryTokens, promptCompact),
  );

  const triggerPart = triggerHits.length > 0 ? 0.4 : 0;
  const keywordRatio = Math.min(1, keywordHits.length / 2);
  const keywordPart = round2(0.3 * keywordRatio);
  const tagPart = tagHits.length > 0 ? 0.15 : 0;
  const useful = skill.stats.useful;
  const useless = skill.stats.useless;
  const feedbackRatio = (useful + 1) / (useful + useless + 2);
  const feedbackPart = round2(0.15 * feedbackRatio);
  const contentScore = round2(triggerPart + keywordPart + tagPart);
  const score = round2(contentScore + feedbackPart);

  const reasons: string[] = [];
  reasons.push(
    triggerHits.length > 0
      ? `触发词命中 ${triggerHits.length} 个（${triggerHits.map((item) => clipLabel(item)).join('、')}）→ +${formatScore(triggerPart)}`
      : '未命中触发词 → +0.00',
  );
  let keywordReason: string;
  if (keywordHits.length > 0) {
    const baseOnly = keywordHits.filter((token) => !hintHitSet.has(token));
    const parts: string[] = [];
    if (baseOnly.length > 0) {
      parts.push(baseOnly.slice(0, 4).map((item) => clipLabel(item)).join('、'));
    }
    if (hintHits.length > 0) {
      parts.push(
        `同义问法/检索词：${hintHits.slice(0, 4).map((item) => clipLabel(item)).join('、')}`,
      );
    }
    keywordReason = `关键词命中 ${keywordHits.length} 个（${parts.join('；')}）→ +${formatScore(keywordPart)}`;
  } else {
    keywordReason = '未命中标题/描述/同义问法关键词 → +0.00';
  }
  reasons.push(keywordReason);
  reasons.push(
    tagHits.length > 0
      ? `标签命中 ${tagHits.length} 个（${tagHits.slice(0, 3).map((item) => clipLabel(item)).join('、')}）→ +${formatScore(tagPart)}`
      : '未命中标签 → +0.00',
  );
  reasons.push(
    useful + useless > 0
      ? `历史反馈 ${useful} 有用 / ${useless} 内容不准（正反馈系数 ${feedbackRatio.toFixed(2)}）→ +${formatScore(feedbackPart)}`
      : `暂无历史反馈（中性系数 0.50）→ +${formatScore(feedbackPart)}`,
  );

  // 历史反馈只作为内容信号的加权项：没有任何触发词/关键词/标签命中时，
  // 即使阈值调得很低（最低 0.05），也不能仅凭中性反馈分让无关经验过线。
  const passed = contentScore > 0 && score >= threshold;
  if (contentScore === 0 && score >= threshold) {
    reasons.push(
      `未命中触发词/关键词/标签，仅历史反馈分不足以注入（总分 ${formatScore(score)} ≥ 阈值 ${formatScore(threshold)}）→ 未注入`,
    );
  }

  return { score, passed, reasons };
}

/**
 * 检索并给出决策：按分数降序，阈值以上按每轮上限注入。
 * 经验库为空也会返回明确的原因。
 */
export function evaluateRecall(
  prompt: string,
  skills: readonly LearnedSkill[],
  options: RecallOptions,
): RecallResult {
  const threshold = round2(options.threshold);
  const maxInject = Math.max(1, Math.round(options.maxInject));
  const blockedSkillIds = options.blockedSkillIds ?? new Set<string>();
  const affirmativePrompt = stripNegatedClauses(prompt);
  const negationFiltered = affirmativePrompt !== prompt;
  const promptNorm = normalizeText(affirmativePrompt);
  const queryTokens = new Set(extractTokens(affirmativePrompt));

  const rows: RecallRow[] = skills.map((skill) => {
    const breakdown = scoreSkill(skill, promptNorm, queryTokens, threshold);
    return {
      skillId: skill.id,
      name: skill.name,
      title: skill.title,
      score: breakdown.score,
      passed: breakdown.passed,
      injected: false,
      reasons: negationFiltered
        ? ['已忽略请求中的否定分句，仅用肯定部分参与匹配', ...breakdown.reasons]
        : breakdown.reasons,
    };
  });
  rows.sort(
    (a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh-CN'),
  );

  let injectedCount = 0;
  let blockedPassedCount = 0;
  for (const row of rows) {
    if (blockedSkillIds.has(row.skillId)) {
      row.reasons.push(
        `此前已将当前话术反馈为「不该匹配」→ 屏蔽本条经验，未注入本轮上下文（总分 ${formatScore(row.score)} ${row.score >= threshold ? '≥' : '<'} 阈值 ${formatScore(threshold)}）`,
      );
      if (row.passed) blockedPassedCount += 1;
      continue;
    }
    if (row.passed && injectedCount < maxInject) {
      row.injected = true;
      injectedCount += 1;
    }
    if (row.injected) {
      row.reasons.push(
        `总分 ${formatScore(row.score)} ≥ 阈值 ${formatScore(threshold)}，且在每轮上限内 → 注入本轮上下文`,
      );
    } else if (row.passed) {
      row.reasons.push(
        `总分 ${formatScore(row.score)} ≥ 阈值 ${formatScore(threshold)}，但超出每轮最多注入 ${maxInject} 条 → 未注入`,
      );
    } else if (row.score >= threshold) {
      row.reasons.push(
        `未命中任何内容信号，仅历史反馈分不足以注入（阈值 ${formatScore(threshold)}）→ 未注入`,
      );
    } else {
      row.reasons.push(
        `总分 ${formatScore(row.score)} < 阈值 ${formatScore(threshold)} → 未注入`,
      );
    }
  }

  const passedCount = rows.filter((row) => row.passed).length;
  let summary: string;
  if (skills.length === 0) {
    summary = '没有已启用的经验，未注入任何经验';
  } else if (injectedCount > 0) {
    summary =
      blockedPassedCount > 0
        ? `本地命中 ${passedCount} 条（其中 ${blockedPassedCount} 条被话术反馈屏蔽），按每轮上限注入 ${injectedCount} 条（阈值 ${formatScore(threshold)}）`
        : passedCount > injectedCount
          ? `达标 ${passedCount} 条，按每轮上限注入 ${injectedCount} 条（阈值 ${formatScore(threshold)}）`
          : `命中 ${injectedCount} 条并注入（阈值 ${formatScore(threshold)}）`;
  } else if (blockedPassedCount > 0) {
    summary = `本地命中 ${blockedPassedCount} 条，但此前已反馈该话术「不该匹配」，未注入（阈值 ${formatScore(threshold)}）`;
  } else if (rows[0]!.score >= threshold) {
    summary = `未命中任何内容信号，仅历史反馈分不足以注入（阈值 ${formatScore(threshold)}）`;
  } else {
    summary = `最高分 ${formatScore(rows[0].score)} 低于阈值 ${formatScore(threshold)}，未注入`;
  }

  const byId = new Map(skills.map((skill) => [skill.id, skill]));
  const matched = rows
    .filter((row) => row.injected)
    .map((row) => ({
      skill: byId.get(row.skillId)!,
      considered: { ...row, reasons: [...row.reasons] },
    }));
  // 明细默认保留前 8 条；若被屏蔽/超限的靠前记录挤占了名额，
  // 必须把实际注入的行也并入明细，否则语义复核、页面统计与反馈会丢失这条注入项。
  const headRows = new Set(rows.slice(0, 8));
  const considered: ConsideredSkill[] = rows
    .filter((row) => row.injected || headRows.has(row))
    .map((row) => ({
      ...row,
      reasons: [...row.reasons],
    }));

  return { considered, matched, summary };
}
