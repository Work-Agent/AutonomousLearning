#!/usr/bin/env node
// 校验构建产物是否符合 WorkStudio 的插件契约。
//
//   node scripts/verify-contract.mjs
//
// 只检查静态注册面（清单 / 命令 / 生命周期 / 会话钩子 / 权限），
// 不调用模型、不打开数据库、不触发任何会话或文件访问。需要先运行 `pnpm build`。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pluginRoot = root
const PLUGIN_ID = 'autonomous-learning'

/**
 * 允许对助手开放的命令白名单。默认全部关闭；
 * 批准、删除、编辑、反馈、导入导出等写操作不得加入。
 * 唯一开放的命令只生成待审核候选，不自动启用，因此不需要授权上限。
 */
const AGENT_COMMANDS = new Map([
  ['autonomous-learning.distillCurrentSession', { maxGrant: undefined }],
])

let failed = 0

function check(condition, message) {
  if (condition) return
  failed++
  console.error(`  ✗ ${message}`)
}

const pkg = JSON.parse(
  readFileSync(join(pluginRoot, 'package.json'), 'utf8'),
)
const ws = pkg.workstudio ?? {}

console.log(`\n${PLUGIN_ID}@${pkg.version ?? '?'}`)

check(ws.id === PLUGIN_ID, `workstudio.id 应为 "${PLUGIN_ID}"`)
check(ws.label === '知鉴', 'workstudio.label 应为 "知鉴"')
const entry = pkg.exports?.['./workstudio']
check(Boolean(entry), 'exports["./workstudio"] 缺失')
const content = ws.pages?.content
check(Boolean(content), 'pages.content 缺失')
for (const file of [entry, content]) {
  if (!file) continue
  check(existsSync(join(pluginRoot, file)), `文件不存在：${file}`)
}
if (content && existsSync(join(pluginRoot, content))) {
  check(statSync(join(pluginRoot, content)).isFile(), `pages.content 不是文件：${content}`)
}

const skills = Array.isArray(ws.skills) ? ws.skills : []
check(skills.length > 0, 'workstudio.skills 为空')
for (const dir of skills) {
  check(
    existsSync(join(pluginRoot, dir, 'SKILL.md')),
    `缺少技能说明：${dir}/SKILL.md`,
  )
}

const permissions = Array.isArray(ws.permissions) ? ws.permissions : []
for (const type of ['ai', 'sessions']) {
  check(
    permissions.some((item) => item?.type === type && item?.desc),
    `workstudio.permissions 缺少 ${type} 权限说明`,
  )
}

// 插件依赖 WorkStudio 0.6.45 引入的权限声明与会话/模型/技能 API，SDK 不得回退到更早版本。
const MIN_SDK = [0, 3, 9]
const sdkDep = pkg.dependencies?.['@work-studio/sdk']
const sdkMatch =
  typeof sdkDep === 'string' ? /^(?:[~^]|>=?)?\s*(\d+)\.(\d+)\.(\d+)/.exec(sdkDep) : null
if (!sdkMatch) {
  check(false, `@work-studio/sdk 应使用 npm 版本（>= 0.3.9，对应 WorkStudio >= 0.6.45）：${sdkDep ?? '缺失'}`)
} else {
  const parts = sdkMatch.slice(1, 4).map(Number)
  const newer =
    parts[0] !== MIN_SDK[0]
      ? parts[0] > MIN_SDK[0]
      : parts[1] !== MIN_SDK[1]
        ? parts[1] > MIN_SDK[1]
        : parts[2] >= MIN_SDK[2]
  check(
    newer,
    `@work-studio/sdk 需 >= 0.3.9（对应 WorkStudio >= 0.6.45），当前为 ${sdkDep}`,
  )
}

const apiFile = join(pluginRoot, 'api.json')
check(existsSync(apiFile), '缺少 api.json（请运行 build）')
const commandsFile = join(pluginRoot, 'commands.json')
check(existsSync(commandsFile), '缺少 commands.json（请运行 build）')

