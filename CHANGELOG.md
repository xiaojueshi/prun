# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本 (SemVer)](https://semver.org/lang/zh-CN/) 规范。
提交记录通过 `bun run changelog` / `bun run release <version>` 自动归类生成，并在发布时同步至 GitHub Release Notes。

## [0.5.0] - 2026-12-29

### 新增 (Added)

- 使用 `prun run` 直接启动服务，无需登记工作区或项目。直接启动的服务与项目服务共用 Web 全局概览，可查看日志、停止、重启或从历史手动再启动。
- 在启动 Daemon 时设置 `PRUN_ALLOW_MCP_COMMANDS=1`，可让 Agent 通过 MCP 直接启动和管理服务。局域网调用需要有效访问令牌。
- Agent 会话结束后服务继续运行。显式停止服务或关闭 Daemon 时，prun 清理托管进程树并保留日志、历史和工作目录文件。

完整变更见 [PR #2](https://github.com/xiaojueshi/prun/pull/2)。

## [0.4.3] - 2026-12-29

### 修复 (Fixed)

- **ci**: 所有平台改用 GitHub 免费原生 runner 以全量启用 AOT ([405f673](https://github.com/xiaojueshi/prun/commit/405f673597b34fcd6796a6f2eec35774440d1ec4))
- **ci**: 使用 macos-15 运行 darwin-arm64 构建 ([7ad611e](https://github.com/xiaojueshi/prun/commit/7ad611efaff3a0fe63442540764f34ebf7d57de7))
- **ci**: 使用 macos-15-intel 运行 darwin-x64 构建 ([b49de61](https://github.com/xiaojueshi/prun/commit/b49de6160112998632d725c8c5d176c916185cd8))

## [0.4.2] - 2026-12-29

### 修复 (Fixed)

- **windows**: 修复安装脚本校验清单解析并隐藏子进程控制台窗口 ([b30a970](https://github.com/xiaojueshi/prun/commit/b30a97029876bc4ebf48cdddf90c265e643c8868))

### 优化与变更 (Changed)

- **build**: 采用 Bun 1.5 AOT 编译并完善 README 文档 ([169055d](https://github.com/xiaojueshi/prun/commit/169055d8e4e06d13e5030a6e1aa3feee13ae7fb0))
- **ui**: 前端非首屏组件按需懒加载以缩减首屏主包 ([d3efcc8](https://github.com/xiaojueshi/prun/commit/d3efcc846e8d36c92871dcbd665e476c2b11f288))

## [0.4.1] - 2026-12-15

### 修复 (Fixed)

- **maven**: 修复 IDEA 直起 provided 依赖解析与同聚合根编排拆组竞态 ([8712eb7](https://github.com/xiaojueshi/prun/commit/8712eb79346a34f073f02127d838d870bb73118c))

## [0.4.0] - 2026-12-15

### 新增 (Added)

- **maven**: 默认采用 IDEA 风格直起（零 install）并支持编排合并预编译 ([b336efb](https://github.com/xiaojueshi/prun/commit/b336efb6d50fe567a04d74244b8e08ed25d4bb8c))

## [0.3.1] - 2026-12-10

### 优化与变更 (Changed)

- **runtime**: 异步并发探测本机运行环境版本并保留本地扫描缓存 ([f7b2639](https://github.com/xiaojueshi/prun/commit/f7b2639e62e155e5a5feeb4a833afd3243bb8f21))

## [0.3.0] - 2026-12-10

### 新增 (Added)

- **ui**: 新增工作区批量设置弹窗、单项目版本覆盖与运行环境管理页面 ([08f7768](https://github.com/xiaojueshi/prun/commit/08f7768b156de5ce301af40b33a01578d9817e9b))
- **workspace**: 支持工作区默认配置继承、Maven bootstrap.yaml 智能聚合根推断与运行版本覆盖 ([4145ca6](https://github.com/xiaojueshi/prun/commit/4145ca6fdcf7acf3e5fb39e46b1484f0d575e642))
- **runtime**: 新增与 mise 解耦的多来源运行环境管理与防冲突注入 ([e817304](https://github.com/xiaojueshi/prun/commit/e8173043c1fbad865a471009f84a13ef512ea338))

### 文档与工程 (Maintenance)

- 新增 ADR-0006 并更新词汇表、README 与 Agent 技能文档 ([0821c13](https://github.com/xiaojueshi/prun/commit/0821c13396fa1689f242869fefa2076672801a87))
- 补充 v0.3.0 运行环境管理、工作区默认继承与 Maven 智能默认测试 ([d369ced](https://github.com/xiaojueshi/prun/commit/d369ced51dbdbb79207c63e128b0263267f39c72))

## [0.2.1] - 2026-12-10

### 修复 (Fixed)

- **update**: 默认优先直连 GitHub，移除失效镜像并完善 README 完整使用指南 ([4fc01b0](https://github.com/xiaojueshi/prun/commit/4fc01b0fd8c8a1ddbb66f9132691bf34b5a299a5))

### 文档与工程 (Maintenance)

- **cli**: 补充 --lan、--token 与 Daemon/Web UI 生命周期完整帮助及文档说明 ([b764837](https://github.com/xiaojueshi/prun/commit/b7648379929f767eae3eefa7d604d835285ad91a))

## [0.2.0] - 2026-12-10

### 新增 (Added)

- **release**: 新增 CHANGELOG.md 自动生成与一键发版脚本，Release 自动同步变更日志 ([a671832](https://github.com/xiaojueshi/prun/commit/a6718324421d086017e553e06c85d0cd0fce50f2))
- **orchestration**: 编排支持逐项按就绪顺序串联启动（waitReady）与前置失败中止 ([89b33a2](https://github.com/xiaojueshi/prun/commit/89b33a260684780849a6769eb865968700d8f3af))
- **env**: 新增项目级自定义环境变量与 envFile 配置，支持敏感值掩码与 .env 粘贴导入 ([938fa8f](https://github.com/xiaojueshi/prun/commit/938fa8f889ae43d68d8a7d9ff39b162abaf9e7f6))
- **lan**: 新增局域网访问模式、动态私网白名单、强制持久化口令与 Web UI 锁屏适配 ([8f45d98](https://github.com/xiaojueshi/prun/commit/8f45d98ad4fe23c98acccc382655d34a48646f19))

### 文档与工程 (Maintenance)

- 在类型检查前先生成内嵌前端静态产物模块 ([17dfaf0](https://github.com/xiaojueshi/prun/commit/17dfaf041a4409d3101b2e5d2608c1162498cc09))

## [0.1.0] - 2026-12-10

### 新增 (Added)

- 初始化独立多 Agent 通用本地多项目运行器 `prun`（单文件零外部依赖二进制，内嵌 React + Tailwind + Vite Web UI）
- 支持 Java（Maven / Gradle，含多模块微服务默认模块目录启动与一键切聚合根启动）与前端（Bun / pnpm / npm / Yarn）自动发现与生命周期托管
- 防幽灵进程 Supervisor（POSIX 独立进程组 + `__PRUN_RUN_ID` 逃逸清扫、Windows 进程树终止、`active-runs.json` 原子账本与启动时间指纹崩溃自愈）
- 三通道 AI Agent 接入（Streamable HTTP `/mcp`、极轻 `prun mcp` stdio 桥接、全量 CLI `--json` 与引导 Skill）
- SSE 实时事件流、NDJSON 结构化日志落盘与端口冲突归因诊断
- 内置 CLI 自动更新（`prun update`），基于 Release 静态 `manifest.json` 绕开 GitHub API 限流，支持多镜像源自动回退与 SHA-256 强制校验
- 配置 GitHub Actions CI 与 5 平台自动打包发布流水线（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`windows-x64`）及跨平台一键安装脚本







