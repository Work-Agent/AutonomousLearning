/**
 * 经验库业务编排：会话前检索注入、会话后片段收集、人工审核与反馈。
 *
 * 经验库全局共享，所有工作区读取同一份经验；读改写都经全局串行锁，
 * 模型补全与轨迹读取在锁外执行，避免慢操作阻塞会话前检索。
 */

import { randomBytes } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  PluginModelCompleteInput,
  PluginScope,
  PluginTraceMessage,
  PluginTurnContext,
  PluginTurnEnd,
  PluginTurnStart,
} from '@work-studio/sdk';
import {
  DEFAULT_SETTINGS,
  DISTILL_LEVEL_VALUES,
  DISTILL_STRICTNESS_VALUES,
  type Candidate,
  type AgentDistillResult,
  type CollectionFilter,
  type CollectionOutcome,
  type CollectionRecord,
  type ConsideredSkill,
  type DecisionFilter,
  type DistillLevel,
  type DistillSessionResult,
  type DistillStrictness,
  IMPORT_CONFLICT_STRATEGIES,
  type EditableSkillContent,
  type ExperienceExportResult,
  type ExperienceImportConflict,
  type ExperienceImportPreview,
  type ExperienceImportPreviewSkill,
  type ExperienceImportResult,
  type ExperiencePackageSkill,
  type FeedbackVerdict,
  type HistoryKind,
  type HistoryPage,
  type ImportConflictStrategy,
  type ImportedSkillSummary,
  type LearnedSkill,
  type LibraryChangeEvent,
  type LibrarySettings,
  type LibraryState,
  type LogInfo,
  MATCH_MODE_VALUES,
  type MatchMode,
  type RecallDecision,
  type ReviseOutcome,
  type ReviseSkillResult,
  type SessionOption,
  SKILL_MATCH_MODE_VALUES,
  type SkippedSkillSummary,
  type SkillMatchMode,
  type SkillVersionSnapshot,
  type StateStats,
} from '../shared/types.ts';
import {
  effectiveSkillMatchMode,
  normalizeSkillMatchMode,
} from '../shared/skillMode.ts';
import {
  MAX_PACKAGE_FILE_BYTES,
  PACKAGE_SKILL_LIMITS,
} from '../shared/package.ts';
import {
  isMarkdownFileName,
  MARKDOWN_EXPERIENCE_MAX_CHARS,
} from '../shared/markdown.ts';
import {
  buildDistillPrompt,
  buildSessionChunkPrompt,
  buildSessionDigestMergePrompt,
  clipSessionDigest,
  composeSessionNotes,
  findDuplicate,
  formatTrace,
  groupSessionNotes,
  hasToolBlocks,
  meaningfulLength,
  MAX_CHUNK_NOTE_CHARS,
  MAX_MERGED_NOTE_CHARS,
  MAX_SESSION_DIGEST_CHARS,
  MAX_SESSION_DIGEST_MERGE_ROUNDS,
  MAX_SESSION_TRACE_CHARS,
  MAX_SESSION_TRACE_MESSAGES,
  MAX_TRACE_CHARS,
  MIN_TURN_CHARS,
  normalizeSlug,
  parseDistillResponse,
  SESSION_CHUNK_CHARS,
  SESSION_NOTE_GROUP_CHARS,
  sliceCurrentTurn,
  splitSessionTraceChunks,
  type DistilledSkill,
  type ExistingEvidence,
  type SessionTraceChunk,
} from './distill.ts';
import {
  buildRevisionPrompt,
  parseRevisionResponse,
  revisionChangesSkill,
} from './revise.ts';
import {
  buildMarkdownExperiencePrompt,
  parseMarkdownExperienceResponse,
} from './markdown.ts';
import { evaluateRecall, promptFeedbackKey, type RecallResult } from './match.ts';
import {
  buildSemanticPrompt,
  parseSemanticResponse,
  toSemanticCandidate,
  type SemanticVerdict,
} from './semantic.ts';
import {
  buildExperiencePackage,
  parseExperiencePackageText,
  serializeExperiencePackage,
  type ParsedExperiencePackage,
} from './package.ts';
import {
  getLogInfo,
  openLogDirectory,
  writePluginLog,
  type FolderOpener,
  type PluginLogLevel,
} from './logger.ts';
import {
  isValidSkillName,
  isValidWorkspaceId,
  loadLibrary,
  reconcileSkills,
  removeSkillMarkdown,
  syncSkillMarkdown,
  withLibraryLock,
  withLibraryStore,
  withLibraryTx,
} from './store.ts';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function newId(prefix: string): string {
  const time = Date.now().toString(36);
  const random = randomBytes(6).toString('hex');
  return `${prefix}-${time}-${random}`;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = '\n…（已截断）';
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix;
}

/** 决策里保存的是截断后的话术，反馈键统一基于同一文本计算，保证前后一致。 */
function decisionPromptKey(prompt: string): string {
  return promptFeedbackKey(clipText(prompt, 500));
}

/** 经验是否处于可参与检索注入与运行时技能加载的状态。 */
function isSkillActive(
  skill: Pick<LearnedSkill, 'enabled' | 'needsOptimization'>,
): boolean {
  return skill.enabled && !skill.needsOptimization;
}

/**
 * 按活跃状态与生效匹配方式同步单条经验的运行时技能文件：
 * - skills/ 保存全部启用且未待优化的经验；
 * - exposed-skills/ 只保存其中生效匹配方式为 SKILL 模式的经验（供宿主扫描）。
 */
function syncSkillFiles(
  dataDir: string,
  skill: LearnedSkill,
  globalMode: MatchMode,
): void {
  const active = isSkillActive(skill);
  syncSkillMarkdown(dataDir, skill, {
    active,
    exposed:
      active && effectiveSkillMatchMode(skill, globalMode) === 'skill-list',
  });
}

/** 生成当前内容的历史版本快照（保存的是变更前的内容）。 */
function snapshotSkill(
  skill: LearnedSkill,
  savedAt: number,
  note: string,
): SkillVersionSnapshot {
  return {
    skillId: skill.id,
    version: skill.version,
    title: skill.title,
    description: skill.description,
    tags: [...skill.tags],
    triggers: [...skill.triggers],
    searchHints: [...skill.searchHints],
    body: skill.body,
    savedAt,
    note,
  };
}

function sameTextList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function editableContentChanged(
  skill: LearnedSkill,
  content: EditableSkillContent,
): boolean {
  return (
    skill.title !== content.title ||
    skill.description !== content.description ||
    skill.body !== content.body ||
    !sameTextList(skill.triggers, content.triggers) ||
    !sameTextList(skill.searchHints, content.searchHints) ||
    !sameTextList(skill.tags, content.tags)
  );
}

function promptPreview(prompt: string, maxChars: number): string {
  const compact = prompt.replace(/\s+/g, ' ').trim();
  return compact.length > maxChars
    ? `${compact.slice(0, maxChars)}…`
    : compact;
}

/** 写入本地排查日志；任何异常都在 logger 内部吞掉，不影响业务主流程。 */
function logEvent(
  scope: PluginScope,
  level: PluginLogLevel,
  event: string,
  data: Record<string, unknown> = {},
): void {
  writePluginLog(scope.dataDir, level, event, data);
}

/** 同时写入宿主日志与本地日志文件，保留原有 scope.log.warn 行为。 */
function warnWithLog(
  scope: PluginScope,
  event: string,
  message: string,
  data: Record<string, unknown> = {},
): void {
  scope.log.warn(message);
  logEvent(scope, 'warn', event, { message, ...data });
}

/** 日志里的单条匹配方式视图：单条设置与当前生效模式。 */
interface LoggedSkillMode {
  matchMode: SkillMatchMode;
  effectiveMatchMode: MatchMode;
}

/** 单条经验日志统一附加的模式字段：单条设置、生效模式与当时主设置。 */
function skillModeForLog(
  skill: Pick<LearnedSkill, 'matchMode'>,
  globalMode: MatchMode,
): LoggedSkillMode & { globalMatchMode: MatchMode } {
  return {
    matchMode: skill.matchMode,
    effectiveMatchMode: effectiveSkillMatchMode(skill, globalMode),
    globalMatchMode: globalMode,
  };
}

/** 生效为 SKILL 模式的启用经验清单（用于会话前匹配日志）。 */
function skillListSkillsForLog(
  skills: readonly LearnedSkill[],
  globalMode: MatchMode,
): Array<{ skillId: string; name: string; title: string } & LoggedSkillMode> {
  return skills
    .filter(
      (skill) => effectiveSkillMatchMode(skill, globalMode) === 'skill-list',
    )
    .map((skill) => ({
      skillId: skill.id,
      name: skill.name,
      title: skill.title,
      matchMode: skill.matchMode,
      effectiveMatchMode: 'skill-list',
    }));
}

/** 决策中每条经验的精简日志视图（去掉过长的内部字段，保留模式、四路依据与判定）。 */
function consideredForLog(
  rows: readonly ConsideredSkill[],
  modes: ReadonlyMap<string, LoggedSkillMode>,
): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const mode = modes.get(row.skillId);
    return {
      skillId: row.skillId,
      name: row.name,
      title: row.title,
      matchMode: mode?.matchMode ?? 'inherit',
      effectiveMatchMode: mode?.effectiveMatchMode ?? 'inject',
      score: row.score,
      passed: row.passed,
      injected: row.injected,
      ...(row.feedback ? { feedback: row.feedback } : {}),
      reasons: row.reasons,
    };
  });
}

/** 统一封装插件模型调用：记录调用目的、上下文、耗时与失败原因，便于排查模型类问题。 */
async function completeModel(
  scope: PluginScope,
  purpose: string,
  input: PluginModelCompleteInput,
  meta: Record<string, unknown> = {},
): Promise<string> {
  const startedAt = Date.now();
  logEvent(scope, 'info', 'model.start', {
    purpose,
    ...meta,
    timeoutMs: input.timeoutMs,
    thinkingLevel: input.thinkingLevel ?? null,
    promptChars: input.prompt.length,
    systemChars: input.system?.length ?? 0,
  });
  try {
    const response = await scope.model.complete(input);
    logEvent(scope, 'info', 'model.done', {
      purpose,
      ...meta,
      durationMs: Date.now() - startedAt,
      responseChars: response.length,
      // 保留模型原始输出预览（最多 2000 字），便于排查解析异常或内容生成偏差。
      responsePreview: promptPreview(response, 2_000),
    });
    return response;
  } catch (error) {
    logEvent(scope, 'warn', 'model.error', {
      purpose,
      ...meta,
      durationMs: Date.now() - startedAt,
      error: errorText(error),
    });
    throw error;
  }
}

function assertWorkspace(workspaceId: string): void {
  if (!isValidWorkspaceId(workspaceId)) {
    throw new Error(`非法的工作区标识：${String(workspaceId)}`);
  }
}

function normalizeStrictness(raw: unknown): DistillStrictness {
  return DISTILL_STRICTNESS_VALUES.includes(raw as DistillStrictness)
    ? (raw as DistillStrictness)
    : 'strict';
}

function normalizeDistillLevel(raw: unknown): DistillLevel | null {
  return DISTILL_LEVEL_VALUES.includes(raw as DistillLevel)
    ? (raw as DistillLevel)
    : null;
}

function normalizeMatchMode(raw: unknown): MatchMode {
  return MATCH_MODE_VALUES.includes(raw as MatchMode)
    ? (raw as MatchMode)
    : DEFAULT_SETTINGS.matchMode;
}

/** 旧版自动 / 手动模式与 autoDistill 开关迁移到四档设置。 */
function readLegacyDistillLevel(scope: PluginScope): DistillLevel {
  const legacyMode = scope.settings.get<unknown>('distillMode', null);
  if (legacyMode === 'manual') return 'off';
  const legacyStrictness = normalizeStrictness(
    scope.settings.get<unknown>('distillStrictness', null),
  );
  if (legacyMode === 'auto') return legacyStrictness;
  const legacyAuto = scope.settings.get<unknown>('autoDistill', null);
  if (legacyAuto === false) return 'off';
  return legacyStrictness;
}

/** getState 首屏返回的最近记录条数；更早的历史经 history 命令分页读取。 */
export const STATE_RECENT_DECISIONS = 100;
export const STATE_RECENT_COLLECTIONS = 100;
export const STATE_RECENT_PROCESSED_CANDIDATES = 50;
const HISTORY_DEFAULT_LIMIT = 100;
const HISTORY_MAX_LIMIT = 200;

