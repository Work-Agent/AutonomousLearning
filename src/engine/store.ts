/**
 * 经验库持久化：单库 SQLite 数据文件、旧版数据自动迁移、全局串行锁与运行时 SKILL.md 文件。
 *
 * 经验库不再按工作区拆分：所有经验、候选、决策与经验生成记录都保存在
 * dataDir/library.db，运行时技能文件统一写入 dataDir/skills/，
 * 所有工作区共享同一份经验库。candidates / decisions / collections 中的
 * workspace_id 仅作为来源记录保留。
 *
 * SQLite（WAL 模式）：
 * - skills / candidates / decisions / decision_considered / collections / prompt_exclusions 分表存储；
 * - 经验注入记录与经验生成记录长期保留，通过分页查询读取，不再整表截断；
 * - 首次打开时会把旧版工作区数据（workspaces/<id>/library.db 或旧版 *.json）
 *   合并迁移到全局库，并把原目录备份到 legacy-workspaces/ 或 legacy-json/（不删除用户数据）。
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { effectiveSkillMatchMode, normalizeSkillMatchMode } from '../shared/skillMode.ts';
import {
  DEFAULT_SETTINGS,
  type Candidate,
  type CandidateStatus,
  type CollectionFilter,
  type CollectionOutcome,
  type CollectionRecord,
  type ConsideredSkill,
  type DecisionFilter,
  type FeedbackVerdict,
  type LearnedSkill,
  type LearnedSkillStats,
  type MatchMode,
  type RecallDecision,
  type SkillVersionSnapshot,
} from '../shared/types.ts';

const WORKSPACE_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const SKILL_NAME = /^[a-z0-9-]+$/;
const DB_FILE = 'library.db';
const LEGACY_BACKUP_DIR = 'legacy-json';
const LEGACY_WORKSPACES_DIR = 'legacy-workspaces';
const SCHEMA_VERSION = 5;

const LEGACY_FILES = {
  library: 'library.json',
  candidates: 'candidates.json',
  decisions: 'decisions.json',
  collections: 'collections.json',
} as const;

export function isValidWorkspaceId(id: unknown): id is string {
  return typeof id === 'string' && WORKSPACE_ID.test(id);
}

export function isValidSkillName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    SKILL_NAME.test(name) &&
    name.length >= 2 &&
    name.length <= 64 &&
    !name.startsWith('-') &&
    !name.endsWith('-') &&
    !name.includes('--')
  );
}

export function skillsDir(dataDir: string): string {
  if (!dataDir) throw new Error('插件数据目录不可用');
  return join(dataDir, 'skills');
}

export function skillDir(dataDir: string, name: string): string {
  if (!isValidSkillName(name)) {
    throw new Error(`非法的技能名：${String(name)}`);
  }
  return join(skillsDir(dataDir), name);
}

/** 暴露给宿主技能列表的目录：只同步生效匹配方式为 SKILL 模式的启用经验。 */
export function exposedSkillsDir(dataDir: string): string {
  if (!dataDir) throw new Error('插件数据目录不可用');
  return join(dataDir, 'exposed-skills');
}

export function exposedSkillDir(dataDir: string, name: string): string {
  if (!isValidSkillName(name)) {
    throw new Error(`非法的技能名：${String(name)}`);
  }
  return join(exposedSkillsDir(dataDir), name);
}

// ─── 容错归一化（用于旧版 JSON 数据迁移） ───────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : fallback;
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function strList(value: unknown, maxItems = 20): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text) continue;
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

function normalizeStats(raw: unknown): LearnedSkillStats {
  const record = asRecord(raw) ?? {};
  const stats: LearnedSkillStats = {
    matched: Math.max(0, Math.floor(num(record['matched'], 0))),
    injected: Math.max(0, Math.floor(num(record['injected'], 0))),
    useful: Math.max(0, Math.floor(num(record['useful'], 0))),
    useless: Math.max(0, Math.floor(num(record['useless'], 0))),
  };
  const lastUsedAt = num(record['lastUsedAt'], 0);
  if (lastUsedAt > 0) stats.lastUsedAt = lastUsedAt;
  return stats;
}

function normalizeSkill(raw: unknown): LearnedSkill | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = str(record['id']);
  const name = str(record['name']);
  const title = str(record['title']).trim();
  const description = str(record['description']).trim();
  const body = str(record['body']).trim();
  if (!id || !isValidSkillName(name) || !title || !body) return null;
  const createdAt = num(record['createdAt'], Date.now());
  return {
    id,
    name,
    title,
    description,
    tags: strList(record['tags'], 10),
    triggers: strList(record['triggers'], 12),
    searchHints: strList(record['searchHints'], 16),
    body,
    createdAt,
    updatedAt: num(record['updatedAt'], createdAt),
    sourceSessionId: str(record['sourceSessionId']),
    sourcePrompt: str(record['sourcePrompt']),
    enabled: bool(record['enabled'], true),
    matchMode: normalizeSkillMatchMode(record['matchMode']),
    needsOptimization: bool(record['needsOptimization'], false),
    version: Math.max(1, Math.floor(num(record['version'], 1))),
    stats: normalizeStats(record['stats']),
  };
}

const CANDIDATE_STATUSES = new Set<CandidateStatus>([
  'pending',
  'approved',
  'rejected',
]);

function normalizeCandidateStatus(raw: string): CandidateStatus {
  return CANDIDATE_STATUSES.has(raw as CandidateStatus)
    ? (raw as CandidateStatus)
    : 'pending';
}

function normalizeCandidate(raw: unknown): Candidate | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = str(record['id']);
  const title = str(record['title']).trim();
  const description = str(record['description']).trim();
  const body = str(record['body']).trim();
  if (!id || !title || !description || !body) return null;
  const status = normalizeCandidateStatus(str(record['status'], 'pending'));
  const confidence = Math.min(
    1,
    Math.max(0, num(record['confidence'], 0.6)),
  );
  const candidate: Candidate = {
    id,
    type: str(record['type']) === 'revision' ? 'revision' : 'new',
    status,
    createdAt: num(record['createdAt'], 0),
    workspaceId: str(record['workspaceId']),
    sessionId: str(record['sessionId']),
    prompt: str(record['prompt']),
    title,
    description,
    slug: str(record['slug']) || 'exp',
    tags: strList(record['tags'], 10),
    triggers: strList(record['triggers'], 12),
    searchHints: strList(record['searchHints'], 16),
    body,
    confidence: Math.round(confidence * 100) / 100,
    evidence: str(record['evidence']),
  };
  const decidedAt = num(record['decidedAt'], 0);
  if (decidedAt > 0) candidate.decidedAt = decidedAt;
  const skillId = str(record['skillId']);
  if (skillId) candidate.skillId = skillId;
  const revisionOfSkillId = str(record['revisionOfSkillId']);
  if (revisionOfSkillId) candidate.revisionOfSkillId = revisionOfSkillId;
  const revisionSummary = str(record['revisionSummary']);
  if (revisionSummary) candidate.revisionSummary = revisionSummary;
  const rejectReason = str(record['rejectReason']);
  if (rejectReason) candidate.rejectReason = rejectReason;
  return candidate;
}

const FEEDBACK_VERDICTS = new Set<FeedbackVerdict>([
  'useful',
  'useless',
  'mismatch',
]);

function toFeedbackVerdict(value: string): FeedbackVerdict | undefined {
  const verdict = value as FeedbackVerdict;
  return FEEDBACK_VERDICTS.has(verdict) ? verdict : undefined;
}

function normalizeConsidered(raw: unknown): ConsideredSkill | null {
  const record = asRecord(raw);
  if (!record) return null;
  const skillId = str(record['skillId']);
  if (!skillId) return null;
  const item: ConsideredSkill = {
    skillId,
    name: str(record['name']),
    title: str(record['title']) || skillId,
    score: num(record['score'], 0),
    passed: bool(record['passed']),
    injected: bool(record['injected']),
    reasons: strList(record['reasons'], 30),
  };
  const feedback = toFeedbackVerdict(str(record['feedback']));
  if (feedback) item.feedback = feedback;
  return item;
}

