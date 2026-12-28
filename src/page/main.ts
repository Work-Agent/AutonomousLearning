/**
 * 知鉴（个人经验库）页面：左侧菜单按功能模块切换，每次只渲染当前模块。
 *
 * - 概览：经验闭环流程、统计卡片与模块入口；
 * - 待审核候选：批准 / 删除 / 手动编辑，可从整个会话提炼；
 * - 已沉淀经验：启用 / 停用 / 删除 / 手动编辑、查看正文与使用统计；
 * - 经验注入记录：每条经验的四路打分拆解、阈值对比、语义复核、注入与否及依据，
 *   并支持对已注入经验标记「有用 / 不该匹配（仅屏蔽该话术）/ 内容不准（标记待优化、暂停注入并触发修订候选）」形成反馈闭环；
 *   启用经验均为 SKILL 模式时不产生新注入记录，历史记录只读；仅对生效为触发词模式的注入记录显示反馈入口；
 * - 经验生成记录：每轮对话结束后片段收集的结果；
 * - 设置：分为「提炼设置」「匹配设置」「日志」三个独立块；提炼块包含提炼档位（严格 / 平衡 / 宽松 / 关闭），
 *   匹配块包含主设置匹配方式（触发词模式 / SKILL 模式）及阈值、每轮上限、语义复核、注入正文长度；
 *   主设置为 SKILL 模式时触发词选项变暗禁用但保留显示；单条经验可在「已沉淀经验」卡片上单独设置匹配方式；
 *   日志块显示日志目录与最近日志文件，并提供打开日志文件夹的入口。
 *
 * 所有来自模型与会话的文本都通过 textContent 渲染，不拼接 HTML。
 */

import '@work-studio/sdk/global';
import {
  findFixedPathWarnings,
  formatFixedPathSamples,
  formatFixedPathWarning,
} from '../shared/fixed-path.ts';
import {
  DEFAULT_SETTINGS,
  DISTILL_LEVEL_VALUES,
  MATCH_MODE_VALUES,
  type Candidate,
  type CollectionFilter,
  type CollectionOutcome,
  type CollectionRecord,
  type ConsideredSkill,
  type DecisionFilter,
  type DistillLevel,
  type DistillSessionResult,
  type EditableSkillContent,
  type ExperienceExportResult,
  type ExperienceImportPreview,
  type ExperienceImportPreviewSkill,
  type ExperienceImportResult,
  type FeedbackVerdict,
  type HistoryKind,
  type HistoryPage,
  type ImportConflictStrategy,
  type LearnedSkill,
  type LibraryChangeEvent,
  type LibrarySettings,
  type LibraryState,
  type LogInfo,
  type MatchMode,
  type RecallDecision,
  type ReviseSkillResult,
  type SessionOption,
  type SkillMatchMode,
} from '../shared/types.ts';
import { effectiveSkillMatchMode } from '../shared/skillMode.ts';
import {
  PACKAGE_SKILL_LIMITS,
  suggestPackageFileName,
} from '../shared/package.ts';
import {
  formatFileSize,
  isMarkdownFileName,
  MARKDOWN_EXPERIENCE_MAX_BYTES,
  MARKDOWN_EXPERIENCE_MAX_CHARS,
} from '../shared/markdown.ts';
import {
  EXCELLENT_MIN_INJECTIONS,
  EXCELLENT_MIN_USEFUL_PERCENT,
  isExcellentSkill,
  skillUsefulRate,
} from '../shared/quality.ts';
import './style.css';

/**
 * 每次打开页面随机雷达扫描中心：限定在内容区中下部并略偏向左右两侧，
 * 避免总落在同一位置或正中显得规整；--radar-x / --radar-y 由 .bg-fx::before 读取。
 */
function randomizeRadarCenter(): void {
  const left = 22 + Math.random() * 62;
  const top = 54 + Math.random() * 28;
  const root = document.documentElement.style;
  root.setProperty('--radar-x', `${left.toFixed(1)}%`);
  root.setProperty('--radar-y', `${top.toFixed(1)}%`);
}

randomizeRadarCenter();

const PLUGIN_ID = 'autonomous-learning';
const DECISION_PREVIEW_LIMIT = 6;
const COLLECTION_PREVIEW_LIMIT = 20;
const VIEW_STORAGE_KEY = 'autonomous-learning:view';
/** 全部删除确认态使用的独立键，避免与单条记录 id 冲突。 */
const BULK_DELETE_DECISIONS_KEY = '__delete_all_decisions__';
const BULK_DELETE_COLLECTIONS_KEY = '__delete_all_collections__';
const CLEAR_PROCESSED_CANDIDATES_KEY = '__clear_processed_candidates__';
const IMPORT_PREVIEW_KEY = 'import:preview';
const IMPORT_EXECUTE_KEY = 'import:execute';
const EXPORT_ALL_KEY = 'export:all';
/** 历史记录分页大小，与引擎首屏返回的最近条数保持一致。 */
const HISTORY_PAGE_SIZE: Record<HistoryKind, number> = {
  decisions: 100,
  collections: 100,
  processedCandidates: 50,
};

/**
 * 提炼档位：
 * - strict（默认）：只收用户纠偏、私有口径、多轮试错后才确定的流程与明确偏好；通用常识与一眼就会的单一流程不收。
 * - balanced：优先高增量经验，也收录步骤明确、上下文具体的完整流程；仍排除 AI 一眼就会的通用做法。
 * - loose：只要形成可执行、对未来同类任务有参考价值的方法就收录，仅排除闲聊、过短、隐私与重复内容。
 * - off：回合结束后不自动读取轨迹、不调用模型、不写入经验生成记录；仍可从整会话手动提炼，提示词按 strict 标准。
 */
const DISTILL_LEVEL_OPTIONS: Array<{
  value: DistillLevel;
  label: string;
  shortLabel: string;
  hint: string;
}> = [
  {
    value: 'strict',
    label: '严格',
    shortLabel: '严格',
    hint: '只收高价值、可复用的方法（默认）。',
  },
  {
    value: 'balanced',
    label: '平衡',
    shortLabel: '平衡',
    hint: '兼顾明确流程与通用方法。',
  },
  {
    value: 'loose',
    label: '宽松',
    shortLabel: '宽松',
    hint: '尽量收录可执行的方法。',
  },
  {
    value: 'off',
    label: '关闭',
    shortLabel: '关闭',
    hint: '不会自动提炼，仍可手动选择会话进行提炼，针对性更强',
  },
];

/**
 * 语义复核：本地确定性打分有候选达到阈值且未超出每轮上限后，才把候选合并为一次宿主模型请求逐条确认是否适用；
 * 无候选不调用模型，不适用、调用失败或输出无法解析时不注入。关闭后仅按本地打分与阈值决定是否注入。
 */
const SEMANTIC_GATE_OPTIONS: Array<{
  value: boolean;
  label: string;
  hint: string;
}> = [
  {
    value: true,
    label: '开启',
    hint: '候选过线后由模型确认是否适用。',
  },
  {
    value: false,
    label: '关闭',
    hint: '只按本地打分和阈值注入。',
  },
];

/**
 * 主设置的经验匹配方式（互斥），未单独设置匹配方式的经验跟随主设置：
 * - inject（默认）：每轮按触发词等本地信号打分并经语义复核后注入上下文；
 * - skill-list：已启用经验作为运行时技能进入宿主 SKILL 列表，由 AI 每轮按名称与描述自主匹配并读取正文。
 */
const MATCH_MODE_OPTIONS: Array<{
  value: MatchMode;
  label: string;
  hint: string;
}> = [
  {
    value: 'inject',
    label: '触发词模式',
    hint: '按触发词等信号检索，过线后由模型复核再注入；单条经验可在「已沉淀经验」中单独设置匹配方式。',
  },
  {
    value: 'skill-list',
    label: 'SKILL 模式',
    hint: '已启用经验进入宿主 SKILL 列表，AI 按描述自主匹配并读取；下方触发词选项不生效。',
  },
];

/** 单条经验的匹配方式选项（经验卡片上的三段选择器）。 */
const SKILL_MATCH_MODE_OPTIONS: Array<{
  value: SkillMatchMode;
  label: string;
}> = [
  { value: 'inherit', label: '跟随主设置' },
  { value: 'skill-list', label: 'SKILL 模式' },
  { value: 'inject', label: '触发词模式' },
];

function effectiveModeLabel(mode: MatchMode): string {
  return MATCH_MODE_OPTIONS.find((item) => item.value === mode)?.label ?? mode;
}

function skillMatchModeLabel(mode: SkillMatchMode): string {
  return mode === 'inherit' ? '跟随主设置' : effectiveModeLabel(mode);
}

/** 单独设置了匹配方式（非跟随主设置）的经验条数。 */
function overrideSkillCount(current: LibraryState): number {
  return current.skills.filter((skill) => skill.matchMode !== 'inherit').length;
}

/** 当前启用且未待优化的经验是否全部生效为 SKILL 模式（没有任何触发词模式经验）。 */
function onlySkillListActive(current: LibraryState): boolean {
  const active = current.skills.filter(
    (skill) => skill.enabled && !skill.needsOptimization,
  );
  return (
    active.length > 0 &&
    active.every(
      (skill) =>
        effectiveSkillMatchMode(skill, current.settings.matchMode) ===
        'skill-list',
    )
  );
}

type ViewId =
  | 'overview'
  | 'candidates'
  | 'skills'
  | 'decisions'
  | 'collections'
  | 'settings';

const VIEW_IDS: readonly ViewId[] = [
  'overview',
  'candidates',
  'skills',
  'decisions',
  'collections',
  'settings',
];

let workspaceId: string | null = null;
let state: LibraryState | null = null;
let loading = true;
let loadError = '';
let refreshing = false;
let refreshTimer: number | null = null;
let loadSeq = 0;
let activeView: ViewId = 'overview';
/** 切页进入动效的清理计时器，避免类名残留导致后续刷新重复播放。 */
let viewEnterTimer: number | null = null;
let hasRenderedContent = false;
let decisionsExpanded = false;
let collectionsExpanded = false;
/** 经验注入记录筛选：按注入结果筛选 + 用户请求包含搜索。 */
let decisionFilter: DecisionFilter = 'all';
let decisionQuery = '';
let decisionSearchTimer: number | null = null;
let decisionComposing = false;
/** 筛选或搜索生效时从服务端分页查询的结果；条件为空时沿用首屏最近记录与 olderDecisions。 */
let decisionSearchItems: RecallDecision[] = [];
let decisionSearchTotal = 0;
let decisionSearchLoading = false;
let decisionSearchError = '';
let decisionSearchSeq = 0;
/** 经验生成记录筛选：按生成结果分组筛选 + 用户请求包含搜索。 */
let collectionFilter: CollectionFilter = 'all';
let collectionQuery = '';
let collectionSearchTimer: number | null = null;
let collectionComposing = false;
/** 筛选或搜索生效时从服务端分页查询的结果；条件为空时沿用首屏最近记录与 olderCollections。 */
let collectionSearchItems: CollectionRecord[] = [];
let collectionSearchTotal = 0;
let collectionSearchLoading = false;
let collectionSearchError = '';
let collectionSearchSeq = 0;
/** 通过 history 命令分页加载的更早记录，与首屏最近记录合并去重后渲染。 */
let olderDecisions: RecallDecision[] = [];
let olderCollections: CollectionRecord[] = [];
let olderProcessed: Candidate[] = [];
const historyLoading = new Set<HistoryKind>();
let settingsDraft: LibrarySettings | null = null;
/** 设置保存中：提升到模块级，避免后台状态刷新触发重绘后丢失禁用状态。 */
let settingsSaving = false;
let confirmDeleteId: string | null = null;
/** 已提示过固定路径风险的候选；再次点击批准才真正提交。 */
const approveWarned = new Set<string>();
let confirmDeleteTimer: number | null = null;
let sessionPanelOpen = false;
let sessionsLoading = false;
let sessionsError = '';
let sessionOptions: SessionOption[] | null = null;
let selectedSessionId: string | null = null;
let sessionListScrollTop = 0;
let sessionDistilling = false;
let editDraft: EditDraft | null = null;
let editSaving = false;
let editError = '';
/** 自定义经验弹窗的空白草稿；为空表示弹窗未打开。 */
let customDraft: EditableDraft | null = null;
let customSaving = false;
let customError = '';
/** 自定义经验弹窗的 Markdown 解析状态：解析中、解析文件名与错误/完成文件名。 */
let customParsing = false;
let customParsingFile = '';
let customParseError = '';
let customParsedFile = '';
interface ImportPanelState {
  token: string;
  fileName: string;
  preview: ExperienceImportPreview;
}
let importPanel: ImportPanelState | null = null;
let importError = '';
let importStrategy: ImportConflictStrategy = 'skip';
/** 设置页日志块数据：进入设置页时按需读取，不参与经验库状态刷新。 */
let logInfo: LogInfo | null = null;
let logInfoError = '';
let logInfoLoading = false;
let logInfoSeq = 0;
let openingLogFolder = false;
/** 当前设置页日志块的局部刷新回调；离开设置页后置空。 */
let syncLogPanel: (() => void) | null = null;
const busy = new Set<string>();
const openDetails = new Set<string>();

interface EditableDraft {
  title: string;
  description: string;
  triggersText: string;
  searchHintsText: string;
  tagsText: string;
  body: string;
}

interface EditDraft extends EditableDraft {
  kind: 'candidate' | 'skill';
  id: string;
}

type ToastKind = 'ok' | 'error' | 'info';
type Theme = 'light' | 'dark';

interface ElOptions {
  class?: string;
  text?: string;
  title?: string;
  type?: string;
  attrs?: Record<string, string | number | boolean | null | undefined>;
}

type Child = Node | string | null | undefined | false;