/** 严格读取数字设置：空串、null、布尔等异常值回退默认值，避免被 Number() 转成 0 后钳成极端设置。 */
function readNumberSetting(
  scope: PluginScope,
  key: string,
  fallback: number,
): number {
  const raw = scope.settings.get<unknown>(key, fallback);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function readSettings(scope: PluginScope): LibrarySettings {
  // 宿主保存设置时按对象合并，旧键不会被移除；新键存在时始终优先。
  const matchMode = normalizeMatchMode(
    scope.settings.get<unknown>('matchMode', DEFAULT_SETTINGS.matchMode),
  );
  const distillLevel =
    normalizeDistillLevel(scope.settings.get<unknown>('distillLevel', null)) ??
    readLegacyDistillLevel(scope);
  const rawThreshold = readNumberSetting(
    scope,
    'threshold',
    DEFAULT_SETTINGS.threshold,
  );
  const threshold = Math.round(
    Math.min(0.95, Math.max(0.05, rawThreshold)) * 100,
  ) / 100;
  const rawInject = readNumberSetting(
    scope,
    'maxInject',
    DEFAULT_SETTINGS.maxInject,
  );
  const maxInject = Math.min(4, Math.max(1, Math.round(rawInject)));
  const rawChars = readNumberSetting(
    scope,
    'maxChars',
    DEFAULT_SETTINGS.maxChars,
  );
  const maxChars = Math.min(6_000, Math.max(300, Math.round(rawChars)));
  const rawSemanticGate = scope.settings.get<unknown>(
    'semanticGate',
    DEFAULT_SETTINGS.semanticGate,
  );
  const semanticGate =
    typeof rawSemanticGate === 'boolean'
      ? rawSemanticGate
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

function emitChange(
  scope: PluginScope,
  workspaceId: string,
  type: LibraryChangeEvent['type'],
  extra: Record<string, string> = {},
): void {
  try {
    scope.events.emit('library:changed', {
      workspaceId,
      type,
      ...extra,
    } satisfies LibraryChangeEvent & Record<string, string>);
  } catch (error) {
    warnWithLog(scope, 'events.emit-error', `发布经验库变更事件失败：${errorText(error)}`);
  }
}

async function refreshSkills(
  scope: PluginScope,
  workspaceId: string,
): Promise<void> {
  try {
    await scope.skills.refresh(workspaceId);
  } catch (error) {
    warnWithLog(scope, 'skills.refresh-error', `通知宿主刷新技能失败：${errorText(error)}`, {
      workspaceId,
      error: errorText(error),
    });
  }
}

/** 最近一次页面读取或回合钩子使用的工作区，用于设置变更后通知宿主重载技能。 */
let lastWorkspaceId: string | null = null;

function rememberWorkspace(workspaceId: string): void {
  lastWorkspaceId = workspaceId;
}

/**
 * 匹配模式切换后通知宿主重载技能：宿主按任意有效工作区刷新时，会重载
 * 所有已打开工作区的会话技能，使 SKILL 列表立即出现或移除沉淀经验。
 */
export async function refreshSkillsAfterModeChange(
  scope: PluginScope,
): Promise<void> {
  // 主设置切换后，跟随主设置的经验其生效匹配方式随之变化：先重建暴露目录再通知宿主。
  try {
    reconcileLibrary(scope);
  } catch (error) {
    warnWithLog(
      scope,
      'skills.reconcile-error',
      `匹配模式切换后重建技能目录失败：${errorText(error)}`,
    );
  }
  if (!lastWorkspaceId) {
    warnWithLog(
      scope,
      'skills.refresh-skip',
      '经验匹配模式已切换，但尚未记录工作区，技能列表将在下次刷新时更新',
      { reason: 'no-workspace' },
    );
    return;
  }
  await refreshSkills(scope, lastWorkspaceId);
  logEvent(scope, 'info', 'skills.refresh', {
    workspaceId: lastWorkspaceId,
    reason: 'mode-change',
    globalMatchMode: readSettings(scope).matchMode,
  });
}

// ─── 会话前：检索 + 语义复核 + 注入 + 决策记录 ───────────────────────

/** 语义复核只需短 JSON 判定：关闭思考，超时收紧避免拖慢发送。 */
const SEMANTIC_TIMEOUT_MS = 8_000;
const SEMANTIC_THINKING_LEVEL = 'off' as const;

type SemanticReview =
  | { type: 'pass'; verdicts: Map<string, SemanticVerdict> }
  | { type: 'error'; message: string };

/** 锁外调用一次宿主模型，对本地命中的候选批量做语义复核。 */
async function reviewSemantics(
  scope: PluginScope,
  prompt: string,
  skills: readonly LearnedSkill[],
  meta: { workspaceId: string; sessionId: string },
): Promise<SemanticReview> {
  const candidates = skills.map(toSemanticCandidate);
  const semanticPrompt = buildSemanticPrompt(prompt, candidates);
  const modelMeta = {
    workspaceId: meta.workspaceId,
    sessionId: meta.sessionId,
    candidateCount: candidates.length,
    candidateIds: candidates.map((candidate) => candidate.id),
  };
  let response: string;
  try {
    response = await completeModel(
      scope,
      'semantic',
      {
        system: semanticPrompt.system,
        prompt: semanticPrompt.prompt,
        thinkingLevel: SEMANTIC_THINKING_LEVEL,
        timeoutMs: SEMANTIC_TIMEOUT_MS,
      },
      modelMeta,
    );
  } catch (error) {
    return {
      type: 'error',
      message: promptPreview(`模型调用失败：${errorText(error)}`, 120),
    };
  }
  const verdicts = parseSemanticResponse(
    response,
    candidates.map((candidate) => candidate.id),
  );
  if (!verdicts) {
    logEvent(scope, 'warn', 'semantic.parse-error', {
      ...modelMeta,
      responseChars: response.length,
      responsePreview: promptPreview(response, 300),
    });
    return {
      type: 'error',
      message: `模型输出无法解析：${promptPreview(response, 80)}`,
    };
  }
  return { type: 'pass', verdicts };
}

interface EffectiveMatch {
  skill: LearnedSkill;
  considered: ConsideredSkill;
}

/** 把语义复核结果写回 considered 明细，并生成新的决策摘要。 */
function applySemanticGate(
  result: RecallResult,
  review: SemanticReview,
  threshold: number,
): { effective: EffectiveMatch[]; summary: string } {
  const localCount = result.matched.length;
  const consideredById = new Map(
    result.considered.map((row) => [row.skillId, row]),
  );
  const effective: EffectiveMatch[] = [];
  let passed = 0;
  for (const { skill } of result.matched) {
    const row = consideredById.get(skill.id);
    if (!row) continue;
    // 弹掉本地阶段末尾的「注入本轮上下文」，改由语义复核结论收尾。
    const last = row.reasons.at(-1) ?? '';
    if (last.startsWith('总分 ') && last.includes('且在每轮上限内')) {
      row.reasons.pop();
    }
    if (review.type === 'error') {
      row.injected = false;
      row.reasons.push(
        `语义复核失败（${review.message}）→ 保守不注入本轮上下文`,
      );
      continue;
    }
    const verdict = review.verdicts.get(skill.id);
    if (verdict?.relevant) {
      passed += 1;
      row.injected = true;
      row.reasons.push(`语义复核：适用（${verdict.reason}）`);
      row.reasons.push('语义复核通过，且在每轮上限内 → 注入本轮上下文');
      effective.push({ skill, considered: row });
    } else {
      row.injected = false;
      const reason = verdict?.reason ?? '模型未返回判定';
      row.reasons.push(`语义复核：不适用（${reason}）→ 未注入本轮上下文`);
    }
  }
  const thresholdText = threshold.toFixed(2);
  let summary: string;
  if (review.type === 'error') {
    summary = `本地命中 ${localCount} 条，但语义复核失败，未注入任何经验（阈值 ${thresholdText}）`;
  } else if (passed === 0) {
    summary = `本地命中 ${localCount} 条，语义复核均不适用，未注入任何经验（阈值 ${thresholdText}）`;
  } else if (passed < localCount) {
    summary = `本地命中 ${localCount} 条，语义复核通过 ${passed} 条并注入（阈值 ${thresholdText}）`;
  } else {
    summary = `语义复核通过 ${passed} 条并注入（阈值 ${thresholdText}）`;
  }
  return { effective, summary };
}

/** 助手在当前回合显式触发提炼后，跳过该回合结束时的自动提炼，避免重复调用模型。 */
const agentDistilledSessions = new Set<string>();

function sessionKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

export async function handleBeforeTurn(
  input: PluginTurnStart,
  scope: PluginScope,
): Promise<PluginTurnContext[]> {
  if (!isValidWorkspaceId(input.workspaceId)) {
    warnWithLog(
      scope,
      'turn.invalid-workspace',
      `忽略非法工作区的会话前钩子：${String(input.workspaceId)}`,
      {
        workspaceId: String(input.workspaceId),
        sessionId: input.sessionId,
        hook: 'beforeTurn',
      },
    );
    return [];
  }
  // 新回合开始：清掉上次可能未被消费的标记，避免误跳过本回合的自动提炼。
  agentDistilledSessions.delete(sessionKey(input.workspaceId, input.sessionId));
  const workspaceId = input.workspaceId;
  rememberWorkspace(workspaceId);
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const storedPrompt = clipText(prompt, 500);
  const promptKey = promptFeedbackKey(storedPrompt);
  const dataDir = scope.dataDir;
  const initialSettings = readSettings(scope);
  logEvent(scope, 'info', 'turn.before', {
    workspaceId,
    sessionId: input.sessionId,
    prompt: promptPreview(prompt, 500),
    promptLength: prompt.length,
    isNewSession: input.isNewSession,
    persisted: input.persisted,
    matchMode: initialSettings.matchMode,
    distillLevel: initialSettings.distillLevel,
    threshold: initialSettings.threshold,
    maxInject: initialSettings.maxInject,
    maxChars: initialSettings.maxChars,
    semanticGate: initialSettings.semanticGate,
  });
  try {
    // 1. 锁内读取设置、启用经验与当前话术的屏蔽记录，筛出生效为触发词模式的经验并完成本地确定性打分后立即释放锁。
    // SKILL 模式的经验由宿主交给 AI 自主匹配，不参与触发词检索、语义复核与上下文注入。
    const loaded = await withLibraryLock(dataDir, () =>
      withLibraryStore(dataDir, (store) => {
        const settings = readSettings(scope);
        const activeSkills = store
          .listSkills()
          .filter((skill) => isSkillActive(skill));
        const injectSkills = activeSkills.filter(
          (skill) =>
            effectiveSkillMatchMode(skill, settings.matchMode) === 'inject',
        );
        const skillListSkillCount = activeSkills.length - injectSkills.length;
        const skillListSkills = skillListSkillsForLog(
          activeSkills,
          settings.matchMode,
        );
        // 只有存在启用经验且全部生效为 SKILL 模式时才跳过检索；没有任何启用经验时仍记录空决策。
        if (activeSkills.length > 0 && injectSkills.length === 0) {
          return {
            kind: 'skip' as const,
            settings,
            activeSkillCount: activeSkills.length,
            skillListSkillCount,
            skillListSkills,
          };
        }
        const blockedSkillIds = new Set(
          store.listPromptExcludedSkillIds(promptKey),
        );
        const result = evaluateRecall(prompt, injectSkills, {
          threshold: settings.threshold,
          maxInject: settings.maxInject,
          blockedSkillIds,
        });
        const injectModes = new Map<string, LoggedSkillMode>(
          injectSkills.map((skill) => [
            skill.id,
            {
              matchMode: skill.matchMode,
              effectiveMatchMode: effectiveSkillMatchMode(
                skill,
                settings.matchMode,
              ),
            },
          ]),
        );
        return {
          kind: 'evaluated' as const,
          settings,
          result,
          enabledCount: injectSkills.length,
          activeSkillCount: activeSkills.length,
          skillListSkillCount,
          skillListSkills,
          injectModes,
          blockedSkillIds: [...blockedSkillIds],
        };
      }),
    );
    if (loaded.kind === 'skip') {
      logEvent(scope, 'info', 'match.skip', {
        workspaceId,
        sessionId: input.sessionId,
        reason: 'no-inject-skills',
        globalMatchMode: loaded.settings.matchMode,
        activeSkillCount: loaded.activeSkillCount,
        skillListSkillCount: loaded.skillListSkillCount,
        skillListSkills: loaded.skillListSkills,
      });
      return [];
    }
    const {
      settings,
      result,
      enabledCount,
      activeSkillCount,
      skillListSkillCount,
      skillListSkills,
      injectModes,
      blockedSkillIds,
    } = loaded;
    logEvent(scope, 'info', 'match.local', {
      workspaceId,
      sessionId: input.sessionId,
      globalMatchMode: settings.matchMode,
      threshold: settings.threshold,
      maxInject: settings.maxInject,
      semanticGate: settings.semanticGate,
      enabledSkillCount: enabledCount,
      activeSkillCount,
      skillListSkillCount,
      skillListSkills,
      blockedSkillIds,
      localMatchedIds: result.matched.map((item) => item.skill.id),
      summary: result.summary,
      considered: consideredForLog(result.considered, injectModes),
    });

    // 2. 本地有候选过线且开启语义复核时，锁外只调用一次宿主模型批量复核。
    let effective: EffectiveMatch[] = [];
    let summary = result.summary;
    const semanticApplied =
      settings.semanticGate && result.matched.length > 0;
    if (semanticApplied) {
      const semanticStartedAt = Date.now();
      const review = await reviewSemantics(
        scope,
        prompt,
        result.matched.map((item) => item.skill),
        { workspaceId, sessionId: input.sessionId },
      );
      logEvent(scope, review.type === 'pass' ? 'info' : 'warn', 'match.semantic', {
        workspaceId,
        sessionId: input.sessionId,
        ok: review.type === 'pass',
        durationMs: Date.now() - semanticStartedAt,
        candidates: result.matched.map(({ skill, considered }) => ({
          skillId: skill.id,
          title: skill.title,
          score: considered.score,
        })),
        ...(review.type === 'pass'
          ? {
              verdicts: [...review.verdicts.entries()].map(
                ([skillId, verdict]) => ({
                  skillId,
                  relevant: verdict.relevant,
                  reason: verdict.reason,
                }),
              ),
            }
          : { error: review.message }),
      });
      const gated = applySemanticGate(result, review, settings.threshold);
      effective = gated.effective;
      summary = gated.summary;
    } else {
      for (const item of result.matched) {
        const row = result.considered.find(
          (considered) => considered.skillId === item.skill.id,
        );
        if (row) effective.push({ skill: item.skill, considered: row });
      }
    }

    // 3. 锁内事务写入注入统计与本次决策记录。
    // 语义复核等异步阶段期间用户可能编辑/停用/删除经验或调整设置，写入前必须按最新状态复核，
    // 不能把过期或已失效的经验注入上下文或累计统计。
    const {
      contexts,
      decision,
      finalEffective,
      finalSummary,
      finalSettings,
    } = await withLibraryLock(dataDir, () =>
      withLibraryTx(dataDir, (store) => {
        const library = store.listSkills();
        const latestSettings = readSettings(scope);
        const now = Date.now();
        const contextsOut: PluginTurnContext[] = [];
        const updatedSkills = new Map<string, LearnedSkill>();
        const finalEffective: EffectiveMatch[] = [];
        const consideredOut: ConsideredSkill[] = result.considered.map(
          (row) => ({
            ...row,
            reasons: [...row.reasons],
          }),
        );
        const consideredById = new Map(
          consideredOut.map((row) => [row.skillId, row]),
        );
        let injectedChars = 0;
        let droppedCount = 0;
        const ordered = [...effective].sort(
          (a, b) => b.considered.score - a.considered.score,
        );
        for (const { skill, considered } of ordered) {
          let row = consideredById.get(skill.id);
          if (!row) {
            row = {
              skillId: skill.id,
              name: skill.name,
              title: skill.title,
              score: considered.score,
              passed: considered.passed,
              injected: false,
              reasons: [...considered.reasons],
            };
            consideredById.set(skill.id, row);
            consideredOut.push(row);
          }
          const stored = library.find((item) => item.id === skill.id);
          let dropReason: string | null = null;
          if (!stored) {
            dropReason = '写入前校验：经验已被删除 → 本次不注入';
          } else if (!isSkillActive(stored)) {
            dropReason = '写入前校验：经验已停用或进入待优化 → 本次不注入';
          } else if (
            effectiveSkillMatchMode(stored, latestSettings.matchMode) !==
            'inject'
          ) {
            dropReason = '写入前校验：匹配方式已切换为 SKILL → 本次不注入';
          } else if (stored.version !== skill.version) {
            dropReason = '写入前校验：复核期间经验内容已更新 → 本次不注入';
          } else if (considered.score < latestSettings.threshold) {
            dropReason = `写入前校验：匹配阈值已调整为 ${latestSettings.threshold.toFixed(2)}，当前分数不再达标 → 本次不注入`;
          } else if (finalEffective.length >= latestSettings.maxInject) {
            dropReason = `写入前校验：每轮最多注入 ${latestSettings.maxInject} 条，超出上限 → 未注入`;
          }
          if (dropReason || !stored) {
            droppedCount += 1;
            row.injected = false;
            if (dropReason && !row.reasons.includes(dropReason)) {
              row.reasons.push(dropReason);
            }
            continue;
          }
          const body = clipText(stored.body, latestSettings.maxChars);
          const content = `${body}\n\n---\n检索依据：${row.reasons.join('；')}`;
          contextsOut.push({
            title: `${stored.title}（匹配度 ${row.score.toFixed(2)}）`,
            content,
            source: stored.name,
          });
          injectedChars += content.length;
          row.injected = true;
          stored.stats.matched += 1;
          stored.stats.injected += 1;
          stored.stats.lastUsedAt = now;
          updatedSkills.set(stored.id, stored);
          finalEffective.push({ skill: stored, considered: row });
        }
        for (const skill of updatedSkills.values()) store.updateSkill(skill);
        const finalSummary =
          droppedCount === 0
            ? summary
            : contextsOut.length === 0
              ? `${summary}（写入前校验：${droppedCount} 条经验状态已变化，未注入）`
              : `${summary}（写入前校验：${droppedCount} 条经验状态已变化，已跳过）`;
        const decisionOut: RecallDecision = {
          id: newId('dec'),
          at: now,
          workspaceId,
          sessionId: input.sessionId,
          prompt: storedPrompt,
          threshold: latestSettings.threshold,
          considered: consideredOut,
          decision: contextsOut.length > 0 ? 'injected' : 'none',
          summary: finalSummary,
          injectedChars,
        };
        store.insertDecision(decisionOut);
        return {
          contexts: contextsOut,
          decision: decisionOut,
          finalEffective,
          finalSummary,
          finalSettings: latestSettings,
        };
      }),
    );
    emitChange(scope, workspaceId, 'decision', { decisionId: decision.id });
    logEvent(scope, 'info', 'match.result', {
      workspaceId,
      sessionId: input.sessionId,
      decisionId: decision.id,
      decision: decision.decision,
      summary: finalSummary,
      injectedChars: decision.injectedChars,
      threshold: finalSettings.threshold,
      semanticGate: finalSettings.semanticGate,
      semanticApplied,
      globalMatchMode: finalSettings.matchMode,
      activeSkillCount,
      skillListSkillCount,
      skillListSkills,
      injected: finalEffective.map(({ skill, considered }) => ({
        skillId: skill.id,
        name: skill.name,
        title: skill.title,
        matchMode: skill.matchMode,
        effectiveMatchMode: effectiveSkillMatchMode(
          skill,
          finalSettings.matchMode,
        ),
        score: considered.score,
      })),
      considered: consideredForLog(decision.considered, injectModes),
    });
    return contexts;
  } catch (error) {
    warnWithLog(scope, 'match.error', `会话前检索失败：${errorText(error)}`, {
      workspaceId,
      sessionId: input.sessionId,
      error: errorText(error),
    });
    return [];
  }
}

// ─── 会话后：片段收集 + 提炼候选 ────────────────────────────────────

function toEvidence(skill: LearnedSkill): ExistingEvidence {
  return {
    title: skill.title,
    description: skill.description,
    triggers: skill.triggers,
    searchHints: skill.searchHints,
  };
}

function toCandidateEvidence(candidate: Candidate): ExistingEvidence {
  return {
    title: candidate.title,
    description: candidate.description,
    triggers: candidate.triggers,
    searchHints: candidate.searchHints,
  };
}

/** 整会话提炼会按来源会话避免重复：同一会话已有待审核候选或已沉淀经验时直接提示。 */
function findSessionDuplicate(
  skills: readonly LearnedSkill[],
  pendingCandidates: readonly Candidate[],
  sessionId: string,
): string | null {
  const pending = pendingCandidates.find((item) => item.sessionId === sessionId);
  if (pending) {
    return `与待审核候选「${pending.title}」来自同一会话，请直接编辑该候选，或先删除它再重新提炼`;
  }
  const skill = skills.find((item) => item.sourceSessionId === sessionId);
  if (skill) {
    return `与已有经验「${skill.title}」来自同一会话；如需调整请直接编辑该经验`;
  }
  return null;
}

type SubmitResult =
  | { type: 'duplicate'; reason: string }
  | { type: 'candidate'; candidate: Candidate };

interface CollectionEntry {
  sessionId: string;
  prompt: string;
  outcome: CollectionOutcome;
  detail: string;
  candidateId?: string;
  origin?: 'turn' | 'session';
  /** 日志中用于区分触发来源：回合结束自动 / 页面整会话 / 助手当前会话。 */
  trigger?: 'turn' | 'session' | 'agent';
}

async function recordCollectionRecord(
  scope: PluginScope,
  workspaceId: string,
  entry: CollectionEntry,
): Promise<void> {
  try {
    const record: CollectionRecord = {
      id: newId('col'),
      at: Date.now(),
      workspaceId,
      sessionId: entry.sessionId,
      prompt: promptPreview(entry.prompt, 240),
      outcome: entry.outcome,
      detail: entry.detail,
      ...(entry.candidateId ? { candidateId: entry.candidateId } : {}),
      ...(entry.origin ? { origin: entry.origin } : {}),
    };
    await withLibraryLock(scope.dataDir, () =>
      withLibraryStore(scope.dataDir, (store) => {
        store.insertCollection(record);
      }),
    );
    const failed = entry.outcome === 'model-error' || entry.outcome === 'trace-error';
    logEvent(scope, failed ? 'warn' : 'info', 'collection.record', {
      recordId: record.id,
      workspaceId,
      sessionId: entry.sessionId,
      origin: entry.origin ?? 'turn',
      trigger: entry.trigger ?? entry.origin ?? 'turn',
      prompt: promptPreview(entry.prompt, 300),
      promptLength: entry.prompt.length,
      outcome: entry.outcome,
      detail: entry.detail,
      ...(entry.candidateId ? { candidateId: entry.candidateId } : {}),
    });
    emitChange(scope, workspaceId, 'collection', {
      collectionId: record.id,
    });
  } catch (error) {
    warnWithLog(scope, 'collection.record-error', `写入经验生成记录失败：${errorText(error)}`, {
      workspaceId,
      sessionId: entry.sessionId,
      outcome: entry.outcome,
      error: errorText(error),
    });
  }
}

/** 锁内查重并写入待审核候选；同时写入经验生成记录并发布事件。 */
async function saveDistilledSkill(
  scope: PluginScope,
  workspaceId: string,
  skill: DistilledSkill,
  origin: {
    sessionId: string;
    prompt: string;
    origin: 'turn' | 'session';
    trigger?: 'turn' | 'session' | 'agent';
  },
  reason: string,
): Promise<{
  outcome: 'candidate-created' | 'duplicate';
  detail: string;
  candidate?: Candidate;
}> {
  const dataDir = scope.dataDir;
  const submitted = await withLibraryLock(dataDir, (): SubmitResult =>
      withLibraryTx(dataDir, (store) => {
        const library = store.listSkills();
        const pendingCandidates = store.listPendingCandidates();
        if (origin.origin === 'session') {
          const sessionDuplicate = findSessionDuplicate(
            library,
            pendingCandidates,
            origin.sessionId,
          );
          if (sessionDuplicate) {
            return { type: 'duplicate', reason: sessionDuplicate };
          }
        }
        const duplicate = findDuplicate(
          skill,
          library.map(toEvidence),
          pendingCandidates.map(toCandidateEvidence),
        );
        if (duplicate) {
          return { type: 'duplicate', reason: duplicate };
        }
        const candidate: Candidate = {
          id: newId('cand'),
          type: 'new',
          status: 'pending',
          createdAt: Date.now(),
          workspaceId,
          sessionId: origin.sessionId,
          prompt: clipText(origin.prompt, 400),
          title: skill.title,
          description: skill.description,
          slug: skill.slug,
          tags: skill.tags,
          triggers: skill.triggers,
          searchHints: skill.searchHints,
          body: skill.body,
          confidence: skill.confidence,
          evidence: skill.evidence,
        };
        store.insertCandidate(candidate);
        return { type: 'candidate', candidate };
      }),
  );

  const collectionOrigin = {
    sessionId: origin.sessionId,
    prompt: origin.prompt,
    ...(origin.origin === 'session' ? { origin: 'session' as const } : {}),
    ...(origin.trigger ? { trigger: origin.trigger } : {}),
  };
  if (submitted.type === 'duplicate') {
    await recordCollectionRecord(scope, workspaceId, {
      ...collectionOrigin,
      outcome: 'duplicate',
      detail: submitted.reason,
    });
    return { outcome: 'duplicate', detail: submitted.reason };
  }
  const candidate = submitted.candidate;
  const prefix = origin.origin === 'session' ? '整会话提炼：' : '';
  const detail = `${prefix}提炼出候选「${candidate.title}」（置信度 ${candidate.confidence.toFixed(2)}）：${reason}`;
  await recordCollectionRecord(scope, workspaceId, {
    ...collectionOrigin,
    outcome: 'candidate-created',
    detail,
    candidateId: candidate.id,
  });
  emitChange(scope, workspaceId, 'candidate', { candidateId: candidate.id });
  return { outcome: 'candidate-created', detail, candidate };
}

export async function handleAfterTurn(
  event: PluginTurnEnd,
  scope: PluginScope,
): Promise<void> {
  if (!isValidWorkspaceId(event.workspaceId)) {
    logEvent(scope, 'warn', 'turn.after.skip', {
      workspaceId: String(event.workspaceId),
      sessionId: event.sessionId,
      reason: 'invalid-workspace',
    });
    return;
  }
  // 助手已在本次对话中显式触发整会话提炼：本回合不再自动提炼；失败或取消同样消费标记。
  if (agentDistilledSessions.delete(sessionKey(event.workspaceId, event.sessionId))) {
    logEvent(scope, 'info', 'turn.after.skip', {
      workspaceId: event.workspaceId,
      sessionId: event.sessionId,
      reason: 'agent-distilled',
    });
    return;
  }
  if (event.reason !== 'completed') {
    logEvent(scope, 'info', 'turn.after.skip', {
      workspaceId: event.workspaceId,
      sessionId: event.sessionId,
      reason: 'not-completed',
      eventReason: event.reason,
    });
    return;
  }
  const settings = readSettings(scope);
  if (settings.distillLevel === 'off') {
    logEvent(scope, 'info', 'turn.after.skip', {
      workspaceId: event.workspaceId,
      sessionId: event.sessionId,
      reason: 'distill-off',
      distillLevel: settings.distillLevel,
    });
    return;
  }

  const workspaceId = event.workspaceId;
  const dataDir = scope.dataDir;
  const prompt = typeof event.prompt === 'string' ? event.prompt.trim() : '';
  logEvent(scope, 'info', 'distill.start', {
    trigger: 'turn',
    workspaceId,
    sessionId: event.sessionId,
    prompt: promptPreview(prompt, 500),
    promptLength: prompt.length,
    distillLevel: settings.distillLevel,
  });

  const recordCollection = (
    outcome: CollectionOutcome,
    detail: string,
    candidateId?: string,
  ): Promise<void> =>
    recordCollectionRecord(scope, workspaceId, {
      sessionId: event.sessionId,
      prompt,
      outcome,
      detail,
      origin: 'turn',
      trigger: 'turn',
      ...(candidateId ? { candidateId } : {}),
    });

  // 1. 只读拉取会话轨迹并切出本轮片段。
  let traceMessages: Awaited<ReturnType<typeof scope.sessions.messages>>;
  try {
    traceMessages = await scope.sessions.messages(
      workspaceId,
      event.sessionId,
    );
  } catch (error) {
    await recordCollection(
      'trace-error',
      `读取会话轨迹失败：${errorText(error)}`,
    );
    return;
  }
  const slice = sliceCurrentTurn(traceMessages, prompt);
  // 本回合调用了整会话提炼命令（即使命令在到达标记逻辑前就失败）：不再自动提炼，
  // 避免把“让助手沉淀经验”的请求本身蒸馏成新的经验。
  if (hasAgentDistillInvocation(slice)) {
    logEvent(scope, 'info', 'turn.after.skip', {
      workspaceId,
      sessionId: event.sessionId,
      reason: 'agent-distill-invocation',
    });
    return;
  }
  const traceText = formatTrace(slice);
  const contentLength = meaningfulLength(traceText);
  const toolBlocks = hasToolBlocks(slice);
  logEvent(scope, 'info', 'distill.trace', {
    trigger: 'turn',
    workspaceId,
    sessionId: event.sessionId,
    messageCount: traceMessages.length,
    sliceMessageCount: slice.length,
    traceChars: traceText.length,
    contentLength,
    hasToolBlocks: toolBlocks,
  });
  if (contentLength < MIN_TURN_CHARS && !toolBlocks) {
    await recordCollection(
      'too-short',
      `本轮片段有效内容约 ${contentLength} 字且没有工具调用，低于 ${MIN_TURN_CHARS} 字，跳过提炼`,
    );
    return;
  }

  // 2. 取已有经验/候选快照（供提示词去重参考）。
  const snapshot = await withLibraryLock(dataDir, () =>
    withLibraryStore(dataDir, (store) => ({
      skills: store.listSkills().map(toEvidence),
      candidates: store.listPendingCandidates().map(toCandidateEvidence),
    })),
  );
  const promptInput = buildDistillPrompt({
    now: Date.now(),
    userPrompt: prompt,
    traceText,
    existingSkills: snapshot.skills,
    existingCandidates: snapshot.candidates,
    strictness: settings.distillLevel,
    scope: 'turn',
  });

  // 3. 锁外调用宿主模型做一次文本补全。
  let response: string;
  try {
    response = await completeModel(
      scope,
      'distill-turn',
      {
        system: promptInput.system,
        prompt: promptInput.prompt,
        timeoutMs: 60_000,
      },
      {
        trigger: 'turn',
        workspaceId,
        sessionId: event.sessionId,
        strictness: settings.distillLevel,
        existingSkills: snapshot.skills.length,
        existingCandidates: snapshot.candidates.length,
      },
    );
  } catch (error) {
    await recordCollection('model-error', `模型调用失败：${errorText(error)}`);
    return;
  }
  const outcome = parseDistillResponse(response, prompt);
  if (!outcome) {
    logEvent(scope, 'warn', 'distill.parse-error', {
      trigger: 'turn',
      workspaceId,
      sessionId: event.sessionId,
      responseChars: response.length,
      responsePreview: promptPreview(response, 300),
    });
    await recordCollection(
      'model-error',
      `模型输出无法解析为经验 JSON：${promptPreview(response, 160)}`,
    );
    return;
  }
  if (outcome.type === 'none') {
    await recordCollection('no-experience', outcome.reason);
    return;
  }

  // 4. 提交候选：锁内重新查重，避免并发回合产生重复候选。
  await saveDistilledSkill(
    scope,
    workspaceId,
    outcome.skill,
    { sessionId: event.sessionId, prompt, origin: 'turn', trigger: 'turn' },
    outcome.reason,
  );
}

function messageText(message: PluginTraceMessage): string {
  return message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
    .trim();
}

function firstUserPrompt(messages: readonly PluginTraceMessage[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = messageText(message);
    if (text) return text;
  }
  return '';
}

/** 收集会话中全部用户消息文本，供提炼兜底校验用户明确说出的对象名 / 别名。 */
function allUserPrompts(messages: readonly PluginTraceMessage[]): string[] {
  const result: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = messageText(message);
    if (text) result.push(text);
  }
  return result;
}

// ─── 整会话提炼 ──────────────────────────────────────────────────────

/** 列出当前工作区可选择的会话摘要（最近更新在前）。 */
export async function listSessions(
  scope: PluginScope,
  workspaceId: string,
): Promise<SessionOption[]> {
  assertWorkspace(workspaceId);
  const items = await scope.sessions.list(workspaceId);
  const result: SessionOption[] = [];
  for (const item of items) {
    if (!item || typeof item.sessionId !== 'string') continue;
    const sessionId = item.sessionId.trim();
    if (!sessionId) continue;
    const createdAt = Number(item.createdAt);
    const updatedAt = Number(item.updatedAt);
    const messageCount = Number(item.messageCount);
    const title =
      typeof item.title === 'string' && item.title.trim()
        ? item.title.replace(/\s+/g, ' ').trim().slice(0, 80)
        : '未命名会话';
    result.push({
      sessionId,
      title,
      createdAt: Number.isFinite(createdAt) ? createdAt : 0,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      messageCount: Number.isFinite(messageCount)
        ? Math.max(0, Math.floor(messageCount))
        : 0,
    });
  }
  result.sort((a, b) => b.updatedAt - a.updatedAt);
  return result.slice(0, 60);
}

/** 判断某个轨迹块是否是对整会话提炼命令的 bash 调用。 */
function isAgentDistillInvocation(
  block: PluginTraceMessage['blocks'][number],
): boolean {
  if (block.type !== 'tool' || block.toolName !== 'bash') return false;
  const args = block.args;
  if (!args || typeof args !== 'object') return false;
  const argv = (args as Record<string, unknown>)['argv'];
  if (!Array.isArray(argv)) return false;
  const tokens = argv.filter((item): item is string => typeof item === 'string');
  if (tokens.length < 3 || tokens[0] !== 'ws') return false;
  return (
    tokens[1]!.includes('autonomous-learning') &&
    tokens[2] === 'distillCurrentSession'
  );
}

/** 轨迹片段中是否出现整会话提炼命令调用。 */
function hasAgentDistillInvocation(
  messages: readonly PluginTraceMessage[],
): boolean {
  return messages.some((message) =>
    message.blocks.some(isAgentDistillInvocation),
  );
}

/** 助手触发提炼时，过滤掉本次命令自身的 bash 调用块，避免自指动作混入经验轨迹。 */
function stripAgentDistillInvocation(
  messages: readonly PluginTraceMessage[],
): PluginTraceMessage[] {
  const result: PluginTraceMessage[] = [];
  for (const message of messages) {
    const blocks = message.blocks.filter(
      (block) => !isAgentDistillInvocation(block),
    );
    if (blocks.length > 0) result.push({ ...message, blocks });
  }
  return result;
}

export interface DistillSessionOptions {
  /** 助手从对话中触发时为 true：过滤掉提炼命令自身的调用记录。 */
  omitSelfInvocation?: boolean;
}

/** 分页读取完整会话轨迹时每页请求的消息条数（宿主单次上限更宽）。 */
const SESSION_TRACE_PAGE_SIZE = 200;

/** 分页读取完整会话轨迹，不再受最近 600 条限制。 */
async function readSessionTracePages(
  scope: PluginScope,
  workspaceId: string,
  sessionId: string,
): Promise<PluginTraceMessage[]> {
  // 兼容尚未提供分页能力的旧宿主：退回一次性读取最近消息。
  if (typeof scope.sessions.messagesPage !== 'function') {
    return scope.sessions.messages(workspaceId, sessionId, {
      maxMessages: MAX_SESSION_TRACE_MESSAGES,
    });
  }
  const messages: PluginTraceMessage[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await scope.sessions.messagesPage(
      workspaceId,
      sessionId,
      cursor === undefined
        ? { maxMessages: SESSION_TRACE_PAGE_SIZE }
        : { cursor, maxMessages: SESSION_TRACE_PAGE_SIZE },
    );
    if (!page || !Array.isArray(page.messages)) {
      throw new Error('宿主返回了非法的会话轨迹分页');
    }
    messages.push(...page.messages);
    if (!page.nextCursor) break;
    if (page.messages.length === 0) {
      throw new Error('会话轨迹分页没有进展');
    }
    if (seenCursors.has(page.nextCursor)) {
      throw new Error('宿主返回了重复的会话轨迹游标');
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return messages;
}

function clampNote(note: string, maxChars: number): string {
  const trimmed = note.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

type SessionDigestResult =
  | { ok: true; digest: string }
  | { ok: false; detail: string };

interface TraceLogMeta {
  trigger: 'turn' | 'session' | 'agent';
  workspaceId: string;
  sessionId: string;
}

/** 摘要总长超过最终提炼预算时，按组调用模型压缩合并，直到放入预算。 */
async function compressSessionNotes(
  scope: PluginScope,
  userPrompt: string,
  initialNotes: readonly string[],
  meta: TraceLogMeta,
): Promise<SessionDigestResult> {
  let notes = initialNotes.map((note) => note.trim()).filter(Boolean);
  for (let round = 0; round <= MAX_SESSION_DIGEST_MERGE_ROUNDS; round += 1) {
    const composed = composeSessionNotes(notes);
    if (composed.length <= MAX_SESSION_DIGEST_CHARS) {
      return { ok: true, digest: composed };
    }
    if (round === MAX_SESSION_DIGEST_MERGE_ROUNDS) {
      return { ok: true, digest: clipSessionDigest(composed) };
    }
    const groups = groupSessionNotes(notes, SESSION_NOTE_GROUP_CHARS);
    if (groups.length === 0 || (groups.length === 1 && notes.length <= 1)) {
      return { ok: true, digest: clipSessionDigest(composed) };
    }
    const merged: string[] = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index]!;
      const promptInput = buildSessionDigestMergePrompt({
        userPrompt,
        notesText: group
          .map((note, noteIndex) => `【摘要 ${noteIndex + 1}】\n${note}`)
          .join('\n\n'),
        groupIndex: index + 1,
        groupCount: groups.length,
      });
      let response: string;
      try {
        response = await completeModel(
          scope,
          'session-digest-merge',
          {
            system: promptInput.system,
            prompt: promptInput.prompt,
            timeoutMs: 90_000,
          },
          {
            ...meta,
            round: round + 1,
            groupIndex: index + 1,
            groupCount: groups.length,
            notesCount: notes.length,
          },
        );
      } catch (error) {
        return {
          ok: false,
          detail: `分段摘要合并失败（第 ${round + 1} 轮第 ${index + 1}/${groups.length} 组）：${errorText(error)}`,
        };
      }
      const mergedNote = response.trim();
      if (!mergedNote) {
        logEvent(scope, 'warn', 'distill.digest-empty', {
          ...meta,
          stage: 'merge',
          round: round + 1,
          groupIndex: index + 1,
          groupCount: groups.length,
        });
        return {
          ok: false,
          detail: `分段摘要合并返回为空（第 ${round + 1} 轮第 ${index + 1}/${groups.length} 组）`,
        };
      }
      merged.push(clampNote(mergedNote, MAX_MERGED_NOTE_CHARS));
    }
    const nextComposed = composeSessionNotes(merged);
    // 模型没有压短时不再继续调用，保留当前结果做确定性兜底截断。
    if (nextComposed.length >= composed.length) {
      return { ok: true, digest: clipSessionDigest(nextComposed) };
    }
    notes = merged;
  }
  return { ok: true, digest: clipSessionDigest(composeSessionNotes(notes)) };
}

/** 长会话先逐块生成事实摘要，再按预算合并为最终提炼可用的会话摘要。 */
async function summarizeSessionChunks(
  scope: PluginScope,
  userPrompt: string,
  chunks: readonly SessionTraceChunk[],
  meta: TraceLogMeta,
): Promise<SessionDigestResult> {
  const notes: string[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const promptInput = buildSessionChunkPrompt({
      chunkIndex: index + 1,
      chunkCount: chunks.length,
      userPrompt,
      traceText: chunks[index]!.text,
    });
    let response: string;
    try {
      response = await completeModel(
        scope,
        'session-digest-chunk',
        {
          system: promptInput.system,
          prompt: promptInput.prompt,
          timeoutMs: 90_000,
        },
        {
          ...meta,
          chunkIndex: index + 1,
          chunkCount: chunks.length,
          chunkChars: chunks[index]!.text.length,
        },
      );
    } catch (error) {
      return {
        ok: false,
        detail: `分段摘要失败（片段 ${index + 1}/${chunks.length}）：${errorText(error)}`,
      };
    }
    const note = response.trim();
    if (!note) {
      logEvent(scope, 'warn', 'distill.digest-empty', {
        ...meta,
        stage: 'chunk',
        chunkIndex: index + 1,
        chunkCount: chunks.length,
      });
      return {
        ok: false,
        detail: `分段摘要返回为空（片段 ${index + 1}/${chunks.length}）`,
      };
    }
    notes.push(clampNote(note, MAX_CHUNK_NOTE_CHARS));
  }
  return compressSessionNotes(scope, userPrompt, notes, meta);
}

/** 对一整个会话做一次提炼：读整段轨迹 → 模型判断 → 候选或记录。 */
export async function distillSession(
  scope: PluginScope,
  workspaceId: string,
  sessionId: string,
  options: DistillSessionOptions = {},
): Promise<DistillSessionResult> {
  assertWorkspace(workspaceId);
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (
    !sid ||
    sid.length > 128 ||
    !/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/.test(sid)
  ) {
    throw new Error('缺少或非法的会话 id');
  }
  const settings = readSettings(scope);
  const dataDir = scope.dataDir;
  const trigger: 'session' | 'agent' = options.omitSelfInvocation
    ? 'agent'
    : 'session';
  const logMeta: TraceLogMeta = { trigger, workspaceId, sessionId: sid };
  logEvent(scope, 'info', 'distill.start', {
    trigger,
    workspaceId,
    sessionId: sid,
    distillLevel: settings.distillLevel,
    omitSelfInvocation: Boolean(options.omitSelfInvocation),
  });

  let messages: PluginTraceMessage[];
  try {
    messages = await readSessionTracePages(scope, workspaceId, sid);
    if (options.omitSelfInvocation) {
      messages = stripAgentDistillInvocation(messages);
    }
  } catch (error) {
    const detail = `整会话提炼：读取会话轨迹失败：${errorText(error)}`;
    await recordCollectionRecord(scope, workspaceId, {
      sessionId: sid,
      prompt: '',
      outcome: 'trace-error',
      detail,
      origin: 'session',
      trigger,
    });
    return {
      state: await getState(scope, workspaceId),
      outcome: 'trace-error',
      detail,
    };
  }

  const userPrompt = firstUserPrompt(messages);
  const recordSession = (
    outcome: CollectionOutcome,
    detail: string,
    candidateId?: string,
  ): Promise<void> =>
    recordCollectionRecord(scope, workspaceId, {
      sessionId: sid,
      prompt: userPrompt,
      outcome,
      detail,
      origin: 'session',
      trigger,
      ...(candidateId ? { candidateId } : {}),
    });

  if (messages.length === 0) {
    logEvent(scope, 'info', 'distill.trace', {
      ...logMeta,
      messageCount: 0,
      prompt: '',
      promptLength: 0,
      chunkCount: 0,
      contentLength: 0,
      hasToolBlocks: false,
    });
    const detail = '整会话提炼：会话不存在或没有可读取的消息';
    await recordSession('trace-error', detail);
    return {
      state: await getState(scope, workspaceId),
      outcome: 'trace-error',
      detail,
    };
  }

  const fullChunks = splitSessionTraceChunks(
    messages,
    MAX_SESSION_TRACE_CHARS,
  );
  const contentLength = fullChunks.reduce(
    (sum, chunk) => sum + meaningfulLength(chunk.text),
    0,
  );
  const toolBlocks = hasToolBlocks(messages);
  logEvent(scope, 'info', 'distill.trace', {
    ...logMeta,
    messageCount: messages.length,
    prompt: promptPreview(userPrompt, 300),
    promptLength: userPrompt.length,
    chunkCount: fullChunks.length,
    contentLength,
    hasToolBlocks: toolBlocks,
  });
  if (contentLength < MIN_TURN_CHARS && !toolBlocks) {
    const detail = `整会话提炼：有效内容约 ${contentLength} 字且没有工具调用，低于 ${MIN_TURN_CHARS} 字，跳过提炼`;
    await recordSession('too-short', detail);
    return {
      state: await getState(scope, workspaceId),
      outcome: 'too-short',
      detail,
    };
  }

  const snapshot = await withLibraryLock(dataDir, () =>
    withLibraryStore(dataDir, (store) => {
      const skills = store.listSkills();
      const candidates = store.listPendingCandidates();
      return {
        skills: skills.map(toEvidence),
        candidates: candidates.map(toCandidateEvidence),
        sessionDuplicate: findSessionDuplicate(skills, candidates, sid),
      };
    }),
  );
  if (snapshot.sessionDuplicate) {
    const detail = snapshot.sessionDuplicate;
    await recordSession('duplicate', detail);
    return {
      state: await getState(scope, workspaceId),
      outcome: 'duplicate',
      detail,
    };
  }
  let traceText = fullChunks[0]?.text ?? '';
  let traceType: 'raw' | 'digest' = 'raw';
  const needsChunkSummary =
    fullChunks.length > 1 ||
    (fullChunks[0]?.text.length ?? 0) > MAX_SESSION_TRACE_CHARS;
  if (needsChunkSummary) {
    const chunks = splitSessionTraceChunks(messages, SESSION_CHUNK_CHARS);
    logEvent(scope, 'info', 'distill.digest.start', {
      ...logMeta,
      chunkCount: chunks.length,
      chunkChars: SESSION_CHUNK_CHARS,
      digestBudgetChars: MAX_SESSION_DIGEST_CHARS,
    });
    const digestResult = await summarizeSessionChunks(
      scope,
      userPrompt,
      chunks,
      logMeta,
    );
    if (!digestResult.ok) {
      logEvent(scope, 'warn', 'distill.digest.result', {
        ...logMeta,
        ok: false,
        chunkCount: chunks.length,
        error: digestResult.detail,
      });
      const detail = `模型调用失败：${digestResult.detail}`;
      await recordSession('model-error', detail);
      return {
        state: await getState(scope, workspaceId),
        outcome: 'model-error',
        detail,
      };
    }
    logEvent(scope, 'info', 'distill.digest.result', {
      ...logMeta,
      ok: true,
      chunkCount: chunks.length,
      digestChars: digestResult.digest.length,
    });
    traceText = digestResult.digest;
    traceType = 'digest';
  }
  const strictness =
    settings.distillLevel === 'off' ? 'strict' : settings.distillLevel;
  const promptInput = buildDistillPrompt({
    now: Date.now(),
    userPrompt,
    traceText,
    traceType,
    existingSkills: snapshot.skills,
    existingCandidates: snapshot.candidates,
    // 关闭自动提炼时仍允许手动整会话提炼，按严格标准生成提示词。
    strictness,
    scope: 'session',
  });

  let response: string;
  try {
    response = await completeModel(
      scope,
      'distill-session',
      {
        system: promptInput.system,
        prompt: promptInput.prompt,
        timeoutMs: 90_000,
      },
      {
        ...logMeta,
        strictness,
        traceType,
        traceChars: traceText.length,
        existingSkills: snapshot.skills.length,
        existingCandidates: snapshot.candidates.length,
      },
    );
  } catch (error) {
    const detail = `模型调用失败：${errorText(error)}`;
    await recordSession('model-error', detail);
    return {
      state: await getState(scope, workspaceId),
      outcome: 'model-error',
      detail,
    };
  }
  const outcome = parseDistillResponse(response, allUserPrompts(messages));
  if (!outcome) {
    logEvent(scope, 'warn', 'distill.parse-error', {
      ...logMeta,
      responseChars: response.length,
      responsePreview: promptPreview(response, 300),
    });
    const detail = `模型输出无法解析为经验 JSON：${promptPreview(response, 160)}`;
    await recordSession('model-error', detail);
    return {
      state: await getState(scope, workspaceId),
      outcome: 'model-error',
      detail,
    };
  }
  if (outcome.type === 'none') {
    await recordSession('no-experience', outcome.reason);
    return {
      state: await getState(scope, workspaceId),
      outcome: 'no-experience',
      detail: outcome.reason,
    };
  }

  const submitted = await saveDistilledSkill(
    scope,
    workspaceId,
    outcome.skill,
    { sessionId: sid, prompt: userPrompt, origin: 'session', trigger },
    outcome.reason,
  );
  const nextState = await getState(scope, workspaceId);
  return {
    state: nextState,
    outcome: submitted.outcome,
    detail: submitted.detail,
    ...(submitted.candidate
      ? {
          candidateId: submitted.candidate.id,
          candidateTitle: submitted.candidate.title,
        }
      : {}),
  };
}

/**
 * 助手在对话中触发当前会话提炼：复用整会话提炼流程并返回紧凑结果，
 * 同时标记本会话，让当前回合结束时跳过自动提炼，避免重复调用模型。
 */
export async function distillSessionForAgent(
  scope: PluginScope,
  workspaceId: string,
  sessionId: string,
): Promise<AgentDistillResult> {
  // 进入提炼前就登记标记：即使后续校验或模型调用抛错，本回合结束时也不再自动提炼，
  // 否则会把“请把这次对话沉淀成经验”的请求本身当成普通回合去蒸馏。
  agentDistilledSessions.add(sessionKey(workspaceId, sessionId.trim()));
  let result: DistillSessionResult;
  try {
    result = await distillSession(scope, workspaceId, sessionId, {
      omitSelfInvocation: true,
    });
  } catch (error) {
    logEvent(scope, 'warn', 'agent.distill-error', {
      workspaceId,
      sessionId,
      error: errorText(error),
    });
    throw error;
  }
  return {
    outcome: result.outcome,
    detail: result.detail,
    ...(result.candidateId ? { candidateId: result.candidateId } : {}),
    ...(result.candidateTitle
      ? { candidateTitle: result.candidateTitle }
      : {}),
    needsReview: result.outcome === 'candidate-created',
  };
}

// ─── 页面状态 ───────────────────────────────────────────────────────

/**
 * 页面首屏数据：经验与待审核候选全量返回，已处理候选、经验注入记录、
 * 经验生成记录只返回最近若干条；完整历史与总数由 stats / getHistory 提供。
 */
export async function getState(
  scope: PluginScope,
  workspaceId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  rememberWorkspace(workspaceId);
  const dataDir = scope.dataDir;
  return withLibraryLock(dataDir, () =>
    withLibraryStore(dataDir, (store) => {
      const settings = readSettings(scope);
      const skills = store.listSkills();
      const pending = store.listPendingCandidates();
      const processed = store.listProcessedCandidates(
        STATE_RECENT_PROCESSED_CANDIDATES,
        0,
      );
      const decisions = store.listDecisions(STATE_RECENT_DECISIONS, 0);
      const collections = store.listCollections(STATE_RECENT_COLLECTIONS, 0);
      const totals = store.stats();
      const stats: StateStats = {
        skillsTotal: totals.skillsTotal,
        skillsEnabled: totals.skillsEnabled,
        pendingCandidates: totals.pendingCandidates,
        processedCandidatesTotal: totals.processedCandidatesTotal,
        injectedTotal: totals.injectedTotal,
        usefulTotal: totals.usefulTotal,
        uselessTotal: totals.uselessTotal,
        collectedTurns: totals.collectionsTotal,
        decisionsTotal: totals.decisionsTotal,
        collectionsTotal: totals.collectionsTotal,
      };
      return {
        workspaceId,
        generatedAt: Date.now(),
        settings,
        skills: [...skills].sort((a, b) => b.createdAt - a.createdAt),
        candidates: [...pending, ...processed].sort(
          (a, b) => b.createdAt - a.createdAt,
        ),
        decisions,
        collections,
        stats,
      };
    }),
  );
}

/** 历史查询的附加筛选条件；仅对对应历史类型生效，其他类型忽略。 */
export interface HistoryQueryOptions {
  /** 按最终判定筛选：all 全部、injected 已注入、none 未注入；非法值回退 all。 */
  decisionFilter?: DecisionFilter;
  /** 经验注入记录的用户请求包含匹配关键词（忽略 ASCII 大小写）；空串不筛选，最长 200 字。 */
  decisionQuery?: string;
  /** 经验生成记录按结果分组筛选：all 全部、created 已生成候选、skipped 未生成、failed 失败；非法值回退 all。 */
  collectionFilter?: CollectionFilter;
  /** 经验生成记录的用户请求包含匹配关键词（忽略 ASCII 大小写）；空串不筛选，最长 200 字。 */
  collectionQuery?: string;
}

/** 分页读取更早的历史记录（经验注入记录 / 经验生成记录 / 已处理候选）。 */
export async function getHistory(
  scope: PluginScope,
  workspaceId: string,
  kind: HistoryKind,
  offsetInput = 0,
  limitInput = HISTORY_DEFAULT_LIMIT,
  options: HistoryQueryOptions = {},
): Promise<HistoryPage<RecallDecision | CollectionRecord | Candidate>> {
  assertWorkspace(workspaceId);
  if (
    kind !== 'decisions' &&
    kind !== 'collections' &&
    kind !== 'processedCandidates'
  ) {
    throw new Error(`不支持的历史类型：${String(kind)}`);
  }
  const offset = Number.isFinite(offsetInput)
    ? Math.max(0, Math.floor(offsetInput))
    : 0;
  const limit = Number.isFinite(limitInput)
    ? Math.min(HISTORY_MAX_LIMIT, Math.max(1, Math.floor(limitInput)))
    : HISTORY_DEFAULT_LIMIT;
  const decisionFilter: DecisionFilter =
    options.decisionFilter === 'injected' || options.decisionFilter === 'none'
      ? options.decisionFilter
      : 'all';
  const decisionQuery =
    typeof options.decisionQuery === 'string'
      ? options.decisionQuery.trim().slice(0, 200)
      : '';
  const collectionFilter: CollectionFilter =
    options.collectionFilter === 'created' ||
    options.collectionFilter === 'skipped' ||
    options.collectionFilter === 'failed'
      ? options.collectionFilter
      : 'all';
  const collectionQuery =
    typeof options.collectionQuery === 'string'
      ? options.collectionQuery.trim().slice(0, 200)
      : '';
  const dataDir = scope.dataDir;
  return withLibraryLock(dataDir, () =>
    withLibraryStore(dataDir, (store) => {
      const totals = store.stats();
      if (kind === 'decisions') {
        const filter = { status: decisionFilter, query: decisionQuery };
        const filtered = decisionFilter !== 'all' || decisionQuery.length > 0;
        return {
          items: store.listDecisions(limit, offset, filter),
          total: filtered ? store.countDecisions(filter) : totals.decisionsTotal,
          offset,
          limit,
        };
      }
      if (kind === 'collections') {
        const filter = { status: collectionFilter, query: collectionQuery };
        const filtered =
          collectionFilter !== 'all' || collectionQuery.length > 0;
        return {
          items: store.listCollections(limit, offset, filter),
          total: filtered
            ? store.countCollections(filter)
            : totals.collectionsTotal,
          offset,
          limit,
        };
      }
      return {
        items: store.listProcessedCandidates(limit, offset),
        total: totals.processedCandidatesTotal,
        offset,
        limit,
      };
    }),
  );
}

// ─── 人工审核 ───────────────────────────────────────────────────────

function uniqueSkillName(slug: string, skills: readonly LearnedSkill[]): string {
  const cleaned = slug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const base = `learned-${cleaned || 'experience'}`.slice(0, 54);
  const taken = new Set(skills.map((skill) => skill.name));
  if (!taken.has(base)) return base;
  for (let index = 2; index < 1_000; index += 1) {
    const suffix = `-${index}`;
    const name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!taken.has(name)) return name;
  }
  return `${base.slice(0, 48)}-${Date.now().toString(36).slice(-6)}`;
}

export async function approveCandidate(
  scope: PluginScope,
  workspaceId: string,
  candidateId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!candidateId) throw new Error('缺少候选 id');
  const dataDir = scope.dataDir;
  const approved = await withLibraryLock(dataDir, () => {
    const result = withLibraryTx(dataDir, (store) => {
      const candidate = store.getCandidate(candidateId);
      if (!candidate) throw new Error('候选不存在或已被清理');
      if (candidate.status !== 'pending') {
        throw new Error('候选已处理，不能重复批准');
      }
      const now = Date.now();
      if (candidate.type === 'revision') {
        const targetId = candidate.revisionOfSkillId;
        if (!targetId) throw new Error('修订候选缺少原经验关联');
        const target = store.getSkill(targetId);
        if (!target) throw new Error('原经验不存在或已被删除，无法应用修订');
        // 修订前先把旧内容保存为历史版本，再原地更新原经验（不新建第二条经验）。
        store.insertSkillVersion(
          snapshotSkill(
            target,
            now,
            promptPreview(
              `修订前快照：${candidate.revisionSummary || candidate.title}`,
              240,
            ),
          ),
        );
        target.title = candidate.title;
        target.description = candidate.description;
        target.tags = [...candidate.tags];
        target.triggers = [...candidate.triggers];
        target.searchHints = [...candidate.searchHints];
        target.body = candidate.body;
        target.updatedAt = now;
        target.needsOptimization = false;
        target.version += 1;
        candidate.status = 'approved';
        candidate.decidedAt = now;
        candidate.skillId = target.id;
        store.updateSkill(target);
        store.updateCandidate(candidate);
        // 同一经验的其他待审核修订基于旧内容生成，原修订批准后一并关闭，避免再次覆盖新内容。
        const closedIds: string[] = [];
        for (const pending of store.listPendingRevisionsForSkill(target.id)) {
          if (pending.id === candidate.id) continue;
          pending.status = 'rejected';
          pending.decidedAt = now;
          pending.rejectReason = '同一经验的另一条修订已批准，旧修订自动关闭';
          store.updateCandidate(pending);
          closedIds.push(pending.id);
        }
        return {
          skill: target,
          candidateType: 'revision' as const,
          closedIds,
        };
      }
      const library = store.listSkills();
      const created: LearnedSkill = {
        id: newId('skill'),
        name: uniqueSkillName(candidate.slug, library),
        title: candidate.title,
        description: candidate.description,
        tags: candidate.tags,
        triggers: candidate.triggers,
        searchHints: candidate.searchHints,
        body: candidate.body,
        createdAt: now,
        updatedAt: now,
        sourceSessionId: candidate.sessionId,
        sourcePrompt: candidate.prompt,
        enabled: true,
        matchMode: 'inherit',
        needsOptimization: false,
        version: 1,
        stats: { matched: 0, injected: 0, useful: 0, useless: 0 },
      };
      candidate.type = 'new';
      candidate.status = 'approved';
      candidate.decidedAt = now;
      candidate.skillId = created.id;
      store.insertSkill(created);
      store.updateCandidate(candidate);
      return {
        skill: created,
        candidateType: 'new' as const,
        closedIds: [] as string[],
      };
    });
    // 事务提交后再生成运行时技能文件；写盘失败不破坏已保存数据，由后续对账修复。
    const globalMode = readSettings(scope).matchMode;
    try {
      syncSkillFiles(dataDir, result.skill, globalMode);
    } catch (error) {
      warnWithLog(scope, 'skill.file-write-error', `写入运行时技能文件失败：${errorText(error)}`, {
      skillId: result.skill.id,
      skillName: result.skill.name,
    });
    }
    return { ...result, globalMode };
  });
  emitChange(scope, workspaceId, 'skill', { skillId: approved.skill.id });
  emitChange(scope, workspaceId, 'candidate', { candidateId });
  for (const closedId of approved.closedIds) {
    emitChange(scope, workspaceId, 'candidate', { candidateId: closedId });
  }
  await refreshSkills(scope, workspaceId);
  logEvent(scope, 'info', 'candidate.approve', {
    workspaceId,
    candidateId,
    candidateType: approved.candidateType,
    skillId: approved.skill.id,
    skillName: approved.skill.name,
    skillTitle: approved.skill.title,
    skillActive: isSkillActive(approved.skill),
    version: approved.skill.version,
    ...(approved.closedIds.length > 0
      ? { closedCandidateIds: approved.closedIds }
      : {}),
    ...skillModeForLog(approved.skill, approved.globalMode),
  });
  return getState(scope, workspaceId);
}

