import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PluginContext, PluginScope } from '@work-studio/sdk';
import {
  cleanupOldLogs,
  createPluginFileLogger,
  getLogInfo,
  logDateKey,
  logDirOf,
  openLogDirectory,
  writePluginLog,
} from '../src/engine/logger.ts';
import {
  getLogInfoForScope,
  handleAfterTurn,
  openLogFolder,
} from '../src/engine/service.ts';
import { workstudio } from '../src/engine.ts';

const createdDirs: string[] = [];

function tempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zhijian-logger-'));
  createdDirs.push(dir);
  return dir;
}

function readLogText(dataDir: string, dateKey: string): string {
  return readFileSync(
    join(logDirOf(dataDir), `zhijian-${dateKey}.log`),
    'utf8',
  );
}

function logEntries(dataDir: string): Array<{ event: string; data: Record<string, unknown> }> {
  const text = readLogText(dataDir, logDateKey(new Date()));
  return text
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

/** 模拟宿主设置存储：按键保存、值变化时触发对应 watch 回调。 */
function createSettingsWatchScope(dataDir: string) {
  const settings = new Map<string, unknown>();
  const listeners = new Map<string, Set<(next: unknown) => void>>();
  const scope = {
    pluginId: 'autonomous-learning',
    dataDir,
    tempDir: join(dataDir, 'tmp'),
    settings: {
      get: <T,>(key: string, fallback: T): T =>
        settings.has(key) ? (settings.get(key) as T) : fallback,
      set: () => undefined,
      watch: <T,>(key: string, callback: (next: T) => void) => {
        let set = listeners.get(key);
        if (!set) {
          set = new Set();
          listeners.set(key, set);
        }
        const wrapped = callback as (next: unknown) => void;
        set.add(wrapped);
        return () => {
          set.delete(wrapped);
        };
      },
    },
    events: { emit: () => undefined },
    skills: { refresh: async () => undefined },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  } as unknown as PluginScope;

  const applyPatch = (patch: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(patch)) {
      const existed = settings.has(key);
      const previous = settings.get(key);
      settings.set(key, value);
      if (existed && Object.is(previous, value)) continue;
      for (const listener of [...(listeners.get(key) ?? [])]) listener(value);
    }
  };
  return { scope, applyPatch };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true });
  }
});