// ─── DOM 小工具 ──────────────────────────────────────────────────────

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElOptions = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  if (options.title !== undefined) node.title = options.title;
  if (options.type) node.setAttribute('type', options.type);
  for (const [key, value] of Object.entries(options.attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function button(
  label: string,
  className: string,
  onClick: (event: MouseEvent) => void,
  options: { title?: string; disabled?: boolean } = {},
): HTMLButtonElement {
  const node = h('button', {
    class: className,
    text: label,
    type: 'button',
    ...(options.title ? { title: options.title } : {}),
  });
  if (options.disabled) node.disabled = true;
  node.addEventListener('click', onClick);
  return node;
}

function detailsBlock(key: string, summary: string, content: Node): HTMLDetailsElement {
  const details = h(
    'details',
    { class: 'details' },
    h('summary', { text: summary }),
    h('div', { class: 'details-body' }, content),
  );
  if (openDetails.has(key)) details.open = true;
  details.addEventListener('toggle', () => {
    if (details.open) openDetails.add(key);
    else openDetails.delete(key);
  });
  return details;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortId(id: string): string {
  if (!id) return '—';
  return id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 经验正文字数：不计空格、换行与制表符，与提炼片段的长度统计口径一致。 */
function bodyCharCount(text: string): number {
  return text.replace(/\s+/g, '').length;
}

function formatTime(timestamp: number): string {
  if (!timestamp) return '—';
  const date = new Date(timestamp);
  const now = new Date();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) return `今天 ${time}`;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (date.getFullYear() === now.getFullYear()) {
    return `${month}月${day}日 ${time}`;
  }
  return `${date.getFullYear()}-${pad2(month)}-${pad2(day)} ${time}`;
}

/** 提示框展示时长：基础 4 秒，每 20 字增加 1 秒，最长 15 秒，避免长文案看不完。 */
const TOAST_BASE_MS = 4_000;
const TOAST_PER_20_CHARS_MS = 1_000;
const TOAST_MAX_MS = 15_000;

function toastDuration(message: string): number {
  return Math.min(
    TOAST_MAX_MS,
    TOAST_BASE_MS + Math.ceil(message.length / 20) * TOAST_PER_20_CHARS_MS,
  );
}

function showToast(message: string, kind: ToastKind = 'ok'): void {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const node = h('div', {
    class: `toast toast-${kind}`,
    text: message,
    title: '悬停暂停，点击关闭',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  root.append(node);

  let remaining = toastDuration(message);
  let startedAt = Date.now();
  let timer: number | null = null;
  let closing = false;

  const dismiss = (): void => {
    if (closing) return;
    closing = true;
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    node.classList.add('toast-out');
    window.setTimeout(() => node.remove(), 240);
  };
  const schedule = (): void => {
    if (closing) return;
    startedAt = Date.now();
    timer = window.setTimeout(dismiss, remaining);
  };

  // 悬停时暂停倒计时，移出后按剩余时间继续；点击立即关闭。
  node.addEventListener('mouseenter', () => {
    if (closing || timer === null) return;
    window.clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - startedAt));
  });
  node.addEventListener('mouseleave', () => {
    if (closing || timer !== null) return;
    schedule();
  });
  node.addEventListener('click', dismiss);
  schedule();
}

// ─── 主题与宿主桥 ────────────────────────────────────────────────────

function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function themeOf(data: unknown): Theme | null {
  if (!data || typeof data !== 'object') return null;
  const record = data as { theme?: unknown; effectiveTheme?: unknown };
  const value = record.theme ?? record.effectiveTheme;
  return value === 'dark' || value === 'light' ? value : null;
}

async function callCommand<T>(
  action: string,
  input: Record<string, unknown>,
): Promise<T> {
  const bridge = window.workStudio;
  if (!bridge) throw new Error('宿主页面桥不可用');
  const result = await bridge.command<T>(PLUGIN_ID, PLUGIN_ID, action, input);
  if (!result.ok) throw new Error(result.error.message || '命令执行失败');
  return result.data;
}

async function saveSettingsPatch(patch: LibrarySettings): Promise<void> {
  const bridge = window.workStudio;
  if (!bridge) throw new Error('宿主页面桥不可用');
  const result = await bridge.command(PLUGIN_ID, 'settings', 'set', patch);
  if (!result.ok) throw new Error(result.error.message || '保存设置失败');
}

// ─── 状态加载与操作 ──────────────────────────────────────────────────

/** 应用最新状态；首屏最近列表的边界变化时清空已分页加载的更早记录，避免分页偏移错位。 */
function applyState(next: LibraryState): void {
  const prev = state;
  state = next;
  loadError = '';
  if (!prev || prev.workspaceId !== next.workspaceId) {
    olderDecisions = [];
    olderCollections = [];
    olderProcessed = [];
    // 切换工作区时清空只属于当前页面的记录筛选条件。
    if (prev && prev.workspaceId !== next.workspaceId) {
      resetDecisionFilter();
      resetCollectionFilter();
      if (!customSaving) {
        customDraft = null;
        customError = '';
        resetCustomParseState();
      }
    }
    return;
  }
  const firstDecision = (value: LibraryState) =>
    value.decisions[0]?.id ?? '';
  if (firstDecision(prev) !== firstDecision(next)) olderDecisions = [];
  const firstCollection = (value: LibraryState) =>
    value.collections[0]?.id ?? '';
  if (firstCollection(prev) !== firstCollection(next)) olderCollections = [];
  const firstProcessed = (value: LibraryState) =>
    value.candidates.find((item) => item.status !== 'pending')?.id ?? '';
  if (firstProcessed(prev) !== firstProcessed(next)) olderProcessed = [];
  // 状态刷新（删除记录、新注入事件）后同步重查，避免筛选结果停留在旧数据。
  if (decisionFilterActive()) void queryDecisionSearch({ reset: true });
  if (collectionFilterActive()) void queryCollectionSearch({ reset: true });
}

/** 合并首屏最近记录与已分页加载的更早记录，按 id 去重并保持时间倒序。 */
function mergeOlder<T extends { id: string }>(
  recent: readonly T[],
  older: readonly T[],
): T[] {
  const seen = new Set(recent.map((item) => item.id));
  const merged = [...recent];
  for (const item of older) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

function appendOlder<T extends { id: string }>(
  target: T[],
  recent: readonly T[],
  items: readonly T[],
): void {
  const seen = new Set<string>([
    ...recent.map((item) => item.id),
    ...target.map((item) => item.id),
  ]);
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    target.push(item);
  }
}

// ─── 经验注入记录筛选与搜索 ──────────────────────────────────────────

function decisionFilterActive(): boolean {
  return decisionFilter !== 'all' || decisionQuery.trim().length > 0;
}

/** 重置经验注入记录的筛选与搜索状态，取消尚未触发的防抖查询与在途结果。 */
function resetDecisionFilter(): void {
  if (decisionSearchTimer !== null) {
    window.clearTimeout(decisionSearchTimer);
    decisionSearchTimer = null;
  }
  decisionFilter = 'all';
  decisionQuery = '';
  decisionComposing = false;
  decisionSearchSeq += 1;
  decisionSearchItems = [];
  decisionSearchTotal = 0;
  decisionSearchLoading = false;
  decisionSearchError = '';
  decisionsExpanded = false;
}

/**
 * 按当前筛选与搜索条件向服务端分页查询经验注入记录。
 * reset 为 true 时从第一页重查，否则追加下一页；结果通过局部刷新更新，
 * 不重建搜索框，避免输入过程中丢失焦点或中断中文输入法组合。
 */
async function queryDecisionSearch(options: { reset: boolean }): Promise<void> {
  if (!workspaceId) return;
  if (!decisionFilterActive()) {
    decisionSearchSeq += 1;
    decisionSearchItems = [];
    decisionSearchTotal = 0;
    decisionSearchLoading = false;
    decisionSearchError = '';
    refreshDecisionResults();
    return;
  }
  const seq = ++decisionSearchSeq;
  const filter = decisionFilter;
  const query = decisionQuery.trim();
  const offset = options.reset ? 0 : decisionSearchItems.length;
  decisionSearchError = '';
  decisionSearchLoading = true;
  if (options.reset) {
    decisionSearchItems = [];
    decisionSearchTotal = 0;
  }
  refreshDecisionResults();
  try {
    const page = await callCommand<HistoryPage<RecallDecision>>('history', {
      workspaceId,
      kind: 'decisions',
      offset,
      limit: HISTORY_PAGE_SIZE.decisions,
      decisionFilter: filter,
      query,
    });
    if (seq !== decisionSearchSeq) return;
    if (options.reset) decisionSearchItems = [...page.items];
    else appendOlder(decisionSearchItems, [], page.items);
    decisionSearchTotal = page.total;
  } catch (error) {
    if (seq !== decisionSearchSeq) return;
    decisionSearchError = errorMessage(error);
  } finally {
    if (seq === decisionSearchSeq) {
      decisionSearchLoading = false;
      refreshDecisionResults();
    }
  }
}

/** 输入防抖：停止输入约 220ms 后再查询，减少中间态请求。 */
function scheduleDecisionSearch(): void {
  if (decisionSearchTimer !== null) window.clearTimeout(decisionSearchTimer);
  decisionSearchTimer = window.setTimeout(() => {
    decisionSearchTimer = null;
    decisionsExpanded = false;
    void queryDecisionSearch({ reset: true });
  }, 220);
}

function onDecisionFilterChange(next: DecisionFilter): void {
  if (decisionFilter === next) return;
  if (decisionSearchTimer !== null) {
    window.clearTimeout(decisionSearchTimer);
    decisionSearchTimer = null;
  }
  decisionFilter = next;
  decisionsExpanded = false;
  void queryDecisionSearch({ reset: true });
}

// ─── 经验生成记录筛选与搜索 ──────────────────────────────────────────

function collectionFilterActive(): boolean {
  return collectionFilter !== 'all' || collectionQuery.trim().length > 0;
}

/** 重置经验生成记录的筛选与搜索状态，取消尚未触发的防抖查询与在途结果。 */
function resetCollectionFilter(): void {
  if (collectionSearchTimer !== null) {
    window.clearTimeout(collectionSearchTimer);
    collectionSearchTimer = null;
  }
  collectionFilter = 'all';
  collectionQuery = '';
  collectionComposing = false;
  collectionSearchSeq += 1;
  collectionSearchItems = [];
  collectionSearchTotal = 0;
  collectionSearchLoading = false;
  collectionSearchError = '';
  collectionsExpanded = false;
}

/**
 * 按当前筛选与搜索条件向服务端分页查询经验生成记录。
 * reset 为 true 时从第一页重查，否则追加下一页；结果通过局部刷新更新，
 * 不重建搜索框，避免输入过程中丢失焦点或中断中文输入法组合。
 */
async function queryCollectionSearch(options: {
  reset: boolean;
}): Promise<void> {
  if (!workspaceId) return;
  if (!collectionFilterActive()) {
    collectionSearchSeq += 1;
    collectionSearchItems = [];
    collectionSearchTotal = 0;
    collectionSearchLoading = false;
    collectionSearchError = '';
    refreshCollectionResults();
    return;
  }
  const seq = ++collectionSearchSeq;
  const filter = collectionFilter;
  const query = collectionQuery.trim();
  const offset = options.reset ? 0 : collectionSearchItems.length;
  collectionSearchError = '';
  collectionSearchLoading = true;
  if (options.reset) {
    collectionSearchItems = [];
    collectionSearchTotal = 0;
  }
  refreshCollectionResults();
  try {
    const page = await callCommand<HistoryPage<CollectionRecord>>('history', {
      workspaceId,
      kind: 'collections',
      offset,
      limit: HISTORY_PAGE_SIZE.collections,
      collectionFilter: filter,
      query,
    });
    if (seq !== collectionSearchSeq) return;
    if (options.reset) collectionSearchItems = [...page.items];
    else appendOlder(collectionSearchItems, [], page.items);
    collectionSearchTotal = page.total;
  } catch (error) {
    if (seq !== collectionSearchSeq) return;
    collectionSearchError = errorMessage(error);
  } finally {
    if (seq === collectionSearchSeq) {
      collectionSearchLoading = false;
      refreshCollectionResults();
    }
  }
}

/** 输入防抖：停止输入约 220ms 后再查询，减少中间态请求。 */
function scheduleCollectionSearch(): void {
  if (collectionSearchTimer !== null) window.clearTimeout(collectionSearchTimer);
  collectionSearchTimer = window.setTimeout(() => {
    collectionSearchTimer = null;
    collectionsExpanded = false;
    void queryCollectionSearch({ reset: true });
  }, 220);
}

function onCollectionFilterChange(next: CollectionFilter): void {
  if (collectionFilter === next) return;
  if (collectionSearchTimer !== null) {
    window.clearTimeout(collectionSearchTimer);
    collectionSearchTimer = null;
  }
  collectionFilter = next;
  collectionsExpanded = false;
  void queryCollectionSearch({ reset: true });
}

async function loadMoreHistory(kind: HistoryKind): Promise<void> {
  if (!workspaceId || !state || historyLoading.has(kind)) return;
  const current = state;
  let loadedCount = 0;
  if (kind === 'decisions') {
    loadedCount = mergeOlder(current.decisions, olderDecisions).length;
  } else if (kind === 'collections') {
    loadedCount = mergeOlder(current.collections, olderCollections).length;
  } else {
    loadedCount = mergeOlder(
      current.candidates.filter((item) => item.status !== 'pending'),
      olderProcessed,
    ).length;
  }
  historyLoading.add(kind);
  render();
  try {
    const page = await callCommand<
      HistoryPage<RecallDecision | CollectionRecord | Candidate>
    >('history', {
      workspaceId,
      kind,
      offset: loadedCount,
      limit: HISTORY_PAGE_SIZE[kind],
    });
    const latest = state ?? current;
    if (kind === 'decisions') {
      appendOlder(
        olderDecisions,
        latest.decisions,
        page.items as RecallDecision[],
      );
    } else if (kind === 'collections') {
      appendOlder(
        olderCollections,
        latest.collections,
        page.items as CollectionRecord[],
      );
    } else {
      appendOlder(
        olderProcessed,
        latest.candidates.filter((item) => item.status !== 'pending'),
        page.items as Candidate[],
      );
    }
    if (page.items.length === 0) showToast('没有更早的记录了', 'info');
  } catch (error) {
    showToast(`加载更早记录失败：${errorMessage(error)}`, 'error');
  } finally {
    historyLoading.delete(kind);
    render();
  }
}

async function loadState(
  options: { silent?: boolean; open?: boolean } = {},
): Promise<void> {
  if (!workspaceId) {
    loading = false;
    render();
    return;
  }
  const seq = ++loadSeq;
  if (!options.silent) loading = true;
  try {
    const next = await callCommand<LibraryState>(
      'state',
      options.open ? { workspaceId, open: true } : { workspaceId },
    );
    if (seq !== loadSeq) return;
    applyState(next);
  } catch (error) {
    if (seq !== loadSeq) return;
    if (options.silent) showToast(`同步失败：${errorMessage(error)}`, 'error');
    else loadError = errorMessage(error);
  } finally {
    if (seq === loadSeq) {
      loading = false;
      render();
    }
  }
}

function scheduleReload(): void {
  if (refreshTimer !== null) window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    refreshTimer = null;
    void loadState({ silent: true });
  }, 150);
}

async function runAction(
  key: string,
  action: () => Promise<LibraryState>,
  successMessage?: string,
): Promise<void> {
  if (busy.has(key)) return;
  busy.add(key);
  render();
  try {
    const next = await action();
    applyState(next);
    if (successMessage) showToast(successMessage, 'ok');
  } catch (error) {
    showToast(errorMessage(error), 'error');
  } finally {
    busy.delete(key);
    render();
  }
}

function candidateFixedPathWarnings(
  candidate: Candidate,
): ReturnType<typeof findFixedPathWarnings> {
  return findFixedPathWarnings([
    candidate.title,
    candidate.description,
    candidate.body,
  ]);
}

function onApprove(candidate: Candidate): void {
  if (!workspaceId) return;
  const warnings = candidateFixedPathWarnings(candidate);
  if (warnings.length > 0 && !approveWarned.has(candidate.id)) {
    approveWarned.add(candidate.id);
    showToast(
      `检测到疑似固定路径（${formatFixedPathSamples(warnings)}），请确认在其他工作区仍有效；再次点击可继续批准`,
      'info',
    );
    render();
    return;
  }
  approveWarned.delete(candidate.id);
  void runAction(
    `approve:${candidate.id}`,
    () =>
      callCommand<LibraryState>('approve', {
        workspaceId,
        candidateId: candidate.id,
      }),
    candidate.type === 'revision'
      ? `已应用修订「${candidate.title}」，原经验已原地更新并保留历史版本`
      : `已批准「${candidate.title}」，已加入全局经验库并对所有工作区可用`,
  );
}

function onReject(candidate: Candidate): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(`reject:${candidate.id}`)) return;
  approveWarned.delete(candidate.id);
  void runAction(
    `reject:${candidate.id}`,
    () =>
      callCommand<LibraryState>('reject', {
        workspaceId,
        candidateId: candidate.id,
      }),
    candidate.type === 'revision'
      ? `已删除修订「${candidate.title}」，原经验已恢复注入`
      : `已删除候选「${candidate.title}」`,
  );
}

function onDismissOptimization(skill: LearnedSkill): void {
  if (!workspaceId) return;
  void runAction(
    `dismissOptimization:${skill.id}`,
    () =>
      callCommand<LibraryState>('dismissOptimization', {
        workspaceId,
        skillId: skill.id,
      }),
    skill.enabled
      ? `已恢复「${skill.title}」的注入，未修改经验内容`
      : `已清除「${skill.title}」的待优化标记，未修改经验内容`,
  );
}

function onToggleSkill(skill: LearnedSkill): void {
  if (!workspaceId) return;
  const enabled = !skill.enabled;
  void runAction(
    `toggle:${skill.id}`,
    () =>
      callCommand<LibraryState>('toggleSkill', {
        workspaceId,
        skillId: skill.id,
        enabled,
      }),
    enabled
      ? `已启用「${skill.title}」，下一轮会话开始参与检索`
      : `已停用「${skill.title}」`,
  );
}

function onSetSkillMatchMode(
  skill: LearnedSkill,
  matchMode: SkillMatchMode,
): void {
  if (!workspaceId || skill.matchMode === matchMode) return;
  const label = skillMatchModeLabel(matchMode);
  void runAction(
    `mode:${skill.id}`,
    () =>
      callCommand<LibraryState>('setSkillMatchMode', {
        workspaceId,
        skillId: skill.id,
        matchMode,
      }),
    matchMode === 'inherit'
      ? `「${skill.title}」的匹配方式已改为跟随主设置`
      : `「${skill.title}」的匹配方式已设为「${label}」`,
  );
}

/** 两次点击确认删除：首次点击进入确认态并 3.5 秒后自动取消；再次点击返回 true。 */
function consumeDeleteConfirm(id: string): boolean {
  if (confirmDeleteId !== id) {
    confirmDeleteId = id;
    if (confirmDeleteTimer !== null) window.clearTimeout(confirmDeleteTimer);
    confirmDeleteTimer = window.setTimeout(() => {
      confirmDeleteId = null;
      confirmDeleteTimer = null;
      render();
    }, 3500);
    render();
    return false;
  }
  confirmDeleteId = null;
  if (confirmDeleteTimer !== null) {
    window.clearTimeout(confirmDeleteTimer);
    confirmDeleteTimer = null;
  }
  return true;
}

function onDeleteSkill(skill: LearnedSkill): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(skill.id)) return;
  void runAction(
    `delete:${skill.id}`,
    () =>
      callCommand<LibraryState>('deleteSkill', {
        workspaceId,
        skillId: skill.id,
      }),
    `已删除「${skill.title}」及其运行时技能文件`,
  );
}

// ─── 经验包导出 / 导入操作 ──────────────────────────────────────────

async function onExportSkills(skill?: LearnedSkill): Promise<void> {
  if (!workspaceId) return;
  const key = skill ? `export:${skill.id}` : EXPORT_ALL_KEY;
  if (busy.has(key)) return;
  const bridge = window.workStudio;
  if (!bridge) {
    showToast('宿主页面桥不可用，无法导出', 'error');
    return;
  }
  if (!skill && (state?.skills.length ?? 0) === 0) {
    showToast('当前没有可导出的经验', 'info');
    return;
  }
  const suggestedName = suggestPackageFileName(
    skill ? [{ title: skill.title }] : undefined,
  );
  let saveToken = '';
  try {
    const response = await bridge.command<{
      cancelled: boolean;
      token?: string;
      name?: string;
    }>('shell', 'native', 'saveFile', { name: suggestedName });
    if (!response.ok) {
      throw new Error(response.error.message || '无法打开保存对话框');
    }
    if (response.data.cancelled || !response.data.token) return;
    saveToken = response.data.token;
  } catch (error) {
    showToast(`导出失败：${errorMessage(error)}`, 'error');
    return;
  }
  busy.add(key);
  render();
  try {
    const result = await callCommand<ExperienceExportResult>('exportPackage', {
      workspaceId,
      saveToken,
      ...(skill ? { skillId: skill.id } : {}),
    });
    showToast(`已导出 ${result.count} 条经验到「${result.fileName}」`, 'ok');
  } catch (error) {
    showToast(`导出失败：${errorMessage(error)}`, 'error');
  } finally {
    busy.delete(key);
    render();
  }
}

/** 打开系统文件选择器，把选中的经验包交给宿主托管换取 in: token。 */
function chooseImportFile(): void {
  if (
    !window.workStudio ||
    busy.has(IMPORT_PREVIEW_KEY) ||
    busy.has(IMPORT_EXECUTE_KEY)
  ) {
    return;
  }
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.zhijian.json,application/json,.json';
  input.style.display = 'none';
  document.body.append(input);
  let finished = false;
  const finish = (file: File | null): void => {
    if (finished) return;
    finished = true;
    input.remove();
    if (file) void onImportFileSelected(file);
  };
  input.addEventListener('change', () => finish(input.files?.[0] ?? null), {
    once: true,
  });
  input.addEventListener('cancel', () => finish(null), { once: true });
  input.click();
}

async function onImportFileSelected(file: File): Promise<void> {
  if (!workspaceId || busy.has(IMPORT_PREVIEW_KEY)) return;
  const bridge = window.workStudio;
  if (!bridge) {
    showToast('宿主页面桥不可用，无法导入', 'error');
    return;
  }
  busy.add(IMPORT_PREVIEW_KEY);
  importError = '';
  render();
  try {
    const fileToken = await bridge.fileToken(file);
    const preview = await callCommand<ExperienceImportPreview>(
      'previewImport',
      { workspaceId, inputToken: fileToken.token },
    );
    importPanel = {
      token: fileToken.token,
      fileName: fileToken.name || file.name || '经验包',
      preview,
    };
    importStrategy = 'skip';
    importError = '';
  } catch (error) {
    importPanel = null;
    importError = `读取经验包失败：${errorMessage(error)}`;
    showToast(errorMessage(error), 'error');
  } finally {
    busy.delete(IMPORT_PREVIEW_KEY);
    activeView = 'skills';
    render();
  }
}

function closeImportPanel(): void {
  if (busy.has(IMPORT_EXECUTE_KEY)) return;
  importPanel = null;
  importError = '';
  importStrategy = 'skip';
  render();
}

function onConfirmImport(): void {
  if (!workspaceId || !importPanel || busy.has(IMPORT_EXECUTE_KEY)) return;
  const panel = importPanel;
  const strategy = importStrategy;
  busy.add(IMPORT_EXECUTE_KEY);
  importError = '';
  render();
  void callCommand<ExperienceImportResult>('importPackage', {
    workspaceId,
    inputToken: panel.token,
    strategy,
  })
    .then((result) => {
      applyState(result.state);
      importPanel = null;
      importError = '';
      importStrategy = 'skip';
      if (result.imported === 0 && result.skipped > 0) {
        showToast(`没有导入新经验，已跳过 ${result.skipped} 条重复经验`, 'info');
      } else {
        const parts = [`已导入 ${result.imported} 条经验`];
        if (result.renamed > 0) {
          parts.push(`其中 ${result.renamed} 条因冲突重命名`);
        }
        if (result.skipped > 0) {
          parts.push(`跳过 ${result.skipped} 条重复经验`);
        }
        showToast(parts.join('，'), 'ok');
      }
    })
    .catch((error: unknown) => {
      importError = `导入失败：${errorMessage(error)}`;
      showToast(importError, 'error');
    })
    .finally(() => {
      busy.delete(IMPORT_EXECUTE_KEY);
      render();
    });
}

function onDeleteDecision(decision: RecallDecision): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(decision.id)) return;
  const key = `deleteDecision:${decision.id}`;
  if (busy.has(key)) return;
  busy.add(key);
  render();
  void callCommand<LibraryState>('deleteDecision', {
    workspaceId,
    decisionId: decision.id,
  })
    .then((next) => {
      // 删除会改变服务端分页偏移，清空已加载的更早记录，避免后续分页错位。
      olderDecisions = [];
      openDetails.delete(`decision:${decision.id}`);
      applyState(next);
      showToast('已删除这条经验注入记录', 'ok');
    })
    .catch((error: unknown) => {
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      busy.delete(key);
      render();
    });
}

function onDeleteCollection(record: CollectionRecord): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(record.id)) return;
  const key = `deleteCollection:${record.id}`;
  if (busy.has(key)) return;
  busy.add(key);
  render();
  void callCommand<LibraryState>('deleteCollection', {
    workspaceId,
    collectionId: record.id,
  })
    .then((next) => {
      olderCollections = [];
      applyState(next);
      showToast('已删除这条经验生成记录', 'ok');
    })
    .catch((error: unknown) => {
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      busy.delete(key);
      render();
    });
}

/** 删除全部经验注入记录（包含尚未加载的历史记录；不影响反馈统计、话术屏蔽与经验库）。 */
function onDeleteAllDecisions(): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(BULK_DELETE_DECISIONS_KEY)) return;
  const key = 'deleteAllDecisions';
  if (busy.has(key)) return;
  const total = state?.stats.decisionsTotal ?? 0;
  busy.add(key);
  render();
  void callCommand<LibraryState>('deleteAllDecisions', { workspaceId })
    .then((next) => {
      olderDecisions = [];
      resetDecisionFilter();
      for (const id of [...openDetails]) {
        if (id.startsWith('decision:')) openDetails.delete(id);
      }
      applyState(next);
      showToast(
        total > 0
          ? `已删除全部 ${total} 条经验注入记录`
          : '已清空经验注入记录',
        'ok',
      );
    })
    .catch((error: unknown) => {
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      busy.delete(key);
      render();
    });
}

/** 删除全部经验生成记录（包含尚未加载的历史记录；不影响已生成的候选）。 */
function onDeleteAllCollections(): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(BULK_DELETE_COLLECTIONS_KEY)) return;
  const key = 'deleteAllCollections';
  if (busy.has(key)) return;
  const total = state?.stats.collectionsTotal ?? 0;
  busy.add(key);
  render();
  void callCommand<LibraryState>('deleteAllCollections', { workspaceId })
    .then((next) => {
      olderCollections = [];
      resetCollectionFilter();
      applyState(next);
      showToast(
        total > 0
          ? `已删除全部 ${total} 条经验生成记录`
          : '已清空经验生成记录',
        'ok',
      );
    })
    .catch((error: unknown) => {
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      busy.delete(key);
      render();
    });
}

/** 清空已处理候选记录（包含尚未加载的历史记录；保留待审核候选与已沉淀经验）。 */
function onClearProcessedCandidates(): void {
  if (!workspaceId) return;
  if (!consumeDeleteConfirm(CLEAR_PROCESSED_CANDIDATES_KEY)) return;
  const key = 'clearProcessedCandidates';
  if (busy.has(key)) return;
  const total = state?.stats.processedCandidatesTotal ?? 0;
  busy.add(key);
  render();
  void callCommand<LibraryState>('clearProcessedCandidates', { workspaceId })
    .then((next) => {
      olderProcessed = [];
      openDetails.delete('processed-candidates');
      applyState(next);
      showToast(
        total > 0 ? `已清空 ${total} 条已处理候选记录` : '已清空已处理候选记录',
        'ok',
      );
    })
    .catch((error: unknown) => {
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      busy.delete(key);
      render();
    });
}

/** 调用一次模型，根据「内容不准」对应的会话轨迹生成修订候选（不新建经验）。 */
function onRevise(decisionId: string, skillId: string): void {
  if (!workspaceId) return;
  const key = `revise:${decisionId}:${skillId}`;
  if (busy.has(key)) return;
  busy.add(key);
  render();
  void callCommand<ReviseSkillResult>('reviseSkill', {
    workspaceId,
    decisionId,
    skillId,
  })
    .then((result) => {
      applyState(result.state);
      if (result.outcome === 'revision-created') {
        showToast(
          `已生成修订候选「${result.candidateTitle ?? ''}」，原经验保持暂停；请到「待审核候选」审核`,
          'ok',
        );
      } else if (result.outcome === 'already-pending') {
        showToast(result.detail, 'info');
      } else if (result.outcome === 'no-revision') {
        showToast(
          `未生成修订候选：${result.detail}。原经验保持暂停，可稍后重试或手动编辑`,
          'info',
        );
      } else {
        showToast(
          `修订候选生成失败：${result.detail}。原经验保持暂停，可重试或手动编辑`,
          'error',
        );
      }
    })
    .catch((error: unknown) => {
      showToast(`生成修订候选失败：${errorMessage(error)}`, 'error');
    })
    .finally(() => {
      busy.delete(key);
      render();
    });
}

function onFeedback(
  decisionId: string,
  skillId: string,
  verdict: FeedbackVerdict,
): void {
  if (!workspaceId) return;
  if (verdict !== 'useless') {
    const message =
      verdict === 'useful'
        ? '已记录为「有用」，会提升这条经验的检索得分'
        : '已记录为「不该匹配」，仅屏蔽这条话术，不降低经验评分';
    void runAction(
      `feedback:${decisionId}:${skillId}`,
      () =>
        callCommand<LibraryState>('feedback', {
          workspaceId,
          decisionId,
          skillId,
          verdict,
        }),
      message,
    );
    return;
  }
  const fbKey = `feedback:${decisionId}:${skillId}`;
  const reviseKey = `revise:${decisionId}:${skillId}`;
  if (busy.has(fbKey) || busy.has(reviseKey)) return;
  busy.add(fbKey);
  render();
  void callCommand<LibraryState>('feedback', {
    workspaceId,
    decisionId,
    skillId,
    verdict,
  })
    .then((next) => {
      applyState(next);
      busy.delete(fbKey);
      render();
      showToast(
        '已记录为「内容不准」：已暂停注入并降低检索得分，正在根据本次会话生成修订候选…',
        'info',
      );
      onRevise(decisionId, skillId);
    })
    .catch((error: unknown) => {
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      if (busy.has(fbKey)) {
        busy.delete(fbKey);
        render();
      }
    });
}

