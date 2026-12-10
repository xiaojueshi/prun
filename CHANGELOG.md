# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本 (SemVer)](https://semver.org/lang/zh-CN/) 规范。
提交记录通过 `bun run changelog` / `bun run release <version>` 自动归类生成，并在发布时同步至 GitHub Release Notes。

## [0.1.0] - 2026-12-10

### 新增 (Added)

- 初始化独立多 Agent 通用本地多项目运行器 `prun`（单文件零外部依赖二进制，内嵌 React + Tailwind + Vite Web UI）
- 支持 Java（Maven / Gradle，含多模块微服务默认模块目录启动与一键切聚合根启动）与前端（Bun / pnpm / npm / Yarn）自动发现与生命周期托管
- 防幽灵进程 Supervisor（POSIX 独立进程组 + `__PRUN_RUN_ID` 逃逸清扫、Windows 进程树终止、`active-runs.json` 原子账本与启动时间指纹崩溃自愈）
- 三通道 AI Agent 接入（Streamable HTTP `/mcp`、极轻 `prun mcp` stdio 桥接、全量 CLI `--json` 与引导 Skill）
- SSE 实时事件流、NDJSON 结构化日志落盘与端口冲突归因诊断
- 内置 CLI 自动更新（`prun update`），基于 Release 静态 `manifest.json` 绕开 GitHub API 限流，支持多镜像源自动回退与 SHA-256 强制校验
- 配置 GitHub Actions CI 与 5 平台自动打包发布流水线（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`windows-x64`）及跨平台一键安装脚本
