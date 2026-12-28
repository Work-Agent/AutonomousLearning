/**
 * 回合后的片段切分、轨迹格式化、提炼提示词与模型输出解析。
 *
 * 这里都是纯函数：不读磁盘、不调宿主，方便单测覆盖。
 */

import { randomBytes } from 'node:crypto';
import type { PluginTraceMessage } from '@work-studio/sdk';
import type { DistillStrictness } from '../shared/types.ts';
import { extractTokens, normalizeText } from './match.ts';

export interface DistilledSkill {
  title: string;
  description: string;
  slug: string;
  tags: string[];
  triggers: string[];
  searchHints: string[];
  body: string;
  confidence: number;
  evidence: string;
}

export type DistillOutcome =
  | { type: 'none'; reason: string }
  | { type: 'skill'; reason: string; skill: DistilledSkill };

export interface ExistingEvidence {
  title: string;
  description: string;
  triggers: string[];
  /** 同义问法 / 检索关键词，用于提示词判重与词面兜底比较；旧数据可能为空。 */
  searchHints?: string[];
}

export type DistillScope = 'turn' | 'session';

export interface DistillPromptInput {
  now: number;
  userPrompt: string;
  traceText: string;
  existingSkills: readonly ExistingEvidence[];
  existingCandidates: readonly ExistingEvidence[];
  /** 提炼严格程度；缺省按严格处理。 */
  strictness?: DistillStrictness;
  /** 提炼范围：turn 为本轮片段，session 为整段会话；缺省按 turn。 */
  scope?: DistillScope;
  /** 轨迹输入类型：raw 为格式化轨迹，digest 为长会话分块摘要合并稿；缺省 raw。 */
  traceType?: 'raw' | 'digest';
}

export interface DistillPrompt {
  system: string;
  prompt: string;
}

/** 片段最短有效字数（去掉空白）：低于此值且没有工具调用就跳过。 */
export const MIN_TURN_CHARS = 24;
/** 送入模型的轨迹上限。 */
export const MAX_TRACE_CHARS = 14_000;
/** 整会话提炼送入模型的轨迹上限；超过后先分块摘要。 */
export const MAX_SESSION_TRACE_CHARS = 24_000;
/** 旧宿主不支持分页读取时，退回请求的最近消息条数（宿主另有上限）。 */
export const MAX_SESSION_TRACE_MESSAGES = 600;
/** 长会话分块提炼时每块轨迹的字符预算。 */
export const SESSION_CHUNK_CHARS = 16_000;
/** 单个会话片段摘要的字符上限。 */
export const MAX_CHUNK_NOTE_CHARS = 2_000;
/** 合并后的整会话摘要送入最终提炼前的字符上限。 */
export const MAX_SESSION_DIGEST_CHARS = 18_000;
/** 压缩合并摘要时单组输入的字符预算。 */
export const SESSION_NOTE_GROUP_CHARS = 12_000;
/** 单组摘要压缩后的字符上限。 */
export const MAX_MERGED_NOTE_CHARS = 3_000;
/** 会话摘要合并的最大轮数，避免模型输出未变短时无限循环。 */
export const MAX_SESSION_DIGEST_MERGE_ROUNDS = 4;
/** 去重阈值（词元 Jaccard）。 */
export const DUPLICATE_THRESHOLD = 0.6;
/** 普通工具参数与结果的截断长度。 */
const TOOL_ARGS_CHARS = 400;
const TOOL_RESULT_CHARS = 700;
/** 浏览器 / 网页工具的参数与结果长度：操作参数尽量完整，页面内容压缩。 */
const WEB_TOOL_ARGS_CHARS = 600;
const WEB_TOOL_RESULT_CHARS = 400;
const WEB_TOOL_ERROR_CHARS = 900;
const BROWSER_READ_BODY_LIMIT = 380;
const BROWSER_READ_BODY_HEAD = 260;
const BROWSER_READ_BODY_TAIL = 110;
const BROWSER_READ_META_CHARS = 400;

export function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function oneLine(text: string, max: number): string {
  const compact = collapse(text);
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.45);
  const tail = Math.max(0, maxChars - head - 32);
  return `${text.slice(0, head)}\n…（中间内容已省略）…\n${text.slice(text.length - tail)}`;
}