function clampSettings(raw: LibrarySettings): LibrarySettings {
  const matchMode: MatchMode = MATCH_MODE_VALUES.includes(raw.matchMode)
    ? raw.matchMode
    : DEFAULT_SETTINGS.matchMode;
  const thresholdRaw = Number(raw.threshold);
  const threshold = Number.isFinite(thresholdRaw)
    ? Math.round(Math.min(0.95, Math.max(0.05, thresholdRaw)) * 100) / 100
    : DEFAULT_SETTINGS.threshold;
  const injectRaw = Number(raw.maxInject);
  const maxInject = Number.isFinite(injectRaw)
    ? Math.min(4, Math.max(1, Math.round(injectRaw)))
    : DEFAULT_SETTINGS.maxInject;
  const charsRaw = Number(raw.maxChars);
  const maxChars = Number.isFinite(charsRaw)
    ? Math.min(6_000, Math.max(300, Math.round(charsRaw)))
    : DEFAULT_SETTINGS.maxChars;
  const levelRaw = raw.distillLevel;
  const distillLevel: DistillLevel = DISTILL_LEVEL_VALUES.includes(
    levelRaw as DistillLevel,
  )
    ? (levelRaw as DistillLevel)
    : DEFAULT_SETTINGS.distillLevel;
  const semanticGate =
    typeof raw.semanticGate === 'boolean'
      ? raw.semanticGate
      : DEFAULT_SETTINGS.semanticGate;
  return {
    matchMode,
    distillLevel,
    threshold,
    maxInject,
    maxChars,
    semanticGate,
  };
}

// ─── 头部、统计与导航 ────────────────────────────────────────────────

function updateTopbar(): void {
  const refreshBtn = document.getElementById(
    'refresh-btn',
  ) as HTMLButtonElement | null;
  if (refreshBtn) {
    refreshBtn.disabled = refreshing || !workspaceId;
    refreshBtn.textContent = refreshing ? '刷新中…' : '刷新';
  }
}

// ─── 视图切换与菜单 ──────────────────────────────────────────────────

function viewStorageKey(): string {
  return workspaceId ? `${VIEW_STORAGE_KEY}:${workspaceId}` : VIEW_STORAGE_KEY;
}

function readStoredView(): ViewId | null {
  try {
    const value = window.localStorage.getItem(viewStorageKey());
    return value && (VIEW_IDS as readonly string[]).includes(value)
      ? (value as ViewId)
      : null;
  } catch {
    return null;
  }
}

function persistActiveView(): void {
  try {
    window.localStorage.setItem(viewStorageKey(), activeView);
  } catch {
    // 本地存储不可用时忽略，不影响页面切换
  }
}

/** 触发内容区进入动效；重复触发时先移除再强制回流，让动画重新播放。 */
function animateViewEnter(): void {
  const content = document.getElementById('content');
  if (!content) return;
  content.classList.remove('view-enter');
  void content.offsetWidth;
  content.classList.add('view-enter');
  if (viewEnterTimer !== null) window.clearTimeout(viewEnterTimer);
  viewEnterTimer = window.setTimeout(() => {
    content.classList.remove('view-enter');
    viewEnterTimer = null;
  }, 320);
}

function setActiveView(view: ViewId): void {
  if (activeView === view) return;
  if (view !== 'candidates' && customDraft && !customSaving) {
    customDraft = null;
    customError = '';
    resetCustomParseState();
  }
  activeView = view;
  persistActiveView();
  render();
  // 客户端布局下内容区自己滚动，切页时同步回到顶部。
  const content = document.getElementById('content');
  content?.scrollTo({ top: 0, behavior: 'auto' });
  window.scrollTo({ top: 0, behavior: 'auto' });
  animateViewEnter();
}

