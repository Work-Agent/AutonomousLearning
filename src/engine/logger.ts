/**
 * 知鉴本地排查日志：
 *
 * - 日志写入插件数据目录下的 logs/ 子目录，按本地日期每天生成一个文件
 *   （zhijian-YYYY-MM-DD.log），同一天追加写入；
 * - 只保留最近 3 天（今天与之前 2 天），启动与跨天写入时自动清理更早的日志文件；
 * - 每行一条 JSON 风格的文本日志：本地时间 + 级别 + 事件名 + 详情；
 * - 日志写入全部容错，任何磁盘异常都不能影响经验库与会话流程。
 */

import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { LogFileInfo, LogInfo } from '../shared/types.ts';

export const LOG_RETENTION_DAYS = 3;
export const LOG_DIR_NAME = 'logs';
const LOG_FILE_PREFIX = 'zhijian-';
const LOG_FILE_SUFFIX = '.log';
const LOG_FILE_PATTERN = /^zhijian-(\d{4}-\d{2}-\d{2})\.log$/;
/** 单条日志中任意字段的最大字符数，避免模型输出或长正文撑大日志文件。 */
const MAX_FIELD_CHARS = 2_000;
const MAX_ARRAY_ITEMS = 50;
const MAX_DEPTH = 6;

export type PluginLogLevel = 'info' | 'warn' | 'error';
export type LogData = Record<string, unknown>;

export interface LoggerOptions {
  now?: () => Date;
  retentionDays?: number;
}

export interface PluginFileLogger {
  readonly dataDir: string;
  readonly dir: string;
  readonly retentionDays: number;
  info(event: string, data?: LogData): void;
  warn(event: string, data?: LogData): void;
  error(event: string, data?: LogData): void;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 本地日期键（YYYY-MM-DD），用于日志文件名与保留天数比较。 */
export function logDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 带本地时区偏移的 ISO 时间，便于排查时直接看出用户本地时间。 */
function localIsoTimestamp(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${logDateKey(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function logDirOf(dataDir: string): string {
  return join(dataDir, LOG_DIR_NAME);
}

function logFileOfDate(dir: string, dateKey: string): string {
  return join(dir, `${LOG_FILE_PREFIX}${dateKey}${LOG_FILE_SUFFIX}`);
}

/** 相对今天保留最近 retentionDays 天（含今天）的最早日期键。 */
function retentionCutoffKey(now: Date, retentionDays: number): string {
  const keepDays = Math.max(1, Math.floor(retentionDays));
  const cutoff = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - (keepDays - 1),
  );
  return logDateKey(cutoff);
}

/** 删除超出保留期的日志文件；只匹配本插件命名的文件，不碰目录里的其它内容。 */
export function cleanupOldLogs(
  dir: string,
  now: Date = new Date(),
  retentionDays: number = LOG_RETENTION_DAYS,
): string[] {
  const removed: string[] = [];
  const cutoff = retentionCutoffKey(now, retentionDays);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const match = LOG_FILE_PATTERN.exec(name);
    if (!match) continue;
    if (match[1]! >= cutoff) continue;
    try {
      rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      // 单个旧文件删除失败不阻塞后续写入与清理。
    }
  }
  return removed;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > MAX_FIELD_CHARS
      ? `${value.slice(0, MAX_FIELD_CHARS)}…（共 ${value.length} 字）`
      : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'symbol') return value.toString();
  if (value instanceof Error) {
    return sanitizeValue(value.message, depth);
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_DEPTH) return '[Array]';
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeValue(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      items.push(`…（共 ${value.length} 项）`);
    }
    return items;
  }
  if (typeof value === 'object') {
    if (depth >= MAX_DEPTH) return '[Object]';
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(source)) {
      if (item === undefined) continue;
      result[key] = sanitizeValue(item, depth + 1);
    }
    return result;
  }
  return String(value);
}

function serializeData(data: LogData | undefined): string {
  if (!data) return '';
  try {
    return ` ${JSON.stringify(sanitizeValue(data, 0))}`;
  } catch {
    return ' {"logSerializeError":true}';
  }
}