function normalizeDecision(raw: unknown): RecallDecision | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = str(record['id']);
  const at = num(record['at'], 0);
  if (!id || at <= 0) return null;
  const consideredRaw = Array.isArray(record['considered'])
    ? record['considered']
    : [];
  const considered = consideredRaw
    .map(normalizeConsidered)
    .filter((item): item is ConsideredSkill => item !== null);
  const decisionRaw = str(record['decision']);
  const decision: RecallDecision['decision'] =
    decisionRaw === 'injected' || decisionRaw === 'none'
      ? decisionRaw
      : considered.some((item) => item.injected)
        ? 'injected'
        : 'none';
  return {
    id,
    at,
    workspaceId: str(record['workspaceId']),
    sessionId: str(record['sessionId']),
    prompt: str(record['prompt']),
    threshold: num(record['threshold'], DEFAULT_SETTINGS.threshold),
    considered,
    decision,
    summary: str(record['summary']),
    injectedChars: Math.max(0, Math.floor(num(record['injectedChars'], 0))),
  };
}

const COLLECTION_OUTCOMES = new Set<CollectionOutcome>([
  'candidate-created',
  'no-experience',
  'too-short',
  'duplicate',
  'model-error',
  'trace-error',
]);

function normalizeCollection(raw: unknown): CollectionRecord | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = str(record['id']);
  const at = num(record['at'], 0);
  if (!id || at <= 0) return null;
  const outcomeRaw = str(record['outcome']) as CollectionOutcome;
  const outcome = COLLECTION_OUTCOMES.has(outcomeRaw)
    ? outcomeRaw
    : 'no-experience';
  const recordOut: CollectionRecord = {
    id,
    at,
    workspaceId: str(record['workspaceId']),
    sessionId: str(record['sessionId']),
    prompt: str(record['prompt']),
    outcome,
    detail: str(record['detail']),
  };
  const candidateId = str(record['candidateId']);
  if (candidateId) recordOut.candidateId = candidateId;
  const originRaw = str(record['origin']);
  if (originRaw === 'turn' || originRaw === 'session') {
    recordOut.origin = originRaw;
  }
  return recordOut;
}

// ─── 数据库表结构 ───────────────────────────────────────────────────

// 话术级屏蔽：记录「某句规范化话术 → 不应匹配某条经验」，不改变经验全局评分。
const PROMPT_EXCLUSIONS_SQL = `
CREATE TABLE IF NOT EXISTS prompt_exclusions (
  prompt_key TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (prompt_key, skill_id)
);
CREATE INDEX IF NOT EXISTS idx_prompt_exclusions_skill
  ON prompt_exclusions(skill_id);
`;

const SKILL_VERSIONS_SQL = `
CREATE TABLE IF NOT EXISTS skill_versions (
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tags TEXT NOT NULL,
  triggers TEXT NOT NULL,
  search_hints TEXT NOT NULL DEFAULT '[]',
  body TEXT NOT NULL,
  saved_at INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (skill_id, version)
);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill
  ON skill_versions(skill_id, version DESC);
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tags TEXT NOT NULL,
  triggers TEXT NOT NULL,
  search_hints TEXT NOT NULL DEFAULT '[]',
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  source_session_id TEXT NOT NULL DEFAULT '',
  source_prompt TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  match_mode TEXT NOT NULL DEFAULT 'inherit',
  needs_optimization INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  stat_matched INTEGER NOT NULL DEFAULT 0,
  stat_injected INTEGER NOT NULL DEFAULT 0,
  stat_useful INTEGER NOT NULL DEFAULT 0,
  stat_useless INTEGER NOT NULL DEFAULT 0,
  stat_last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_skills_created ON skills(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name);
CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'new',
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
  search_hints TEXT NOT NULL DEFAULT '[]',
  body TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.6,
  evidence TEXT NOT NULL DEFAULT '',
  skill_id TEXT,
  revision_of_skill_id TEXT,
  revision_summary TEXT,
  reject_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_candidates_status_created
  ON candidates(status, created_at DESC);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  threshold REAL NOT NULL DEFAULT 0.55,
  decision TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  injected_chars INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_decisions_at ON decisions(at DESC);
CREATE TABLE IF NOT EXISTS decision_considered (
  decision_id TEXT NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  skill_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  score REAL NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  injected INTEGER NOT NULL DEFAULT 0,
  reasons TEXT NOT NULL DEFAULT '[]',
  feedback TEXT,
  PRIMARY KEY (decision_id, ord)
);
CREATE INDEX IF NOT EXISTS idx_considered_skill
  ON decision_considered(skill_id);
CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  candidate_id TEXT,
  origin TEXT
);
CREATE INDEX IF NOT EXISTS idx_collections_at ON collections(at DESC);
CREATE INDEX IF NOT EXISTS idx_collections_outcome
  ON collections(outcome, at DESC);
${PROMPT_EXCLUSIONS_SQL}${SKILL_VERSIONS_SQL}`;

// ─── 数据库连接与迁移 ───────────────────────────────────────────────

type SqlRow = Record<string, unknown>;

function rowStr(row: SqlRow, key: string, fallback = ''): string {
  const value = row[key];
  return typeof value === 'string' ? value : fallback;
}

function rowNum(row: SqlRow, key: string, fallback = 0): number {
  const value = row[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return fallback;
}

function rowNullableNum(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return undefined;
}

function parseJsonArray(value: unknown): unknown[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return -1;
  if (!Number.isFinite(limit)) return -1;
  return Math.max(0, Math.floor(limit));
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.floor(offset));
}

/** 经验注入记录的查询筛选条件（状态 + 用户请求包含匹配关键词）。 */
export interface DecisionQueryFilter {
  /** 按最终判定筛选：all 全部、injected 已注入、none 未注入。 */
  status?: DecisionFilter;
  /** 用户请求包含匹配关键词（忽略 ASCII 大小写）；空串不筛选。 */
  query?: string;
}