function clip(text: string, max: number): string {
  const compact = text.trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max)}…`;
}

function promptMatches(userText: string, prompt: string): boolean {
  const a = normalizeText(userText);
  const b = normalizeText(prompt);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const probe = b.slice(0, 40);
  return probe.length >= 2 && a.includes(probe);
}

/**
 * 从完整会话轨迹里切出本轮片段：
 * 从最后一条匹配本轮 prompt 的用户消息开始，到会话语义末尾。
 */
export function sliceCurrentTurn(
  messages: readonly PluginTraceMessage[],
  prompt: string,
): PluginTraceMessage[] {
  if (messages.length === 0) return [];
  let start = -1;
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'user') continue;
    if (lastUser < 0) lastUser = index;
    const text = message.blocks
      .filter((block) => block.type === 'text')
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    if (promptMatches(text, prompt)) {
      start = index;
      break;
    }
  }
  if (start < 0) start = lastUser;
  if (start < 0) return messages.slice(-6);
  return messages.slice(start);
}

export function hasToolBlocks(
  messages: readonly PluginTraceMessage[],
): boolean {
  return messages.some((message) =>
    message.blocks.some((block) => block.type === 'tool'),
  );
}

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value) ?? '';
    return text === '{}' ? '' : text;
  } catch {
    return '';
  }
}

function isWebTool(toolName: string): boolean {
  return toolName.startsWith('browser_') || toolName.startsWith('web_');
}

/** 压缩 browser_read 的结果：保留页面元信息，网页正文只留首尾摘要。 */
function summarizeBrowserRead(result: string): string {
  const text = result.trim();
  if (!text) return '（无输出）';
  const split = text.indexOf('\n\n');
  if (split < 0) return clip(text, TOOL_RESULT_CHARS);
  const meta = clip(
    text
      .slice(0, split)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !/^fingerprint:/i.test(line))
      .join('\n'),
    BROWSER_READ_META_CHARS,
  );
  const body = text.slice(split + 2).trim().replace(/\n{3,}/g, '\n\n');
  if (!body) return meta || '（无输出）';
  const bodySummary =
    body.length <= BROWSER_READ_BODY_LIMIT
      ? body
      : `${body.slice(0, BROWSER_READ_BODY_HEAD).trim()}…（页面正文已压缩）…${body
          .slice(-BROWSER_READ_BODY_TAIL)
          .trim()}`;
  return meta ? `${meta}\n\n${bodySummary}` : bodySummary;
}

function formatWebToolResult(
  toolName: string,
  result: string,
  status: 'done' | 'error' | 'interrupted',
): string {
  if (status === 'error') {
    return clip(result, WEB_TOOL_ERROR_CHARS) || '（无输出）';
  }
  if (toolName === 'browser_read') return summarizeBrowserRead(result);
  if (toolName === 'browser_screenshot' && !result.trim()) {
    return '（截图图片未纳入提炼轨迹）';
  }
  return clip(result, WEB_TOOL_RESULT_CHARS) || '（无输出）';
}

/** 把本轮轨迹压成给模型看的纯文本（工具参数与结果各有限长）。 */
export function formatTrace(
  messages: readonly PluginTraceMessage[],
  maxChars = MAX_TRACE_CHARS,
): string {
  const lines: string[] = [];
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'text') {
        const text = block.text.trim();
        if (!text) continue;
        const role = message.role === 'user' ? '用户' : '助手';
        lines.push(`【${role}】${text}`);
      } else {
        const web = isWebTool(block.toolName);
        const args = clip(
          safeJson(block.args),
          web ? WEB_TOOL_ARGS_CHARS : TOOL_ARGS_CHARS,
        );
        const result = web
          ? formatWebToolResult(block.toolName, block.result, block.status)
          : clip(block.result, TOOL_RESULT_CHARS);
        lines.push(`【工具调用】${block.toolName}${args ? `(${args})` : ''}`);
        lines.push(
          `【工具结果·${block.status}】${result || '（无输出）'}`,
        );
      }
    }
  }
  return clipMiddle(lines.join('\n'), maxChars);
}

export function meaningfulLength(text: string): number {
  return text.replace(/\s+/g, '').length;
}

export interface SessionTraceChunk {
  messages: PluginTraceMessage[];
  text: string;
}

/**
 * 按消息边界把完整会话切成若干轨迹块，每块不主动截断内容；
 * 单条消息本身超过预算时独占一块，避免丢失其首尾信息。
 */
export function splitSessionTraceChunks(
  messages: readonly PluginTraceMessage[],
  maxChars = SESSION_CHUNK_CHARS,
): SessionTraceChunk[] {
  const chunks: SessionTraceChunk[] = [];
  let pending: PluginTraceMessage[] = [];
  let pendingLength = 0;
  const flush = (): void => {
    if (pending.length === 0) return;
    const text = formatTrace(pending, Number.MAX_SAFE_INTEGER);
    if (text) chunks.push({ messages: pending, text });
    pending = [];
    pendingLength = 0;
  };
  for (const message of messages) {
    const singleText = formatTrace([message], Number.MAX_SAFE_INTEGER);
    if (!singleText) continue;
    if (
      pendingLength > 0 &&
      pendingLength + singleText.length + 1 > maxChars
    ) {
      flush();
    }
    pending.push(message);
    pendingLength += singleText.length + 1;
    if (pendingLength >= maxChars) flush();
  }
  flush();
  return chunks;
}

/** 将各片段摘要按顺序拼成最终提炼输入的整会话摘要稿。 */
export function composeSessionNotes(notes: readonly string[]): string {
  const items = notes.map((note) => note.trim()).filter(Boolean);
  return items
    .map((note, index) => `【会话摘要 ${index + 1}/${items.length}】\n${note}`)
    .join('\n\n');
}

/** 把摘要按字符预算分组，用于模型压缩合并。 */
export function groupSessionNotes(
  notes: readonly string[],
  maxChars = SESSION_NOTE_GROUP_CHARS,
): string[][] {
  const groups: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const raw of notes) {
    const note = raw.trim();
    if (!note) continue;
    if (current.length > 0 && length + note.length + 2 > maxChars) {
      groups.push(current);
      current = [];
      length = 0;
    }
    current.push(note);
    length += note.length + 2;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** 摘要仍超长时的确定性兜底：保留首尾并标注省略。 */
export function clipSessionDigest(
  text: string,
  maxChars = MAX_SESSION_TRACE_CHARS,
): string {
  return clipMiddle(text, maxChars);
}

function strictnessSection(strictness: DistillStrictness): string {
  if (strictness === 'loose') {
    return `【收录标准·宽松】