export async function rejectCandidate(
  scope: PluginScope,
  workspaceId: string,
  candidateId: string,
  reason?: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!candidateId) throw new Error('缺少候选 id');
  const dataDir = scope.dataDir;
  const rejected = await withLibraryLock(dataDir, () => {
    const outcome = withLibraryTx(dataDir, (store) => {
      const candidate = store.getCandidate(candidateId);
      if (!candidate) throw new Error('候选不存在或已被清理');
      if (candidate.status !== 'pending') {
        throw new Error('候选已处理，不能重复删除');
      }
      candidate.status = 'rejected';
      candidate.decidedAt = Date.now();
      candidate.rejectReason = promptPreview(reason ?? '', 200) || '人工删除';
      store.updateCandidate(candidate);
      const candidateInfo = {
        candidateType: candidate.type,
        candidateTitle: candidate.title,
        rejectReason: candidate.rejectReason,
      };

      // 删除修订候选且没有其他待审核修订时，恢复原经验的启用状态（取消待优化暂停）。
      let restored: LearnedSkill | null = null;
      if (candidate.type === 'revision' && candidate.revisionOfSkillId) {
        const skill = store.getSkill(candidate.revisionOfSkillId);
        if (skill && skill.needsOptimization) {
          const otherPending = store
            .listPendingCandidates()
            .some(
              (item) =>
                item.type === 'revision' &&
                item.revisionOfSkillId === skill.id,
            );
          if (!otherPending) {
            skill.needsOptimization = false;
            store.updateSkill(skill);
            restored = skill;
          }
        }
      }
      return { restored, ...candidateInfo };
    });
    if (outcome.restored) {
      try {
        syncSkillFiles(dataDir, outcome.restored, readSettings(scope).matchMode);
      } catch (error) {
        warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
      }
    }
    return outcome;
  });
  emitChange(scope, workspaceId, 'candidate', { candidateId });
  if (rejected.restored) {
    emitChange(scope, workspaceId, 'skill', {
      skillId: rejected.restored.id,
    });
    if (isSkillActive(rejected.restored)) {
      await refreshSkills(scope, workspaceId);
    }
  }
  logEvent(scope, 'info', 'candidate.reject', {
    workspaceId,
    candidateId,
    candidateType: rejected.candidateType,
    candidateTitle: rejected.candidateTitle,
    reason: rejected.rejectReason,
    ...(rejected.restored
      ? {
          restoredSkillId: rejected.restored.id,
          ...skillModeForLog(
            rejected.restored,
            readSettings(scope).matchMode,
          ),
        }
      : {}),
  });
  return getState(scope, workspaceId);
}

