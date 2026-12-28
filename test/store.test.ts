import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  exposedSkillDir,
  hasExposedSkillFiles,
  isValidSkillName,
  isValidWorkspaceId,
  listWorkspaceIds,
  loadCandidates,
  loadCollections,
  loadDecisions,
  loadLibrary,
  reconcileSkills,
  removeSkillMarkdown,
  renderSkillMarkdown,
  saveCandidates,
  saveCollections,
  saveDecisions,
  saveLibrary,
  skillDir,
  skillsDir,
  syncSkillMarkdown,
  withLibraryLock,
  withLibraryStore,
  withLibraryTx,
  writeExposedSkillMarkdown,
  writeSkillMarkdown,
} from '../src/engine/store.ts';
import type {
  Candidate,
  CollectionRecord,
  LearnedSkill,
  RecallDecision,
} from '../src/shared/types.ts';

let dataDir = '';
const WS = 'ws-demo';

function makeSkill(overrides: Partial<LearnedSkill> = {}): LearnedSkill {
  return {
    id: 'skill-1',
    name: 'learned-demo',
    title: '演示经验',
    description: '演示描述：包含冒号与"引号"',
    tags: ['演示'],
    triggers: ['演示'],
    searchHints: ['怎么演示', 'demo'],
    body: '## 适用场景\n测试。',
    createdAt: 1,
    updatedAt: 2,
    sourceSessionId: 'session-1',
    sourcePrompt: '演示请求',
    enabled: true,
    matchMode: 'inherit',
    needsOptimization: false,
    version: 1,
    stats: { matched: 0, injected: 0, useful: 0, useless: 0 },
    ...overrides,
  };
}

function makeCandidate(index: number, status: Candidate['status']): Candidate {
  return {
    id: `cand-${index}`,
    type: 'new',
    status,
    createdAt: index,
    workspaceId: WS,
    sessionId: 'session-1',
    prompt: '请求',
    title: `候选 ${index}`,
    description: '候选描述',
    slug: `cand-${index}`,
    tags: [],
    triggers: [],
    searchHints: ['候选同义词'],
    body: '候选正文',
    confidence: 0.7,
    evidence: '',
  };
}

function makeLegacyDecision(): RecallDecision {
  const skill = makeSkill();
  return {
    id: 'dec-legacy',
    at: 1000,
    workspaceId: WS,
    sessionId: 'session-1',
    prompt: '演示请求',
    threshold: 0.35,
    considered: [
      {
        skillId: skill.id,
        name: skill.name,
        title: skill.title,
        score: 0.93,
        passed: true,
        injected: true,
        reasons: ['触发词命中'],
        feedback: 'useful',
      },
    ],
    decision: 'injected',
    summary: '注入 1 条',
    injectedChars: 120,
  };
}

function makeLegacyCollection(): CollectionRecord {
  return {
    id: 'col-legacy',
    at: 1001,
    workspaceId: WS,
    sessionId: 'session-1',
    prompt: '演示请求',
    outcome: 'candidate-created',
    detail: '提炼出候选',
    candidateId: 'cand-1',
    origin: 'session',
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'autonomous-learning-store-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('标识校验与路径', () => {
  it('workspaceId 只接受安全的目录名', () => {
    expect(isValidWorkspaceId('ws-demo')).toBe(true);
    expect(isValidWorkspaceId('a.b_c-1')).toBe(true);
    expect(isValidWorkspaceId('..')).toBe(false);
    expect(isValidWorkspaceId('.')).toBe(false);
    expect(isValidWorkspaceId('../evil')).toBe(false);
    expect(isValidWorkspaceId('a/b')).toBe(false);
    expect(isValidWorkspaceId('')).toBe(false);
    expect(isValidWorkspaceId(123)).toBe(false);
  });

  it('技能名校验', () => {
    expect(isValidSkillName('learned-demo')).toBe(true);
    expect(isValidSkillName('ab')).toBe(true);
    expect(isValidSkillName('a')).toBe(false);
    expect(isValidSkillName('-abc')).toBe(false);
    expect(isValidSkillName('abc-')).toBe(false);
    expect(isValidSkillName('a--b')).toBe(false);
    expect(isValidSkillName('Learned-Demo')).toBe(false);
    expect(isValidSkillName('a'.repeat(65))).toBe(false);
  });

  it('dataDir 为空或技能名非法时抛错', () => {
    expect(() => skillsDir('')).toThrow('插件数据目录不可用');
    expect(() => skillDir('', 'learned-demo')).toThrow('插件数据目录不可用');
    expect(() => skillDir(dataDir, 'Bad Name')).toThrow('非法的技能名');
    expect(skillDir(dataDir, 'learned-demo')).toBe(
      join(dataDir, 'skills', 'learned-demo'),
    );
  });
});

