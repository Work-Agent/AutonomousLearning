/**
 * 基于「内容不准」反馈修订已有经验的提示词组装与模型输出解析。
 *
 * 与提炼不同：修订的目标是原地修正一条已有经验（保留仍然正确的部分），
 * 不创建新经验；模型只在有足够轨迹依据时才给出修订，否则返回 type=none。
 */

import type { LearnedSkill } from '../shared/types.ts';
import {
  cleanList,
  collapse,
  extractJson,
  normalizeSlug,
  oneLine,
  type DistilledSkill,
} from './distill.ts';

export type RevisionOutcome =
  | { type: 'none'; reason: string }
  | {
      type: 'revision';
      reason: string;
      summary: string;
      skill: DistilledSkill;
    };

export interface RevisionPromptInput {
  now: number;
  userPrompt: string;
  traceText: string;
  skill: Pick<
    LearnedSkill,
    | 'title'
    | 'description'
    | 'tags'
    | 'triggers'
    | 'searchHints'
    | 'body'
    | 'name'
  >;
}

export interface RevisionPrompt {
  system: string;
  prompt: string;
}

/** 送入修订提示词的原经验正文上限。 */
const MAX_REVISION_SKILL_BODY_CHARS = 6_000;

const REVISION_SYSTEM_PROMPT = `你是一个谨慎的经验修订助手。用户已经在真实会话中使用了下面这条已有经验，并明确反馈「内容不准」——表示经验正文或步骤本身存在错误、缺失、过时或误导。你的任务是根据这次会话的真实执行轨迹，修订这一条已有经验，而不是另建一条新经验。

【修订原则】
1. 对照原经验与本次轨迹：找出原经验中与真实执行不符、过时、遗漏或表述误导的步骤、参数、判断条件与注意事项；以轨迹中实际走通且被最终结论采用的操作、参数与结果为准。
2. 保留原经验中仍然正确、可复用的部分与主题，不要改写成另一件事；标题、用途与适用范围尽量稳定。检查触发词与同义问法/检索词是否只覆盖了专业术语、缩写或标题整词：若是，应补充普通用户可能自然说出的核心对象短词（对象简称、口语说法）与动作变体（不要只保留带缩写或专业名的整词）；触发词给 3-8 个 2-8 字短语，不要只换语序重复标题，不要只给「查询」「查看」这类单独泛词。
3. 只依据轨迹中实际出现的依据修订，不要凭空编造工具名、参数、路径或结论；不要写入一次性具体数据、临时路径、账号、密钥或隐私内容。
4. 若轨迹不足以判断原经验哪里不准确（例如对话没有涉及原经验的关键步骤，也没有明确的纠错或正确替代路线），输出 type="none" 并说明原因，不要硬造修订。
5. 正文使用简体中文 Markdown，建议包含「适用场景」「步骤」「注意事项」小节；经验库由所有工作区共享，不要写死具体工作区的绝对路径、家目录路径、盘符路径或项目专属文件路径。
6. evidence 必须引用会话轨迹中的具体依据（用户原话、用户纠错，或最终路线上的关键工具调用与结果），不能只复述通用说法。
7. 只输出一个 JSON 对象，不要输出 Markdown 代码块或额外解释。`;