describe('日志模块', () => {
  it('本地日期键按 YYYY-MM-DD 补零', () => {
    expect(logDateKey(new Date(2026, 0, 4))).toBe('2026-01-04');
    expect(logDateKey(new Date(2026, 11, 28))).toBe('2026-12-28');
  });

  it('按本地日期写入日志文件，同一天追加，包含级别与事件数据', () => {
    const dataDir = tempDataDir();
    const current = new Date(2026, 0, 4, 9, 5, 6, 7);
    const logger = createPluginFileLogger(dataDir, { now: () => current });
    logger.info('turn.before', { prompt: '你好', threshold: 0.55 });
    logger.warn('match.error', { message: '检索失败' });
    logger.error('app.crash', { detail: 'unknown' });

    const file = join(logDirOf(dataDir), 'zhijian-2026-01-04.log');
    expect(logger.dir).toBe(logDirOf(dataDir));
    expect(logger.retentionDays).toBe(3);
    expect(existsSync(file)).toBe(true);

    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      /^2026-01-04T09:05:06\.007[+-]\d{2}:\d{2} \[INFO\] turn\.before /,
    );
    expect(JSON.parse(lines[0]!.slice(lines[0]!.indexOf('{')))).toEqual({
      prompt: '你好',
      threshold: 0.55,
    });
    expect(lines[1]).toContain(' [WARN] match.error ');
    expect(lines[2]).toContain(' [ERROR] app.crash ');
  });

  it('跨天后写入新日期文件，并只保留最近 3 天日志', () => {
    const dataDir = tempDataDir();
    const logsDir = logDirOf(dataDir);
    mkdirSync(logsDir, { recursive: true });
    for (const day of [
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
    ]) {
      writeFileSync(join(logsDir, `zhijian-${day}.log`), `old ${day}\n`, 'utf8');
    }
    writeFileSync(join(logsDir, 'notes.txt'), 'keep me', 'utf8');
    writeFileSync(join(logsDir, 'zhijian-backup.log'), 'keep me too', 'utf8');

    let current = new Date(2026, 0, 4, 23, 59, 59);
    const logger = createPluginFileLogger(dataDir, { now: () => current });
    logger.info('day.one', {});
    expect(existsSync(join(logsDir, 'zhijian-2026-01-01.log'))).toBe(false);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-02.log'))).toBe(true);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-03.log'))).toBe(true);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-04.log'))).toBe(true);
    expect(existsSync(join(logsDir, 'notes.txt'))).toBe(true);
    expect(existsSync(join(logsDir, 'zhijian-backup.log'))).toBe(true);

    current = new Date(2026, 0, 5, 0, 0, 1);
    logger.info('day.two', {});
    expect(existsSync(join(logsDir, 'zhijian-2026-01-02.log'))).toBe(false);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-03.log'))).toBe(true);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-04.log'))).toBe(true);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-05.log'))).toBe(true);
    expect(readLogText(dataDir, '2026-01-05')).toContain('day.two');
  });

  it('cleanupOldLogs 只清理超过保留期的日期日志', () => {
    const dataDir = tempDataDir();
    const logsDir = logDirOf(dataDir);
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'zhijian-2026-01-01.log'), 'a');
    writeFileSync(join(logsDir, 'zhijian-2026-01-02.log'), 'b');
    writeFileSync(join(logsDir, 'zhijian-2026-01-04.log'), 'c');
    const removed = cleanupOldLogs(logsDir, new Date(2026, 0, 4), 3);
    expect(removed).toEqual(['zhijian-2026-01-01.log']);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-02.log'))).toBe(true);
    expect(existsSync(join(logsDir, 'zhijian-2026-01-04.log'))).toBe(true);
  });

  it('超长字符串、超长数组与 Error 会被截断或安全序列化', () => {
    const dataDir = tempDataDir();
    const current = new Date(2026, 0, 4, 10, 0, 0);
    const logger = createPluginFileLogger(dataDir, { now: () => current });
    logger.info('large.event', {
      text: '甲'.repeat(2500),
      list: Array.from({ length: 60 }, (_, index) => index),
      error: new Error('模型调用超时'),
      empty: undefined,
    });
    const line = readLogText(dataDir, '2026-01-04').trim();
    const payload = JSON.parse(line.slice(line.indexOf('{')));
    expect(payload.text.startsWith('甲'.repeat(2000))).toBe(true);
    expect(payload.text).toContain('共 2500 字');
    expect(payload.text.length).toBeLessThan(2100);
    expect(payload.list).toHaveLength(51);
    expect(payload.list[50]).toBe('…（共 60 项）');
    expect(payload.error).toBe('模型调用超时');
    expect('empty' in payload).toBe(false);
  });

  it('writePluginLog 在目录不可写时静默跳过', () => {
    const base = tempDataDir();
    const blocker = join(base, 'not-a-dir');
    writeFileSync(blocker, 'file', 'utf8');
    expect(() =>
      writePluginLog(blocker, 'info', 'should.not.throw', {}),
    ).not.toThrow();
  });

  it('getLogInfo 建目录、清理过期日志并按名称倒序列出文件', () => {
    const dataDir = tempDataDir();
    const logsDir = logDirOf(dataDir);
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'zhijian-2025-12-30.log'), 'expired');
    writeFileSync(join(logsDir, 'zhijian-2026-01-02.log'), '12345');
    writeFileSync(join(logsDir, 'zhijian-2026-01-04.log'), '1234567');
    writeFileSync(join(logsDir, 'other.log'), 'ignored');

    const info = getLogInfo(dataDir, { now: () => new Date(2026, 0, 4, 12, 0, 0) });
    expect(info.dir).toBe(logsDir);
    expect(info.retentionDays).toBe(3);
    expect(info.files.map((file) => file.name)).toEqual([
      'zhijian-2026-01-04.log',
      'zhijian-2026-01-02.log',
    ]);
    expect(info.files[0]!.size).toBe(7);
    expect(info.files[1]!.size).toBe(5);
    expect(existsSync(join(logsDir, 'zhijian-2025-12-30.log'))).toBe(false);

    const emptyDir = tempDataDir();
    const emptyInfo = getLogInfo(join(emptyDir, 'nested'));
    expect(emptyInfo.files).toEqual([]);
    expect(existsSync(join(emptyDir, 'nested', 'logs'))).toBe(true);
  });

  it('openLogDirectory 确保日志目录存在后交给注入的文件夹打开器', async () => {
    const dataDir = tempDataDir();
    let opened = '';
    const info = await openLogDirectory(dataDir, async (dir) => {
      opened = dir;
    });
    expect(opened).toBe(info.dir);
    expect(existsSync(info.dir)).toBe(true);

    await expect(
      openLogDirectory(dataDir, async () => {
        throw new Error('no file manager');
      }),
    ).rejects.toThrow('no file manager');
  });

  it('用户保存设置时记录 settings.change，合并同次保存的多个键并带前后值', async () => {
    const dataDir = tempDataDir();
    const { scope, applyPatch } = createSettingsWatchScope(dataDir);
    await workstudio.lifecycle?.activate?.(scope);
    try {
      applyPatch({ threshold: 0.7, maxInject: 3 });
      await Promise.resolve();
      let changes = logEntries(dataDir).filter(
        (entry) => entry.event === 'settings.change',
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]!.data.changed).toEqual({
        threshold: { from: 0.55, to: 0.7 },
        maxInject: { from: 2, to: 3 },
      });
      expect(changes[0]!.data.previous).toMatchObject({
        threshold: 0.55,
        maxInject: 2,
        matchMode: 'inject',
        distillLevel: 'strict',
      });
      expect(changes[0]!.data.current).toMatchObject({
        threshold: 0.7,
        maxInject: 3,
        matchMode: 'inject',
        distillLevel: 'strict',
      });

      // 保存相同值不产生新日志。
      applyPatch({ threshold: 0.7, maxInject: 3 });
      await Promise.resolve();
      changes = logEntries(dataDir).filter(
        (entry) => entry.event === 'settings.change',
      );
      expect(changes).toHaveLength(1);

      // 切换匹配方式同样记录；旧版提炼键变化经归一化后也会记录。
      applyPatch({ matchMode: 'skill-list', distillMode: 'manual' });
      await Promise.resolve();
      changes = logEntries(dataDir).filter(
        (entry) => entry.event === 'settings.change',
      );
      expect(changes).toHaveLength(2);
      expect(changes[1]!.data.changed).toEqual({
        matchMode: { from: 'inject', to: 'skill-list' },
        distillLevel: { from: 'strict', to: 'off' },
      });
    } finally {
      await workstudio.lifecycle?.deactivate?.(scope);
    }

    // 停用后取消监听，后续设置写入不再记录。
    const before = logEntries(dataDir).length;
    applyPatch({ threshold: 0.8 });
    await Promise.resolve();
    expect(logEntries(dataDir)).toHaveLength(before);
  });

  it('模型调用完成时记录模型原始输出预览与输出字数', async () => {
    const dataDir = tempDataDir();
    const { scope: baseScope } = createSettingsWatchScope(dataDir);
    const responseText = JSON.stringify({
      valuable: false,
      reason: '只是普通问候，没有形成可复用步骤',
    });
    const scope = baseScope as unknown as Record<string, unknown>;
    scope['sessions'] = {
      messages: async () => [
        {
          role: 'user',
          blocks: [
            {
              type: 'text',
              text: '帮我看看本周的工作记录，并给出一份简单的整理建议。',
            },
          ],
        },
        {
          role: 'assistant',
          blocks: [
            {
              type: 'text',
              text: '本周工作记录已整理：主要完成需求梳理、接口联调与测试，建议下周优先处理遗留问题并补充回归验证。',
            },
          ],
        },
      ],
    };
    scope['model'] = { complete: async () => responseText };

    await handleAfterTurn(
      {
        workspaceId: 'ws-demo',
        sessionId: 'session-log',
        persisted: true,
        prompt: '帮我看看本周的工作记录，并给出一份简单的整理建议。',
        isNewSession: false,
        reason: 'completed',
      },
      baseScope,
    );

    const done = logEntries(dataDir).find(
      (entry) => entry.event === 'model.done',
    );
    expect(done).toBeDefined();
    expect(done!.data.purpose).toBe('distill-turn');
    expect(done!.data.responseChars).toBe(responseText.length);
    expect(done!.data.responsePreview).toBe(responseText);
  });

  it('页面首次打开读取状态时记录 page.open 与当前设置，后续同步不重复记录', async () => {
    const dataDir = tempDataDir();
    const { scope, applyPatch } = createSettingsWatchScope(dataDir);
    await workstudio.lifecycle?.activate?.(scope);
    try {
      applyPatch({ threshold: 0.7, maxInject: 3, semanticGate: false });
      await Promise.resolve();
      const command = workstudio.commands['autonomous-learning.state'];
      const result = await command.run(
        { ref: 'autonomous://', workspaceId: 'ws-demo', open: true },
        {} as PluginContext,
      );
      expect(
        (result as { settings: Record<string, unknown> }).settings,
      ).toEqual({
        matchMode: 'inject',
        distillLevel: 'strict',
        threshold: 0.7,
        maxInject: 3,
        maxChars: 2400,
        semanticGate: false,
      });
      let opens = logEntries(dataDir).filter(
        (entry) => entry.event === 'page.open',
      );
      expect(opens).toHaveLength(1);
      expect(opens[0]!.data).toEqual({
        workspaceId: 'ws-demo',
        settings: {
          matchMode: 'inject',
          distillLevel: 'strict',
          threshold: 0.7,
          maxInject: 3,
          maxChars: 2400,
          semanticGate: false,
        },
      });

      // 页面后续同步与操作后刷新状态不带 open 标记，不重复记录。
      await command.run(
        { ref: 'autonomous://', workspaceId: 'ws-demo' },
        {} as PluginContext,
      );
      await command.run(
        { ref: 'autonomous://', workspaceId: 'ws-demo', open: false },
        {} as PluginContext,
      );
      opens = logEntries(dataDir).filter(
        (entry) => entry.event === 'page.open',
      );
      expect(opens).toHaveLength(1);
    } finally {
      await workstudio.lifecycle?.deactivate?.(scope);
    }
  });

  it('service 提供日志目录信息与打开日志文件夹，并记录打开结果', async () => {
    const dataDir = tempDataDir();
    const warnings: string[] = [];
    const scope = {
      dataDir,
      log: { warn: (message: string) => warnings.push(message) },
    } as unknown as PluginScope;

    const info = getLogInfoForScope(scope);
    expect(info.dir).toBe(join(dataDir, 'logs'));
    expect(info.retentionDays).toBe(3);

    let opened = '';
    const result = await openLogFolder(scope, async (dir) => {
      opened = dir;
    });
    expect(opened).toBe(info.dir);
    expect(result.dir).toBe(info.dir);
    expect(readLogText(dataDir, logDateKey(new Date()))).toContain('log.open');

    await expect(
      openLogFolder(scope, async () => {
        throw new Error('xdg-open 不存在');
      }),
    ).rejects.toThrow('xdg-open 不存在');
    expect(warnings.some((message) => message.includes('打开日志文件夹失败'))).toBe(
      true,
    );
    expect(readLogText(dataDir, logDateKey(new Date()))).toContain(
      'log.open-error',
    );

    const noDataDirScope = {
      dataDir: '',
      log: { warn: () => undefined },
    } as unknown as PluginScope;
    expect(() => getLogInfoForScope(noDataDirScope)).toThrow(
      '插件数据目录为空',
    );
    await expect(openLogFolder(noDataDirScope)).rejects.toThrow(
      '插件数据目录为空',
    );
  });
});
