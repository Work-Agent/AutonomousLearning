# 第三方组件声明

WorkStudio 知鉴（个人经验库）插件（AutonomousLearning）  
Copyright (c) 2026 SimbaLink

本产品在构建时将下列第三方组件打包进分发产物（`dist/engine.js` 与
`dist/page/`）。各组件的版权归其作者所有，并依其各自的许可证授权使用。
MIT、BSD、ISC 等许可证要求在分发时保留相应的版权声明和许可证文本；发布构建须
将本文件及所列组件的许可证文本一并放入分发包。

## 运行时依赖（含传递依赖）

| 组件 | 版本 | 许可证 |
|---|---|---|
| `@work-studio/sdk` | 0.3.9 | MIT |

`@work-studio/sdk` 的贡献声明与校验辅助代码随引擎入口一并打包进
`dist/engine.js`；插件页面为纯 DOM 实现，不包含第三方运行时组件。Node.js
内置模块（`node:sqlite`、`node:fs`、`node:crypto`、`node:child_process` 等）
不随插件打包，由宿主运行时提供。

## 构建期工具（不随包分发）

以下开发依赖仅用于构建、类型检查与测试，不进入分发包：`vite`（MIT）、
`typescript`（Apache-2.0）、`vitest`（MIT）、`fflate`（MIT，仅用于 `scripts/pack.mjs`
生成发布 zip）。

> 本清单由 `pnpm licenses list --prod` 与实际打包产物生成。依赖升级后请重新生成。