/** 组装修订请求：原经验完整内容 + 触发反馈的请求 + 对应会话轨迹。 */
export function buildRevisionPrompt(input: RevisionPromptInput): RevisionPrompt {
  const time = new Date(input.now).toLocaleString('zh-CN', {
    hour12: false,
  });
  const skill = input.skill;
  const body =
    skill.body.length > MAX_REVISION_SKILL_BODY_CHARS
      ? `${skill.body.slice(0, MAX_REVISION_SKILL_BODY_CHARS)}\n…（原正文已截断）`
      : skill.body;
  const tags = skill.tags.length > 0 ? skill.tags.join('、') : '（暂无）';
  const triggers =
    skill.triggers.length > 0 ? skill.triggers.join('、') : '（暂无）';
  const hints =
    skill.searchHints.length > 0
      ? skill.searchHints.join('、')
      : '（暂无）';
  const prompt = [
    `当前时间：${time}`,
    '',
    '【需要修订的原经验】',
    `技能名：${skill.name}`,
    `标题：${skill.title}`,
    `描述：${skill.description}`,
    `标签：${tags}`,
    `触发词：${triggers}`,
    `同义问法/检索词：${hints}`,
    '正文：',
    body,
    '',
    '【触发本次反馈的用户请求】',
    input.userPrompt || '（无）',
    '',
    '【本次会话轨迹（含工具调用摘要）】',
    input.traceText || '（无）',
    '',
    '请结合轨迹判断如何修订原经验，并按以下 JSON 结构输出：',
    '{',
    '  "type": "revision" 或 "none",',
    '  "reason": "判定理由（一句话，中文）",',
    '  "summary": "修订摘要：一句话说明改了哪些内容（不超过 80 字）",',
    '  "skill": {',
    '    "title": "不超过 24 字的中文标题",',
    '    "description": "一句话说明何时使用（不超过 120 字）",',
    '    "slug": "kebab-case 英文短横线标识",',
    '    "tags": ["2-4 个中文标签"],',
    '    "triggers": ["3-8 个触发词（覆盖自然口语短词与对象简称）"],',
    '    "searchHints": ["3-6 条同义自然问法", "5-10 个检索关键词"],',
    '    "body": "修订后的完整 Markdown 正文",',
    '    "confidence": 0.0 到 1.0 之间的小数,',
    '    "evidence": "从本次轨迹中引用的一句关键依据（不超过 200 字）"',
    '  }',
    '}',
    '轨迹没有提供足够依据时，输出 {"type": "none", "reason": "…"}，不要输出 skill 字段。',
  ].join('\n');
  return { system: REVISION_SYSTEM_PROMPT, prompt };
}

/**
 * 解析模型返回的修订 JSON。
 * 返回 null 表示输出不是合法结构（交由调用方记 model-error）。
 */
export function parseRevisionResponse(text: string): RevisionOutcome | null {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const root = parsed as Record<string, unknown>;
  const typeRaw = root['type'];
  if (typeRaw !== 'revision' && typeRaw !== 'none') return null;
  const reason =
    typeof root['reason'] === 'string' && root['reason'].trim()
      ? oneLine(root['reason'], 300)
      : typeRaw === 'revision'
        ? '模型给出针对原经验的修订'
        : '模型判断轨迹不足以修订原经验';
  if (typeRaw === 'none') return { type: 'none', reason };

  const rawSkill = root['skill'];
  if (!rawSkill || typeof rawSkill !== 'object' || Array.isArray(rawSkill)) {
    return null;
  }
  const raw = rawSkill as Record<string, unknown>;
  const title =
    typeof raw['title'] === 'string' ? oneLine(raw['title'], 60) : '';
  const description =
    typeof raw['description'] === 'string'
      ? oneLine(raw['description'], 300)
      : '';
  const body = typeof raw['body'] === 'string' ? raw['body'].trim() : '';
  if (!title || !description || !body) return null;
  const confidenceRaw = Number(raw['confidence']);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, Math.round(confidenceRaw * 100) / 100))
    : 0.6;
  const summarySource =
    typeof root['summary'] === 'string' && root['summary'].trim()
      ? root['summary']
      : reason;
  const summary = collapse(summarySource).slice(0, 120);
  const evidence =
    typeof raw['evidence'] === 'string' ? oneLine(raw['evidence'], 400) : '';
  return {
    type: 'revision',
    reason,
    summary,
    skill: {
      title,
      description,
      slug: normalizeSlug(raw['slug']),
      tags: cleanList(raw['tags'], 5, 20),
      triggers: cleanList(raw['triggers'], 8, 24),
      searchHints: cleanList(raw['searchHints'], 16, 40),
      body: body.slice(0, 12_000),
      confidence,
      evidence,
    },
  };
}

/** 修订后的内容是否与原经验有实质差异（标题、描述、正文或列表任一不同）。 */
export function revisionChangesSkill(
  original: Pick<
    LearnedSkill,
    'title' | 'description' | 'tags' | 'triggers' | 'searchHints' | 'body'
  >,
  revised: Pick<
    DistilledSkill,
    'title' | 'description' | 'tags' | 'triggers' | 'searchHints' | 'body'
  >,
): boolean {
  const sameList = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((item, index) => item === b[index]);
  return (
    original.title.trim() !== revised.title.trim() ||
    original.description.trim() !== revised.description.trim() ||
    original.body.trim() !== revised.body.trim() ||
    !sameList(original.triggers, revised.triggers) ||
    !sameList(original.searchHints, revised.searchHints) ||
    !sameList(original.tags, revised.tags)
  );
}