const ICON_PATHS: Record<ViewId, string[]> = {
  overview: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'],
  candidates: [
    'M22 12h-6l-2 3h-4l-2-3H2',
    'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
  ],
  skills: [
    'M4 19.5A2.5 2.5 0 0 1 6.5 17H20',
    'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z',
  ],
  decisions: ['M12 2a10 10 0 1 0 10 10', 'M12 6a6 6 0 1 0 6 6', 'M12 10a2 2 0 1 0 2 2'],
  collections: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  settings: [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function renderIcon(view: ViewId): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICON_PATHS[view]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** 渲染「优质」徽章里的奖章图标（圆章 + 对勾 + 双丝带）。 */
function renderMedalIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of [
    'M12 2.8a5.7 5.7 0 1 0 0 11.4 5.7 5.7 0 0 0 0-11.4z',
    'm9.6 8.6 1.7 1.7 3.3-3.4',
    'M8.4 13.3 6.9 21l5.1-2.7L17.1 21l-1.5-7.7',
  ]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function statCard(
  label: string,
  value: string,
  hint: string,
  tone: string,
  target?: ViewId,
): HTMLElement {
  const content: Child[] = [
    h('span', { class: 'stat-label', text: label }),
    h('strong', { class: 'stat-value', text: value }),
    h('span', { class: 'stat-hint', text: hint }),
  ];
  if (!target) {
    return h('div', { class: `stat-card tone-${tone}` }, ...content);
  }
  const card = h(
    'button',
    {
      class: `stat-card stat-card-link tone-${tone}`,
      type: 'button',
      title: '点击查看',
      attrs: { 'aria-label': `${label}：${value}，${hint}` },
    },
    ...content,
  );
  card.addEventListener('click', () => setActiveView(target));
  return card;
}

interface NavEntry {
  id: ViewId;
  label: string;
  badge?: string;
  hot?: boolean;
}

function navEntries(current: LibraryState): NavEntry[] {
  const pending = current.stats.pendingCandidates;
  return [
    { id: 'overview', label: '概览' },
    { id: 'candidates', label: '待审核候选', badge: String(pending), hot: pending > 0 },
    {
      id: 'skills',
      label: '已沉淀经验',
      badge: `${current.stats.skillsEnabled}/${current.stats.skillsTotal}`,
    },
    {
      id: 'decisions',
      label: '经验注入记录',
      badge: String(current.stats.decisionsTotal),
    },
    {
      id: 'collections',
      label: '经验生成记录',
      badge: String(current.stats.collectionsTotal),
    },
    { id: 'settings', label: '设置' },
  ];
}

function renderSidebarPolicy(current: LibraryState): void {
  const root = document.getElementById('sidebar-policy');
  if (!root) return;
  const autoOff = current.settings.distillLevel === 'off';
  const levelLabel =
    DISTILL_LEVEL_OPTIONS.find(
      (item) => item.value === current.settings.distillLevel,
    )?.shortLabel ?? '严格';
  const skillListMode = current.settings.matchMode === 'skill-list';
  const overrideCount = overrideSkillCount(current);
  const policy = h(
    'button',
    { class: 'policy-card', type: 'button', title: '打开匹配与提炼设置' },
    h('span', { class: 'policy-label', text: '当前策略' }),
    h('span', {
      class: 'policy-main',
      text: skillListMode
        ? 'SKILL 模式 · AI 自主读取'
        : `阈值 ${current.settings.threshold.toFixed(2)} · 每轮最多 ${current.settings.maxInject} 条`,
    }),
    h('span', {
      class: `policy-sub${autoOff ? ' off' : ''}`,
      text: `${
        autoOff ? '关闭自动提炼' : `${levelLabel}模式`
      }${overrideCount > 0 ? ` · ${overrideCount} 条单独设置` : ''}`,
    }),
  );
  policy.addEventListener('click', () => setActiveView('settings'));
  root.replaceChildren(policy);
}

function renderNav(current: LibraryState): void {
  const root = document.getElementById('side-nav');
  if (!root) return;
  root.replaceChildren(
    ...navEntries(current).map((entry) => {
      const active = activeView === entry.id;
      const item = h(
        'button',
        {
          class: `nav-item${active ? ' active' : ''}`,
          type: 'button',
          attrs: active ? { 'aria-current': 'page' } : {},
        },
        h('span', { class: 'nav-icon' }, renderIcon(entry.id)),
        h('span', { class: 'nav-label', text: entry.label }),
        entry.badge !== undefined
          ? h('span', {
              class: `nav-badge${entry.hot ? ' nav-badge-hot' : ''}`,
              text: entry.badge,
            })
          : null,
      );
      item.addEventListener('click', () => setActiveView(entry.id));
      return item;
    }),
  );
  renderSidebarPolicy(current);
}

// ─── 概览视图 ────────────────────────────────────────────────────────

const MATCH_FLOW_STEPS: Record<
  MatchMode,
  { title: string; sub: string; tone?: 'gate' | 'win' }[]
> = {
  inject: [
    { title: '会话前检索', sub: '匹配经验' },
    { title: '命中注入', sub: '记录结果', tone: 'win' },
  ],
  'skill-list': [
    { title: '进入技能列表', sub: '启用经验' },
    { title: 'AI 自主匹配', sub: '按描述读取', tone: 'win' },
  ],
};

function flowStepsFor(mode: MatchMode): { title: string; sub: string; tone?: 'gate' | 'win' }[] {
  return [
    { title: '对话结束', sub: '本轮完成' },
    { title: '片段收集', sub: '读取对话' },
    { title: '模型提炼', sub: '生成候选' },
    { title: '人工审核', sub: '批准才生效', tone: 'gate' },
    ...MATCH_FLOW_STEPS[mode],
  ];
}

function renderHero(mode: MatchMode, overrideCount = 0): HTMLElement {
  const flow: Child[] = [];
  flowStepsFor(mode).forEach((step, index) => {
    if (index > 0) {
      flow.push(
        h('li', { class: 'flow-arrow', text: '→', attrs: { 'aria-hidden': 'true' } }),
      );
    }
    flow.push(
      h(
        'li',
        { class: `flow-step${step.tone ? ` flow-step-${step.tone}` : ''}` },
        h('span', { class: 'flow-num', text: String(index + 1) }),
        h('div', {}, h('strong', { text: step.title }), h('span', { text: step.sub })),
      ),
    );
  });
  return h(
    'section',
    { class: 'hero card' },
    h(
      'div',
      { class: 'hero-copy' },
      h('h2', { text: '用真实会话沉淀经验，经你审核后，在恰当的时刻自动启用。' }),
      h('p', {
        class: 'hero-sub',
        text: `${
          mode === 'skill-list'
            ? '从真实会话提炼可复用的经验，批准后作为技能进入列表，由 AI 按描述自主匹配并按需读取。'
            : '从真实会话提炼可复用的经验，批准后在后续对话中自动匹配并注入。'
        }${
          overrideCount > 0
            ? `另有 ${overrideCount} 条经验单独设置了匹配方式。`
            : ''
        }`,
      }),
    ),
    h('ol', { class: 'flow', attrs: { 'aria-label': '经验闭环流程' } }, ...flow),
  );
}

interface ModuleEntry {
  id: ViewId;
  title: string;
  count: string;
  desc: string;
  tone: string;
  hot?: boolean;
}

function renderModuleCard(entry: ModuleEntry): HTMLButtonElement {
  const card = h(
    'button',
    {
      class: `module-card tone-${entry.tone}${entry.hot ? ' module-card-hot' : ''}`,
      type: 'button',
    },
    h(
      'div',
      { class: 'module-head' },
      h('span', { class: 'module-icon' }, renderIcon(entry.id)),
      h('span', { class: 'module-title', text: entry.title }),
      h('span', { class: 'module-count', text: entry.count }),
    ),
    h('p', { class: 'module-desc', text: entry.desc }),
  );
  card.addEventListener('click', () => setActiveView(entry.id));
  return card;
}

function renderOverview(current: LibraryState): HTMLElement {
  const pending = current.stats.pendingCandidates;
  const stats = h(
    'section',
    { class: 'stats', attrs: { 'aria-label': '经验库概览' } },
    statCard(
      '已启用经验',
      String(current.stats.skillsEnabled),
      `共 ${current.stats.skillsTotal} 条沉淀`,
      'accent',
      'skills',
    ),
    statCard(
      '待审核候选',
      String(pending),
      pending > 0 ? '等待你批准后生效' : '暂无待处理候选',
      'amber',
      'candidates',
    ),
    statCard(
      '累计注入',
      String(current.stats.injectedTotal),
      `来自共 ${current.stats.decisionsTotal} 条经验注入记录`,
      'blue',
      'decisions',
    ),
    statCard(
      '使用反馈',
      `${current.stats.usefulTotal} / ${current.stats.uselessTotal}`,
      `有用 ${current.stats.usefulTotal} · 内容不准 ${current.stats.uselessTotal}`,
      'neutral',
      'decisions',
    ),
  );
  const modules = h(
    'div',
    { class: 'module-grid' },
    renderModuleCard({
      id: 'candidates',
      title: '待审核候选',
      count: `${pending} 条`,
      desc: '审核模型提炼的新经验与修订候选。',
      tone: 'amber',
      hot: pending > 0,
    }),
    renderModuleCard({
      id: 'skills',
      title: '已沉淀经验',
      count: `${current.stats.skillsEnabled}/${current.stats.skillsTotal}`,
      desc: '管理已批准的经验，支持编辑、停用和删除。',
      tone: 'accent',
    }),
    renderModuleCard({
      id: 'decisions',
      title: '经验注入记录',
      count: `${current.stats.decisionsTotal} 条`,
      desc: onlySkillListActive(current)
        ? '查看历史注入记录；当前启用经验均为 SKILL 模式，不再产生新记录。'
        : '查看每轮经验检索、打分与注入结果，并提交反馈。',
      tone: 'blue',
    }),
    renderModuleCard({
      id: 'collections',
      title: '经验生成记录',
      count: `${current.stats.collectionsTotal} 条`,
      desc: '查看每轮对话是否生成经验的判断记录。',
      tone: 'neutral',
    }),
  );
  return h(
    'div',
    { class: 'overview' },
    renderHero(current.settings.matchMode, overrideSkillCount(current)),
    stats,
    modules,
  );
}

// ─── 通用片段 ────────────────────────────────────────────────────────

function section(
  id: string,
  title: string,
  description: string,
  badge: Child,
  body: Child | Child[],
  extraClass = '',
  headerActions: Child = null,
): HTMLElement {
  return h(
    'section',
    { class: `section card ${extraClass}`.trim(), attrs: { id } },
    h(
      'div',
      { class: 'section-head' },
      h(
        'div',
        { class: 'section-heading' },
        h(
          'div',
          { class: 'section-title-row' },
          h('h2', { text: title }),
          badge,
          headerActions
            ? h('div', { class: 'section-title-actions' }, headerActions)
            : null,
        ),
        h('p', { class: 'section-desc', text: description }),
      ),
    ),
    h(
      'div',
      { class: 'section-body' },
      ...(Array.isArray(body) ? body : [body]),
    ),
  );
}

function emptyBlock(mark: string, title: string, hint: string): HTMLElement {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty-mark', text: mark }),
    h('div', {}, h('strong', { text: title }), h('p', { text: hint })),
  );
}

function chipsRow(label: string, values: readonly string[], kind: 'trigger' | 'hint' | 'tag'): HTMLElement | null {
  if (values.length === 0) return null;
  return h(
    'div',
    { class: 'chips-row' },
    h('span', { class: 'chips-label', text: label }),
    ...values.map((value) => h('span', { class: `chip chip-${kind}`, text: value })),
  );
}

function metaLine(label: string, value: string, title = ''): HTMLElement {
  return h(
    'div',
    { class: 'meta-line' },
    h('span', { class: 'meta-label', text: label }),
    h('span', { class: 'meta-text', text: value, ...(title ? { title } : {}) }),
  );
}

// ─── 整会话提炼 ──────────────────────────────────────────────────────

/** 整会话提炼期间的轮播文案：调皮的语气缓解等待焦虑，同时说明模型在做什么。 */
const DISTILL_ROTATING_MESSAGES = [
  '正在努力理解你的意图…就快理解你的意图了',
  '正在翻遍整段对话，把你的闪光点都挑出来…',
  '正在从你的纠错里打捞真正有用的经验…',
  '弯路和踩过的坑已经记在小本本上了…',
  '正在给这条经验抛光，马上就好…',
  '马上完成，再给我一点点耐心…',
];
const DISTILL_MESSAGE_INTERVAL_MS = 2800;

let distillStartedAt = 0;
let distillTicker: number | null = null;

function distillElapsedSeconds(now = Date.now()): number {
  if (!distillStartedAt) return 0;
  return Math.max(0, Math.floor((now - distillStartedAt) / 1000));
}

function currentDistillMessage(now = Date.now()): string {
  if (!distillStartedAt) return DISTILL_ROTATING_MESSAGES[0]!;
  const index =
    Math.floor((now - distillStartedAt) / DISTILL_MESSAGE_INTERVAL_MS) %
    DISTILL_ROTATING_MESSAGES.length;
  return DISTILL_ROTATING_MESSAGES[index]!;
}

/** 每秒刷新已等待秒数，并按间隔轮播提取中的提示语；只更新对应 DOM，不整页重绘。 */
function tickDistillTheater(): void {
  const now = Date.now();
  const elapsedEl = document.querySelector<HTMLElement>('.theater-elapsed');
  if (elapsedEl) elapsedEl.textContent = `已等待 ${distillElapsedSeconds(now)} 秒`;
  const textEl = document.querySelector<HTMLElement>('.theater-text');
  if (!textEl) return;
  const next = currentDistillMessage(now);
  if (textEl.textContent === next) return;
  textEl.textContent = next;
  textEl.classList.remove('theater-pop');
  void textEl.offsetWidth;
  textEl.classList.add('theater-pop');
}

function startDistillTheater(): void {
  if (distillTicker !== null) window.clearInterval(distillTicker);
  distillStartedAt = Date.now();
  distillTicker = window.setInterval(tickDistillTheater, 1000);
}

function stopDistillTheater(): void {
  if (distillTicker !== null) {
    window.clearInterval(distillTicker);
    distillTicker = null;
  }
  distillStartedAt = 0;
}

function renderDistillTheater(): HTMLElement {
  const textEl = h('p', {
    class: 'theater-text theater-pop',
    text: currentDistillMessage(),
  });
  return h(
    'div',
    {
      class: 'distill-theater',
      attrs: { role: 'status', 'aria-live': 'polite' },
    },
    h(
      'div',
      { class: 'theater-main' },
      h('span', { class: 'theater-orb', attrs: { 'aria-hidden': 'true' } }),
      h(
        'div',
        { class: 'theater-copy' },
        textEl,
        h('p', {
          class: 'theater-sub',
          text: '正在分析整个会话，通常需要几十秒，请保持页面打开。',
        }),
      ),
      h('span', {
        class: 'theater-elapsed',
        text: `已等待 ${distillElapsedSeconds()} 秒`,
      }),
    ),
    h(
      'div',
      { class: 'theater-track', attrs: { 'aria-hidden': 'true' } },
      h('div', { class: 'theater-bar' }),
    ),
  );
}

async function loadSessionOptions(): Promise<void> {
  if (!workspaceId || sessionsLoading) return;
  sessionsLoading = true;
  sessionsError = '';
  render();
  try {
    const list = await callCommand<SessionOption[]>('sessions', {
      workspaceId,
    });
    sessionOptions = list;
    if (
      !selectedSessionId ||
      !list.some((item) => item.sessionId === selectedSessionId)
    ) {
      selectedSessionId = list[0]?.sessionId ?? null;
    }
  } catch (error) {
    sessionsError = errorMessage(error);
  } finally {
    sessionsLoading = false;
    render();
  }
}

function onToggleSessionPanel(): void {
  if (sessionPanelOpen) {
    sessionPanelOpen = false;
    render();
    return;
  }
  sessionPanelOpen = true;
  selectedSessionId = null;
  sessionListScrollTop = 0;
  render();
  void loadSessionOptions();
}

function onDistillSession(): void {
  if (!workspaceId || sessionDistilling) return;
  const sessionId = selectedSessionId;
  if (!sessionId) {
    showToast('请先选择一个会话', 'info');
    return;
  }
  sessionDistilling = true;
  startDistillTheater();
  render();
  callCommand<DistillSessionResult>('distillSession', { workspaceId, sessionId })
    .then((result) => {
      applyState(result.state);
      sessionDistilling = false;
      if (result.outcome === 'candidate-created') {
        showToast(
          `已从整会话提炼出候选「${result.candidateTitle ?? '新候选'}」，请审核`,
          'ok',
        );
      } else if (result.outcome === 'no-experience') {
        showToast(`模型判断这个会话无需沉淀：${result.detail}`, 'info');
      } else if (result.outcome === 'duplicate') {
        showToast(`整会话提炼结果与已有内容重复：${result.detail}`, 'info');
      } else {
        showToast(result.detail, 'error');
      }
    })
    .catch((error: unknown) => {
      sessionDistilling = false;
      showToast(errorMessage(error), 'error');
    })
    .finally(() => {
      stopDistillTheater();
      render();
    });
}

function renderSessionDistill(level: DistillLevel): HTMLElement {
  const body: Child[] = [];
  const autoOff = level === 'off';
  if (sessionPanelOpen) {
    const panel: Child[] = [];
    if (sessionDistilling) panel.push(renderDistillTheater());
    const options = sessionOptions ?? [];
    const hasOptions = options.length > 0;
    const listLocked = sessionDistilling || sessionsLoading;
    const refreshButton = (): HTMLButtonElement =>
      button(
        sessionsLoading ? '刷新中…' : '刷新',
        'btn btn-small',
        () => {
          void loadSessionOptions();
        },
        {
          title: '重新获取当前工作区的会话列表',
          disabled: sessionsLoading || sessionDistilling,
        },
      );
    const refreshBar = (): HTMLElement =>
      h(
        'div',
        { class: 'session-list-head' },
        h('span', {
          class: 'session-list-summary',
          text: sessionsLoading
            ? '正在刷新会话列表…'
            : hasOptions
              ? `共 ${options.length} 个会话，按最近活动排序`
              : '当前没有可用会话',
        }),
        refreshButton(),
      );
    if (sessionsLoading && !hasOptions) {
      panel.push(
        h(
          'div',
          { class: 'session-hint' },
          h('span', { class: 'inline-spinner', attrs: { 'aria-hidden': 'true' } }),
          h('span', { text: '正在读取会话列表…' }),
        ),
      );
    } else if (sessionsError) {
      panel.push(
        h(
          'div',
          { class: 'session-error' },
          h('span', { text: `会话列表读取失败：${sessionsError}` }),
          button('重试', 'btn btn-small', () => {
            void loadSessionOptions();
          }),
        ),
      );
    }
    if (!hasOptions) {
      if (!sessionsLoading && !sessionsError) {
        panel.push(
          h('div', {
            class: 'session-empty',
            text: '当前工作区暂无可提炼的会话，先完成一段对话再回来选择。',
          }),
        );
        panel.push(refreshBar());
      }
    } else {
      const rows: HTMLButtonElement[] = [];
      let startButton: HTMLButtonElement | null = null;
      // 单选切换只更新选中态与按钮可用性，不重绘整页，避免列表滚动回顶部。
      const syncSelection = (): void => {
        options.forEach((item, index) => {
          const row = rows[index];
          if (!row) return;
          const selected = item.sessionId === selectedSessionId;
          row.classList.toggle('selected', selected);
          row.setAttribute('aria-checked', String(selected));
        });
        if (startButton) {
          startButton.disabled = listLocked || !selectedSessionId;
        }
      };
      const list = h('div', {
        class: 'session-list',
        attrs: { role: 'radiogroup', 'aria-label': '选择要提炼的单个会话' },
      });
      for (const item of options) {
        const selected = item.sessionId === selectedSessionId;
        const row = h('button', {
          class: `session-row${selected ? ' selected' : ''}`,
          type: 'button',
          attrs: {
            role: 'radio',
            'aria-checked': String(selected),
          },
        });
        row.append(
          h('span', { class: 'session-radio', attrs: { 'aria-hidden': 'true' } }),
          h(
            'span',
            { class: 'session-row-main' },
            h('span', {
              class: 'session-row-title',
              text: item.title || '未命名会话',
            }),
            h('span', {
              class: 'session-row-meta',
              text: `${formatTime(item.updatedAt || item.createdAt)} · ${item.messageCount} 条消息 · 会话 ${shortId(item.sessionId)}`,
            }),
          ),
        );
        row.disabled = listLocked;
        row.addEventListener('click', () => {
          if (listLocked) return;
          selectedSessionId = item.sessionId;
          syncSelection();
        });
        rows.push(row);
        list.append(row);
      }
      panel.push(refreshBar(), list);
      startButton = button(
        sessionDistilling ? '提炼中…' : '开始提炼',
        'btn btn-primary btn-small',
        () => onDistillSession(),
        { disabled: listLocked || !selectedSessionId },
      );
      panel.push(
        h(
          'div',
          { class: 'session-actions' },
          h('span', {
            class: 'session-actions-hint',
            text: sessionDistilling
              ? '提炼中，请保持页面打开。'
              : sessionsLoading
                ? '正在刷新会话列表…'
                : '一次提炼一个会话，结果需人工批准。',
          }),
          startButton,
        ),
      );
    }
    body.push(h('div', { class: 'session-panel' }, ...panel));
  }

  return h(
    'div',
    { class: `session-distill${autoOff ? ' session-distill-off' : ''}` },
    h(
      'div',
      { class: 'session-distill-head' },
      h(
        'div',
        {},
        h('h3', { class: 'session-distill-title', text: '从整个会话提炼' }),
        h('p', {
          class: 'session-distill-desc',
          text: '选择一个已完成的会话进行提炼，尽量提交单个完整的事件流程，避免多而杂',
        }),
      ),
      button(
        sessionPanelOpen ? '收起' : '选择会话',
        autoOff ? 'btn btn-primary btn-small' : 'btn btn-small',
        onToggleSessionPanel,
        { disabled: sessionDistilling },
      ),
    ),
    ...body,
  );
}

// ─── 手动编辑经验内容 ────────────────────────────────────────────────

function tokenListText(values: readonly string[]): string {
  return values.join(', ');
}

function splitTokens(text: string): string[] {
  return text
    .split(/[\n,，、]+/)
    .map((item) => item.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function startEditCandidate(candidate: Candidate): void {
  editDraft = {
    kind: 'candidate',
    id: candidate.id,
    title: candidate.title,
    description: candidate.description,
    triggersText: tokenListText(candidate.triggers),
    searchHintsText: tokenListText(candidate.searchHints),
    tagsText: tokenListText(candidate.tags),
    body: candidate.body,
  };
  editError = '';
  render();
}

function startEditSkill(skill: LearnedSkill): void {
  editDraft = {
    kind: 'skill',
    id: skill.id,
    title: skill.title,
    description: skill.description,
    triggersText: tokenListText(skill.triggers),
    searchHintsText: tokenListText(skill.searchHints),
    tagsText: tokenListText(skill.tags),
    body: skill.body,
  };
  editError = '';
  render();
}

function cancelEdit(): void {
  if (editSaving) return;
  editDraft = null;
  editError = '';
  render();
}

function onSaveEdit(): void {
  if (!workspaceId || !editDraft || editSaving) return;
  const draft = editDraft;
  if (!draft.title.trim()) {
    editError = '标题不能为空';
    render();
    return;
  }
  if (!draft.description.trim()) {
    editError = '描述不能为空';
    render();
    return;
  }
  if (!draft.body.trim()) {
    editError = '正文不能为空';
    render();
    return;
  }
  editSaving = true;
  editError = '';
  render();
  const isCandidate = draft.kind === 'candidate';
  const triggers = splitTokens(draft.triggersText);
  const searchHints = splitTokens(draft.searchHintsText);
  const tags = splitTokens(draft.tagsText);
  void callCommand<LibraryState>(
    isCandidate ? 'updateCandidate' : 'updateSkill',
    {
      workspaceId,
      ...(isCandidate ? { candidateId: draft.id } : { skillId: draft.id }),
      title: draft.title.trim(),
      description: draft.description.trim(),
      triggers: triggers.join('\n'),
      searchHints: searchHints.join('\n'),
      tags: tags.join('\n'),
      body: draft.body.trim(),
    },
  )
    .then((next) => {
      editSaving = false;
      editDraft = null;
      editError = '';
      // 候选内容变化后固定路径风险需要重新确认，清除上一次的批准警告标记。
      if (isCandidate) approveWarned.delete(draft.id);
      applyState(next);
      showToast(
        isCandidate
          ? '候选已保存修改，批准时会沿用修改后的内容'
          : '经验已保存修改，检索条件与运行时技能已同步',
        'ok',
      );
    })
    .catch((error: unknown) => {
      editSaving = false;
      editError = errorMessage(error);
    })
    .finally(() => render());
}

function editField(
  label: string,
  control: HTMLInputElement | HTMLTextAreaElement,
  hint = '',
  trailing?: HTMLElement,
): HTMLElement {
  const labelNode = h('span', { class: 'edit-label', text: label });
  return h(
    'label',
    { class: 'edit-field' },
    trailing
      ? h('span', { class: 'edit-label-row' }, labelNode, trailing)
      : labelNode,
    control,
    hint ? h('span', { class: 'edit-hint', text: hint }) : null,
  );
}

/** 构建编辑表单字段（标题、描述、触发词、标签、同义问法、正文）与固定路径提醒；输入直接写回 draft。 */
function buildEditFields(
  draft: EditableDraft,
  disabled: boolean,
  onDraftChange?: () => void,
): HTMLElement[] {
  const pathNotice = h('div', { class: 'path-warning' });
  pathNotice.hidden = true;
  const updatePathNotice = () => {
    const warnings = findFixedPathWarnings([
      draft.title,
      draft.description,
      draft.triggersText,
      draft.searchHintsText,
      draft.tagsText,
      draft.body,
    ]);
    if (warnings.length === 0) {
      pathNotice.hidden = true;
      pathNotice.replaceChildren();
      return;
    }
    pathNotice.hidden = false;
    pathNotice.textContent = formatFixedPathWarning(warnings);
  };
  const notifyChanged = () => {
    updatePathNotice();
    onDraftChange?.();
  };

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'text-input';
  titleInput.value = draft.title;
  titleInput.maxLength = 80;
  titleInput.placeholder = '不超过 80 字的标题';
  titleInput.disabled = disabled;
  titleInput.addEventListener('input', () => {
    draft.title = titleInput.value;
    notifyChanged();
  });

  const descInput = document.createElement('textarea');
  descInput.className = 'text-input edit-desc-input';
  descInput.rows = 2;
  descInput.value = draft.description;
  descInput.maxLength = 400;
  descInput.placeholder = '一句话说明何时使用这条经验';
  descInput.disabled = disabled;
  descInput.addEventListener('input', () => {
    draft.description = descInput.value;
    notifyChanged();
  });

  const triggersInput = document.createElement('textarea');
  triggersInput.className = 'text-input edit-desc-input';
  triggersInput.rows = 2;
  triggersInput.value = draft.triggersText;
  triggersInput.placeholder = '用逗号或换行分隔，例如：周报, 项目汇报';
  triggersInput.disabled = disabled;
  triggersInput.addEventListener('input', () => {
    draft.triggersText = triggersInput.value;
    notifyChanged();
  });

  const searchHintsInput = document.createElement('textarea');
  searchHintsInput.className = 'text-input edit-desc-input';
  searchHintsInput.rows = 2;
  searchHintsInput.maxLength = 800;
  searchHintsInput.value = draft.searchHintsText;
  searchHintsInput.placeholder =
    '用逗号或换行分隔，例如：怎么整理周报, 周报模板, weekly report';
  searchHintsInput.disabled = disabled;
  searchHintsInput.addEventListener('input', () => {
    draft.searchHintsText = searchHintsInput.value;
    notifyChanged();
  });

  const tagsInput = document.createElement('input');
  tagsInput.type = 'text';
  tagsInput.className = 'text-input';
  tagsInput.value = draft.tagsText;
  tagsInput.placeholder = '用逗号分隔，例如：汇报, 项目';
  tagsInput.disabled = disabled;
  tagsInput.addEventListener('input', () => {
    draft.tagsText = tagsInput.value;
    notifyChanged();
  });

  const bodyInput = document.createElement('textarea');
  bodyInput.className = 'text-input edit-body-input';
  bodyInput.rows = 18;
  bodyInput.value = draft.body;
  bodyInput.spellcheck = false;
  bodyInput.placeholder = '经验正文（Markdown）';
  bodyInput.disabled = disabled;
  const bodyCount = h('span', {
    class: 'edit-count',
    text: `${bodyCharCount(draft.body)} 字`,
    title: `不计空白字符，保存上限 ${PACKAGE_SKILL_LIMITS.body} 字`,
  });
  const syncBodyCount = () => {
    bodyCount.textContent = `${bodyCharCount(draft.body)} 字`;
  };
  bodyInput.addEventListener('input', () => {
    draft.body = bodyInput.value;
    syncBodyCount();
    notifyChanged();
  });

  updatePathNotice();
  return [
    editField('标题', titleInput),
    editField('描述（何时使用）', descInput),
    h(
      'div',
      { class: 'edit-row' },
      editField(
        '触发词',
        triggersInput,
        '用逗号或换行分隔，参与会话前检索。',
      ),
      editField('标签', tagsInput, '用逗号分隔，最多 8 个。'),
    ),
    editField(
      '同义问法 / 检索词',
      searchHintsInput,
      '用逗号或换行分隔，参与关键词匹配，最多 16 条。',
    ),
    editField(
      '经验正文',
      bodyInput,
      '支持 Markdown，将注入到会话上下文。',
      bodyCount,
    ),
    pathNotice,
  ];
}

function renderEditBody(note: string, tone: 'candidate' | 'skill'): HTMLElement {
  const draft = editDraft!;
  const disabled = editSaving;
  return h(
    'article',
    {
      class: `item-card edit-card ${tone === 'candidate' ? 'candidate-card' : 'skill-card'}`,
    },
    h(
      'div',
      { class: 'edit-head' },
      h('h3', {
        class: 'item-title',
        text: tone === 'candidate' ? '编辑候选经验' : '编辑经验',
      }),
      h('p', { class: 'edit-note', text: note }),
    ),
    ...buildEditFields(draft, disabled),
    editError
      ? h('div', { class: 'edit-error', text: `保存失败：${editError}` })
      : null,
    h(
      'div',
      { class: 'card-actions' },
      button(
        editSaving ? '保存中…' : '保存修改',
        'btn btn-primary',
        () => onSaveEdit(),
        { disabled: editSaving },
      ),
      button('取消', 'btn', () => cancelEdit(), {
        disabled: editSaving,
      }),
    ),
  );
}

function renderCandidateEdit(candidate: Candidate): HTMLElement {
  return renderEditBody(
    candidate.type === 'revision'
      ? `修改修订候选「${candidate.title}」，批准后更新原经验。`
      : isCustomCandidate(candidate)
        ? `修改自定义经验「${candidate.title}」，批准时沿用修改后的内容。`
        : `修改候选「${candidate.title}」，批准时沿用修改后的内容。`,
    'candidate',
  );
}

function renderSkillEdit(skill: LearnedSkill): HTMLElement {
  const pausedNote = skill.needsOptimization
    ? '保存后会清除待优化状态并关闭待审核修订。'
    : '';
  return renderEditBody(
    skill.enabled
      ? `修改已启用经验「${skill.title}」，保存后同步生效。${pausedNote}`
      : `修改已停用经验「${skill.title}」，重新启用时生效。${pausedNote}`,
    'skill',
  );
}

// ─── 自定义经验弹窗 ──────────────────────────────────────────────────

/** 自定义创建的候选：无来源会话，由用户在弹窗中手动填写。 */
function isCustomCandidate(candidate: Candidate): boolean {
  return candidate.type === 'new' && candidate.sessionId.length === 0;
}

/** 聚焦自定义经验弹窗中占位提示以 prefix 开头的输入框。 */
function focusCustomField(placeholderPrefix: string): void {
  window.requestAnimationFrame(() => {
    const fields = [
      ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        '#custom-experience-modal .modal-body .text-input',
      ),
    ];
    fields
      .find((el) =>
        (el.getAttribute('placeholder') ?? '').startsWith(placeholderPrefix),
      )
      ?.focus();
  });
}

/** 重置 Markdown 解析状态（弹窗关闭、切换视图或切换工作区时调用）。 */
function resetCustomParseState(): void {
  customParsing = false;
  customParsingFile = '';
  customParseError = '';
  customParsedFile = '';
}

/** 打开系统文件选择器，选中 Markdown 文档后交给 AI 解析填入。 */
function chooseMarkdownFile(): void {
  if (!customDraft || customSaving || customParsing) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.md,.markdown,text/markdown';
  input.style.display = 'none';
  document.body.append(input);
  let finished = false;
  const finish = (file: File | null): void => {
    if (finished) return;
    finished = true;
    input.remove();
    if (file) void onMarkdownFileSelected(file);
  };
  input.addEventListener('change', () => finish(input.files?.[0] ?? null), {
    once: true,
  });
  input.addEventListener('cancel', () => finish(null), { once: true });
  input.click();
}

/** 读取拖入或选择的 Markdown 文档，调用模型解析后写回弹窗草稿；期间关闭弹窗会丢弃结果。 */
async function onMarkdownFileSelected(file: File): Promise<void> {
  if (!customDraft || customSaving || customParsing) return;
  const draft = customDraft;
  const fileName = (file.name || '').trim() || '未命名文档';
  if (!isMarkdownFileName(fileName)) {
    customParseError = '仅支持拖入 .md 或 .markdown 文档';
    render();
    return;
  }
  if (file.size > MARKDOWN_EXPERIENCE_MAX_BYTES) {
    customParseError = `Markdown 文档过大（${formatFileSize(file.size)}），单个文档最多 ${formatFileSize(MARKDOWN_EXPERIENCE_MAX_BYTES)}，请精简后再试`;
    render();
    return;
  }
  let text = '';
  try {
    text = await file.text();
  } catch (error) {
    if (customDraft !== draft) return;
    customParseError = `读取文档失败：${errorMessage(error)}`;
    render();
    return;
  }
  if (customDraft !== draft) return;
  // 读取文件期间可能已开始另一份文档的解析或已进入保存，丢弃迟到的读取结果。
  if (customSaving || customParsing) return;
  if (!text.trim()) {
    customParseError = 'Markdown 文档内容为空，无法解析';
    render();
    return;
  }
  if (text.length > MARKDOWN_EXPERIENCE_MAX_CHARS) {
    customParseError = `Markdown 文档过长（${text.length} 字），最多解析 ${MARKDOWN_EXPERIENCE_MAX_CHARS} 字，请精简后再试`;
    render();
    return;
  }
  if (!workspaceId) {
    customParseError = '当前没有可用工作区，无法调用 AI 解析';
    render();
    return;
  }
  customParsing = true;
  customParsingFile = fileName;
  customParsedFile = '';
  customParseError = '';
  render();
  try {
    const parsed = await callCommand<EditableSkillContent>(
      'parseExperienceMarkdown',
      { workspaceId, fileName, text },
    );
    // 弹窗已关闭或草稿已重置时丢弃过期结果，避免写回新弹窗。
    if (customDraft !== draft) return;
    draft.title = parsed.title;
    draft.description = parsed.description;
    draft.triggersText = tokenListText(parsed.triggers);
    draft.searchHintsText = tokenListText(parsed.searchHints);
    draft.tagsText = tokenListText(parsed.tags);
    draft.body = parsed.body;
    customParsing = false;
    customParsingFile = '';
    customParsedFile = fileName;
    customParseError = '';
    customError = '';
    showToast(`已解析「${fileName}」并填入表单，请确认后保存`, 'ok');
  } catch (error) {
    if (customDraft !== draft) return;
    customParsing = false;
    customParsingFile = '';
    customParseError = `AI 解析失败：${errorMessage(error)}`;
  } finally {
    if (customDraft === draft) render();
  }
}

/** 渲染 Markdown 拖放区里的上传图标。 */
function renderMarkdownUploadIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '17');
  svg.setAttribute('height', '17');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of [
    'M12 15V4',
    'm7.5 8.5 4.5-4.5 4.5 4.5',
    'M4.5 15.5v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5',
  ]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** 构建自定义经验弹窗顶部的 Markdown 拖放区（按解析状态切换文案与图标）。 */
function renderMarkdownDropzone(disabled: boolean): HTMLElement {
  const parsing = customParsing;
  const done = !parsing && customParsedFile.length > 0;
  const titleText = parsing
    ? `AI 正在解析「${customParsingFile}」…`
    : '拖入 Markdown 文档，AI 自动解析填入';
  const hintText = parsing
    ? '解析完成后自动填入下方字段，解析期间可关闭弹窗取消。'
    : done
      ? `已解析「${customParsedFile}」，可继续拖入或点击选择其他文档替换。`
      : `支持 .md / .markdown，不超过 ${formatFileSize(MARKDOWN_EXPERIENCE_MAX_BYTES)}；解析结果会填入并覆盖下方字段，点击也可选择文件。`;
  const icon = h('span', {
    class: 'md-dropzone-icon',
    attrs: { 'aria-hidden': 'true' },
  });
  if (parsing) icon.append(h('span', { class: 'md-spinner' }));
  else icon.append(renderMarkdownUploadIcon());
  return h(
    'div',
    {
      class: `md-dropzone${parsing ? ' is-parsing' : ''}${done ? ' is-done' : ''}${disabled ? ' is-disabled' : ''}`,
      attrs: {
        role: 'button',
        tabindex: disabled ? -1 : 0,
        'aria-label': parsing
          ? 'AI 正在解析 Markdown 文档'
          : '拖入或点击选择 Markdown 文档，让 AI 解析并填入经验字段',
        'aria-busy': parsing ? 'true' : 'false',
      },
      title: parsing
        ? 'AI 正在解析，请稍候'
        : '拖入 .md / .markdown 文档，或点击选择文件',
    },
    icon,
    h(
      'span',
      { class: 'md-dropzone-text' },
      h('strong', { class: 'md-dropzone-title', text: titleText }),
      h('span', { class: 'md-dropzone-hint', text: hintText }),
    ),
    h('span', {
      class: 'md-dropzone-tag',
      text: parsing ? '解析中' : 'AI 解析',
    }),
  );
}

function openCustomExperience(): void {
  if (customSaving) return;
  customDraft = {
    title: '',
    description: '',
    triggersText: '',
    searchHintsText: '',
    tagsText: '',
    body: '',
  };
  customError = '';
  resetCustomParseState();
  render();
  focusCustomField('不超过 80 字');
}

function closeCustomExperience(): void {
  if (customSaving) return;
  customDraft = null;
  customError = '';
  resetCustomParseState();
  render();
}

function onSaveCustomExperience(): void {
  if (!workspaceId || !customDraft || customSaving || customParsing) return;
  const draft = customDraft;
  if (!draft.title.trim()) {
    customError = '标题不能为空';
    render();
    focusCustomField('不超过 80 字');
    return;
  }
  if (!draft.description.trim()) {
    customError = '描述不能为空';
    render();
    focusCustomField('一句话说明何时使用');
    return;
  }
  if (!draft.body.trim()) {
    customError = '正文不能为空';
    render();
    focusCustomField('经验正文');
    return;
  }
  customSaving = true;
  customError = '';
  render();
  const triggers = splitTokens(draft.triggersText);
  const searchHints = splitTokens(draft.searchHintsText);
  const tags = splitTokens(draft.tagsText);
  void callCommand<LibraryState>('createCandidate', {
    workspaceId,
    title: draft.title.trim(),
    description: draft.description.trim(),
    triggers: triggers.join('\n'),
    searchHints: searchHints.join('\n'),
    tags: tags.join('\n'),
    body: draft.body.trim(),
  })
    .then((next) => {
      customSaving = false;
      customDraft = null;
      customError = '';
      resetCustomParseState();
      applyState(next);
      showToast('已添加到待审核列表，批准后生效', 'ok');
    })
    .catch((error: unknown) => {
      customSaving = false;
      customError = errorMessage(error);
    })
    .finally(() => render());
}

/** 渲染自定义经验弹窗；仅在待审核候选页且草稿存在时挂载到 body。 */
function renderCustomExperienceModal(): void {
  const existing = document.getElementById('custom-experience-modal');
  if (!customDraft || activeView !== 'candidates') {
    existing?.remove();
    return;
  }
  const draft = customDraft;
  // 保存或 AI 解析期间禁用表单字段与保存按钮；解析中允许关闭弹窗取消。
  const disabled = customSaving || customParsing;
  const scrollTop =
    existing?.querySelector<HTMLElement>('.modal-body')?.scrollTop ?? 0;
  const closeBtn = button('×', 'modal-close', () => closeCustomExperience(), {
    disabled: customSaving,
    title: '关闭',
  });
  closeBtn.setAttribute('aria-label', '关闭自定义经验');
  // 保存错误提示固定在底部操作栏（不随正文滚动），重新输入时立即清除。
  const errorEl = h('div', {
    class: 'edit-error modal-error',
    text: customError ? `保存失败：${customError}` : '',
  });
  errorEl.hidden = !customError;
  const clearCustomError = () => {
    if (!customError) return;
    customError = '';
    errorEl.hidden = true;
    errorEl.textContent = '';
  };
  const dropzone = renderMarkdownDropzone(disabled);
  dropzone.addEventListener('click', () => {
    if (!customDraft || customSaving || customParsing) return;
    chooseMarkdownFile();
  });
  dropzone.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!customDraft || customSaving || customParsing) return;
    chooseMarkdownFile();
  });
  const overlay = h('div', {
    class: 'modal-backdrop',
    attrs: { id: 'custom-experience-modal' },
  });
  const dialog = h(
    'section',
    {
      class: 'modal-dialog',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'custom-experience-title',
      },
    },
    h(
      'header',
      { class: 'modal-head' },
      h(
        'div',
        { class: 'modal-head-text' },
        h('h3', {
          class: 'modal-title',
          text: '自定义经验',
          attrs: { id: 'custom-experience-title' },
        }),
        h('p', {
          class: 'edit-note',
          text: '手动填写经验内容，或拖入 Markdown 文档由 AI 解析填入；保存后加入待审核列表，批准后才会生效。',
        }),
      ),
      closeBtn,
    ),
    h(
      'div',
      { class: 'modal-body' },
      dropzone,
      customParseError
        ? h('div', {
            class: 'edit-error md-parse-error',
            text: customParseError,
          })
        : null,
      ...buildEditFields(draft, disabled, clearCustomError),
    ),
    h(
      'div',
      { class: 'modal-foot' },
      errorEl,
      button('取消', 'btn', () => closeCustomExperience(), {
        disabled: customSaving,
      }),
      button(
        customSaving
          ? '保存中…'
          : customParsing
            ? 'AI 解析中…'
            : '保存到待审核',
        'btn btn-primary',
        () => onSaveCustomExperience(),
        { disabled },
      ),
    ),
  );
  // 文件拖到弹窗任意位置都能解析；用计数处理子元素间 dragenter / dragleave 成对触发。
  let dragDepth = 0;
  const isFileDrag = (event: DragEvent): boolean => {
    const types = event.dataTransfer?.types;
    return !!types && Array.from(types).includes('Files');
  };
  const setDragActive = (active: boolean): void => {
    dropzone.classList.toggle('is-dragging', active);
  };
  dialog.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (disabled) return;
    dragDepth += 1;
    setDragActive(true);
  });
  dialog.addEventListener('dragover', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
    }
  });
  dialog.addEventListener('dragleave', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragActive(false);
  });
  dialog.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    setDragActive(false);
    if (disabled) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) {
      customParseError = '没有可解析的文件，请拖入 .md 或 .markdown 文档';
      render();
      return;
    }
    if (files.length > 1) {
      customParseError = '一次只能解析一个 Markdown 文档';
      render();
      return;
    }
    void onMarkdownFileSelected(files[0]!);
  });
  overlay.append(dialog);
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) closeCustomExperience();
  });
  // 阻止拖到遮罩区域的浏览器默认打开文件行为。
  overlay.addEventListener('dragover', (event) => event.preventDefault());
  overlay.addEventListener('drop', (event) => event.preventDefault());
  if (existing) existing.replaceWith(overlay);
  else document.body.append(overlay);
  const body = overlay.querySelector<HTMLElement>('.modal-body');
  if (body) body.scrollTop = scrollTop;
}

