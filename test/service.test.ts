import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  PluginContext,
  PluginModelCompleteInput,
  PluginScope,
  PluginSessionSummary,
  PluginTraceMessage,
  PluginTurnEnd,
  PluginTurnStart,
} from '@work-studio/sdk';
import { workstudio } from '../src/engine.ts';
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
  getState,
  handleAfterTurn,
  handleBeforeTurn,
  importExperiencePackage,
  listSessions,
  parseMarkdownExperience,
  previewExperiencePackage,
  readSettings,
  reconcileLibrary,
  refreshSkillsAfterModeChange,
  rejectCandidate,
  reviseSkill,
  setSkillMatchMode,
  submitFeedback,
  toggleSkill,
  updateCandidate,
  updateSkill,
} from '../src/engine/service.ts';
import {
  canonicalJson,
  parseExperiencePackageText,
} from '../src/engine/package.ts';
import { logDateKey } from '../src/engine/logger.ts';
import { promptFeedbackKey } from '../src/engine/match.ts';
import { MAX_PACKAGE_FILE_BYTES } from '../src/shared/package.ts';
import { MARKDOWN_EXPERIENCE_MAX_CHARS } from '../src/shared/markdown.ts';
import {
  exposedSkillDir,
  loadCandidates,
  loadCollections,
  loadDecisions,
  loadLibrary,
  saveLibrary,
  skillDir,
  withLibraryStore,
  withLibraryTx,
} from '../src/engine/store.ts';
import type {
  Candidate,
  CollectionFilter,
  CollectionOutcome,
  CollectionRecord,
  DecisionFilter,
  LearnedSkill,
  RecallDecision,
} from '../src/shared/types.ts';

const WS = 'ws-demo';
const SESSION = 'session-1';
const PROMPT = '帮我整理本周周报，按项目汇总进展';

const SKILL_RESPONSE = JSON.stringify({
  valuable: true,
  reason: '形成了可复用的周报整理方法',
  skill: {
    title: '周报整理流程',
    description: '把本周工作记录整理成结构化周报',
    slug: 'weekly-report',
    tags: ['周报', '汇报'],
    triggers: ['周报', '工作总结'],
    searchHints: ['周报怎么写', 'weekly report', '工作小结'],
    body: '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展\n2. 列出风险',
    confidence: 0.86,
    evidence: '助手按项目汇总了进展与风险',
  },
});

const REVISION_RESPONSE = JSON.stringify({
  type: 'revision',
  reason: '原经验遗漏了按项目分组后的风险核对步骤',
  summary: '补充按项目核对风险与下周计划的步骤',
  skill: {
    title: '周报整理流程',
    description: '把本周工作记录整理成结构化周报',
    slug: 'weekly-report',
    tags: ['周报', '汇报'],
    triggers: ['周报', '工作总结'],
    searchHints: ['周报怎么写', 'weekly report', '工作小结'],
    body:
      '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总各项目进展\n2. 逐项核对风险与阻塞\n3. 列出下周计划',
    confidence: 0.9,
    evidence: '本次会话中用户要求先逐项核对风险，助手据此补充了风险步骤',
  },
});

function extractSemanticIds(input: PluginModelCompleteInput): string[] {
  return [...input.prompt.matchAll(/id:\s*([A-Za-z0-9._-]+)/g)].map(
    (match) => match[1]!,
  );
}

/** 语义复核请求的默认应答：从提示词中提取全部候选 id 并全部判为适用。 */
function semanticPassResponse(input: PluginModelCompleteInput): string {
  return JSON.stringify(
    extractSemanticIds(input).map((id) => ({
      id,
      relevant: true,
      reason: '任务目标与执行步骤一致',
    })),
  );
}

const goodTrace: PluginTraceMessage[] = [
  { role: 'user', blocks: [{ type: 'text', text: PROMPT }] },
  {
    role: 'assistant',
    blocks: [
      {
        type: 'text',
        text: '已按项目整理本周周报：进展、风险、下周计划均已列出。',
      },
    ],
  },
];

interface TracePageCall {
  workspaceId: string;
  sessionId: string;
  options?: { maxMessages?: number; cursor?: string };
}

interface ScopeHarness {
  scope: PluginScope;
  settings: Map<string, unknown>;
  events: Array<{ name: string; data: unknown }>;
  refreshes: string[];
  warnings: string[];
  modelInputs: PluginModelCompleteInput[];
  messageOptions: Array<{ maxMessages?: number } | undefined>;
  messageCalls: Array<{ workspaceId: string; sessionId: string }>;
  pageCalls: TracePageCall[];
  setTrace(messages: PluginTraceMessage[] | (() => Promise<PluginTraceMessage[]>)): void;
  setSessions(items: PluginSessionSummary[] | (() => Promise<PluginSessionSummary[]>)): void;
  setModel(handler: (input: PluginModelCompleteInput) => Promise<string>): void;
  registerInput(filePath: string): string;
  registerSave(filePath: string): string;
}

function createHarness(dataDir: string): ScopeHarness {
  const settings = new Map<string, unknown>();
  const events: Array<{ name: string; data: unknown }> = [];
  const refreshes: string[] = [];
  const warnings: string[] = [];
  const modelInputs: PluginModelCompleteInput[] = [];
  const messageOptions: Array<{ maxMessages?: number } | undefined> = [];
  const messageCalls: Array<{ workspaceId: string; sessionId: string }> = [];
  const pageCalls: TracePageCall[] = [];
  const inputPaths = new Map<string, string>();
  const savePaths = new Map<string, string>();
  let tokenSeq = 0;
  let trace: PluginTraceMessage[] | (() => Promise<PluginTraceMessage[]>) = goodTrace;
  let sessionItems:
    | PluginSessionSummary[]
    | (() => Promise<PluginSessionSummary[]>) = [];
  let modelHandler: (input: PluginModelCompleteInput) => Promise<string> = async (
    input,
  ) =>
    input.system?.includes('相关性复核员')
      ? semanticPassResponse(input)
      : input.system?.includes('经验修订助手')
        ? REVISION_RESPONSE
        : SKILL_RESPONSE;

  const scope = {
    pluginId: 'autonomous-learning',
    dataDir,
    tempDir: join(dataDir, 'tmp'),
    settings: {
      get: <T,>(key: string, fallback: T): T =>
        settings.has(key) ? (settings.get(key) as T) : fallback,
      set: () => undefined,
      watch: () => () => undefined,
    },
    events: {
      emit: (name: string, data?: unknown) => {
        events.push({ name, data });
      },
    },
    sessions: {
      messages: async (
        workspaceId: string,
        sessionId: string,
        options?: { maxMessages?: number },
      ) => {
        messageOptions.push(options);
        messageCalls.push({ workspaceId, sessionId });
        if (typeof trace === 'function') return trace();
        return trace;
      },
      messagesPage: async (
        workspaceId: string,
        sessionId: string,
        options?: { maxMessages?: number; cursor?: string },
      ) => {
        pageCalls.push({
          workspaceId,
          sessionId,
          ...(options ? { options } : {}),
        });
        messageCalls.push({ workspaceId, sessionId });
        const all = typeof trace === 'function' ? await trace() : trace;
        let offset = 0;
        if (options?.cursor) {
          const match = /^offset:(\d+)$/.exec(options.cursor);
          if (!match) throw new Error('非法的会话轨迹游标');
          offset = Number(match[1]);
        }
        const requested = Number(options?.maxMessages);
        const limit =
          Number.isFinite(requested) && requested > 0
            ? Math.floor(requested)
            : 200;
        const page = all.slice(offset, offset + limit);
        const nextOffset = offset + page.length;
        return {
          messages: page,
          totalMessages: all.length,
          ...(nextOffset < all.length
            ? { nextCursor: `offset:${nextOffset}` }
            : {}),
        };
      },
      list: async () => {
        if (typeof sessionItems === 'function') return sessionItems();
        return sessionItems;
      },
    },
    model: {
      complete: async (input: PluginModelCompleteInput) => {
        modelInputs.push(input);
        return modelHandler(input);
      },
    },
    skills: {
      refresh: async (workspaceId: string) => {
        refreshes.push(workspaceId);
      },
    },
    files: {
      resolveInput: (token: string) => {
        const filePath = inputPaths.get(token);
        if (!filePath) throw new Error('unknown input token');
        return filePath;
      },
      resolveSave: (token: string) => {
        const filePath = savePaths.get(token);
        if (!filePath) throw new Error('unknown save token');
        return filePath;
      },
    },
    log: {
      info: () => undefined,
      warn: (message: string) => {
        warnings.push(message);
      },
      error: () => undefined,
    },
  } as unknown as PluginScope;

  return {
    scope,
    settings,
    events,
    refreshes,
    warnings,
    modelInputs,
    messageOptions,
    messageCalls,
    pageCalls,
    setTrace: (next) => {
      trace = next;
    },
    setSessions: (next) => {
      sessionItems = next;
    },
    setModel: (next) => {
      modelHandler = next;
    },
    registerInput: (filePath: string) => {
      tokenSeq += 1;
      const token = `in:test-${tokenSeq}`;
      inputPaths.set(token, filePath);
      return token;
    },
    registerSave: (filePath: string) => {
      tokenSeq += 1;
      const token = `save:test-${tokenSeq}`;
      savePaths.set(token, filePath);
      return token;
    },
  };
}

function turnStart(overrides: Partial<PluginTurnStart> = {}): PluginTurnStart {
  return {
    workspaceId: WS,
    sessionId: SESSION,
    persisted: true,
    prompt: PROMPT,
    isNewSession: false,
    ...overrides,
  };
}

function turnEnd(overrides: Partial<PluginTurnEnd> = {}): PluginTurnEnd {
  return {
    workspaceId: WS,
    sessionId: SESSION,
    persisted: true,
    prompt: PROMPT,
    isNewSession: false,
    reason: 'completed',
    ...overrides,
  };
}

async function seedApprovedSkill(): Promise<{ skillId: string; name: string }> {
  await handleAfterTurn(turnEnd(), harness.scope);
  let state = await getState(harness.scope, WS);
  state = await approveCandidate(
    harness.scope,
    WS,
    state.candidates[0]!.id,
  );
  const skill = state.skills[0]!;
  return { skillId: skill.id, name: skill.name };
}

function resetHarness(): void {
  rmSync(dataDir, { recursive: true, force: true });
  dataDir = mkdtempSync(join(tmpdir(), 'autonomous-learning-service-'));
  harness = createHarness(dataDir);
}

async function seedUselessDecision(): Promise<{
  skillId: string;
  decisionId: string;
  skillFile: string;
}> {
  const { skillId } = await seedApprovedSkill();
  await handleBeforeTurn(turnStart(), harness.scope);
  let state = await getState(harness.scope, WS);
  const decisionId = state.decisions[0]!.id;
  const skillFile = join(
    skillDir(dataDir, 'learned-weekly-report'),
    'SKILL.md',
  );
  state = await submitFeedback(
    harness.scope,
    WS,
    decisionId,
    skillId,
    'useless',
  );
  expect(state.skills[0]!.needsOptimization).toBe(true);
  expect(existsSync(skillFile)).toBe(false);
  return { skillId, decisionId, skillFile };
}

interface LogEntryForTest {
  event: string;
  data: Record<string, unknown>;
}

/** 读取当前测试数据目录当天的排查日志（按写入顺序）。 */
function readLogEntries(): LogEntryForTest[] {
  const logPath = join(
    dataDir,
    'logs',
    `zhijian-${logDateKey(new Date())}.log`,
  );
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const eventMatch = /\[\w+\] (\S+)/.exec(line);
      const jsonStart = line.indexOf('{');
      const data =
        jsonStart >= 0
          ? (JSON.parse(line.slice(jsonStart)) as Record<string, unknown>)
          : {};
      return { event: eventMatch?.[1] ?? '', data };
    });
}

/** 取最后一条指定事件的日志。 */
function lastLogEntry(event: string): LogEntryForTest | undefined {
  const entries = readLogEntries().filter((entry) => entry.event === event);
  return entries[entries.length - 1];
}

let dataDir = '';
let harness: ScopeHarness;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'autonomous-learning-service-'));
  harness = createHarness(dataDir);
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('readSettings', () => {
  it('默认值与范围钳制', () => {
    expect(readSettings(harness.scope)).toEqual({
      matchMode: 'inject',
      distillLevel: 'strict',
      threshold: 0.55,
      maxInject: 2,
      maxChars: 2400,
      semanticGate: true,
    });
    harness.settings.set('distillLevel', 'loose');
    harness.settings.set('threshold', 2);
    harness.settings.set('maxInject', 9);
    harness.settings.set('maxChars', 10);
    expect(readSettings(harness.scope)).toEqual({
      matchMode: 'inject',
      distillLevel: 'loose',
      threshold: 0.95,
      maxInject: 4,
      maxChars: 300,
      semanticGate: true,
    });
    harness.settings.set('distillLevel', 'unknown');
    harness.settings.set('matchMode', 'unknown');
    harness.settings.set('threshold', 0.01);
    harness.settings.set('maxInject', 0);
    harness.settings.set('maxChars', 99_999);
    expect(readSettings(harness.scope)).toEqual({
      matchMode: 'inject',
      distillLevel: 'strict',
      threshold: 0.05,
      maxInject: 1,
      maxChars: 6000,
      semanticGate: true,
    });
  });

  it('匹配方式默认触发词 + 语义复核，可切换 SKILL 列表且非法值回退默认', () => {
    expect(readSettings(harness.scope).matchMode).toBe('inject');
    harness.settings.set('matchMode', 'skill-list');
    expect(readSettings(harness.scope).matchMode).toBe('skill-list');
    harness.settings.set('matchMode', 'list');
    expect(readSettings(harness.scope).matchMode).toBe('inject');
  });

  it('语义复核默认开启，可关闭，非法值回退默认', () => {
    expect(readSettings(harness.scope).semanticGate).toBe(true);
    harness.settings.set('semanticGate', false);
    expect(readSettings(harness.scope).semanticGate).toBe(false);
    harness.settings.set('semanticGate', 'off');
    expect(readSettings(harness.scope).semanticGate).toBe(true);
  });

  it('旧版模式与严格程度迁移到 distillLevel，新字段优先', () => {
    // 旧手动模式 → 关闭自动提炼。
    harness.settings.set('distillMode', 'manual');
    harness.settings.set('distillStrictness', 'balanced');
    expect(readSettings(harness.scope).distillLevel).toBe('off');
    // 旧自动模式 → 保留原严格程度。
    harness.settings.set('distillMode', 'auto');
    expect(readSettings(harness.scope).distillLevel).toBe('balanced');
    harness.settings.set('distillStrictness', 'loose');
    expect(readSettings(harness.scope).distillLevel).toBe('loose');
    // 旧 autoDistill 开关：false → off，true → 原严格程度。
    harness.settings.delete('distillMode');
    harness.settings.delete('distillStrictness');
    harness.settings.set('autoDistill', false);
    expect(readSettings(harness.scope).distillLevel).toBe('off');
    harness.settings.set('autoDistill', true);
    expect(readSettings(harness.scope).distillLevel).toBe('strict');
    // 旧字段非法时回退严格。
    harness.settings.set('distillMode', 'unknown');
    harness.settings.set('distillStrictness', 'unknown');
    expect(readSettings(harness.scope).distillLevel).toBe('strict');

    // 新字段优先，并忽略宿主合并保存残留的旧字段。
    harness.settings.set('distillLevel', 'loose');
    harness.settings.set('distillMode', 'manual');
    harness.settings.set('distillStrictness', 'strict');
    expect(readSettings(harness.scope).distillLevel).toBe('loose');
    harness.settings.set('distillLevel', 'strict');
    harness.settings.set('distillMode', 'manual');
    expect(readSettings(harness.scope).distillLevel).toBe('strict');
  });
});

