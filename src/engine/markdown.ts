/**
 * 自定义经验：把用户拖入的 Markdown 文档整理为经验字段的提示词组装与模型输出解析。
 *
 * 这里都是纯函数：不读磁盘、不调宿主，方便单测覆盖。
 */

import type { EditableSkillContent } from '../shared/types.ts';
import { PACKAGE_SKILL_LIMITS } from '../shared/package.ts';
import { cleanList, collapse, extractJson } from './distill.ts';

export interface MarkdownExperiencePromptInput {
  fileName: string;
  text: string;
}

export interface MarkdownExperiencePrompt {
  system: string;
  prompt: string;
}

const MARKDOWN_EXPERIENCE_SYSTEM_PROMPT = `你是一个经验整理助手。用户提供了一份 Markdown 文档，你的任务是把文档内容整理成一条可保存到经验库、供后续会话复用的经验条目。

【整理原则】
1. 忠实于原文档：只保留文档中明确出现的事实、步骤、命令、参数、判断条件与注意事项，不要编造或补充文档没有的内容。
2. 把文档梳理为可复用的经验正文，建议包含「适用场景」「步骤」「注意事项」小节；如果原文档已是结构化步骤，尽量保留原有顺序与关键细节。
3. 标题简洁明确（不超过 24 字，硬上限 80 字）；描述用一句话说明「何时使用这条经验」（不超过 120 字，硬上限 400 字）。
4. 触发词给 3-8 个（每项 2-8 字）：覆盖普通用户可能自然说出的核心对象短词（对象简称、口语说法）与动作变体，不要只保留专业术语、缩写或标题整词，不要只换语序重复标题，不要只给「查询」「查看」这类单独泛词。
5. 同义问法 / 检索词给 3-8 条（每条不超过 40 字）：覆盖普通用户可能怎么问、核心对象简称与检索关键词。
6. 标签给 2-4 个（每个不超过 20 字），用于概括主题分类。
7. 正文使用简体中文 Markdown，保留原文档的关键操作步骤、工具 / 命令 / 参数、判断条件与注意事项；压缩背景说明、重复内容与一次性示例。经验库由所有工作区共享，不要写死具体工作区的绝对路径、家目录路径、盘符路径、临时路径、账号、密钥或隐私内容；不要写入一次性具体数据。
8. 正文上限 20000 字，尽量控制在 6000 字以内；如果原文很长，优先保留可复用的步骤、参数与注意事项。
9. 只输出一个 JSON 对象，不要输出 Markdown 代码块或额外解释。字段如下：
{
  "title": "不超过 24 字的中文标题",
  "description": "一句话说明何时使用（不超过 120 字）",
  "triggers": ["3-8 个触发词（覆盖自然口语短词与对象简称）"],
  "searchHints": ["3-8 条同义问法 / 检索关键词"],
  "tags": ["2-4 个中文标签"],
  "body": "整理后的完整 Markdown 正文"
}`;

/** 组装 Markdown 解析请求：文件名 + 文档内容 + JSON 输出要求。 */
export function buildMarkdownExperiencePrompt(
  input: MarkdownExperiencePromptInput,
): MarkdownExperiencePrompt {
  const prompt = [
    `文件名：${input.fileName}`,
    '',
    '【Markdown 文档内容】',
    input.text,
    '',
    '请把以上文档整理为一条经验，并按以下 JSON 结构输出：',
    '{',
    '  "title": "不超过 24 字的中文标题",',
    '  "description": "一句话说明何时使用（不超过 120 字）",',
    '  "triggers": ["3-8 个触发词（覆盖自然口语短词与对象简称）"],',
    '  "searchHints": ["3-8 条同义问法 / 检索关键词"],',
    '  "tags": ["2-4 个中文标签"],',
    '  "body": "整理后的完整 Markdown 正文"',
    '}',
    '只输出 JSON 对象，不要输出 Markdown 代码块或额外解释。',
  ].join('\n');
  return { system: MARKDOWN_EXPERIENCE_SYSTEM_PROMPT, prompt };
}

/**
 * 解析模型返回的经验字段 JSON，并按编辑表单上限截断清理。
 * 返回 null 表示输出不是合法结构（交由调用方记录解析失败日志并报错）。
 */
export function parseMarkdownExperienceResponse(
  text: string,
): EditableSkillContent | null {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const root = parsed as Record<string, unknown>;
  const title =
    typeof root['title'] === 'string'
      ? collapse(root['title']).slice(0, PACKAGE_SKILL_LIMITS.title)
      : '';
  const description =
    typeof root['description'] === 'string'
      ? collapse(root['description']).slice(
          0,
          PACKAGE_SKILL_LIMITS.description,
        )
      : '';
  const body =
    typeof root['body'] === 'string'
      ? root['body'].trim().slice(0, PACKAGE_SKILL_LIMITS.body)
      : '';
  if (!title || !description || !body) return null;
  return {
    title,
    description,
    triggers: cleanList(
      root['triggers'],
      PACKAGE_SKILL_LIMITS.triggers.items,
      PACKAGE_SKILL_LIMITS.triggers.itemLength,
    ),
    searchHints: cleanList(
      root['searchHints'],
      PACKAGE_SKILL_LIMITS.searchHints.items,
      PACKAGE_SKILL_LIMITS.searchHints.itemLength,
    ),
    tags: cleanList(
      root['tags'],
      PACKAGE_SKILL_LIMITS.tags.items,
      PACKAGE_SKILL_LIMITS.tags.itemLength,
    ),
    body,
  };
}