// ─── 待审核候选 ──────────────────────────────────────────────────────

function renderCandidateCard(candidate: Candidate): HTMLElement {
  if (editDraft?.kind === 'candidate' && editDraft.id === candidate.id) {
    return renderCandidateEdit(candidate);
  }
  const approveKey = `approve:${candidate.id}`;
  const rejectKey = `reject:${candidate.id}`;
  const rejectConfirming = confirmDeleteId === rejectKey;
  const isBusy = busy.has(approveKey) || busy.has(rejectKey) || editSaving;
  const pct = Math.round(candidate.confidence * 100);
  const confidenceTone =
    candidate.confidence >= 0.75 ? 'conf-high' : candidate.confidence >= 0.5 ? 'conf-mid' : 'conf-low';

  const pathWarnings = findFixedPathWarnings([
    candidate.title,
    candidate.description,
    ...candidate.searchHints,
    candidate.body,
  ]);
  const approveWarnedNow =
    pathWarnings.length > 0 && approveWarned.has(candidate.id);
  const isRevision = candidate.type === 'revision';
  const isCustom = isCustomCandidate(candidate);
  const originalSkill =
    isRevision && candidate.revisionOfSkillId
      ? state?.skills.find((item) => item.id === candidate.revisionOfSkillId)
      : undefined;
  const originalLabel =
    originalSkill?.title ??
    (candidate.revisionOfSkillId
      ? `经验 ${shortId(candidate.revisionOfSkillId)}`
      : '原经验');
  const actions = h(
    'div',
    { class: 'card-actions' },
    button(
      '编辑',
      'btn',
      () => startEditCandidate(candidate),
      { disabled: isBusy, title: '修改候选内容' },
    ),
    button(
      busy.has(approveKey)
        ? isRevision
          ? '应用中…'
          : '批准中…'
        : approveWarnedNow
          ? isRevision
            ? '确认应用修订'
            : '确认批准并启用'
          : isRevision
            ? '应用修订'
            : '批准并启用',
      'btn btn-primary',
      () => onApprove(candidate),
      {
        disabled: isBusy,
        title: isRevision
          ? `批准后原地更新原经验「${originalLabel}」`
          : '批准后加入全局经验库',
      },
    ),
    button(
      busy.has(rejectKey)
        ? '删除中…'
        : rejectConfirming
          ? '再点一次确认删除'
          : '删除',
      `btn btn-danger${rejectConfirming ? ' confirming' : ''}`,
      () => onReject(candidate),
      {
        disabled: isBusy,
        title: rejectConfirming
          ? '再次点击确认删除'
          : isRevision
            ? '删除后恢复原经验'
            : '删除后不进入经验库',
      },
    ),
  );

  return h(
    'article',
    { class: `item-card candidate-card${isRevision ? ' revision-card' : ''}` },
    h(
      'div',
      { class: 'item-head' },
      h(
        'div',
        { class: 'item-title-wrap' },
        isRevision
          ? h('span', {
              class: 'revision-badge',
              text: '修订已有经验',
              title: '批准后更新原经验，不新建经验',
            })
          : isCustom
            ? h('span', {
                class: 'custom-badge',
                text: '自定义经验',
                title: '由用户手动填写创建',
              })
            : null,
        h('h3', { class: 'item-title', text: candidate.title }),
        isCustom
          ? null
          : h('span', { class: `confidence-badge ${confidenceTone}`, text: `模型置信度 ${pct}%`, title: `置信度 ${candidate.confidence.toFixed(2)}` }),
      ),
    ),
    h('p', { class: 'item-desc', text: candidate.description }),
    isRevision
      ? h(
          'div',
          { class: 'revision-summary' },
          h('strong', {
            text: `将原地更新原经验「${originalLabel}」${
              originalSkill
                ? ` · 版本 v${originalSkill.version} → v${originalSkill.version + 1}`
                : ''
            }`,
          }),
          h('p', {
            text: `修订摘要：${candidate.revisionSummary || '模型未填写修订摘要'}`,
          }),
        )
      : null,
    pathWarnings.length > 0
      ? h('div', {
          class: 'path-warning',
          text: formatFixedPathWarning(pathWarnings),
        })
      : null,
    chipsRow('触发词', candidate.triggers, 'trigger'),
    chipsRow('同义问法 / 检索词', candidate.searchHints, 'hint'),
    chipsRow('标签', candidate.tags, 'tag'),
    candidate.evidence
      ? h('blockquote', { class: 'evidence', text: `依据：${candidate.evidence}` })
      : null,
    h(
      'div',
      { class: 'meta-group' },
      ...(isCustom
        ? [
            h(
              'div',
              { class: 'meta-inline' },
              h('span', {
                text: `自定义创建于 ${formatTime(candidate.createdAt)}`,
              }),
            ),
          ]
        : [
            metaLine('来源请求', candidate.prompt || '（空）', candidate.prompt),
            h(
              'div',
              { class: 'meta-inline' },
              h('span', { text: `会话 ${shortId(candidate.sessionId)}`, title: candidate.sessionId }),
              h('span', { text: `提炼于 ${formatTime(candidate.createdAt)}` }),
            ),
          ]),
    ),
    detailsBlock(
      `candidate:${candidate.id}`,
      isRevision ? '查看修订后的完整正文' : '查看提炼出的经验正文',
      h('pre', { class: 'skill-body', text: candidate.body }),
    ),
    actions,
  );
}

function renderCandidateDivider(count: number): HTMLElement {
  return h(
    'div',
    { class: `candidate-divider${count === 0 ? ' divider-empty' : ''}` },
    h('span', { class: 'candidate-divider-label', text: '待审核列表' }),
    h('span', {
      class: 'candidate-divider-line',
      attrs: { 'aria-hidden': 'true' },
    }),
    h('span', {
      class: 'candidate-divider-count',
      text: count > 0 ? `共 ${count} 条` : '暂无',
    }),
    button(
      '自定义经验',
      'btn btn-primary btn-small',
      () => openCustomExperience(),
      {
        disabled: customSaving,
        title: '手动填写一条自定义经验，保存后进入待审核列表',
      },
    ),
  );
}

function renderCandidates(current: LibraryState): HTMLElement {
  const pending = current.candidates.filter((item) => item.status === 'pending');
  const processed = mergeOlder(
    current.candidates.filter((item) => item.status !== 'pending'),
    olderProcessed,
  );
  const processedTotal = Math.max(
    current.stats.processedCandidatesTotal,
    processed.length,
  );
  const body: Child[] = [];

  const autoOff = current.settings.distillLevel === 'off';

  if (autoOff) {
    body.push(
      h(
        'div',
        { class: 'notice notice-blue' },
        h('span', {
          text: '已关闭自动提炼：不会自动生成候选，仍可在下方选择会话手动提炼。',
        }),
        button('前往设置', 'btn btn-primary btn-small', () => setActiveView('settings')),
      ),
    );
  }

  body.push(renderSessionDistill(current.settings.distillLevel));
  body.push(renderCandidateDivider(pending.length));

  if (pending.length === 0) {
    body.push(
      emptyBlock(
        '待',
        '暂无待审核候选',
        autoOff
          ? '点击上方「选择会话」手动提炼。'
          : '完成对话或从上方选择会话提炼后，候选会出现在这里。',
      ),
    );
  } else {
    body.push(h('div', { class: 'card-list' }, ...pending.map(renderCandidateCard)));
  }

  if (processed.length > 0) {
    const rows = processed.map((item) => {
      const approved = item.status === 'approved';
      const isRevision = item.type === 'revision';
      const statusText = isRevision
        ? approved
          ? '已应用修订'
          : '修订已删除'
        : approved
          ? '已批准'
          : '已删除';
      const statusDetail = isRevision
        ? approved
          ? '已原地更新原经验并保留历史版本'
          : `修订已删除：${item.rejectReason || '人工删除'}`
        : approved
          ? '已加入经验库'
          : item.rejectReason || '人工删除';
      return h(
        'div',
        { class: 'processed-row' },
        h('span', {
          class: `status-pill ${approved ? 'pill-green' : 'pill-gray'}`,
          text: statusText,
        }),
        h('span', { class: 'processed-title', text: item.title }),
        h('span', {
          class: 'processed-meta',
          text: `${statusDetail} · ${formatTime(item.decidedAt ?? item.createdAt)}`,
        }),
      );
    });
    const clearBusy = busy.has('clearProcessedCandidates');
    const clearConfirming = confirmDeleteId === CLEAR_PROCESSED_CANDIDATES_KEY;
    const clearProcessedBtn = button(
      clearBusy
        ? '清空中…'
        : clearConfirming
          ? '再点一次确认清空'
          : '清空',
      `btn btn-danger btn-small${clearConfirming ? ' confirming' : ''}`,
      () => onClearProcessedCandidates(),
      {
        disabled: clearBusy,
        title: clearConfirming
          ? `再次点击确认清空 ${processedTotal} 条已处理候选`
          : '清空已处理候选记录，不影响待审核候选与已沉淀经验',
      },
    );
    const processedContent: Child[] = [
      h('div', { class: 'processed-toolbar' }, clearProcessedBtn),
      h('div', { class: 'processed-list' }, ...rows),
    ];
    if (processed.length < processedTotal) {
      const loading = historyLoading.has('processedCandidates');
      processedContent.push(
        h(
          'div',
          { class: 'more-row' },
          button(
            loading
              ? '加载中…'
              : `加载更多（已显示 ${processed.length} / ${processedTotal} 条）`,
            'btn btn-small',
            () => {
              void loadMoreHistory('processedCandidates');
            },
            { disabled: loading },
          ),
        ),
      );
    }
    body.push(
      detailsBlock(
        'processed-candidates',
        `已处理候选（${processedTotal}）`,
        h('div', {}, ...processedContent),
      ),
    );
  }

  return section(
    'section-candidates',
    '待审核候选',
    '审核模型提炼的新经验与修订候选；批准后才会生效。',
    h('span', {
      class: `count-badge${pending.length > 0 ? ' count-amber' : ''}`,
      text: String(pending.length),
    }),
    body,
  );
}

// ─── 已沉淀经验库 ────────────────────────────────────────────────────

function renderSkillCard(
  skill: LearnedSkill,
  pendingRevision?: Candidate,
): HTMLElement {
  if (editDraft?.kind === 'skill' && editDraft.id === skill.id) {
    return renderSkillEdit(skill);
  }
  const toggleKey = `toggle:${skill.id}`;
  const deleteKey = `delete:${skill.id}`;
  const exportKey = `export:${skill.id}`;
  const dismissKey = `dismissOptimization:${skill.id}`;
  const modeKey = `mode:${skill.id}`;
  const approveRevisionKey = pendingRevision
    ? `approve:${pendingRevision.id}`
    : '';
  const rejectRevisionKey = pendingRevision
    ? `reject:${pendingRevision.id}`
    : '';
  const revisionBusy = pendingRevision
    ? busy.has(approveRevisionKey) || busy.has(rejectRevisionKey)
    : false;
  const isBusy =
    busy.has(toggleKey) ||
    busy.has(deleteKey) ||
    busy.has(exportKey) ||
    busy.has(dismissKey) ||
    busy.has(modeKey) ||
    editSaving ||
    revisionBusy;
  const confirming = confirmDeleteId === skill.id;

  const switchBtn = h('button', {
    class: `switch${skill.enabled ? ' on' : ''}`,
    type: 'button',
    title: skill.enabled ? '点击停用' : '点击启用',
    attrs: {
      role: 'switch',
      'aria-checked': String(skill.enabled),
      'aria-label': skill.enabled ? `停用经验：${skill.title}` : `启用经验：${skill.title}`,
    },
  });
  switchBtn.append(h('span', { class: 'switch-knob' }));
  switchBtn.disabled = isBusy;
  switchBtn.addEventListener('click', () => onToggleSkill(skill));

  const editBtn = button('编辑', 'btn btn-small', () => startEditSkill(skill), {
    disabled: isBusy,
    title: '修改经验内容',
  });

  const exportBtn = button(
    busy.has(exportKey) ? '导出中…' : '导出',
    'btn btn-small',
    () => {
      void onExportSkills(skill);
    },
    {
      disabled: isBusy,
      title: '导出这条经验为 .zhijian.json 经验包',
    },
  );

  const deleteBtn = button(
    busy.has(deleteKey) ? '删除中…' : confirming ? '再点一次确认删除' : '删除',
    `btn btn-danger btn-small${confirming ? ' confirming' : ''}`,
    () => onDeleteSkill(skill),
    {
      disabled: isBusy,
      title: confirming
        ? '再次点击确认删除'
        : '删除经验及其技能文件',
    },
  );

  const stats = skill.stats;
  const usefulRatePercent = Math.round(skillUsefulRate(stats) * 100);
  // 待优化（内容不准待修订）时即使历史统计达标也不展示「优质」，避免与暂停注入状态矛盾。
  const excellentBadge =
    isExcellentSkill(stats) && !skill.needsOptimization
      ? h(
          'span',
          {
            class: 'excellent-badge',
            title: `优质经验：注入 ${stats.injected} 次，有用 ${stats.useful} 次（有用率 ${usefulRatePercent}%），内容不准 ${stats.useless} 次。注入满 ${EXCELLENT_MIN_INJECTIONS} 次且有用率不低于 ${EXCELLENT_MIN_USEFUL_PERCENT}% 评为优质。`,
            attrs: {
              'aria-label': `优质经验，注入 ${stats.injected} 次，有用率 ${usefulRatePercent}%`,
            },
          },
          h(
            'span',
            { class: 'excellent-badge-inner' },
            renderMedalIcon(),
            h('span', { class: 'excellent-badge-text', text: '优质' }),
          ),
        )
      : null;
  const bodyChars = bodyCharCount(skill.body);
  const pathWarnings = findFixedPathWarnings([
    skill.title,
    skill.description,
    ...skill.searchHints,
    skill.body,
  ]);
  const usage = [`注入 ${stats.injected} 次`, `有用 ${stats.useful}`, `内容不准 ${stats.useless}`];
  if (stats.lastUsedAt) usage.push(`最近使用 ${formatTime(stats.lastUsedAt)}`);
  else usage.push('尚未被检索注入');

  const globalMode = state?.settings.matchMode ?? DEFAULT_SETTINGS.matchMode;
  const effectiveMode = effectiveSkillMatchMode(skill, globalMode);
  const modeSwitching = busy.has(modeKey);
  const modeRow = h(
    'div',
    { class: 'skill-mode-row' },
    h('span', { class: 'skill-mode-label', text: '匹配方式' }),
    h(
      'div',
      {
        class: 'skill-mode-seg',
        attrs: { role: 'group', 'aria-label': `匹配方式：${skill.title}` },
      },
      ...SKILL_MATCH_MODE_OPTIONS.map((option) => {
        const active = skill.matchMode === option.value;
        const btn = button(
          option.label,
          `skill-mode-btn${active ? ' active' : ''}`,
          () => onSetSkillMatchMode(skill, option.value),
          {
            disabled: isBusy || active,
            title:
              option.value === 'inherit'
                ? `跟随设置页主设置（当前为${effectiveModeLabel(globalMode)}）`
                : option.value === 'skill-list'
                  ? '设为 SKILL 模式：进入宿主 SKILL 列表，由 AI 按描述自主读取'
                  : '设为触发词模式：按触发词检索并在语义复核后注入',
          },
        );
        btn.setAttribute('aria-pressed', String(active));
        return btn;
      }),
    ),
    h('span', {
      class: 'skill-mode-effective',
      text: modeSwitching ? '切换中…' : `生效：${effectiveModeLabel(effectiveMode)}`,
      title:
        skill.matchMode === 'inherit'
          ? '跟随设置页主设置'
          : '单独设置，覆盖主设置',
    }),
  );
  const paused = skill.enabled && skill.needsOptimization;
  const status = !skill.enabled
    ? { cls: 'pill-gray', text: '已停用' }
    : skill.needsOptimization
      ? { cls: 'pill-amber', text: '待优化 · 暂停注入' }
      : { cls: 'pill-green', text: '已启用' };

  const revisionApproveLabel = busy.has(approveRevisionKey)
    ? '应用中…'
    : pendingRevision &&
        candidateFixedPathWarnings(pendingRevision).length > 0 &&
        approveWarned.has(pendingRevision.id)
      ? '确认批准修订'
      : '批准修订';
  const rejectRevisionConfirming = pendingRevision
    ? confirmDeleteId === rejectRevisionKey
    : false;
  const dismissLabel = busy.has(dismissKey)
    ? '处理中…'
    : skill.enabled
      ? '不修订，恢复注入'
      : '不修订，清除标记';
  const optimizationBanner = skill.needsOptimization
    ? h(
        'div',
        { class: 'optimization-banner' },
        h('strong', {
          text: skill.enabled
            ? '待优化 · 已暂停注入'
            : '待优化标记（当前已停用）',
        }),
        h('span', {
          text: pendingRevision
            ? `${skill.enabled ? '因「内容不准」已暂停注入' : '因「内容不准」待优化'}；待审核修订「${pendingRevision.title}」：${pendingRevision.revisionSummary || '模型未填写修订摘要'}`
            : skill.enabled
              ? '因「内容不准」已暂停注入；未找到待审核修订（可能生成失败或已处理），可直接不修订恢复注入，也可编辑经验或重新生成修订。'
              : '因「内容不准」标记待优化；未找到待审核修订（可能生成失败或已处理），可直接不修订清除标记，也可编辑经验或重新生成修订。',
        }),
        h(
          'div',
          { class: 'optimization-actions' },
          ...(pendingRevision
            ? [
                button(
                  revisionApproveLabel,
                  'btn btn-primary btn-small',
                  () => onApprove(pendingRevision),
                  {
                    disabled: isBusy,
                    title: `批准后原地更新原经验「${skill.title}」`,
                  },
                ),
                button(
                  busy.has(rejectRevisionKey)
                    ? '删除中…'
                    : rejectRevisionConfirming
                      ? '再点一次确认删除'
                      : '删除修订',
                  `btn btn-danger btn-small${rejectRevisionConfirming ? ' confirming' : ''}`,
                  () => onReject(pendingRevision),
                  {
                    disabled: isBusy,
                    title: rejectRevisionConfirming
                      ? '再次点击确认删除修订候选'
                      : '删除修订候选后恢复原经验注入',
                  },
                ),
              ]
            : [
                button(
                  dismissLabel,
                  'btn btn-primary btn-small',
                  () => onDismissOptimization(skill),
                  {
                    disabled: isBusy,
                    title: '清除待优化标记并恢复注入，不修改经验内容与历史反馈',
                  },
                ),
              ]),
        ),
      )
    : null;

  return h(
    'article',
    {
      class: `item-card skill-card${skill.enabled ? '' : ' skill-disabled'}${paused ? ' skill-paused' : ''}${excellentBadge ? ' has-excellent' : ''}`,
    },
    h(
      'div',
      { class: 'item-head' },
      h(
        'div',
        { class: 'item-title-wrap' },
        h('h3', { class: 'item-title', text: skill.title }),
        h('span', { class: `status-pill ${status.cls}`, text: status.text }),
        h('span', {
          class: 'version-pill',
          text: `版本 v${skill.version}`,
          title: '修改前自动保存旧版本',
        }),
      ),
      h(
        'div',
        { class: 'skill-head-right' },
        h(
          'div',
          { class: 'skill-controls' },
          switchBtn,
          editBtn,
          exportBtn,
          deleteBtn,
        ),
        excellentBadge,
      ),
    ),
    h('p', { class: 'item-desc', text: skill.description }),
    modeRow,
    optimizationBanner,
    pathWarnings.length > 0
      ? h('div', {
          class: 'path-warning',
          text: formatFixedPathWarning(pathWarnings),
        })
      : null,
    chipsRow('触发词', skill.triggers, 'trigger'),
    chipsRow('同义问法 / 检索词', skill.searchHints, 'hint'),
    chipsRow('标签', skill.tags, 'tag'),
    h(
      'div',
      { class: 'skill-stats' },
      ...usage.map((item) => h('span', { class: 'usage-pill', text: item })),
      h('span', {
        class: 'usage-pill',
        text: `正文 ${bodyChars} 字`,
        title: '不含空白字符',
      }),
    ),
    h(
      'div',
      { class: 'meta-group' },
      metaLine('来源请求', skill.sourcePrompt || '（空）', skill.sourcePrompt),
      h(
        'div',
        { class: 'meta-inline' },
        h('span', { text: `技能名 ${skill.name}` }),
        h('span', { text: `版本 v${skill.version}` }),
        h('span', { text: `沉淀于 ${formatTime(skill.createdAt)}` }),
      ),
    ),
    detailsBlock(
      `skill:${skill.id}`,
      `查看经验正文（${bodyChars} 字）`,
      h('pre', { class: 'skill-body', text: skill.body }),
    ),
  );
}