/**
 * 人工放弃修订：清除待优化标记、关闭该经验的待审核修订候选并恢复注入。
 * 不修改经验正文与历史反馈统计；启用中的经验会重建运行时技能文件。
 */
export async function dismissSkillOptimization(
  scope: PluginScope,
  workspaceId: string,
  skillId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!skillId) throw new Error('缺少经验 id');
  const dataDir = scope.dataDir;
  const outcome = await withLibraryLock(dataDir, () => {
    const result = withLibraryTx(dataDir, (store) => {
      const skill = store.getSkill(skillId);
      if (!skill) throw new Error('经验不存在或已被删除');
      const wasActive = isSkillActive(skill);
      const now = Date.now();
      let flagChanged = false;
      if (skill.needsOptimization) {
        skill.needsOptimization = false;
        skill.updatedAt = now;
        store.updateSkill(skill);
        flagChanged = true;
      }
      const closedIds: string[] = [];
      for (const pending of store.listPendingRevisionsForSkill(skillId)) {
        pending.status = 'rejected';
        pending.decidedAt = now;
        pending.rejectReason = '人工选择不修订，恢复原经验注入';
        store.updateCandidate(pending);
        closedIds.push(pending.id);
      }
      return {
        skill,
        wasActive,
        flagChanged,
        closedIds,
        activeChanged: wasActive !== isSkillActive(skill),
      };
    });
    const globalMode = readSettings(scope).matchMode;
    if (result.activeChanged) {
      try {
        syncSkillFiles(dataDir, result.skill, globalMode);
      } catch (error) {
        warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
      }
    }
    return { ...result, globalMode };
  });
  if (outcome.flagChanged || outcome.activeChanged) {
    emitChange(scope, workspaceId, 'skill', { skillId: outcome.skill.id });
  }
  for (const candidateId of outcome.closedIds) {
    emitChange(scope, workspaceId, 'candidate', { candidateId });
  }
  if (outcome.activeChanged && isSkillActive(outcome.skill)) {
    await refreshSkills(scope, workspaceId);
  }
  logEvent(scope, 'info', 'skill.dismiss-optimization', {
    workspaceId,
    skillId,
    skillTitle: outcome.skill.title,
    flagChanged: outcome.flagChanged,
    activeChanged: outcome.activeChanged,
    closedCandidateIds: outcome.closedIds,
    ...skillModeForLog(outcome.skill, outcome.globalMode),
  });
  return getState(scope, workspaceId);
}