describe('经验匹配方式', () => {
  it('runtimeSkillPaths 仅在暴露目录有技能时返回 exposed-skills 目录', async () => {
    const runtimeSkillPaths = workstudio.lifecycle?.runtimeSkillPaths;
    expect(runtimeSkillPaths).toBeTypeOf('function');
    harness.settings.set('matchMode', 'inject');
    expect(runtimeSkillPaths?.(WS, harness.scope)).toEqual([]);

    const { skillId, name } = await seedApprovedSkill();
    expect(runtimeSkillPaths?.(WS, harness.scope)).toEqual([]);
    expect(
      existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md')),
    ).toBe(false);

    // 单条设为 SKILL 模式后暴露目录出现技能文件，宿主运行时路径指向 exposed-skills。
    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    expect(existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'))).toBe(
      true,
    );
    expect(runtimeSkillPaths?.(WS, harness.scope)).toEqual([
      join(dataDir, 'exposed-skills'),
    ]);

    // 单条改回跟随主设置（主设置为触发词模式）：暴露目录清空，不再返回路径。
    await setSkillMatchMode(harness.scope, WS, skillId, 'inherit');
    expect(existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'))).toBe(
      false,
    );
    expect(runtimeSkillPaths?.(WS, harness.scope)).toEqual([]);
    expect(runtimeSkillPaths?.('../evil', harness.scope)).toEqual([]);
  });

  it('主设置切换时重新对账暴露目录，refreshSkillsAfterModeChange 先对账再通知宿主', async () => {
    const first = await seedApprovedSkill();
    await createCustomCandidate(harness.scope, WS, {
      title: '周报风险核对',
      description: '整理周报时逐项核对风险与阻塞',
      triggers: ['周报', '风险'],
      searchHints: ['周报风险', '风险核对'],
      tags: ['周报'],
      body: '## 步骤\n1. 核对风险\n2. 列出阻塞',
    });
    let state = await getState(harness.scope, WS);
    const customId = state.candidates.find(
      (item) => item.title === '周报风险核对',
    )!.id;
    state = await approveCandidate(harness.scope, WS, customId);
    const second = state.skills.find((item) => item.title === '周报风险核对')!;
    expect(second.matchMode).toBe('inherit');

    // 第二条单独设为触发词模式，主设置切到 SKILL 列表模式也不受影响。
    await setSkillMatchMode(harness.scope, WS, second.id, 'inject');
    harness.settings.set('matchMode', 'skill-list');
    harness.refreshes.length = 0;
    await refreshSkillsAfterModeChange(harness.scope);
    expect(
      existsSync(join(exposedSkillDir(dataDir, first.name), 'SKILL.md')),
    ).toBe(true);
    expect(
      existsSync(join(exposedSkillDir(dataDir, second.name), 'SKILL.md')),
    ).toBe(false);
    expect(existsSync(join(skillDir(dataDir, second.name), 'SKILL.md'))).toBe(
      true,
    );
    expect(harness.refreshes).toContain(WS);

    // 切回触发词模式：暴露目录被清理，宿主不再加载经验技能。
    harness.settings.set('matchMode', 'inject');
    harness.refreshes.length = 0;
    await refreshSkillsAfterModeChange(harness.scope);
    expect(
      existsSync(join(exposedSkillDir(dataDir, first.name), 'SKILL.md')),
    ).toBe(false);
    expect(
      existsSync(join(exposedSkillDir(dataDir, second.name), 'SKILL.md')),
    ).toBe(false);
    expect(
      workstudio.lifecycle?.runtimeSkillPaths?.(WS, harness.scope),
    ).toEqual([]);
    expect(harness.refreshes).toContain(WS);
  });

  it('混合模式下只检索生效为触发词模式的经验，不评估 SKILL 模式经验', async () => {
    const first = await seedApprovedSkill();
    await createCustomCandidate(harness.scope, WS, {
      title: '周报风险核对',
      description: '整理周报时逐项核对风险与阻塞',
      triggers: ['周报', '风险'],
      searchHints: ['周报风险', '风险核对'],
      tags: ['周报'],
      body: '## 步骤\n1. 核对风险\n2. 列出阻塞',
    });
    let state = await getState(harness.scope, WS);
    const customId = state.candidates.find(
      (item) => item.title === '周报风险核对',
    )!.id;
    state = await approveCandidate(harness.scope, WS, customId);
    const second = state.skills.find((item) => item.title === '周报风险核对')!;

    // 第一条改为 SKILL 模式，第二条继续跟随主设置（触发词模式）。
    await setSkillMatchMode(harness.scope, WS, first.skillId, 'skill-list');
    harness.modelInputs.length = 0;
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.source).toBe(second.name);
    expect(harness.modelInputs).toHaveLength(1);
    state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(1);
    expect(state.decisions[0]!.considered.map((item) => item.skillId)).toEqual([
      second.id,
    ]);
    const firstAfter = state.skills.find((item) => item.id === first.skillId)!;
    const secondAfter = state.skills.find((item) => item.id === second.id)!;
    expect(firstAfter.stats).toMatchObject({ matched: 0, injected: 0 });
    expect(secondAfter.stats).toMatchObject({ matched: 1, injected: 1 });

    // 第二条也设为 SKILL 模式后，全部启用经验生效为 SKILL 模式：跳过检索且不产决策记录。
    await setSkillMatchMode(harness.scope, WS, second.id, 'skill-list');
    harness.modelInputs.length = 0;
    const skipped = await handleBeforeTurn(turnStart(), harness.scope);
    expect(skipped).toEqual([]);
    expect(harness.modelInputs).toHaveLength(0);
    state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(1);

    // 第一条显式覆盖为触发词模式：只评估第一条，不评估 SKILL 模式的第二条。
    state = await setSkillMatchMode(harness.scope, WS, first.skillId, 'inject');
    const resumed = await handleBeforeTurn(turnStart(), harness.scope);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.source).toBe(first.name);
    state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(2);
    expect(state.decisions[0]!.considered.map((item) => item.skillId)).toEqual([
      first.skillId,
    ]);
  });

  it('setSkillMatchMode 校验取值与经验存在，重复设置不通知宿主', async () => {
    const { skillId, name } = await seedApprovedSkill();
    await expect(
      setSkillMatchMode(harness.scope, WS, skillId, 'bogus' as never),
    ).rejects.toThrow('匹配方式只能是 inherit、inject 或 skill-list');
    await expect(
      setSkillMatchMode(harness.scope, WS, skillId, '' as never),
    ).rejects.toThrow('匹配方式只能是 inherit、inject 或 skill-list');
    await expect(
      setSkillMatchMode(harness.scope, WS, 'skill-missing', 'skill-list'),
    ).rejects.toThrow('经验不存在或已被删除');
    await expect(
      setSkillMatchMode(harness.scope, 'bad id', skillId, 'skill-list'),
    ).rejects.toThrow();

    const before = (await getState(harness.scope, WS)).skills[0]!;
    harness.events.length = 0;
    harness.refreshes.length = 0;
    // 当前已是 inherit，重复设置不产生变更、不通知宿主。
    const same = await setSkillMatchMode(
      harness.scope,
      WS,
      skillId,
      'inherit',
    );
    expect(same.skills[0]!.matchMode).toBe('inherit');
    expect(same.skills[0]!.version).toBe(before.version);
    expect(harness.events).toHaveLength(0);
    expect(harness.refreshes).toHaveLength(0);

    // 生效模式变化：发出 skill 事件、刷新宿主并同步暴露文件，版本号不变。
    harness.events.length = 0;
    const changed = await setSkillMatchMode(
      harness.scope,
      WS,
      skillId,
      'skill-list',
    );
    expect(changed.skills[0]!.matchMode).toBe('skill-list');
    expect(changed.skills[0]!.version).toBe(before.version);
    expect(
      harness.events.some(
        (event) =>
          (event.data as { type?: string; skillId?: string } | undefined)
            ?.type === 'skill' &&
          (event.data as { skillId?: string }).skillId === skillId,
      ),
    ).toBe(true);
    expect(harness.refreshes).toContain(WS);
    expect(existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'))).toBe(
      true,
    );

    // 主设置同为 SKILL 模式时 inherit → skill-list 生效不变：只发事件、不刷新宿主。
    harness.settings.set('matchMode', 'skill-list');
    await refreshSkillsAfterModeChange(harness.scope);
    harness.events.length = 0;
    harness.refreshes.length = 0;
    await setSkillMatchMode(harness.scope, WS, skillId, 'inherit');
    expect(harness.events).toHaveLength(1);
    expect(harness.refreshes).toHaveLength(0);
    expect(existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'))).toBe(
      true,
    );

    // 显式覆盖为触发词模式：生效变化，刷新宿主并移除暴露文件。
    harness.refreshes.length = 0;
    await setSkillMatchMode(harness.scope, WS, skillId, 'inject');
    expect(harness.refreshes).toContain(WS);
    expect(existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'))).toBe(
      false,
    );
  });

  it('停用经验切换匹配方式只更新记录与事件，不写技能文件也不刷新宿主', async () => {
    const { skillId, name } = await seedApprovedSkill();
    await toggleSkill(harness.scope, WS, skillId, false);
    expect(existsSync(join(skillDir(dataDir, name), 'SKILL.md'))).toBe(false);
    harness.events.length = 0;
    harness.refreshes.length = 0;
    const state = await setSkillMatchMode(
      harness.scope,
      WS,
      skillId,
      'skill-list',
    );
    expect(state.skills[0]!.matchMode).toBe('skill-list');
    expect(harness.events).toHaveLength(1);
    expect(harness.refreshes).toHaveLength(0);
    expect(existsSync(join(skillDir(dataDir, name), 'SKILL.md'))).toBe(false);
    expect(existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'))).toBe(
      false,
    );
  });

  it('手动编辑经验保留单条匹配方式并同步暴露文件', async () => {
    const { skillId, name } = await seedApprovedSkill();
    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    const original = (await getState(harness.scope, WS)).skills[0]!;
    const state = await updateSkill(harness.scope, WS, skillId, {
      title: original.title,
      description: original.description,
      triggers: original.triggers,
      searchHints: original.searchHints,
      tags: original.tags,
      body: '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展\n2. 列出风险与阻塞',
    });
    const edited = state.skills[0]!;
    expect(edited.version).toBe(original.version + 1);
    expect(edited.matchMode).toBe('skill-list');
    const exposedFile = join(exposedSkillDir(dataDir, name), 'SKILL.md');
    expect(existsSync(exposedFile)).toBe(true);
    expect(readFileSync(exposedFile, 'utf8')).toContain('风险与阻塞');
  });

  it('修订批准保留经验原来的单条匹配方式', async () => {
    const { skillId, decisionId } = await seedUselessDecision();
    const created = await reviseSkill(
      harness.scope,
      WS,
      decisionId,
      skillId,
    );
    expect(created.outcome).toBe('revision-created');
    // 待优化期间把匹配方式改为 SKILL 模式：不写技能文件。
    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    const pending = created.state.candidates.find(
      (item) => item.status === 'pending' && item.type === 'revision',
    )!;
    const state = await approveCandidate(harness.scope, WS, pending.id);
    expect(state.skills).toHaveLength(1);
    const updated = state.skills[0]!;
    expect(updated.id).toBe(skillId);
    expect(updated.matchMode).toBe('skill-list');
    expect(updated.needsOptimization).toBe(false);
    expect(updated.version).toBe(2);
    const exposedFile = join(
      exposedSkillDir(dataDir, updated.name),
      'SKILL.md',
    );
    expect(existsSync(exposedFile)).toBe(true);
    expect(readFileSync(exposedFile, 'utf8')).toContain('逐项核对风险与阻塞');
  });

  it('经验包携带单条匹配方式，导入预览与导入后沿用并同步暴露文件', async () => {
    const { skillId, name } = await seedApprovedSkill();
    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    const packagePath = join(dataDir, 'mode.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    const parsed = parseExperiencePackageText(
      readFileSync(packagePath, 'utf8'),
    );
    expect(parsed.skills[0]!.matchMode).toBe('skill-list');

    await deleteSkill(harness.scope, WS, skillId);
    expect(
      existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md')),
    ).toBe(false);
    expect(
      workstudio.lifecycle?.runtimeSkillPaths?.(WS, harness.scope),
    ).toEqual([]);

    const inputToken = harness.registerInput(packagePath);
    const preview = await previewExperiencePackage(
      harness.scope,
      WS,
      inputToken,
    );
    expect(preview.skills[0]!.matchMode).toBe('skill-list');

    const result = await importExperiencePackage(
      harness.scope,
      WS,
      inputToken,
    );
    expect(result.state.skills).toHaveLength(1);
    const imported = result.state.skills[0]!;
    expect(imported.matchMode).toBe('skill-list');
    expect(
      existsSync(join(exposedSkillDir(dataDir, imported.name), 'SKILL.md')),
    ).toBe(true);
    expect(
      workstudio.lifecycle?.runtimeSkillPaths?.(WS, harness.scope),
    ).toEqual([join(dataDir, 'exposed-skills')]);
  });

  it('导入缺少 matchMode 的旧版经验包时按跟随主设置处理', async () => {
    const { skillId, name } = await seedApprovedSkill();
    const packagePath = join(dataDir, 'legacy.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    const raw = JSON.parse(readFileSync(packagePath, 'utf8')) as Record<
      string,
      unknown
    >;
    delete (raw['skills'] as Array<Record<string, unknown>>)[0]!['matchMode'];
    const payload: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'integrity') continue;
      payload[key] = value;
    }
    raw['integrity'] = {
      algorithm: 'sha256',
      value: createHash('sha256')
        .update(canonicalJson(payload), 'utf8')
        .digest('hex'),
    };
    writeFileSync(packagePath, JSON.stringify(raw), 'utf8');

    await deleteSkill(harness.scope, WS, skillId);
    const result = await importExperiencePackage(
      harness.scope,
      WS,
      harness.registerInput(packagePath),
    );
    const restored = result.state.skills[0]!;
    expect(restored.matchMode).toBe('inherit');
    expect(restored.name).toBe(name);
    expect(
      existsSync(join(exposedSkillDir(dataDir, restored.name), 'SKILL.md')),
    ).toBe(false);
  });

  it('SKILL 列表模式跳过触发词检索、语义复核与决策记录，切回后恢复', async () => {
    const { skillId } = await seedApprovedSkill();
    harness.settings.set('matchMode', 'skill-list');
    harness.modelInputs.length = 0;

    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    expect(harness.modelInputs).toHaveLength(0);
    const state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(0);
    expect(state.skills.find((item) => item.id === skillId)!.stats.injected).toBe(0);
    expect(state.skills.find((item) => item.id === skillId)!.stats.matched).toBe(0);

    harness.settings.set('matchMode', 'inject');
    const resumed = await handleBeforeTurn(turnStart(), harness.scope);
    expect(resumed).toHaveLength(1);
    expect(harness.modelInputs).toHaveLength(1);
    const afterState = await getState(harness.scope, WS);
    expect(afterState.decisions).toHaveLength(1);
    expect(afterState.skills.find((item) => item.id === skillId)!.stats.injected).toBe(1);
  });

  it('匹配模式切换后通知宿主刷新最近使用的工作区技能', async () => {
    const modeWs = 'ws-mode-switch';
    await getState(harness.scope, modeWs);
    harness.refreshes.length = 0;
    await refreshSkillsAfterModeChange(harness.scope);
    expect(harness.refreshes).toEqual([modeWs]);
  });

  it('会话前匹配日志逐条记录模式并列出 SKILL 模式经验清单', async () => {
    const first = await seedApprovedSkill();
    await createCustomCandidate(harness.scope, WS, {
      title: '周报风险核对',
      description: '整理周报时逐项核对风险与阻塞',
      triggers: ['周报', '风险'],
      searchHints: ['周报风险', '风险核对'],
      tags: ['周报'],
      body: '## 步骤\n1. 核对风险\n2. 列出阻塞',
    });
    let state = await getState(harness.scope, WS);
    const customId = state.candidates.find(
      (item) => item.title === '周报风险核对',
    )!.id;
    state = await approveCandidate(harness.scope, WS, customId);
    const second = state.skills.find((item) => item.title === '周报风险核对')!;

    // 第一条显式覆盖为 SKILL 模式，第二条跟随主设置（触发词模式）。
    await setSkillMatchMode(harness.scope, WS, first.skillId, 'skill-list');
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.source).toBe(second.name);

    const local = lastLogEntry('match.local');
    expect(local?.data.globalMatchMode).toBe('inject');
    expect(local?.data.enabledSkillCount).toBe(1);
    expect(local?.data.activeSkillCount).toBe(2);
    expect(local?.data.skillListSkillCount).toBe(1);
    expect(local?.data.skillListSkills).toEqual([
      {
        skillId: first.skillId,
        name: first.name,
        title: '周报整理流程',
        matchMode: 'skill-list',
        effectiveMatchMode: 'skill-list',
      },
    ]);
    expect(local?.data.considered).toEqual([
      expect.objectContaining({
        skillId: second.id,
        matchMode: 'inherit',
        effectiveMatchMode: 'inject',
      }),
    ]);

    const result = lastLogEntry('match.result');
    expect(result?.data.globalMatchMode).toBe('inject');
    expect(result?.data.skillListSkillCount).toBe(1);
    expect(result?.data.skillListSkills).toEqual([
      expect.objectContaining({
        skillId: first.skillId,
        matchMode: 'skill-list',
        effectiveMatchMode: 'skill-list',
      }),
    ]);
    expect(result?.data.injected).toEqual([
      expect.objectContaining({
        skillId: second.id,
        name: second.name,
        matchMode: 'inherit',
        effectiveMatchMode: 'inject',
      }),
    ]);
    expect(result?.data.considered).toEqual([
      expect.objectContaining({
        skillId: second.id,
        matchMode: 'inherit',
        effectiveMatchMode: 'inject',
      }),
    ]);

    // 第二条也改为 SKILL 模式后走跳过分支，日志仍列出 SKILL 模式经验清单。
    await setSkillMatchMode(harness.scope, WS, second.id, 'skill-list');
    expect(await handleBeforeTurn(turnStart(), harness.scope)).toEqual([]);
    const skip = lastLogEntry('match.skip');
    expect(skip?.data.reason).toBe('no-inject-skills');
    expect(skip?.data.globalMatchMode).toBe('inject');
    expect(skip?.data.activeSkillCount).toBe(2);
    expect(skip?.data.skillListSkillCount).toBe(2);
    expect(skip?.data.skillListSkills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          skillId: first.skillId,
          matchMode: 'skill-list',
          effectiveMatchMode: 'skill-list',
        }),
        expect.objectContaining({
          skillId: second.id,
          matchMode: 'skill-list',
          effectiveMatchMode: 'skill-list',
        }),
      ]),
    );
    expect(
      (skip?.data.skillListSkills as Array<{ skillId: string }>).map(
        (item) => item.skillId,
      ),
    ).toHaveLength(2);
  });

  it('技能操作与经验包日志附带匹配方式', async () => {
    const { skillId, name } = await seedApprovedSkill();
    expect(lastLogEntry('candidate.approve')?.data).toMatchObject({
      skillId,
      matchMode: 'inherit',
      effectiveMatchMode: 'inject',
      globalMatchMode: 'inject',
    });

    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    expect(lastLogEntry('skill.match-mode')?.data).toMatchObject({
      skillId,
      from: 'inherit',
      to: 'skill-list',
      previousEffective: 'inject',
      effective: 'skill-list',
      globalMatchMode: 'inject',
    });

    const original = (await getState(harness.scope, WS)).skills[0]!;
    await updateSkill(harness.scope, WS, skillId, {
      title: original.title,
      description: original.description,
      triggers: original.triggers,
      searchHints: original.searchHints,
      tags: original.tags,
      body: '## 步骤\n1. 汇总进展\n2. 列出风险与阻塞',
    });
    expect(lastLogEntry('skill.update')?.data).toMatchObject({
      skillId,
      matchMode: 'skill-list',
      effectiveMatchMode: 'skill-list',
      globalMatchMode: 'inject',
    });

    await toggleSkill(harness.scope, WS, skillId, false);
    expect(lastLogEntry('skill.toggle')?.data).toMatchObject({
      skillId,
      enabled: false,
      matchMode: 'skill-list',
      effectiveMatchMode: 'skill-list',
      globalMatchMode: 'inject',
    });

    // 导出日志列出每条经验的匹配方式与生效模式，顶层带主设置。
    const packagePath = join(dataDir, 'logged.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    const exported = lastLogEntry('package.export');
    expect(exported?.data.globalMatchMode).toBe('inject');
    expect(exported?.data.skills).toEqual([
      {
        skillId,
        name,
        title: '周报整理流程',
        matchMode: 'skill-list',
        effectiveMatchMode: 'skill-list',
      },
    ]);

    // 主设置切到 SKILL 模式后重建宿主技能列表，日志记录新的主设置。
    harness.settings.set('matchMode', 'skill-list');
    await getState(harness.scope, WS);
    await refreshSkillsAfterModeChange(harness.scope);
    expect(lastLogEntry('skills.refresh')?.data).toMatchObject({
      reason: 'mode-change',
      globalMatchMode: 'skill-list',
    });

    await deleteSkill(harness.scope, WS, skillId);
    expect(lastLogEntry('skill.delete')?.data).toMatchObject({
      skillId,
      matchMode: 'skill-list',
      effectiveMatchMode: 'skill-list',
      globalMatchMode: 'skill-list',
    });

    const importResult = await importExperiencePackage(
      harness.scope,
      WS,
      harness.registerInput(packagePath),
    );
    const imported = importResult.state.skills[0]!;
    expect(imported.name).toBe(name);
    expect(imported.matchMode).toBe('skill-list');
    const importedLog = lastLogEntry('package.import');
    expect(importedLog?.data.globalMatchMode).toBe('skill-list');
    expect(importedLog?.data.skills).toEqual([
      {
        skillId: imported.id,
        name,
        title: '周报整理流程',
        matchMode: 'skill-list',
        effectiveMatchMode: 'skill-list',
      },
    ]);
  });

  it('反馈与恢复注入日志附带匹配方式', async () => {
    const { skillId } = await seedUselessDecision();
    expect(lastLogEntry('feedback.submit')?.data).toMatchObject({
      skillId,
      verdict: 'useless',
      matchMode: 'inherit',
      effectiveMatchMode: 'inject',
      globalMatchMode: 'inject',
    });

    // 待优化期间改为 SKILL 模式，再放弃修订恢复注入。
    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    await dismissSkillOptimization(harness.scope, WS, skillId);
    expect(lastLogEntry('skill.dismiss-optimization')?.data).toMatchObject({
      skillId,
      matchMode: 'skill-list',
      effectiveMatchMode: 'skill-list',
      globalMatchMode: 'inject',
    });
  });

  it('删除修订候选恢复注入时日志附带匹配方式', async () => {
    const { skillId, decisionId } = await seedUselessDecision();
    await setSkillMatchMode(harness.scope, WS, skillId, 'skill-list');
    const created = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(created.outcome).toBe('revision-created');
    const pending = created.state.candidates.find(
      (item) => item.status === 'pending' && item.type === 'revision',
    )!;
    await rejectCandidate(harness.scope, WS, pending.id);
    expect(lastLogEntry('candidate.reject')?.data).toMatchObject({
      candidateId: pending.id,
      restoredSkillId: skillId,
      matchMode: 'skill-list',
      effectiveMatchMode: 'skill-list',
      globalMatchMode: 'inject',
    });
  });
});