function renderImportPreviewSkill(
  skill: ExperienceImportPreviewSkill,
): HTMLElement {
  const conflict = skill.conflict;
  let statusLabel = '可导入';
  let statusClass = 'pill-green';
  if (conflict) {
    statusLabel = importStrategy === 'rename' ? '冲突 · 将重命名' : '冲突 · 将跳过';
    statusClass = 'pill-amber';
  }
  let conflictText = '';
  if (conflict) {
    conflictText =
      conflict.source === 'library'
        ? `与现有经验「${conflict.existingSkillTitle}」冲突：${conflict.reasons.join('、')}`
        : `与经验包内第 ${(conflict.packageIndex ?? 0) + 1} 条「${conflict.existingSkillTitle}」重复：${conflict.reasons.join('、')}`;
  }
  return h(
    'div',
    {
      class: `import-item${conflict ? ' import-item-conflict' : ''}`,
    },
    h(
      'div',
      { class: 'import-item-head' },
      h('strong', { class: 'import-item-title', text: skill.title }),
      h('span', { class: `status-pill ${statusClass}`, text: statusLabel }),
      h('span', {
        class: 'status-pill pill-gray',
        text: skill.enabled ? '启用' : '停用',
      }),
      h('span', {
        class: 'status-pill pill-gray',
        text: `匹配：${skillMatchModeLabel(skill.matchMode)}`,
      }),
    ),
    h('p', { class: 'item-desc', text: skill.description }),
    conflictText
      ? h('div', { class: 'import-conflict', text: conflictText })
      : null,
    h(
      'div',
      { class: 'skill-stats' },
      h('span', { class: 'usage-pill', text: `触发词 ${skill.triggers.length}` }),
      h('span', {
        class: 'usage-pill',
        text: `同义问法 / 检索词 ${skill.searchHints.length}`,
      }),
      h('span', { class: 'usage-pill', text: `标签 ${skill.tags.length}` }),
      h('span', { class: 'usage-pill', text: `正文 ${skill.bodyChars} 字` }),
      h('span', { class: 'usage-pill', text: `技能名 ${skill.name}` }),
    ),
  );
}

function renderImportPanel(panel: ImportPanelState): HTMLElement {
  const { preview } = panel;
  const executing = busy.has(IMPORT_EXECUTE_KEY);
  const loadingPreview = busy.has(IMPORT_PREVIEW_KEY);
  const disabled = executing || loadingPreview;
  const sourceName = preview.source.pluginName || preview.source.pluginId;
  const versionLabel = preview.source.pluginVersion
    ? ` v${preview.source.pluginVersion}`
    : '';
  const willImport =
    importStrategy === 'skip' ? preview.newCount : preview.skillCount;
  const confirmLabel = executing
    ? '导入中…'
    : willImport === 0
      ? '没有可导入的经验'
      : `确认导入（${willImport} 条）`;

  const strategyOption = (
    value: ImportConflictStrategy,
    title: string,
    hint: string,
  ): HTMLElement => {
    const input = h('input', {
      type: 'radio',
      attrs: { name: 'import-strategy', value },
    });
    input.checked = importStrategy === value;
    input.disabled = disabled;
    input.addEventListener('change', () => {
      if (!input.checked || importStrategy === value) return;
      importStrategy = value;
      render();
    });
    return h(
      'label',
      {
        class: `import-option${importStrategy === value ? ' selected' : ''}`,
      },
      input,
      h(
        'span',
        { class: 'import-option-text' },
        h('strong', { text: title }),
        h('span', { text: hint }),
      ),
    );
  };

  return h(
    'div',
    { class: 'import-panel' },
    h(
      'div',
      { class: 'import-head' },
      h(
        'div',
        { class: 'import-heading' },
        h('strong', { text: `导入预览 · ${panel.fileName}` }),
        h('p', {
          class: 'import-meta',
          text: `来源：${sourceName}${versionLabel} · 导出于 ${formatTime(preview.exportedAt)}`,
        }),
      ),
      button('取消', 'btn btn-small', closeImportPanel, {
        disabled: executing,
      }),
    ),
    h(
      'div',
      { class: 'skill-stats' },
      h('span', { class: 'usage-pill', text: `共 ${preview.skillCount} 条` }),
      h('span', { class: 'usage-pill', text: `可新增 ${preview.newCount} 条` }),
      h('span', {
        class: `usage-pill${preview.conflictCount > 0 ? ' import-usage-warn' : ''}`,
        text: `冲突 ${preview.conflictCount} 条`,
      }),
    ),
    h('p', {
      class: 'edit-note',
      text: '仅导入经验内容、检索字段与单条匹配方式，不包含反馈统计、历史版本与注入记录。',
    }),
    h(
      'div',
      { class: 'import-list' },
      ...preview.skills.map(renderImportPreviewSkill),
    ),
    preview.conflictCount > 0
      ? h(
          'div',
          { class: 'import-strategies' },
          h('strong', { class: 'import-strategy-title', text: '冲突处理方式' }),
          strategyOption(
            'skip',
            '跳过重复项',
            '保留现有经验，不导入冲突条目（默认）。',
          ),
          strategyOption(
            'rename',
            '重命名保留',
            '为冲突条目生成新的技能名与标题后缀，作为副本导入。',
          ),
        )
      : null,
    h(
      'div',
      { class: 'import-actions' },
      button('取消', 'btn', closeImportPanel, {
        disabled: executing,
      }),
      button(confirmLabel, 'btn btn-primary', onConfirmImport, {
        disabled: disabled || willImport === 0,
        title:
          willImport === 0
            ? '当前冲突项都会被跳过，没有可新增的经验'
            : '导入经验包',
      }),
    ),
  );
}

function renderSkills(current: LibraryState): HTMLElement {
  const skills = current.skills;
  const pendingRevisions = new Map<string, Candidate>();
  for (const candidate of current.candidates) {
    if (candidate.status !== 'pending' || candidate.type !== 'revision') {
      continue;
    }
    const skillId = candidate.revisionOfSkillId;
    if (skillId && !pendingRevisions.has(skillId)) {
      pendingRevisions.set(skillId, candidate);
    }
  }
  const totalBodyChars = skills.reduce(
    (sum, skill) => sum + bodyCharCount(skill.body),
    0,
  );
  const averageBodyChars =
    skills.length > 0 ? Math.round(totalBodyChars / skills.length) : 0;
  const panels: Child[] = [];
  if (importError) {
    panels.push(
      h(
        'div',
        { class: 'notice notice-error' },
        h('span', { text: importError }),
        button('关闭', 'btn btn-small', () => {
          importError = '';
          render();
        }),
      ),
    );
  }
  if (importPanel) panels.push(renderImportPanel(importPanel));

  const skillContent: Child[] =
    skills.length === 0
      ? [
          emptyBlock(
            '库',
            '经验库还是空的',
            '批准候选后，经验会出现在这里；也可以从 .zhijian.json 导入经验包。',
          ),
        ]
      : [
          h(
            'div',
            { class: 'skill-stats skills-summary', attrs: { 'aria-label': '已沉淀经验正文字数统计' } },
            h('span', { class: 'usage-pill', text: `共 ${skills.length} 条经验` }),
            h('span', {
              class: 'usage-pill',
              text: `正文合计 ${totalBodyChars} 字`,
              title: '含已停用经验，不含空白字符',
            }),
            h('span', {
              class: 'usage-pill',
              text: `平均每条约 ${averageBodyChars} 字`,
              title: '按条目数平均',
            }),
          ),
          h('div', { class: 'card-list' }, ...skills.map((skill) =>
            renderSkillCard(skill, pendingRevisions.get(skill.id)),
          )),
        ];

  const body = h('div', { class: 'skills-body' }, ...panels, ...skillContent);
  const headerActions = h(
    'div',
    { class: 'skills-actions' },
    button(
      busy.has(IMPORT_PREVIEW_KEY) ? '读取中…' : '导入经验',
      'btn btn-small',
      chooseImportFile,
      {
        disabled:
          busy.has(IMPORT_PREVIEW_KEY) || busy.has(IMPORT_EXECUTE_KEY),
        title: '从 .zhijian.json 经验包导入经验',
      },
    ),
    button(
      busy.has(EXPORT_ALL_KEY) ? '导出中…' : '导出全部',
      'btn btn-small',
      () => {
        void onExportSkills();
      },
      {
        disabled: skills.length === 0 || busy.has(EXPORT_ALL_KEY),
        title: '导出全部经验为 .zhijian.json 经验包',
      },
    ),
  );

  const overrideCount = overrideSkillCount(current);
  return section(
    'section-skills',
    '已沉淀经验库',
    `管理所有工作区共享的已批准经验；每条经验可单独设置匹配方式，默认跟随主设置（${effectiveModeLabel(current.settings.matchMode)}）。${
      overrideCount > 0 ? `当前有 ${overrideCount} 条经验单独设置。` : ''
    }`,
    h('span', { class: 'count-badge', text: `${current.stats.skillsEnabled}/${current.stats.skillsTotal}` }),
    body,
    '',
    headerActions,
  );
}

// ─── 经验注入记录 ────────────────────────────────────────────────────

function ruleItem(signal: string, weight: string, detail: string): HTMLElement {
  return h(
    'div',
    { class: 'rule-item' },
    h('div', { class: 'rule-top' }, h('strong', { text: signal }), h('span', { class: 'rule-weight', text: weight })),
    h('p', { class: 'rule-detail', text: detail }),
  );
}

/**
 * 打分与判定规则（页面只展示精简版，完整原理保留在这里）：
 *
 * 1. 四路信号与权重
 *    - 触发词命中 +0.40：请求中出现任一触发词给满。匹配时忽略「的/张」等虚词量词与「查/查询/查看/看看」等动作说法差异，
 *      支持整词、逐段或中文逐字 / 英文逐词匹配。
 *    - 标题/描述/同义问法关键词 最高 +0.30：标题、描述与同义问法/检索词同池去重后与请求共有的关键词；命中 1 个得 0.15，
 *      2 个及以上给满。保留「卡/票/单」等有实际含义的单字对象词。
 *    - 标签命中 +0.15：请求中出现任一标签给满。
 *    - 历史反馈 最高 +0.15：0.15 × (有用+1) / (有用+内容不准+2)；无反馈时按中性 +0.08；「不该匹配」不改变本项。
 *
 * 2. 判定流程
 *    每条启用经验独立打分并从高到低排序，按两位小数与阈值比较。总分达到阈值且未超出每轮上限的候选，开启语义复核时
 *    会合并为一次模型请求逐条确认是否适用；未达阈值、超出上限、语义复核不适用或复核失败都不注入。
 *
 * 3. 反馈含义
 *    - 不该匹配（mismatch）：话术级反馈。按规范化后的当前请求话术（忽略大小写、空白与常见标点差异）记录屏蔽关系，
 *      下次相同话术直接屏蔽这条经验，不降低经验评分，也不影响其他话术。
 *    - 内容不准（useless）：经验级负反馈。计入历史反馈降低后续评分，标记待优化并暂停检索注入与运行时技能加载，
 *      同时触发一次基于对应会话轨迹的修订候选生成；同一经验已有待审核修订时不重复调用模型。
 *    - 修订候选批准后原地更新原经验并保留历史版本；删除修订、手动编辑该经验，或把反馈改为「有用 / 不该匹配」且
 *      没有待审核修订时，解除待优化并恢复注入。
 *
 * 4. 分词与否定过滤
 *    关键词按英文词与中文分词切分，保留有实际含义的单字领域词，过滤虚词、量词与泛动词，不生成跨词 2-gram
 *    （避免「看看邮箱」切出「看邮」这类噪声）；触发词和标签匹配支持整串、逐段、中文逐字 / 英文逐词兜底。
 *    请求中明显的否定表达（如「不要」「不用」「别」）及其后的内容不参与匹配，避免反向请求命中经验；
 *    这是基于否定词的规则判断，复杂句式仍可能误判。
 */
function renderRulesCard(current: LibraryState): HTMLElement {
  return h(
    'div',
    { class: 'rules-card' },
    h(
      'div',
      { class: 'rules-head' },
      h('strong', { text: '打分与判定规则' }),
      h('span', {
        class: 'rules-note',
        text: `当前阈值 ${current.settings.threshold.toFixed(2)} · 每轮最多注入 ${current.settings.maxInject} 条 · 语义复核${current.settings.semanticGate ? '开启' : '关闭'}`,
      }),
    ),
    h(
      'div',
      { class: 'rules-grid' },
      ruleItem('触发词命中', '+0.40', '命中任一触发词'),
      ruleItem('标题/描述/关键词', '最高 +0.30', '命中 1 个 +0.15，2 个及以上 +0.30'),
      ruleItem('标签命中', '+0.15', '命中任一标签'),
      ruleItem('历史反馈', '最高 +0.15', '有用加分，内容不准扣分'),
    ),
    h('p', {
      class: 'rules-foot',
      text: '适用于生效匹配方式为触发词模式的启用经验；达到阈值后按每轮上限注入，开启语义复核时由模型确认是否适用。',
    }),
  );
}

const FEEDBACK_LABELS: Record<FeedbackVerdict, string> = {
  useful: '有用',
  useless: '内容不准',
  mismatch: '不该匹配',
};

function renderConsideredRow(decision: RecallDecision, row: ConsideredSkill): HTMLElement {
  const promptBlocked =
    !row.injected &&
    row.reasons.some((reason) =>
      reason.startsWith('此前已将当前话术反馈为「不该匹配」'),
    );
  const semanticFailed =
    row.passed &&
    !row.injected &&
    row.reasons.some((reason) => reason.startsWith('语义复核失败'));
  const semanticRejected =
    row.passed &&
    !row.injected &&
    row.reasons.some((reason) => reason.startsWith('语义复核：不适用'));
  const semanticBlocked = semanticFailed || semanticRejected;
  const demoted = semanticBlocked || promptBlocked;
  const status = row.injected
    ? { cls: 'pill-green', text: '已注入' }
    : promptBlocked
      ? { cls: 'pill-amber', text: '话术已屏蔽 · 未注入' }
      : semanticFailed
        ? { cls: 'pill-amber', text: '语义复核失败 · 未注入' }
        : semanticRejected
          ? { cls: 'pill-amber', text: '语义复核未通过' }
          : row.passed
            ? { cls: 'pill-amber', text: '达阈值 · 超出上限' }
            : { cls: 'pill-gray', text: '未达阈值' };

  const fill = h('div', {
    class: `score-fill ${row.injected ? 'fill-green' : row.passed && !demoted ? 'fill-amber' : 'fill-gray'}`,
  });
  fill.style.width = `${Math.max(0, Math.min(100, row.score * 100))}%`;
  const marker = h('div', {
    class: 'score-marker',
    title: `本轮阈值 ${decision.threshold.toFixed(2)}`,
  });
  marker.style.left = `${Math.max(0, Math.min(100, decision.threshold * 100))}%`;

  const bar = h(
    'div',
    { class: 'score-bar' },
    h('div', { class: 'score-track' }, fill, marker),
    h(
      'div',
      { class: 'score-scale' },
      h('span', { text: '0' }),
      h('span', { class: 'score-threshold-label', text: `阈值 ${decision.threshold.toFixed(2)}` }),
      h('span', { text: '1.0' }),
    ),
  );

  const reasons = h(
    'ul',
    { class: 'reasons' },
    ...row.reasons.map((reason, index) =>
      h('li', {
        class: index === row.reasons.length - 1 ? 'reason-final' : '',
        text: reason,
      }),
    ),
  );

  let feedbackArea: Child = null;
  const rowSkill = state?.skills.find((item) => item.id === row.skillId);
  const feedbackAvailable =
    !state ||
    !rowSkill ||
    effectiveSkillMatchMode(rowSkill, state.settings.matchMode) === 'inject';
  if (row.injected && !feedbackAvailable) {
    feedbackArea = h(
      'div',
      { class: 'feedback-row feedback-row-note' },
      h('span', {
        class: 'feedback-label',
        text: '该经验当前生效为 SKILL 模式，历史注入记录不再提供触发词反馈；可在「已沉淀经验」将匹配方式改为触发词模式后再反馈。',
      }),
    );
  }
  if (row.injected && feedbackAvailable) {
    const fbKey = `feedback:${decision.id}:${row.skillId}`;
    const reviseKey = `revise:${decision.id}:${row.skillId}`;
    const reviseBusy = busy.has(reviseKey);
    const fbBusy = busy.has(fbKey) || reviseBusy;
    const pendingRevision =
      row.feedback === 'useless' &&
      Boolean(
        state?.candidates.some(
          (item) =>
            item.status === 'pending' &&
            item.type === 'revision' &&
            item.revisionOfSkillId === row.skillId,
        ),
      );
    const usefulBtn = button(
      row.feedback === 'useful' ? '👍 已标记有用' : '👍 有用',
      'btn btn-primary btn-small',
      () => onFeedback(decision.id, row.skillId, 'useful'),
      { disabled: fbBusy || row.feedback === 'useful' },
    );
    const mismatchBtn = button(
      row.feedback === 'mismatch' ? '🚫 已标记不该匹配' : '🚫 不该匹配',
      'btn btn-danger btn-small',
      () => onFeedback(decision.id, row.skillId, 'mismatch'),
      {
        disabled: fbBusy || row.feedback === 'mismatch',
        title: '仅屏蔽这条话术，不降低经验评分',
      },
    );
    const uselessBtn = button(
      row.feedback === 'useless' ? '⚠️ 已标记内容不准' : '⚠️ 内容不准',
      'btn btn-danger btn-small',
      () => onFeedback(decision.id, row.skillId, 'useless'),
      {
        disabled: fbBusy || row.feedback === 'useless',
        title: '经验内容不准：降低评分、暂停注入并生成修订候选',
      },
    );
    const feedbackLabel =
      row.feedback === 'mismatch'
        ? '仅屏蔽该话术'
        : row.feedback === 'useless'
          ? pendingRevision
            ? '已暂停注入，待审核修订中'
            : '降低评分并暂停注入'
          : '提升检索评分';
    const reviseBtn =
      row.feedback === 'useless'
        ? button(
            reviseBusy ? '生成中…' : '生成修订候选',
            'btn btn-primary btn-small',
            () => onRevise(decision.id, row.skillId),
            {
              disabled: fbBusy,
              title: pendingRevision
                ? '已有待审核修订，请到「待审核候选」处理'
                : '根据本次会话生成修订候选',
            },
          )
        : null;
    feedbackArea = h(
      'div',
      { class: 'feedback-row' },
      h('span', {
        class: 'feedback-label',
        text: reviseBusy
          ? '正在生成修订候选…'
          : fbBusy
            ? '正在记录反馈…'
            : row.feedback
              ? `已反馈：${FEEDBACK_LABELS[row.feedback]}（${feedbackLabel}，可更改）`
              : '反馈：',
      }),
      h(
        'div',
        { class: 'feedback-actions' },
        usefulBtn,
        mismatchBtn,
        uselessBtn,
        reviseBtn,
      ),
    );
  }

  return h(
    'div',
    { class: `considered-row${row.injected ? ' considered-injected' : ''}` },
    h(
      'div',
      { class: 'considered-head' },
      h(
        'div',
        { class: 'considered-title-wrap' },
        h('strong', { class: 'considered-title', text: row.title }),
        h('code', { class: 'considered-name', text: row.name }),
      ),
      h(
        'div',
        { class: 'considered-scores' },
        h('span', { class: `score-value${row.passed && !demoted ? ' score-pass' : ''}`, text: row.score.toFixed(2) }),
        h('span', { class: `status-pill ${status.cls}`, text: status.text }),
      ),
    ),
    bar,
    reasons,
    feedbackArea,
  );
}