// ─── 经验库管理 ─────────────────────────────────────────────────────

export async function toggleSkill(
  scope: PluginScope,
  workspaceId: string,
  skillId: string,
  enabled: boolean,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!skillId) throw new Error('缺少经验 id');
  const dataDir = scope.dataDir;
  const outcome = await withLibraryLock(dataDir, () => {
    const target = withLibraryTx(dataDir, (store) => {
      const skill = store.getSkill(skillId);
      if (!skill) throw new Error('经验不存在或已被删除');
      skill.enabled = enabled;
      skill.updatedAt = Date.now();
      store.updateSkill(skill);
      return skill;
    });
    const globalMode = readSettings(scope).matchMode;
    try {
      syncSkillFiles(dataDir, target, globalMode);
    } catch (error) {
      warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
    }
    return { skill: target, globalMode };
  });
  emitChange(scope, workspaceId, 'skill', { skillId: outcome.skill.id });
  await refreshSkills(scope, workspaceId);
  logEvent(scope, 'info', 'skill.toggle', {
    workspaceId,
    skillId,
    skillTitle: outcome.skill.title,
    enabled,
    ...skillModeForLog(outcome.skill, outcome.globalMode),
  });
  return getState(scope, workspaceId);
}

export async function deleteSkill(
  scope: PluginScope,
  workspaceId: string,
  skillId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!skillId) throw new Error('缺少经验 id');
  const dataDir = scope.dataDir;
  const removed = await withLibraryLock(dataDir, () => {
    const result = withLibraryTx(dataDir, (store) => {
      const target = store.getSkill(skillId);
      if (!target) throw new Error('经验不存在或已被删除');
      const closedIds: string[] = [];
      const now = Date.now();
      for (const candidate of store.listPendingCandidates()) {
        if (
          candidate.type === 'revision' &&
          candidate.revisionOfSkillId === skillId
        ) {
          candidate.status = 'rejected';
          candidate.decidedAt = now;
          candidate.rejectReason = '原经验已删除，修订候选自动关闭';
          store.updateCandidate(candidate);
          closedIds.push(candidate.id);
        }
      }
      store.deleteSkill(skillId);
      return { target, closedIds };
    });
    const globalMode = readSettings(scope).matchMode;
    try {
      removeSkillMarkdown(dataDir, result.target.name);
    } catch (error) {
      warnWithLog(scope, 'skill.file-delete-error', `删除运行时技能文件失败：${errorText(error)}`, {
      skillId,
      skillName: result.target.name,
    });
    }
    return { ...result, globalMode };
  });
  emitChange(scope, workspaceId, 'skill', { skillId });
  for (const candidateId of removed.closedIds) {
    emitChange(scope, workspaceId, 'candidate', { candidateId });
  }
  await refreshSkills(scope, workspaceId);
  logEvent(scope, 'info', 'skill.delete', {
    workspaceId,
    skillId,
    skillTitle: removed.target.title,
    skillName: removed.target.name,
    closedCandidateIds: removed.closedIds,
    ...skillModeForLog(removed.target, removed.globalMode),
  });
  return getState(scope, workspaceId);
}