/** 转义 LIKE 模式中的通配符，使关键词按字面字符匹配。 */
function escapeLikeQuery(query: string): string {
  return query.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** 组装经验注入记录的筛选 WHERE 子句与参数，转义 LIKE 通配符使其按字面匹配。 */
function decisionFilterSql(filter: DecisionQueryFilter | undefined): {
  clause: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter?.status === 'injected' || filter?.status === 'none') {
    clauses.push('decision = ?');
    params.push(filter.status);
  }
  const query = typeof filter?.query === 'string' ? filter.query.trim() : '';
  if (query) {
    clauses.push("prompt LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLikeQuery(query)}%`);
  }
  return {
    clause: clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

/** 经验生成记录的查询筛选条件（结果分组 + 用户请求包含匹配关键词）。 */
export interface CollectionQueryFilter {
  /** 按生成结果分组筛选：all 全部、created 已生成候选、skipped 未生成、failed 失败。 */
  status?: CollectionFilter;
  /** 用户请求包含匹配关键词（忽略 ASCII 大小写）；空串不筛选。 */
  query?: string;
}

/** 组装经验生成记录的筛选 WHERE 子句与参数，转义 LIKE 通配符使其按字面匹配。 */
function collectionFilterSql(filter: CollectionQueryFilter | undefined): {
  clause: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter?.status === 'created') {
    clauses.push('outcome = ?');
    params.push('candidate-created');
  } else if (filter?.status === 'skipped') {
    clauses.push("outcome IN ('no-experience', 'too-short', 'duplicate')");
  } else if (filter?.status === 'failed') {
    clauses.push("outcome IN ('model-error', 'trace-error')");
  }
  const query = typeof filter?.query === 'string' ? filter.query.trim() : '';
  if (query) {
    clauses.push("prompt LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLikeQuery(query)}%`);
  }
  return {
    clause: clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

/** 在事务中执行；已处于事务内时直接执行，交给外层事务统一提交或回滚。 */
function atomic<T>(db: DatabaseSync, task: () => T): T {
  if (db.isTransaction) return task();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = task();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始错误。
    }
    throw error;
  }
}

function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db
    .prepare('SELECT value FROM meta WHERE key = ?')
    .get(key) as SqlRow | undefined;
  return row ? rowStr(row, 'value') || null : null;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as SqlRow[];
  return rows.some((row) => rowStr(row, 'name') === column);
}

function ensureSchema(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as SqlRow | undefined;
  const version = row ? rowNum(row, 'user_version', 0) : 0;
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `经验库数据库版本 ${version} 高于当前支持版本 ${SCHEMA_VERSION}，请升级插件`,
    );
  }
  if (version === 0) {
    atomic(db, () => {
      db.exec(SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    return;
  }
  if (version < 2) {
    // v1 → v2：为已有经验与候选补充同义问法 / 检索关键词列，旧数据保持空数组。
    atomic(db, () => {
      if (!hasColumn(db, 'skills', 'search_hints')) {
        db.exec("ALTER TABLE skills ADD COLUMN search_hints TEXT NOT NULL DEFAULT '[]'");
      }
      if (!hasColumn(db, 'candidates', 'search_hints')) {
        db.exec("ALTER TABLE candidates ADD COLUMN search_hints TEXT NOT NULL DEFAULT '[]'");
      }
      db.exec('PRAGMA user_version = 2');
    });
  }
  if (version < 3) {
    // v2 → v3：新增话术级屏蔽表，记录「这句话术不应匹配这条经验」。
    atomic(db, () => {
      db.exec(PROMPT_EXCLUSIONS_SQL);
      db.exec('PRAGMA user_version = 3');
    });
  }
  if (version < 4) {
    // v3 → v4：经验增加待优化与版本号，候选区分新经验 / 修订已有经验，并保留历史版本快照。
    atomic(db, () => {
      if (!hasColumn(db, 'skills', 'needs_optimization')) {
        db.exec(
          'ALTER TABLE skills ADD COLUMN needs_optimization INTEGER NOT NULL DEFAULT 0',
        );
      }
      if (!hasColumn(db, 'skills', 'version')) {
        db.exec(
          'ALTER TABLE skills ADD COLUMN version INTEGER NOT NULL DEFAULT 1',
        );
      }
      if (!hasColumn(db, 'candidates', 'type')) {
        db.exec(
          "ALTER TABLE candidates ADD COLUMN type TEXT NOT NULL DEFAULT 'new'",
        );
      }
      if (!hasColumn(db, 'candidates', 'revision_of_skill_id')) {
        db.exec('ALTER TABLE candidates ADD COLUMN revision_of_skill_id TEXT');
      }
      if (!hasColumn(db, 'candidates', 'revision_summary')) {
        db.exec('ALTER TABLE candidates ADD COLUMN revision_summary TEXT');
      }
      db.exec(SKILL_VERSIONS_SQL);
      db.exec('PRAGMA user_version = 4');
    });
  }
  if (version < 5) {
    // v4 → v5：经验增加单条匹配方式列，旧经验默认跟随主设置。
    atomic(db, () => {
      if (!hasColumn(db, 'skills', 'match_mode')) {
        db.exec(
          "ALTER TABLE skills ADD COLUMN match_mode TEXT NOT NULL DEFAULT 'inherit'",
        );
      }
      db.exec('PRAGMA user_version = 5');
    });
  }
}

function readLegacyList(dir: string, fileName: string, field: string): unknown[] {
  const file = join(dir, fileName);
  if (!existsSync(file)) return [];
  try {
    const raw = asRecord(JSON.parse(readFileSync(file, 'utf8')) as unknown);
    const list = raw?.[field];
    return Array.isArray(list) ? list : [];
  } catch (error) {
    console.warn(
      '[autonomous-learning] 旧版数据文件损坏，迁移时跳过该文件：',
      file,
      error,
    );
    return [];
  }
}

/** 把某个目录下的旧版四类 JSON 数据导入全局库；返回是否发现并导入了文件。 */
function importLegacyJsonDir(db: DatabaseSync, dir: string): boolean {
  const existing = Object.values(LEGACY_FILES).filter((name) =>
    existsSync(join(dir, name)),
  );
  if (existing.length === 0) return false;
  const skills = readLegacyList(dir, LEGACY_FILES.library, 'skills')
    .map(normalizeSkill)
    .filter((item): item is LearnedSkill => item !== null);
  const candidates = readLegacyList(dir, LEGACY_FILES.candidates, 'candidates')
    .map(normalizeCandidate)
    .filter((item): item is Candidate => item !== null);
  const decisions = readLegacyList(dir, LEGACY_FILES.decisions, 'decisions')
    .map(normalizeDecision)
    .filter((item): item is RecallDecision => item !== null);
  const collections = readLegacyList(
    dir,
    LEGACY_FILES.collections,
    'collections',
  )
    .map(normalizeCollection)
    .filter((item): item is CollectionRecord => item !== null);

  for (const skill of skills) insertSkillRow(db, skill, true);
  for (const candidate of candidates) insertCandidateRow(db, candidate, true);
  for (const decision of decisions) insertDecisionRows(db, decision, true);
  for (const record of collections) insertCollectionRow(db, record, true);
  return true;
}

/** 从旧版工作区 library.db 读取四类数据并合并进全局库。 */
function importWorkspaceDatabase(db: DatabaseSync, dbFile: string): void {
  const source = new DatabaseSync(dbFile);
  try {
    const versionRow = source.prepare('PRAGMA user_version').get() as
      | SqlRow
      | undefined;
    const version = versionRow ? rowNum(versionRow, 'user_version', 0) : 0;
    if (version > SCHEMA_VERSION) {
      console.warn(
        `[autonomous-learning] 旧工作区数据库版本 ${version} 高于当前支持版本 ${SCHEMA_VERSION}，跳过迁移：${dbFile}`,
      );
      return;
    }
    const skillRows = source
      .prepare('SELECT * FROM skills')
      .all() as SqlRow[];
    for (const row of skillRows) insertSkillRow(db, skillFromRow(row), true);

    const candidateRows = source
      .prepare('SELECT * FROM candidates')
      .all() as SqlRow[];
    for (const row of candidateRows) {
      insertCandidateRow(db, candidateFromRow(row), true);
    }

    const decisionRows = source
      .prepare('SELECT * FROM decisions')
      .all() as SqlRow[];
    for (const row of decisionRows) {
      const decision = hydrateDecisions(source, [row])[0];
      if (decision) insertDecisionRows(db, decision, true);
    }

    const collectionRows = source
      .prepare('SELECT * FROM collections')
      .all() as SqlRow[];
    for (const row of collectionRows) {
      insertCollectionRow(db, collectionFromRow(row), true);
    }
  } finally {
    source.close();
  }
}

function backupDirectory(
  sourceDir: string,
  preferredDir: string,
): void {
  if (!existsSync(sourceDir)) return;
  let target = preferredDir;
  if (existsSync(target)) {
    target = `${preferredDir}-${Date.now()}`;
  }
  try {
    renameSync(sourceDir, target);
  } catch (error) {
    console.warn(
      '[autonomous-learning] 备份旧版数据目录失败：',
      sourceDir,
      error,
    );
  }
}

function backupLegacyJsonFiles(dir: string): void {
  const existing = Object.values(LEGACY_FILES).filter((name) =>
    existsSync(join(dir, name)),
  );
  if (existing.length === 0) return;
  const backupDir = join(dir, LEGACY_BACKUP_DIR);
  const stamp = Date.now();
  try {
    mkdirSync(backupDir, { recursive: true });
  } catch (error) {
    console.warn('[autonomous-learning] 创建旧版数据备份目录失败：', backupDir, error);
    return;
  }
  for (const name of existing) {
    const source = join(dir, name);
    const preferred = join(backupDir, name);
    const target = existsSync(preferred)
      ? join(backupDir, `${name}.${stamp}`)
      : preferred;
    try {
      renameSync(source, target);
    } catch (error) {
      console.warn('[autonomous-learning] 备份旧版数据文件失败：', source, error);
    }
  }
}

/**
 * 首次打开全局库时合并旧版按工作区保存的数据：
 * - workspaces/<id>/library.db 逐表读取后写入全局库；
 * - 没有 db 时读取旧版 JSON；
 * - 全部写入在同一事务内完成，随后把 workspaces/ 移到 legacy-workspaces/ 备份。
 */
function migrateLegacyData(dataDir: string, db: DatabaseSync): boolean {
  if (getMeta(db, 'workspaces_migrated') === '1') return false;
  const workspacesRoot = join(dataDir, 'workspaces');
  const workspaceIds = listWorkspaceIds(dataDir);
  const rootHasJson = Object.values(LEGACY_FILES).some((name) =>
    existsSync(join(dataDir, name)),
  );
  atomic(db, () => {
    for (const workspaceId of workspaceIds) {
      const dir = join(workspacesRoot, workspaceId);
      const dbFile = join(dir, DB_FILE);
      try {
        if (existsSync(dbFile)) {
          importWorkspaceDatabase(db, dbFile);
        } else {
          importLegacyJsonDir(db, dir);
        }
      } catch (error) {
        console.warn(
          `[autonomous-learning] 迁移旧版工作区数据失败，已跳过 ${workspaceId}：`,
          error,
        );
      }
    }
    if (rootHasJson) {
      try {
        importLegacyJsonDir(db, dataDir);
      } catch (error) {
        console.warn('[autonomous-learning] 迁移旧版 JSON 数据失败：', error);
      }
    }
    setMeta(db, 'workspaces_migrated', '1');
  });

  backupDirectory(workspacesRoot, join(dataDir, LEGACY_WORKSPACES_DIR));
  if (rootHasJson) backupLegacyJsonFiles(dataDir);
  return workspaceIds.length > 0 || rootHasJson;
}

function hasStoredData(dataDir: string): boolean {
  if (!dataDir) return false;
  return (
    existsSync(join(dataDir, DB_FILE)) ||
    existsSync(join(dataDir, 'workspaces')) ||
    Object.values(LEGACY_FILES).some((name) => existsSync(join(dataDir, name)))
  );
}

function openDatabase(dataDir: string): DatabaseSync {
  if (!dataDir) throw new Error('插件数据目录不可用');
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    );
    ensureSchema(db);
    const migrated = migrateLegacyData(dataDir, db);
    if (migrated) {
      // 旧数据导入后立即按数据库内容重建全局技能目录。
      try {
        const skills = (
          db
            .prepare('SELECT * FROM skills ORDER BY created_at DESC, rowid ASC')
            .all() as SqlRow[]
        ).map(skillFromRow);
        reconcileSkills(dataDir, skills, DEFAULT_SETTINGS.matchMode);
      } catch (error) {
        console.warn('[autonomous-learning] 迁移后重建技能目录失败：', error);
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// ─── 行映射与语句 ───────────────────────────────────────────────────

function skillFromRow(row: SqlRow): LearnedSkill {
  const stats: LearnedSkillStats = {
    matched: Math.max(0, Math.floor(rowNum(row, 'stat_matched'))),
    injected: Math.max(0, Math.floor(rowNum(row, 'stat_injected'))),
    useful: Math.max(0, Math.floor(rowNum(row, 'stat_useful'))),
    useless: Math.max(0, Math.floor(rowNum(row, 'stat_useless'))),
  };
  const lastUsedAt = rowNullableNum(row, 'stat_last_used_at');
  if (lastUsedAt !== undefined && lastUsedAt > 0) stats.lastUsedAt = lastUsedAt;
  return {
    id: rowStr(row, 'id'),
    name: rowStr(row, 'name'),
    title: rowStr(row, 'title'),
    description: rowStr(row, 'description'),
    tags: strList(parseJsonArray(row['tags']), 10),
    triggers: strList(parseJsonArray(row['triggers']), 12),
    searchHints: strList(parseJsonArray(row['search_hints']), 16),
    body: rowStr(row, 'body'),
    createdAt: rowNum(row, 'created_at'),
    updatedAt: rowNum(row, 'updated_at'),
    sourceSessionId: rowStr(row, 'source_session_id'),
    sourcePrompt: rowStr(row, 'source_prompt'),
    enabled: rowNum(row, 'enabled', 1) === 1,
    matchMode: normalizeSkillMatchMode(rowStr(row, 'match_mode', 'inherit')),
    needsOptimization: rowNum(row, 'needs_optimization', 0) === 1,
    version: Math.max(1, Math.floor(rowNum(row, 'version', 1))),
    stats,
  };
}

function insertSkillRow(
  db: DatabaseSync,
  skill: LearnedSkill,
  ignoreConflict = false,
): void {
  db.prepare(
    `${ignoreConflict ? 'INSERT OR IGNORE' : 'INSERT'} INTO skills (
      id, name, title, description, tags, triggers, search_hints, body,
      created_at, updated_at, source_session_id, source_prompt, enabled,
      match_mode, needs_optimization, version,
      stat_matched, stat_injected, stat_useful, stat_useless, stat_last_used_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    skill.id,
    skill.name,
    skill.title,
    skill.description,
    JSON.stringify(skill.tags),
    JSON.stringify(skill.triggers),
    JSON.stringify(skill.searchHints),
    skill.body,
    skill.createdAt,
    skill.updatedAt,
    skill.sourceSessionId,
    skill.sourcePrompt,
    skill.enabled ? 1 : 0,
    normalizeSkillMatchMode(skill.matchMode),
    skill.needsOptimization ? 1 : 0,
    skill.version,
    skill.stats.matched,
    skill.stats.injected,
    skill.stats.useful,
    skill.stats.useless,
    skill.stats.lastUsedAt ?? null,
  );
}

function updateSkillRow(db: DatabaseSync, skill: LearnedSkill): void {
  db.prepare(
    `UPDATE skills SET
      name = ?, title = ?, description = ?, tags = ?, triggers = ?,
      search_hints = ?, body = ?,
      created_at = ?, updated_at = ?, source_session_id = ?, source_prompt = ?,
      enabled = ?, match_mode = ?, needs_optimization = ?, version = ?,
      stat_matched = ?, stat_injected = ?, stat_useful = ?,
      stat_useless = ?, stat_last_used_at = ?
    WHERE id = ?`,
  ).run(
    skill.name,
    skill.title,
    skill.description,
    JSON.stringify(skill.tags),
    JSON.stringify(skill.triggers),
    JSON.stringify(skill.searchHints),
    skill.body,
    skill.createdAt,
    skill.updatedAt,
    skill.sourceSessionId,
    skill.sourcePrompt,
    skill.enabled ? 1 : 0,
    normalizeSkillMatchMode(skill.matchMode),
    skill.needsOptimization ? 1 : 0,
    skill.version,
    skill.stats.matched,
    skill.stats.injected,
    skill.stats.useful,
    skill.stats.useless,
    skill.stats.lastUsedAt ?? null,
    skill.id,
  );
}

function candidateFromRow(row: SqlRow): Candidate {
  const confidence = Math.min(
    1,
    Math.max(0, rowNum(row, 'confidence', 0.6)),
  );
  const candidate: Candidate = {
    id: rowStr(row, 'id'),
    type: rowStr(row, 'type') === 'revision' ? 'revision' : 'new',
    status: normalizeCandidateStatus(rowStr(row, 'status')),
    createdAt: rowNum(row, 'created_at'),
    workspaceId: rowStr(row, 'workspace_id'),
    sessionId: rowStr(row, 'session_id'),
    prompt: rowStr(row, 'prompt'),
    title: rowStr(row, 'title'),
    description: rowStr(row, 'description'),
    slug: rowStr(row, 'slug', 'exp') || 'exp',
    tags: strList(parseJsonArray(row['tags']), 10),
    triggers: strList(parseJsonArray(row['triggers']), 12),
    searchHints: strList(parseJsonArray(row['search_hints']), 16),
    body: rowStr(row, 'body'),
    confidence: Math.round(confidence * 100) / 100,
    evidence: rowStr(row, 'evidence'),
  };
  const decidedAt = rowNullableNum(row, 'decided_at');
  if (decidedAt !== undefined && decidedAt > 0) candidate.decidedAt = decidedAt;
  const skillId = rowStr(row, 'skill_id');
  if (skillId) candidate.skillId = skillId;
  const revisionOfSkillId = rowStr(row, 'revision_of_skill_id');
  if (revisionOfSkillId) candidate.revisionOfSkillId = revisionOfSkillId;
  const revisionSummary = rowStr(row, 'revision_summary');
  if (revisionSummary) candidate.revisionSummary = revisionSummary;
  const rejectReason = rowStr(row, 'reject_reason');
  if (rejectReason) candidate.rejectReason = rejectReason;
  return candidate;
}

function insertCandidateRow(
  db: DatabaseSync,
  candidate: Candidate,
  ignoreConflict = false,
): void {
  db.prepare(
    `${ignoreConflict ? 'INSERT OR IGNORE' : 'INSERT'} INTO candidates (
      id, type, status, created_at, decided_at, workspace_id, session_id, prompt,
      title, description, slug, tags, triggers, search_hints, body, confidence, evidence,
      skill_id, revision_of_skill_id, revision_summary, reject_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    candidate.id,
    candidate.type ?? 'new',
    candidate.status,
    candidate.createdAt,
    candidate.decidedAt ?? null,
    candidate.workspaceId,
    candidate.sessionId,
    candidate.prompt,
    candidate.title,
    candidate.description,
    candidate.slug,
    JSON.stringify(candidate.tags),
    JSON.stringify(candidate.triggers),
    JSON.stringify(candidate.searchHints),
    candidate.body,
    candidate.confidence,
    candidate.evidence,
    candidate.skillId ?? null,
    candidate.revisionOfSkillId ?? null,
    candidate.revisionSummary ?? null,
    candidate.rejectReason ?? null,
  );
}

function updateCandidateRow(db: DatabaseSync, candidate: Candidate): void {
  db.prepare(
    `UPDATE candidates SET
      type = ?, status = ?, created_at = ?, decided_at = ?, workspace_id = ?,
      session_id = ?, prompt = ?, title = ?, description = ?, slug = ?,
      tags = ?, triggers = ?, search_hints = ?, body = ?, confidence = ?, evidence = ?,
      skill_id = ?, revision_of_skill_id = ?, revision_summary = ?, reject_reason = ?
    WHERE id = ?`,
  ).run(
    candidate.type ?? 'new',
    candidate.status,
    candidate.createdAt,
    candidate.decidedAt ?? null,
    candidate.workspaceId,
    candidate.sessionId,
    candidate.prompt,
    candidate.title,
    candidate.description,
    candidate.slug,
    JSON.stringify(candidate.tags),
    JSON.stringify(candidate.triggers),
    JSON.stringify(candidate.searchHints),
    candidate.body,
    candidate.confidence,
    candidate.evidence,
    candidate.skillId ?? null,
    candidate.revisionOfSkillId ?? null,
    candidate.revisionSummary ?? null,
    candidate.rejectReason ?? null,
    candidate.id,
  );
}

function consideredFromRow(row: SqlRow): ConsideredSkill {
  const item: ConsideredSkill = {
    skillId: rowStr(row, 'skill_id'),
    name: rowStr(row, 'name'),
    title: rowStr(row, 'title'),
    score: rowNum(row, 'score'),
    passed: rowNum(row, 'passed') === 1,
    injected: rowNum(row, 'injected') === 1,
    reasons: strList(parseJsonArray(row['reasons']), 30),
  };
  const feedback = toFeedbackVerdict(rowStr(row, 'feedback'));
  if (feedback) item.feedback = feedback;
  return item;
}

function decisionFromRow(
  row: SqlRow,
  considered: ConsideredSkill[],
): RecallDecision {
  const decisionRaw = rowStr(row, 'decision');
  const decision: RecallDecision['decision'] =
    decisionRaw === 'injected' || decisionRaw === 'none'
      ? decisionRaw
      : considered.some((item) => item.injected)
        ? 'injected'
        : 'none';
  return {
    id: rowStr(row, 'id'),
    at: rowNum(row, 'at'),
    workspaceId: rowStr(row, 'workspace_id'),
    sessionId: rowStr(row, 'session_id'),
    prompt: rowStr(row, 'prompt'),
    threshold: rowNum(row, 'threshold', DEFAULT_SETTINGS.threshold),
    considered,
    decision,
    summary: rowStr(row, 'summary'),
    injectedChars: Math.max(0, Math.floor(rowNum(row, 'injected_chars'))),
  };
}

function insertDecisionRows(
  db: DatabaseSync,
  decision: RecallDecision,
  ignoreConflict = false,
): void {
  atomic(db, () => {
    db.prepare(
      `${ignoreConflict ? 'INSERT OR IGNORE' : 'INSERT'} INTO decisions (
        id, at, workspace_id, session_id, prompt, threshold, decision, summary, injected_chars
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      decision.id,
      decision.at,
      decision.workspaceId,
      decision.sessionId,
      decision.prompt,
      decision.threshold,
      decision.decision,
      decision.summary,
      decision.injectedChars,
    );
    const insertConsidered = db.prepare(
      `${ignoreConflict ? 'INSERT OR IGNORE' : 'INSERT'} INTO decision_considered (
        decision_id, ord, skill_id, name, title, score, passed, injected, reasons, feedback
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    decision.considered.forEach((item, index) => {
      insertConsidered.run(
        decision.id,
        index,
        item.skillId,
        item.name,
        item.title,
        item.score,
        item.passed ? 1 : 0,
        item.injected ? 1 : 0,
        JSON.stringify(item.reasons),
        item.feedback ?? null,
      );
    });
  });
}

function hydrateDecisions(
  db: DatabaseSync,
  rows: readonly SqlRow[],
): RecallDecision[] {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => rowStr(row, 'id'));
  const placeholders = ids.map(() => '?').join(', ');
  const consideredRows = db
    .prepare(
      `SELECT * FROM decision_considered WHERE decision_id IN (${placeholders}) ORDER BY decision_id, ord`,
    )
    .all(...ids) as SqlRow[];
  const byDecision = new Map<string, ConsideredSkill[]>();
  for (const row of consideredRows) {
    const decisionId = rowStr(row, 'decision_id');
    const list = byDecision.get(decisionId) ?? [];
    list.push(consideredFromRow(row));
    byDecision.set(decisionId, list);
  }
  return rows.map((row) => {
    const id = rowStr(row, 'id');
    return decisionFromRow(row, byDecision.get(id) ?? []);
  });
}

function collectionFromRow(row: SqlRow): CollectionRecord {
  const outcomeRaw = rowStr(row, 'outcome') as CollectionOutcome;
  const outcome = COLLECTION_OUTCOMES.has(outcomeRaw)
    ? outcomeRaw
    : 'no-experience';
  const record: CollectionRecord = {
    id: rowStr(row, 'id'),
    at: rowNum(row, 'at'),
    workspaceId: rowStr(row, 'workspace_id'),
    sessionId: rowStr(row, 'session_id'),
    prompt: rowStr(row, 'prompt'),
    outcome,
    detail: rowStr(row, 'detail'),
  };
  const candidateId = rowStr(row, 'candidate_id');
  if (candidateId) record.candidateId = candidateId;
  const originRaw = rowStr(row, 'origin');
  if (originRaw === 'turn' || originRaw === 'session') {
    record.origin = originRaw;
  }
  return record;
}

function insertCollectionRow(
  db: DatabaseSync,
  record: CollectionRecord,
  ignoreConflict = false,
): void {
  db.prepare(
    `${ignoreConflict ? 'INSERT OR IGNORE' : 'INSERT'} INTO collections (
      id, at, workspace_id, session_id, prompt, outcome, detail, candidate_id, origin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.id,
    record.at,
    record.workspaceId,
    record.sessionId,
    record.prompt,
    record.outcome,
    record.detail,
    record.candidateId ?? null,
    record.origin ?? null,
  );
}

// ─── 经验库存储接口 ─────────────────────────────────────────────────

export interface LibraryStats {
  skillsTotal: number;
  skillsEnabled: number;
  pendingCandidates: number;
  processedCandidatesTotal: number;
  injectedTotal: number;
  usefulTotal: number;
  uselessTotal: number;
  decisionsTotal: number;
  collectionsTotal: number;
}

export interface LibraryStore {
  listSkills(): LearnedSkill[];
  getSkill(skillId: string): LearnedSkill | null;
  insertSkill(skill: LearnedSkill): void;
  updateSkill(skill: LearnedSkill): void;
  deleteSkill(skillId: string): boolean;
  replaceSkills(skills: readonly LearnedSkill[]): void;
  listCandidates(limit?: number, offset?: number): Candidate[];
  listPendingCandidates(limit?: number, offset?: number): Candidate[];
  listProcessedCandidates(limit?: number, offset?: number): Candidate[];
  /** 清空已处理候选（保留待审核候选）；返回删除条数。 */
  deleteProcessedCandidates(): number;
  getCandidate(candidateId: string): Candidate | null;
  insertCandidate(candidate: Candidate): void;
  updateCandidate(candidate: Candidate): void;
  replaceCandidates(candidates: readonly Candidate[]): void;
  /** 查询某条经验当前待审核的修订候选；没有时返回 null。 */
  getPendingRevisionForSkill(skillId: string): Candidate | null;
  /** 列出某条经验全部待审核的修订候选（用于手动编辑 / 删除时统一关闭）。 */
  listPendingRevisionsForSkill(skillId: string): Candidate[];
  /** 保存一条历史版本快照；同一技能同版本重复写入时覆盖。 */
  insertSkillVersion(snapshot: SkillVersionSnapshot): void;
  /** 按版本号升序列出某条经验保留的历史版本快照。 */
  listSkillVersions(skillId: string): SkillVersionSnapshot[];
  listDecisions(
    limit?: number,
    offset?: number,
    filter?: DecisionQueryFilter,
  ): RecallDecision[];
  /** 统计符合筛选条件的经验注入记录条数。 */
  countDecisions(filter?: DecisionQueryFilter): number;
  getDecision(decisionId: string): RecallDecision | null;
  insertDecision(decision: RecallDecision): void;
  /** 删除单条经验注入记录及其逐条评估明细；返回是否命中记录。 */
  deleteDecision(decisionId: string): boolean;
  /** 删除全部经验注入记录及其逐条评估明细；返回删除的记录条数。 */
  deleteAllDecisions(): number;
  /** 更新某条经验注入记录中指定经验的反馈；返回是否命中记录。 */
  updateConsideredFeedback(
    decisionId: string,
    skillId: string,
    feedback: FeedbackVerdict,
  ): boolean;
  replaceDecisions(decisions: readonly RecallDecision[]): void;
  /** 读取某条规范化话术已屏蔽的经验 id。 */
  listPromptExcludedSkillIds(promptKey: string): string[];
  /** 记录话术与经验的不匹配关联；重复记录时刷新原文与时间。 */
  savePromptExclusion(
    promptKey: string,
    skillId: string,
    prompt: string,
    createdAt: number,
  ): void;
  /** 移除话术与经验的不匹配关联。 */
  deletePromptExclusion(promptKey: string, skillId: string): void;
  listCollections(
    limit?: number,
    offset?: number,
    filter?: CollectionQueryFilter,
  ): CollectionRecord[];
  countCollections(filter?: CollectionQueryFilter): number;
  insertCollection(record: CollectionRecord): void;
  /** 删除单条经验生成记录；返回是否命中记录。 */
  deleteCollection(recordId: string): boolean;
  /** 删除全部经验生成记录；返回删除的记录条数。 */
  deleteAllCollections(): number;
  replaceCollections(records: readonly CollectionRecord[]): void;
  stats(): LibraryStats;
}

function createStore(db: DatabaseSync): LibraryStore {
  return {
    listSkills() {
      const rows = db
        .prepare('SELECT * FROM skills ORDER BY created_at DESC, rowid ASC')
        .all() as SqlRow[];
      return rows.map(skillFromRow);
    },
    getSkill(skillId) {
      const row = db
        .prepare('SELECT * FROM skills WHERE id = ?')
        .get(skillId) as SqlRow | undefined;
      return row ? skillFromRow(row) : null;
    },
    insertSkill(skill) {
      insertSkillRow(db, skill);
    },
    updateSkill(skill) {
      updateSkillRow(db, skill);
    },
    deleteSkill(skillId) {
      return atomic(db, () => {
        db.prepare('DELETE FROM prompt_exclusions WHERE skill_id = ?').run(
          skillId,
        );
        db.prepare('DELETE FROM skill_versions WHERE skill_id = ?').run(skillId);
        const result = db
          .prepare('DELETE FROM skills WHERE id = ?')
          .run(skillId);
        return Number(result.changes) > 0;
      });
    },
    replaceSkills(skills) {
      atomic(db, () => {
        db.exec('DELETE FROM skills');
        for (const skill of skills) insertSkillRow(db, skill);
      });
    },
    listCandidates(limit, offset) {
      const rows = db
        .prepare(
          'SELECT * FROM candidates ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
        )
        .all(clampLimit(limit), clampOffset(offset)) as SqlRow[];
      return rows.map(candidateFromRow);
    },
    listPendingCandidates(limit, offset) {
      const rows = db
        .prepare(
          "SELECT * FROM candidates WHERE status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
        )
        .all(clampLimit(limit), clampOffset(offset)) as SqlRow[];
      return rows.map(candidateFromRow);
    },
    listProcessedCandidates(limit, offset) {
      const rows = db
        .prepare(
          "SELECT * FROM candidates WHERE status != 'pending' ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
        )
        .all(clampLimit(limit), clampOffset(offset)) as SqlRow[];
      return rows.map(candidateFromRow);
    },
    deleteProcessedCandidates() {
      const result = db
        .prepare("DELETE FROM candidates WHERE status != 'pending'")
        .run();
      return Number(result.changes);
    },
    getCandidate(candidateId) {
      const row = db
        .prepare('SELECT * FROM candidates WHERE id = ?')
        .get(candidateId) as SqlRow | undefined;
      return row ? candidateFromRow(row) : null;
    },
    insertCandidate(candidate) {
      insertCandidateRow(db, candidate);
    },
    updateCandidate(candidate) {
      updateCandidateRow(db, candidate);
    },
    replaceCandidates(candidates) {
      atomic(db, () => {
        db.exec('DELETE FROM candidates');
        for (const candidate of candidates) insertCandidateRow(db, candidate);
      });
    },
    getPendingRevisionForSkill(skillId) {
      const row = db
        .prepare(
          `SELECT * FROM candidates
           WHERE status = 'pending' AND type = 'revision' AND revision_of_skill_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(skillId) as SqlRow | undefined;
      return row ? candidateFromRow(row) : null;
    },
    listPendingRevisionsForSkill(skillId) {
      const rows = db
        .prepare(
          `SELECT * FROM candidates
           WHERE status = 'pending' AND type = 'revision' AND revision_of_skill_id = ?
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(skillId) as SqlRow[];
      return rows.map(candidateFromRow);
    },
    insertSkillVersion(snapshot) {
      db.prepare(
        `INSERT INTO skill_versions (
          skill_id, version, title, description, tags, triggers, search_hints,
          body, saved_at, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(skill_id, version) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          tags = excluded.tags,
          triggers = excluded.triggers,
          search_hints = excluded.search_hints,
          body = excluded.body,
          saved_at = excluded.saved_at,
          note = excluded.note`,
      ).run(
        snapshot.skillId,
        snapshot.version,
        snapshot.title,
        snapshot.description,
        JSON.stringify(snapshot.tags),
        JSON.stringify(snapshot.triggers),
        JSON.stringify(snapshot.searchHints),
        snapshot.body,
        snapshot.savedAt,
        snapshot.note,
      );
    },
    listSkillVersions(skillId) {
      const rows = db
        .prepare(
          'SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version ASC',
        )
        .all(skillId) as SqlRow[];
      return rows.map((row) => ({
        skillId: rowStr(row, 'skill_id'),
        version: Math.max(1, Math.floor(rowNum(row, 'version', 1))),
        title: rowStr(row, 'title'),
        description: rowStr(row, 'description'),
        tags: strList(parseJsonArray(row['tags']), 10),
        triggers: strList(parseJsonArray(row['triggers']), 12),
        searchHints: strList(parseJsonArray(row['search_hints']), 16),
        body: rowStr(row, 'body'),
        savedAt: rowNum(row, 'saved_at'),
        note: rowStr(row, 'note'),
      }));
    },
    listDecisions(limit, offset, filter) {
      const { clause, params } = decisionFilterSql(filter);
      const rows = db
        .prepare(
          `SELECT * FROM decisions${clause} ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, clampLimit(limit), clampOffset(offset)) as SqlRow[];
      return hydrateDecisions(db, rows);
    },
    countDecisions(filter) {
      const { clause, params } = decisionFilterSql(filter);
      const row = db
        .prepare(`SELECT COUNT(*) AS total FROM decisions${clause}`)
        .get(...params) as SqlRow | undefined;
      return row ? rowNum(row, 'total') : 0;
    },
    getDecision(decisionId) {
      const row = db
        .prepare('SELECT * FROM decisions WHERE id = ?')
        .get(decisionId) as SqlRow | undefined;
      if (!row) return null;
      return hydrateDecisions(db, [row])[0] ?? null;
    },
    insertDecision(decision) {
      insertDecisionRows(db, decision);
    },
    deleteDecision(decisionId) {
      return atomic(db, () => {
        db.prepare('DELETE FROM decision_considered WHERE decision_id = ?').run(
          decisionId,
        );
        const result = db
          .prepare('DELETE FROM decisions WHERE id = ?')
          .run(decisionId);
        return Number(result.changes) > 0;
      });
    },
    deleteAllDecisions() {
      return atomic(db, () => {
        db.prepare('DELETE FROM decision_considered').run();
        const result = db.prepare('DELETE FROM decisions').run();
        return Number(result.changes);
      });
    },
    updateConsideredFeedback(decisionId, skillId, feedback) {
      const result = db
        .prepare(
          'UPDATE decision_considered SET feedback = ? WHERE decision_id = ? AND skill_id = ?',
        )
        .run(feedback, decisionId, skillId);
      return Number(result.changes) > 0;
    },
    replaceDecisions(decisions) {
      atomic(db, () => {
        db.exec('DELETE FROM decision_considered; DELETE FROM decisions;');
        for (const decision of decisions) insertDecisionRows(db, decision);
      });
    },
    listPromptExcludedSkillIds(promptKey) {
      const rows = db
        .prepare(
          'SELECT skill_id FROM prompt_exclusions WHERE prompt_key = ? ORDER BY created_at ASC, skill_id ASC',
        )
        .all(promptKey) as SqlRow[];
      return rows
        .map((row) => rowStr(row, 'skill_id'))
        .filter((skillId) => skillId.length > 0);
    },
    savePromptExclusion(promptKey, skillId, prompt, createdAt) {
      db.prepare(
        `INSERT INTO prompt_exclusions (prompt_key, skill_id, prompt, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(prompt_key, skill_id) DO UPDATE SET
           prompt = excluded.prompt,
           created_at = excluded.created_at`,
      ).run(promptKey, skillId, prompt, createdAt);
    },
    deletePromptExclusion(promptKey, skillId) {
      db.prepare(
        'DELETE FROM prompt_exclusions WHERE prompt_key = ? AND skill_id = ?',
      ).run(promptKey, skillId);
    },
    listCollections(limit, offset, filter) {
      const { clause, params } = collectionFilterSql(filter);
      const rows = db
        .prepare(
          `SELECT * FROM collections${clause} ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, clampLimit(limit), clampOffset(offset)) as SqlRow[];
      return rows.map(collectionFromRow);
    },
    countCollections(filter) {
      const { clause, params } = collectionFilterSql(filter);
      const row = db
        .prepare(`SELECT COUNT(*) AS total FROM collections${clause}`)
        .get(...params) as SqlRow | undefined;
      return row ? rowNum(row, 'total') : 0;
    },
    insertCollection(record) {
      insertCollectionRow(db, record);
    },
    deleteCollection(recordId) {
      const result = db
        .prepare('DELETE FROM collections WHERE id = ?')
        .run(recordId);
      return Number(result.changes) > 0;
    },
    deleteAllCollections() {
      const result = db.prepare('DELETE FROM collections').run();
      return Number(result.changes);
    },
    replaceCollections(records) {
      atomic(db, () => {
        db.exec('DELETE FROM collections');
        for (const record of records) insertCollectionRow(db, record);
      });
    },
    stats() {
      const skillRow = db
        .prepare(
          `SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN enabled = 1 AND needs_optimization = 0 THEN 1 ELSE 0 END), 0) AS enabled,
            COALESCE(SUM(stat_useful), 0) AS useful,
            COALESCE(SUM(stat_useless), 0) AS useless
          FROM skills`,
        )
        .get() as SqlRow;
      const candidateRow = db
        .prepare(
          `SELECT
            COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
            COALESCE(SUM(CASE WHEN status != 'pending' THEN 1 ELSE 0 END), 0) AS processed
          FROM candidates`,
        )
        .get() as SqlRow;
      const decisionCount = db
        .prepare('SELECT COUNT(*) AS total FROM decisions')
        .get() as SqlRow;
      const injectedCount = db
        .prepare(
          'SELECT COUNT(*) AS total FROM decision_considered WHERE injected = 1',
        )
        .get() as SqlRow;
      const collectionCount = db
        .prepare('SELECT COUNT(*) AS total FROM collections')
        .get() as SqlRow;
      return {
        skillsTotal: rowNum(skillRow, 'total'),
        skillsEnabled: rowNum(skillRow, 'enabled'),
        pendingCandidates: rowNum(candidateRow, 'pending'),
        processedCandidatesTotal: rowNum(candidateRow, 'processed'),
        injectedTotal: rowNum(injectedCount, 'total'),
        usefulTotal: rowNum(skillRow, 'useful'),
        uselessTotal: rowNum(skillRow, 'useless'),
        decisionsTotal: rowNum(decisionCount, 'total'),
        collectionsTotal: rowNum(collectionCount, 'total'),
      };
    },
  };
}

/** 打开全局经验库并执行只读或写入操作（自动创建数据库与表）。 */
export function withLibraryStore<T>(
  dataDir: string,
  task: (store: LibraryStore) => T,
): T {
  const db = openDatabase(dataDir);
  try {
    return task(createStore(db));
  } finally {
    db.close();
  }
}

/** 在单个事务内执行多条读写，任一失败整体回滚。 */
export function withLibraryTx<T>(
  dataDir: string,
  task: (store: LibraryStore) => T,
): T {
  const db = openDatabase(dataDir);
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = task(createStore(db));
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 回滚失败时保留原始错误。
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

// ─── 兼容函数（测试、迁移与对账） ───────────────────────────────────

function loadIfExists<T>(
  dataDir: string,
  read: (store: LibraryStore) => T,
  fallback: () => T,
): T {
  if (!dataDir) throw new Error('插件数据目录不可用');
  if (!hasStoredData(dataDir)) return fallback();
  return withLibraryStore(dataDir, read);
}

export function loadLibrary(dataDir: string): LearnedSkill[] {
  return loadIfExists(
    dataDir,
    (store) => store.listSkills(),
    () => [],
  );
}

export function saveLibrary(
  dataDir: string,
  skills: readonly LearnedSkill[],
): void {
  withLibraryTx(dataDir, (store) => store.replaceSkills(skills));
}

export function loadCandidates(dataDir: string): Candidate[] {
  return loadIfExists(
    dataDir,
    (store) => store.listCandidates(),
    () => [],
  );
}

export function saveCandidates(
  dataDir: string,
  candidates: readonly Candidate[],
): void {
  withLibraryTx(dataDir, (store) => store.replaceCandidates(candidates));
}

export function loadDecisions(dataDir: string): RecallDecision[] {
  return loadIfExists(
    dataDir,
    (store) => store.listDecisions(),
    () => [],
  );
}

export function saveDecisions(
  dataDir: string,
  decisions: readonly RecallDecision[],
): void {
  withLibraryTx(dataDir, (store) => store.replaceDecisions(decisions));
}

export function loadCollections(dataDir: string): CollectionRecord[] {
  return loadIfExists(
    dataDir,
    (store) => store.listCollections(),
    () => [],
  );
}

export function saveCollections(
  dataDir: string,
  records: readonly CollectionRecord[],
): void {
  withLibraryTx(dataDir, (store) => store.replaceCollections(records));
}

// ─── 经验库串行锁 ────────────────────────────────────────────────────

const libraryLocks = new Map<string, Promise<unknown>>();

/** 同一数据目录的读改写串行执行，避免回合前/回合后/页面操作交叉覆盖。 */
export async function withLibraryLock<T>(
  dataDir: string,
  task: () => Promise<T> | T,
): Promise<T> {
  if (!dataDir) throw new Error('插件数据目录不可用');
  const previous = libraryLocks.get(dataDir) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  libraryLocks.set(dataDir, tail);
  try {
    return await run;
  } finally {
    if (libraryLocks.get(dataDir) === tail) libraryLocks.delete(dataDir);
  }
}

// ─── 运行时 SKILL.md ─────────────────────────────────────────────────

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

let tempCounter = 0;

/**
 * 生成运行时的 SKILL.md：
 * frontmatter 由宿主技能加载器解析；description 用 JSON 字符串形式
 * 作为 YAML 双引号标量，避免冒号、引号等字符破坏 frontmatter。
 * 不生成「提问建议」小节，避免每个启用经验都进入助手系统提示。
 */
export function renderSkillMarkdown(
  skill: Pick<LearnedSkill, 'name' | 'title' | 'description' | 'body'>,
): string {
  if (!isValidSkillName(skill.name)) {
    throw new Error(`非法的技能名：${String(skill.name)}`);
  }
  const description =
    oneLine(skill.description) || oneLine(skill.title) || skill.name;
  const title = oneLine(skill.title).replace(/^#+\s*/, '') || skill.name;
  const body = skill.body.trim();
  return [
    '---',
    `name: ${skill.name}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    `# ${title}`,
    '',
    body,
    '',
  ].join('\n');
}

function writeSkillFileIn(dir: string, skill: Pick<LearnedSkill, 'name' | 'title' | 'description' | 'body'>): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  tempCounter += 1;
  const temp = `${file}.${process.pid}.${tempCounter}.tmp`;
  writeFileSync(temp, renderSkillMarkdown(skill), 'utf8');
  renameSync(temp, file);
}

export function writeSkillMarkdown(
  dataDir: string,
  skill: Pick<LearnedSkill, 'name' | 'title' | 'description' | 'body'>,
): void {
  writeSkillFileIn(skillDir(dataDir, skill.name), skill);
}

/** 写入暴露目录的 SKILL.md，仅在生效匹配方式为 SKILL 模式时存在。 */
export function writeExposedSkillMarkdown(
  dataDir: string,
  skill: Pick<LearnedSkill, 'name' | 'title' | 'description' | 'body'>,
): void {
  writeSkillFileIn(exposedSkillDir(dataDir, skill.name), skill);
}

export function removeExposedSkillMarkdown(dataDir: string, name: string): void {
  if (!isValidSkillName(name)) return;
  rmSync(exposedSkillDir(dataDir, name), {
    recursive: true,
    force: true,
  });
}

/** 删除一条经验的全部运行时技能文件（全局目录与暴露目录）。 */
export function removeSkillMarkdown(dataDir: string, name: string): void {
  if (!isValidSkillName(name)) return;
  rmSync(skillDir(dataDir, name), { recursive: true, force: true });
  removeExposedSkillMarkdown(dataDir, name);
}

/**
 * 同步单条经验的运行时技能文件：
 * - active 时写全局 skills/，否则两处都删除；
 * - active 且 exposed 时写 exposed-skills/，否则删除暴露副本。
 */
export function syncSkillMarkdown(
  dataDir: string,
  skill: Pick<LearnedSkill, 'name' | 'title' | 'description' | 'body'>,
  options: { active: boolean; exposed: boolean },
): void {
  if (!isValidSkillName(skill.name)) return;
  if (options.active) {
    writeSkillMarkdown(dataDir, skill);
    if (options.exposed) writeExposedSkillMarkdown(dataDir, skill);
    else removeExposedSkillMarkdown(dataDir, skill.name);
  } else {
    removeSkillMarkdown(dataDir, skill.name);
  }
}

/** 暴露目录中是否至少存在一条可被宿主扫描到的技能。 */
export function hasExposedSkillFiles(dataDir: string): boolean {
  if (!dataDir) return false;
  let root = '';
  try {
    root = exposedSkillsDir(dataDir);
  } catch {
    return false;
  }
  if (!existsSync(root)) return false;
  try {
    return readdirSync(root, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() &&
        isValidSkillName(entry.name) &&
        existsSync(join(root, entry.name, 'SKILL.md')),
    );
  } catch {
    return false;
  }
}

/** 对账一个技能目录：删除不属于 desired 的旧目录，并重写 desired 中每条经验的 SKILL.md。 */
function reconcileDir(
  root: string,
  desired: ReadonlyMap<string, LearnedSkill>,
  write: (skill: LearnedSkill) => void,
): void {
  if (existsSync(root)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch (error) {
      console.warn('[autonomous-learning] 读取技能目录失败', root, error);
    }
    for (const entry of entries) {
      if (!desired.has(entry)) {
        rmSync(join(root, entry), { recursive: true, force: true });
      }
    }
  }
  for (const skill of desired.values()) {
    write(skill);
  }
}

/**
 * 对账运行时技能目录：skills/ 保存全部启用且未待优化的经验；
 * exposed-skills/ 只保存生效匹配方式为 skill-list 的经验（供宿主扫描）。
 * 宿主激活、数据变化或主设置切换后调用，保证磁盘与经验库一致。
 */
export function reconcileSkills(
  dataDir: string,
  skills: readonly LearnedSkill[],
  globalMode: MatchMode,
): void {
  const active = new Map<string, LearnedSkill>();
  const exposed = new Map<string, LearnedSkill>();
  for (const skill of skills) {
    if (skill.enabled && !skill.needsOptimization && isValidSkillName(skill.name)) {
      active.set(skill.name, skill);
      if (effectiveSkillMatchMode(skill, globalMode) === 'skill-list') {
        exposed.set(skill.name, skill);
      }
    }
  }
  reconcileDir(skillsDir(dataDir), active, (skill) => {
    writeSkillMarkdown(dataDir, skill);
  });
  reconcileDir(exposedSkillsDir(dataDir), exposed, (skill) => {
    writeExposedSkillMarkdown(dataDir, skill);
  });
}

/** 列出 dataDir 下旧版遗留的工作区数据目录（仅用于迁移）。 */
export function listWorkspaceIds(dataDir: string): string[] {
  const root = join(dataDir, 'workspaces');
  if (!existsSync(root)) return [];
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isValidWorkspaceId(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}