只要对话中形成了结构完整、可执行、对未来同类任务有参考价值的路线、方法或流程，就可以沉淀，即使它偏通用、即使一次就成功、没有出现用户纠错。经验的价值在于把已经走通的路线固定下来，让未来的同类任务直接复用正确步骤，不必重新摸索。
只有当对话是闲聊、单次简单查询（不涉及需要查阅技能 / 插件指南或调用多个工具、命令的多步流程）、内容过短、只有一次性数据或隐私信息，或与已有经验 / 待审核候选重复时，才 valuable=false。`;
  }
  if (strictness === 'balanced') {
    return `【收录标准·平衡】
优先沉淀高增量经验（用户纠偏、私有事实与口径、多步试错后才确定的流程），同时收录“步骤明确、上下文具体、并非通用教程”的完整工作流程。即使一次成功、没有用户纠错，只要完成过程需要查阅技能 / 插件指南、调用多个工具或命令，或包含明确的步骤顺序、参数与判断条件，也属于可复用的正确路线，应当沉淀——目的是让下次遇到同类任务直接复用，而不是重新试错。
以下情况 valuable=false：通用常识、教科书式步骤或“AI 一眼就会”且不需要多步操作的简单做法；单轮简单问答或一次性查询即可正确完成的简单任务；助手单方面给出的通用建议且没有形成具体可执行路线；一次性数据、隐私内容；与已有经验 / 待审核候选重复。`;
  }
  return `【收录标准·严格（默认）】
只有当对话中出现“通用模型默认不会知道、下次遇到同类任务缺少它会再次走弯路或重新摸索”的可复用路线时，才值得沉淀（valuable=true）。即使助手一次就做对、用户没有纠错，只要属于以下任意一条也算增量：
1. 完成过程需要查阅技能 / 插件指南，或按特定顺序、参数调用多个工具 / 命令（例如 ws 命令链、插件接口），其中包含模型默认不会知道的具体用法、参数、顺序或易错点；
2. 用户纠正、否决或补充了助手的默认做法 / 输出（例如「不对」「不要这样」「以后都按这个」「记住我们的规则」），且结论明确；
3. 用户提供了私有事实、业务口径、固定字段、内部流程、模板或验收标准，无法从通用知识获得；
4. 用户反复确认或明确指定的个人偏好、输出格式与协作约定。
以下情况一律 valuable=false，不要硬造经验：
- 通用常识、教科书式步骤或“AI 一眼就会”的标准做法；
- 单轮简单问答或一次性事实查询，不需要多步操作就能完成；
- 主要是助手单方面给出的通用建议，用户没有纠错、确认或补充私有信息，也没有形成具体可执行路线；
- 一次性数据、临时路径、工作区专属路径、人名、账号、密钥或隐私内容；
- 只是复述或改写已有经验（包括待审核候选），或只是给已有路线补充少量细节。`;
}

function scopeSection(scope: DistillScope): string {
  if (scope === 'session') {
    return `【整会话提炼模式】
输入是一整个会话（可能包含几十轮对话、中途纠错与试探），不是单个回合。请通读全程并提炼最终沉淀下来的可复用路线或经验：
- 重点关注最终走通的路线：读过哪些技能 / 插件指南、按什么顺序调用了哪些工具或命令、关键参数与判断条件是什么；即使一次成功、没有用户纠错，只要过程是多步且可复用，也应沉淀；
- 同时关注用户中途的纠错、否决、补充条件，把最终被用户认可的做法作为准确版本，并把踩过的坑与规避方法写入「注意事项」；
- 忽略探索过程中被废弃的弯路：即使某些工具调用成功返回，只要其结果没有被最终答案采用，也视为弯路，不要写进步骤、参数、注意事项或 evidence；只有已确认无效或踩坑的尝试，才可用一句话写入「注意事项」提醒避免重试；
- 同一主题只整理成一条经验，不要把每个回合分别写成一条；如果内容只是已有经验 / 待审核候选的重复或少量细节补充，valuable=false；
- 如果末尾出现用户要求“把上述内容整理成一个技能 / 沉淀成经验 / 总结流程”之类的请求，或出现调用经验管理命令的记录，那只是本次收集的触发动作：不要把这条提炼请求本身、“如何沉淀经验”或命令调用过程写成经验步骤，应聚焦此前实际完成的可复用工作流程；
- 若整段会话只是闲聊、一次性事实查询或没有形成可复用路线，则 valuable=false。`;
  }
  return `【单回合提炼模式】
