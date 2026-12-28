/**
 * 引擎与页面共享的数据契约。
 *
 * 这里只放跨进程（主进程引擎 → 页面）的持久数据与命令返回值形状。
 */

/**
 * 反馈类型：
 * - useful：经验对本次请求有用，参与经验级正向评分；
 * - useless：经验内容 / 步骤本身不准确，参与经验级负向评分；
 * - mismatch：本次请求话术不应匹配该经验，仅屏蔽该话术与经验的关联。
 */
export type FeedbackVerdict = 'useful' | 'useless' | 'mismatch';

/** 提炼提示词使用的严格程度：strict 只收高增量经验，balanced 兼顾明确流程，loose 尽量收录。 */
export type DistillStrictness = 'strict' | 'balanced' | 'loose';

export const DISTILL_STRICTNESS_VALUES: readonly DistillStrictness[] = [
  'strict',
  'balanced',
  'loose',
];

/**
 * 提炼档位：前三档控制自动提炼的收录标准；off 关闭回合后自动提炼，
 * 但仍可从整会话手动提炼（手动提炼按 strict 标准生成提示词）。
 */
export type DistillLevel = DistillStrictness | 'off';

export const DISTILL_LEVEL_VALUES: readonly DistillLevel[] = [
  'strict',
  'balanced',
  'loose',
  'off',
];

/** 可手动编辑的经验内容字段。 */
export interface EditableSkillContent {
  title: string;
  description: string;
  triggers: string[];
  /** 同义问法与检索关键词：弥补确定性字符匹配，和标题/描述一起参与关键词打分。 */
  searchHints: string[];
  tags: string[];
  body: string;
}