/** 删除单条经验注入记录（不撤销经验上已累计的反馈统计或话术屏蔽）。 */
export async function deleteDecisionRecord(
  scope: PluginScope,
  workspaceId: string,
  decisionIdInput: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  const decisionId =
    typeof decisionIdInput === 'string' ? decisionIdInput.trim() : '';
  if (!decisionId) throw new Error('缺少决策记录 id');
  const dataDir = scope.dataDir;
  await withLibraryLock(dataDir, () =>
    withLibraryTx(dataDir, (store) => {
      if (!store.deleteDecision(decisionId)) {
        throw new Error('经验注入记录不存在或已被删除');
      }
    }),
  );
  emitChange(scope, workspaceId, 'decision', { decisionId });
  return getState(scope, workspaceId);
}

/** 删除单条经验生成记录（不影响已生成的候选）。 */
export async function deleteCollectionRecord(
  scope: PluginScope,
  workspaceId: string,
  collectionIdInput: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  const collectionId =
    typeof collectionIdInput === 'string' ? collectionIdInput.trim() : '';
  if (!collectionId) throw new Error('缺少经验生成记录 id');
  const dataDir = scope.dataDir;
  await withLibraryLock(dataDir, () =>
    withLibraryTx(dataDir, (store) => {
      if (!store.deleteCollection(collectionId)) {
        throw new Error('经验生成记录不存在或已被删除');
      }
    }),
  );
  emitChange(scope, workspaceId, 'collection', { collectionId });
  return getState(scope, workspaceId);
}

/** 删除全部经验注入记录（不撤销经验上已累计的反馈统计或话术屏蔽）。 */
export async function deleteAllDecisionRecords(
  scope: PluginScope,
  workspaceId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  const dataDir = scope.dataDir;
  await withLibraryLock(dataDir, () =>
    withLibraryTx(dataDir, (store) => {
      store.deleteAllDecisions();
    }),
  );
  emitChange(scope, workspaceId, 'decision');
  return getState(scope, workspaceId);
}

/** 删除全部经验生成记录（不影响已生成的候选）。 */
export async function deleteAllCollectionRecords(
  scope: PluginScope,
  workspaceId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  const dataDir = scope.dataDir;
  await withLibraryLock(dataDir, () =>
    withLibraryTx(dataDir, (store) => {
      store.deleteAllCollections();
    }),
  );
  emitChange(scope, workspaceId, 'collection');
  return getState(scope, workspaceId);
}

/** 清空已处理候选（已批准 / 已删除）；保留待审核候选、经验库与历史版本。 */
export async function clearProcessedCandidateRecords(
  scope: PluginScope,
  workspaceId: string,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  const dataDir = scope.dataDir;
  await withLibraryLock(dataDir, () =>
    withLibraryTx(dataDir, (store) => {
      store.deleteProcessedCandidates();
    }),
  );
  emitChange(scope, workspaceId, 'candidate');
  return getState(scope, workspaceId);
}

// ─── 反馈闭环 ───────────────────────────────────────────────────────

export async function submitFeedback(
  scope: PluginScope,
  workspaceId: string,
  decisionId: string,
  skillId: string,
  verdict: FeedbackVerdict,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!decisionId || !skillId) throw new Error('缺少决策或经验 id');
  if (
    verdict !== 'useful' &&
    verdict !== 'useless' &&
    verdict !== 'mismatch'
  ) {
    throw new Error('反馈类型只能是 useful、useless 或 mismatch');
  }
  const dataDir = scope.dataDir;
  const changed = await withLibraryLock(dataDir, () => {
    const outcome = withLibraryTx(dataDir, (store) => {
      const decision = store.getDecision(decisionId);
      if (!decision) throw new Error('决策记录不存在或已过期');
      const row = decision.considered.find((item) => item.skillId === skillId);
      if (!row) throw new Error('该决策记录中没有这条经验');
      if (!row.injected) throw new Error('该经验此次未注入，无法反馈');
      const previous = row.feedback;
      if (previous === verdict) throw new Error('已提交过相同反馈');
      store.updateConsideredFeedback(decisionId, skillId, verdict);

      const skill = store.getSkill(skillId);

      // mismatch 只维护「话术 → 经验」的屏蔽关联；改回其他反馈时撤销。
      // 经验已删除时不再写入孤儿屏蔽记录，仅保留本次决策行的反馈标记。
      const promptKey = decisionPromptKey(decision.prompt);
      if (verdict === 'mismatch') {
        if (skill) {
          store.savePromptExclusion(
            promptKey,
            skillId,
            decision.prompt,
            Date.now(),
          );
        }
      } else if (previous === 'mismatch') {
        store.deletePromptExclusion(promptKey, skillId);
      }

      if (!skill) return null;
      const wasActive = isSkillActive(skill);
      let statsChanged = false;
      if (previous === 'useful') {
        skill.stats.useful = Math.max(0, skill.stats.useful - 1);
        statsChanged = true;
      } else if (previous === 'useless') {
        skill.stats.useless = Math.max(0, skill.stats.useless - 1);
        statsChanged = true;
      }
      if (verdict === 'useful') {
        skill.stats.useful += 1;
        statsChanged = true;
      } else if (verdict === 'useless') {
        skill.stats.useless += 1;
        statsChanged = true;
      }

      // 「内容不准」标记待优化并暂停注入；改回其他反馈且没有待审核修订时恢复。
      let flagChanged = false;
      if (verdict === 'useless') {
        if (!skill.needsOptimization) {
          skill.needsOptimization = true;
          flagChanged = true;
        }
      } else if (previous === 'useless' && skill.needsOptimization) {
        const pendingRevision = store.getPendingRevisionForSkill(skillId);
        if (!pendingRevision) {
          skill.needsOptimization = false;
          flagChanged = true;
        }
      }
      if (statsChanged || flagChanged) store.updateSkill(skill);
      const activeChanged = wasActive !== isSkillActive(skill);
      return { skill, flagChanged, activeChanged };
    });
    if (outcome?.activeChanged) {
      try {
        syncSkillFiles(dataDir, outcome.skill, readSettings(scope).matchMode);
      } catch (error) {
        warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
      }
    }
    return outcome;
  });
  emitChange(scope, workspaceId, 'decision', { decisionId });
  if (changed?.flagChanged) {
    emitChange(scope, workspaceId, 'skill', { skillId });
  }
  if (changed?.activeChanged) {
    await refreshSkills(scope, workspaceId);
  }
  logEvent(scope, 'info', 'feedback.submit', {
    workspaceId,
    decisionId,
    skillId,
    verdict,
    ...(changed
      ? {
          skillTitle: changed.skill.title,
          needsOptimization: changed.skill.needsOptimization,
          useful: changed.skill.stats.useful,
          useless: changed.skill.stats.useless,
          flagChanged: changed.flagChanged,
          activeChanged: changed.activeChanged,
          ...skillModeForLog(changed.skill, readSettings(scope).matchMode),
        }
      : { skillMissing: true }),
  });
  return getState(scope, workspaceId);
}

// ─── 内容不准 → 修订候选 ─────────────────────────────────────────────

/** 正在生成修订候选的经验 id，避免并发重复调用模型。 */
const revisingSkillIds = new Set<string>();

async function reviseResult(
  scope: PluginScope,
  workspaceId: string,
  outcome: ReviseOutcome,
  detail: string,
  candidateTitle?: string,
): Promise<ReviseSkillResult> {
  return {
    state: await getState(scope, workspaceId),
    outcome,
    detail,
    ...(candidateTitle ? { candidateTitle } : {}),
  };
}

/**
 * 根据「内容不准」反馈对应的会话轨迹，调用一次模型生成修订候选。
 * - 原经验保持待优化并暂停注入；
 * - 同一经验已有待审核修订（或正在生成）时不再调用模型；
 * - 修订候选批准后原地更新原经验，删除后恢复原经验。
 */
export async function reviseSkill(
  scope: PluginScope,
  workspaceId: string,
  decisionId: string,
  skillId: string,
): Promise<ReviseSkillResult> {
  assertWorkspace(workspaceId);
  if (!decisionId || !skillId) throw new Error('缺少决策或经验 id');
  const dataDir = scope.dataDir;
  logEvent(scope, 'info', 'revision.start', {
    workspaceId,
    decisionId,
    skillId,
  });
  const finish = (
    outcome: ReviseOutcome,
    detail: string,
    candidateTitle?: string,
  ): Promise<ReviseSkillResult> => {
    logEvent(
      scope,
      outcome === 'model-error' || outcome === 'trace-error' ? 'warn' : 'info',
      'revision.result',
      {
        workspaceId,
        decisionId,
        skillId,
        outcome,
        detail,
        ...(candidateTitle ? { candidateTitle } : {}),
      },
    );
    return reviseResult(scope, workspaceId, outcome, detail, candidateTitle);
  };

  // 1. 锁内校验本次反馈与现有修订候选，并确保原经验处于待优化暂停状态。
  let reservedRevision = false;
  const precheck = await withLibraryLock(dataDir, () => {
    const result = withLibraryTx(dataDir, (store) => {
      const decision = store.getDecision(decisionId);
      if (!decision) throw new Error('决策记录不存在或已过期');
      const row = decision.considered.find((item) => item.skillId === skillId);
      if (!row) throw new Error('该决策记录中没有这条经验');
      if (!row.injected) throw new Error('该经验此次未注入，无法生成修订候选');
      if (row.feedback !== 'useless') {
        throw new Error('只有反馈为「内容不准」的注入记录才能生成修订候选');
      }
      const skill = store.getSkill(skillId);
      if (!skill) throw new Error('经验不存在或已被删除');
      const pending = store.getPendingRevisionForSkill(skillId);
      if (pending) {
        return {
          type: 'already-pending' as const,
          title: pending.title,
          decision,
          skill,
          flagChanged: false,
          activeChanged: false,
        };
      }
      if (revisingSkillIds.has(skillId)) {
        return {
          type: 'in-progress' as const,
          decision,
          skill,
          flagChanged: false,
          activeChanged: false,
        };
      }
      const wasActive = isSkillActive(skill);
      let flagChanged = false;
      if (!skill.needsOptimization) {
        skill.needsOptimization = true;
        store.updateSkill(skill);
        flagChanged = true;
      }
      const activeChanged = wasActive !== isSkillActive(skill);
      revisingSkillIds.add(skillId);
      reservedRevision = true;
      return {
        type: 'proceed' as const,
        decision,
        skill,
        flagChanged,
        activeChanged,
      };
    });
    if (result.activeChanged) {
      try {
        syncSkillFiles(dataDir, result.skill, readSettings(scope).matchMode);
      } catch (error) {
        warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
      }
    }
    return result;
  }).catch((error: unknown) => {
    // 只有本次调用确实登记了占用标记时才清理，避免误删并发请求的占用。
    if (reservedRevision) revisingSkillIds.delete(skillId);
    logEvent(scope, 'warn', 'revision.error', {
      workspaceId,
      decisionId,
      skillId,
      stage: 'precheck',
      error: errorText(error),
    });
    throw error;
  });

  if (precheck.type === 'already-pending') {
    return finish(
            'already-pending',
      `已有待审核修订「${precheck.title}」，未重复调用模型`,
      precheck.title,
    );
  }
  if (precheck.type === 'in-progress') {
    return finish(
            'already-pending',
      '该经验正在生成修订候选，请稍候',
    );
  }

  const { decision, skill } = precheck;
  try {
    // 进入这里说明本次调用持有 revisingSkillIds 占用，任何路径都必须释放。
    if (precheck.flagChanged) {
      emitChange(scope, workspaceId, 'skill', { skillId });
    }
    if (precheck.activeChanged) {
      await refreshSkills(scope, workspaceId);
    }
    // 2. 读取该次决策对应的会话轨迹并切出本轮片段。
    const traceWorkspace = isValidWorkspaceId(decision.workspaceId)
      ? decision.workspaceId
      : workspaceId;
    let messages: PluginTraceMessage[];
    try {
      messages = await readSessionTracePages(
        scope,
        traceWorkspace,
        decision.sessionId,
      );
    } catch (error) {
      return await finish(
                'trace-error',
        `读取会话轨迹失败：${errorText(error)}`,
      );
    }
    if (messages.length === 0) {
      return await finish(
                'trace-error',
        '会话不存在或没有可读取的消息',
      );
    }
    const slice = sliceCurrentTurn(messages, decision.prompt);
    const traceText = formatTrace(slice, MAX_TRACE_CHARS);
    const contentLength = meaningfulLength(traceText);
    const toolBlocks = hasToolBlocks(slice);
    logEvent(scope, 'info', 'revision.trace', {
      workspaceId,
      decisionId,
      skillId,
      traceWorkspace,
      sessionId: decision.sessionId,
      messageCount: messages.length,
      sliceMessageCount: slice.length,
      traceChars: traceText.length,
      contentLength,
      hasToolBlocks: toolBlocks,
    });
    if (contentLength < MIN_TURN_CHARS && !toolBlocks) {
      return await finish(
                'too-short',
        `对应回合片段有效内容约 ${contentLength} 字且没有工具调用，低于 ${MIN_TURN_CHARS} 字，无法生成修订候选`,
      );
    }

    // 3. 锁外调用一次宿主模型生成修订内容。
    const promptInput = buildRevisionPrompt({
      now: Date.now(),
      userPrompt: decision.prompt,
      traceText,
      skill,
    });
    let response: string;
    try {
      response = await completeModel(
        scope,
        'revision',
        {
          system: promptInput.system,
          prompt: promptInput.prompt,
          timeoutMs: 60_000,
        },
        {
          workspaceId,
          decisionId,
          skillId,
          traceWorkspace,
          sessionId: decision.sessionId,
          traceChars: traceText.length,
        },
      );
    } catch (error) {
      return await finish(
                'model-error',
        `模型调用失败：${errorText(error)}`,
      );
    }
    const outcome = parseRevisionResponse(response);
    if (!outcome) {
      logEvent(scope, 'warn', 'revision.parse-error', {
        workspaceId,
        decisionId,
        skillId,
        responseChars: response.length,
        responsePreview: promptPreview(response, 300),
      });
      return await finish(
                'model-error',
        `模型输出无法解析为修订 JSON：${promptPreview(response, 160)}`,
      );
    }
    if (outcome.type === 'none') {
      return await finish(
                'no-revision',
        outcome.reason,
      );
    }
    if (!revisionChangesSkill(skill, outcome.skill)) {
      return await finish(
                'no-revision',
        `模型未给出实质性修改：${outcome.reason}`,
      );
    }

    // 4. 锁内再次确认没有并发产生的待审核修订，然后写入修订候选。
    const saved = await withLibraryLock(dataDir, () => {
      const result = withLibraryTx(dataDir, (store) => {
        const currentSkill = store.getSkill(skillId);
        if (!currentSkill) throw new Error('经验不存在或已被删除');
        // 模型调用期间原经验被手动编辑/修订，基于旧内容生成的候选不能覆盖新版本。
        if (currentSkill.version !== skill.version) {
          return { type: 'skill-changed' as const };
        }
        const latestDecision = store.getDecision(decisionId);
        const latestRow = latestDecision?.considered.find(
          (item) => item.skillId === skillId,
        );
        if (!latestRow || latestRow.feedback !== 'useless') {
          return { type: 'feedback-changed' as const };
        }
        const pending = store.getPendingRevisionForSkill(skillId);
        if (pending) {
          return {
            type: 'already-pending' as const,
            title: pending.title,
            activeChanged: false,
          };
        }
        const now = Date.now();
        const candidate: Candidate = {
          id: newId('cand'),
          type: 'revision',
          status: 'pending',
          createdAt: now,
          workspaceId: traceWorkspace,
          sessionId: decision.sessionId,
          prompt: clipText(decision.prompt, 400),
          title: outcome.skill.title,
          description: outcome.skill.description,
          slug: outcome.skill.slug,
          tags: outcome.skill.tags,
          triggers: outcome.skill.triggers,
          searchHints: outcome.skill.searchHints,
          body: outcome.skill.body,
          confidence: outcome.skill.confidence,
          evidence: outcome.skill.evidence || outcome.reason,
          revisionOfSkillId: skillId,
          revisionSummary: outcome.summary || outcome.reason,
        };
        store.insertCandidate(candidate);
        let activeChanged = false;
        if (!currentSkill.needsOptimization) {
          const wasActive = isSkillActive(currentSkill);
          currentSkill.needsOptimization = true;
          store.updateSkill(currentSkill);
          activeChanged = wasActive !== isSkillActive(currentSkill);
        }
        return {
          type: 'saved' as const,
          candidate,
          activeChanged,
          skill: currentSkill,
        };
      });
      if (result.type === 'saved' && result.activeChanged) {
        try {
          syncSkillFiles(dataDir, result.skill, readSettings(scope).matchMode);
        } catch (error) {
          warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
        }
      }
      return result;
    });

    if (saved.type === 'feedback-changed') {
      return await finish(
                'no-revision',
        '反馈已不再是「内容不准」，已放弃本次修订候选生成',
      );
    }
    if (saved.type === 'skill-changed') {
      return await finish(
                'no-revision',
        '经验内容在生成修订期间已更新，已放弃本次修订候选',
      );
    }
    if (saved.type === 'already-pending') {
      return await finish(
                'already-pending',
        `已有待审核修订「${saved.title}」，未重复生成候选`,
        saved.title,
      );
    }
    if (saved.activeChanged) {
      emitChange(scope, workspaceId, 'skill', { skillId });
      await refreshSkills(scope, workspaceId);
    }
    emitChange(scope, workspaceId, 'candidate', {
      candidateId: saved.candidate.id,
    });
    const summary = saved.candidate.revisionSummary ?? outcome.reason;
    return await finish(
            'revision-created',
      `已生成修订候选「${saved.candidate.title}」：${summary}`,
      saved.candidate.title,
    );
  } catch (error) {
    logEvent(scope, 'warn', 'revision.error', {
      workspaceId,
      decisionId,
      skillId,
      stage: 'generate',
      error: errorText(error),
    });
    throw error;
  } finally {
    revisingSkillIds.delete(skillId);
  }
}