describe('完整闭环：收集 → 审核 → 检索注入 → 反馈', () => {
  it('回合后生成候选，审核后写入技能并参与下一轮检索注入', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);

    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.prompt).toContain(PROMPT);
    expect(harness.modelInputs[0]!.system).toContain('JSON');

    let state = await getState(harness.scope, WS);
    expect(state.candidates).toHaveLength(1);
    const candidate = state.candidates[0]!;
    expect(candidate.status).toBe('pending');
    expect(candidate.title).toBe('周报整理流程');
    expect(candidate.confidence).toBe(0.86);
    expect(candidate.searchHints).toEqual([
      '周报怎么写',
      'weekly report',
      '工作小结',
    ]);
    expect(state.collections).toHaveLength(1);
    expect(state.collections[0]!.outcome).toBe('candidate-created');
    expect(state.collections[0]!.candidateId).toBe(candidate.id);
    expect(state.stats.pendingCandidates).toBe(1);
    expect(state.stats.collectedTurns).toBe(1);
    expect(
      harness.events.some(
        (event) =>
          event.name === 'library:changed' &&
          (event.data as { type: string }).type === 'candidate',
      ),
    ).toBe(true);

    // 尚未批准前，检索不到任何经验，但决策与原因照常记录。
    const beforeApprove = await handleBeforeTurn(turnStart(), harness.scope);
    expect(beforeApprove).toEqual([]);
    state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(1);
    expect(state.decisions[0]!.decision).toBe('none');
    expect(state.decisions[0]!.summary).toBe(
      '没有已启用的经验，未注入任何经验',
    );
    expect(state.decisions[0]!.considered).toEqual([]);

    // 人工批准：生成运行时 SKILL.md 并通知宿主刷新技能。
    state = await approveCandidate(harness.scope, WS, candidate.id);
    expect(state.skills).toHaveLength(1);
    const skill = state.skills[0]!;
    expect(skill.name).toBe('learned-weekly-report');
    expect(skill.enabled).toBe(true);
    expect(skill.searchHints).toEqual([
      '周报怎么写',
      'weekly report',
      '工作小结',
    ]);
    expect(state.candidates[0]!.status).toBe('approved');
    expect(state.candidates[0]!.skillId).toBe(skill.id);
    expect(harness.refreshes).toEqual([WS]);
    const skillFile = join(
      skillDir(dataDir, 'learned-weekly-report'),
      'SKILL.md',
    );
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toContain('name: learned-weekly-report');
    expect(readFileSync(skillFile, 'utf8')).not.toContain('提问建议');

    // 批准后再次批准应报错。
    await expect(
      approveCandidate(harness.scope, WS, candidate.id),
    ).rejects.toThrow('已处理');

    // 会话前检索：命中并注入，带明确匹配度与检索依据。
    const prompt2 = '帮我整理一下本周的周报';
    const contexts = await handleBeforeTurn(
      turnStart({ prompt: prompt2 }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.source).toBe('learned-weekly-report');
    expect(contexts[0]!.title).toContain('周报整理流程（匹配度 0.93）');
    expect(contexts[0]!.content).toContain('## 适用场景');
    expect(contexts[0]!.content).toContain('检索依据：');
    expect(contexts[0]!.content).toContain('触发词命中');
    expect(contexts[0]!.content).toContain('语义复核：适用');
    expect(contexts[0]!.content).toContain('注入本轮上下文');
    expect(harness.modelInputs).toHaveLength(2);
    expect(harness.modelInputs[1]!.system).toContain('相关性复核员');
    expect(harness.modelInputs[1]!.thinkingLevel).toBe('off');
    expect(harness.modelInputs[1]!.timeoutMs).toBe(8_000);

    state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(2);
    const decision = state.decisions[0]!;
    expect(decision.decision).toBe('injected');
    expect(decision.summary).toBe('语义复核通过 1 条并注入（阈值 0.55）');
    expect(decision.injectedChars).toBe(contexts[0]!.content.length);
    expect(decision.considered).toHaveLength(1);
    const row = decision.considered[0]!;
    expect(row.score).toBe(0.93);
    expect(row.passed).toBe(true);
    expect(row.injected).toBe(true);
    expect(row.reasons).toHaveLength(6);
    expect(row.reasons[0]).toContain('触发词命中');
    expect(row.reasons[4]).toContain('语义复核：适用');
    expect(row.reasons[5]).toContain('注入本轮上下文');
    expect(state.skills[0]!.stats.matched).toBe(1);
    expect(state.skills[0]!.stats.injected).toBe(1);
    expect(state.skills[0]!.stats.lastUsedAt).toBeGreaterThan(0);
    expect(state.stats.injectedTotal).toBe(1);

    // 反馈：有用 → 统计变化，下一次打分提高。
    state = await submitFeedback(
      harness.scope,
      WS,
      decision.id,
      skill.id,
      'useful',
    );
    expect(state.decisions[0]!.considered[0]!.feedback).toBe('useful');
    expect(state.skills[0]!.stats.useful).toBe(1);
    expect(state.stats.usefulTotal).toBe(1);

    await expect(
      submitFeedback(harness.scope, WS, decision.id, skill.id, 'useful'),
    ).rejects.toThrow('已提交过相同反馈');

    // 更改反馈：先回退旧计数再累加新反馈。
    state = await submitFeedback(
      harness.scope,
      WS,
      decision.id,
      skill.id,
      'useless',
    );
    expect(state.decisions[0]!.considered[0]!.feedback).toBe('useless');
    expect(state.skills[0]!.stats.useful).toBe(0);
    expect(state.skills[0]!.stats.useless).toBe(1);
    expect(state.stats.uselessTotal).toBe(1);

    // 再改回有用，下一次检索正反馈系数提高（0.15 → 0.10，总分 0.95）。
    await submitFeedback(harness.scope, WS, decision.id, skill.id, 'useful');
    const afterFeedback = await handleBeforeTurn(
      turnStart({ prompt: prompt2 }),
      harness.scope,
    );
    expect(afterFeedback[0]!.title).toContain('匹配度 0.95');

    // 非法反馈与无效目标报错。
    await expect(
      submitFeedback(harness.scope, WS, decision.id, skill.id, 'bad' as never),
    ).rejects.toThrow('useful、useless 或 mismatch');
    await expect(
      submitFeedback(harness.scope, WS, 'dec-missing', skill.id, 'useful'),
    ).rejects.toThrow('决策记录不存在');
  });

  it('话术反馈区分「不该匹配」与「内容不准」', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    let state = await getState(harness.scope, WS);
    state = await approveCandidate(harness.scope, WS, state.candidates[0]!.id);
    const skill = state.skills[0]!;
    const promptA = '帮我整理一下本周的周报';
    const promptB = '帮我整理周报';

    // 第一次注入并反馈「不该匹配」：不改变经验级统计与分数。
    let contexts = await handleBeforeTurn(
      turnStart({ prompt: promptA }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    state = await getState(harness.scope, WS);
    const originalDecisionId = state.decisions[0]!.id;
    const originalScore = state.decisions[0]!.considered[0]!.score;
    state = await submitFeedback(
      harness.scope,
      WS,
      originalDecisionId,
      skill.id,
      'mismatch',
    );
    expect(state.decisions[0]!.considered[0]!.feedback).toBe('mismatch');
    expect(state.skills[0]!.stats.useful).toBe(0);
    expect(state.skills[0]!.stats.useless).toBe(0);
    expect(state.stats.usefulTotal).toBe(0);
    expect(state.stats.uselessTotal).toBe(0);

    // 相同话术（标点差异）再次发送：直接屏蔽，不调用语义复核、不改分数。
    const modelCalls = harness.modelInputs.length;
    contexts = await handleBeforeTurn(
      turnStart({ prompt: `${promptA}！` }),
      harness.scope,
    );
    expect(contexts).toEqual([]);
    expect(harness.modelInputs).toHaveLength(modelCalls);
    state = await getState(harness.scope, WS);
    const blockedDecision = state.decisions[0]!;
    expect(blockedDecision.decision).toBe('none');
    expect(blockedDecision.summary).toContain('不该匹配');
    const blockedRow = blockedDecision.considered[0]!;
    expect(blockedRow.score).toBe(originalScore);
    expect(blockedRow.passed).toBe(true);
    expect(blockedRow.injected).toBe(false);
    expect(blockedRow.reasons.at(-1)).toContain('不该匹配');
    expect(state.skills[0]!.stats.useful).toBe(0);
    expect(state.skills[0]!.stats.useless).toBe(0);

    // 其他话术仍然正常命中，分数未受影响。
    contexts = await handleBeforeTurn(
      turnStart({ prompt: promptB }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.title).toContain(
      `匹配度 ${originalScore.toFixed(2)}`,
    );

    // 改为「内容不准」：撤销话术屏蔽，转为经验级负反馈，标记待优化并暂停注入。
    const skillFile = join(
      skillDir(dataDir, 'learned-weekly-report'),
      'SKILL.md',
    );
    expect(existsSync(skillFile)).toBe(true);
    state = await submitFeedback(
      harness.scope,
      WS,
      originalDecisionId,
      skill.id,
      'useless',
    );
    expect(state.skills[0]!.stats.useful).toBe(0);
    expect(state.skills[0]!.stats.useless).toBe(1);
    expect(state.skills[0]!.needsOptimization).toBe(true);
    expect(state.stats.skillsEnabled).toBe(0);
    expect(existsSync(skillFile)).toBe(false);
    expect(
      state.decisions.find((item) => item.id === originalDecisionId)!
        .considered[0]!.feedback,
    ).toBe('useless');
    contexts = await handleBeforeTurn(
      turnStart({ prompt: promptA }),
      harness.scope,
    );
    expect(contexts).toEqual([]);

    // 改回「有用」且没有待审核修订时清除待优化并恢复注入与运行时技能。
    state = await submitFeedback(
      harness.scope,
      WS,
      originalDecisionId,
      skill.id,
      'useful',
    );
    expect(state.skills[0]!.stats.useful).toBe(1);
    expect(state.skills[0]!.stats.useless).toBe(0);
    expect(state.skills[0]!.needsOptimization).toBe(false);
    expect(existsSync(skillFile)).toBe(true);
    contexts = await handleBeforeTurn(
      turnStart({ prompt: promptA }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.title).toContain('匹配度 0.95');
  });

  it('停用、重新启用与删除经验会同步技能目录与检索结果', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    let state = await getState(harness.scope, WS);
    const candidateId = state.candidates[0]!.id;
    state = await approveCandidate(harness.scope, WS, candidateId);
    const skillId = state.skills[0]!.id;
    const skillFile = join(
      skillDir(dataDir, 'learned-weekly-report'),
      'SKILL.md',
    );
    harness.refreshes.length = 0;

    state = await toggleSkill(harness.scope, WS, skillId, false);
    expect(state.skills[0]!.enabled).toBe(false);
    expect(state.stats.skillsEnabled).toBe(0);
    expect(existsSync(skillFile)).toBe(false);
    expect(harness.refreshes).toEqual([WS]);

    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    state = await getState(harness.scope, WS);
    expect(state.decisions[0]!.decision).toBe('none');
    expect(state.decisions[0]!.summary).toBe(
      '没有已启用的经验，未注入任何经验',
    );

    state = await toggleSkill(harness.scope, WS, skillId, true);
    expect(state.skills[0]!.enabled).toBe(true);
    expect(existsSync(skillFile)).toBe(true);

    state = await deleteSkill(harness.scope, WS, skillId);
    expect(state.skills).toEqual([]);
    expect(existsSync(skillFile)).toBe(false);
    expect(harness.refreshes).toHaveLength(3);
    await expect(deleteSkill(harness.scope, WS, skillId)).rejects.toThrow(
      '经验不存在',
    );
  });

  it('删除候选时记录原因，之后可保留历史', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    let state = await getState(harness.scope, WS);
    const candidateId = state.candidates[0]!.id;

    state = await rejectCandidate(harness.scope, WS, candidateId, '信息太窄');
    expect(state.candidates[0]!.status).toBe('rejected');
    expect(state.candidates[0]!.rejectReason).toBe('信息太窄');
    expect(state.candidates[0]!.decidedAt).toBeGreaterThan(0);
    expect(state.stats.pendingCandidates).toBe(0);

    await expect(
      rejectCandidate(harness.scope, WS, candidateId),
    ).rejects.toThrow('已处理');
    await expect(
      approveCandidate(harness.scope, WS, 'cand-missing'),
    ).rejects.toThrow('候选不存在');
  });
});

describe('handleAfterTurn 的各类结果', () => {
  it('非 completed 回合、关闭自动提炼时直接跳过，不读轨迹也不调用模型', async () => {
    let traceCalls = 0;
    harness.setTrace(async () => {
      traceCalls += 1;
      return goodTrace;
    });
    await handleAfterTurn(turnEnd({ reason: 'failed' }), harness.scope);
    await handleAfterTurn(turnEnd({ reason: 'cancelled' }), harness.scope);
    harness.settings.set('distillLevel', 'off');
    await handleAfterTurn(turnEnd(), harness.scope);
    expect(traceCalls).toBe(0);
    expect(harness.modelInputs).toHaveLength(0);
    expect(loadCollections(dataDir)).toEqual([]);
    // 旧版手动模式与 autoDistill=false 同样迁移为关闭自动提炼。
    harness.settings.delete('distillLevel');
    harness.settings.set('distillMode', 'manual');
    await handleAfterTurn(turnEnd(), harness.scope);
    expect(traceCalls).toBe(0);
    expect(harness.modelInputs).toHaveLength(0);
    expect(loadCollections(dataDir)).toEqual([]);
    harness.settings.delete('distillMode');
    harness.settings.set('autoDistill', false);
    await handleAfterTurn(turnEnd(), harness.scope);
    expect(traceCalls).toBe(0);
    expect(harness.modelInputs).toHaveLength(0);
    expect(loadCollections(dataDir)).toEqual([]);
  });

  it('读取轨迹失败记录 trace-error', async () => {
    harness.setTrace(async () => {
      throw new Error('会话不存在');
    });
    await handleAfterTurn(turnEnd(), harness.scope);
    const records = loadCollections(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]!.outcome).toBe('trace-error');
    expect(records[0]!.detail).toContain('会话不存在');
    expect(harness.modelInputs).toHaveLength(0);
  });

  it('片段过短且无工具调用记录 too-short，有工具调用则继续提炼', async () => {
    harness.setTrace([{ role: 'user', blocks: [{ type: 'text', text: '你好' }] }]);
    await handleAfterTurn(turnEnd({ prompt: '你好' }), harness.scope);
    expect(loadCollections(dataDir)[0]!.outcome).toBe('too-short');
    expect(harness.modelInputs).toHaveLength(0);

    harness.setTrace([
      { role: 'user', blocks: [{ type: 'text', text: '查一下' }] },
      {
        role: 'assistant',
        blocks: [
          { type: 'tool', toolName: 'search', args: { q: '周报' }, result: '结果', status: 'done' },
        ],
      },
    ]);
    await handleAfterTurn(turnEnd({ prompt: '查一下' }), harness.scope);
    expect(harness.modelInputs).toHaveLength(1);
    const outcomes = loadCollections(dataDir).map((item) => item.outcome);
    expect(outcomes).toContain('candidate-created');
  });

  it('模型调用失败或输出无法解析记录 model-error', async () => {
    harness.setModel(async () => {
      throw new Error('模型超时');
    });
    await handleAfterTurn(turnEnd(), harness.scope);
    expect(loadCollections(dataDir)[0]!.outcome).toBe('model-error');
    expect(loadCollections(dataDir)[0]!.detail).toContain('模型超时');

    harness.setModel(async () => '我觉得这段对话有点意思');
    await handleAfterTurn(turnEnd(), harness.scope);
    const records = loadCollections(dataDir);
    expect(records[0]!.outcome).toBe('model-error');
    expect(records[0]!.detail).toContain('无法解析');
  });

  it('模型判定无经验时记录 no-experience', async () => {
    harness.setModel(async () =>
      JSON.stringify({ valuable: false, reason: '只是普通闲聊' }),
    );
    await handleAfterTurn(turnEnd(), harness.scope);
    const records = loadCollections(dataDir);
    expect(records[0]!.outcome).toBe('no-experience');
    expect(records[0]!.detail).toBe('只是普通闲聊');
    expect(loadCandidates(dataDir)).toEqual([]);
  });

  it('重复候选记录 duplicate，且提示词带上已有经验与待审核候选', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    await handleAfterTurn(turnEnd(), harness.scope);
    const records = loadCollections(dataDir);
    expect(records[0]!.outcome).toBe('duplicate');
    expect(records[0]!.detail).toContain('与待审核候选「周报整理流程」标题相同');
    expect(loadCandidates(dataDir)).toHaveLength(1);
    expect(harness.modelInputs[1]!.prompt).toContain('周报整理流程');
    expect(harness.modelInputs[1]!.prompt).toContain('触发词：');
    expect(harness.modelInputs[1]!.prompt).toContain('周报怎么写');

    // 审核通过后再提炼一次，应识别为与已有经验重复。
    const state = await getState(harness.scope, WS);
    await approveCandidate(harness.scope, WS, state.candidates[0]!.id);
    await handleAfterTurn(turnEnd(), harness.scope);
    const latest = loadCollections(dataDir)[0]!;
    expect(latest.outcome).toBe('duplicate');
    expect(latest.detail).toContain('与已有经验「周报整理流程」标题相同');
  });

  it('非法工作区直接忽略，不写日志也不抛错', async () => {
    await expect(
      handleAfterTurn(turnEnd({ workspaceId: '../evil' }), harness.scope),
    ).resolves.toBeUndefined();
    await expect(
      handleBeforeTurn(turnStart({ workspaceId: '../evil' }), harness.scope),
    ).resolves.toEqual([]);
    expect(loadCollections(dataDir)).toEqual([]);
  });

  it('自动提炼时保留用户明确说出的对象名 / 别名作为触发词与检索词', async () => {
    const request = '帮我打开titanflow';
    harness.setModel(async () =>
      JSON.stringify({
        valuable: true,
        reason: '摸清了打开本地插件页面的完整步骤',
        skill: {
          title: '打开本地插件页面',
          description: '按多种命名格式探测插件 id 并打开页面',
          slug: 'open-local-plugin-page',
          tags: ['插件', '页面'],
          triggers: ['打开插件', '插件页面'],
          searchHints: ['帮我打开这个插件页面', '打开本地插件界面'],
          body: '## 适用场景\n打开本地插件页面。',
          confidence: 0.82,
          evidence: '用户要求打开 titanflow，助手探测命名格式后打开页面',
        },
      }),
    );
    harness.setTrace([
      { role: 'user', blocks: [{ type: 'text', text: request }] },
      {
        role: 'assistant',
        blocks: [
          { type: 'text', text: '已按 titan-flow 打开插件页面，并确认标签已激活。' },
        ],
      },
    ]);
    await handleAfterTurn(
      turnEnd({ sessionId: 'session-explicit-name', prompt: request }),
      harness.scope,
    );
    const candidates = loadCandidates(dataDir);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.triggers).toContain('titanflow');
    expect(candidates[0]!.searchHints).toContain('titanflow');
  });
});

describe('handleBeforeTurn 的阈值与上限决策', () => {
  it('阈值可拦截低分经验，每轮上限控制注入条数', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    const state = await getState(harness.scope, WS);
    await approveCandidate(harness.scope, WS, state.candidates[0]!.id);

    // 阈值设置会钳制到上限 0.95，高于 0.93 的命中分。
    harness.settings.set('threshold', 0.99);
    let contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    let latest = loadDecisions(dataDir)[0]!;
    expect(latest.decision).toBe('none');
    expect(latest.summary).toBe('最高分 0.93 低于阈值 0.95，未注入');
    expect(latest.considered[0]!.passed).toBe(false);
    expect(latest.considered[0]!.reasons.at(-1)).toContain('< 阈值 0.95');

    harness.settings.set('threshold', 0.35);
    contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    latest = loadDecisions(dataDir)[0]!;
    expect(latest.decision).toBe('injected');
    expect(latest.considered[0]!.injected).toBe(true);
  });

  it('注入正文按 maxChars 截断', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    const state = await getState(harness.scope, WS);
    await approveCandidate(harness.scope, WS, state.candidates[0]!.id);
    harness.settings.set('maxChars', 300);
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.content.split('\n\n---\n检索依据：')[0]!.length).toBeLessThanOrEqual(300);
    expect(contexts[0]!.content).toContain('检索依据：');
  });
});