let contribution = null
try {
  const module = await import(
    `${pathToFileURL(join(pluginRoot, entry ?? 'dist/engine.js')).href}?verify=${Date.now()}`
  )
  contribution = module.workstudio ?? module.default ?? null
} catch (error) {
  failed++
  console.error(
    `  ✗ 插件入口求值失败 · ${
      error instanceof Error ? (error.stack ?? error.message) : String(error)
    }`,
  )
}

if (contribution) {
  check(typeof contribution === 'object', '入口未导出 workstudio')
  const commandNames = Object.keys(contribution.commands ?? {})
  check(commandNames.length > 0, 'commands 为空')
  for (const name of commandNames) {
    check(
      name.startsWith(`${PLUGIN_ID}.`),
      `命令名必须以 ${PLUGIN_ID}. 开头：${name}`,
    )
  }

  const raw = JSON.parse(readFileSync(commandsFile, 'utf8'))
  const declared = new Map(
    (Array.isArray(raw) ? raw : (raw.commands ?? [])).map((command) => [
      command.name,
      command,
    ]),
  )
  check(
    declared.size === commandNames.length,
    `静态命令数 ${declared.size} 与动态命令数 ${commandNames.length} 不一致`,
  )
  for (const [name, command] of Object.entries(contribution.commands ?? {})) {
    const item = declared.get(name)
    check(Boolean(item), `缺少静态描述：${name}`)
    if (!item) continue
    check(item.summary === command.summary, `summary 不一致：${name}`)
    check(
      JSON.stringify(item.args ?? {}) === JSON.stringify(command.args ?? {}),
      `args 不一致：${name}`,
    )
    check(
      typeof command.run === 'function',
      `命令缺少 run 处理函数：${name}`,
    )
    const expected = AGENT_COMMANDS.get(name)
    if (expected) {
      check(
        command.expose?.agent === true,
        `白名单命令应显式对助手开放：${name}`,
      )
      check(
        command.expose?.maxGrant === expected.maxGrant,
        expected.maxGrant
          ? `命令授权上限应为 ${expected.maxGrant}：${name}`
          : `命令不应收紧授权上限：${name}`,
      )
    } else {
      check(
        command.expose?.agent !== true,
        `插件命令应默认对助手关闭：${name}`,
      )
    }
  }
  for (const name of AGENT_COMMANDS.keys()) {
    check(commandNames.includes(name), `白名单命令缺失：${name}`)
  }

  check(
    typeof contribution.lifecycle?.activate === 'function',
    '缺少 lifecycle.activate',
  )
  check(
    typeof contribution.lifecycle?.deactivate === 'function',
    '缺少 lifecycle.deactivate',
  )
  check(
    typeof contribution.lifecycle?.runtimeSkillPaths === 'function',
    '缺少 lifecycle.runtimeSkillPaths',
  )
  check(contribution.events === true, '应声明 events 资源')
  check(
    typeof contribution.agent?.beforeTurn === 'function',
    '缺少 agent.beforeTurn',
  )
  check(
    typeof contribution.agent?.afterTurn === 'function',
    '缺少 agent.afterTurn',
  )
  check(
    contribution.resources &&
      typeof contribution.resources === 'object' &&
      Object.keys(contribution.resources).length === 0,
    '不应声明额外的资源适配器',
  )
}

// 静态命令描述中的名称与助手暴露标记（若清单包含 expose 字段）。
try {
  const raw = JSON.parse(readFileSync(commandsFile, 'utf8'))
  const list = Array.isArray(raw) ? raw : (raw.commands ?? [])
  for (const item of list) {
    check(
      typeof item.name === 'string' && item.name.startsWith(`${PLUGIN_ID}.`),
      `静态命令名必须以 ${PLUGIN_ID}. 开头：${item.name}`,
    )
    if (item.expose !== undefined) {
      const expected = AGENT_COMMANDS.get(item.name)
      check(
        (item.expose?.agent === true) === Boolean(expected),
        `静态清单的助手暴露标记不正确：${item.name}`,
      )
    }
  }
} catch {
  // commands.json 缺失或损坏已在上面报错。
}

if (failed > 0) {
  console.error(`\n契约校验失败：${failed} 项`)
  process.exit(1)
}
console.log('  ✓ 契约校验通过')