describe('SKILL.md 渲染与全局运行时目录', () => {
  it('frontmatter 对 description 做安全转义，且不包含提问建议', () => {
    const markdown = renderSkillMarkdown({
      name: 'learned-demo',
      title: '#  演示经验 ',
      description: '演示描述：包含冒号与"引号"',
      body: '\n## 适用场景\n测试。\n',
    });
    expect(markdown).toContain('name: learned-demo');
    expect(markdown).toContain('description: "演示描述：包含冒号与\\"引号\\""');
    expect(markdown).toContain('# 演示经验');
    expect(markdown).toContain('## 适用场景');
    expect(markdown).not.toContain('提问建议');
  });

  it('非法技能名拒绝渲染', () => {
    expect(() =>
      renderSkillMarkdown({ name: 'Bad Name', title: '标题', description: '', body: '' }),
    ).toThrow('非法的技能名');
  });

  it('写入、删除与对账全局技能目录', () => {
    writeSkillMarkdown(dataDir, makeSkill());
    const file = join(skillDir(dataDir, 'learned-demo'), 'SKILL.md');
    expect(readFileSync(file, 'utf8')).toContain('name: learned-demo');

    // 目录里残留一个未登记的旧技能目录，对账后应被清理。
    const staleDir = join(dataDir, 'skills', 'learned-stale');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, 'SKILL.md'), 'old', 'utf8');

    const disabled = makeSkill({
      id: 'skill-2',
      name: 'learned-disabled',
      enabled: false,
    });
    reconcileSkills(dataDir, [makeSkill(), disabled], 'inject');
    expect(existsSync(file)).toBe(true);
    expect(existsSync(staleDir)).toBe(false);

    // 停用后对账会移除其目录。
    reconcileSkills(dataDir, [disabled], 'inject');
    expect(existsSync(file)).toBe(false);
    expect(existsSync(skillDir(dataDir, 'learned-disabled'))).toBe(false);

    writeSkillMarkdown(dataDir, makeSkill());
    removeSkillMarkdown(dataDir, 'learned-demo');
    expect(existsSync(skillDir(dataDir, 'learned-demo'))).toBe(false);
    // 非法名字删除是静默忽略。
    expect(() => removeSkillMarkdown(dataDir, 'Bad Name')).not.toThrow();
  });

  it('待优化暂停注入的经验不写入运行时技能目录，重新激活后恢复', () => {
    const paused = makeSkill({ needsOptimization: true });
    writeSkillMarkdown(dataDir, makeSkill());
    reconcileSkills(dataDir, [paused], 'inject');
    expect(existsSync(skillDir(dataDir, 'learned-demo'))).toBe(false);
    reconcileSkills(dataDir, [{ ...paused, needsOptimization: false }], 'inject');
    expect(existsSync(skillDir(dataDir, 'learned-demo'))).toBe(true);
  });

  it('暴露目录只同步生效为 SKILL 模式的启用经验，主设置切换时随之重建', () => {
    const inherit = makeSkill();
    const overrideSkillList = makeSkill({
      id: 'skill-2',
      name: 'learned-list',
      matchMode: 'skill-list',
    });
    const overrideInject = makeSkill({
      id: 'skill-3',
      name: 'learned-inject',
      matchMode: 'inject',
    });
    const disabled = makeSkill({
      id: 'skill-4',
      name: 'learned-off',
      enabled: false,
      matchMode: 'skill-list',
    });
    const paused = makeSkill({
      id: 'skill-5',
      name: 'learned-paused',
      needsOptimization: true,
      matchMode: 'skill-list',
    });
    const exposed = (name: string) =>
      existsSync(join(exposedSkillDir(dataDir, name), 'SKILL.md'));
    const global = (name: string) =>
      existsSync(join(skillDir(dataDir, name), 'SKILL.md'));

    // 主设置为触发词模式：只有单独设为 SKILL 模式的经验暴露。
    reconcileSkills(
      dataDir,
      [inherit, overrideSkillList, overrideInject, disabled, paused],
      'inject',
    );
    expect(global('learned-demo')).toBe(true);
    expect(global('learned-list')).toBe(true);
    expect(global('learned-inject')).toBe(true);
    expect(global('learned-off')).toBe(false);
    expect(global('learned-paused')).toBe(false);
    expect(exposed('learned-demo')).toBe(false);
    expect(exposed('learned-list')).toBe(true);
    expect(exposed('learned-inject')).toBe(false);
    expect(exposed('learned-off')).toBe(false);
    expect(exposed('learned-paused')).toBe(false);
    expect(hasExposedSkillFiles(dataDir)).toBe(true);

    // 主设置为 SKILL 模式：inherit 经验也暴露，单独设为触发词模式的经验不暴露。
    reconcileSkills(
      dataDir,
      [inherit, overrideSkillList, overrideInject, disabled, paused],
      'skill-list',
    );
    expect(exposed('learned-demo')).toBe(true);
    expect(exposed('learned-list')).toBe(true);
    expect(exposed('learned-inject')).toBe(false);
    expect(global('learned-inject')).toBe(true);

    // 暴露目录中残留的未登记技能目录会被清理。
    const stale = join(exposedSkillDir(dataDir, 'learned-stale'), 'SKILL.md');
    writeExposedSkillMarkdown(dataDir, makeSkill({ name: 'learned-stale' }));
    expect(existsSync(stale)).toBe(true);
    reconcileSkills(dataDir, [inherit], 'inject');
    expect(existsSync(stale)).toBe(false);
    expect(exposed('learned-demo')).toBe(false);
    expect(hasExposedSkillFiles(dataDir)).toBe(false);
  });

  it('syncSkillMarkdown 按活跃与暴露状态写删两处目录，删除经验同时清理暴露副本', () => {
    const skill = makeSkill({ matchMode: 'skill-list' });
    const exposedFile = join(exposedSkillDir(dataDir, skill.name), 'SKILL.md');
    const globalFile = join(skillDir(dataDir, skill.name), 'SKILL.md');

    syncSkillMarkdown(dataDir, skill, { active: true, exposed: true });
    expect(existsSync(globalFile)).toBe(true);
    expect(existsSync(exposedFile)).toBe(true);

    syncSkillMarkdown(dataDir, skill, { active: true, exposed: false });
    expect(existsSync(globalFile)).toBe(true);
    expect(existsSync(exposedFile)).toBe(false);

    syncSkillMarkdown(dataDir, skill, { active: true, exposed: true });
    syncSkillMarkdown(dataDir, skill, { active: false, exposed: true });
    expect(existsSync(globalFile)).toBe(false);
    expect(existsSync(exposedFile)).toBe(false);

    syncSkillMarkdown(dataDir, skill, { active: true, exposed: true });
    removeSkillMarkdown(dataDir, skill.name);
    expect(existsSync(globalFile)).toBe(false);
    expect(existsSync(exposedFile)).toBe(false);
  });
});

