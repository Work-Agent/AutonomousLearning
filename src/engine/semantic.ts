/**
 * 会话前检索的语义复核：本地确定性打分有候选过线后，
 * 把候选合并成一次模型调用判断是否真的适用于当前请求。
 *
 * 这里只负责组装提示词与解析模型输出；是否调用、失败如何处理由 service 决定。
 */

import type { LearnedSkill } from '../shared/types.ts';

export interface SemanticCandidate {
  /** 经验 id，同时作为模型回传判定时的候选标识。 */
  id: string;
  title: string;
  description: string;
  triggers: string[];
  searchHints: string[];
  tags: string[];
  body: string;
}

export interface SemanticPrompt {
  system: string;
  prompt: string;
}

export interface SemanticVerdict {
  relevant: boolean;
  reason: string;
}

const REQUEST_CHARS = 2_000;
const BODY_CHARS = 800;

function oneLine(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function clip(text: string, max: number): string {
  const compact = text.replace(/\n{3,}/g, '\n\n').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function listText(items: readonly string[], maxItems: number): string {
  return items.length > 0
    ? items
        .slice(0, maxItems)
        .map((item) => oneLine(item, 32))
        .join('、')
    : '（无）';
}

/** 从已命中经验中抽取语义复核需要的摘要字段，避免把整篇正文全部塞进提示词。 */
export function toSemanticCandidate(skill: LearnedSkill): SemanticCandidate {
  return {
    id: skill.id,
    title: skill.title,
    description: skill.description,
    triggers: skill.triggers,
    searchHints: skill.searchHints ?? [],
    tags: skill.tags,
    body: skill.body,
  };
}

const SEMANTIC_SYSTEM_PROMPT = `你是一个经验检索的相关性复核员。上游先用关键词打分找出了若干条可能相关的历史经验，但字面命中不等于真的适用。你的职责是逐条判断这些候选经验是否真正适用于用户当前的请求，只有当前请求确实属于这条经验所描述的任务场景或操作路线时才放行。

判定原则：
1. 必须同时核对任务目标、操作对象与执行方式：用户当前想完成的目标与经验描述的任务一致，参考经验中的步骤能直接帮助完成当前请求，才判 relevant=true；
2. 仅仅共享领域词、工具名或关键词不算相关。例如用户只是在询问某个工具 / 命令怎么用或查看帮助，而经验是执行完整业务流程的操作步骤，即使出现相同关键词也应判 relevant=false；
3. 以用户请求表达的真实意图为准，不要被候选经验的标题、触发词或描述里的适用场景带偏；
4. 不确定、只有部分相关或只是背景信息时，一律保守判 relevant=false。

只输出一个 JSON 数组，每个候选一条，不要输出 Markdown 代码块或额外解释：
[{"id":"候选 id","relevant":true 或 false,"reason":"一句话中文理由（不超过 60 字）"}]
每个候选 id 必须原样出现一次。`;

/** 组装一次批量语义复核请求：当前用户请求 + 全部本地候选摘要。 */
export function buildSemanticPrompt(
  userPrompt: string,
  candidates: readonly SemanticCandidate[],
): SemanticPrompt {
  const blocks = candidates.map((candidate, index) =>
    [
      `候选 ${index + 1}（id: ${candidate.id}）`,
      `标题：${oneLine(candidate.title, 80)}`,
      `描述：${oneLine(candidate.description, 240)}`,
      `触发词：${listText(candidate.triggers, 8)}`,
      `同义问法/检索词：${listText(candidate.searchHints, 10)}`,
      `标签：${listText(candidate.tags, 6)}`,
      '正文摘要：',
      clip(candidate.body, BODY_CHARS) || '（无正文）',
    ].join('\n'),
  );
  const prompt = [
    '用户当前请求：',
    clip(userPrompt, REQUEST_CHARS) || '（空请求）',
    '',
    '待复核的候选经验（本地关键词检索命中，需判断是否真正适用于当前请求）：',
    blocks.join('\n\n'),
    '',
    '请逐条输出判定 JSON 数组。',
  ].join('\n');
  return { system: SEMANTIC_SYSTEM_PROMPT, prompt };
}

/** 从模型输出中提取 JSON 数组：兼容裸数组、代码块与 { results: [...] } 包装。 */
function extractJsonEntries(text: string): unknown[] | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  if (fence?.trim()) candidates.push(fence.trim());
  const arrayStart = trimmed.indexOf('[');
  const arrayEnd = trimmed.lastIndexOf(']');
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    candidates.push(trimmed.slice(arrayStart, arrayEnd + 1));
  }
  const objectStart = trimmed.indexOf('{');
  const objectEnd = trimmed.lastIndexOf('}');
  if (objectStart >= 0 && objectEnd > objectStart) {
    candidates.push(trimmed.slice(objectStart, objectEnd + 1));
  }
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate) as unknown;
    } catch {
      // 继续尝试下一种抽取方式。
      continue;
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const root = parsed as Record<string, unknown>;
      for (const key of ['results', 'verdicts', 'items']) {
        if (Array.isArray(root[key])) return root[key] as unknown[];
      }
      if (typeof root['id'] === 'string' && typeof root['relevant'] === 'boolean') {
        return [root];
      }
    }
  }
  return null;
}

/**
 * 解析语义复核输出，返回每个候选的判定。
 * 整体无法解析或没有任何有效条目时返回 null（调用方保守不注入）；
 * 模型漏掉的单个候选按不适用补齐，同样保守不注入。
 */
export function parseSemanticResponse(
  text: string,
  expectedIds: readonly string[],
): Map<string, SemanticVerdict> | null {
  const entries = extractJsonEntries(text);
  if (!entries) return null;
  const expected = new Set(expectedIds);
  const verdicts = new Map<string, SemanticVerdict>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const raw = entry as Record<string, unknown>;
    const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    if (!id || !expected.has(id) || verdicts.has(id)) continue;
    if (typeof raw['relevant'] !== 'boolean') continue;
    const relevant = raw['relevant'];
    const reason =
      typeof raw['reason'] === 'string' && raw['reason'].trim()
        ? oneLine(raw['reason'], 160)
        : relevant
          ? '模型判定适用于当前请求'
          : '模型判定不适用于当前请求';
    verdicts.set(id, { relevant, reason });
  }
  if (verdicts.size === 0) return null;
  for (const id of expectedIds) {
    if (verdicts.has(id)) continue;
    verdicts.set(id, {
      relevant: false,
      reason: '模型未返回该候选的判定，保守按不适用处理',
    });
  }
  return verdicts;
}