describe('会话前语义复核门控', () => {
  it('语义复核判为不适用时不注入，也不累计命中统计', async () => {
    const { skillId } = await seedApprovedSkill();
    harness.modelInputs.length = 0;
    harness.setModel(async (input) => {
      expect(input.system).toContain('相关性复核员');
      return JSON.stringify(
        extractSemanticIds(input).map((id) => ({
          id,
          relevant: false,
          reason: '用户只是询问命令用法，不是执行周报整理流程',
        })),
      );
    });

    const contexts = await handleBeforeTurn(
      turnStart({ prompt: '帮我整理一下本周的周报' }),
      harness.scope,
    );
    expect(contexts).toEqual([]);
    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.prompt).toContain('帮我整理一下本周的周报');
    expect(harness.modelInputs[0]!.prompt).toContain(skillId);

    const state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    expect(decision.decision).toBe('none');
    expect(decision.summary).toBe(
      '本地命中 1 条，语义复核均不适用，未注入任何经验（阈值 0.55）',
    );
    expect(decision.injectedChars).toBe(0);
    const row = decision.considered[0]!;
    expect(row.passed).toBe(true);
    expect(row.injected).toBe(false);
    expect(row.reasons).toHaveLength(5);
    expect(row.reasons.at(-1)).toContain('语义复核：不适用');
    expect(row.reasons.at(-1)).toContain('未注入本轮上下文');
    expect(row.reasons.some((reason) => reason.includes('且在每轮上限内'))).toBe(false);
    const skill = state.skills.find((item) => item.id === skillId)!;
    expect(skill.stats.matched).toBe(0);
    expect(skill.stats.injected).toBe(0);
    expect(skill.stats.lastUsedAt).toBeUndefined();
    expect(state.stats.injectedTotal).toBe(0);
  });

  it('多个本地候选合并为一次语义复核，部分通过时只注入通过项', async () => {
    const first = await seedApprovedSkill();
    const second: LearnedSkill = {
      id: 'skill-second',
      name: 'learned-weekly-risk',
      title: '周报风险汇总流程',
      description: '整理本周周报时先汇总各项目风险',
      tags: ['周报'],
      triggers: ['周报'],
      searchHints: ['按项目汇总周报'],
      body: '## 风险先列\n先列风险再写进展。',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      sourceSessionId: 'session-2',
      sourcePrompt: '',
      enabled: true,
      matchMode: 'inherit',
      needsOptimization: false,
      version: 1,
      stats: { matched: 0, injected: 0, useful: 0, useless: 0 },
    };
    withLibraryTx(dataDir, (store) => {
      store.insertSkill(second);
    });
    harness.modelInputs.length = 0;
    harness.setModel(async (input) =>
      JSON.stringify(
        extractSemanticIds(input).map((id) =>
          id === first.skillId
            ? { id, relevant: true, reason: '整理周报目标一致' }
            : { id, relevant: false, reason: '只是共享关键词，任务目标不同' },
        ),
      ),
    );

    const contexts = await handleBeforeTurn(
      turnStart({ prompt: '帮我整理一下本周的周报' }),
      harness.scope,
    );
    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.prompt).toContain('候选 1');
    expect(harness.modelInputs[0]!.prompt).toContain('候选 2');
    expect(harness.modelInputs[0]!.prompt).toContain(first.skillId);
    expect(harness.modelInputs[0]!.prompt).toContain('skill-second');
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.source).toBe(first.name);
    expect(contexts[0]!.content).toContain('语义复核：适用');

    const state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    expect(decision.decision).toBe('injected');
    expect(decision.summary).toBe(
      '本地命中 2 条，语义复核通过 1 条并注入（阈值 0.55）',
    );
    expect(decision.considered).toHaveLength(2);
    const passedRow = decision.considered.find(
      (row) => row.skillId === first.skillId,
    )!;
    expect(passedRow.injected).toBe(true);
    expect(passedRow.reasons.at(-2)).toContain('语义复核：适用');
    expect(passedRow.reasons.at(-1)).toContain('注入本轮上下文');
    const rejectedRow = decision.considered.find(
      (row) => row.skillId === 'skill-second',
    )!;
    expect(rejectedRow.passed).toBe(true);
    expect(rejectedRow.injected).toBe(false);
    expect(rejectedRow.reasons.at(-1)).toContain('语义复核：不适用');
    expect(
      state.skills.find((item) => item.id === first.skillId)!.stats.matched,
    ).toBe(1);
    expect(
      state.skills.find((item) => item.id === 'skill-second')!.stats.matched,
    ).toBe(0);
  });

  it('语义复核调用失败或输出无法解析时保守不注入，并记录失败依据', async () => {
    const { skillId } = await seedApprovedSkill();
    harness.modelInputs.length = 0;
    harness.setModel(async () => {
      throw new Error('语义模型超时');
    });

    let contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    let state = await getState(harness.scope, WS);
    let decision = state.decisions[0]!;
    expect(decision.decision).toBe('none');
    expect(decision.summary).toBe(
      '本地命中 1 条，但语义复核失败，未注入任何经验（阈值 0.55）',
    );
    let row = decision.considered[0]!;
    expect(row.passed).toBe(true);
    expect(row.injected).toBe(false);
    expect(row.reasons.at(-1)).toContain('语义复核失败');
    expect(row.reasons.at(-1)).toContain('语义模型超时');
    expect(
      state.skills.find((item) => item.id === skillId)!.stats.matched,
    ).toBe(0);

    harness.setModel(async () => '不是 JSON');
    contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    state = await getState(harness.scope, WS);
    decision = state.decisions[0]!;
    expect(decision.summary).toBe(
      '本地命中 1 条，但语义复核失败，未注入任何经验（阈值 0.55）',
    );
    row = decision.considered[0]!;
    expect(row.injected).toBe(false);
    expect(row.reasons.at(-1)).toContain('语义复核失败');
    expect(row.reasons.at(-1)).toContain('无法解析');
  });

  it('关闭语义复核时不调用模型，按本地结果直接注入', async () => {
    const { skillId } = await seedApprovedSkill();
    harness.settings.set('semanticGate', false);
    harness.modelInputs.length = 0;

    const contexts = await handleBeforeTurn(
      turnStart({ prompt: '帮我整理一下本周的周报' }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(harness.modelInputs).toHaveLength(0);
    const state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    expect(decision.summary).toBe('命中 1 条并注入（阈值 0.55）');
    expect(decision.considered[0]!.reasons).toHaveLength(5);
    expect(decision.considered[0]!.reasons[4]).toContain('注入本轮上下文');
    expect(
      decision.considered[0]!.reasons.some((reason) =>
        reason.startsWith('语义复核'),
      ),
    ).toBe(false);
    expect(
      state.skills.find((item) => item.id === skillId)!.stats.matched,
    ).toBe(1);
  });

  it('本地没有候选过线时不调用语义复核模型', async () => {
    harness.modelInputs.length = 0;
    await handleBeforeTurn(turnStart(), harness.scope);
    expect(harness.modelInputs).toHaveLength(0);

    const { skillId } = await seedApprovedSkill();
    harness.settings.set('threshold', 0.99);
    harness.modelInputs.length = 0;
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    expect(harness.modelInputs).toHaveLength(0);
    const state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    expect(decision.decision).toBe('none');
    expect(decision.summary).toBe('最高分 0.93 低于阈值 0.95，未注入');
    expect(decision.considered[0]!.reasons.at(-1)).toContain('< 阈值 0.95');
    expect(
      decision.considered[0]!.reasons.some((reason) =>
        reason.startsWith('语义复核'),
      ),
    ).toBe(false);
    expect(
      state.skills.find((item) => item.id === skillId)!.stats.matched,
    ).toBe(0);
  });
});

describe('reconcileLibrary', () => {
  it('按经验库重写启用技能并清理残留目录', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    const state = await getState(harness.scope, WS);
    await approveCandidate(harness.scope, WS, state.candidates[0]!.id);
    const skill = loadLibrary(dataDir)[0]!;
    const file = join(skillDir(dataDir, skill.name), 'SKILL.md');

    // 模拟磁盘上文件丢失，同时对账重建。
    rmSync(skillDir(dataDir, skill.name), { recursive: true, force: true });
    expect(existsSync(file)).toBe(false);
    reconcileLibrary(harness.scope);
    expect(existsSync(file)).toBe(true);

    // 停用后对账应移除文件。
    saveLibrary(dataDir, [{ ...skill, enabled: false }]);
    reconcileLibrary(harness.scope);
    expect(existsSync(file)).toBe(false);

    // 非法工作区与空 dataDir 的处理。
    expect(() => reconcileLibrary(harness.scope)).not.toThrow();
    expect(() =>
      reconcileLibrary({ ...harness.scope, dataDir: '' }),
    ).toThrow('插件数据目录不可用');
    expect(existsSync(join(dataDir, 'library.db'))).toBe(true);
    expect(existsSync(join(dataDir, 'skills'))).toBe(true);
  });
});

describe('整会话提炼', () => {
  const multiTurnTrace: PluginTraceMessage[] = [
    { role: 'user', blocks: [{ type: 'text', text: '帮我把这周的周报整理一下' }] },
    { role: 'assistant', blocks: [{ type: 'text', text: '好的，我按日期列一下。' }] },
    { role: 'user', blocks: [{ type: 'text', text: '不对，不要按日期，要按项目汇总，而且风险要放在最前面' }] },
    {
      role: 'assistant',
      blocks: [
        { type: 'text', text: '明白，已按项目汇总，并把风险放在最前面。' },
      ],
    },
    { role: 'user', blocks: [{ type: 'text', text: '以后周报都按这个格式' }] },
  ];

  it('listSessions 归一化、过滤并按最近更新倒序，最多 60 条', async () => {
    const items: PluginSessionSummary[] = [
      {
        sessionId: 's-old',
        title: '  旧会话  ',
        createdAt: 100,
        updatedAt: 200,
        messageCount: 4,
      },
      {
        sessionId: 's-new',
        title: '',
        createdAt: 300,
        updatedAt: 500,
        messageCount: 12.8,
      },
    ];
    items[1]!.updatedAt = 2000;
    for (let index = 0; index < 70; index += 1) {
      items.push({
        sessionId: `s-${index}`,
        title: `会话 ${index}`,
        createdAt: 1,
        updatedAt: 1000 + index,
        messageCount: 1,
      });
    }
    harness.setSessions(items);
    const list = await listSessions(harness.scope, WS);
    expect(list).toHaveLength(60);
    expect(list[0]!.sessionId).toBe('s-new');
    expect(list[0]!.title).toBe('未命名会话');
    expect(list[0]!.messageCount).toBe(12);
    expect(list.some((item) => item.sessionId === 's-old')).toBe(false);
  });

  it('成功从整会话生成候选，提示词包含整会话模式与严格标准', async () => {
    harness.setTrace(multiTurnTrace);
    const result = await distillSession(harness.scope, WS, 'session-multi');
    expect(result.outcome).toBe('candidate-created');
    expect(result.candidateTitle).toBe('周报整理流程');
    expect(result.state.candidates).toHaveLength(1);
    const candidate = result.state.candidates[0]!;
    expect(candidate.sessionId).toBe('session-multi');
    expect(candidate.prompt).toContain('帮我把这周的周报整理一下');

    expect(harness.pageCalls).toEqual([
      {
        workspaceId: WS,
        sessionId: 'session-multi',
        options: { maxMessages: 200 },
      },
    ]);
    expect(harness.messageOptions).toEqual([]);
    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.system).toContain('整会话提炼模式');
    expect(harness.modelInputs[0]!.system).toContain('收录标准·严格');
    expect(harness.modelInputs[0]!.prompt).toContain('完整会话片段');
    expect(harness.modelInputs[0]!.prompt).toContain('风险要放在最前面');

    const records = loadCollections(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]!.origin).toBe('session');
    expect(records[0]!.sessionId).toBe('session-multi');
    expect(records[0]!.outcome).toBe('candidate-created');
    expect(records[0]!.detail).toContain('整会话提炼：提炼出候选「周报整理流程」');

    // 重复提炼同一会话会被查重，且不再重复调用模型。
    const again = await distillSession(harness.scope, WS, 'session-multi');
    expect(again.outcome).toBe('duplicate');
    expect(again.detail).toContain('来自同一会话');
    expect(again.state.candidates).toHaveLength(1);
    expect(harness.modelInputs).toHaveLength(1);
    expect(loadCollections(dataDir)[0]!.origin).toBe('session');
    expect(loadCollections(dataDir)[0]!.outcome).toBe('duplicate');

    // 忽略该候选后，同一会话可以重新提炼。
    await rejectCandidate(harness.scope, WS, again.state.candidates[0]!.id);
    const retried = await distillSession(harness.scope, WS, 'session-multi');
    expect(retried.outcome).toBe('candidate-created');
    expect(harness.modelInputs).toHaveLength(2);
  });

  it('严格档位设置会传进整会话提示词', async () => {
    harness.setTrace(multiTurnTrace);
    harness.settings.set('distillLevel', 'loose');
    await distillSession(harness.scope, WS, 'session-multi');
    expect(harness.modelInputs[0]!.system).toContain('收录标准·宽松');
    expect(harness.modelInputs[0]!.system).not.toContain('收录标准·严格');
  });

  it('关闭自动提炼时整会话提炼仍可提炼并生成候选，提示词按严格标准', async () => {
    harness.setTrace(multiTurnTrace);
    harness.settings.set('distillLevel', 'off');
    const result = await distillSession(harness.scope, WS, 'session-multi');
    expect(result.outcome).toBe('candidate-created');
    expect(result.candidateTitle).toBe('周报整理流程');
    expect(result.state.candidates).toHaveLength(1);
    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.system).toContain('收录标准·严格');
    expect(harness.modelInputs[0]!.system).not.toContain('收录标准·宽松');
    expect(loadCollections(dataDir)[0]!.origin).toBe('session');
  });

  it('长会话跨页读取完整历史，分块摘要后生成候选并保留较早用户信息', async () => {
    const longTrace: PluginTraceMessage[] = [
      {
        role: 'user',
        blocks: [
          {
            type: 'text',
            text: '帮我打开titanflow，并记住以后都叫它 titan-flow',
          },
        ],
      },
    ];
    for (let index = 0; index < 650; index += 1) {
      const role = index % 2 === 0 ? 'assistant' : 'user';
      longTrace.push({
        role,
        blocks: [
          {
            type: 'text',
            text:
              `第 ${index} 条对话：` +
              (role === 'user'
                ? '继续按 titan-flow 部署流程检查'
                : '已按 titan-flow 流程检查并记录结果') +
              ` ${'细节内容'.repeat(20)}`,
          },
        ],
      });
    }
    longTrace.push({
      role: 'assistant',
      blocks: [
        {
          type: 'text',
          text: '最终结论：titan-flow 需要先执行 ws plugin activate 再打开页面。',
        },
      ],
    });
    harness.setTrace(longTrace);
    const chunkInputs: PluginModelCompleteInput[] = [];
    const mergeInputs: PluginModelCompleteInput[] = [];
    harness.setModel(async (input) => {
      if (input.system?.includes('会话片段整理员')) {
        chunkInputs.push(input);
        return `片段 ${chunkInputs.length} 摘要：保留 titan-flow 与关键步骤/报错`;
      }
      if (input.system?.includes('会话纪要压缩助手')) {
        mergeInputs.push(input);
        return '压缩后的整会话摘要';
      }
      return SKILL_RESPONSE;
    });

    const result = await distillSession(harness.scope, WS, 'session-long');
    expect(result.outcome).toBe('candidate-created');
    expect(harness.pageCalls).toHaveLength(Math.ceil(longTrace.length / 200));
    expect(harness.pageCalls[0]?.options?.maxMessages).toBe(200);
    expect(harness.pageCalls.at(-1)?.options?.cursor).toBeTruthy();
    expect(harness.messageOptions).toEqual([]);
    expect(harness.messageCalls.at(-1)).toEqual({
      workspaceId: WS,
      sessionId: 'session-long',
    });

    expect(chunkInputs.length).toBeGreaterThan(1);
    expect(chunkInputs[0]!.prompt).toContain('titanflow');
    expect(chunkInputs[0]!.prompt).toContain('titan-flow');
    expect(chunkInputs.at(-1)!.prompt).toContain('最终结论');
    expect(mergeInputs).toHaveLength(0);
    expect(harness.modelInputs).toHaveLength(chunkInputs.length + 1);

    const finalInput = harness.modelInputs.at(-1)!;
    expect(finalInput.system).toContain('整会话提炼模式');
    expect(finalInput.prompt).toContain('整会话分段摘要');
    expect(finalInput.prompt).not.toContain('完整会话片段');
    expect(finalInput.prompt).toContain('片段 1 摘要');
    expect(finalInput.prompt).toContain(`片段 ${chunkInputs.length} 摘要`);

    const candidate = result.state.candidates[0]!;
    expect(candidate.prompt).toContain('帮我打开titanflow');
    expect(
      candidate.triggers.some((trigger) =>
        trigger.toLowerCase().replace(/[-_]/g, '').includes('titanflow'),
      ),
    ).toBe(true);
    expect(
      candidate.searchHints.some((hint) =>
        hint.toLowerCase().replace(/[-_]/g, '').includes('titanflow'),
      ),
    ).toBe(true);
  });

  it('分块摘要总长超预算时先分组压缩合并，再进入最终提炼', async () => {
    const hugeTrace: PluginTraceMessage[] = Array.from(
      { length: 10 },
      (_, index) => ({
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        blocks: [
          {
            type: 'text' as const,
            text: `第 ${index} 段：${'titan-flow 流程细节 '.repeat(1100)}`,
          },
        ],
      }),
    );
    harness.setTrace(hugeTrace);
    const chunkInputs: PluginModelCompleteInput[] = [];
    const mergeInputs: PluginModelCompleteInput[] = [];
    harness.setModel(async (input) => {
      if (input.system?.includes('会话片段整理员')) {
        chunkInputs.push(input);
        return '摘'.repeat(2000);
      }
      if (input.system?.includes('会话纪要压缩助手')) {
        mergeInputs.push(input);
        return `合并要点${mergeInputs.length}：${'合'.repeat(500)}`;
      }
      return SKILL_RESPONSE;
    });

    const result = await distillSession(harness.scope, WS, 'session-huge');
    expect(result.outcome).toBe('candidate-created');
    expect(chunkInputs).toHaveLength(10);
    expect(mergeInputs).toHaveLength(2);
    expect(harness.modelInputs).toHaveLength(13);
    const finalInput = harness.modelInputs.at(-1)!;
    expect(finalInput.system).toContain('整会话提炼模式');
    expect(finalInput.prompt).toContain('整会话分段摘要');
    expect(finalInput.prompt).toContain('合并要点1');
    expect(finalInput.prompt).toContain('合并要点2');
    expect(finalInput.prompt).not.toContain('摘'.repeat(100));
  });

  it('分块摘要模型失败时记录 model-error，不生成候选也不调用最终提炼', async () => {
    harness.setTrace([
      {
        role: 'user',
        blocks: [{ type: 'text', text: `长内容 ${'长内容'.repeat(5000)}` }],
      },
      {
        role: 'assistant',
        blocks: [{ type: 'text', text: `长回答 ${'长内容'.repeat(5000)}` }],
      },
    ]);
    harness.setModel(async (input) => {
      if (input.system?.includes('会话片段整理员')) {
        throw new Error('摘要超时');
      }
      return SKILL_RESPONSE;
    });

    const result = await distillSession(harness.scope, WS, 'session-long-fail');
    expect(result.outcome).toBe('model-error');
    expect(result.detail).toContain('分段摘要失败（片段 1/2）');
    expect(result.detail).toContain('摘要超时');
    expect(result.state.candidates).toHaveLength(0);
    expect(harness.modelInputs).toHaveLength(1);
    const records = loadCollections(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]!.outcome).toBe('model-error');
  });

  it('无价值、过短、空会话、读取失败与模型失败都写入整会话收集记录', async () => {
    harness.setModel(async () =>
      JSON.stringify({ valuable: false, reason: '只是普通闲聊' }),
    );
    let result = await distillSession(harness.scope, WS, 'session-none');
    expect(result.outcome).toBe('no-experience');
    expect(result.state.collections[0]!.origin).toBe('session');

    harness.setTrace([{ role: 'user', blocks: [{ type: 'text', text: '你好' }] }]);
    result = await distillSession(harness.scope, WS, 'session-short');
    expect(result.outcome).toBe('too-short');
    expect(loadCollections(dataDir)[0]!.origin).toBe('session');

    harness.setTrace([]);
    result = await distillSession(harness.scope, WS, 'session-empty');
    expect(result.outcome).toBe('trace-error');
    expect(result.detail).toContain('没有可读取的消息');

    harness.setTrace(async () => {
      throw new Error('会话文件损坏');
    });
    result = await distillSession(harness.scope, WS, 'session-broken');
    expect(result.outcome).toBe('trace-error');
    expect(result.detail).toContain('会话文件损坏');

    harness.setTrace(multiTurnTrace);
    harness.setModel(async () => {
      throw new Error('模型超时');
    });
    result = await distillSession(harness.scope, WS, 'session-timeout');
    expect(result.outcome).toBe('model-error');
    expect(result.detail).toContain('模型超时');
    expect(loadCollections(dataDir)[0]!.origin).toBe('session');

    await expect(
      distillSession(harness.scope, WS, '../evil'),
    ).rejects.toThrow('非法的会话 id');
  });

  it('助手提炼返回紧凑候选结果，并过滤本次命令自身的调用记录', async () => {
    const agentTrace: PluginTraceMessage[] = [
      ...multiTurnTrace,
      { role: 'user', blocks: [{ type: 'text', text: '把上述内容整理成一个技能' }] },
      {
        role: 'assistant',
        blocks: [
          { type: 'text', text: '好的，我来提炼。' },
          {
            type: 'tool',
            toolName: 'bash',
            args: {
              argv: [
                'ws',
                'autonomous-learning/autonomous-learning',
                'distillCurrentSession',
                'autonomous://',
              ],
            },
            result: '',
            status: 'interrupted',
          },
        ],
      },
    ];
    harness.setTrace(agentTrace);
    const result = await distillSessionForAgent(
      harness.scope,
      WS,
      'session-agent',
    );
    expect(result.outcome).toBe('candidate-created');
    expect(result.needsReview).toBe(true);
    expect(result.candidateTitle).toBe('周报整理流程');
    expect(result.candidateId).toBeTruthy();
    expect('state' in result).toBe(false);
    expect(harness.modelInputs[0]!.prompt).toContain('风险要放在最前面');
    expect(harness.modelInputs[0]!.prompt).not.toContain('distillCurrentSession');
    expect(harness.modelInputs[0]!.prompt).not.toContain(
      'autonomous-learning/autonomous-learning',
    );
    const records = loadCollections(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]!.origin).toBe('session');
    expect(records[0]!.outcome).toBe('candidate-created');
  });

  it('助手提炼后跳过本回合自动提炼，下一回合恢复正常', async () => {
    harness.setTrace(multiTurnTrace);
    const result = await distillSessionForAgent(
      harness.scope,
      WS,
      'session-agent-skip',
    );
    expect(result.outcome).toBe('candidate-created');
    expect(harness.modelInputs).toHaveLength(1);

    await handleAfterTurn(
      turnEnd({
        sessionId: 'session-agent-skip',
        prompt: '把上述内容整理成一个技能',
      }),
      harness.scope,
    );
    expect(harness.modelInputs).toHaveLength(1);
    expect(loadCollections(dataDir)).toHaveLength(1);

    const nextPrompt = '以后周报都按这个格式';
    harness.setTrace([
      ...multiTurnTrace,
      {
        role: 'assistant',
        blocks: [
          {
            type: 'text',
            text: '好的，以后周报都按项目汇总进展，并把风险放在最前面，按统一模板输出。',
          },
        ],
      },
    ]);
    await handleBeforeTurn(
      turnStart({ sessionId: 'session-agent-skip', prompt: nextPrompt }),
      harness.scope,
    );
    await handleAfterTurn(
      turnEnd({ sessionId: 'session-agent-skip', prompt: nextPrompt }),
      harness.scope,
    );
    expect(harness.modelInputs).toHaveLength(2);
    expect(loadCollections(dataDir)).toHaveLength(2);
  });

  it('助手提炼抛错时同样跳过本回合自动提炼，避免把提炼请求写成经验', async () => {
    harness.setTrace(multiTurnTrace);
    await expect(
      distillSessionForAgent(harness.scope, WS, 'bad session!'),
    ).rejects.toThrow('缺少或非法的会话 id');

    await handleAfterTurn(
      turnEnd({
        sessionId: 'bad session!',
        prompt: '把上述内容整理成一个技能',
      }),
      harness.scope,
    );
    expect(harness.modelInputs).toHaveLength(0);
    expect(loadCollections(dataDir)).toHaveLength(0);
  });

  it('自动提炼遇到本回合的整会话提炼命令调用时跳过，不生成元经验', async () => {
    const requestPrompt = '把上面的内容沉淀成经验';
    const trace: PluginTraceMessage[] = [
      { role: 'user', blocks: [{ type: 'text', text: requestPrompt }] },
      {
        role: 'assistant',
        blocks: [
          { type: 'text', text: '好的，我来提炼。' },
          {
            type: 'tool',
            toolName: 'bash',
            args: {
              argv: [
                'ws',
                'autonomous-learning/autonomous-learning',
                'distillCurrentSession',
                'autonomous://',
              ],
            },
            result: '缺少或非法的会话 id',
            status: 'error',
          },
        ],
      },
    ];
    harness.setTrace(trace);
    await handleAfterTurn(
      turnEnd({
        sessionId: 'session-tool-call-only',
        prompt: requestPrompt,
      }),
      harness.scope,
    );
    expect(harness.modelInputs).toHaveLength(0);
    expect(loadCollections(dataDir)).toHaveLength(0);
  });

  it('单回合提炼提示词禁止把沉淀请求与经验管理命令调用写成经验', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    const input = harness.modelInputs[0]!;
    expect(input.system).toContain('不要把这条提炼请求、命令调用过程或回退方式写成经验步骤');
  });

  it('distillCurrentSession 命令从工具来源读取当前会话并仅对助手开放', async () => {
    const command =
      workstudio.commands['autonomous-learning.distillCurrentSession'];
    expect(command.expose).toEqual({ agent: true });
    expect(workstudio.commands['autonomous-learning.distillSession'].expose).toEqual({
      agent: false,
    });
    await workstudio.lifecycle?.activate?.(harness.scope);
    try {
      harness.setTrace(multiTurnTrace);
      const result = await command.run(
        { ref: 'autonomous://' },
        {
          origin: {
            type: 'tool',
            workspaceId: WS,
            sessionId: 'session-command',
          },
        } as PluginContext,
      );
      expect(result).toMatchObject({
        outcome: 'candidate-created',
        candidateTitle: '周报整理流程',
        needsReview: true,
      });
      expect(harness.messageCalls.at(-1)).toEqual({
        workspaceId: WS,
        sessionId: 'session-command',
      });
      expect(() =>
        command.run(
          { ref: 'autonomous://' },
          { origin: { type: 'view', workspaceId: WS } } as PluginContext,
        ),
      ).toThrow('该命令只能在助手对话中调用');
    } finally {
      await workstudio.lifecycle?.deactivate?.(harness.scope);
    }
  });
});