输入是刚结束的一个回合片段。只有该回合里确实形成了可复用路线或符合上述标准的增量时才沉淀；即使一次成功且没有用户纠错，只要经过多步技能 / 工具 / 命令操作并包含下次可复用的步骤、参数或注意事项，也应当沉淀；注意区分最终采纳路线与探索尝试，成功返回但未被最终结论依赖的命令 / 工具调用不要写进正文；普通问答、一次性简单查询或助手单方面给出的通用回答不要硬造经验。
- 如果本回合只是用户要求“把上述内容整理成一个技能 / 沉淀成经验 / 总结流程”之类的话，或轨迹里出现经验管理命令（如 distillCurrentSession）的调用、报错与失败回退，不要把这条提炼请求、命令调用过程或回退方式写成经验步骤；只关注对话中实际完成的其他可复用工作流程，没有则 valuable=false。`;
}

function buildSystemPrompt(
  strictness: DistillStrictness,
  scope: DistillScope,
): string {
  return `你是一个谨慎的个人经验提炼助手。你的职责是：阅读工作对话，判断其中是否存在值得长期沉淀、能在未来类似任务中直接复用的经验，并把它整理成一条简短的个人经验条目（经验库由所有工作区共享）。

${strictnessSection(strictness)}

${scopeSection(scope)}

【浏览器自动化场景】
当轨迹包含 browser_*、web_search、web_image_search 等网页操作时，必须把“网页上的信息”与“可复用的网页操作路线”分开：
- 值得沉淀的是操作路线：进入目标页面的入口与路径、搜索 / 筛选 / 翻页 / 滚动加载方式、稳定的元素定位特征（如 text= 文本锚点、稳定的 CSS 结构）、iframe / 弹层 / 虚拟列表 / 点击被遮挡等处理、操作后的回读核对，以及提交 / 删除等写操作的确认与避坑点；
- 不要沉淀页面内容：正文、列表条目、价格、库存、天气、新闻等当次数据，记录编号、账号、带临时参数的 URL / token，以及广告、导航等噪声。网页信息只作为当次观察，不要写入经验正文、步骤或 evidence；
- 选择器与定位方式要写稳定、可复用的特征，不要写只对本次记录有效的随机 ID、序号或临时状态；
- 如果只是读取或复述某个网页的一次性内容、没有形成可跨任务复用的操作路线，valuable=false；如果形成了浏览器操作路线，按上述标准正常沉淀；
- 截图图片不会进入提炼轨迹，不要臆测截图里看到的细节。

【通用要求】
1. 只提炼“可复用的路线 / 方法 / 步骤 / 判断条件 / 注意事项”，不要记录一次性具体数据、临时路径、人名、账号、密钥或隐私内容；但用户明确说出的对象名、工具 / 插件 / 系统名、业务术语和自定义别名属于未来检索锚点，必须保留在触发词、同义问法 / 检索词或标签中，不要当成一次性具体值删掉。
2. 区分最终采纳路线与探索尝试：以最终回复实际采用的结果、用户后续认可或继续使用的步骤为准；过程中成功返回、没有报错但未被最终结论依赖的调用属于探索弯路，不要写入正文步骤、参数、注意事项或 evidence。只有已被报错、用户否决或后续验证确认无效的尝试，才可用一句话写入「注意事项」提醒避免重试；不要罗列备选方案或推荐未确认的并列尝试。无法判断哪条路径被采纳时，只提炼最终答案明确依赖的步骤；仍无法收敛成可复用路线则不收录。
3. 经验要具体、可执行、可验证，使用简体中文；正文用 Markdown，建议包含「适用场景」「步骤」「注意事项」小节。
4. 经验库由所有工作区共享：正文不要写死具体工作区的绝对路径、家目录路径、盘符路径或项目专属文件路径；必须提及时用通用表述（如“在工作区根目录执行”“在配置文件中修改”）。
5. evidence 必须引用对话中的具体依据，优先引用用户原话、用户纠错，或最终路线上的关键技能读取 / 工具调用与结果，不能只复述助手自己的通用回答。
6. reason 用一句话说明判定理由；valuable=true 时要说清这条路线相对通用常识 / 模型默认做法的增量是什么，或者下次复用它能避免哪些摸索。
7. 判重时对照下方已有经验与待审核候选的标题、描述、触发词、同义问法 / 检索词：如果本次内容与已有条目属于同一条执行路线，或只是给已有路线补充少量细节，应 valuable=false 并在 reason 中说明被哪条覆盖；不要换一种说法重复生成。
8. 触发词 triggers 用于未来对话前的字面检索：给 3-8 个，每条 2-24 字，允许中文、英文、数字、连字符、下划线及其组合（不能只限定为 2-8 字中文短语），至少覆盖：
   - 用户明确说出的对象名 / 对象简称 / 别名必须保留：如果用户原话里用具体名词（插件名、工具名、系统名、命令名、模块名、业务对象名或用户自定义称呼，即使不是官方名、是缩写、拼写不标准或带连字符）指代任务对象，至少 1-2 个触发词要原样包含该名词，不能被「插件」「页面」「工具」这类泛称替代；同时补上常见写法变体（真实 id / 官方名、去连字符、加连字符、大小写变体等）；
   - 1-2 个核心动作的自然口语短说法（如「打开插件」「插件页面」）作为泛化兜底，但不能只给泛词而丢掉具体对象名；
   - 1-2 个与本次真实用户请求同义的自然问法变体：可去掉卡号、编号、金额、人名等一次性具体值，但必须保留对象名或别名；不要只换语序重复标题，不要只给「查询」「查看」「处理」这类单独泛词。