function renderSkillListNotice(): HTMLElement {
  return h(
    'div',
    { class: 'rules-card' },
    h(
      'div',
      { class: 'rules-head' },
      h('strong', { text: '当前启用经验均为 SKILL 模式' }),
      h('span', { class: 'rules-note', text: '不产生新的注入记录' }),
    ),
    h('p', {
      class: 'rules-foot',
      text: '启用且未待优化的经验均为 SKILL 模式（跟随主设置或单独设置）：作为技能进入宿主 SKILL 列表，AI 每轮根据名称与描述自主决定是否读取正文；不执行触发词检索、语义复核与上下文注入，触发词、阈值、每轮上限、语义复核与正文上限均不生效。历史注入记录仍可查看；可在「已沉淀经验」将某条经验改为触发词模式，或在设置中切换主设置。',
    }),
  );
}

function renderDecisionCard(decision: RecallDecision): HTMLElement {
  const injectedCount = decision.considered.filter((item) => item.injected).length;
  const injected = decision.decision === 'injected';
  const deleteKey = `deleteDecision:${decision.id}`;
  const deleteBusy = busy.has(deleteKey);
  const deleteConfirming = confirmDeleteId === decision.id;
  const deleteBtn = button(
    deleteBusy ? '删除中…' : deleteConfirming ? '再点一次确认删除' : '删除',
    `btn btn-danger btn-small${deleteConfirming ? ' confirming' : ''}`,
    () => onDeleteDecision(decision),
    {
      disabled: deleteBusy,
      title: deleteConfirming
        ? '再次点击确认删除'
        : '删除记录，不影响经验统计与屏蔽',
    },
  );

  const rows: Child[] =
    decision.considered.length === 0
      ? [
          h(
            'div',
            { class: 'decision-empty' },
            h('span', { text: '本轮没有可评估的经验。' }),
            h('span', { text: '批准经验后再发起对话即可看到打分。' }),
          ),
        ]
      : decision.considered.map((row) => renderConsideredRow(decision, row));

  return h(
    'article',
    { class: `decision-card${injected ? ' decision-injected' : ''}` },
    h(
      'div',
      { class: 'decision-head' },
      h(
        'div',
        { class: 'decision-head-main' },
        h('span', {
          class: `status-pill ${injected ? 'pill-green' : 'pill-gray'}`,
          text: injected ? `已注入 ${injectedCount} 条` : '未注入',
        }),
        h('span', { class: 'decision-time', text: formatTime(decision.at) }),
        h('span', { class: 'decision-session', text: `会话 ${shortId(decision.sessionId)}`, title: decision.sessionId }),
      ),
      h(
        'div',
        { class: 'decision-head-actions' },
        h('div', {
          class: 'decision-meta',
          text: `阈值 ${decision.threshold.toFixed(2)} · 注入 ${decision.injectedChars} 字`,
        }),
        deleteBtn,
      ),
    ),
    h(
      'div',
      { class: 'decision-prompt' },
      h('span', { class: 'decision-prompt-label', text: '用户请求' }),
      h('p', { text: decision.prompt || '（空请求）', title: decision.prompt }),
    ),
    h('div', { class: 'decision-summary', text: decision.summary }),
    // 每条记录的逐条打分与判定依据默认折叠，点击后再展开，避免长列表全部铺开。
    detailsBlock(
      `decision:${decision.id}`,
      `查看逐条打分与判定依据（评估 ${decision.considered.length} 条${injectedCount > 0 ? `，注入 ${injectedCount} 条` : ''}）`,
      h('div', { class: 'considered-list' }, ...rows),
    ),
  );
}

/** 经验注入记录的筛选选项：按用户列出的顺序排列未注入 / 已注入 / 全部。 */
const DECISION_FILTER_OPTIONS: ReadonlyArray<{
  value: DecisionFilter;
  label: string;
}> = [
  { value: 'none', label: '未注入' },
  { value: 'injected', label: '已注入' },
  { value: 'all', label: '全部' },
];

interface DecisionView {
  filtering: boolean;
  items: RecallDecision[];
  total: number;
}

/** 当前渲染使用的经验注入记录：筛选/搜索生效时用服务端结果，否则用首屏与分页缓存。 */
function decisionViewData(current: LibraryState): DecisionView {
  if (decisionFilterActive()) {
    return {
      filtering: true,
      items: decisionSearchItems,
      total: decisionSearchTotal,
    };
  }
  const items = mergeOlder(current.decisions, olderDecisions);
  return {
    filtering: false,
    items,
    total: Math.max(current.stats.decisionsTotal, items.length),
  };
}

function decisionFilterCountText(): string {
  if (!decisionFilterActive()) return '';
  if (decisionSearchLoading || decisionSearchTimer !== null) return '筛选中…';
  if (decisionSearchError) return '查询失败';
  return `匹配 ${decisionSearchTotal} 条`;
}

/** 局部更新筛选栏状态（按钮高亮、清除按钮、匹配计数），不重建搜索输入框。 */
function updateDecisionFilterBar(): void {
  if (activeView !== 'decisions') return;
  const count = document.querySelector<HTMLElement>('.list-filter-count');
  if (count) {
    const text = decisionFilterCountText();
    count.hidden = text.length === 0;
    count.textContent = text;
  }
  const clearBtn =
    document.querySelector<HTMLButtonElement>('.list-search-clear');
  if (clearBtn) clearBtn.hidden = decisionQuery.length === 0;
  document
    .querySelectorAll<HTMLButtonElement>('.list-filter-btn')
    .forEach((btn) => {
      if (btn.dataset.decisionFilter === undefined) return;
      const selected = btn.dataset.decisionFilter === decisionFilter;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });
}

/** 局部刷新筛选栏与结果列表，保持搜索框焦点与光标位置。 */
function refreshDecisionResults(): void {
  if (activeView !== 'decisions' || !state) return;
  updateDecisionFilterBar();
  const root = document.getElementById('decision-results-root');
  if (!root) return;
  root.replaceChildren(...renderDecisionResults(state, decisionViewData(state)));
}

function renderDecisionToolbar(): HTMLElement {
  const filterButtons = DECISION_FILTER_OPTIONS.map((option) => {
    const selected = decisionFilter === option.value;
    const btn = button(
      option.label,
      `segment list-filter-btn${selected ? ' active' : ''}`,
      () => onDecisionFilterChange(option.value),
    );
    btn.dataset.decisionFilter = option.value;
    btn.setAttribute('aria-pressed', String(selected));
    return btn;
  });
  const searchInput = h('input', {
    class: 'text-input list-search-input',
    attrs: {
      type: 'text',
      placeholder: '搜索用户请求…',
      'aria-label': '搜索用户请求',
      maxlength: 200,
      autocomplete: 'off',
      spellcheck: 'false',
    },
  });
  searchInput.value = decisionQuery;
  const clearBtn = h('button', {
    class: 'list-search-clear',
    text: '×',
    type: 'button',
    title: '清空搜索',
    attrs: { 'aria-label': '清空搜索' },
  });
  clearBtn.hidden = decisionQuery.length === 0;
  clearBtn.addEventListener('click', () => {
    decisionQuery = '';
    searchInput.value = '';
    if (decisionSearchTimer !== null) {
      window.clearTimeout(decisionSearchTimer);
      decisionSearchTimer = null;
    }
    decisionsExpanded = false;
    updateDecisionFilterBar();
    void queryDecisionSearch({ reset: true });
    searchInput.focus();
  });
  searchInput.addEventListener('compositionstart', () => {
    decisionComposing = true;
  });
  searchInput.addEventListener('compositionend', () => {
    decisionComposing = false;
    decisionQuery = searchInput.value;
    scheduleDecisionSearch();
    updateDecisionFilterBar();
  });
  searchInput.addEventListener('input', () => {
    decisionQuery = searchInput.value;
    // 先安排防抖查询再刷新筛选栏，防抖期间计数立即显示「筛选中…」而不是旧结果。
    if (!decisionComposing) scheduleDecisionSearch();
    updateDecisionFilterBar();
  });
  const countText = decisionFilterCountText();
  const count = h('span', {
    class: 'list-filter-count',
    text: countText,
  });
  count.hidden = countText.length === 0;
  return h(
    'div',
    { class: 'list-toolbar' },
    h(
      'div',
      {
        class: 'segmented list-filter-seg',
        attrs: { role: 'group', 'aria-label': '按注入状态筛选' },
      },
      ...filterButtons,
    ),
    h('div', { class: 'list-search' }, searchInput, clearBtn),
    count,
  );
}

/** 渲染经验注入记录的结果区：搜索状态、空状态、卡片列表与分页按钮。 */
function renderDecisionResults(
  current: LibraryState,
  view: DecisionView,
): HTMLElement[] {
  if (view.filtering) {
    if (decisionSearchError) {
      return [
        h(
          'div',
          { class: 'list-search-state' },
          h('span', { text: `查询失败：${decisionSearchError}` }),
          button('重试', 'btn btn-small', () => {
            void queryDecisionSearch({ reset: true });
          }),
        ),
      ];
    }
    if (decisionSearchLoading && view.items.length === 0) {
      return [
        h('div', {
          class: 'list-search-state',
          text: '正在筛选经验注入记录…',
        }),
      ];
    }
  }
  if (view.total === 0) {
    const onlySkillList = onlySkillListActive(current);
    return [
      view.filtering
        ? emptyBlock(
            '筛',
            '没有匹配的注入记录',
            '换个关键词，或调整筛选条件后再试。',
          )
        : emptyBlock(
            '决',
            onlySkillList ? '当前启用经验均为 SKILL 模式' : '还没有经验注入记录',
            onlySkillList
              ? '经验由 AI 每轮按描述自主匹配并读取，不再按触发词检索注入。'
              : '发送一条消息后，这里会记录本轮经验检索与注入结果。',
          ),
    ];
  }
  const visible = decisionsExpanded
    ? view.items
    : view.items.slice(0, DECISION_PREVIEW_LIMIT);
  const nodes: HTMLElement[] = [
    h('div', { class: 'card-list' }, ...visible.map(renderDecisionCard)),
  ];
  const moreButtons: HTMLButtonElement[] = [];
  if (!decisionsExpanded) {
    if (view.total > DECISION_PREVIEW_LIMIT) {
      moreButtons.push(
        button(
          `显示更早的 ${view.total - DECISION_PREVIEW_LIMIT} 条`,
          'btn',
          () => {
            decisionsExpanded = true;
            render();
          },
        ),
      );
    }
  } else {
    if (view.items.length < view.total) {
      const loading = view.filtering
        ? decisionSearchLoading
        : historyLoading.has('decisions');
      moreButtons.push(
        button(
          loading
            ? '加载中…'
            : `加载更多（已显示 ${view.items.length} / ${view.total} 条）`,
          'btn',
          () => {
            if (view.filtering) void queryDecisionSearch({ reset: false });
            else void loadMoreHistory('decisions');
          },
          { disabled: loading },
        ),
      );
    }
    moreButtons.push(
      button('收起较早记录', 'btn', () => {
        decisionsExpanded = false;
        render();
      }),
    );
  }
  if (moreButtons.length > 0) {
    nodes.push(h('div', { class: 'more-row' }, ...moreButtons));
  }
  return nodes;
}

function renderDecisions(current: LibraryState): HTMLElement {
  const totalAll = Math.max(
    current.stats.decisionsTotal,
    current.decisions.length,
  );
  const onlySkillList = onlySkillListActive(current);
  const body: Child[] = [
    onlySkillList ? renderSkillListNotice() : renderRulesCard(current),
  ];
  if (totalAll > 0) body.push(renderDecisionToolbar());
  body.push(
    h(
      'div',
      {
        class: 'list-results-root',
        attrs: { id: 'decision-results-root' },
      },
      ...renderDecisionResults(current, decisionViewData(current)),
    ),
  );
  const bulkBusy = busy.has('deleteAllDecisions');
  const bulkConfirming = confirmDeleteId === BULK_DELETE_DECISIONS_KEY;
  const bulkDeleteBtn =
    totalAll > 0
      ? button(
          bulkBusy
            ? '删除中…'
            : bulkConfirming
              ? '再点一次确认全部删除'
              : '全部删除',
          `btn btn-danger btn-small${bulkConfirming ? ' confirming' : ''}`,
          () => onDeleteAllDecisions(),
          {
            disabled: bulkBusy,
            title: bulkConfirming
              ? `再次点击确认删除全部 ${totalAll} 条记录`
              : '删除全部记录，不影响经验统计与屏蔽',
          },
        )
      : null;
  return section(
    'section-decisions',
    '经验注入记录',
    onlySkillList
      ? '当前启用经验均为 SKILL 模式，不产生新的检索注入记录；历史记录仍可查看。'
      : '查看每轮经验检索、打分与注入结果，并提交反馈。',
    h('span', { class: 'count-badge', text: String(totalAll) }),
    body,
    '',
    bulkDeleteBtn,
  );
}

// ─── 经验生成记录 ────────────────────────────────────────────────────

const OUTCOME_LABELS: Record<CollectionOutcome, { text: string; cls: string }> = {
  'candidate-created': { text: '已生成候选', cls: 'pill-green' },
  'no-experience': { text: '无需沉淀', cls: 'pill-gray' },
  'too-short': { text: '片段过短', cls: 'pill-gray' },
  duplicate: { text: '重复候选', cls: 'pill-amber' },
  'model-error': { text: '模型调用失败', cls: 'pill-red' },
  'trace-error': { text: '轨迹读取失败', cls: 'pill-red' },
};

function renderCollectionRow(record: CollectionRecord): HTMLElement {
  const outcome = OUTCOME_LABELS[record.outcome] ?? {
    text: record.outcome,
    cls: 'pill-gray',
  };
  const deleteKey = `deleteCollection:${record.id}`;
  const deleteBusy = busy.has(deleteKey);
  const deleteConfirming = confirmDeleteId === record.id;
  const deleteBtn = button(
    deleteBusy ? '删除中…' : deleteConfirming ? '再点一次确认删除' : '删除',
    `btn btn-danger btn-small log-delete${deleteConfirming ? ' confirming' : ''}`,
    () => onDeleteCollection(record),
    {
      disabled: deleteBusy,
      title: deleteConfirming
        ? '再次点击确认删除'
        : '删除记录，不影响已生成的候选',
    },
  );
  return h(
    'div',
    { class: 'log-row' },
    h('div', { class: 'log-time', text: formatTime(record.at) }),
    h('span', { class: `status-pill ${outcome.cls} log-outcome`, text: outcome.text }),
    h(
      'div',
      { class: 'log-main' },
      h('div', { class: 'log-prompt', text: record.prompt || '（空请求）', title: record.prompt }),
      h('div', { class: 'log-detail', text: record.detail || '—' }),
      h('div', {
        class: 'log-meta',
        text:
          record.origin === 'session'
            ? `整会话提炼 · 会话 ${shortId(record.sessionId)}`
            : `会话 ${shortId(record.sessionId)}`,
      }),
    ),
    deleteBtn,
  );
}

/** 经验生成记录的筛选选项：非全部状态在前，「全部」放在最后，与经验注入记录保持一致。 */
const COLLECTION_FILTER_OPTIONS: ReadonlyArray<{
  value: CollectionFilter;
  label: string;
}> = [
  { value: 'created', label: '已生成候选' },
  { value: 'skipped', label: '未生成' },
  { value: 'failed', label: '失败' },
  { value: 'all', label: '全部' },
];

interface CollectionView {
  filtering: boolean;
  items: CollectionRecord[];
  total: number;
}

/** 当前渲染使用的经验生成记录：筛选/搜索生效时用服务端结果，否则用首屏与分页缓存。 */
function collectionViewData(current: LibraryState): CollectionView {
  if (collectionFilterActive()) {
    return {
      filtering: true,
      items: collectionSearchItems,
      total: collectionSearchTotal,
    };
  }
  const items = mergeOlder(current.collections, olderCollections);
  return {
    filtering: false,
    items,
    total: Math.max(current.stats.collectionsTotal, items.length),
  };
}

function collectionFilterCountText(): string {
  if (!collectionFilterActive()) return '';
  if (collectionSearchLoading || collectionSearchTimer !== null) return '筛选中…';
  if (collectionSearchError) return '查询失败';
  return `匹配 ${collectionSearchTotal} 条`;
}

/** 局部更新筛选栏状态（按钮高亮、清除按钮、匹配计数），不重建搜索输入框。 */
function updateCollectionFilterBar(): void {
  if (activeView !== 'collections') return;
  const count = document.querySelector<HTMLElement>('.list-filter-count');
  if (count) {
    const text = collectionFilterCountText();
    count.hidden = text.length === 0;
    count.textContent = text;
  }
  const clearBtn =
    document.querySelector<HTMLButtonElement>('.list-search-clear');
  if (clearBtn) clearBtn.hidden = collectionQuery.length === 0;
  document
    .querySelectorAll<HTMLButtonElement>('.list-filter-btn')
    .forEach((btn) => {
      if (btn.dataset.collectionFilter === undefined) return;
      const selected = btn.dataset.collectionFilter === collectionFilter;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });
}

/** 局部刷新筛选栏与结果列表，保持搜索框焦点与光标位置。 */
function refreshCollectionResults(): void {
  if (activeView !== 'collections' || !state) return;
  updateCollectionFilterBar();
  const root = document.getElementById('collection-results-root');
  if (!root) return;
  root.replaceChildren(
    ...renderCollectionResults(state, collectionViewData(state)),
  );
}

function renderCollectionToolbar(): HTMLElement {
  const filterButtons = COLLECTION_FILTER_OPTIONS.map((option) => {
    const selected = collectionFilter === option.value;
    const btn = button(
      option.label,
      `segment list-filter-btn${selected ? ' active' : ''}`,
      () => onCollectionFilterChange(option.value),
    );
    btn.dataset.collectionFilter = option.value;
    btn.setAttribute('aria-pressed', String(selected));
    return btn;
  });
  const searchInput = h('input', {
    class: 'text-input list-search-input',
    attrs: {
      type: 'text',
      placeholder: '搜索用户请求…',
      'aria-label': '搜索用户请求',
      maxlength: 200,
      autocomplete: 'off',
      spellcheck: 'false',
    },
  });
  searchInput.value = collectionQuery;
  const clearBtn = h('button', {
    class: 'list-search-clear',
    text: '×',
    type: 'button',
    title: '清空搜索',
    attrs: { 'aria-label': '清空搜索' },
  });
  clearBtn.hidden = collectionQuery.length === 0;
  clearBtn.addEventListener('click', () => {
    collectionQuery = '';
    searchInput.value = '';
    if (collectionSearchTimer !== null) {
      window.clearTimeout(collectionSearchTimer);
      collectionSearchTimer = null;
    }
    collectionsExpanded = false;
    updateCollectionFilterBar();
    void queryCollectionSearch({ reset: true });
    searchInput.focus();
  });
  searchInput.addEventListener('compositionstart', () => {
    collectionComposing = true;
  });
  searchInput.addEventListener('compositionend', () => {
    collectionComposing = false;
    collectionQuery = searchInput.value;
    scheduleCollectionSearch();
    updateCollectionFilterBar();
  });
  searchInput.addEventListener('input', () => {
    collectionQuery = searchInput.value;
    // 先安排防抖查询再刷新筛选栏，防抖期间计数立即显示「筛选中…」而不是旧结果。
    if (!collectionComposing) scheduleCollectionSearch();
    updateCollectionFilterBar();
  });
  const countText = collectionFilterCountText();
  const count = h('span', {
    class: 'list-filter-count',
    text: countText,
  });
  count.hidden = countText.length === 0;
  return h(
    'div',
    { class: 'list-toolbar' },
    h(
      'div',
      {
        class: 'segmented list-filter-seg',
        attrs: { role: 'group', 'aria-label': '按生成结果筛选' },
      },
      ...filterButtons,
    ),
    h('div', { class: 'list-search' }, searchInput, clearBtn),
    count,
  );
}

/** 渲染经验生成记录的结果区：搜索状态、空状态、记录列表与分页按钮。 */
function renderCollectionResults(
  current: LibraryState,
  view: CollectionView,
): HTMLElement[] {
  if (view.filtering) {
    if (collectionSearchError) {
      return [
        h(
          'div',
          { class: 'list-search-state' },
          h('span', { text: `查询失败：${collectionSearchError}` }),
          button('重试', 'btn btn-small', () => {
            void queryCollectionSearch({ reset: true });
          }),
        ),
      ];
    }
    if (collectionSearchLoading && view.items.length === 0) {
      return [
        h('div', {
          class: 'list-search-state',
          text: '正在筛选经验生成记录…',
        }),
      ];
    }
  }
  if (view.total === 0) {
    return [
      view.filtering
        ? emptyBlock(
            '筛',
            '没有匹配的生成记录',
            '换个关键词，或调整筛选条件后再试。',
          )
        : emptyBlock(
            '生',
            '还没有经验生成记录',
            '对话结束或手动提炼后，这里会记录是否生成经验。',
          ),
    ];
  }
  const visible = collectionsExpanded
    ? view.items
    : view.items.slice(0, COLLECTION_PREVIEW_LIMIT);
  const nodes: HTMLElement[] = [
    h(
      'div',
      { class: 'log-list' },
      ...visible.map(renderCollectionRow),
    ),
  ];
  const moreButtons: HTMLButtonElement[] = [];
  if (!collectionsExpanded) {
    if (view.total > COLLECTION_PREVIEW_LIMIT) {
      moreButtons.push(
        button(
          `显示更早的 ${view.total - COLLECTION_PREVIEW_LIMIT} 条`,
          'btn',
          () => {
            collectionsExpanded = true;
            render();
          },
        ),
      );
    }
  } else {
    if (view.items.length < view.total) {
      const loading = view.filtering
        ? collectionSearchLoading
        : historyLoading.has('collections');
      moreButtons.push(
        button(
          loading
            ? '加载中…'
            : `加载更多（已显示 ${view.items.length} / ${view.total} 条）`,
          'btn',
          () => {
            if (view.filtering) void queryCollectionSearch({ reset: false });
            else void loadMoreHistory('collections');
          },
          { disabled: loading },
        ),
      );
    }
    moreButtons.push(
      button('收起较早记录', 'btn', () => {
        collectionsExpanded = false;
        render();
      }),
    );
  }
  if (moreButtons.length > 0) {
    nodes.push(h('div', { class: 'more-row' }, ...moreButtons));
  }
  return nodes;
}