describe('手动编辑候选与经验', () => {
  it('手动创建自定义经验候选，不写入生成记录，批准后加入经验库并生成技能文件', async () => {
    let state = await createCustomCandidate(harness.scope, WS, {
      title: '  自定义周报口径  ',
      description: '  每周按项目汇总并前置风险  ',
      triggers: ['周报', '自定义周报', '周报', '  '],
      searchHints: ['怎么写周报', 'weekly report', '怎么写周报'],
      tags: ['汇报', '周报', '汇报'],
      body: '## 步骤\n1. 先列风险\n2. 再列进展',
    });
    const candidate = state.candidates[0]!;
    expect(candidate.type).toBe('new');
    expect(candidate.status).toBe('pending');
    expect(candidate.sessionId).toBe('');
    expect(candidate.prompt).toBe('用户自定义创建');
    expect(candidate.confidence).toBe(1);
    expect(candidate.evidence).toBe('');
    expect(candidate.title).toBe('自定义周报口径');
    expect(candidate.description).toBe('每周按项目汇总并前置风险');
    expect(candidate.triggers).toEqual(['周报', '自定义周报']);
    expect(candidate.searchHints).toEqual(['怎么写周报', 'weekly report']);
    expect(candidate.tags).toEqual(['汇报', '周报']);
    expect(candidate.slug).toMatch(/^exp-[0-9a-f]+$/);
    expect(state.stats.pendingCandidates).toBe(1);
    expect(state.collections).toHaveLength(0);
    expect(state.stats.collectionsTotal).toBe(0);

    // 自定义候选同样可以手动编辑，再批准进入经验库。
    state = await updateCandidate(harness.scope, WS, candidate.id, {
      title: '自定义周报口径（修订）',
      description: candidate.description,
      triggers: candidate.triggers,
      searchHints: candidate.searchHints,
      tags: candidate.tags,
      body: '## 步骤\n1. 先列风险\n2. 再列进展\n3. 最后写下周计划',
    });
    expect(state.candidates[0]!.title).toBe('自定义周报口径（修订）');

    state = await approveCandidate(harness.scope, WS, candidate.id);
    const skill = state.skills[0]!;
    expect(skill.title).toBe('自定义周报口径（修订）');
    expect(skill.name).toMatch(/^learned-exp-[0-9a-f]{6}$/);
    expect(skill.sourceSessionId).toBe('');
    expect(skill.sourcePrompt).toBe('用户自定义创建');
    expect(skill.body).toContain('最后写下周计划');
    expect(
      readFileSync(join(skillDir(dataDir, skill.name), 'SKILL.md'), 'utf8'),
    ).toContain('最后写下周计划');

    await expect(
      createCustomCandidate(harness.scope, WS, {
        title: '   ',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('标题不能为空');
    await expect(
      createCustomCandidate(harness.scope, WS, {
        title: '标题',
        description: '',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('描述不能为空');
    await expect(
      createCustomCandidate(harness.scope, WS, {
        title: '标题',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '  ',
      }),
    ).rejects.toThrow('正文不能为空');
    await expect(
      createCustomCandidate(harness.scope, 'bad id', {
        title: '标题',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('非法的工作区标识');
    expect(workstudio.commands['autonomous-learning.createCandidate'].expose).toEqual({
      agent: false,
    });
  });

  it('编辑候选内容后批准，经验沿用修改后的标题、触发词与正文', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    let state = await getState(harness.scope, WS);
    const candidateId = state.candidates[0]!.id;

    state = await updateCandidate(harness.scope, WS, candidateId, {
      title: '  按项目汇总周报  ',
      description: '  每周整理周报时先按项目分组，并前置风险  ',
      triggers: ['周报', '项目周报', '周报', '  月度总结 '],
      searchHints: ['怎么整理周报', 'weekly report', '怎么整理周报', '  '],
      tags: ['汇报', '周报', '汇报'],
      body: '## 适用场景\n按项目汇总周报。\n\n## 步骤\n1. 先列风险；\n2. 再列进展。',
    });
    const edited = state.candidates[0]!;
    expect(edited.title).toBe('按项目汇总周报');
    expect(edited.description).toBe('每周整理周报时先按项目分组，并前置风险');
    expect(edited.triggers).toEqual(['周报', '项目周报', '月度总结']);
    expect(edited.searchHints).toEqual(['怎么整理周报', 'weekly report']);
    expect(edited.tags).toEqual(['汇报', '周报']);
    expect(edited.body).toContain('先列风险');

    state = await approveCandidate(harness.scope, WS, candidateId);
    const skill = state.skills[0]!;
    expect(skill.title).toBe('按项目汇总周报');
    expect(skill.triggers).toEqual(['周报', '项目周报', '月度总结']);
    expect(skill.searchHints).toEqual(['怎么整理周报', 'weekly report']);
    expect(skill.body).toContain('先列风险');
    expect(
      readFileSync(join(skillDir(dataDir, skill.name), 'SKILL.md'), 'utf8'),
    ).toContain('先列风险');

    await expect(
      updateCandidate(harness.scope, WS, candidateId, {
        title: '再改一次',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('已处理');

    await expect(
      updateCandidate(harness.scope, WS, candidateId, {
        title: '   ',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('标题不能为空');
    await expect(
      updateCandidate(harness.scope, WS, candidateId, {
        title: '标题',
        description: '',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('描述不能为空');
    await expect(
      updateCandidate(harness.scope, WS, candidateId, {
        title: '标题',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '  ',
      }),
    ).rejects.toThrow('正文不能为空');
  });


  it('编辑已启用经验会重写 SKILL.md 并刷新技能；停用状态只保存数据', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    let state = await getState(harness.scope, WS);
    state = await approveCandidate(
      harness.scope,
      WS,
      state.candidates[0]!.id,
    );
    const skillId = state.skills[0]!.id;
    const skillName = state.skills[0]!.name;
    const file = join(skillDir(dataDir, skillName), 'SKILL.md');
    harness.refreshes.length = 0;

    state = await updateSkill(harness.scope, WS, skillId, {
      title: '新版周报流程',
      description: '按项目汇总并先列风险',
      triggers: ['周报', '风险汇总'],
      searchHints: ['周报怎么写', '风险汇总模板'],
      tags: ['汇报'],
      body: '## 新版正文\n先风险后进展。',
    });
    expect(state.skills[0]!.title).toBe('新版周报流程');
    expect(state.skills[0]!.description).toBe('按项目汇总并先列风险');
    expect(state.skills[0]!.triggers).toEqual(['周报', '风险汇总']);
    expect(state.skills[0]!.searchHints).toEqual(['周报怎么写', '风险汇总模板']);
    expect(state.skills[0]!.body).toContain('先风险后进展');
    expect(readFileSync(file, 'utf8')).toContain('先风险后进展');
    expect(readFileSync(file, 'utf8')).toContain('按项目汇总并先列风险');
    expect(harness.refreshes).toEqual([WS]);

    // 停用后编辑：不写文件也不刷新技能。
    state = await toggleSkill(harness.scope, WS, skillId, false);
    expect(existsSync(file)).toBe(false);
    harness.refreshes.length = 0;
    state = await updateSkill(harness.scope, WS, skillId, {
      title: '停用期间修改',
      description: '重新启用后生效',
      triggers: ['周报'],
      searchHints: ['周报怎么写'],
      tags: [],
      body: '## 停用期间改的正文\n重新启用后写入。',
    });
    expect(state.skills[0]!.title).toBe('停用期间修改');
    expect(existsSync(file)).toBe(false);
    expect(harness.refreshes).toEqual([]);

    state = await toggleSkill(harness.scope, WS, skillId, true);
    expect(readFileSync(file, 'utf8')).toContain('重新启用后写入');

    // 修改后的触发词参与检索。
    harness.settings.set('threshold', 0.35);
    const contexts = await handleBeforeTurn(
      turnStart({ prompt: '帮我整理一下周报' }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.title).toContain('停用期间修改');

    await expect(
      updateSkill(harness.scope, WS, 'skill-missing', {
        title: '标题',
        description: '描述',
        triggers: [],
        searchHints: [],
        tags: [],
        body: '正文',
      }),
    ).rejects.toThrow('经验不存在');
  });
});


describe('SQLite 历史保留与分页', () => {
  it('getState 只返回最近记录，stats 与 getHistory 提供总数和更早历史', async () => {
    const decisions: RecallDecision[] = Array.from({ length: 130 }, (_, index) => ({
      id: `dec-${index}`,
      at: 10_000 + index,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: `历史请求 ${index}`,
      threshold: 0.35,
      considered: [
        {
          skillId: 'skill-x',
          name: 'learned-x',
          title: '历史经验',
          score: 0.8,
          passed: true,
          injected: index % 2 === 0,
          reasons: ['触发词命中'],
        },
      ],
      decision: index % 2 === 0 ? 'injected' : 'none',
      summary: '历史决策',
      injectedChars: 100,
    }));
    const collections: CollectionRecord[] = Array.from({ length: 120 }, (_, index) => ({
      id: `col-${index}`,
      at: 20_000 + index,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: `收集请求 ${index}`,
      outcome: 'no-experience',
      detail: '无需沉淀',
    }));
    const candidates: Candidate[] = [
      ...Array.from({ length: 2 }, (_, index) => ({
        id: `pending-${index}`,
        type: 'new' as const,
        status: 'pending' as const,
        createdAt: 30_000 + index,
        workspaceId: WS,
        sessionId: SESSION,
        prompt: '待审核',
        title: `待审核 ${index}`,
        description: '描述',
        slug: 'pending',
        tags: [],
        triggers: [],
        searchHints: [],
        body: '正文',
        confidence: 0.8,
        evidence: '',
      })),
      ...Array.from({ length: 60 }, (_, index) => ({
        id: `processed-${index}`,
        type: 'new' as const,
        status: index % 2 === 0 ? ('approved' as const) : ('rejected' as const),
        createdAt: 10_000 + index,
        decidedAt: 15_000 + index,
        workspaceId: WS,
        sessionId: SESSION,
        prompt: '已处理',
        title: `已处理 ${index}`,
        description: '描述',
        slug: 'processed',
        tags: [],
        triggers: [],
        searchHints: [],
        body: '正文',
        confidence: 0.7,
        evidence: '',
      })),
    ];
    withLibraryTx(dataDir, (store) => {
      for (const decision of decisions) store.insertDecision(decision);
      for (const record of collections) store.insertCollection(record);
      for (const candidate of candidates) store.insertCandidate(candidate);
    });

    const state = await getState(harness.scope, WS);
    expect(state.decisions).toHaveLength(100);
    expect(state.decisions[0]!.id).toBe('dec-129');
    expect(state.decisions.at(-1)!.id).toBe('dec-30');
    expect(state.collections).toHaveLength(100);
    expect(state.collections[0]!.id).toBe('col-119');
    expect(state.candidates.filter((item) => item.status === 'pending')).toHaveLength(2);
    expect(state.candidates.filter((item) => item.status !== 'pending')).toHaveLength(50);
    expect(state.stats.decisionsTotal).toBe(130);
    expect(state.stats.collectionsTotal).toBe(120);
    expect(state.stats.collectedTurns).toBe(120);
    expect(state.stats.processedCandidatesTotal).toBe(60);
    expect(state.stats.pendingCandidates).toBe(2);
    expect(state.stats.injectedTotal).toBe(65);

    const olderDecisions = await getHistory(harness.scope, WS, 'decisions', 100, 50);
    expect(olderDecisions.total).toBe(130);
    expect(olderDecisions.items).toHaveLength(30);
    expect(olderDecisions.items[0]!.id).toBe('dec-29');
    expect(olderDecisions.items.at(-1)!.id).toBe('dec-0');

    const olderCollections = await getHistory(harness.scope, WS, 'collections', 100);
    expect(olderCollections.total).toBe(120);
    expect(olderCollections.items).toHaveLength(20);
    expect(olderCollections.items[0]!.id).toBe('col-19');

    const olderProcessed = await getHistory(
      harness.scope,
      WS,
      'processedCandidates',
      50,
      50,
    );
    expect(olderProcessed.total).toBe(60);
    expect(olderProcessed.items).toHaveLength(10);
    expect(olderProcessed.items[0]!.id).toBe('processed-9');
    expect(olderProcessed.items.at(-1)!.id).toBe('processed-0');

    await expect(
      getHistory(harness.scope, WS, 'unknown' as 'decisions', 0, 10),
    ).rejects.toThrow('不支持的历史类型');
  });

  it('可按条删除检索决策与收集日志，删除日志不影响已生成候选', async () => {
    const decision: RecallDecision = {
      id: 'dec-del',
      at: 1000,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '删除测试',
      threshold: 0.35,
      considered: [
        {
          skillId: 'skill-x',
          name: 'learned-x',
          title: '测试经验',
          score: 0.8,
          passed: true,
          injected: true,
          reasons: ['触发词命中'],
        },
      ],
      decision: 'injected',
      summary: '命中 1 条',
      injectedChars: 10,
    };
    const collection: CollectionRecord = {
      id: 'col-del',
      at: 1001,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '删除测试',
      outcome: 'candidate-created',
      detail: '提炼出候选',
      candidateId: 'cand-keep',
    };
    const candidate: Candidate = {
      id: 'cand-keep',
      type: 'new',
      status: 'pending',
      createdAt: 1002,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '删除测试',
      title: '保留的候选',
      description: '描述',
      slug: 'keep',
      tags: [],
      triggers: [],
      searchHints: [],
      body: '正文',
      confidence: 0.7,
      evidence: '',
    };
    withLibraryTx(dataDir, (store) => {
      store.insertDecision(decision);
      store.insertCollection(collection);
      store.insertCandidate(candidate);
    });

    const afterDecision = await deleteDecisionRecord(
      harness.scope,
      WS,
      decision.id,
    );
    expect(afterDecision.stats.decisionsTotal).toBe(0);
    expect(afterDecision.stats.injectedTotal).toBe(0);
    expect(afterDecision.decisions).toEqual([]);
    await expect(
      deleteDecisionRecord(harness.scope, WS, decision.id),
    ).rejects.toThrow('不存在');

    const afterCollection = await deleteCollectionRecord(
      harness.scope,
      WS,
      collection.id,
    );
    expect(afterCollection.stats.collectionsTotal).toBe(0);
    expect(afterCollection.collections).toEqual([]);
    expect(
      afterCollection.candidates.some((item) => item.id === 'cand-keep'),
    ).toBe(true);
    await expect(
      deleteCollectionRecord(harness.scope, WS, collection.id),
    ).rejects.toThrow('不存在');
    await expect(
      deleteCollectionRecord(harness.scope, '..', collection.id),
    ).rejects.toThrow('非法的工作区标识');
  });

  it('可全部删除经验注入记录与经验生成记录，不影响反馈统计、话术屏蔽、经验与候选', async () => {
    const skill: LearnedSkill = {
      id: 'skill-keep',
      name: 'learned-keep',
      title: '保留的经验',
      description: '描述',
      tags: [],
      triggers: [],
      searchHints: [],
      body: '正文',
      createdAt: 900,
      updatedAt: 900,
      sourceSessionId: SESSION,
      sourcePrompt: '保留测试',
      enabled: true,
      matchMode: 'inherit',
      needsOptimization: false,
      version: 1,
      stats: { matched: 0, injected: 0, useful: 2, useless: 1 },
    };
    const makeDecision = (id: string, at: number): RecallDecision => ({
      id,
      at,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '全部删除测试',
      threshold: 0.35,
      considered: [
        {
          skillId: skill.id,
          name: skill.name,
          title: skill.title,
          score: 0.8,
          passed: true,
          injected: true,
          reasons: ['触发词命中'],
          feedback: 'useful',
        },
      ],
      decision: 'injected',
      summary: '命中 1 条',
      injectedChars: 10,
    });
    const makeCollection = (id: string, at: number): CollectionRecord => ({
      id,
      at,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '全部删除测试',
      outcome: 'candidate-created',
      detail: '提炼出候选',
      candidateId: 'cand-keep',
    });
    const candidate: Candidate = {
      id: 'cand-keep',
      type: 'new',
      status: 'pending',
      createdAt: 1002,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '全部删除测试',
      title: '保留的候选',
      description: '描述',
      slug: 'keep',
      tags: [],
      triggers: [],
      searchHints: [],
      body: '正文',
      confidence: 0.7,
      evidence: '',
    };
    withLibraryTx(dataDir, (store) => {
      store.insertSkill(skill);
      store.savePromptExclusion('全部删除测试', skill.id, '全部删除测试', 1000);
      store.insertDecision(makeDecision('dec-all-1', 1000));
      store.insertDecision(makeDecision('dec-all-2', 1001));
      store.insertCollection(makeCollection('col-all-1', 1002));
      store.insertCollection(makeCollection('col-all-2', 1003));
      store.insertCandidate(candidate);
    });

    const afterDecisions = await deleteAllDecisionRecords(harness.scope, WS);
    expect(afterDecisions.decisions).toEqual([]);
    expect(afterDecisions.stats.decisionsTotal).toBe(0);
    expect(afterDecisions.stats.injectedTotal).toBe(0);
    expect(afterDecisions.stats.collectionsTotal).toBe(2);
    expect(afterDecisions.collections).toHaveLength(2);
    expect(afterDecisions.skills[0]!.stats).toMatchObject({ useful: 2, useless: 1 });
    expect(
      afterDecisions.candidates.some((item) => item.id === candidate.id),
    ).toBe(true);
    withLibraryStore(dataDir, (store) => {
      expect(store.listPromptExcludedSkillIds('全部删除测试')).toEqual([skill.id]);
    });

    const afterCollections = await deleteAllCollectionRecords(harness.scope, WS);
    expect(afterCollections.collections).toEqual([]);
    expect(afterCollections.stats.collectionsTotal).toBe(0);
    expect(afterCollections.skills[0]!.stats).toMatchObject({ useful: 2, useless: 1 });
    expect(
      afterCollections.candidates.some((item) => item.id === candidate.id),
    ).toBe(true);
    withLibraryStore(dataDir, (store) => {
      expect(store.listPromptExcludedSkillIds('全部删除测试')).toEqual([skill.id]);
    });

    await expect(
      deleteAllDecisionRecords(harness.scope, '..'),
    ).rejects.toThrow('非法的工作区标识');
    await expect(
      deleteAllCollectionRecords(harness.scope, '..'),
    ).rejects.toThrow('非法的工作区标识');
  });

  it('可清空已处理候选，保留待审核候选与已沉淀经验', async () => {
    const skill: LearnedSkill = {
      id: 'skill-keep',
      name: 'learned-keep',
      title: '保留的经验',
      description: '描述',
      tags: [],
      triggers: [],
      searchHints: [],
      body: '正文',
      createdAt: 900,
      updatedAt: 900,
      sourceSessionId: SESSION,
      sourcePrompt: '清空候选测试',
      enabled: true,
      matchMode: 'inherit',
      needsOptimization: false,
      version: 2,
      stats: { matched: 1, injected: 1, useful: 1, useless: 0 },
    };
    const makeCandidate = (
      id: string,
      status: Candidate['status'],
      overrides: Partial<Candidate> = {},
    ): Candidate => ({
      id,
      type: 'new',
      status,
      createdAt: 1000,
      decidedAt: status === 'pending' ? undefined : 1100,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: '清空候选测试',
      title: id,
      description: '描述',
      slug: id,
      tags: [],
      triggers: [],
      searchHints: [],
      body: '正文',
      confidence: 0.7,
      evidence: '',
      ...overrides,
    });
    withLibraryTx(dataDir, (store) => {
      store.insertSkill(skill);
      store.insertSkillVersion({
        skillId: skill.id,
        version: 1,
        title: '旧标题',
        description: '旧描述',
        tags: [],
        triggers: [],
        searchHints: [],
        body: '旧正文',
        savedAt: 800,
        note: '修订前快照',
      });
      store.insertCandidate(makeCandidate('cand-pending', 'pending'));
      store.insertCandidate(
        makeCandidate('cand-rev-pending', 'pending', {
          type: 'revision',
          revisionOfSkillId: skill.id,
          revisionSummary: '补充步骤',
        }),
      );
      store.insertCandidate(makeCandidate('cand-approved', 'approved'));
      store.insertCandidate(
        makeCandidate('cand-rejected', 'rejected', {
          rejectReason: '人工删除',
        }),
      );
    });

    const state = await clearProcessedCandidateRecords(harness.scope, WS);
    expect(state.candidates.map((item) => item.id).sort()).toEqual([
      'cand-pending',
      'cand-rev-pending',
    ]);
    expect(state.candidates.every((item) => item.status === 'pending')).toBe(true);
    expect(state.stats.pendingCandidates).toBe(2);
    expect(state.stats.processedCandidatesTotal).toBe(0);
    expect(state.skills).toHaveLength(1);
    expect(state.skills[0]!.stats).toMatchObject({ useful: 1, useless: 0 });
    withLibraryStore(dataDir, (store) => {
      expect(store.listProcessedCandidates()).toEqual([]);
      expect(store.getCandidate('cand-approved')).toBeNull();
      expect(store.getCandidate('cand-rejected')).toBeNull();
      expect(store.listSkillVersions(skill.id)).toHaveLength(1);
    });
    expect(
      harness.events.some(
        (event) =>
          event.name === 'library:changed' &&
          (event.data as { type: string }).type === 'candidate',
      ),
    ).toBe(true);

    const again = await clearProcessedCandidateRecords(harness.scope, WS);
    expect(again.stats.processedCandidatesTotal).toBe(0);
    expect(again.stats.pendingCandidates).toBe(2);
    await expect(
      clearProcessedCandidateRecords(harness.scope, '..'),
    ).rejects.toThrow('非法的工作区标识');
  });

  it('旧版 JSON 数据经服务读取时自动迁移并可正常检索', async () => {
    const dir = join(dataDir, 'workspaces', WS);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'library.json'),
      JSON.stringify({
        version: 1,
        skills: [
          {
            id: 'skill-old',
            name: 'learned-old',
            title: '旧版周报经验',
            description: '旧版描述',
            tags: ['周报'],
            triggers: ['周报'],
            body: '## 旧版正文\n按项目汇总。',
            createdAt: 100,
            updatedAt: 100,
            sourceSessionId: SESSION,
            sourcePrompt: PROMPT,
            enabled: true,
            stats: { matched: 0, injected: 0, useful: 0, useless: 0 },
          },
        ],
      }),
      'utf8',
    );
    writeFileSync(
      join(dir, 'candidates.json'),
      JSON.stringify({ version: 1, candidates: [] }),
      'utf8',
    );

    const state = await getState(harness.scope, WS);
    expect(state.skills).toHaveLength(1);
    expect(state.skills[0]!.name).toBe('learned-old');
    expect(existsSync(join(dataDir, 'library.db'))).toBe(true);
    expect(existsSync(join(dataDir, 'legacy-workspaces', WS, 'library.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'skills', 'learned-old', 'SKILL.md'))).toBe(true);

    const contexts = await handleBeforeTurn(
      turnStart({ prompt: '帮我整理周报' }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.content).toContain('旧版正文');
  });

  it('getHistory 的经验注入记录支持按注入状态筛选与用户请求 LIKE 包含匹配', async () => {
    const makeDecision = (
      id: string,
      at: number,
      decision: 'injected' | 'none',
      prompt: string,
    ): RecallDecision => ({
      id,
      at,
      workspaceId: WS,
      sessionId: SESSION,
      prompt,
      threshold: 0.35,
      considered: [],
      decision,
      summary: '筛选测试',
      injectedChars: decision === 'injected' ? 10 : 0,
    });
    const baseDecisions: RecallDecision[] = [
      makeDecision('dec-a', 100, 'injected', '帮我整理 Weekly Report 周报'),
      makeDecision('dec-b', 200, 'none', '打开 titanflow 插件'),
      makeDecision('dec-c', 300, 'injected', '100% 完成统计'),
      makeDecision('dec-d', 400, 'none', 'a_b 测试 snake_case'),
      makeDecision('dec-e', 500, 'injected', 'aXb 不应匹配下划线'),
      makeDecision('dec-f', 600, 'none', 'word 结束与转义反斜杠 C:\\temp 路径'),
      // 用于验证分页：5 条均包含 report（大小写不敏感），其中 3 条已注入。
      ...Array.from({ length: 5 }, (_, index) =>
        makeDecision(
          `dec-report-${index}`,
          700 + index,
          index % 2 === 0 ? 'injected' : 'none',
          `Report task ${index}`,
        ),
      ),
    ];
    withLibraryTx(dataDir, (store) => {
      for (const decision of baseDecisions) store.insertDecision(decision);
      store.insertCollection({
        id: 'col-filter',
        at: 1200,
        workspaceId: WS,
        sessionId: SESSION,
        prompt: '收集请求',
        outcome: 'no-experience',
        detail: '无需沉淀',
      });
    });

    // 不过滤与显式 all：总数全部记录，按时间倒序。
    const all = await getHistory(harness.scope, WS, 'decisions', 0, 50);
    expect(all.total).toBe(11);
    expect(all.items).toHaveLength(11);
    expect((all.items[0] as RecallDecision).id).toBe('dec-report-4');
    const explicitAll = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionFilter: 'all',
      decisionQuery: '   ',
    });
    expect(explicitAll.total).toBe(11);
    expect(explicitAll.items).toHaveLength(11);

    // 按状态筛选。
    const injected = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionFilter: 'injected',
    });
    expect(injected.total).toBe(6);
    expect(
      (injected.items as RecallDecision[]).every(
        (item) => item.decision === 'injected',
      ),
    ).toBe(true);
    const none = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionFilter: 'none',
    });
    expect(none.total).toBe(5);
    expect(
      (none.items as RecallDecision[]).every((item) => item.decision === 'none'),
    ).toBe(true);

    // LIKE 包含匹配且忽略 ASCII 大小写；中文关键词按字面匹配。
    const weekly = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: 'weekly',
    });
    expect(weekly.total).toBe(1);
    expect((weekly.items[0] as RecallDecision).id).toBe('dec-a');
    const chinese = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: '周报',
    });
    expect(chinese.total).toBe(1);
    expect((chinese.items[0] as RecallDecision).id).toBe('dec-a');
    const upper = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: 'TITANFLOW',
    });
    expect(upper.total).toBe(1);
    expect((upper.items[0] as RecallDecision).id).toBe('dec-b');

    // 通配符 % _ \ 按字面匹配，不扩散为任意字符。
    const percent = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: '100%',
    });
    expect(percent.total).toBe(1);
    expect((percent.items[0] as RecallDecision).id).toBe('dec-c');
    const underscore = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: 'a_b',
    });
    expect(underscore.total).toBe(1);
    expect((underscore.items[0] as RecallDecision).id).toBe('dec-d');
    const backslash = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: 'C:\\temp',
    });
    expect(backslash.total).toBe(1);
    expect((backslash.items[0] as RecallDecision).id).toBe('dec-f');

    // 状态 + 关键词组合筛选。
    const combined = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionFilter: 'injected',
      decisionQuery: 'report',
    });
    expect(combined.total).toBe(4);
    expect(
      (combined.items as RecallDecision[]).map((item) => item.id),
    ).toEqual(['dec-report-4', 'dec-report-2', 'dec-report-0', 'dec-a']);
    const emptyCombined = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionFilter: 'injected',
      decisionQuery: 'titanflow',
    });
    expect(emptyCombined.total).toBe(0);
    expect(emptyCombined.items).toEqual([]);

    // 分页：total 为匹配数，offset/limit 作用于过滤后的结果。
    const firstPage = await getHistory(harness.scope, WS, 'decisions', 0, 2, {
      decisionFilter: 'injected',
      decisionQuery: 'report',
    });
    expect(firstPage.total).toBe(4);
    expect(firstPage.offset).toBe(0);
    expect(firstPage.limit).toBe(2);
    expect(
      (firstPage.items as RecallDecision[]).map((item) => item.id),
    ).toEqual(['dec-report-4', 'dec-report-2']);
    const secondPage = await getHistory(harness.scope, WS, 'decisions', 2, 2, {
      decisionFilter: 'injected',
      decisionQuery: 'report',
    });
    expect(secondPage.total).toBe(4);
    expect(
      (secondPage.items as RecallDecision[]).map((item) => item.id),
    ).toEqual(['dec-report-0', 'dec-a']);

    // 非法筛选值回退为全部；关键词去空白并截断到 200 字后参与匹配。
    const invalidFilter = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionFilter: 'invalid' as DecisionFilter,
    });
    expect(invalidFilter.total).toBe(11);
    const whitespaceQuery = await getHistory(
      harness.scope,
      WS,
      'decisions',
      0,
      50,
      { decisionQuery: '  周报  ' },
    );
    expect(whitespaceQuery.total).toBe(1);
    const longQuery = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      decisionQuery: `${'a'.repeat(200)}不应进入查询条件`,
    });
    expect(longQuery.total).toBe(0);

    // 其他历史类型忽略筛选参数。
    const collections = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      decisionFilter: 'injected',
      decisionQuery: '不会命中',
    });
    expect(collections.total).toBe(1);
    expect((collections.items[0] as CollectionRecord).id).toBe('col-filter');
  });

  it('getHistory 的经验生成记录支持按结果分组筛选与用户请求 LIKE 包含匹配', async () => {
    const makeCollection = (
      id: string,
      at: number,
      outcome: CollectionOutcome,
      prompt: string,
    ): CollectionRecord => ({
      id,
      at,
      workspaceId: WS,
      sessionId: SESSION,
      prompt,
      outcome,
      detail: '生成记录筛选测试',
    });
    const records: CollectionRecord[] = [
      makeCollection('col-a', 100, 'candidate-created', '帮我整理 Weekly Report 周报'),
      makeCollection('col-b', 200, 'no-experience', '打开 titanflow 插件'),
      makeCollection('col-c', 300, 'too-short', '100% 完成统计'),
      makeCollection('col-d', 400, 'duplicate', 'a_b 测试 snake_case'),
      makeCollection('col-e', 500, 'model-error', 'C:\\temp 路径'),
      makeCollection('col-f', 600, 'trace-error', 'Report task first'),
      // 4 条已生成候选且包含 report，用于验证分组 + 关键词组合筛选分页。
      ...Array.from({ length: 4 }, (_, index) =>
        makeCollection(
          `col-report-${index}`,
          700 + index,
          'candidate-created',
          `Report created ${index}`,
        ),
      ),
    ];
    withLibraryTx(dataDir, (store) => {
      for (const record of records) store.insertCollection(record);
    });

    // 不过滤与显式 all：返回全部记录并按时间倒序。
    const all = await getHistory(harness.scope, WS, 'collections', 0, 50);
    expect(all.total).toBe(10);
    expect(all.items).toHaveLength(10);
    expect((all.items[0] as CollectionRecord).id).toBe('col-report-3');
    const explicitAll = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionFilter: 'all',
      collectionQuery: '   ',
    });
    expect(explicitAll.total).toBe(10);

    // 按生成结果分组筛选。
    const created = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionFilter: 'created',
    });
    expect(created.total).toBe(5);
    expect(
      (created.items as CollectionRecord[]).every(
        (item) => item.outcome === 'candidate-created',
      ),
    ).toBe(true);
    const skipped = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionFilter: 'skipped',
    });
    expect(skipped.total).toBe(3);
    expect(
      (skipped.items as CollectionRecord[]).map((item) => item.outcome).sort(),
    ).toEqual(['duplicate', 'no-experience', 'too-short']);
    const failed = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionFilter: 'failed',
    });
    expect(failed.total).toBe(2);
    expect(
      (failed.items as CollectionRecord[]).map((item) => item.outcome).sort(),
    ).toEqual(['model-error', 'trace-error']);

    // LIKE 包含匹配忽略 ASCII 大小写；中文按字面匹配。
    const weekly = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionQuery: 'weekly',
    });
    expect(weekly.total).toBe(1);
    expect((weekly.items[0] as CollectionRecord).id).toBe('col-a');
    const chinese = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionQuery: '周报',
    });
    expect(chinese.total).toBe(1);
    expect((chinese.items[0] as CollectionRecord).id).toBe('col-a');
    const upper = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionQuery: 'TITANFLOW',
    });
    expect(upper.total).toBe(1);
    expect((upper.items[0] as CollectionRecord).id).toBe('col-b');

    // 通配符 % _ \ 按字面匹配。
    const percent = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionQuery: '100%',
    });
    expect(percent.total).toBe(1);
    expect((percent.items[0] as CollectionRecord).id).toBe('col-c');
    const underscore = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionQuery: 'a_b',
    });
    expect(underscore.total).toBe(1);
    expect((underscore.items[0] as CollectionRecord).id).toBe('col-d');
    const backslash = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionQuery: 'C:\\temp',
    });
    expect(backslash.total).toBe(1);
    expect((backslash.items[0] as CollectionRecord).id).toBe('col-e');

    // 分组 + 关键词组合筛选与分页。
    const combined = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionFilter: 'created',
      collectionQuery: 'report',
    });
    expect(combined.total).toBe(5);
    expect(
      (combined.items as CollectionRecord[]).map((item) => item.id),
    ).toEqual([
      'col-report-3',
      'col-report-2',
      'col-report-1',
      'col-report-0',
      'col-a',
    ]);
    const page = await getHistory(harness.scope, WS, 'collections', 2, 2, {
      collectionFilter: 'created',
      collectionQuery: 'report',
    });
    expect(page.total).toBe(5);
    expect(page.offset).toBe(2);
    expect(page.limit).toBe(2);
    expect((page.items as CollectionRecord[]).map((item) => item.id)).toEqual([
      'col-report-1',
      'col-report-0',
    ]);
    const failedReport = await getHistory(harness.scope, WS, 'collections', 0, 50, {
      collectionFilter: 'failed',
      collectionQuery: 'report',
    });
    expect(failedReport.total).toBe(1);
    expect((failedReport.items[0] as CollectionRecord).id).toBe('col-f');
    const emptyCombined = await getHistory(
      harness.scope,
      WS,
      'collections',
      0,
      50,
      { collectionFilter: 'created', collectionQuery: 'titanflow' },
    );
    expect(emptyCombined.total).toBe(0);
    expect(emptyCombined.items).toEqual([]);

    // 非法筛选值回退为全部；经验注入记录等其他历史类型忽略生成记录筛选参数。
    const invalidFilter = await getHistory(
      harness.scope,
      WS,
      'collections',
      0,
      50,
      { collectionFilter: 'invalid' as CollectionFilter },
    );
    expect(invalidFilter.total).toBe(10);
    const decisions = await getHistory(harness.scope, WS, 'decisions', 0, 50, {
      collectionFilter: 'failed',
      collectionQuery: '不会命中',
    });
    expect(decisions.total).toBe(0);
  });
});