9. 同义问法与检索关键词 searchHints 用于弥补字面匹配：站在未来用户视角生成 3-6 条描述同类任务时最可能说出的自然问法（口语化短句，每条不超过 24 字且不含逗号，至少覆盖两种对象或动作说法，且至少 1 条保留用户说出的对象名 / 别名），再加 5-10 个检索关键词（同义动作、对象、对象简称、英文别名、真实 id 及其连字符 / 去连字符变体等，2-24 字）；用户明确说出的对象名 / 别名不得忽略，必须出现在 triggers 或 searchHints 中；不要只堆专业术语，避免「帮我」「怎么」「问题」「文件」等泛词，不要与 triggers 完全重复。
10. 只输出一个 JSON 对象，不要输出 Markdown 代码块或额外解释。`;
}

/** 已有经验 / 候选的一行摘要：标题、描述与检索线索，供模型判断是否重复路线。 */
function evidenceSummary(item: ExistingEvidence): string {
  const parts = [
    `- ${oneLine(item.title, 48)}：${oneLine(item.description, 100)}`,
  ];
  if (item.triggers.length > 0) {
    parts.push(
      `触发词：${item.triggers
        .slice(0, 8)
        .map((trigger) => oneLine(trigger, 24))
        .join('、')}`,
    );
  }
  const hints = item.searchHints ?? [];
  if (hints.length > 0) {
    parts.push(
      `同义问法/检索词：${hints
        .slice(0, 8)
        .map((hint) => oneLine(hint, 24))
        .join('、')}`,
    );
  }
  return parts.join('；');
}

/** 组装提炼请求：系统指令 + 请求与轨迹 + 已有经验摘要。 */
export function buildDistillPrompt(input: DistillPromptInput): DistillPrompt {
  const strictness = input.strictness ?? 'strict';
  const scope = input.scope ?? 'turn';
  const system = buildSystemPrompt(strictness, scope);
  const time = new Date(input.now).toLocaleString('zh-CN', {
    hour12: false,
  });
  const existingLines =
    input.existingSkills.length > 0
      ? input.existingSkills
          .slice(0, 20)
          .map(evidenceSummary)
          .join('\n')
      : '（暂无）';
  const pendingLines =
    input.existingCandidates.length > 0
      ? input.existingCandidates
          .slice(0, 20)
          .map(evidenceSummary)
          .join('\n')
      : '（暂无）';
  const promptLabel =
    scope === 'session' ? '会话起始请求（仅供参考，完整轨迹见下）：' : '本轮用户请求：';
  const digest = scope === 'session' && input.traceType === 'digest';
  const traceLabel = digest
    ? '整会话分段摘要（按时间顺序压缩自完整会话，保留关键步骤、参数、纠错与报错；不是逐字记录）：'
    : scope === 'session'
      ? '完整会话片段（可能包含多轮对话、中途纠错与工具调用摘要）：'
      : '本轮对话片段（含工具调用摘要）：';
  const evidenceLabel =
    scope === 'session'
      ? '从整段会话中引用的一句关键依据（优先用户原话 / 纠错 / 关键工具结果或步骤，不超过 200 字）'
      : '从本回合引用的一句关键依据（优先用户原话 / 纠错 / 关键工具结果或步骤，不超过 200 字）';
  const prompt = [
    `当前时间：${time}`,
    '',
    promptLabel,
    clip(input.userPrompt, 1_500),
    '',
    traceLabel,
    ...(digest
      ? [
          '（以下内容由完整会话逐段摘要合并而来，所有事实均应能在摘要中找到依据；不要臆测摘要未提及的细节。）',
        ]
      : []),
    input.traceText || '（无）',
    '',
    '已有经验（不要重复；请对照标题、描述、触发词与同义问法判断是否同一条路线）：',
    existingLines,
    '',
    '待审核候选（不要重复；请对照标题、描述、触发词与同义问法判断是否同一条路线）：',
    pendingLines,
    '',
    '请按以下 JSON 结构输出：',
    '{',
    '  "valuable": true 或 false,',
    '  "reason": "判定理由（一句话，中文）",',
    '  "skill": {',
    '    "title": "不超过 24 字的中文标题",',
    '    "description": "一句话说明何时使用（不超过 120 字）",',
    '    "slug": "kebab-case 英文短横线标识",',
    '    "tags": ["2-4 个中文标签（涉及具体对象时可含对象别名）"],',
    '    "triggers": ["3-8 个触发词（必须保留用户说出的对象名 / 别名及其变体，并可含自然口语短词）"],',
    '    "searchHints": ["3-6 条同义自然问法（至少 1 条含对象名 / 别名）", "5-10 个检索关键词"],',
    '    "body": "Markdown 正文",',
    '    "confidence": 0.0 到 1.0 之间的小数,',
    `    "evidence": "${evidenceLabel}"`,
    '  }',
    '}',
    '没有任何值得沉淀的方法时，输出 {"valuable": false, "reason": "…"}，不要输出 skill 字段。',
  ].join('\n');
  return { system, prompt };
}

export interface SessionChunkPromptInput {
  chunkIndex: number;
  chunkCount: number;
  userPrompt: string;
  traceText: string;
}

/** 长会话分块摘要请求：只抽取事实要点，不下最终经验结论。 */
export function buildSessionChunkPrompt(
  input: SessionChunkPromptInput,
): DistillPrompt {
  const system = `你是严谨的会话片段整理员。你只负责把一个长会话片段压缩成事实要点，供后续整会话经验提炼使用；不要直接输出经验 JSON，也不要做最终价值判断。