describe('持久化读写', () => {
  it('全局经验库保存与读取往返', () => {
    const skills = [
      makeSkill(),
      makeSkill({
        id: 'skill-2',
        name: 'learned-two',
        matchMode: 'skill-list',
        stats: { matched: 1, injected: 2, useful: 3, useless: 4, lastUsedAt: 99 },
      }),
    ];
    saveLibrary(dataDir, skills);
    expect(loadLibrary(dataDir)).toEqual(skills);
  });

  it('v1 数据库自动升级到最新 schema，旧经验与候选的 searchHints 为空数组', () => {
    const db = new DatabaseSync(join(dataDir, 'library.db'));
    try {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          tags TEXT NOT NULL,
          triggers TEXT NOT NULL,
          body TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          source_session_id TEXT NOT NULL DEFAULT '',
          source_prompt TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          stat_matched INTEGER NOT NULL DEFAULT 0,
          stat_injected INTEGER NOT NULL DEFAULT 0,
          stat_useful INTEGER NOT NULL DEFAULT 0,
          stat_useless INTEGER NOT NULL DEFAULT 0,
          stat_last_used_at INTEGER
        );
        CREATE TABLE candidates (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          decided_at INTEGER,
          workspace_id TEXT NOT NULL DEFAULT '',
          session_id TEXT NOT NULL DEFAULT '',
          prompt TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          slug TEXT NOT NULL DEFAULT 'exp',
          tags TEXT NOT NULL,
          triggers TEXT NOT NULL,
          body TEXT NOT NULL,
          confidence REAL NOT NULL DEFAULT 0.6,
          evidence TEXT NOT NULL DEFAULT '',
          skill_id TEXT,
          reject_reason TEXT
        );
        PRAGMA user_version = 1;
      `);
      db.prepare(
        `INSERT INTO skills (
          id, name, title, description, tags, triggers, body,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('skill-old', 'learned-old', '旧经验', '旧描述', '["旧"]', '["旧"]', '旧正文', 1, 2);
      db.prepare(
        `INSERT INTO candidates (
          id, status, created_at, title, description, tags, triggers, body
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('cand-old', 'pending', 3, '旧候选', '旧描述', '[]', '[]', '旧正文');
    } finally {
      db.close();
    }

    withLibraryStore(dataDir, (store) => {
      const skill = store.getSkill('skill-old')!;
      expect(skill.searchHints).toEqual([]);
      expect(skill.matchMode).toBe('inherit');
      expect(store.getCandidate('cand-old')!.searchHints).toEqual([]);
      store.updateSkill({ ...skill, searchHints: ['怎么整理周报', '周报'] });
      const candidate = store.getCandidate('cand-old')!;
      store.updateCandidate({ ...candidate, searchHints: ['候选关键词'] });
    });
    expect(loadLibrary(dataDir)[0]!.searchHints).toEqual(['怎么整理周报', '周报']);
    expect(loadCandidates(dataDir)[0]!.searchHints).toEqual(['候选关键词']);

    const check = new DatabaseSync(join(dataDir, 'library.db'));
    try {
      const row = check.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(row.user_version).toBe(5);
      const table = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'prompt_exclusions'",
        )
        .get() as { name: string } | undefined;
      expect(table?.name).toBe('prompt_exclusions');
      const versionsTable = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skill_versions'",
        )
        .get() as { name: string } | undefined;
      expect(versionsTable?.name).toBe('skill_versions');
      const skillColumns = (
        check.prepare('PRAGMA table_info(skills)').all() as Array<{ name: string }>
      ).map((column) => column.name);
      expect(skillColumns).toContain('needs_optimization');
      expect(skillColumns).toContain('version');
      expect(skillColumns).toContain('match_mode');
      const candidateColumns = (
        check.prepare('PRAGMA table_info(candidates)').all() as Array<{ name: string }>
      ).map((column) => column.name);
      expect(candidateColumns).toContain('type');
      expect(candidateColumns).toContain('revision_of_skill_id');
      expect(candidateColumns).toContain('revision_summary');
    } finally {
      check.close();
    }
  });

  it('话术屏蔽按规范化话术保存与撤销，删除经验时同步清理', () => {
    withLibraryStore(dataDir, (store) => {
      store.insertSkill(makeSkill());
      store.savePromptExclusion('帮我整理周报', 'skill-1', '帮我整理周报', 100);
      store.savePromptExclusion('另一句话术', 'skill-1', '另一句话术', 101);
      expect(store.listPromptExcludedSkillIds('帮我整理周报')).toEqual(['skill-1']);
      expect(store.listPromptExcludedSkillIds('不存在的话术')).toEqual([]);
    });
    withLibraryStore(dataDir, (store) => {
      store.deletePromptExclusion('帮我整理周报', 'skill-1');
      expect(store.listPromptExcludedSkillIds('帮我整理周报')).toEqual([]);
      expect(store.listPromptExcludedSkillIds('另一句话术')).toEqual(['skill-1']);
      store.deleteSkill('skill-1');
      expect(store.listPromptExcludedSkillIds('另一句话术')).toEqual([]);
    });
  });

  it('损坏的旧版 JSON 迁移时按空数据处理，并备份旧目录', () => {
    const dir = join(dataDir, 'workspaces', WS);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'library.json'), '{ bad json', 'utf8');
    expect(loadLibrary(dataDir)).toEqual([]);
    // 旧版工作区目录已整体备份，正式数据源切换为全局 library.db。
    expect(existsSync(join(dataDir, 'workspaces'))).toBe(false);
    expect(existsSync(join(dataDir, 'legacy-workspaces', WS, 'library.json'))).toBe(true);
    expect(existsSync(join(dataDir, 'library.db'))).toBe(true);
  });

  it('旧版 JSON 迁移时忽略非法条目并保留合法条目', () => {
    const dir = join(dataDir, 'workspaces', WS);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'library.json'),
      JSON.stringify({
        version: 1,
        skills: [
          { id: 'broken', name: 'Bad Name', title: 'x', body: 'y' },
          { id: 'ok', name: 'learned-ok', title: '标题', description: '', body: '正文' },
        ],
      }),
      'utf8',
    );
    const loaded = loadLibrary(dataDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.name).toBe('learned-ok');
    expect(loaded[0]!.enabled).toBe(true);
    expect(loaded[0]!.stats).toEqual({ matched: 0, injected: 0, useful: 0, useless: 0 });
    // 迁移后启用经验会重建到全局技能目录。
    expect(existsSync(join(dataDir, 'skills', 'learned-ok', 'SKILL.md'))).toBe(true);
    // 重复读取不会重复导入。
    expect(loadLibrary(dataDir)).toHaveLength(1);
  });

  it('旧版工作区四类 JSON 全量迁移到全局 SQLite，旧目录备份后不再作为数据源', () => {
    const dir = join(dataDir, 'workspaces', WS);
    mkdirSync(dir, { recursive: true });
    const legacySkill = makeSkill();
    const legacyCandidate = makeCandidate(1, 'pending');
    const legacyDecision = makeLegacyDecision();
    const legacyCollection = makeLegacyCollection();
    writeFileSync(
      join(dir, 'library.json'),
      JSON.stringify({ version: 1, skills: [legacySkill] }),
      'utf8',
    );
    writeFileSync(
      join(dir, 'candidates.json'),
      JSON.stringify({ version: 1, candidates: [legacyCandidate] }),
      'utf8',
    );
    writeFileSync(
      join(dir, 'decisions.json'),
      JSON.stringify({ version: 1, decisions: [legacyDecision] }),
      'utf8',
    );
    writeFileSync(
      join(dir, 'collections.json'),
      JSON.stringify({ version: 1, collections: [legacyCollection] }),
      'utf8',
    );

    expect(loadLibrary(dataDir)).toEqual([legacySkill]);
    expect(loadCandidates(dataDir)).toEqual([legacyCandidate]);
    expect(loadDecisions(dataDir)).toEqual([legacyDecision]);
    expect(loadCollections(dataDir)).toEqual([legacyCollection]);

    for (const name of ['library.json', 'candidates.json', 'decisions.json', 'collections.json']) {
      expect(existsSync(join(dir, name))).toBe(false);
      expect(existsSync(join(dataDir, 'legacy-workspaces', WS, name))).toBe(true);
    }
    expect(existsSync(join(dataDir, 'workspaces'))).toBe(false);
  });

  it('根目录旧版 JSON 迁移到全局库并移到 legacy-json 备份', () => {
    const legacySkill = makeSkill();
    writeFileSync(
      join(dataDir, 'library.json'),
      JSON.stringify({ version: 1, skills: [legacySkill] }),
      'utf8',
    );
    expect(loadLibrary(dataDir)).toEqual([legacySkill]);
    expect(existsSync(join(dataDir, 'library.json'))).toBe(false);
    expect(existsSync(join(dataDir, 'legacy-json', 'library.json'))).toBe(true);
    expect(loadLibrary(dataDir)).toEqual([legacySkill]);
  });

  it('旧版多个工作区 library.db 合并迁移为全局库，删除工作区后经验仍可读取', () => {
    // 先用新 API 生成一份带四类数据的 SQLite 数据库作为旧版工作区库。
    const sourceDir = mkdtempSync(join(tmpdir(), 'autonomous-learning-legacy-db-'));
    try {
      const skill = makeSkill();
      const candidate = makeCandidate(1, 'pending');
      const decision = makeLegacyDecision();
      const collection = makeLegacyCollection();
      saveLibrary(sourceDir, [skill]);
      saveCandidates(sourceDir, [candidate]);
      saveDecisions(sourceDir, [decision]);
      saveCollections(sourceDir, [collection]);
      // 结算 WAL，确保复制单个 db 文件即可包含全部数据。
      const sourceDb = new DatabaseSync(join(sourceDir, 'library.db'));
      sourceDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      sourceDb.close();

      const oldDir = join(dataDir, 'workspaces', 'ws-old');
      mkdirSync(oldDir, { recursive: true });
      cpSync(join(sourceDir, 'library.db'), join(oldDir, 'library.db'));

      // 另一个只有 JSON 的空工作区也一起合并。
      const jsonDir = join(dataDir, 'workspaces', 'ws-json');
      mkdirSync(jsonDir, { recursive: true });
      writeFileSync(
        join(jsonDir, 'candidates.json'),
        JSON.stringify({ version: 1, candidates: [makeCandidate(2, 'pending')] }),
        'utf8',
      );

      expect(loadLibrary(dataDir)).toEqual([skill]);
      expect(loadCandidates(dataDir)).toHaveLength(2);
      expect(loadDecisions(dataDir)).toEqual([decision]);
      expect(loadCollections(dataDir)).toEqual([collection]);

      // 迁移后旧目录成为备份，删除工作区不影响已沉淀经验与技能文件。
      expect(existsSync(join(dataDir, 'legacy-workspaces', 'ws-old', 'library.db'))).toBe(true);
      rmSync(join(dataDir, 'legacy-workspaces'), { recursive: true, force: true });
      expect(loadLibrary(dataDir)).toEqual([skill]);
      expect(existsSync(join(dataDir, 'skills', skill.name, 'SKILL.md'))).toBe(true);
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  it('候选全量保存与读取，不再按上限截断', () => {
    const pending = Array.from({ length: 70 }, (_, index) => makeCandidate(index, 'pending'));
    const decided = Array.from({ length: 30 }, (_, index) =>
      makeCandidate(100 + index, index % 2 === 0 ? 'approved' : 'rejected'),
    );
    saveCandidates(dataDir, [...pending, ...decided]);
    const loaded = loadCandidates(dataDir);
    expect(loaded).toHaveLength(100);
    expect(loaded.filter((item) => item.status === 'pending')).toHaveLength(70);
    // 读取按创建时间倒序。
    expect(loaded[0]!.id).toBe('cand-129');
    expect(loaded.at(-1)!.id).toBe('cand-0');
  });

  it('无数据时各列表返回空数组', () => {
    expect(loadCandidates(dataDir)).toEqual([]);
    expect(loadDecisions(dataDir)).toEqual([]);
    expect(loadCollections(dataDir)).toEqual([]);
  });

  it('列出已有数据的工作区并忽略非法目录名', () => {
    mkdirSync(join(dataDir, 'workspaces', 'ws-demo'), { recursive: true });
    mkdirSync(join(dataDir, 'workspaces', 'ws-two'), { recursive: true });
    mkdirSync(join(dataDir, 'workspaces', 'bad dir'), { recursive: true });
    writeFileSync(join(dataDir, 'workspaces', 'file.txt'), 'x', 'utf8');
    expect(listWorkspaceIds(dataDir).sort()).toEqual(['ws-demo', 'ws-two']);
    expect(listWorkspaceIds(join(dataDir, 'missing'))).toEqual([]);
  });
});

describe('SQLite 存储与事务', () => {
  it('检索决策与收集日志长期保留并支持分页读取', () => {
    const decisions: RecallDecision[] = Array.from({ length: 150 }, (_, index) => ({
      id: `dec-${index}`,
      at: 1000 + index,
      workspaceId: WS,
      sessionId: 'session-1',
      prompt: `请求 ${index}`,
      threshold: 0.35,
      considered: [],
      decision: 'none',
      summary: '未注入',
      injectedChars: 0,
    }));
    const collections: CollectionRecord[] = Array.from({ length: 150 }, (_, index) => ({
      id: `col-${index}`,
      at: 1000 + index,
      workspaceId: WS,
      sessionId: 'session-1',
      prompt: `请求 ${index}`,
      outcome: 'no-experience',
      detail: '无需沉淀',
    }));
    saveDecisions(dataDir, decisions);
    withLibraryTx(dataDir, (store) => {
      for (const record of collections) store.insertCollection(record);
    });

    expect(loadDecisions(dataDir)).toHaveLength(150);
    expect(loadCollections(dataDir)).toHaveLength(150);
    withLibraryStore(dataDir, (store) => {
      const stats = store.stats();
      expect(stats.decisionsTotal).toBe(150);
      expect(stats.collectionsTotal).toBe(150);
      const page = store.listDecisions(50, 100);
      expect(page).toHaveLength(50);
      expect(page[0]!.id).toBe('dec-49');
      expect(page.at(-1)!.id).toBe('dec-0');
      const collectionPage = store.listCollections(20, 140);
      expect(collectionPage).toHaveLength(10);
      expect(collectionPage[0]!.id).toBe('col-9');
      expect(collectionPage.at(-1)!.id).toBe('col-0');
    });
  });

  it('可按条删除检索决策与收集日志，并清理决策明细', () => {
    const decision = makeLegacyDecision();
    const collection = makeLegacyCollection();
    withLibraryTx(dataDir, (store) => {
      store.insertDecision(decision);
      store.insertDecision({ ...decision, id: 'dec-2', at: 2000 });
      store.insertCollection(collection);
      store.insertCollection({ ...collection, id: 'col-2', at: 2001 });
    });

    withLibraryStore(dataDir, (store) => {
      expect(store.deleteDecision(decision.id)).toBe(true);
      expect(store.deleteDecision('missing')).toBe(false);
      expect(store.getDecision(decision.id)).toBeNull();
      expect(store.listDecisions().map((item) => item.id)).toEqual(['dec-2']);

      expect(store.deleteCollection(collection.id)).toBe(true);
      expect(store.deleteCollection('missing')).toBe(false);
      expect(store.listCollections().map((item) => item.id)).toEqual(['col-2']);

      const stats = store.stats();
      expect(stats.decisionsTotal).toBe(1);
      expect(stats.injectedTotal).toBe(1);
      expect(stats.collectionsTotal).toBe(1);
    });

    const db = new DatabaseSync(join(dataDir, 'library.db'));
    try {
      const row = db
        .prepare(
          'SELECT COUNT(*) AS total FROM decision_considered WHERE decision_id = ?',
        )
        .get(decision.id) as { total: number };
      expect(Number(row.total)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('可全部删除检索决策与收集日志，并保留经验、候选与话术屏蔽', () => {
    const skill = makeSkill({ stats: { matched: 1, injected: 1, useful: 1, useless: 0 } });
    const candidate = makeCandidate(1, 'pending');
    const decision = makeLegacyDecision();
    const collection = makeLegacyCollection();
    withLibraryTx(dataDir, (store) => {
      store.insertSkill(skill);
      store.insertCandidate(candidate);
      store.savePromptExclusion('演示请求', skill.id, '演示请求', 100);
      store.insertDecision(decision);
      store.insertDecision({ ...decision, id: 'dec-all-2', at: 2000 });
      store.insertCollection(collection);
      store.insertCollection({ ...collection, id: 'col-all-2', at: 2001 });
    });

    withLibraryStore(dataDir, (store) => {
      expect(store.deleteAllDecisions()).toBe(2);
      expect(store.deleteAllDecisions()).toBe(0);
      expect(store.listDecisions()).toEqual([]);
      expect(store.getDecision(decision.id)).toBeNull();
      expect(store.listCollections()).toHaveLength(2);
      expect(store.getSkill(skill.id)?.stats.useful).toBe(1);
      expect(store.getCandidate(candidate.id)).not.toBeNull();
      expect(store.listPromptExcludedSkillIds('演示请求')).toEqual([skill.id]);

      expect(store.deleteAllCollections()).toBe(2);
      expect(store.deleteAllCollections()).toBe(0);
      expect(store.listCollections()).toEqual([]);
      expect(store.getSkill(skill.id)).not.toBeNull();
      expect(store.getCandidate(candidate.id)).not.toBeNull();
      expect(store.listPromptExcludedSkillIds('演示请求')).toEqual([skill.id]);

      const stats = store.stats();
      expect(stats.decisionsTotal).toBe(0);
      expect(stats.injectedTotal).toBe(0);
      expect(stats.collectionsTotal).toBe(0);
    });

    const db = new DatabaseSync(join(dataDir, 'library.db'));
    try {
      const row = db
        .prepare('SELECT COUNT(*) AS total FROM decision_considered')
        .get() as { total: number };
      expect(Number(row.total)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('多步写入在事务内原子提交，失败时整体回滚', () => {
    const skill = makeSkill();
    expect(() =>
      withLibraryTx(dataDir, (store) => {
        store.insertSkill(skill);
        store.insertCandidate(makeCandidate(1, 'pending'));
        throw new Error('模拟失败');
      }),
    ).toThrow('模拟失败');
    expect(loadLibrary(dataDir)).toEqual([]);
    expect(loadCandidates(dataDir)).toEqual([]);

    withLibraryTx(dataDir, (store) => {
      store.insertSkill(skill);
      store.insertCandidate(makeCandidate(1, 'pending'));
    });
    expect(loadLibrary(dataDir)).toEqual([skill]);
    expect(loadCandidates(dataDir)).toEqual([makeCandidate(1, 'pending')]);
  });

  it('待审核候选全量返回，已处理候选支持分页与总数统计', () => {
    const candidates: Candidate[] = [
      ...Array.from({ length: 3 }, (_, index) => makeCandidate(index, 'pending')),
      ...Array.from({ length: 60 }, (_, index) =>
        makeCandidate(10 + index, index % 2 === 0 ? 'approved' : 'rejected'),
      ),
    ];
    saveCandidates(dataDir, candidates);
    withLibraryStore(dataDir, (store) => {
      expect(store.listPendingCandidates()).toHaveLength(3);
      expect(store.listProcessedCandidates()).toHaveLength(60);
      const page = store.listProcessedCandidates(25, 50);
      expect(page).toHaveLength(10);
      const stats = store.stats();
      expect(stats.pendingCandidates).toBe(3);
      expect(stats.processedCandidatesTotal).toBe(60);
    });
  });

  it('清空已处理候选只删除已批准与已删除，保留待审核候选与经验', () => {
    const skill = makeSkill();
    const pending = makeCandidate(0, 'pending');
    const approved = makeCandidate(1, 'approved');
    const rejected = makeCandidate(2, 'rejected');
    withLibraryTx(dataDir, (store) => {
      store.insertSkill(skill);
      store.insertSkillVersion({
        skillId: skill.id,
        version: 1,
        title: skill.title,
        description: skill.description,
        tags: skill.tags,
        triggers: skill.triggers,
        searchHints: skill.searchHints,
        body: skill.body,
        savedAt: 100,
        note: '快照',
      });
      store.insertCandidate(pending);
      store.insertCandidate(approved);
      store.insertCandidate(rejected);
    });
    withLibraryStore(dataDir, (store) => {
      expect(store.deleteProcessedCandidates()).toBe(2);
      expect(store.deleteProcessedCandidates()).toBe(0);
      expect(store.listProcessedCandidates()).toEqual([]);
      expect(store.getCandidate(approved.id)).toBeNull();
      expect(store.getCandidate(rejected.id)).toBeNull();
      expect(store.getCandidate(pending.id)).not.toBeNull();
      expect(store.getSkill(skill.id)).not.toBeNull();
      expect(store.listSkillVersions(skill.id)).toHaveLength(1);
      const stats = store.stats();
      expect(stats.pendingCandidates).toBe(1);
      expect(stats.processedCandidatesTotal).toBe(0);
    });
  });
    it('保存待优化标记、版本号、修订候选与历史版本快照', () => {
    const skill = makeSkill({ needsOptimization: true, version: 2 });
    const revision = makeCandidate(1, 'pending');
    revision.type = 'revision';
    revision.revisionOfSkillId = skill.id;
    revision.revisionSummary = '补充风险核对步骤';
    withLibraryTx(dataDir, (store) => {
      store.insertSkill(skill);
      store.insertCandidate(revision);
      store.insertSkillVersion({
        skillId: skill.id,
        version: 1,
        title: '旧标题',
        description: '旧描述',
        tags: ['旧'],
        triggers: ['旧触发'],
        searchHints: ['旧问法'],
        body: '旧正文',
        savedAt: 10,
        note: '修订前快照',
      });
      store.insertSkillVersion({
        skillId: skill.id,
        version: 2,
        title: '更新标题',
        description: '更新描述',
        tags: [],
        triggers: [],
        searchHints: [],
        body: '更新正文',
        savedAt: 20,
        note: '手动编辑前快照',
      });
    });
    withLibraryStore(dataDir, (store) => {
      const saved = store.getSkill(skill.id)!;
      expect(saved.needsOptimization).toBe(true);
      expect(saved.version).toBe(2);
      expect(store.stats().skillsEnabled).toBe(0);
      const pending = store.getPendingRevisionForSkill(skill.id)!;
      expect(pending.id).toBe(revision.id);
      expect(pending.type).toBe('revision');
      expect(pending.revisionOfSkillId).toBe(skill.id);
      expect(pending.revisionSummary).toBe('补充风险核对步骤');
      expect(store.listPendingRevisionsForSkill(skill.id)).toHaveLength(1);
      const versions = store.listSkillVersions(skill.id);
      expect(versions.map((item) => item.version)).toEqual([1, 2]);
      expect(versions[0]!.body).toBe('旧正文');
      expect(versions[0]!.tags).toEqual(['旧']);
      expect(versions[1]!.note).toBe('手动编辑前快照');

      // 修订候选处理完成后不再返回；删除经验时清理其历史版本。
      const decided = store.getCandidate(revision.id)!;
      decided.status = 'rejected';
      store.updateCandidate(decided);
      expect(store.getPendingRevisionForSkill(skill.id)).toBeNull();
      expect(store.listPendingRevisionsForSkill(skill.id)).toEqual([]);
      store.deleteSkill(skill.id);
      expect(store.listSkillVersions(skill.id)).toEqual([]);
    });
  });

  it('同一经验的多次待审核修订均可列出', () => {
    const first = makeCandidate(1, 'pending');
    first.type = 'revision';
    first.revisionOfSkillId = 'skill-1';
    const second = makeCandidate(2, 'pending');
    second.type = 'revision';
    second.revisionOfSkillId = 'skill-1';
    const other = makeCandidate(3, 'pending');
    other.type = 'new';
    saveCandidates(dataDir, [first, second, other]);
    withLibraryStore(dataDir, (store) => {
      expect(store.listPendingRevisionsForSkill('skill-1')).toHaveLength(2);
      expect(store.getPendingRevisionForSkill('skill-1')!.id).toBe(second.id);
    });
  });
});

describe('withLibraryLock', () => {
  it('同一数据目录的任务按提交顺序串行执行', async () => {
    const order: string[] = [];
    const run = (label: string, delay: number) =>
      withLibraryLock(dataDir, async () => {
        order.push(`${label}-start`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        order.push(`${label}-end`);
      });
    await Promise.all([run('a', 30), run('b', 5), run('c', 1)]);
    expect(order).toEqual([
      'a-start',
      'a-end',
      'b-start',
      'b-end',
      'c-start',
      'c-end',
    ]);
  });

  it('前一个任务失败不会阻断后续任务', async () => {
    await expect(
      withLibraryLock(dataDir, () => {
        throw new Error('失败');
      }),
    ).rejects.toThrow('失败');
    await expect(withLibraryLock(dataDir, () => 'ok')).resolves.toBe('ok');
  });
});