/** 创建一个日志写入器；首次写入（或跨天）时自动建目录并清理过期日志。 */
export function createPluginFileLogger(
  dataDir: string,
  options: LoggerOptions = {},
): PluginFileLogger {
  const now = options.now ?? (() => new Date());
  const retentionDays = Math.max(
    1,
    Math.floor(options.retentionDays ?? LOG_RETENTION_DAYS),
  );
  const dir = logDirOf(dataDir);
  let activeDateKey: string | null = null;

  const prepareForDate = (current: Date): string => {
    const dateKey = logDateKey(current);
    if (dateKey !== activeDateKey) {
      mkdirSync(dir, { recursive: true });
      cleanupOldLogs(dir, current, retentionDays);
      activeDateKey = dateKey;
    }
    return dateKey;
  };

  const write = (level: PluginLogLevel, event: string, data?: LogData): void => {
    try {
      const current = now();
      const dateKey = prepareForDate(current);
      const line = `${localIsoTimestamp(current)} [${level.toUpperCase()}] ${event}${serializeData(data)}\n`;
      try {
        appendFileSync(logFileOfDate(dir, dateKey), line, 'utf8');
      } catch (error) {
        // 目录可能被外部清理或磁盘暂时不可写：重置状态，下一条日志重新建目录。
        activeDateKey = null;
        throw error;
      }
    } catch {
      // 日志只用于排查，写入失败绝不影响经验库主流程。
    }
  };

  return {
    dataDir,
    dir,
    retentionDays,
    info: (event, data) => write('info', event, data),
    warn: (event, data) => write('warn', event, data),
    error: (event, data) => write('error', event, data),
  };
}

const loggerCache = new Map<string, PluginFileLogger>();

function cachedLogger(dataDir: string): PluginFileLogger {
  const existing = loggerCache.get(dataDir);
  if (existing) return existing;
  const created = createPluginFileLogger(dataDir);
  // 正常情况下一个进程只使用一个插件数据目录；限制缓存规模，避免异常场景无限增长。
  if (loggerCache.size >= 32) loggerCache.clear();
  loggerCache.set(dataDir, created);
  return created;
}

/** 供业务代码写日志的统一入口：dataDir 为空或写入失败时静默跳过。 */
export function writePluginLog(
  dataDir: string | null | undefined,
  level: PluginLogLevel,
  event: string,
  data?: LogData,
): void {
  if (!dataDir) return;
  try {
    cachedLogger(dataDir)[level](event, data);
  } catch {
    // 忽略日志写入异常。
  }
}

/** 返回日志目录、保留天数与当前日志文件列表（只列出本插件命名的日志文件）。 */
export function getLogInfo(
  dataDir: string,
  options: LoggerOptions = {},
): LogInfo {
  const now = options.now ?? (() => new Date());
  const retentionDays = Math.max(
    1,
    Math.floor(options.retentionDays ?? LOG_RETENTION_DAYS),
  );
  const dir = logDirOf(dataDir);
  try {
    mkdirSync(dir, { recursive: true });
    cleanupOldLogs(dir, now(), retentionDays);
  } catch {
    // 目录不可建 / 不可清理时仍返回路径，文件列表在下面尽量读取。
  }
  const files: LogFileInfo[] = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!LOG_FILE_PATTERN.test(name)) continue;
      try {
        const info = statSync(join(dir, name));
        if (!info.isFile()) continue;
        files.push({
          name,
          size: info.size,
          modifiedAt: Math.round(info.mtimeMs),
        });
      } catch {
        // 文件可能在列目录后被清理，忽略单个异常。
      }
    }
  } catch {
    // 目录不可读时返回空文件列表。
  }
  files.sort((a, b) => b.name.localeCompare(a.name));
  return { dir, retentionDays, files };
}

export type FolderOpener = (dir: string) => Promise<void>;

/** 用系统文件管理器打开目录；Linux 用 xdg-open，macOS 用 open，Windows 用 explorer.exe。 */
export function openFolderWithSystem(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const command =
      process.platform === 'darwin'
        ? 'open'
        : process.platform === 'win32'
          ? 'explorer.exe'
          : 'xdg-open';
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [dir], { detached: true, stdio: 'ignore' });
    } catch (error) {
      reject(
        new Error(
          `无法启动系统文件管理器：${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      return;
    }
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(new Error(`无法打开日志文件夹：${error.message}`));
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

/** 确保日志目录存在后用系统文件管理器打开。 */
export async function openLogDirectory(
  dataDir: string,
  opener: FolderOpener = openFolderWithSystem,
  options: LoggerOptions = {},
): Promise<LogInfo> {
  const info = getLogInfo(dataDir, options);
  mkdirSync(info.dir, { recursive: true });
  await opener(info.dir);
  return info;
}