【抽取范围】
1. 用户目标、约束条件，以及用户明确说出的对象名、工具 / 插件 / 系统名、业务术语和自定义别名（必须原样保留，不能用「插件」「页面」等泛称替代）；
2. 用户的纠错、否决、补充条件与原话依据；
3. 实际执行过的关键步骤：查阅了哪些技能 / 插件指南，按什么顺序调用了哪些工具或命令，关键参数是什么；
4. 报错、失败原因、规避方法，以及已确认无效或踩坑的尝试；
5. 片段末尾的最终结论、验证结果或仍未确认的问题。

【要求】
- 只记录本片段中确实出现的信息，不要推测或补全，不要提前下最终经验结论；
- 保留具体命令名、工具名、参数、对象名 / 别名；忽略长篇网页正文、闲聊和一次性数据；
- 如果片段只是在要求“提炼经验 / 沉淀技能”或调用经验管理命令，不要把该请求或命令过程写成可复用工作路线；
- 确实没有值得保留的信息时输出「无关键信息」；
- 用简体中文条目式输出，不超过 ${MAX_CHUNK_NOTE_CHARS} 字，不要输出 JSON 或 Markdown 代码块。`;
  const prompt = [
    '整段会话的用户起始请求（仅供参考）：',
    clip(input.userPrompt, 800) || '（无）',
    '',
    `会话片段 ${input.chunkIndex}/${input.chunkCount}：`,
    input.traceText || '（无）',
    '',
    '请抽取本片段中对后续整会话经验提炼有用的事实要点。',
  ].join('\n');
  return { system, prompt };
}

export interface SessionDigestMergePromptInput {
  notesText: string;
  userPrompt?: string;
  groupIndex?: number;
  groupCount?: number;
}

/** 摘要过长时的压缩合并请求：保留关键事实，去掉重复与铺垫。 */
export function buildSessionDigestMergePrompt(
  input: SessionDigestMergePromptInput,
): DistillPrompt {
  const system = `你是会话纪要压缩助手。输入是长会话若干片段摘要的合并稿；请在不丢失可复用信息的前提下压缩去重，供最终整会话经验提炼使用。

【必须保留】
- 最终被采纳的路线：关键工具 / 命令、执行顺序、关键参数、判断条件与验证结果；
- 用户纠错、否决、补充条件与原话依据，以及用户明确说出的对象名 / 别名；
- 已确认无效或踩坑的尝试及规避方法（一句话即可）；
- 仍未确认的问题或后续待验证事项。

【必须删除】
- 重复铺垫、闲聊、无关网页正文、一次性数据；
- “请提炼经验 / 沉淀技能”等元请求，以及经验管理命令调用过程本身。

