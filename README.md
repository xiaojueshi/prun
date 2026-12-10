# prun

独立的、多 Agent 通用的本地多项目运行器，打包为**零外部依赖的单一可执行二进制文件**。

支持 Java（Maven / Gradle，含多模块微服务）与前端（Bun / pnpm / npm / Yarn）项目的自动发现、服务生命周期与编排管理、`mise` 多版本工具链切换、结构化实时日志系统，以及三通道 AI Agent 接入（Streamable HTTP MCP、极轻 stdio MCP 桥接、CLI `--json`）。

## 核心特性

- **单文件交付**：前端（React + Tailwind + Vite）产物内嵌进代码，通过 `bun build --compile` 编成单个可执行文件 `dist/prun`。
- **防幽灵进程（核心可靠性）**：
  - POSIX 独立进程组（`pgid === pid`）+ `__PRUN_RUN_ID` 环境变量追踪标记，`SIGTERM(-pgid)` → 宽限期 → `SIGKILL(-pgid)` → 逃逸子进程清扫；
  - Windows `taskkill /PID <pid> /T /F` 进程树终止 + CIM 启动时间校验 + `netstat -ano` 端口归因；
  - `active-runs.json` 原子账本 + 进程启动时间指纹校验（防 PID 复用误杀），Daemon 崩溃重启后自动清扫上次残留进程；
  - `O_CREAT | O_EXCL` 单实例锁与优雅退出。
- **工作目录规范（ADR-0002）**：
  - 普通项目与 Maven 多模块子模块默认一律以项目/模块自身目录为 `cwd` 启动（自动向上复用聚合根 `mvnw`）；
  - 支持自定义 `workingDirectory` 覆盖，并对检测到聚合根含 `mvnw`/`bootstrap.yaml` 的模块提供一键切换「从聚合根启动」（`-pl <模块> -Dspring-boot.run.workingDirectory=<聚合根>`）。
- **多 Agent 通用接入**：
  - 原生 Streamable HTTP MCP：`http://127.0.0.1:4567/mcp`（6 个标准工具）；
  - 极轻 stdio MCP 桥接：`prun mcp`（自动后台拉起 Daemon，桥接退出绝不误杀服务）；
  - 全量 CLI + `--json` 兜底与通用引导文档 [skills/prun/SKILL.md](skills/prun/SKILL.md)。
- **低资源占用 & 专业 Web UI**：
  - SSE（`/events`）实时推送取代轮询，日志 ~80ms 合帧节流、256 KiB/流环形缓冲 + `.log.jsonl` 流式落盘；
  - 现代深/浅色开发者 UI、`Cmd+K` 快捷面板、虚拟滚动专业日志抽屉（ANSI 彩色/纯文本切换、正则搜索定位、流与级别过滤、智能跟随、历史运行切换与端口冲突诊断卡）。
- **内置 CLI 自动更新（ADR-0004）**：
  - 支持 `prun update` 一键升级与 24 小时低打扰版本提示（`--json` 与 `mcp` 通道完全静默）；
  - 通过 Release 静态 `manifest.json` 绕开 GitHub REST API 60 次/小时限流，内置多镜像源自动故障切换与 SHA-256 强制校验，更新时自动保护正在运行的本地服务不断线。
- **局域网安全访问（ADR-0005）**：
  - 支持 `prun daemon start --lan`（或 `PRUN_LAN=1`）开启局域网访问，动态放行私网 IP / `*.local` 并默认自动生成持久化访问令牌（`~/.prun/lan-token`），本机 CLI/MCP 零配置直连，局域网 Web UI 自动适配服务 IP 链接与口令锁屏。
- **项目级环境变量与顺序依赖编排**：
  - 支持为单个项目配置自定义环境变量键值与可选 `envFile`（优先级 `系统 < envFile < 键值`，Web UI 敏感值默认掩码并支持 `.env` 批量粘贴导入）；
  - 编排支持逐项勾选「等待就绪（`waitReady`）」，前置服务崩溃或超时自动中止后续依赖启动。

## 一键安装

### macOS / Linux

```bash
curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.sh | bash
# 或直连 GitHub：
# curl -fsSL https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.sh | PRUN_UPDATE_DIRECT=1 bash
```

### Windows（PowerShell）

```powershell
irm https://ghfast.top/https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.ps1 | iex
# 或直连 GitHub：
# $env:PRUN_UPDATE_DIRECT='1'; irm https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.ps1 | iex
```

> 支持的预编译平台：`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`windows-x64`。

## 快速构建与测试

```bash
# 安装后端与前端依赖
bun install
bun install --cwd web

# 类型检查
bun run typecheck
bun run typecheck:web

# 构建 Web UI、内嵌静态产物并编译单文件二进制 dist/prun
bun run build

# 运行全套测试（Supervisor 防幽灵 + Core 引擎 + Daemon/MCP + 单二进制 E2E）
bun test
```

## 常用命令

```bash
./dist/prun daemon start         # 启动全局单实例守护进程（默认 127.0.0.1:4567）
./dist/prun daemon start --lan   # 开启局域网访问（自动生成访问口令并打印局域网链接）
./dist/prun ui                   # 在浏览器中打开内置 Web UI
./dist/prun list --json          # 列出工作区项目与活跃运行
./dist/prun start <project> --wait
./dist/prun restart --all --changed-only
./dist/prun logs <project> -f
./dist/prun stop --all
./dist/prun mcp                  # 启动 stdio MCP 桥接
./dist/prun doctor               # 系统健康体检
./dist/prun cleanup --dry-run    # 预览或清扫孤儿残留进程
./dist/prun update --check       # 检查新版本（支持 --mirror <url> / --direct / --version <tag>）
./dist/prun update               # 下载校验并原地升级（有活跃服务时保持不中断）
./dist/prun daemon stop          # 优雅停止守护进程及全部托管服务
```

### 自动更新环境变量

- `PRUN_UPDATE_MIRROR`：自定义镜像前缀（逗号分隔，如 `https://ghfast.top,https://gh-proxy.com`）；
- `PRUN_UPDATE_DIRECT=1`：跳过第三方镜像，强制直连 GitHub 官方下载；
- `PRUN_NO_UPDATE_CHECK=1`：关闭交互式 CLI 的 24 小时后台版本检查提示；
- `GITHUB_TOKEN` / `GH_TOKEN`：可选，仅在回退到 GitHub API 时提升限流配额。

### 发版与变更日志

```bash
bun run changelog -- --dry-run    # 预览自上个 tag 至今的变更日志
bun run release 0.2.0             # 更新版本号、自动生成 CHANGELOG.md、提交并打 tag
```

## 设计文档

- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [GLOSSARY.md](GLOSSARY.md) — 领域词汇表
- [docs/adr/0001-global-daemon-and-local-security.md](docs/adr/0001-global-daemon-and-local-security.md)
- [docs/adr/0002-project-dir-as-default-cwd.md](docs/adr/0002-project-dir-as-default-cwd.md)
- [docs/adr/0003-ndjson-streaming-log-storage.md](docs/adr/0003-ndjson-streaming-log-storage.md)
- [docs/adr/0004-cli-self-update-and-mirror-distribution.md](docs/adr/0004-cli-self-update-and-mirror-distribution.md)
- [docs/adr/0005-lan-access-and-token-auth.md](docs/adr/0005-lan-access-and-token-auth.md)
