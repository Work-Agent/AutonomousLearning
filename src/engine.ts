/**
 * 知鉴（个人经验库）插件入口：贡献声明 + 激活期作用域 + 会话钩子接线。
 *
 * 顶层只返回插件描述，不碰磁盘；所有持久读写都在激活后的命令
 * 与会话钩子中进行。
 */

import {
  definePlugin,
  type PluginCommand,
  type PluginContext,
  type PluginScope,
} from '@work-studio/sdk';
import {
  approveCandidate,
  clearProcessedCandidateRecords,
  createCustomCandidate,
  deleteAllCollectionRecords,
  deleteAllDecisionRecords,
  deleteCollectionRecord,
  deleteDecisionRecord,
  deleteSkill,
  dismissSkillOptimization,
  distillSession,
  distillSessionForAgent,
  exportExperiencePackage,
  getHistory,
  getLogInfoForScope,
  getState,
  handleAfterTurn,
  handleBeforeTurn,
  importExperiencePackage,
  listSessions,
  openLogFolder,
  parseMarkdownExperience,
  previewExperiencePackage,
  reconcileLibrary,
  readSettings,
  refreshSkillsAfterModeChange,
  rejectCandidate,
  reviseSkill,
  setSkillMatchMode,
  submitFeedback,
  toggleSkill,
  updateCandidate,
  updateSkill,
} from './engine/service.ts';
import {
  exposedSkillsDir,
  hasExposedSkillFiles,
  isValidWorkspaceId,
} from './engine/store.ts';
import {
  LOG_RETENTION_DAYS,
  logDirOf,
  writePluginLog,
} from './engine/logger.ts';
import {
  IMPORT_CONFLICT_STRATEGIES,
  type CollectionFilter,
  type EditableSkillContent,
  type FeedbackVerdict,
  type HistoryKind,
  type ImportConflictStrategy,
  type LibrarySettings,
  type SkillMatchMode,
} from './shared/types.ts';

/** 归一化后的设置字段：用于计算 settings.change 的差异。 */
const SETTINGS_FIELDS = [
  'matchMode',
  'distillLevel',
  'threshold',
  'maxInject',
  'maxChars',
  'semanticGate',
] as const;

/** 要监听的原始设置键，含旧版提炼键，外部改动旧键也能触发归一化变更记录。 */
const SETTINGS_WATCH_KEYS = [
  ...SETTINGS_FIELDS,
  'distillMode',
  'distillStrictness',
  'autoDistill',
] as const;

let activeScope: PluginScope | null = null;
let stopSettingsWatches: Array<() => void> = [];
let lastLoggedSettings: LibrarySettings | null = null;
let pendingSettingsLogScope: PluginScope | null = null;
let settingsLogScheduled = false;

function sameSettings(a: LibrarySettings, b: LibrarySettings): boolean {
  return SETTINGS_FIELDS.every((key) => Object.is(a[key], b[key]));
}

/**
 * 合并同一次保存触发的多个键回调，在微任务里对比前后归一化设置，
 * 写一条 settings.change 日志（包含变更字段的 from / to 与完整前后值）。
 */
function scheduleSettingsChangeLog(scope: PluginScope): void {
  pendingSettingsLogScope = scope;
  if (settingsLogScheduled) return;
  settingsLogScheduled = true;
  queueMicrotask(() => {
    settingsLogScheduled = false;
    const target = pendingSettingsLogScope;
    pendingSettingsLogScope = null;
    if (!target?.dataDir) return;
    const current = readSettings(target);
    const previous = lastLoggedSettings;
    lastLoggedSettings = current;
    if (!previous || sameSettings(previous, current)) return;
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of SETTINGS_FIELDS) {
      if (!Object.is(previous[key], current[key])) {
        changed[key] = { from: previous[key], to: current[key] };
      }
    }
    writePluginLog(target.dataDir, 'info', 'settings.change', {
      changed,
      previous,
      current,
    });
  });
}