describe('跨工作区共享经验', () => {
  it('在任一工作区批准的经验可被其他工作区读取与检索注入', async () => {
    await handleAfterTurn(turnEnd(), harness.scope);
    const state = await getState(harness.scope, WS);
    const candidate = state.candidates[0]!;
    await approveCandidate(harness.scope, WS, candidate.id);

    const other = await getState(harness.scope, 'ws-other');
    expect(other.skills).toHaveLength(1);
    expect(other.skills[0]!.name).toBe('learned-weekly-report');
    expect(harness.refreshes).toContain(WS);

    const contexts = await handleBeforeTurn(
      turnStart({ workspaceId: 'ws-other' }),
      harness.scope,
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.content).toContain('每周五整理周报');

    // 变更事件仍携带触发操作的工作区，供宿主刷新对应工作区的助手上下文。
    expect(
      harness.events.some(
        (event) =>
          event.name === 'library:changed' &&
          (event.data as { workspaceId?: string }).workspaceId === WS,
      ),
    ).toBe(true);
  });
});


describe('内容不准触发修订流程', () => {
  it('生成修订候选 → 批准后原地更新原经验并保留历史版本', async () => {
    const { skillId, decisionId, skillFile } = await seedUselessDecision();
    harness.modelInputs.length = 0;
    harness.messageCalls.length = 0;
    harness.messageOptions.length = 0;
    harness.pageCalls.length = 0;
    harness.refreshes.length = 0;

    const created = await reviseSkill(
      harness.scope,
      WS,
      decisionId,
      skillId,
    );
    expect(created.outcome).toBe('revision-created');
    expect(created.detail).toContain('已生成修订候选');
    expect(created.candidateTitle).toBe('周报整理流程');
    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.system).toContain('经验修订助手');
    expect(harness.modelInputs[0]!.prompt).toContain('每周五整理周报');
    expect(harness.modelInputs[0]!.prompt).toContain('汇总进展');
    expect(harness.modelInputs[0]!.prompt).toContain('已按项目整理本周周报');
    expect(harness.messageCalls).toEqual([
      { workspaceId: WS, sessionId: SESSION },
    ]);
    expect(harness.pageCalls).toEqual([
      {
        workspaceId: WS,
        sessionId: SESSION,
        options: { maxMessages: 200 },
      },
    ]);
    expect(harness.messageOptions).toEqual([]);

    let state = created.state;
    expect(state.skills).toHaveLength(1);
    const paused = state.skills[0]!;
    expect(paused.id).toBe(skillId);
    expect(paused.needsOptimization).toBe(true);
    expect(paused.version).toBe(1);
    expect(paused.stats.useless).toBe(1);
    const pending = state.candidates.filter(
      (item) => item.status === 'pending',
    );
    expect(pending).toHaveLength(1);
    const revision = pending[0]!;
    expect(revision.type).toBe('revision');
    expect(revision.revisionOfSkillId).toBe(skillId);
    expect(revision.revisionSummary).toBe('补充按项目核对风险与下周计划的步骤');
    expect(revision.body).toContain('逐项核对风险与阻塞');
    expect(revision.workspaceId).toBe(WS);
    expect(revision.sessionId).toBe(SESSION);
    expect(revision.prompt).toBe(PROMPT);
    expect(existsSync(skillFile)).toBe(false);
    expect(state.stats.skillsEnabled).toBe(0);

    // 已有待审核修订时再次调用不重复生成、不再调用模型。
    const again = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(again.outcome).toBe('already-pending');
    expect(again.detail).toContain('未重复调用模型');
    expect(harness.modelInputs).toHaveLength(1);
    expect(
      again.state.candidates.filter(
        (item) => item.status === 'pending' && item.type === 'revision',
      ),
    ).toHaveLength(1);

    // 批准修订：原地更新原经验，id / name / 统计不变，版本递增并保存旧版本快照。
    harness.refreshes.length = 0;
    state = await approveCandidate(harness.scope, WS, revision.id);
    expect(state.skills).toHaveLength(1);
    const updated = state.skills[0]!;
    expect(updated.id).toBe(skillId);
    expect(updated.name).toBe('learned-weekly-report');
    expect(updated.version).toBe(2);
    expect(updated.needsOptimization).toBe(false);
    expect(updated.enabled).toBe(true);
    expect(updated.stats.useless).toBe(1);
    expect(updated.body).toContain('逐项核对风险与阻塞');
    expect(updated.body).toContain('列出下周计划');
    const applied = state.candidates.find(
      (item) => item.id === revision.id,
    )!;
    expect(applied.status).toBe('approved');
    expect(applied.skillId).toBe(skillId);
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toContain('逐项核对风险与阻塞');
    expect(harness.refreshes).toEqual([WS]);
    withLibraryStore(dataDir, (store) => {
      const versions = store.listSkillVersions(skillId);
      expect(versions).toHaveLength(1);
      expect(versions[0]!.version).toBe(1);
      expect(versions[0]!.body).toContain('每周五整理周报');
      expect(versions[0]!.body).not.toContain('逐项核对风险');
      expect(versions[0]!.note).toContain('修订前快照');
    });

    // 恢复注入时使用修订后的正文。
    harness.modelInputs.length = 0;
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.content).toContain('逐项核对风险与阻塞');
  });

  it('删除修订候选后恢复原经验与运行时技能文件', async () => {
    const { skillId, decisionId, skillFile } = await seedUselessDecision();
    const created = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(created.outcome).toBe('revision-created');
    const revision = created.state.candidates.find(
      (item) => item.type === 'revision' && item.status === 'pending',
    )!;

    harness.refreshes.length = 0;
    const state = await rejectCandidate(
      harness.scope,
      WS,
      revision.id,
      '原经验仍然适用',
    );
    expect(state.skills).toHaveLength(1);
    const restored = state.skills[0]!;
    expect(restored.needsOptimization).toBe(false);
    expect(restored.version).toBe(1);
    expect(restored.body).toContain('每周五整理周报');
    expect(restored.body).not.toContain('逐项核对风险');
    const ignored = state.candidates.find((item) => item.id === revision.id)!;
    expect(ignored.status).toBe('rejected');
    expect(ignored.rejectReason).toBe('原经验仍然适用');
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toContain('每周五整理周报');
    expect(harness.refreshes).toEqual([WS]);

    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.content).toContain('每周五整理周报');
    expect(contexts[0]!.content).not.toContain('逐项核对风险');
  });

  it('没有待审核修订时可直接不修订并恢复注入，保留正文与反馈统计', async () => {
    const { skillId, skillFile } = await seedUselessDecision();
    harness.refreshes.length = 0;
    const state = await dismissSkillOptimization(harness.scope, WS, skillId);
    expect(state.skills).toHaveLength(1);
    const restored = state.skills[0]!;
    expect(restored.needsOptimization).toBe(false);
    expect(restored.enabled).toBe(true);
    expect(restored.version).toBe(1);
    expect(restored.body).toContain('每周五整理周报');
    expect(restored.stats.useless).toBe(1);
    expect(restored.stats.useful).toBe(0);
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toContain('每周五整理周报');
    expect(harness.refreshes).toEqual([WS]);

    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.content).toContain('每周五整理周报');
  });

  it('放弃修订会关闭待审核修订候选且不应用修订内容', async () => {
    const { skillId, decisionId, skillFile } = await seedUselessDecision();
    const created = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(created.outcome).toBe('revision-created');
    const revision = created.state.candidates.find(
      (item) => item.type === 'revision' && item.status === 'pending',
    )!;

    harness.refreshes.length = 0;
    const state = await dismissSkillOptimization(harness.scope, WS, skillId);
    const restored = state.skills[0]!;
    expect(restored.needsOptimization).toBe(false);
    expect(restored.version).toBe(1);
    expect(restored.body).toContain('每周五整理周报');
    expect(restored.body).not.toContain('逐项核对风险');
    const closed = state.candidates.find((item) => item.id === revision.id)!;
    expect(closed.status).toBe('rejected');
    expect(closed.rejectReason).toBe('人工选择不修订，恢复原经验注入');
    expect(existsSync(skillFile)).toBe(true);
    expect(harness.refreshes).toEqual([WS]);
  });

  it('停用的待优化经验放弃修订时只清除标记，不恢复技能文件', async () => {
    const { skillId, skillFile } = await seedUselessDecision();
    await toggleSkill(harness.scope, WS, skillId, false);
    harness.refreshes.length = 0;
    const state = await dismissSkillOptimization(harness.scope, WS, skillId);
    expect(state.skills[0]!.enabled).toBe(false);
    expect(state.skills[0]!.needsOptimization).toBe(false);
    expect(existsSync(skillFile)).toBe(false);
    expect(harness.refreshes).toEqual([]);
  });

  it('放弃修订会校验工作区与经验是否存在', async () => {
    const { skillId } = await seedUselessDecision();
    await expect(
      dismissSkillOptimization(harness.scope, '../bad', skillId),
    ).rejects.toThrow('非法的工作区标识');
    await expect(
      dismissSkillOptimization(harness.scope, WS, 'missing-skill'),
    ).rejects.toThrow('经验不存在或已被删除');
    await expect(
      dismissSkillOptimization(harness.scope, WS, ''),
    ).rejects.toThrow('缺少经验 id');
  });

  it('存在待审核修订时把反馈改回有用也不会解除暂停', async () => {
    const { skillId, decisionId, skillFile } = await seedUselessDecision();
    const created = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(created.outcome).toBe('revision-created');

    const state = await submitFeedback(
      harness.scope,
      WS,
      decisionId,
      skillId,
      'useful',
    );
    expect(state.skills[0]!.stats.useful).toBe(1);
    expect(state.skills[0]!.stats.useless).toBe(0);
    expect(state.skills[0]!.needsOptimization).toBe(true);
    expect(existsSync(skillFile)).toBe(false);
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
  });

  it('轨迹不足、读取失败、模型失败、无实质修订时保持暂停且不生成候选', async () => {
    // 轨迹过短
    {
      const { skillId, decisionId } = await seedUselessDecision();
      harness.setTrace([{ role: 'user', blocks: [{ type: 'text', text: '好的' }] }]);
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('too-short');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
      expect(
        result.state.candidates.filter((item) => item.type === 'revision'),
      ).toHaveLength(0);
    }
    // 轨迹为空
    {
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      harness.setTrace([]);
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('trace-error');
      expect(result.detail).toContain('会话不存在或没有可读取的消息');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
    }
    // 轨迹读取异常
    {
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      harness.setTrace(async () => {
        throw new Error('磁盘不可读');
      });
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('trace-error');
      expect(result.detail).toContain('磁盘不可读');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
    }
    // 模型调用失败
    {
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      harness.setModel(async () => {
        throw new Error('模型超时');
      });
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('model-error');
      expect(result.detail).toContain('模型超时');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
      expect(
        result.state.candidates.filter((item) => item.type === 'revision'),
      ).toHaveLength(0);
    }
    // 模型输出无法解析
    {
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      harness.setModel(async () => '不是 JSON');
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('model-error');
      expect(result.detail).toContain('无法解析为修订 JSON');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
    }
    // 模型判断无需修订
    {
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      harness.setModel(async () =>
        JSON.stringify({ type: 'none', reason: '轨迹没有涉及周报整理的关键步骤' }),
      );
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('no-revision');
      expect(result.detail).toBe('轨迹没有涉及周报整理的关键步骤');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
    }
    // 修订内容与原经验没有实质差异
    {
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      const same = {
        type: 'revision',
        reason: '仅调整措辞',
        summary: '无变化',
        skill: {
          title: '周报整理流程',
          description: '把本周工作记录整理成结构化周报',
          slug: 'weekly-report',
          tags: ['周报', '汇报'],
          triggers: ['周报', '工作总结'],
          searchHints: ['周报怎么写', 'weekly report', '工作小结'],
          body: '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展\n2. 列出风险',
          confidence: 0.8,
          evidence: '',
        },
      };
      harness.setModel(async () => JSON.stringify(same));
      const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
      expect(result.outcome).toBe('no-revision');
      expect(result.detail).toContain('模型未给出实质性修改');
      expect(result.state.skills[0]!.needsOptimization).toBe(true);
      expect(
        result.state.candidates.filter((item) => item.type === 'revision'),
      ).toHaveLength(0);
    }
  });

  it('只有「内容不准」的已注入记录才能生成修订，且并发调用只调用一次模型', async () => {
    // 未反馈内容不准时拒绝。
    {
      const { skillId } = await seedApprovedSkill();
      await handleBeforeTurn(turnStart(), harness.scope);
      const state = await getState(harness.scope, WS);
      await expect(
        reviseSkill(harness.scope, WS, state.decisions[0]!.id, skillId),
      ).rejects.toThrow('只有反馈为「内容不准」');
    }
    // 并发调用同一经验：只调用一次模型并只生成一条修订候选。
    {
      dataDir = mkdtempSync(join(tmpdir(), 'autonomous-learning-service-'));
      resetHarness();
      const { skillId, decisionId } = await seedUselessDecision();
      harness.modelInputs.length = 0;
      const [first, second] = await Promise.all([
        reviseSkill(harness.scope, WS, decisionId, skillId),
        reviseSkill(harness.scope, WS, decisionId, skillId),
      ]);
      const outcomes = [first.outcome, second.outcome].sort();
      expect(outcomes).toEqual(['already-pending', 'revision-created']);
      expect(
        harness.modelInputs.filter((input) =>
          input.system?.includes('经验修订助手'),
        ),
      ).toHaveLength(1);
      const state = await getState(harness.scope, WS);
      expect(
        state.candidates.filter(
          (item) => item.type === 'revision' && item.status === 'pending',
        ),
      ).toHaveLength(1);
    }
  });

  it('手动编辑经验会解除待优化、递增版本并自动关闭待审核修订', async () => {
    const { skillId, decisionId, skillFile } = await seedUselessDecision();
    const created = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(created.outcome).toBe('revision-created');
    const revision = created.state.candidates.find(
      (item) => item.type === 'revision' && item.status === 'pending',
    )!;

    harness.refreshes.length = 0;
    const state = await updateSkill(harness.scope, WS, skillId, {
      title: '周报手动修订',
      description: '按项目整理本周周报',
      triggers: ['周报'],
      searchHints: ['周报怎么写'],
      tags: ['周报'],
      body: '## 步骤\n1. 手动整理',
    });
    expect(state.skills[0]!.needsOptimization).toBe(false);
    expect(state.skills[0]!.version).toBe(2);
    expect(state.skills[0]!.title).toBe('周报手动修订');
    expect(state.skills[0]!.body).toBe('## 步骤\n1. 手动整理');
    const closed = state.candidates.find((item) => item.id === revision.id)!;
    expect(closed.status).toBe('rejected');
    expect(closed.rejectReason).toBe('经验已手动编辑，修订候选自动关闭');
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toContain('手动整理');
    expect(harness.refreshes).toEqual([WS]);
    withLibraryStore(dataDir, (store) => {
      const versions = store.listSkillVersions(skillId);
      expect(versions).toHaveLength(1);
      expect(versions[0]!.version).toBe(1);
      expect(versions[0]!.body).toContain('每周五整理周报');
      expect(versions[0]!.note).toBe('手动编辑前快照');
    });
  });

  it('删除经验会清理其历史版本并自动关闭待审核修订', async () => {
    const { skillId, decisionId } = await seedUselessDecision();
    const created = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(created.outcome).toBe('revision-created');
    const revision = created.state.candidates.find(
      (item) => item.type === 'revision' && item.status === 'pending',
    )!;

    const state = await deleteSkill(harness.scope, WS, skillId);
    expect(state.skills).toHaveLength(0);
    const closed = state.candidates.find((item) => item.id === revision.id)!;
    expect(closed.status).toBe('rejected');
    expect(closed.rejectReason).toBe('原经验已删除，修订候选自动关闭');
    expect(
      existsSync(skillDir(dataDir, 'learned-weekly-report')),
    ).toBe(false);
    withLibraryStore(dataDir, (store) => {
      expect(store.listSkillVersions(skillId)).toEqual([]);
    });
  });

  it('模型生成期间把反馈改为有用，则放弃本次修订候选并保持经验可用', async () => {
    const { skillId, decisionId, skillFile } = await seedUselessDecision();
    const releaseRef: { fn: null | (() => void) } = { fn: null };
    harness.setModel((input) => {
      if (input.system?.includes('经验修订助手')) {
        return new Promise<string>((resolve) => {
          releaseRef.fn = () => resolve(REVISION_RESPONSE);
        });
      }
      return Promise.resolve(semanticPassResponse(input));
    });
    const pending = reviseSkill(harness.scope, WS, decisionId, skillId);
    for (let index = 0; index < 200 && !releaseRef.fn; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(releaseRef.fn).not.toBeNull();
    const useful = await submitFeedback(
      harness.scope,
      WS,
      decisionId,
      skillId,
      'useful',
    );
    expect(useful.skills[0]!.needsOptimization).toBe(false);
    expect(existsSync(skillFile)).toBe(true);
    releaseRef.fn!();
    const result = await pending;
    expect(result.outcome).toBe('no-revision');
    expect(result.detail).toContain('反馈已不再是「内容不准」');
    expect(result.state.skills[0]!.needsOptimization).toBe(false);
    expect(
      result.state.candidates.filter(
        (item) => item.type === 'revision' && item.status === 'pending',
      ),
    ).toHaveLength(0);
    expect(existsSync(skillFile)).toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toContain('每周五整理周报');
  });

  it('按检索决策所属工作区与会话读取修订轨迹', async () => {
    const { skillId } = await seedApprovedSkill();
    await handleBeforeTurn(turnStart({ workspaceId: 'ws-other' }), harness.scope);
    let state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    expect(decision.workspaceId).toBe('ws-other');
    state = await submitFeedback(
      harness.scope,
      WS,
      decision.id,
      skillId,
      'useless',
    );
    expect(state.skills[0]!.needsOptimization).toBe(true);

    harness.messageCalls.length = 0;
    const result = await reviseSkill(
      harness.scope,
      WS,
      decision.id,
      skillId,
    );
    expect(result.outcome).toBe('revision-created');
    expect(harness.messageCalls).toEqual([
      { workspaceId: 'ws-other', sessionId: SESSION },
    ]);
    const revision = result.state.candidates.find(
      (item) => item.type === 'revision' && item.status === 'pending',
    )!;
    expect(revision.workspaceId).toBe('ws-other');
    expect(revision.sessionId).toBe(SESSION);
  });
});