function renderCollections(current: LibraryState): HTMLElement {
  const totalAll = Math.max(
    current.stats.collectionsTotal,
    current.collections.length,
  );
  const body: Child[] = [];
  if (totalAll > 0) body.push(renderCollectionToolbar());
  body.push(
    h(
      'div',
      {
        class: 'list-results-root',
        attrs: { id: 'collection-results-root' },
      },
      ...renderCollectionResults(current, collectionViewData(current)),
    ),
  );
  const bulkBusy = busy.has('deleteAllCollections');
  const bulkConfirming = confirmDeleteId === BULK_DELETE_COLLECTIONS_KEY;
  const bulkDeleteBtn =
    totalAll > 0
      ? button(
          bulkBusy
            ? '删除中…'
            : bulkConfirming
              ? '再点一次确认全部删除'
              : '全部删除',
          `btn btn-danger btn-small${bulkConfirming ? ' confirming' : ''}`,
          () => onDeleteAllCollections(),
          {
            disabled: bulkBusy,
            title: bulkConfirming
              ? `再次点击确认删除全部 ${totalAll} 条记录`
              : '删除全部记录，不影响已生成的候选',
          },
        )
      : null;
  return section(
    'section-collections',
    '经验生成记录',
    '查看每轮对话后是否生成经验的判断记录。',
    h('span', { class: 'count-badge', text: String(totalAll) }),
    body,
    '',
    bulkDeleteBtn,
  );
}

// ─── 日志目录信息 ────────────────────────────────────────────────────

/** 读取日志目录信息；结果只局部更新设置页日志块，不整页重绘。 */
function refreshLogInfo(): void {
  if (logInfoLoading) return;
  logInfoLoading = true;
  logInfoError = '';
  const seq = ++logInfoSeq;
  syncLogPanel?.();
  void callCommand<LogInfo>('logInfo', {})
    .then((info) => {
      if (seq !== logInfoSeq) return;
      logInfo = info;
    })
    .catch((error: unknown) => {
      if (seq !== logInfoSeq) return;
      logInfoError = errorMessage(error);
    })
    .finally(() => {
      if (seq !== logInfoSeq) return;
      logInfoLoading = false;
      syncLogPanel?.();
    });
}

// ─── 设置 ────────────────────────────────────────────────────────────

function settingRow(title: string, description: string, control: Child): HTMLElement {
  return h(
    'div',
    { class: 'setting-row' },
    h(
      'div',
      { class: 'setting-info' },
      h('div', { class: 'setting-title', text: title }),
      h('p', { class: 'setting-desc', text: description }),
    ),
    h('div', { class: 'setting-control' }, control),
  );
}

/** 独立设置块：块头承载标题、说明与主控件，可附带若干子设置行。 */
function settingsBlock(
  title: string,
  description: string,
  control: Child,
  rows: HTMLElement | null = null,
): HTMLElement {
  return h(
    'div',
    { class: 'settings-block' },
    h(
      'div',
      { class: 'setting-block-head' },
      h(
        'div',
        { class: 'setting-info' },
        h('div', { class: 'setting-title', text: title }),
        h('p', { class: 'setting-desc', text: description }),
      ),
      h('div', { class: 'setting-control' }, control),
    ),
    rows,
  );
}

function renderSettings(current: LibraryState): HTMLElement {
  const draft: LibrarySettings = { ...(settingsDraft ?? current.settings) };
  let injectRows: HTMLElement | null = null;

  /** 触发词选项对应的控件：主设置为 SKILL 模式时变暗禁用，但保留显示。 */
  const injectControls: Array<HTMLButtonElement | HTMLInputElement> = [];
  function syncModeRows(): void {
    const disabled = draft.matchMode !== 'inject';
    if (!injectRows) return;
    injectRows.classList.toggle('is-disabled', disabled);
    injectRows.setAttribute('aria-disabled', String(disabled));
    injectRows.title = disabled
      ? '当前主设置为 SKILL 模式，这些触发词选项不生效'
      : '';
    for (const control of injectControls) control.disabled = disabled;
  }

  // 经验匹配方式（主设置：触发词模式 / SKILL 模式）
  const modeButtons: HTMLButtonElement[] = [];
  const modeHint = h('span', { class: 'strictness-hint' });
  function syncModeHint(): void {
    modeHint.textContent =
      MATCH_MODE_OPTIONS.find((item) => item.value === draft.matchMode)?.hint ??
      '';
  }
  for (const option of MATCH_MODE_OPTIONS) {
    const btn = button(
      option.label,
      `segment${draft.matchMode === option.value ? ' active' : ''}`,
      () => {
        draft.matchMode = option.value;
        settingsDraft = { ...draft };
        for (const [index, node] of modeButtons.entries()) {
          node.classList.toggle(
            'active',
            MATCH_MODE_OPTIONS[index]?.value === option.value,
          );
        }
        syncModeHint();
        syncModeRows();
        syncDirty();
      },
    );
    btn.setAttribute('aria-label', `经验匹配方式：${option.label}`);
    btn.title = option.hint;
    modeButtons.push(btn);
  }
  syncModeHint();

  // 提炼档位（严格 / 平衡 / 宽松 / 关闭）
  const levelButtons: HTMLButtonElement[] = [];
  const levelHint = h('span', { class: 'strictness-hint' });
  function syncLevelHint(): void {
    levelHint.textContent =
      DISTILL_LEVEL_OPTIONS.find((item) => item.value === draft.distillLevel)
        ?.hint ?? '';
  }
  for (const option of DISTILL_LEVEL_OPTIONS) {
    const btn = button(
      option.label,
      `segment${draft.distillLevel === option.value ? ' active' : ''}`,
      () => {
        draft.distillLevel = option.value;
        settingsDraft = { ...draft };
        for (const [index, node] of levelButtons.entries()) {
          node.classList.toggle(
            'active',
            DISTILL_LEVEL_OPTIONS[index]?.value === option.value,
          );
        }
        syncLevelHint();
        syncDirty();
      },
    );
    btn.setAttribute('aria-label', `提炼档位：${option.label}`);
    btn.title = option.hint;
    levelButtons.push(btn);
  }
  syncLevelHint();

  // 匹配阈值
  const thresholdInput = document.createElement('input');
  thresholdInput.type = 'range';
  thresholdInput.className = 'range-input';
  thresholdInput.min = '0.05';
  thresholdInput.max = '0.95';
  thresholdInput.step = '0.01';
  thresholdInput.value = String(draft.threshold);
  thresholdInput.title = '推荐 0.55–0.70，默认 0.55';
  thresholdInput.setAttribute('aria-label', '会话前匹配阈值');
  injectControls.push(thresholdInput);
  const thresholdValue = h('span', {
    class: 'setting-value',
    text: draft.threshold.toFixed(2),
  });

  // 每轮最多注入
  const counts = [1, 2, 3, 4];
  const injectButtons: HTMLButtonElement[] = [];
  for (const count of counts) {
    const btn = button(String(count), `segment${draft.maxInject === count ? ' active' : ''}`, () => {
      draft.maxInject = count;
      settingsDraft = { ...draft };
      for (const [index, node] of injectButtons.entries()) {
        node.classList.toggle('active', counts[index] === count);
      }
      syncDirty();
    });
    btn.setAttribute('aria-label', `每轮最多注入 ${count} 条`);
    injectButtons.push(btn);
    injectControls.push(btn);
  }

  // 语义复核开关
  const semanticButtons: HTMLButtonElement[] = [];
  const semanticHint = h('span', { class: 'strictness-hint' });
  function syncSemanticHint(): void {
    semanticHint.textContent =
      SEMANTIC_GATE_OPTIONS.find((item) => item.value === draft.semanticGate)
        ?.hint ?? '';
  }
  for (const option of SEMANTIC_GATE_OPTIONS) {
    const btn = button(
      option.label,
      `segment${draft.semanticGate === option.value ? ' active' : ''}`,
      () => {
        draft.semanticGate = option.value;
        settingsDraft = { ...draft };
        for (const [index, node] of semanticButtons.entries()) {
          node.classList.toggle(
            'active',
            SEMANTIC_GATE_OPTIONS[index]?.value === option.value,
          );
        }
        syncSemanticHint();
        syncDirty();
      },
    );
    btn.setAttribute('aria-label', `语义复核：${option.label}`);
    btn.title = option.hint;
    semanticButtons.push(btn);
    injectControls.push(btn);
  }
  syncSemanticHint();

  // 注入正文上限
  const charsInput = document.createElement('input');
  charsInput.type = 'number';
  charsInput.className = 'number-input';
  charsInput.min = '300';
  charsInput.max = '6000';
  charsInput.step = '100';
  charsInput.value = String(draft.maxChars);
  charsInput.setAttribute('aria-label', '注入正文上限字数');
  injectControls.push(charsInput);

  const dirtyNote = h('span', { class: 'dirty-note' });

  const saveBtn = button('保存设置', 'btn btn-primary', () => {
    if (saveBtn.disabled || settingsSaving) return;
    const next = clampSettings(settingsDraft ?? current.settings);
    settingsSaving = true;
    saveBtn.disabled = true;
    resetBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    void saveSettingsPatch(next)
      .then(async () => {
        settingsSaving = false;
        settingsDraft = null;
        showToast('设置已保存', 'ok');
        await loadState({ silent: true });
      })
      .catch((error: unknown) => {
        settingsSaving = false;
        showToast(errorMessage(error), 'error');
        render();
      });
  });
  if (settingsSaving) saveBtn.textContent = '保存中…';
  const resetBtn = button('恢复默认', 'btn', () => {
    if (settingsSaving) return;
    settingsDraft = { ...DEFAULT_SETTINGS };
    render();
  });

  function syncDirty(): void {
    const isDirty = settingsDraft !== null;
    saveBtn.disabled = !isDirty || settingsSaving;
    resetBtn.disabled = !isDirty || settingsSaving;
    dirtyNote.textContent = isDirty ? '有未保存的更改' : '与已保存设置一致';
    dirtyNote.classList.toggle('is-dirty', isDirty);
  }

  thresholdInput.addEventListener('input', () => {
    const value = Math.round(Number(thresholdInput.value) * 100) / 100;
    if (!Number.isFinite(value)) return;
    draft.threshold = value;
    thresholdValue.textContent = value.toFixed(2);
    settingsDraft = { ...draft };
    syncDirty();
  });
  charsInput.addEventListener('input', () => {
    if (charsInput.value.trim() === '') return;
    const value = Number(charsInput.value);
    if (!Number.isFinite(value)) return;
    draft.maxChars = Math.min(6_000, Math.max(300, Math.round(value)));
    settingsDraft = { ...draft };
    syncDirty();
  });
  syncDirty();

  const thresholdRow = settingRow(
    '会话前匹配阈值',
    '分数达到阈值才会注入，仅对触发词模式经验生效。推荐 0.55–0.70，默认 0.55。',
    h('div', { class: 'range-wrap' }, thresholdInput, thresholdValue),
  );
  const maxInjectRow = settingRow(
    '每轮最多注入',
    '每轮最多注入的经验条数，仅对触发词模式经验生效。',
    h('div', { class: 'segmented' }, ...injectButtons),
  );
  const semanticRow = settingRow(
    '语义复核',
    '注入前由模型确认候选是否适用，仅对触发词模式经验生效。',
    h(
      'div',
      { class: 'strictness-control' },
      h('div', { class: 'segmented' }, ...semanticButtons),
      semanticHint,
    ),
  );
  const charsRow = settingRow(
    '注入正文上限（单条）',
    '触发词模式单条经验注入正文的字数上限（300–6000）。',
    h('div', { class: 'number-wrap' }, charsInput, h('span', { class: 'unit', text: '字' })),
  );
  injectRows = h(
    'div',
    { class: 'settings-subrows' },
    thresholdRow,
    maxInjectRow,
    semanticRow,
    charsRow,
  );
  syncModeRows();

  // 日志目录块：显示日志路径与当前文件列表，提供打开系统文件管理器的入口。
  const logDirPath = h('code', { class: 'logdir-path' });
  const logFilesBox = h('div', { class: 'logdir-files' });
  const logFilesDesc = h('p', { class: 'setting-desc' });
  const logNotice = h('p', { class: 'logdir-note' });
  const openLogBtn = button(
    '打开日志文件夹',
    'btn',
    () => {
      if (openingLogFolder) return;
      openingLogFolder = true;
      openLogBtn.disabled = true;
      openLogBtn.textContent = '正在打开…';
      void callCommand<LogInfo>('openLogFolder', {})
        .then((info) => {
          logInfo = info;
          logInfoError = '';
          showToast('已打开日志文件夹', 'ok');
        })
        .catch((error: unknown) => {
          showToast(errorMessage(error), 'error');
        })
        .finally(() => {
          openingLogFolder = false;
          openLogBtn.disabled = false;
          openLogBtn.textContent = '打开日志文件夹';
          syncLogPanel?.();
        });
    },
    { title: '用系统文件管理器打开知鉴日志目录，把里面的 .log 文件发给开发者排查问题' },
  );
  function applyLogPanel(): void {
    const retention = logInfo?.retentionDays ?? 3;
    logFilesDesc.textContent = `按本地日期每天一个文件（zhijian-YYYY-MM-DD.log），只保留最近 ${retention} 天，超出自动清理。`;
    if (logInfoError) {
      logDirPath.textContent = logInfo?.dir ?? '日志目录读取失败';
      logFilesBox.replaceChildren();
      logNotice.textContent = logInfoError;
      logNotice.classList.add('is-error');
      return;
    }
    if (logInfoLoading && !logInfo) {
      logDirPath.textContent = '读取中…';
      logFilesBox.replaceChildren();
      logNotice.textContent = '';
      logNotice.classList.remove('is-error');
      return;
    }
    logDirPath.textContent = logInfo?.dir ?? '—';
    logNotice.classList.remove('is-error');
    const files = logInfo?.files ?? [];
    if (files.length === 0) {
      logFilesBox.replaceChildren(
        h('span', { class: 'logdir-empty', text: '暂无日志文件，产生会话后会自动生成。' }),
      );
    } else {
      logFilesBox.replaceChildren(
        ...files.map((file) =>
          h(
            'span',
            { class: 'logdir-file', title: `${file.name} · ${file.size} 字节` },
            h('span', { class: 'logdir-file-name', text: file.name }),
            h('span', { class: 'logdir-file-size', text: formatBytes(file.size) }),
          ),
        ),
      );
    }
    logNotice.textContent = logInfoLoading ? '正在刷新日志文件列表…' : '';
  }
  syncLogPanel = applyLogPanel;
  applyLogPanel();

  const settingsList = h(
    'div',
    { class: 'settings-blocks' },
    settingsBlock(
      '提炼设置',
      '控制自动提炼的收录标准；关闭后仍可手动提炼。',
      h(
        'div',
        { class: 'strictness-control' },
        h('div', { class: 'segmented' }, ...levelButtons),
        levelHint,
      ),
    ),
    settingsBlock(
      '匹配设置（主设置）',
      '主设置：未单独设置匹配方式的经验跟随这里。触发词模式按触发词检索并复核后注入；SKILL 模式让经验进入宿主技能列表，由 AI 按描述自主匹配。单条经验可在「已沉淀经验」卡片上单独设置匹配方式。',
      h(
        'div',
        { class: 'strictness-control' },
        h('div', { class: 'segmented' }, ...modeButtons),
        modeHint,
      ),
      injectRows,
    ),
    settingsBlock(
      '日志',
      '记录会话前匹配、经验注入、会话后提炼、修订与反馈等流程，方便排查问题；日志可能包含用户请求文本、经验标题与模型输出摘要。',
      h('div', { class: 'logdir-control' }, logDirPath, openLogBtn),
      h(
        'div',
        { class: 'settings-subrows' },
        h(
          'div',
          { class: 'setting-row setting-row-stack' },
          h(
            'div',
            { class: 'setting-info' },
            h('div', { class: 'setting-title', text: '当前日志文件' }),
            logFilesDesc,
          ),
          logFilesBox,
          logNotice,
        ),
      ),
    ),
  );

  const actions = h(
    'div',
    { class: 'settings-actions' },
    saveBtn,
    resetBtn,
    dirtyNote,
  );

  const foot = h('p', {
    class: 'settings-foot',
    text: '设置对所有工作区生效，仅影响之后的会话；单条经验可在「已沉淀经验」中单独设置匹配方式。切换匹配方式后会立即刷新宿主技能列表，无需重启插件。',
  });

  return section(
    'section-settings',
    '设置',
    '调整经验提炼与匹配行为。',
    null,
    h('div', { class: 'settings-body' }, settingsList, actions, foot),
  );
}

// ─── 页面总渲染 ──────────────────────────────────────────────────────

function clearChrome(): void {
  document.getElementById('side-nav')?.replaceChildren();
  document.getElementById('sidebar-policy')?.replaceChildren();
}

function renderBlocked(title: string, message: string): void {
  clearChrome();
  document.getElementById('content')?.replaceChildren(
    h(
      'div',
      { class: 'section card blocked-card' },
      h('div', { class: 'blocked-mark', text: '知' }),
      h('h2', { text: title }),
      h('p', { text: message }),
    ),
  );
}

function renderLoading(): void {
  clearChrome();
  document.getElementById('content')?.replaceChildren(
    h(
      'div',
      { class: 'section card loading-card' },
      h('div', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
      h(
        'div',
        {},
        h('strong', { text: '正在加载经验库' }),
        h('p', { text: '请稍候…' }),
      ),
    ),
  );
}

function renderLoadError(): void {
  clearChrome();
  document.getElementById('content')?.replaceChildren(
    h(
      'div',
      { class: 'section card blocked-card' },
      h('div', { class: 'blocked-mark blocked-error', text: '!' }),
      h('h2', { text: '经验库读取失败' }),
      h('p', { text: loadError || '未知错误' }),
      button('重新加载', 'btn btn-primary', () => {
        void loadState();
      }),
    ),
  );
}

function renderActiveView(current: LibraryState): HTMLElement {
  switch (activeView) {
    case 'candidates':
      return renderCandidates(current);
    case 'skills':
      return renderSkills(current);
    case 'decisions':
      return renderDecisions(current);
    case 'collections':
      return renderCollections(current);
    case 'settings':
      return renderSettings(current);
    case 'overview':
    default:
      return renderOverview(current);
  }
}

function render(): void {
  updateTopbar();
  const existingSessionList = document.querySelector('.session-list');
  sessionListScrollTop = existingSessionList ? existingSessionList.scrollTop : 0;
  if (!window.workStudio) {
    renderBlocked(
      '请在 WorkStudio 中打开',
      '当前页面未检测到 WorkStudio 宿主环境。',
    );
    return;
  }
  if (!workspaceId) {
    renderBlocked(
      '当前窗口尚未绑定工作区',
      '请在工作区窗口中打开此页面。',
    );
    return;
  }
  if (loading && !state) {
    renderLoading();
    return;
  }
  if (loadError && !state) {
    renderLoadError();
    return;
  }
  if (!state) return;
  const current = state;
  if (editDraft) {
    const stillExists =
      editDraft.kind === 'candidate'
        ? current.candidates.some(
            (item) => item.id === editDraft?.id && item.status === 'pending',
          )
        : current.skills.some((item) => item.id === editDraft?.id);
    if (!stillExists && !editSaving) {
      editDraft = null;
      editError = '';
    }
  }
  renderNav(current);
  if (activeView !== 'settings') syncLogPanel = null;
  document.getElementById('content')?.replaceChildren(renderActiveView(current));
  if (activeView === 'settings') refreshLogInfo();
  const nextSessionList = document.querySelector('.session-list');
  if (nextSessionList) nextSessionList.scrollTop = sessionListScrollTop;
  if (!hasRenderedContent) {
    hasRenderedContent = true;
    animateViewEnter();
  }
  renderCustomExperienceModal();
}

// ─── 启动 ────────────────────────────────────────────────────────────

async function boot(): Promise<void> {
  applyTheme(
    window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  const bridge = window.workStudio;
  if (!bridge) {
    loading = false;
    render();
    return;
  }
  workspaceId = bridge.workspaceId;
  activeView = readStoredView() ?? 'overview';

  bridge.onUpdate((update) => {
    if (update.domain === 'shell' && update.resource === 'appearance') {
      const next = themeOf(update.data);
      if (next) applyTheme(next);
      return;
    }
    if (update.type !== 'event') return;
    if (update.domain !== PLUGIN_ID || update.resource !== 'events') return;
    const data = update.data as Partial<LibraryChangeEvent> | null;
    if (!data || typeof data !== 'object') return;
    // 经验库跨工作区共享，任一工作区的变更都刷新当前页面。
    scheduleReload();
  });

  void bridge
    .subscribe('shell', 'appearance')
    .then((snapshot) => {
      const next = themeOf(snapshot);
      if (next) applyTheme(next);
    })
    .catch(() => undefined);
  void bridge.subscribe(PLUGIN_ID, 'events').catch(() => undefined);

  if (workspaceId) {
    void bridge
      .command('shell', `${workspaceId}/views`, 'title', {
        title: '知鉴 · 个人经验库',
      })
      .catch(() => undefined);
  }

  const refreshBtn = document.getElementById('refresh-btn');
  refreshBtn?.addEventListener('click', () => {
    if (!workspaceId || refreshing) return;
    refreshing = true;
    updateTopbar();
    void loadState({ silent: true }).finally(() => {
      refreshing = false;
      updateTopbar();
    });
  });

  render();
  await loadState({ open: true });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && customDraft && !customSaving) {
    event.preventDefault();
    closeCustomExperience();
  }
});

void boot();