// ─── 手动编辑经验内容 ────────────────────────────────────────────────

const MAX_EDIT_TITLE_CHARS = 80;
const MAX_EDIT_DESCRIPTION_CHARS = 400;
const MAX_EDIT_BODY_CHARS = 20_000;

function sanitizeTextList(
  value: unknown,
  maxItems: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const text = raw.replace(/\s+/g, ' ').trim().slice(0, maxLength);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

function normalizeEditableContent(
  input: EditableSkillContent,
): EditableSkillContent {
  const title =
    typeof input?.title === 'string'
      ? input.title.replace(/\s+/g, ' ').trim()
      : '';
  if (!title) throw new Error('标题不能为空');
  if (title.length > MAX_EDIT_TITLE_CHARS) {
    throw new Error(`标题不能超过 ${MAX_EDIT_TITLE_CHARS} 字`);
  }
  const description =
    typeof input?.description === 'string'
      ? input.description.replace(/\s+/g, ' ').trim()
      : '';
  if (!description) throw new Error('描述不能为空');
  if (description.length > MAX_EDIT_DESCRIPTION_CHARS) {
    throw new Error(`描述不能超过 ${MAX_EDIT_DESCRIPTION_CHARS} 字`);
  }
  const body = typeof input?.body === 'string' ? input.body.trim() : '';
  if (!body) throw new Error('正文不能为空');
  if (body.length > MAX_EDIT_BODY_CHARS) {
    throw new Error(`正文不能超过 ${MAX_EDIT_BODY_CHARS} 字`);
  }
  return {
    title,
    description,
    triggers: sanitizeTextList(input.triggers, 12, 30),
    searchHints: sanitizeTextList(input.searchHints, 16, 40),
    tags: sanitizeTextList(input.tags, 8, 20),
    body,
  };
}

/**
 * 调用模型把用户选择的 Markdown 文档解析为可编辑的经验字段。
 * 只返回整理结果供页面填入表单，不写库、不创建候选，也不写入经验生成记录。
 */
export async function parseMarkdownExperience(
  scope: PluginScope,
  workspaceId: string,
  fileName: string,
  text: string,
): Promise<EditableSkillContent> {
  assertWorkspace(workspaceId);
  const name = typeof fileName === 'string' ? fileName.trim() : '';
  if (!name) throw new Error('缺少文档文件名');
  if (!isMarkdownFileName(name)) {
    throw new Error('仅支持解析 .md 或 .markdown 文档');
  }
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('Markdown 文档内容为空');
  }
  if (text.length > MARKDOWN_EXPERIENCE_MAX_CHARS) {
    throw new Error(
      `Markdown 文档过大（${text.length} 字），最多解析 ${MARKDOWN_EXPERIENCE_MAX_CHARS} 字，请精简后再试`,
    );
  }
  const promptInput = buildMarkdownExperiencePrompt({ fileName: name, text });
  const startedAt = Date.now();
  logEvent(scope, 'info', 'markdown-parse.start', {
    workspaceId,
    fileName: name,
    textChars: text.length,
  });
  let response: string;
  try {
    response = await completeModel(
      scope,
      'markdown-parse',
      {
        system: promptInput.system,
        prompt: promptInput.prompt,
        timeoutMs: 90_000,
      },
      { workspaceId, fileName: name, textChars: text.length },
    );
  } catch (error) {
    logEvent(scope, 'warn', 'markdown-parse.error', {
      workspaceId,
      fileName: name,
      stage: 'model',
      error: errorText(error),
    });
    throw new Error(`模型调用失败：${errorText(error)}`);
  }
  const parsed = parseMarkdownExperienceResponse(response);
  if (!parsed) {
    logEvent(scope, 'warn', 'markdown-parse.parse-error', {
      workspaceId,
      fileName: name,
      responseChars: response.length,
      responsePreview: promptPreview(response, 300),
    });
    throw new Error(
      `模型输出无法解析为经验 JSON：${promptPreview(response, 160)}`,
    );
  }
  logEvent(scope, 'info', 'markdown-parse.done', {
    workspaceId,
    fileName: name,
    textChars: text.length,
    durationMs: Date.now() - startedAt,
    title: parsed.title,
    fieldChars: {
      title: parsed.title.length,
      description: parsed.description.length,
      body: parsed.body.length,
    },
    listCounts: {
      triggers: parsed.triggers.length,
      searchHints: parsed.searchHints.length,
      tags: parsed.tags.length,
    },
  });
  return parsed;
}

/** 手动创建待审核的自定义经验候选（不调用模型，也不写入经验生成记录）。 */
export async function createCustomCandidate(
  scope: PluginScope,
  workspaceId: string,
  content: EditableSkillContent,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  const normalized = normalizeEditableContent(content);
  const dataDir = scope.dataDir;
  const candidateId = await withLibraryLock(dataDir, () => {
    const candidate: Candidate = {
      id: newId('cand'),
      type: 'new',
      status: 'pending',
      createdAt: Date.now(),
      workspaceId,
      sessionId: '',
      prompt: '用户自定义创建',
      title: normalized.title,
      description: normalized.description,
      slug: normalizeSlug(normalized.title),
      tags: normalized.tags,
      triggers: normalized.triggers,
      searchHints: normalized.searchHints,
      body: normalized.body,
      confidence: 1,
      evidence: '',
    };
    withLibraryTx(dataDir, (store) => {
      store.insertCandidate(candidate);
    });
    return candidate.id;
  });
  emitChange(scope, workspaceId, 'candidate', { candidateId });
  logEvent(scope, 'info', 'candidate.create', {
    workspaceId,
    candidateId,
    title: normalized.title,
    source: 'custom',
  });
  return getState(scope, workspaceId);
}

/** 修改待审核候选的内容（仅 pending 可改，批准后沿用修改结果）。 */
export async function updateCandidate(
  scope: PluginScope,
  workspaceId: string,
  candidateId: string,
  content: EditableSkillContent,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!candidateId) throw new Error('缺少候选 id');
  const normalized = normalizeEditableContent(content);
  const dataDir = scope.dataDir;
  await withLibraryLock(dataDir, () =>
    withLibraryTx(dataDir, (store) => {
      const candidate = store.getCandidate(candidateId);
      if (!candidate) throw new Error('候选不存在或已被清理');
      if (candidate.status !== 'pending') {
        throw new Error('候选已处理，不能修改');
      }
      candidate.title = normalized.title;
      candidate.description = normalized.description;
      candidate.triggers = normalized.triggers;
      candidate.searchHints = normalized.searchHints;
      candidate.tags = normalized.tags;
      candidate.body = normalized.body;
      store.updateCandidate(candidate);
    }),
  );
  emitChange(scope, workspaceId, 'candidate', { candidateId });
  logEvent(scope, 'info', 'candidate.update', {
    workspaceId,
    candidateId,
    title: normalized.title,
  });
  return getState(scope, workspaceId);
}

/**
 * 修改已沉淀经验（标题、描述、触发词、同义词、标签、正文）。
 * - 内容变化时先保存旧版本快照并递增版本号；
 * - 手动编辑视为处理了「内容不准」，同时解除待优化并关闭该经验的待审核修订候选；
 * - 启用且未暂停时同步重写 SKILL.md。
 */
export async function updateSkill(
  scope: PluginScope,
  workspaceId: string,
  skillId: string,
  content: EditableSkillContent,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!skillId) throw new Error('缺少经验 id');
  const normalized = normalizeEditableContent(content);
  const dataDir = scope.dataDir;
  const updated = await withLibraryLock(dataDir, () => {
    const target = withLibraryTx(dataDir, (store) => {
      const skill = store.getSkill(skillId);
      if (!skill) throw new Error('经验不存在或已被删除');
      const wasActive = isSkillActive(skill);
      const now = Date.now();
      if (editableContentChanged(skill, normalized)) {
        store.insertSkillVersion(
          snapshotSkill(skill, now, '手动编辑前快照'),
        );
        skill.version += 1;
      }
      skill.title = normalized.title;
      skill.description = normalized.description;
      skill.triggers = normalized.triggers;
      skill.searchHints = normalized.searchHints;
      skill.tags = normalized.tags;
      skill.body = normalized.body;
      skill.needsOptimization = false;
      skill.updatedAt = now;
      store.updateSkill(skill);
      const closedIds: string[] = [];
      for (const pending of store.listPendingRevisionsForSkill(skillId)) {
        pending.status = 'rejected';
        pending.decidedAt = now;
        pending.rejectReason = '经验已手动编辑，修订候选自动关闭';
        store.updateCandidate(pending);
        closedIds.push(pending.id);
      }
      const activeChanged = wasActive !== isSkillActive(skill);
      return { skill, closedIds, wasActive, activeChanged };
    });
    const targetActive = isSkillActive(target.skill);
    const globalMode = readSettings(scope).matchMode;
    if (targetActive || target.wasActive) {
      try {
        syncSkillFiles(dataDir, target.skill, globalMode);
      } catch (error) {
        warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
      }
    }
    return { ...target, globalMode };
  });
  emitChange(scope, workspaceId, 'skill', { skillId: updated.skill.id });
  for (const candidateId of updated.closedIds) {
    emitChange(scope, workspaceId, 'candidate', { candidateId });
  }
  if (isSkillActive(updated.skill) || updated.wasActive) {
    await refreshSkills(scope, workspaceId);
  }
  logEvent(scope, 'info', 'skill.update', {
    workspaceId,
    skillId,
    skillTitle: updated.skill.title,
    version: updated.skill.version,
    needsOptimization: updated.skill.needsOptimization,
    wasActive: updated.wasActive,
    closedCandidateIds: updated.closedIds,
    ...skillModeForLog(updated.skill, updated.globalMode),
  });
  return getState(scope, workspaceId);
}

/**
 * 单独设置一条经验的匹配方式（跟随主设置 / 触发词模式 / SKILL 模式）。
 * 仅切换配置并同步运行时技能文件；内容版本与统计不变。
 */
export async function setSkillMatchMode(
  scope: PluginScope,
  workspaceId: string,
  skillId: string,
  matchModeInput: SkillMatchMode,
): Promise<LibraryState> {
  assertWorkspace(workspaceId);
  if (!skillId) throw new Error('缺少经验 id');
  if (
    !SKILL_MATCH_MODE_VALUES.includes(matchModeInput) ||
    normalizeSkillMatchMode(matchModeInput) !== matchModeInput
  ) {
    throw new Error('匹配方式只能是 inherit、inject 或 skill-list');
  }
  const matchMode = matchModeInput;
  const dataDir = scope.dataDir;
  const outcome = await withLibraryLock(dataDir, () => {
    const globalMode = readSettings(scope).matchMode;
    const result = withLibraryTx(dataDir, (store) => {
      const skill = store.getSkill(skillId);
      if (!skill) throw new Error('经验不存在或已被删除');
      const previous = skill.matchMode;
      const previousEffective = effectiveSkillMatchMode(skill, globalMode);
      if (previous !== matchMode) {
        skill.matchMode = matchMode;
        skill.updatedAt = Date.now();
        store.updateSkill(skill);
      }
      const effectiveMode = effectiveSkillMatchMode(skill, globalMode);
      return {
        skill,
        previous,
        previousEffective,
        effectiveMode,
        changed: previous !== matchMode,
        effectiveChanged: previousEffective !== effectiveMode,
      };
    });
    try {
      syncSkillFiles(dataDir, result.skill, globalMode);
    } catch (error) {
      warnWithLog(scope, 'skill.file-sync-error', `同步运行时技能文件失败：${errorText(error)}`);
    }
    return { ...result, globalMode };
  });
  if (outcome.changed) {
    emitChange(scope, workspaceId, 'skill', { skillId });
    if (isSkillActive(outcome.skill) && outcome.effectiveChanged) {
      await refreshSkills(scope, workspaceId);
    }
    logEvent(scope, 'info', 'skill.match-mode', {
      workspaceId,
      skillId,
      skillTitle: outcome.skill.title,
      from: outcome.previous,
      to: outcome.skill.matchMode,
      previousEffective: outcome.previousEffective,
      effective: outcome.effectiveMode,
      globalMatchMode: outcome.globalMode,
    });
  }
  return getState(scope, workspaceId);
}