/** 供页面选择的可提炼会话摘要。 */
export interface SessionOption {
  sessionId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface LearnedSkillStats {
  /** 命中阈值并注入的次数。 */
  matched: number;
  injected: number;
  useful: number;
  useless: number;
  lastUsedAt?: number;
}

/** 已批准并进入经验库的技能。 */
export interface LearnedSkill {
  id: string;
  /** 运行时 SKILL.md 的技能名（learned-xxx）。 */
  name: string;
  title: string;
  description: string;
  tags: string[];
  triggers: string[];
  /** 同义问法与检索关键词，由提炼时生成、可手动编辑；旧经验默认为空数组。 */
  searchHints: string[];
  body: string;
  createdAt: number;
  updatedAt: number;
  sourceSessionId: string;
  sourcePrompt: string;
  enabled: boolean;
  /** 单条经验的匹配方式：inherit 跟随主设置，inject / skill-list 单独覆盖。 */
  matchMode: SkillMatchMode;
  /**
   * 内容被反馈为「内容不准」后待优化：为 true 时暂停检索注入与运行时技能文件，
   * 修订批准、手动编辑或删除修订候选后清除。
   */
  needsOptimization: boolean;
  /** 经验内容版本号：每次修订应用或手动编辑内容后递增，旧版本快照保留在历史表。 */
  version: number;
  stats: LearnedSkillStats;
}

/** 一条已保存的历史版本快照（当前内容不在此表，见 skills）。 */
export interface SkillVersionSnapshot {
  skillId: string;
  version: number;
  title: string;
  description: string;
  tags: string[];
  triggers: string[];
  searchHints: string[];
  body: string;
  savedAt: number;
  note: string;
}

export type CandidateStatus = 'pending' | 'approved' | 'rejected';

/**
 * 候选类型：
 * - new：新经验候选，批准后创建一条新经验；
 * - revision：已有经验的修订候选，批准后原地更新原经验，不新建第二条经验。
 */
export type CandidateType = 'new' | 'revision';

/** 会话结束后提炼或修订出来的候选，等待人工审核。 */
export interface Candidate {
  id: string;
  type: CandidateType;
  status: CandidateStatus;
  createdAt: number;
  decidedAt?: number;
  workspaceId: string;
  sessionId: string;
  prompt: string;
  title: string;
  description: string;
  slug: string;
  tags: string[];
  triggers: string[];
  /** 同义问法与检索关键词，批准后会原样进入经验库。 */
  searchHints: string[];
  body: string;
  confidence: number;
  evidence: string;
  /** 普通候选批准后新建的经验 id；修订候选批准后指向被原地更新的原经验。 */
  skillId?: string;
  /** 修订候选对应的原经验 id。 */
  revisionOfSkillId?: string;
  /** 修订摘要：一句话说明这次修订改了哪些内容。 */
  revisionSummary?: string;
  rejectReason?: string;
}

/** 一次检索中某条经验的评分与判定明细。 */
export interface ConsideredSkill {
  skillId: string;
  name: string;
  title: string;
  score: number;
  /** 是否达到阈值。 */
  passed: boolean;
  /** 是否真正注入（通过阈值、在每轮上限内且语义复核通过）。 */
  injected: boolean;
  /** 四路信号与最终判定的中文说明。 */
  reasons: string[];
  feedback?: FeedbackVerdict;
}

/** 一次用户请求的会话前经验注入记录。 */
export interface RecallDecision {
  id: string;
  at: number;
  workspaceId: string;
  sessionId: string;
  prompt: string;
  threshold: number;
  considered: ConsideredSkill[];
  decision: 'injected' | 'none';
  summary: string;
  injectedChars: number;
}

/** 经验注入记录筛选状态：all 全部、injected 已注入、none 未注入。 */
export type DecisionFilter = 'all' | 'injected' | 'none';

export const DECISION_FILTER_VALUES: readonly DecisionFilter[] = [
  'all',
  'injected',
  'none',
];

export type CollectionOutcome =
  | 'candidate-created'
  | 'no-experience'
  | 'too-short'
  | 'duplicate'
  | 'model-error'
  | 'trace-error';

/**
 * 经验生成记录筛选状态：
 * - all：全部；
 * - created：已生成候选（candidate-created）；
 * - skipped：未生成（无需沉淀 / 片段过短 / 重复候选）；
 * - failed：生成失败（模型调用失败 / 轨迹读取失败）。
 */
export type CollectionFilter = 'all' | 'created' | 'skipped' | 'failed';

export const COLLECTION_FILTER_VALUES: readonly CollectionFilter[] = [
  'all',
  'created',
  'skipped',
  'failed',
];

/** 一次回合后的片段收集结果。 */
export interface CollectionRecord {
  id: string;
  at: number;
  workspaceId: string;
  sessionId: string;
  prompt: string;
  outcome: CollectionOutcome;
  detail: string;
  candidateId?: string;
  /** 触发方式：turn 为回合后自动收集，session 为页面发起的整会话提炼；旧记录省略视为 turn。 */
  origin?: 'turn' | 'session';
}

/**
 * 经验匹配方式：
 * - skill-list：将已启用经验作为运行时技能加载到宿主 SKILL 列表，由 AI 每轮按描述自主匹配并读取正文；
 * - inject：不向宿主暴露经验技能，按触发词检索并在注入前做语义复核。
 */
export type MatchMode = 'inject' | 'skill-list';

export const MATCH_MODE_VALUES: readonly MatchMode[] = [
  'inject',
  'skill-list',
];

/**
 * 单条经验的匹配方式：
 * - inherit：跟随设置页的主设置；
 * - inject / skill-list：单独指定触发词模式或 SKILL 模式，覆盖主设置。
 */
export type SkillMatchMode = 'inherit' | MatchMode;

export const SKILL_MATCH_MODE_VALUES: readonly SkillMatchMode[] = [
  'inherit',
  'inject',
  'skill-list',
];

export interface LibrarySettings {
  /** 经验匹配方式；默认 inject（触发词 + 语义复核）。 */
  matchMode: MatchMode;
  /** 提炼档位；默认 strict（严格），off 关闭自动提炼。 */
  distillLevel: DistillLevel;
  threshold: number;
  maxInject: number;
  maxChars: number;
  /** 本地检索有候选过线后，是否再用宿主模型做一次语义复核；默认开启；仅 inject 模式生效。 */
  semanticGate: boolean;
}

export const DEFAULT_SETTINGS: LibrarySettings = {
  matchMode: 'inject',
  distillLevel: 'strict',
  threshold: 0.55,
  maxInject: 2,
  maxChars: 2400,
  semanticGate: true,
};

/** 整会话提炼结果：返回刷新后的状态与本次判定，便于页面给出精确提示。 */
export interface DistillSessionResult {
  state: LibraryState;
  outcome: CollectionOutcome;
  detail: string;
  candidateId?: string;
  candidateTitle?: string;
}

/** 助手在对话中触发的当前会话提炼结果：紧凑结构，不返回整库状态。 */
export interface AgentDistillResult {
  outcome: CollectionOutcome;
  detail: string;
  candidateId?: string;
  candidateTitle?: string;
  /** 是否新增待审核候选；候选不会自动生效，仍需用户在知鉴页面审核。 */
  needsReview: boolean;
}

/** 基于「内容不准」反馈生成修订候选的结果。 */
export type ReviseOutcome =
  | 'revision-created'
  | 'already-pending'
  | 'no-revision'
  | 'model-error'
  | 'trace-error'
  | 'too-short';

export interface ReviseSkillResult {
  state: LibraryState;
  outcome: ReviseOutcome;
  detail: string;
  candidateTitle?: string;
}

export interface StateStats {
  skillsTotal: number;
  skillsEnabled: number;
  pendingCandidates: number;
  /** 已处理候选总数（已批准 + 已删除），不随首屏最近列表截断。 */
  processedCandidatesTotal: number;
  injectedTotal: number;
  usefulTotal: number;
  uselessTotal: number;
  /** 经验生成记录总条数（长期保留，首屏只返回最近若干条）。 */
  collectedTurns: number;
  /** 经验注入记录总条数（长期保留，首屏只返回最近若干条）。 */
  decisionsTotal: number;
  /** 经验生成记录总条数，便于页面分页展示。 */
  collectionsTotal: number;
}

/** 分页历史数据类型：经验注入记录 / 经验生成记录 / 已处理候选。 */
export type HistoryKind = 'decisions' | 'collections' | 'processedCandidates';

/** 分页读取结果；items 已按时间倒序排列。 */
export interface HistoryPage<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

/** 页面首屏数据。 */
export interface LibraryState {
  workspaceId: string;
  generatedAt: number;
  settings: LibrarySettings;
  skills: LearnedSkill[];
  candidates: Candidate[];
  decisions: RecallDecision[];
  collections: CollectionRecord[];
  stats: StateStats;
}

/** 插件事件载荷：页面收到后重新拉取状态。 */
export interface LibraryChangeEvent {
  workspaceId: string;
  type: 'decision' | 'candidate' | 'skill' | 'collection';
}

/** 单个日志文件的信息（供设置页展示当前保留了哪些日志）。 */
export interface LogFileInfo {
  name: string;
  size: number;
  modifiedAt: number;
}

/** 知鉴日志目录信息：路径、保留天数与当前日志文件列表。 */
export interface LogInfo {
  dir: string;
  retentionDays: number;
  files: LogFileInfo[];
}

// ─── 经验包导出 / 导入 ───────────────────────────────────────────────

/** 经验包中单条可分享经验携带的字段（不包含本机反馈统计、注入记录与历史版本）。 */
export interface ExperiencePackageSkill {
  name: string;
  title: string;
  description: string;
  triggers: string[];
  /** 同义问法与检索关键词。 */
  searchHints: string[];
  tags: string[];
  body: string;
  version: number;
  enabled: boolean;
  /** 单条经验的匹配方式；旧版经验包缺省或非法时按 inherit（跟随主设置）处理。 */
  matchMode: SkillMatchMode;
  sourcePrompt: string;
}

export interface ExperiencePackageSource {
  pluginId: string;
  pluginName: string;
  pluginVersion: string;
}

export interface ExperiencePackageIntegrity {
  algorithm: 'sha256';
  value: string;
}

/** 单文件 `.zhijian.json` 经验包的完整结构。 */
export interface ExperiencePackage {
  format: string;
  formatVersion: number;
  kind: string;
  exportedAt: number;
  source: ExperiencePackageSource;
  summary: { skillCount: number };
  integrity: ExperiencePackageIntegrity;
  skills: ExperiencePackageSkill[];
}

/** 导出结果。 */
export interface ExperienceExportResult {
  count: number;
  fileName: string;
  bytes: number;
}

/** 导入冲突策略：跳过重复项，或为冲突条目生成新技能名与标题后缀后保留为副本。 */
export type ImportConflictStrategy = 'skip' | 'rename';

export const IMPORT_CONFLICT_STRATEGIES: readonly ImportConflictStrategy[] = [
  'skip',
  'rename',
];

export interface ExperienceImportConflict {
  source: 'library' | 'package';
  existingSkillId?: string;
  existingSkillTitle: string;
  /** 与经验包内较早条目冲突时，该条目在经验包中的下标（从 0 开始）。 */
  packageIndex?: number;
  reasons: string[];
}

export interface ExperienceImportPreviewSkill {
  index: number;
  name: string;
  title: string;
  description: string;
  triggers: string[];
  searchHints: string[];
  tags: string[];
  enabled: boolean;
  /** 导入后将沿用的匹配方式。 */
  matchMode: SkillMatchMode;
  bodyChars: number;
  conflict: ExperienceImportConflict | null;
}

export interface ExperienceImportPreview {
  exportedAt: number;
  source: ExperiencePackageSource;
  skillCount: number;
  newCount: number;
  conflictCount: number;
  skills: ExperienceImportPreviewSkill[];
}

export interface ImportedSkillSummary {
  id: string;
  name: string;
  title: string;
  renamed: boolean;
}

export interface SkippedSkillSummary {
  title: string;
  reason: string;
}

/** 导入执行结果：同时返回刷新后的完整状态与本次处理摘要。 */
export interface ExperienceImportResult {
  state: LibraryState;
  imported: number;
  skipped: number;
  renamed: number;
  importedSkills: ImportedSkillSummary[];
  skippedSkills: SkippedSkillSummary[];
}