describe('经验包导出与导入', () => {
  it('导出全部与单条经验包，携带触发词、检索词、标签与正文', async () => {
    const { skillId } = await seedApprovedSkill();
    const state = await getState(harness.scope, WS);
    const original = state.skills[0]!;
    const dir = join(dataDir, '导出 目录');
    mkdirSync(dir, { recursive: true });

    const allPath = join(dir, '全部经验.zhijian.json');
    const allToken = harness.registerSave(allPath);
    const allResult = await exportExperiencePackage(
      harness.scope,
      WS,
      allToken,
    );
    expect(allResult.count).toBe(1);
    expect(allResult.fileName).toBe('全部经验.zhijian.json');
    expect(allResult.bytes).toBeGreaterThan(0);

    const parsed = parseExperiencePackageText(readFileSync(allPath, 'utf8'));
    expect(parsed.source.pluginId).toBe('autonomous-learning');
    expect(parsed.source.pluginName).toBe('知鉴');
    expect(parsed.skills).toHaveLength(1);
    const exported = parsed.skills[0]!;
    expect(exported.name).toBe(original.name);
    expect(exported.title).toBe(original.title);
    expect(exported.description).toBe(original.description);
    expect(exported.triggers).toEqual(original.triggers);
    expect(exported.searchHints).toEqual(original.searchHints);
    expect(exported.tags).toEqual(original.tags);
    expect(exported.body).toBe(original.body);
    expect(exported.version).toBe(original.version);
    expect(exported.enabled).toBe(original.enabled);
    expect(exported.sourcePrompt).toBe(original.sourcePrompt);
    expect('stats' in exported).toBe(false);

    const singlePath = join(dir, '单条经验.zhijian.json');
    const singleResult = await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(singlePath),
      [skillId],
    );
    expect(singleResult.count).toBe(1);
    expect(singleResult.fileName).toBe('单条经验.zhijian.json');
    expect(
      parseExperiencePackageText(readFileSync(singlePath, 'utf8')).skills[0]!
        .title,
    ).toBe(original.title);
  });

  it('导出校验令牌、经验是否存在与空库', async () => {
    await expect(
      exportExperiencePackage(harness.scope, WS, 'bad-token'),
    ).rejects.toThrow('缺少有效的保存文件令牌');
    await expect(
      exportExperiencePackage(harness.scope, WS, 'save:unknown'),
    ).rejects.toThrow('保存位置已失效');

    const emptyPath = join(dataDir, 'empty.zhijian.json');
    await expect(
      exportExperiencePackage(
        harness.scope,
        WS,
        harness.registerSave(emptyPath),
      ),
    ).rejects.toThrow('当前没有可导出的经验');

    const { skillId } = await seedApprovedSkill();
    await expect(
      exportExperiencePackage(
        harness.scope,
        WS,
        harness.registerSave(join(dataDir, 'missing.zhijian.json')),
        ['skill-missing'],
      ),
    ).rejects.toThrow('部分经验不存在或已被删除');
    expect(skillId).toBeTruthy();
  });

  it('预览识别冲突，skip 跳过重复项，rename 生成新技能名与标题后缀', async () => {
    const { skillId } = await seedApprovedSkill();
    const original = (await getState(harness.scope, WS)).skills[0]!;
    const packagePath = join(dataDir, 'share.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    const inputToken = harness.registerInput(packagePath);

    const preview = await previewExperiencePackage(
      harness.scope,
      WS,
      inputToken,
    );
    expect(preview.skillCount).toBe(1);
    expect(preview.newCount).toBe(0);
    expect(preview.conflictCount).toBe(1);
    expect(preview.source.pluginName).toBe('知鉴');
    expect(preview.skills[0]!.name).toBe(original.name);
    expect(preview.skills[0]!.triggers).toEqual(original.triggers);
    expect(preview.skills[0]!.searchHints).toEqual(original.searchHints);
    expect(preview.skills[0]!.tags).toEqual(original.tags);
    expect(preview.skills[0]!.bodyChars).toBeGreaterThan(0);
    const conflict = preview.skills[0]!.conflict!;
    expect(conflict.source).toBe('library');
    expect(conflict.existingSkillId).toBe(skillId);
    expect(conflict.reasons).toEqual(
      expect.arrayContaining(['技能名相同', '标题相同', '正文相同']),
    );

    harness.events.length = 0;
    harness.refreshes.length = 0;
    const skipped = await importExperiencePackage(
      harness.scope,
      WS,
      inputToken,
      'skip',
    );
    expect(skipped.imported).toBe(0);
    expect(skipped.skipped).toBe(1);
    expect(skipped.renamed).toBe(0);
    expect(skipped.state.skills).toHaveLength(1);
    expect(skipped.skippedSkills[0]!.title).toBe(original.title);
    expect(skipped.skippedSkills[0]!.reason).toContain('与现有经验');
    expect(harness.events).toHaveLength(0);
    expect(harness.refreshes).toHaveLength(0);

    harness.events.length = 0;
    harness.refreshes.length = 0;
    const renamed = await importExperiencePackage(
      harness.scope,
      WS,
      inputToken,
      'rename',
    );
    expect(renamed.imported).toBe(1);
    expect(renamed.skipped).toBe(0);
    expect(renamed.renamed).toBe(1);
    expect(renamed.state.skills).toHaveLength(2);
    const copy = renamed.state.skills.find((item) => item.id !== skillId)!;
    expect(copy.name).toBe('learned-weekly-report-2');
    expect(copy.title).toBe('周报整理流程（导入）');
    expect(copy.description).toBe(original.description);
    expect(copy.triggers).toEqual(original.triggers);
    expect(copy.searchHints).toEqual(original.searchHints);
    expect(copy.tags).toEqual(original.tags);
    expect(copy.body).toBe(original.body);
    expect(copy.sourcePrompt).toBe(original.sourcePrompt);
    expect(copy.sourceSessionId).toBe('');
    expect(copy.version).toBe(1);
    expect(copy.enabled).toBe(true);
    expect(copy.needsOptimization).toBe(false);
    expect(copy.stats).toEqual({
      matched: 0,
      injected: 0,
      useful: 0,
      useless: 0,
    });
    expect(existsSync(join(skillDir(dataDir, copy.name), 'SKILL.md'))).toBe(
      true,
    );
    expect(
      harness.events.some(
        (event) =>
          (event.data as { type?: string; skillId?: string } | undefined)
            ?.type === 'skill' &&
          (event.data as { skillId?: string }).skillId === copy.id,
      ),
    ).toBe(true);
    expect(harness.refreshes).toContain(WS);
  });

  it('导入空库恢复全部字段并重建运行时技能文件', async () => {
    const { skillId } = await seedApprovedSkill();
    const original = (await getState(harness.scope, WS)).skills[0]!;
    const packagePath = join(dataDir, 'reimport.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    const inputToken = harness.registerInput(packagePath);
    await deleteSkill(harness.scope, WS, skillId);
    expect(existsSync(skillDir(dataDir, original.name))).toBe(false);
    harness.events.length = 0;
    harness.refreshes.length = 0;

    const preview = await previewExperiencePackage(
      harness.scope,
      WS,
      inputToken,
    );
    expect(preview.newCount).toBe(1);
    expect(preview.conflictCount).toBe(0);
    expect(preview.skills[0]!.conflict).toBeNull();

    const result = await importExperiencePackage(
      harness.scope,
      WS,
      inputToken,
    );
    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.renamed).toBe(0);
    expect(result.state.skills).toHaveLength(1);
    const restored = result.state.skills[0]!;
    expect(restored.name).toBe(original.name);
    expect(restored.title).toBe(original.title);
    expect(restored.description).toBe(original.description);
    expect(restored.triggers).toEqual(original.triggers);
    expect(restored.searchHints).toEqual(original.searchHints);
    expect(restored.tags).toEqual(original.tags);
    expect(restored.body).toBe(original.body);
    expect(restored.sourcePrompt).toBe(original.sourcePrompt);
    expect(restored.stats.injected).toBe(0);
    expect(restored.version).toBe(1);
    expect(
      readFileSync(join(skillDir(dataDir, restored.name), 'SKILL.md'), 'utf8'),
    ).toContain('周报整理流程');
    expect(harness.refreshes).toContain(WS);
  });

  it('导入沿用停用状态且不为停用经验生成技能文件', async () => {
    const { skillId } = await seedApprovedSkill();
    await toggleSkill(harness.scope, WS, skillId, false);
    const original = (await getState(harness.scope, WS)).skills[0]!;
    expect(original.enabled).toBe(false);
    const packagePath = join(dataDir, 'disabled.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    await deleteSkill(harness.scope, WS, skillId);
    const result = await importExperiencePackage(
      harness.scope,
      WS,
      harness.registerInput(packagePath),
    );
    const restored = result.state.skills[0]!;
    expect(restored.enabled).toBe(false);
    expect(restored.name).toBe(original.name);
    expect(existsSync(skillDir(dataDir, restored.name))).toBe(false);
  });

  it('拒绝损坏、错误格式、超大文件与非法令牌', async () => {
    const { skillId } = await seedApprovedSkill();
    const packagePath = join(dataDir, 'tampered.zhijian.json');
    await exportExperiencePackage(
      harness.scope,
      WS,
      harness.registerSave(packagePath),
    );
    const raw = JSON.parse(readFileSync(packagePath, 'utf8')) as Record<
      string,
      unknown
    >;
    (raw['skills'] as Array<Record<string, unknown>>)[0]!['title'] = '被修改';
    writeFileSync(packagePath, JSON.stringify(raw, null, 2), 'utf8');
    const tamperedToken = harness.registerInput(packagePath);
    await expect(
      previewExperiencePackage(harness.scope, WS, tamperedToken),
    ).rejects.toThrow('完整性校验失败');
    await expect(
      importExperiencePackage(harness.scope, WS, tamperedToken),
    ).rejects.toThrow('完整性校验失败');

    const badJsonPath = join(dataDir, 'bad.json');
    writeFileSync(badJsonPath, '{oops', 'utf8');
    await expect(
      previewExperiencePackage(
        harness.scope,
        WS,
        harness.registerInput(badJsonPath),
      ),
    ).rejects.toThrow('不是有效的 JSON 文件');

    const wrongFormatPath = join(dataDir, 'other.json');
    writeFileSync(wrongFormatPath, JSON.stringify({ format: 'other' }), 'utf8');
    await expect(
      previewExperiencePackage(
        harness.scope,
        WS,
        harness.registerInput(wrongFormatPath),
      ),
    ).rejects.toThrow('无法识别该文件');

    const bigPath = join(dataDir, 'big.zhijian.json');
    writeFileSync(bigPath, Buffer.alloc(MAX_PACKAGE_FILE_BYTES + 1, 0x20));
    await expect(
      previewExperiencePackage(
        harness.scope,
        WS,
        harness.registerInput(bigPath),
      ),
    ).rejects.toThrow('经验包文件过大');

    await expect(
      previewExperiencePackage(harness.scope, WS, 'not-a-token'),
    ).rejects.toThrow('缺少有效的导入文件令牌');
    await expect(
      previewExperiencePackage(harness.scope, WS, 'in:missing'),
    ).rejects.toThrow('导入文件已失效');
    await expect(
      importExperiencePackage(
        harness.scope,
        WS,
        harness.registerInput(packagePath),
        'overwrite' as never,
      ),
    ).rejects.toThrow('不支持的导入冲突处理策略');

    expect((await getState(harness.scope, WS)).skills).toHaveLength(1);
    expect(skillId).toBeTruthy();
  });
});

describe('自定义经验 Markdown 解析', () => {
  const MARKDOWN_TEXT = '# 周报流程\n\n1. 汇总进展\n2. 核对风险\n';
  const MARKDOWN_BODY =
    '## 适用场景\n每周五整理周报。\n\n## 步骤\n1. 汇总进展\n2. 核对风险';
  const MARKDOWN_RESPONSE = JSON.stringify({
    title: '周报整理流程',
    description: '把本周工作记录整理成结构化周报',
    triggers: ['周报', '工作总结'],
    searchHints: ['周报怎么写', 'weekly report'],
    tags: ['周报', '汇报'],
    body: MARKDOWN_BODY,
  });

  it('调用模型把 Markdown 解析为经验字段，不写库也不创建候选', async () => {
    harness.setModel(async (input) => {
      expect(input.system).toContain('只输出一个 JSON 对象');
      expect(input.prompt).toContain('文件名：周报整理.md');
      expect(input.prompt).toContain('# 周报流程');
      return MARKDOWN_RESPONSE;
    });
    const parsed = await parseMarkdownExperience(
      harness.scope,
      WS,
      '周报整理.md',
      MARKDOWN_TEXT,
    );
    expect(parsed).toEqual(JSON.parse(MARKDOWN_RESPONSE));
    expect(harness.modelInputs).toHaveLength(1);
    expect(harness.modelInputs[0]!.timeoutMs).toBe(90_000);
    // 解析只返回字段，不产生候选、经验或技能文件。
    expect(loadCandidates(dataDir)).toHaveLength(0);
    expect(loadLibrary(dataDir)).toHaveLength(0);
    expect(lastLogEntry('markdown-parse.start')!.data).toMatchObject({
      workspaceId: WS,
      fileName: '周报整理.md',
      textChars: MARKDOWN_TEXT.length,
    });
    expect(lastLogEntry('model.start')!.data).toMatchObject({
      purpose: 'markdown-parse',
      fileName: '周报整理.md',
      textChars: MARKDOWN_TEXT.length,
    });
    expect(lastLogEntry('model.done')!.data.purpose).toBe('markdown-parse');
    expect(lastLogEntry('markdown-parse.done')!.data).toMatchObject({
      workspaceId: WS,
      fileName: '周报整理.md',
      textChars: MARKDOWN_TEXT.length,
      title: '周报整理流程',
      fieldChars: {
        title: '周报整理流程'.length,
        description: '把本周工作记录整理成结构化周报'.length,
        body: MARKDOWN_BODY.length,
      },
      listCounts: { triggers: 2, searchHints: 2, tags: 2 },
    });
  });

  it('校验文件名、空内容、长度与工作区，不调用模型', async () => {
    await expect(
      parseMarkdownExperience(harness.scope, WS, '经验.txt', '正文'),
    ).rejects.toThrow('仅支持解析 .md 或 .markdown 文档');
    await expect(
      parseMarkdownExperience(harness.scope, WS, '  ', '正文'),
    ).rejects.toThrow('缺少文档文件名');
    await expect(
      parseMarkdownExperience(harness.scope, WS, '经验.md', '   \n'),
    ).rejects.toThrow('Markdown 文档内容为空');
    await expect(
      parseMarkdownExperience(
        harness.scope,
        WS,
        '经验.md',
        '字'.repeat(MARKDOWN_EXPERIENCE_MAX_CHARS + 1),
      ),
    ).rejects.toThrow('Markdown 文档过大');
    await expect(
      parseMarkdownExperience(harness.scope, 'bad id', '经验.md', '正文'),
    ).rejects.toThrow('非法的工作区标识');
    expect(harness.modelInputs).toHaveLength(0);
  });

  it('模型失败或输出无法解析时抛出清晰错误并记录日志', async () => {
    harness.setModel(async () => {
      throw new Error('模型超时');
    });
    await expect(
      parseMarkdownExperience(harness.scope, WS, '经验.md', '# 经验'),
    ).rejects.toThrow('模型调用失败：模型超时');
    expect(lastLogEntry('markdown-parse.error')!.data).toMatchObject({
      workspaceId: WS,
      fileName: '经验.md',
      stage: 'model',
      error: '模型超时',
    });
    expect(lastLogEntry('model.error')!.data.purpose).toBe('markdown-parse');

    harness.setModel(async () => '不是 JSON');
    await expect(
      parseMarkdownExperience(harness.scope, WS, '经验.md', '# 经验'),
    ).rejects.toThrow('模型输出无法解析为经验 JSON');
    expect(lastLogEntry('markdown-parse.parse-error')!.data).toMatchObject({
      workspaceId: WS,
      fileName: '经验.md',
      responseChars: '不是 JSON'.length,
    });
    expect(loadCandidates(dataDir)).toHaveLength(0);
  });

  it('页面命令 parseExperienceMarkdown 只对页面开放并返回解析结果', async () => {
    const command =
      workstudio.commands['autonomous-learning.parseExperienceMarkdown'];
    expect(command.expose).toEqual({ agent: false });
    expect(Object.keys(command.args)).toEqual([
      'workspaceId',
      'fileName',
      'text',
    ]);
    harness.setModel(async () => MARKDOWN_RESPONSE);
    await workstudio.lifecycle?.activate?.(harness.scope);
    try {
      const result = await command.run(
        {
          ref: 'autonomous://',
          workspaceId: WS,
          fileName: '周报整理.md',
          text: MARKDOWN_TEXT,
        },
        {} as PluginContext,
      );
      expect(result).toEqual(JSON.parse(MARKDOWN_RESPONSE));
    } finally {
      await workstudio.lifecycle?.deactivate?.(harness.scope);
    }
  });
});

describe('稳定性与输入边界修复', () => {
  it('readSettings 对 null、空串、布尔、NaN 等异常数字设置回退默认值', () => {
    harness.settings.set('threshold', null);
    harness.settings.set('maxInject', '');
    harness.settings.set('maxChars', true);
    expect(readSettings(harness.scope)).toMatchObject({
      threshold: 0.55,
      maxInject: 2,
      maxChars: 2400,
    });

    // 合法的数字字符串仍兼容并参与范围钳制。
    harness.settings.set('threshold', '0.70');
    harness.settings.set('maxInject', '3');
    harness.settings.set('maxChars', '1200');
    expect(readSettings(harness.scope)).toMatchObject({
      threshold: 0.7,
      maxInject: 3,
      maxChars: 1200,
    });

    harness.settings.set('threshold', Number.NaN);
    harness.settings.set('maxInject', []);
    harness.settings.set('maxChars', '   ');
    expect(readSettings(harness.scope)).toMatchObject({
      threshold: 0.55,
      maxInject: 2,
      maxChars: 2400,
    });
  });

  it('distillSession 拒绝点号、路径片段、空白与超长会话 id', async () => {
    for (const bad of ['.', '..', '../evil', 'a/b', 'a b', 'x'.repeat(129)]) {
      await expect(distillSession(harness.scope, WS, bad)).rejects.toThrow(
        '缺少或非法的会话 id',
      );
    }
    harness.setTrace(goodTrace);
    const ok = await distillSession(harness.scope, WS, 'session-ok_1.2');
    expect(ok.outcome).toBe('candidate-created');
  });

  it('语义复核期间经验被停用时写入前校验拦截注入，且不累计统计', async () => {
    const { skillId } = await seedApprovedSkill();
    harness.setModel(async (input) => {
      if (input.system?.includes('相关性复核员')) {
        await toggleSkill(harness.scope, WS, skillId, false);
      }
      return semanticPassResponse(input);
    });
    const contexts = await handleBeforeTurn(turnStart(), harness.scope);
    expect(contexts).toEqual([]);
    const state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    expect(decision.decision).toBe('none');
    expect(decision.summary).toContain('写入前校验');
    const row = decision.considered.find((item) => item.skillId === skillId)!;
    expect(row.injected).toBe(false);
    expect(row.reasons.at(-1)).toContain('已停用或进入待优化');
    expect(
      state.skills.find((item) => item.id === skillId)!.stats,
    ).toMatchObject({ matched: 0, injected: 0 });
  });

  it('语义复核期间切换为 SKILL 模式或调高阈值时按最新设置拦截', async () => {
    const { skillId } = await seedApprovedSkill();
    harness.setModel(async (input) => {
      if (input.system?.includes('相关性复核员')) {
        harness.settings.set('matchMode', 'skill-list');
      }
      return semanticPassResponse(input);
    });
    await expect(handleBeforeTurn(turnStart(), harness.scope)).resolves.toEqual(
      [],
    );
    let state = await getState(harness.scope, WS);
    expect(state.decisions[0]!.considered[0]!.reasons.at(-1)).toContain(
      '匹配方式已切换为 SKILL',
    );
    expect(
      state.skills.find((item) => item.id === skillId)!.stats.injected,
    ).toBe(0);

    harness.settings.set('matchMode', 'inject');
    harness.setModel(async (input) => {
      if (input.system?.includes('相关性复核员')) {
        harness.settings.set('threshold', 0.99);
      }
      return semanticPassResponse(input);
    });
    await expect(handleBeforeTurn(turnStart(), harness.scope)).resolves.toEqual(
      [],
    );
    state = await getState(harness.scope, WS);
    expect(state.decisions[0]!.threshold).toBe(0.95);
    expect(state.decisions[0]!.considered[0]!.reasons.at(-1)).toContain(
      '匹配阈值已调整为 0.95',
    );
    expect(
      state.skills.find((item) => item.id === skillId)!.stats.injected,
    ).toBe(0);
  });

  it('语义复核期间经验内容被编辑时放弃过期候选', async () => {
    const { skillId } = await seedApprovedSkill();
    const original = (await getState(harness.scope, WS)).skills[0]!;
    harness.setModel(async (input) => {
      if (input.system?.includes('相关性复核员')) {
        await updateSkill(harness.scope, WS, skillId, {
          title: original.title,
          description: original.description,
          triggers: original.triggers,
          searchHints: original.searchHints,
          tags: original.tags,
          body: '## 复核期间的新正文',
        });
      }
      return semanticPassResponse(input);
    });
    await expect(handleBeforeTurn(turnStart(), harness.scope)).resolves.toEqual(
      [],
    );
    const state = await getState(harness.scope, WS);
    expect(state.decisions[0]!.considered[0]!.reasons.at(-1)).toContain(
      '复核期间经验内容已更新',
    );
    expect(
      state.skills.find((item) => item.id === skillId)!.stats.injected,
    ).toBe(0);
  });

  it('生成修订期间原经验被手动编辑时放弃旧修订候选', async () => {
    const { skillId, decisionId } = await seedUselessDecision();
    const original = (await getState(harness.scope, WS)).skills.find(
      (item) => item.id === skillId,
    )!;
    harness.setModel(async (input) => {
      if (input.system?.includes('经验修订助手')) {
        await updateSkill(harness.scope, WS, skillId, {
          title: original.title,
          description: original.description,
          triggers: original.triggers,
          searchHints: original.searchHints,
          tags: original.tags,
          body: '## 适用场景\n手动编辑后的新正文',
        });
      }
      return REVISION_RESPONSE;
    });
    const result = await reviseSkill(harness.scope, WS, decisionId, skillId);
    expect(result.outcome).toBe('no-revision');
    expect(result.detail).toContain('经验内容在生成修订期间已更新');
    const state = result.state;
    expect(
      state.candidates.some(
        (item) => item.type === 'revision' && item.status === 'pending',
      ),
    ).toBe(false);
    const skill = state.skills.find((item) => item.id === skillId)!;
    expect(skill.version).toBe(original.version + 1);
    expect(skill.body).toContain('手动编辑后的新正文');
    expect(skill.needsOptimization).toBe(false);
  });

  it('批准修订后自动关闭同一经验的其他待审核修订候选', async () => {
    const { skillId } = await seedUselessDecision();
    const makeRevision = (id: string, title: string): Candidate => ({
      id,
      type: 'revision',
      status: 'pending',
      createdAt: 100,
      workspaceId: WS,
      sessionId: SESSION,
      prompt: PROMPT,
      title,
      description: '把本周工作记录整理成结构化周报',
      slug: 'weekly-report',
      tags: ['周报'],
      triggers: ['周报'],
      searchHints: [],
      body: '## 步骤\n新正文',
      confidence: 0.8,
      evidence: '',
      revisionOfSkillId: skillId,
      revisionSummary: '补充步骤',
    });
    withLibraryTx(dataDir, (store) => {
      store.insertCandidate(makeRevision('cand-rev-1', '修订一'));
      store.insertCandidate(makeRevision('cand-rev-2', '修订二'));
    });
    const state = await approveCandidate(harness.scope, WS, 'cand-rev-1');
    const first = state.candidates.find((item) => item.id === 'cand-rev-1')!;
    const second = state.candidates.find((item) => item.id === 'cand-rev-2')!;
    expect(first.status).toBe('approved');
    expect(second.status).toBe('rejected');
    expect(second.rejectReason).toContain('另一条修订已批准');
    expect(
      state.skills.find((item) => item.id === skillId)!.body,
    ).toContain('新正文');
  });

  it('经验删除后提交 mismatch 不再写入孤儿话术屏蔽记录', async () => {
    const { skillId } = await seedApprovedSkill();
    await handleBeforeTurn(turnStart(), harness.scope);
    let state = await getState(harness.scope, WS);
    const decision = state.decisions[0]!;
    await deleteSkill(harness.scope, WS, skillId);
    state = await submitFeedback(
      harness.scope,
      WS,
      decision.id,
      skillId,
      'mismatch',
    );
    const promptKey = promptFeedbackKey(decision.prompt);
    withLibraryStore(dataDir, (store) => {
      expect(store.listPromptExcludedSkillIds(promptKey)).toEqual([]);
    });
    expect(
      state.decisions[0]!.considered.find((row) => row.skillId === skillId)
        ?.feedback,
    ).toBe('mismatch');
  });
});