function requireScope(): PluginScope {
  if (!activeScope) throw new Error('知鉴尚未激活，请稍后重试');
  return activeScope;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function workspaceIdOf(input: Record<string, unknown>): string {
  const value = input['workspaceId'];
  if (typeof value !== 'string' || !isValidWorkspaceId(value)) {
    throw new Error('缺少或非法的工作区标识');
  }
  return value;
}

function idOf(
  input: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`缺少${label}`);
  }
  return value.trim();
}

function listOf(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(/[\n,，、]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function editableContentOf(
  input: Record<string, unknown>,
): EditableSkillContent {
  return {
    title: typeof input['title'] === 'string' ? input['title'] : '',
    description:
      typeof input['description'] === 'string' ? input['description'] : '',
    triggers: listOf(input['triggers']),
    searchHints: listOf(input['searchHints']),
    tags: listOf(input['tags']),
    body: typeof input['body'] === 'string' ? input['body'] : '',
  };
}

const EDIT_ARGS = {
  title: { type: 'string', required: true },
  description: { type: 'string', required: true },
  triggers: { type: 'string' },
  searchHints: { type: 'string' },
  tags: { type: 'string' },
  body: { type: 'string', required: true },
} as const;

const PAGE_ONLY = { agent: false } as const;

/** 从宿主注入的命令来源里取当前对话定位；只有助手工具调用才带会话 id。 */
function currentAgentSessionOf(ctx: PluginContext): {
  workspaceId: string;
  sessionId: string;
} {
  const origin = ctx.origin;
  if (!origin || origin.type !== 'tool') {
    throw new Error('该命令只能在助手对话中调用');
  }
  const workspaceId = origin.workspaceId;
  if (typeof workspaceId !== 'string' || !isValidWorkspaceId(workspaceId)) {
    throw new Error('无法获取当前会话所属的工作区');
  }
  const sessionId =
    typeof origin.sessionId === 'string' ? origin.sessionId.trim() : '';
  if (!sessionId) throw new Error('无法获取当前会话标识');
  return { workspaceId, sessionId };
}

const commands: Record<string, PluginCommand> = {
  'autonomous-learning.state': {
    summary: '读取全局经验库、候选、经验注入记录与经验生成记录',
    args: {
      workspaceId: { type: 'string', required: true },
      /** 页面首次打开时传 true，用于在日志中记录打开时刻的设置状态。 */
      open: { type: 'boolean' },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const scope = requireScope();
      const workspaceId = workspaceIdOf(input);
      if (input['open'] === true) {
        writePluginLog(scope.dataDir, 'info', 'page.open', {
          workspaceId,
          settings: readSettings(scope),
        });
      }
      return getState(scope, workspaceId);
    },
  },
  'autonomous-learning.history': {
    summary:
      '分页读取经验注入记录、经验生成记录或已处理候选历史；注入记录与生成记录支持按状态与用户请求关键词筛选',
    args: {
      workspaceId: { type: 'string', required: true },
      kind: { type: 'string', required: true },
      offset: { type: 'number' },
      limit: { type: 'number' },
      decisionFilter: { type: 'string' },
      collectionFilter: { type: 'string' },
      query: { type: 'string' },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const kind = input['kind'];
      if (
        kind !== 'decisions' &&
        kind !== 'collections' &&
        kind !== 'processedCandidates'
      ) {
        throw new Error('不支持的历史类型');
      }
      const offset =
        typeof input['offset'] === 'number' ? input['offset'] : 0;
      const limit =
        typeof input['limit'] === 'number' ? input['limit'] : undefined;
      const rawFilter = input['decisionFilter'];
      const decisionFilter =
        rawFilter === 'injected' || rawFilter === 'none' ? rawFilter : 'all';
      const rawCollectionFilter = input['collectionFilter'];
      const collectionFilter: CollectionFilter =
        rawCollectionFilter === 'created' ||
        rawCollectionFilter === 'skipped' ||
        rawCollectionFilter === 'failed'
          ? rawCollectionFilter
          : 'all';
      const query =
        typeof input['query'] === 'string' ? input['query'] : '';
      return getHistory(
        requireScope(),
        workspaceIdOf(input),
        kind as HistoryKind,
        offset,
        limit,
        {
          decisionFilter,
          decisionQuery: query,
          collectionFilter,
          collectionQuery: query,
        },
      );
    },
  },
  'autonomous-learning.approve': {
    summary: '批准候选经验：新经验写入全局经验库，修订候选原地更新原经验并保留历史版本',
    args: {
      workspaceId: { type: 'string', required: true },
      candidateId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      approveCandidate(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'candidateId', '候选 id'),
      ),
  },
  'autonomous-learning.reject': {
    summary: '删除候选经验（原忽略）；删除修订候选时恢复原经验注入',
    args: {
      workspaceId: { type: 'string', required: true },
      candidateId: { type: 'string', required: true },
      reason: { type: 'string' },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      rejectCandidate(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'candidateId', '候选 id'),
        typeof input['reason'] === 'string' ? input['reason'] : undefined,
      ),
  },
  'autonomous-learning.dismissOptimization': {
    summary:
      '不修订并清除待优化标记，关闭待审核修订候选并恢复原经验注入（不修改正文与反馈）',
    args: {
      workspaceId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      dismissSkillOptimization(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'skillId', '经验 id'),
      ),
  },
  'autonomous-learning.toggleSkill': {
    summary: '启用或停用已沉淀的经验（同步全局运行时技能文件）',
    args: {
      workspaceId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
      enabled: { type: 'boolean', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const enabled = input['enabled'];
      if (typeof enabled !== 'boolean') throw new Error('缺少 enabled 参数');
      return toggleSkill(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'skillId', '经验 id'),
        enabled,
      );
    },
  },
  'autonomous-learning.setSkillMatchMode': {
    summary:
      '单独设置一条经验的匹配方式（inherit 跟随主设置 / inject 触发词模式 / skill-list SKILL 模式）',
    args: {
      workspaceId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
      matchMode: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const matchMode = input['matchMode'];
      if (
        matchMode !== 'inherit' &&
        matchMode !== 'inject' &&
        matchMode !== 'skill-list'
      ) {
        throw new Error('匹配方式只能是 inherit、inject 或 skill-list');
      }
      return setSkillMatchMode(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'skillId', '经验 id'),
        matchMode as SkillMatchMode,
      );
    },
  },
  'autonomous-learning.exportPackage': {
    summary:
      '把全部或单条已沉淀经验导出为 .zhijian.json 经验包（含触发词、同义问法/检索词、标签与正文）',
    args: {
      workspaceId: { type: 'string', required: true },
      saveToken: { type: 'string', required: true },
      skillId: { type: 'string' },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const skillId =
        typeof input['skillId'] === 'string' ? input['skillId'].trim() : '';
      return exportExperiencePackage(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'saveToken', '保存文件令牌'),
        skillId ? [skillId] : undefined,
      );
    },
  },
  'autonomous-learning.previewImport': {
    summary:
      '读取并校验 .zhijian.json 经验包（格式、来源插件、SHA-256 完整性与字段），返回可导入条目与冲突预览',
    args: {
      workspaceId: { type: 'string', required: true },
      inputToken: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      previewExperiencePackage(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'inputToken', '导入文件令牌'),
      ),
  },
  'autonomous-learning.importPackage': {
    summary:
      '导入经验包：按 skip 跳过重复项或 rename 重命名保留副本，生成新经验与运行时技能文件',
    args: {
      workspaceId: { type: 'string', required: true },
      inputToken: { type: 'string', required: true },
      strategy: { enum: IMPORT_CONFLICT_STRATEGIES, default: 'skip' },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const strategy = input['strategy'];
      if (
        typeof strategy !== 'string' ||
        !IMPORT_CONFLICT_STRATEGIES.includes(
          strategy as ImportConflictStrategy,
        )
      ) {
        throw new Error('导入冲突处理策略只能是 skip 或 rename');
      }
      return importExperiencePackage(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'inputToken', '导入文件令牌'),
        strategy as ImportConflictStrategy,
      );
    },
  },
  'autonomous-learning.deleteSkill': {
    summary: '删除已沉淀的经验及其运行时技能文件',
    args: {
      workspaceId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      deleteSkill(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'skillId', '经验 id'),
      ),
  },
  'autonomous-learning.deleteDecision': {
    summary: '删除单条经验注入记录（不撤销已计入经验的反馈统计）',
    args: {
      workspaceId: { type: 'string', required: true },
      decisionId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      deleteDecisionRecord(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'decisionId', '决策记录 id'),
      ),
  },
  'autonomous-learning.deleteCollection': {
    summary: '删除单条经验生成记录（不影响已生成的候选）',
    args: {
      workspaceId: { type: 'string', required: true },
      collectionId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      deleteCollectionRecord(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'collectionId', '经验生成记录 id'),
      ),
  },
  'autonomous-learning.deleteAllDecisions': {
    summary: '删除全部经验注入记录（不撤销已计入经验的反馈统计或话术屏蔽）',
    args: {
      workspaceId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      deleteAllDecisionRecords(requireScope(), workspaceIdOf(input)),
  },
  'autonomous-learning.deleteAllCollections': {
    summary: '删除全部经验生成记录（不影响已生成的候选）',
    args: {
      workspaceId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      deleteAllCollectionRecords(requireScope(), workspaceIdOf(input)),
  },
  'autonomous-learning.clearProcessedCandidates': {
    summary: '清空已处理候选记录（不影响待审核候选与已沉淀经验）',
    args: {
      workspaceId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      clearProcessedCandidateRecords(requireScope(), workspaceIdOf(input)),
  },
  'autonomous-learning.sessions': {
    summary: '列出当前工作区可选的整会话提炼候选（按最近更新倒序）',
    args: {
      workspaceId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) => listSessions(requireScope(), workspaceIdOf(input)),
  },
  'autonomous-learning.distillSession': {
    summary: '读取一整个会话的轨迹并提炼经验候选，结果写入待审核候选与经验生成记录',
    args: {
      workspaceId: { type: 'string', required: true },
      sessionId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      distillSession(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'sessionId', '会话 id'),
      ),
  },
  'autonomous-learning.distillCurrentSession': {
    summary:
      '从助手当前对话所属的完整会话提炼一条经验候选，写入待审核候选与经验生成记录（不会自动启用）',
    args: {},
    expose: { agent: true },
    run: (_input, ctx) => {
      const { workspaceId, sessionId } = currentAgentSessionOf(ctx);
      return distillSessionForAgent(requireScope(), workspaceId, sessionId);
    },
  },
  'autonomous-learning.createCandidate': {
    summary: '手动创建待审核的自定义经验候选（填写标题、描述、触发词、同义词、标签与正文）',
    args: {
      workspaceId: { type: 'string', required: true },
      ...EDIT_ARGS,
    },
    expose: PAGE_ONLY,
    run: (input) =>
      createCustomCandidate(
        requireScope(),
        workspaceIdOf(input),
        editableContentOf(input),
      ),
  },
  'autonomous-learning.parseExperienceMarkdown': {
    summary:
      '调用模型把 Markdown 文档解析为经验标题、描述、触发词、同义问法/检索词、标签与正文（不创建候选）',
    args: {
      workspaceId: { type: 'string', required: true },
      fileName: { type: 'string', required: true },
      text: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      parseMarkdownExperience(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'fileName', '文档文件名'),
        typeof input['text'] === 'string' ? input['text'] : '',
      ),
  },
  'autonomous-learning.updateCandidate': {
    summary: '修改待审核候选的标题、描述、触发词、同义词、标签与正文',
    args: {
      workspaceId: { type: 'string', required: true },
      candidateId: { type: 'string', required: true },
      ...EDIT_ARGS,
    },
    expose: PAGE_ONLY,
    run: (input) =>
      updateCandidate(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'candidateId', '候选 id'),
        editableContentOf(input),
      ),
  },
  'autonomous-learning.updateSkill': {
    summary: '修改已沉淀经验的标题、描述、触发词、同义词、标签与正文，并同步运行时技能',
    args: {
      workspaceId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
      ...EDIT_ARGS,
    },
    expose: PAGE_ONLY,
    run: (input) =>
      updateSkill(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'skillId', '经验 id'),
        editableContentOf(input),
      ),
  },
  'autonomous-learning.feedback': {
    summary:
      '记录某次注入的反馈：有用 / 不该匹配（仅屏蔽该话术）/ 内容不准（降低经验评分、标记待优化并暂停注入）',
    args: {
      workspaceId: { type: 'string', required: true },
      decisionId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
      verdict: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) => {
      const verdict = input['verdict'];
      if (
        verdict !== 'useful' &&
        verdict !== 'useless' &&
        verdict !== 'mismatch'
      ) {
        throw new Error('反馈类型只能是 useful、useless 或 mismatch');
      }
      return submitFeedback(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'decisionId', '决策 id'),
        idOf(input, 'skillId', '经验 id'),
        verdict as FeedbackVerdict,
      );
    },
  },
  'autonomous-learning.reviseSkill': {
    summary:
      '根据「内容不准」反馈对应的会话轨迹调用一次模型生成修订候选，批准后原地更新原经验',
    args: {
      workspaceId: { type: 'string', required: true },
      decisionId: { type: 'string', required: true },
      skillId: { type: 'string', required: true },
    },
    expose: PAGE_ONLY,
    run: (input) =>
      reviseSkill(
        requireScope(),
        workspaceIdOf(input),
        idOf(input, 'decisionId', '决策 id'),
        idOf(input, 'skillId', '经验 id'),
      ),
  },
  'autonomous-learning.logInfo': {
    summary: '读取知鉴日志目录、保留天数与当前日志文件列表',
    args: {},
    expose: PAGE_ONLY,
    run: async () => getLogInfoForScope(requireScope()),
  },
  'autonomous-learning.openLogFolder': {
    summary: '用系统文件管理器打开知鉴日志目录（便于用户取回日志文件排查问题）',
    args: {},
    expose: PAGE_ONLY,
    run: () => openLogFolder(requireScope()),
  },
};

