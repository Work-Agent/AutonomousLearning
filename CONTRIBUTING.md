# 贡献指南

感谢参与改进 WorkStudio 知鉴（个人经验库）插件。本文说明开发环境、提交前检查和代码约定。

## 开发环境

- Node.js 22 或更高
- pnpm 12.15 或更高
- WorkStudio 宿主 0.6.45 或更高版本（联调插件页面、会话钩子与宿主命令时需要）

```bash
pnpm install
pnpm verify
```

> `package.json` 使用 npm 上的 `@work-studio/sdk` 正式版本（当前 `0.3.9`，对应 WorkStudio 0.6.45 及以上）。联调本地 SDK 时可临时通过 `pnpm.overrides` 指向 `../WorkStudio/packages/sdk`，不要提交该改动，详见 [README.md](README.md) 的「发布」章节。

## 工作流

1. 创建分支，不要在默认分支上直接提交
2. 修改代码并补充测试
3. 提交前运行 `pnpm verify`，必须通过
4. 提交 PR，说明动机、实现方式与验证过程

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm build` | 构建页面、引擎入口并生成 `commands.json` / `api.json` / `api.d.ts` |
| `pnpm typecheck` | TypeScript 类型检查 |
| `pnpm test` | 运行 vitest 单元测试 |
| `pnpm verify` | typecheck + test + build + 契约校验 |
| `pnpm verify:contract` | 仅校验插件注册契约（需先构建） |
| `pnpm install:plugins` | 安装到 dev profile 的插件目录 |
| `pnpm install:plugins:prod` | 安装到正式 profile 的插件目录 |
| `pnpm pack:plugins` | 生成插件 zip 与校验和 |
| `pnpm clean` | 清理构建产物与生成文件 |

## 代码约定

- TypeScript + ESM，目标运行时为 Node 22
- 插件只能通过 WorkStudio SDK 访问宿主能力，不直接依赖宿主内部模块
- 页面保持纯 DOM 渲染，不得引入 `innerHTML`、`eval` 或未清洗的 HTML
- 注释使用简体中文
- 安全相关路径（经验包导入导出与完整性校验、路径 token 与文件读写、运行时技能目录对账、页面渲染、日志与隐私、助手命令暴露面、模型输出解析）的改动必须在 PR 中显式说明
- 新增运行时依赖前请先讨论，避免引入 copyleft 许可证或体积过大的库；运行时依赖变化时同步更新 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)

## 测试

- 测试位于 `test/`，使用 vitest
- 匹配打分、经验包校验、存储迁移、业务编排与页面构建的改动应补充对应测试
- 测试数据请使用虚构样例，不要写入真实的路径、账号、卡号或会话内容
- `pnpm verify:contract` 不调用模型、不打开数据库，只校验插件注册契约

## 提交信息

建议使用 `type(scope): 描述` 形式，例如：

```
fix(match): 修正低阈值下仅反馈分过线的问题
feat(page): 支持拖入 Markdown 解析为经验
```

## 许可证

提交贡献即表示同意以项目的 [MIT](LICENSE) 许可证授权你的贡献。