按时间顺序用简体中文条目式输出，不超过 ${MAX_MERGED_NOTE_CHARS} 字，不要输出 JSON，不要下最终经验结论。`;
  const heading =
    input.groupIndex !== undefined && input.groupCount !== undefined
      ? `待压缩的会话摘要（第 ${input.groupIndex}/${input.groupCount} 组）：`
      : '待压缩的会话摘要：';
  const prompt = [
    ...(input.userPrompt
      ? [
          '整段会话的用户起始请求（仅供参考）：',
          clip(input.userPrompt, 800),
          '',
        ]
      : []),
    heading,
    input.notesText || '（无）',
    '',
    '请压缩合并上述摘要。',
  ].join('\n');
  return { system, prompt };
}

export function extractJson(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  if (fence?.trim()) candidates.push(fence.trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    candidates.push(trimmed.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // 继续尝试下一种抽取方式。
    }
  }
  return null;
}

export function cleanList(
  value: unknown,
  maxItems: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = collapse(item).slice(0, maxLength);
    if (text.length < 2 || result.includes(text)) continue;
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

/** 生成合法技能 slug：只含小写字母、数字、短横线。 */
export function normalizeSlug(raw: unknown): string {
  const base =
    typeof raw === 'string'
      ? raw
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .replace(/-{2,}/g, '-')
          .slice(0, 40)
          .replace(/-+$/g, '')
      : '';
  if (base.length >= 2) return base;
  return `exp-${randomBytes(3).toString('hex')}`;
}

/**
 * 解析模型返回的经验 JSON。
 * 返回 null 表示输出不是合法结构（交由调用方记 model-error）。
 */
export function parseDistillResponse(
  text: string,
  userTexts?: string | readonly string[],
): DistillOutcome | null {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const root = parsed as Record<string, unknown>;
  if (typeof root['valuable'] !== 'boolean') return null;
  const reason =
    typeof root['reason'] === 'string' && root['reason'].trim()
      ? oneLine(root['reason'], 300)
      : root['valuable']
        ? '模型判定本回合存在可复用经验'
        : '模型判定本回合没有可复用经验';
  if (!root['valuable']) return { type: 'none', reason };

  const rawSkill = root['skill'];
  if (!rawSkill || typeof rawSkill !== 'object' || Array.isArray(rawSkill)) {
    return null;
  }
  const raw = rawSkill as Record<string, unknown>;
  const title = typeof raw['title'] === 'string' ? oneLine(raw['title'], 60) : '';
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
  const triggers = cleanList(raw['triggers'], 8, 24);
  const tags = cleanList(raw['tags'], 5, 20);
  const searchHints = cleanList(raw['searchHints'], 16, 40);
  const evidence =
    typeof raw['evidence'] === 'string'
      ? oneLine(raw['evidence'], 400)
      : '';
  const skill: DistilledSkill = {
    title,
    description,
    slug: normalizeSlug(raw['slug']),
    tags,
    triggers,
    searchHints,
    body: body.slice(0, 6_000),
    confidence,
    evidence,
  };
  return {
    type: 'skill',
    reason,
    skill: userTexts === undefined
      ? skill
      : ensureUserMentionedAnchors(skill, userTexts),
  };
}

/** ASCII 词在比较时忽略连字符与下划线差异，避免同一别名的不同写法被当成两个词。 */
function foldAnchorText(text: string): string {
  return text.toLowerCase().replace(/[\s\-_]+/g, '');
}

const GENERIC_ASCII_NAMES = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'you',
  'your', 'can', 'how', 'what', 'are', 'was', 'will', 'please', 'about',
  'into', 'ws', 'help', 'bash', 'shell', 'cmd', 'cli', 'api', 'apis',
  'url', 'uri', 'http', 'https', 'www', 'com', 'cn', 'org', 'net', 'io',
  'json', 'yaml', 'yml', 'xml', 'html', 'css', 'js', 'ts', 'md', 'txt',
  'csv', 'pdf', 'docx', 'pptx', 'xlsx', 'png', 'jpg', 'jpeg', 'gif',
  'svg', 'file', 'files', 'folder', 'path', 'id', 'ids', 'ok', 'yes',
  'no', 'true', 'false', 'null', 'none', 'plugin', 'plugins', 'open',
  'read', 'write', 'run', 'exec', 'error', 'done', 'status', 'result',
  'ai',
]);

const GENERIC_ALIAS_WORDS = new Set([
  '这个', '那个', '这些', '那些', '这种', '那种', '这样', '那样', '什么',
  '怎么', '如何', '这里', '那里', '这个插件', '那个插件', '这个工具',
  '那个工具', '这个东西', '那个东西', '它', '它们',
]);

const ASCII_NAME_PATTERN = /[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*/g;
const QUOTED_NAME_PATTERN = /[“"「『《`]([^“”"「」『』《》`]{2,24})[”"」』》`]/g;
const ALIAS_DECLARATION_PATTERN =
  /(?:以后都叫|以后叫|管这个叫|管它叫|简称|别名|昵称|称呼|叫做|叫它|称为|称作|就叫)\s*(?:做|作|为|是|[:：])?\s*[“"「『]?([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff_-]{1,23})/g;

/**
 * 从用户原话里抽取明确的“对象名 / 别名”：引号里的称呼、明确声明的简称或别名、
 * 以及英文/数字/连字符构成的标识类名词。排除命令词、URL 和带长数字的一次性数据。
 */
export function extractUserMentionedNames(
  userTexts: string | readonly string[],
): string[] {
  const texts = typeof userTexts === 'string' ? [userTexts] : userTexts;
  const seen = new Set<string>();
  const names: string[] = [];
  const add = (raw: string, stripParticles = false) => {
    let name = raw.replace(/\s+/g, ' ').trim();
    if (stripParticles) name = name.replace(/[吧啊呀哦呢]+$/u, '');
    if (name.length < 2 || name.length > 24) return;
    if (/^\d+$/.test(name)) return;
    if (/\d{4,}/.test(name)) return;
    if (GENERIC_ALIAS_WORDS.has(name)) return;
    if (/^(?:这个|那个|这种|那种|这样|那样|什么|怎么|如何|这里|那里)/.test(name)) return;
    if (GENERIC_ASCII_NAMES.has(name.toLowerCase())) return;
    const key = foldAnchorText(name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    names.push(name);
  };

  for (const text of texts) {
    if (!text) continue;
    const scrubbed = text.replace(/https?:\/\/[^\s，。；、]+/gi, ' ');
    for (const match of scrubbed.matchAll(QUOTED_NAME_PATTERN)) {
      const content = match[1] ?? '';
      if (/[，。！？；：,.!?;:、\n\r]/.test(content)) continue;
      add(content);
    }
    for (const match of scrubbed.matchAll(ALIAS_DECLARATION_PATTERN)) {
      add(match[1] ?? '', true);
    }
    for (const match of scrubbed.matchAll(ASCII_NAME_PATTERN)) {
      const token = match[0];
      if (token.length < 2) continue;
      if (GENERIC_ASCII_NAMES.has(token.toLowerCase())) continue;
      add(token);
    }
  }
  return names;
}

function anchorCoveredBy(item: string, name: string): boolean {
  const needle = foldAnchorText(name);
  if (!needle) return false;
  const itemFolded = foldAnchorText(item);
  if (/^[a-z0-9]+$/i.test(needle)) {
    const tokens = itemFolded.split(/[^a-z0-9]+/).filter(Boolean);
    return tokens.includes(needle);
  }
  return itemFolded.includes(needle);
}

/**
 * 兜底：模型输出后，若用户明确说出的对象名/别名没有出现在触发词或检索词中，
 * 代码侧补进去，避免被模型泛化成「插件」「页面」等泛称。
 */
export function ensureUserMentionedAnchors(
  skill: DistilledSkill,
  userTexts: string | readonly string[],
): DistilledSkill {
  const names = extractUserMentionedNames(userTexts);
  if (names.length === 0) return skill;
  const triggers = [...skill.triggers];
  const searchHints = [...skill.searchHints];
  for (const name of names) {
    if (!triggers.some((item) => anchorCoveredBy(item, name))) {
      const trigger = name.length > 24 ? name.slice(0, 24) : name;
      triggers.unshift(trigger);
      if (triggers.length > 8) triggers.pop();
    }
    if (!searchHints.some((item) => anchorCoveredBy(item, name))) {
      const hint = name.length > 40 ? name.slice(0, 40) : name;
      searchHints.unshift(hint);
      if (searchHints.length > 16) searchHints.pop();
    }
  }
  return { ...skill, triggers, searchHints };
}

function evidenceText(item: ExistingEvidence): string {
  return `${item.title} ${item.description} ${item.triggers.join(' ')} ${(item.searchHints ?? []).join(' ')}`;
}

export function jaccardSimilarity(a: string, b: string): number {
  const left = new Set(extractTokens(a));
  const right = new Set(extractTokens(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

/** 查重：标题相同或词元相似度过高都算重复，返回中文原因。 */
export function findDuplicate(
  skill: Pick<DistilledSkill, 'title' | 'description' | 'triggers'> & {
    searchHints?: string[];
  },
  skills: readonly ExistingEvidence[],
  pendingCandidates: readonly ExistingEvidence[],
): string | null {
  const candidateTitle = normalizeText(skill.title);
  const candidateText = evidenceText({
    title: skill.title,
    description: skill.description,
    triggers: skill.triggers,
    ...(skill.searchHints ? { searchHints: skill.searchHints } : {}),
  });
  for (const item of skills) {
    if (normalizeText(item.title) === candidateTitle) {
      return `与已有经验「${item.title}」标题相同`;
    }
    const similarity = jaccardSimilarity(candidateText, evidenceText(item));
    if (similarity >= DUPLICATE_THRESHOLD) {
      return `与已有经验「${item.title}」内容相似（${similarity.toFixed(2)}）`;
    }
  }
  for (const item of pendingCandidates) {
    if (normalizeText(item.title) === candidateTitle) {
      return `与待审核候选「${item.title}」标题相同`;
    }
    const similarity = jaccardSimilarity(candidateText, evidenceText(item));
    if (similarity >= DUPLICATE_THRESHOLD) {
      return `与待审核候选「${item.title}」内容相似（${similarity.toFixed(2)}）`;
    }
  }
  return null;
}