export const workstudio = definePlugin({
  resources: {},
  events: true,
  commands,
  lifecycle: {
    activate(scope) {
      activeScope = scope;
      for (const stop of stopSettingsWatches) stop();
      stopSettingsWatches = [];
      pendingSettingsLogScope = null;
      settingsLogScheduled = false;
      lastLoggedSettings = null;
      if (!scope.dataDir) {
        scope.log.warn('插件数据目录为空，经验库暂不可用');
        return;
      }
      const initialSettings = readSettings(scope);
      lastLoggedSettings = initialSettings;
      writePluginLog(scope.dataDir, 'info', 'app.activate', {
        settings: initialSettings,
        logDir: logDirOf(scope.dataDir),
        retentionDays: LOG_RETENTION_DAYS,
      });
      // 启动/重新启用时把全局运行时技能目录与经验库对齐（幂等，同时触发旧数据迁移）。
      try {
        reconcileLibrary(scope);
      } catch (error) {
        scope.log.warn(`对账运行时技能失败：${errorMessage(error)}`);
        writePluginLog(scope.dataDir, 'warn', 'app.reconcile-error', {
          message: `对账运行时技能失败：${errorMessage(error)}`,
          error: errorMessage(error),
        });
      }
      for (const key of SETTINGS_WATCH_KEYS) {
        stopSettingsWatches.push(
          scope.settings.watch<unknown>(key, () => {
            if (activeScope !== scope) return;
            scheduleSettingsChangeLog(scope);
            if (key === 'matchMode') {
              void refreshSkillsAfterModeChange(scope);
            }
          }),
        );
      }
    },
    deactivate(scope) {
      for (const stop of stopSettingsWatches) stop();
      stopSettingsWatches = [];
      lastLoggedSettings = null;
      if (scope.dataDir) {
        writePluginLog(scope.dataDir, 'info', 'app.deactivate', {});
      }
      if (activeScope === scope) activeScope = null;
    },
    runtimeSkillPaths(workspaceId, scope) {
      if (!scope.dataDir || !isValidWorkspaceId(workspaceId)) return [];
      // 暴露目录只同步生效匹配方式为 SKILL 模式的经验；没有任何可暴露技能时返回空数组。
      return hasExposedSkillFiles(scope.dataDir)
        ? [exposedSkillsDir(scope.dataDir)]
        : [];
    },
  },
  agent: {
    beforeTurn: (input, scope) => handleBeforeTurn(input, scope),
    afterTurn: (event, scope) => handleAfterTurn(event, scope),
  },
});