// ─── 经验包导出 / 导入 ──────────────────────────────────────────────

function resolveImportPath(scope: PluginScope, token: string): string {
  const text = token.trim();
  if (!text.startsWith('in:')) {
    throw new Error('缺少有效的导入文件令牌，请重新选择文件');
  }
  if (!scope.files || typeof scope.files.resolveInput !== 'function') {
    throw new Error('宿主文件服务不可用，无法读取导入文件');
  }
  let path = '';
  try {
    path = scope.files.resolveInput(text);
  } catch {
    throw new Error('导入文件已失效，请重新选择文件');
  }
  if (!path) throw new Error('导入文件已失效，请重新选择文件');
  return path;
}

function resolveSavePath(scope: PluginScope, token: string): string {
  const text = token.trim();
  if (!text.startsWith('save:')) {
    throw new Error('缺少有效的保存文件令牌，请重新选择保存位置');
  }
  if (!scope.files || typeof scope.files.resolveSave !== 'function') {
    throw new Error('宿主文件服务不可用，无法导出文件');
  }
  let path = '';
  try {
    path = scope.files.resolveSave(text);
  } catch {
    throw new Error('保存位置已失效，请重新选择保存位置');
  }
  if (!path) throw new Error('保存位置已失效，请重新选择保存位置');
  return path;
}

async function readImportPackage(
  scope: PluginScope,
  inputToken: string,
): Promise<ParsedExperiencePackage> {
  const filePath = resolveImportPath(scope, inputToken);
  let fileInfo;
  try {
    fileInfo = await stat(filePath);
  } catch (error) {
    throw new Error(`读取导入文件失败：${errorText(error)}`);
  }
  if (!fileInfo.isFile()) throw new Error('导入路径不是有效的文件');
  if (fileInfo.size <= 0) throw new Error('经验包文件为空');
  if (fileInfo.size > MAX_PACKAGE_FILE_BYTES) {
    const limitMb = Math.round(MAX_PACKAGE_FILE_BYTES / (1024 * 1024));
    throw new Error(`经验包文件过大（最多 ${limitMb} MB）`);
  }
  let buffer: Buffer;
  try {
    buffer = await readFile(filePath);
  } catch (error) {
    throw new Error(`读取导入文件失败：${errorText(error)}`);
  }
  if (buffer.byteLength > MAX_PACKAGE_FILE_BYTES) {
    const limitMb = Math.round(MAX_PACKAGE_FILE_BYTES / (1024 * 1024));
    throw new Error(`经验包文件过大（最多 ${limitMb} MB）`);
  }
  return parseExperiencePackageText(buffer.toString('utf8'));
}

/**
 * 把全部经验或指定经验导出为 `.zhijian.json` 经验包。
 * 文件路径由宿主保存对话框签发的 `save:` token 决定，跨平台不依赖 shell 或下载目录。
 */
export async function exportExperiencePackage(
  scope: PluginScope,
  workspaceId: string,
  saveToken: string,
  skillIds?: readonly string[],
): Promise<ExperienceExportResult> {
  assertWorkspace(workspaceId);
  const targetPath = resolveSavePath(scope, saveToken);
  const dataDir = scope.dataDir;
  const selected = await withLibraryLock(dataDir, () =>
    withLibraryStore(dataDir, (store) => {
      const library = store.listSkills();
      if (!skillIds || skillIds.length === 0) return library;
      const byId = new Map(library.map((skill) => [skill.id, skill]));
      const seen = new Set<string>();
      const list: LearnedSkill[] = [];
      for (const rawId of skillIds) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const skill = byId.get(id);
        if (!skill) {
          throw new Error('部分经验不存在或已被删除，请刷新后重试');
        }
        list.push(skill);
      }
      if (list.length === 0) throw new Error('缺少要导出的经验');
      return list;
    }),
  );
  if (selected.length === 0) throw new Error('当前没有可导出的经验');

  const pkg = buildExperiencePackage(selected);
  const content = serializeExperiencePackage(pkg);
  try {
    await writeFile(targetPath, content, 'utf8');
  } catch (error) {
    throw new Error(`写入经验包失败：${errorText(error)}`);
  }
  const exported = {
    count: pkg.skills.length,
    fileName: basename(targetPath),
    bytes: Buffer.byteLength(content, 'utf8'),
  };
  const globalMode = readSettings(scope).matchMode;
  logEvent(scope, 'info', 'package.export', {
    workspaceId,
    count: exported.count,
    fileName: exported.fileName,
    bytes: exported.bytes,
    scope: skillIds && skillIds.length > 0 ? 'selected' : 'all',
    globalMatchMode: globalMode,
    skills: selected.map((skill) => ({
      skillId: skill.id,
      name: skill.name,
      title: skill.title,
      matchMode: skill.matchMode,
      effectiveMatchMode: effectiveSkillMatchMode(skill, globalMode),
    })),
  });
  return exported;
}

function normalizeConflictTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeConflictBody(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .toLowerCase();
}

interface ConflictTarget {
  name: string;
  title: string;
  body: string;
  existingSkillId?: string;
  packageIndex?: number;
}

function conflictReasonsFor(
  entry: Pick<ExperiencePackageSkill, 'name' | 'title' | 'body'>,
  target: ConflictTarget,
): string[] {
  const reasons: string[] = [];
  if (entry.name === target.name) reasons.push('技能名相同');
  if (normalizeConflictTitle(entry.title) === normalizeConflictTitle(target.title)) {
    reasons.push('标题相同');
  }
  if (normalizeConflictBody(entry.body) === normalizeConflictBody(target.body)) {
    reasons.push('正文相同');
  }
  return reasons;
}

function findBestConflict(
  entry: Pick<ExperiencePackageSkill, 'name' | 'title' | 'body'>,
  targets: readonly ConflictTarget[],
): ExperienceImportConflict | null {
  let best: ExperienceImportConflict | null = null;
  for (const target of targets) {
    const reasons = conflictReasonsFor(entry, target);
    if (reasons.length === 0) continue;
    if (best && best.reasons.length >= reasons.length) continue;
    if (target.existingSkillId) {
      best = {
        source: 'library',
        existingSkillId: target.existingSkillId,
        existingSkillTitle: target.title,
        reasons,
      };
    } else {
      best = {
        source: 'package',
        existingSkillTitle: target.title,
        packageIndex: target.packageIndex,
        reasons,
      };
    }
  }
  return best;
}

function describeImportConflict(conflict: ExperienceImportConflict): string {
  const reasons = conflict.reasons.join('、');
  if (conflict.source === 'library') {
    return `与现有经验「${conflict.existingSkillTitle}」${reasons}`;
  }
  const index = (conflict.packageIndex ?? 0) + 1;
  return `与经验包内第 ${index} 条「${conflict.existingSkillTitle}」重复（${reasons}）`;
}

function uniqueImportedSkillName(
  base: string,
  skills: readonly LearnedSkill[],
): string {
  const taken = new Set(skills.map((skill) => skill.name));
  for (let index = 2; index < 1_000; index += 1) {
    const suffix = `-${index}`;
    const stem = base
      .slice(0, 64 - suffix.length)
      .replace(/-+$/g, '');
    const candidate = `${stem}${suffix}`;
    if (isValidSkillName(candidate) && !taken.has(candidate)) return candidate;
  }
  return uniqueSkillName(base.replace(/^learned-/, ''), skills);
}

function uniqueImportedTitle(
  base: string,
  skills: readonly LearnedSkill[],
): string {
  const taken = new Set(
    skills.map((skill) => normalizeConflictTitle(skill.title)),
  );
  const maxChars = PACKAGE_SKILL_LIMITS.title;
  for (let index = 1; index < 1_000; index += 1) {
    const suffix = index === 1 ? '（导入）' : `（导入 ${index}）`;
    const prefix = base
      .slice(0, Math.max(0, maxChars - suffix.length))
      .replace(/\s+$/g, '');
    const candidate = `${prefix}${suffix}`;
    if (!taken.has(normalizeConflictTitle(candidate))) return candidate;
  }
  const suffix = `（${Date.now().toString(36).slice(-4)}）`;
  return `${base.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd()}${suffix}`;
}

/** 读取并校验经验包，返回与当前经验库的冲突预览（不写入任何数据）。 */
export async function previewExperiencePackage(
  scope: PluginScope,
  workspaceId: string,
  inputToken: string,
): Promise<ExperienceImportPreview> {
  assertWorkspace(workspaceId);
  const parsed = await readImportPackage(scope, inputToken);
  const dataDir = scope.dataDir;
  const library = await withLibraryLock(dataDir, () =>
    withLibraryStore(dataDir, (store) => store.listSkills()),
  );
  const targets: ConflictTarget[] = library.map((skill) => ({
    name: skill.name,
    title: skill.title,
    body: skill.body,
    existingSkillId: skill.id,
  }));
  const skills: ExperienceImportPreviewSkill[] = [];
  let conflictCount = 0;
  parsed.skills.forEach((entry, index) => {
    const conflict = findBestConflict(entry, targets);
    if (conflict) conflictCount += 1;
    skills.push({
      index,
      name: entry.name,
      title: entry.title,
      description: entry.description,
      triggers: [...entry.triggers],
      searchHints: [...entry.searchHints],
      tags: [...entry.tags],
      enabled: entry.enabled,
      matchMode: entry.matchMode,
      bodyChars: entry.body.replace(/\s+/g, '').length,
      conflict,
    });
    targets.push({
      name: entry.name,
      title: entry.title,
      body: entry.body,
      packageIndex: index,
    });
  });
  return {
    exportedAt: parsed.exportedAt,
    source: { ...parsed.source },
    skillCount: parsed.skills.length,
    newCount: parsed.skills.length - conflictCount,
    conflictCount,
    skills,
  };
}

/**
 * 导入经验包：按策略跳过冲突项或重命名保留为副本。
 * 导入的是全新的本地经验（新 id、版本 v1、反馈统计清零），启用状态沿用经验包。
 */
export async function importExperiencePackage(
  scope: PluginScope,
  workspaceId: string,
  inputToken: string,
  strategyInput: ImportConflictStrategy = 'skip',
): Promise<ExperienceImportResult> {
  assertWorkspace(workspaceId);
  if (!IMPORT_CONFLICT_STRATEGIES.includes(strategyInput)) {
    throw new Error('不支持的导入冲突处理策略');
  }
  const strategy = strategyInput;
  const parsed = await readImportPackage(scope, inputToken);
  const dataDir = scope.dataDir;
  const outcome = await withLibraryLock(dataDir, () => {
    const result = withLibraryTx(dataDir, (store) => {
      const working = store.listSkills();
      const targets: ConflictTarget[] = working.map((skill) => ({
        name: skill.name,
        title: skill.title,
        body: skill.body,
        existingSkillId: skill.id,
      }));
      const createdSkills: LearnedSkill[] = [];
      const importedSkills: ImportedSkillSummary[] = [];
      const skippedSkills: SkippedSkillSummary[] = [];
      let imported = 0;
      let skipped = 0;
      let renamed = 0;
      const now = Date.now();
      for (const entry of parsed.skills) {
        const conflict = findBestConflict(entry, targets);
        if (conflict && strategy === 'skip') {
          skipped += 1;
          skippedSkills.push({
            title: entry.title,
            reason: describeImportConflict(conflict),
          });
          continue;
        }
        const wasRenamed = Boolean(conflict);
        const name = wasRenamed
          ? uniqueImportedSkillName(entry.name, working)
          : entry.name;
        const title = wasRenamed
          ? uniqueImportedTitle(entry.title, working)
          : entry.title;
        const created: LearnedSkill = {
          id: newId('skill'),
          name,
          title,
          description: entry.description,
          tags: [...entry.tags],
          triggers: [...entry.triggers],
          searchHints: [...entry.searchHints],
          body: entry.body,
          createdAt: now,
          updatedAt: now,
          sourceSessionId: '',
          sourcePrompt: entry.sourcePrompt,
          enabled: entry.enabled,
          matchMode: entry.matchMode,
          needsOptimization: false,
          version: 1,
          stats: { matched: 0, injected: 0, useful: 0, useless: 0 },
        };
        store.insertSkill(created);
        working.push(created);
        targets.push({
          name: created.name,
          title: created.title,
          body: created.body,
          existingSkillId: created.id,
        });
        createdSkills.push(created);
        importedSkills.push({
          id: created.id,
          name: created.name,
          title: created.title,
          renamed: wasRenamed,
        });
        imported += 1;
        if (wasRenamed) renamed += 1;
      }
      return {
        createdSkills,
        importedSkills,
        skippedSkills,
        imported,
        skipped,
        renamed,
      };
    });
    for (const skill of result.createdSkills) {
      try {
        syncSkillFiles(dataDir, skill, readSettings(scope).matchMode);
      } catch (error) {
        warnWithLog(
          scope,
          'skill.file-write-error',
          `写入导入经验的运行时技能文件失败：${errorText(error)}`,
          { skillName: skill.name, source: 'import' },
        );
      }
    }
    return result;
  });

  if (outcome.createdSkills.length > 0) {
    for (const skill of outcome.createdSkills) {
      emitChange(scope, workspaceId, 'skill', { skillId: skill.id });
    }
    if (outcome.createdSkills.some((skill) => isSkillActive(skill))) {
      await refreshSkills(scope, workspaceId);
    }
  }
  const state = await getState(scope, workspaceId);
  const globalMode = readSettings(scope).matchMode;
  logEvent(scope, 'info', 'package.import', {
    workspaceId,
    strategy,
    imported: outcome.imported,
    skipped: outcome.skipped,
    renamed: outcome.renamed,
    globalMatchMode: globalMode,
    skills: outcome.createdSkills.map((skill) => ({
      skillId: skill.id,
      name: skill.name,
      title: skill.title,
      matchMode: skill.matchMode,
      effectiveMatchMode: effectiveSkillMatchMode(skill, globalMode),
    })),
  });
  return {
    state,
    imported: outcome.imported,
    skipped: outcome.skipped,
    renamed: outcome.renamed,
    importedSkills: outcome.importedSkills,
    skippedSkills: outcome.skippedSkills,
  };
}

/** 供激活期对账：把全局技能目录与经验库重新对齐（幂等）。 */
export function reconcileLibrary(scope: PluginScope): void {
  const dataDir = scope.dataDir;
  // loadLibrary 会在存在旧版数据时触发迁移，并对空目录直接返回空列表。
  const library = loadLibrary(dataDir);
  reconcileSkills(dataDir, library, readSettings(scope).matchMode);
}

/** 读取日志目录信息（路径、保留天数与当前日志文件列表），供设置页展示。 */
export function getLogInfoForScope(scope: PluginScope): LogInfo {
  if (!scope.dataDir) throw new Error('插件数据目录为空，无法读取日志');
  return getLogInfo(scope.dataDir);
}

/** 用系统文件管理器打开日志目录；opener 可注入便于测试。 */
export async function openLogFolder(
  scope: PluginScope,
  opener?: FolderOpener,
): Promise<LogInfo> {
  if (!scope.dataDir) throw new Error('插件数据目录为空，无法打开日志目录');
  try {
    const info = await openLogDirectory(scope.dataDir, opener);
    logEvent(scope, 'info', 'log.open', { dir: info.dir });
    return info;
  } catch (error) {
    warnWithLog(scope, 'log.open-error', `打开日志文件夹失败：${errorText(error)}`, {
      error: errorText(error),
    });
    throw error;
  }
}
