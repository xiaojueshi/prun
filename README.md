# prun

独立的、多 Agent 通用的本地多项目运行器，打包为**零外部依赖的单一可执行二进制文件**。

统一管理本地 Java（Maven / Gradle，含多模块微服务）与前端（Bun / pnpm / npm / Yarn）项目的自动发现、工作区默认继承、多来源运行环境版本切换（Java 8/17/21、Node、Bun 等，不强依赖 `mise`）、服务生命周期、项目级环境变量、多服务编排、结构化实时日志，以及三通道 AI Agent 接入（Streamable HTTP MCP、stdio MCP 桥接、CLI `--json`）。

---

## 目录

- [核心特性](#核心特性)
- [安装](#安装)
- [快速上手](#快速上手)
- [Web UI 使用指南](#web-ui-使用指南)
- [局域网访问与口令保护（Token）指南](#局域网访问与口令保护token指南)
- [AI Agent / MCP 接入](#ai-agent--mcp-接入)
- [CLI 命令速查](#cli-命令速查)
- [自动更新与镜像源](#自动更新与镜像源)
- [环境变量与数据目录](#环境变量与数据目录)
- [排障与维护](#排障与维护)
- [本地构建、测试与发版](#本地构建测试与发版)
- [设计文档](#设计文档)

---

## 核心特性

- **单文件零依赖交付**：React + Tailwind + Vite Web UI 内嵌进二进制，通过 Bun 1.5+ 的 `bun build --compile --aot` 编成单个可执行文件 `prun`（宿主机平台启用 AOT，启动更快、体积更小；跨平台交叉打包自动回退 JIT）。
- **防幽灵进程与崩溃自愈**：
  - POSIX 独立进程组（`pgid === pid`）+ `__PRUN_RUN_ID` 追踪标记，`SIGTERM(-pgid)` → 宽限期 → `SIGKILL(-pgid)` → 逃逸子进程清扫；
  - Windows `taskkill /PID <pid> /T /F` 进程树终止 + CIM 启动时间校验 + `netstat -ano` 端口归因；
  - `active-runs.json` 原子账本 + 启动时间指纹校验（防 PID 复用误杀），Daemon 异常崩溃后重启自动清扫残留进程。
- **工作目录规范与智能默认（[ADR-0002](docs/adr/0002-project-dir-as-default-cwd.md)、[ADR-0006](docs/adr/0006-workspace-defaults-and-runtime-version-overrides.md)）**：普通项目与常规 Maven 多模块子模块默认以自身目录为 `cwd` 启动（自动向上复用聚合根 `mvnw`）；若检测到聚合根含 `bootstrap.yaml`/`bootstrap.yml` 且子模块自身不含，则自动推断为「从聚合根启动」（`-pl <模块> -Dspring-boot.run.workingDirectory=<聚合根>`），同时支持在工作区级与单项目级显式覆盖。
- **工作区批量默认配置与运行环境解耦管理（[ADR-0006](docs/adr/0006-workspace-defaults-and-runtime-version-overrides.md)）**：
  - 工作区支持统一设置默认 `launchFrom`、前端包管理器、`envFile`/`env` 与默认运行版本（如统一 Java 21），自动继承至全部项目且支持单项目局部覆盖（如单独把某旧服务切到 Java 8）与一键清空单项目覆盖；
  - **与 `mise` 解耦**：内置跨平台本机扫描（macOS `JavaVirtualMachines`、Linux `/usr/lib/jvm`、Windows `Program Files`、SDKMAN、jenv、asdf、nvm、fnm、Volta）与「自定义本地路径登记」，无 `mise` 电脑照常切换 JDK/Node/Maven/Gradle/Bun/pnpm 版本；有 `mise` 时自动兼容并避免 `PATH`/`JAVA_HOME` 冲突，绝不向项目 Git 仓库写 `mise.toml`。
- **项目级环境变量与顺序依赖编排**：
  - 支持工作区级与单项目级配置 `envFile` 与自定义 `env` 键值（优先级 `运行时环境 < 工作区 envFile < 工作区 env < 单项目 envFile < 单项目 env`），敏感键默认掩码、配置文件 `0o600` 落盘；
  - 编排支持错峰并行或逐项开启 `waitReady` 按就绪顺序串联启动，前置服务失败或超时自动中止后续启动。
- **局域网安全访问（[ADR-0005](docs/adr/0005-lan-access-and-token-auth.md)）**：显式 `--lan` 开启，动态私网白名单 + 自动生成持久化访问口令（`~/.prun/lan-token`），本机 CLI/MCP 零配置直连，局域网 Web UI 自动适配服务 IP 链接。
- **三通道多 Agent 接入与直接启动**。支持 Streamable HTTP MCP、stdio 桥接与 CLI `--json`。可以直接托管命令启动的服务，并在全局概览查看日志、停止或重启。
- **内置 CLI 自动更新（[ADR-0004](docs/adr/0004-cli-self-update-and-mirror-distribution.md)）**：基于 Release 静态 `manifest.json` 零 API 限流发现、多镜像源自动回退、SHA-256 强制校验与活跃服务保护。

---

## 安装

### macOS / Linux（一键脚本）

```bash
# 默认安装到 ~/.local/bin/prun（自动优先直连 GitHub，不可达时回退加速镜像）
curl -fsSL https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.sh | bash
```

> 如直连 `raw.githubusercontent.com` 受限，可使用加速源拉取安装脚本：
> ```bash
> curl -fsSL https://gh-proxy.org/https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.sh | bash
> # 或 jsDelivr CDN：
> # curl -fsSL https://fastly.jsdelivr.net/gh/xiaojueshi/prun@master/scripts/install.sh | bash
> ```

可选环境变量：`PRUN_VERSION=v0.2.0`（指定版本）、`PRUN_INSTALL_DIR=/usr/local/bin`（安装目录）、`PRUN_UPDATE_MIRROR=https://...`（指定镜像）、`PRUN_UPDATE_DIRECT=1`（仅直连不回退）。

### Windows（PowerShell）

```powershell
# 默认安装到 %LOCALAPPDATA%\prun\bin\prun.exe 并加入用户 PATH
irm https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.ps1 | iex
```

> 如直连受限，可使用加速源：
> ```powershell
> irm https://gh-proxy.org/https://raw.githubusercontent.com/xiaojueshi/prun/master/scripts/install.ps1 | iex
> # 或 jsDelivr CDN：
> # irm https://fastly.jsdelivr.net/gh/xiaojueshi/prun@master/scripts/install.ps1 | iex
> ```

### 手动下载

前往 [GitHub Releases](https://github.com/xiaojueshi/prun/releases) 下载对应平台的压缩包并解压到 `PATH` 目录即可：
- `prun-darwin-arm64.tar.gz`（macOS Apple Silicon）
- `prun-darwin-x64.tar.gz`（macOS Intel）
- `prun-linux-x64.tar.gz` / `prun-linux-arm64.tar.gz`
- `prun-windows-x64.zip`

---

## 快速上手

1. **验证安装**

```bash
prun --version
prun doctor
```

2. **进入你的项目根目录，打开内置 Web UI**

```bash
cd /path/to/your-workspace
prun ui
```

`prun` 会自动在后台拉起全局单实例守护进程（默认 `http://127.0.0.1:4567`），自动登记当前目录为工作区并在浏览器中打开管理面板。

> **Daemon 与 Web UI 的关系**：Web UI **不是独立进程**，而是内嵌在 `prun` 二进制中、由 Daemon 的同一个 HTTP 服务（默认 `4567` 端口）直接托管。
> - 运行 `prun daemon start` 后，Web UI 服务端就已经随之启动，浏览器直接打开 `http://127.0.0.1:4567/` 即可使用；
> - `prun ui` 不会多起进程，它只是复用（或在未启动时自动拉起）Daemon、登记当前目录并帮你打开浏览器；
> - 运行 `prun daemon stop` 会优雅停止所有由 `prun` 托管的业务服务，并**一并关闭 Web UI、REST API、SSE 与 `/mcp`**，释放监听端口。

3. **或直接使用 CLI 启停服务与查看日志**

```bash
prun list                          # 列出当前工作区项目与运行中服务
prun start order-service --wait    # 启动服务并等待端口就绪
prun logs order-service -f         # 实时跟踪日志
prun restart --all --changed-only  # 仅重启代码或配置有改动的服务
prun stop --all                    # 停止当前工作区全部服务
```

---

## Web UI 使用指南

### 工作区设置与项目卡片
- **工作区管理与批量设置**：左侧边栏点击 `+` 可通过目录选择器逐层添加任意本地代码根目录；在工作区顶部点击 **「工作区设置」** 可统一配置工作区名称、扫描深度（1–8）、置顶状态，以及向下继承到所有项目的默认设置：
  - Maven 多模块默认启动位置（智能自动 / 始终聚合根 / 始终模块目录）；
  - 默认前端包管理器（自动 / Bun / pnpm / npm / Yarn）；
  - 默认运行环境版本（`java` / `maven` / `gradle` / `node` / `bun` / `pnpm`，支持填版本号或本地安装目录绝对路径）；
  - 工作区默认 `envFile` 与 `env` 键值（与单项目合并时：工作区做基底、单项目按 key 覆盖）；
  - 一键「清空全部单项目覆盖」，快速将所有项目恢复为继承工作区默认。
- **快捷面板**：按 `Cmd+K`（Windows/Linux 为 `Ctrl+K`）可随时全局搜索项目、切换工作区、快速启停服务或跳转日志；
- **专业日志抽屉**：基于 SSE 实时推送与虚拟滚动，支持 ANSI 彩色/纯文本切换、正则搜索定位、`stdout`/`stderr` 流过滤、历史运行回放、纯文本下载与端口占用进程诊断卡。

### 项目启动设置、单项目版本覆盖与环境变量
点击任意项目卡片右上角设置图标，可配置：
- **Maven 多模块启动位置（3 态）**：默认「跟随工作区默认（智能自动）」；当聚合根含 `bootstrap.yaml`/`bootstrap.yml` 且子模块自身不含时自动推断为「从聚合根启动」（自动拼接 `-pl <模块> -Dspring-boot.run.workingDirectory=<聚合根>`），也可显式固定为「始终从模块目录」或「始终从聚合根」；
- **单项目运行环境版本覆盖**：可针对单个服务指定独立版本（例如某旧微服务固定 `java = 8` 或直接指定 `/Library/Java/JavaVirtualMachines/zulu-8.jdk/Contents/Home`，其余服务继承工作区 Java 21）；若本机已装 `mise` 且目标版本尚未下载，支持点击「预下载」或在启动时自动拉取；
- **默认任务 / 包管理器覆盖 / 自定义工作目录 / 自定义启动命令**；
- **自定义环境变量（`env` & `envFile`）**：
  - 覆盖优先级：`运行时环境` < `工作区 envFile` < `工作区 env` < `单项目 envFile` < `单项目 env`；
  - 默认**不会**擅自代加载项目根目录 `.env`，避免与 Vite / Spring Boot 框架自带加载逻辑冲突；
  - 支持逐行编辑键值与点击「粘贴 `.env`」批量导入；含 `SECRET` / `TOKEN` / `PASSWORD` / `KEY` / `AUTH` 等关键字的值默认掩码展示，点击眼睛图标可临时查看明文。

### 服务编排（Orchestration）
1. 在工作区视图勾选多个业务服务卡片，底部浮条点击「保存为编排…」；
2. 如存在启动依赖（例如先起注册/配置中心，再起业务微服务）：
   - 勾选「**顺序等待就绪**」可一键为所有选中项开启 `waitReady`，或点击底部浮条里的单个服务胶囊**逐项开关**等待就绪（带 `⏳` 标记）；
   - 可自定义等待超时（默认 `60s`，支持 `5–300s`）；
   - 启动时若某项 `waitReady` 服务崩溃或超时未就绪，会自动**立即中止后续依赖项启动**并提示被跳过服务；
3. 勾选「打开自动启动」后，每个 Daemon 周期内首次打开该工作区时将自动拉起该编排。

### 运行环境管理（不强依赖 `mise`）
左侧边栏进入 **「运行环境管理」**，分为两个页签：
- **运行环境与自定义路径**：统一列出通过自定义路径、本机自动扫描（JDK / NVM / fnm / SDKMAN / Volta / 系统 PATH 等）以及可选 `mise` 发现的全部运行时版本，支持浏览选择本地目录直接登记自定义环境（自动探测 `bin/` 与版本号）以及一键设为 `prun` 全局默认（持久化在 `~/.prun/runtimes.json`，绝不污染项目仓库）。
- **`mise` 远程下载与配置（可选）**：当宿主机已安装 `mise` 时，可直接在线下载指定版本（如 `java@17`、`node@22`）或管理全局 / 项目级 `mise.toml`；未安装 `mise` 时该页签会明确提示，且完全不影响自定义路径与本机扫描功能。

---

## 局域网访问与口令保护（Token）指南

默认情况下 `prun` 仅监听 `127.0.0.1:4567` 且免密，保证零配置本机安全。按需开启局域网访问或口令保护（`PRUN_TOKEN`）的常用方式如下：

### 1. 四种常用启动方式

```bash
# 方式 1（推荐）：开启局域网访问 + 自动生成持久化口令（~/.prun/lan-token）
prun daemon start --lan
# 若 Daemon 已在运行，直接重启切入局域网模式：
prun daemon restart --lan

# 方式 2：开启局域网访问 + 指定自定义口令（命令行或环境变量均可）
prun daemon start --lan --token my-secret-token
# 或：
PRUN_TOKEN=my-secret-token PRUN_LAN=1 prun daemon start

# 方式 3：仅本机监听（不开放局域网），但额外启用口令保护
prun daemon start --token my-secret-token

# 方式 4：仅限完全隔离的受控内网，显式关闭局域网强制鉴权（不推荐在公共 Wi-Fi 使用）
prun daemon start --lan --lan-no-auth
```

> 也可以直接运行 `prun ui --lan`（或 `prun ui --lan --token <口令>`）：若 Daemon 尚未启动，会自动以局域网模式拉起并打开浏览器。

### 2. 查看局域网地址与当前口令

启动时或之后任意时刻运行 `prun daemon status`，终端都会展示当前监听信息、局域网直达链接与口令：

```bash
prun daemon status
```

```text
prun Daemon 运行中：http://127.0.0.1:4567 (PID=12345, 活跃运行=2, RSS=24.1 MB)
  局域网访问地址：
    - http://192.168.1.50:4567/?token=<你的口令>
  访问口令（PRUN_TOKEN）：<你的口令>
```

- **自动持久化口令**：未显式传 `--token` / `PRUN_TOKEN` 时，`--lan` 会自动生成高强度随机口令并以 `0o600` 权限保存至 `~/.prun/lan-token`；如需轮换重置，删除 `~/.prun/lan-token` 后执行 `prun daemon restart --lan` 即可。

### 3. 各客户端如何携带口令（Token）

- **跨设备浏览器（手机 / 平板 / 其他电脑）**：
  - 打开带 `?token=<口令>` 的直达链接会自动解锁，并**立即从地址栏剥离 `token` 参数**（防截图或复制网址时泄露）；
  - 直接访问 `http://192.168.1.50:4567/` 会弹出「访问验证」锁屏框，输入口令即可解锁并持久保存在浏览器；
  - 局域网访问时，运行中服务卡片里的 `localhost` / `127.0.0.1` 链接会**自动重写为当前局域网 IP**，点击即可直接访问对应服务；左侧边栏底部支持一键复制局域网直达链接与「锁定」清除口令。
- **本机 CLI 与 `prun mcp`**：
  - 使用自动生成的 `~/.prun/lan-token` 时，本机 CLI（`prun list` / `prun ui` / `prun logs` 等）与 `prun mcp` **自动读取复用，无需手动传 `--token`**；
  - 若使用自定义的 `--token` / `PRUN_TOKEN` 启动 Daemon，调用 CLI 时通过 `--token <口令>` 或环境变量 `PRUN_TOKEN=<口令>` 传入即可。
- **REST API / SSE / `curl`**：支持 `Authorization: Bearer <口令>` 请求头或 `?token=<口令>` 查询参数：
  ```bash
  curl -H "Authorization: Bearer <你的口令>" http://192.168.1.50:4567/api/health
  curl "http://192.168.1.50:4567/events?token=<你的口令>"
  ```
- **Streamable HTTP MCP（开启口令保护时）**：
  ```json
  {
    "mcpServers": {
      "prun": {
        "url": "http://127.0.0.1:4567/mcp",
        "headers": {
          "Authorization": "Bearer <你的口令>"
        }
      }
    }
  }
  ```

---

## AI Agent / MCP 接入

完整 Agent 引导规范见 [skills/prun/SKILL.md](skills/prun/SKILL.md)。支持三种接入方式：

### 方式 A：Streamable HTTP MCP（推荐，多 Agent 共享单实例）

先运行 `prun daemon start`，然后在 Agent 的 MCP 配置中添加：

```json
{
  "mcpServers": {
    "prun": {
      "url": "http://127.0.0.1:4567/mcp"
    }
  }
}
```

> 多工作区场景直连 HTTP `/mcp` 时，调用工具请显式传入 `root`（工作区绝对路径）。若 Daemon 开启了 `PRUN_TOKEN`，请在 HTTP Header 中携带 `Authorization: Bearer <token>`。

### 方式 B：极轻 stdio MCP 桥接（零手动启动 Daemon）

```json
{
  "mcpServers": {
    "prun": {
      "command": "prun",
      "args": ["mcp"]
    }
  }
}
```

> `prun mcp` 会在 Daemon 未启动时自动后台拉起、自动复用 `~/.prun/lan-token` 并将当前工作目录透传为默认 `root`；Agent 退出时绝不误杀已托管服务。

### 方式 C：CLI + `--json` 兜底

```bash
prun list --json
prun start <project> --wait --json
prun logs <project> -n 120 --json
prun restart --all --changed-only --json
prun stop <project> --json
```

### 直接启动服务

通过 `prun run "完整命令"` 启动临时预览服务器或开发服务。使用 `prun run [选项] -- 程序 参数` 可保留参数边界。服务出现在 Web 全局概览，标记为「直接启动」。

Agent 会话、网页或面板关闭后，服务继续运行。显式停止服务或关闭 Daemon 会清理托管进程树，保留日志、历史和工作目录文件。可以从历史手动再启动。

要让 Agent 通过 MCP 直接启动服务，在启动或重启 Daemon 时设置 `PRUN_ALLOW_MCP_COMMANDS=1`。局域网访问自由命令需要有效令牌。启用后，以下工具与现有项目工具一起提供。

| 工具名 | 作用 |
| --- | --- |
| `service_list` | 列出当前运行中和近期结束的直接启动服务（含 `runId`、端口、URL、`cwd` 与启动命令） |
| `service_start` | 直接启动服务（`command` 与 `argv` 二选一，可选 `cwd`、`name`、`env`、`envFile`、`toolVersions`、`waitReady`） |
| `service_restart` | 重启运行中服务、重新启动已停止的历史服务，或 `all: true` 重启全部直接启动的长驻服务 |
| `service_stop` | 停止单个或全部直接启动的服务（自动清理整棵进程树） |
| `service_logs` | 读取运行中或历史运行日志，附带失败摘要与端口冲突占用进程信息 |

### 内置项目 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `project_runner_list` | 列出工作区项目（含环境键名、默认任务、`launchFrom`）、编排与全局运行中服务（操作前先调用） |
| `project_runner_start` | 按项目名/ID/路径启动服务或一次性任务，支持 `waitReady: true` 等待端口就绪 |
| `project_runner_logs` | 读取运行中或历史运行日志，附带失败摘要与端口冲突占用进程信息 |
| `project_runner_restart` | 重启单个服务、工作区全部或全局服务，支持 `changedOnly: true` 仅重启改动项 |
| `project_runner_stop` | 停止单个服务、工作区全部或全局服务（自动清理整棵进程树） |
| `project_runner_orchestration` | 管理与执行编排（`list` / `start` / `stop` / `save` / `delete`，支持逐项 `waitReady`） |

---

## CLI 命令速查

```bash
# 守护进程管理（Daemon 同时托管 Web UI 与 MCP；stop 会一并停止全部托管服务与 UI）
prun daemon start [--foreground] [--lan] [--lan-no-auth] [--token <token>] [--port <port>] [--host <host>]
prun daemon status [--json]
prun daemon restart [--lan] [--lan-no-auth] [--token <token>]
prun daemon stop

# 界面、Agent 桥接与直接启动
prun ui [--root <dir>] [--no-open] [--lan] [--token <token>]
prun mcp [--root <dir>] [--token <token>]
prun run "<command>" [--name <name>] [--cwd <dir>] [--wait] [--wait-timeout <sec>] [--json]
prun run [选项] -- <程序> [参数…]

# 项目与服务生命周期
prun list [--root <dir>] [--refresh] [--json]
prun start <project> [--task <id>] [--wait] [--wait-timeout <sec>] [--json]
prun start --orchestration <name|id> [--root <dir>] [--json]
prun stop <runId|project> [--all] [--global] [--orchestration <name|id>] [--json]
prun restart <runId|project> [--all] [--global] [--changed-only] [--wait] [--json]
prun logs <runId|project> [-n <lines>] [-f|--follow] [--stream all|stdout|stderr] [--json]

# 运维与更新
prun doctor [--json]
prun cleanup [--dry-run] [--all] [--json]
prun update [--check] [--version <tag>] [--mirror <url>] [--direct] [--force] [--restart-daemon] [--json]
prun --version
prun --help
```

**通用选项**：`--json`（结构化输出）、`--root <dir>`（指定工作区目录，默认当前目录）、`--home <dir>`（覆盖数据目录）、`--host <host>`、`--port <port>`、`--token <token>`、`--lan`、`--lan-no-auth`。

### 子命令说明

| 命令 | 作用与常用参数 |
| --- | --- |
| `prun daemon start` | 启动全局单实例 Daemon（`-f` / `--foreground` 前台运行；`--lan` 开启局域网；`--lan-no-auth` 关闭局域网鉴权；`--token <token>` 指定口令；`--host` / `--port` 覆盖监听地址） |
| `prun daemon status` | 查看 Daemon 运行状态、监听地址、RSS、局域网链接与口令 |
| `prun daemon restart` | 优雅停止后重新拉起 Daemon（支持 `--lan` / `--lan-no-auth` / `--token`） |
| `prun daemon stop` | 优雅停止 Daemon，并一并停止全部托管服务、Web UI、REST API、SSE 与 `/mcp` |
| `prun ui` | 复用或自动拉起 Daemon 并在浏览器打开 Web UI（`--root <dir>` 登记工作区；`--no-open` 不打开浏览器） |
| `prun mcp` | 启动极轻 stdio MCP 桥接（自动拉起 Daemon 并复用本机口令）；`--root <dir>` 设默认工作区 |
| `prun list` | 列出当前工作区项目与运行中的服务（`--refresh` 强制重新扫描） |
| `prun start` | 启动项目服务或任务，支持 `--task <id>`、`--wait` / `--wait-ready`、`--wait-timeout <sec>`；`--orchestration <name\|id>` 启动编排 |
| `prun stop` | 停止指定 `runId` / 项目，或 `--all` / `--global` 停止当前工作区 / 全局服务；`--orchestration <name\|id>` 按编排停止 |
| `prun restart` | 重启指定服务、工作区全部服务（`--all` / `--global`），或批量重启（`--changed-only` / `--changedOnly` 仅重启改动项） |
| `prun logs` | 查看日志，`-n` / `--lines <lines>` 指定行数，`-f` / `--follow` 实时跟踪，`--stream all\|stdout\|stderr` 过滤输出流 |
| `prun doctor` | 在线或离线体检：Daemon、账本、平台进程组/端口工具、`mise` 与残留孤儿进程 |
| `prun cleanup` | 清扫孤儿进程；`--dry-run` / `--dryRun` 仅预览，`--all` 先停止 Daemon 再全量清理 |
| `prun update` | 检查并自更新：`--check` 仅检查，`--version <tag>` / 位置参数指定版本，`--mirror <url>`、`--direct`、`--force`、`--restart-daemon`、`--target-path <path>`、`--repo <owner/repo>` |
| `prun --version` / `prun --help` | 输出版本号 / 完整命令帮助（`-v` / `-h` 为短别名） |

> 说明：命令解析器同时接受部分 camelCase 别名（如 `--wait-ready`、`--changedOnly`、`--dryRun`）；`prun update` 的 `--target-path` 与 `--repo` 用于指定替换目标路径与更新源仓库（通常只需默认值）。

---

## 自动更新与镜像源

```bash
prun update --check                         # 仅检查是否有新版本
prun update                                 # 下载、SHA-256 校验并原地原子升级
prun update --version v0.2.0 --force        # 切换到指定版本或强制重装
prun update --mirror https://gh-proxy.org   # 优先使用指定加速镜像
prun update --direct                        # 强制仅直连 GitHub 官方（禁用镜像回退）
prun update --restart-daemon                # 升级后强制立即重启 Daemon（默认有活跃服务时保持不断线）
```

- **默认直连 + 自动回退**：默认优先直连 `github.com` 静态发布地址（不走第三方镜像），仅在直连不可达时自动回退至可用加速镜像（`gh-proxy.org` / `gh-proxy.com` / `hk.gh-proxy.com`）；
- **零限流设计**：优先拉取 Release 静态产物 `manifest.json`，不消耗 GitHub API 未认证 60 次/小时配额；兜底 API 自动启用 `ETag`（304 不计配额）与 403/429 冷却退避；
- **活跃服务保护**：替换磁盘二进制后，若旧版 Daemon 当前无活跃服务会自动重启切换版本；若存在运行中的服务，会保持它们不断线并提示你在合适时机执行 `prun daemon restart`；
- **静默版本提示**：交互式终端每 24 小时最多在后台非阻塞检查一次并输出一行升级提示（`--json`、`mcp` 与 CI 环境下完全禁用）。

---

## 环境变量与数据目录

### 支持的环境变量

| 变量名 | 说明 |
| --- | --- |
| `PRUN_HOME` | 覆盖数据根目录（默认 `~/.prun`） |
| `PRUN_HOST` / `PRUN_PORT` | 覆盖 Daemon 监听地址与端口（默认 `127.0.0.1` / `4567`） |
| `PRUN_LAN` | 设为 `1` 开启局域网访问模式（等价 `--lan`） |
| `PRUN_ALLOW_MCP_COMMANDS` | 启动 Daemon 时设为 `1`，开放 MCP 直接启动服务工具；局域网调用仍需有效令牌 |
| `PRUN_LAN_NO_AUTH` | 设为 `1` 关闭局域网强制鉴权（等价 `--lan-no-auth`） |
| `PRUN_TOKEN` | 显式指定访问令牌（保护 `/api/*`、`/events`、`/mcp`） |
| `PRUN_UPDATE_MIRROR` | 自定义更新镜像前缀（逗号分隔，支持 `{url}` 模板） |
| `PRUN_UPDATE_DIRECT` | 设为 `1` 强制跳过第三方镜像直连 GitHub |
| `PRUN_NO_UPDATE_CHECK` | 设为 `1` 关闭交互式 CLI 的 24 小时后台版本检查提示 |
| `GITHUB_TOKEN` / `GH_TOKEN` | 可选，仅在自动更新回退至 GitHub API 时提升限流配额 |

### 本地数据目录（`~/.prun`）

```text
~/.prun/
├── daemon.lock            # 全局单实例锁
├── daemon.json            # 运行态元数据（PID、地址、lanUrls、版本）
├── lan-token              # 局域网模式自动生成的持久化口令（0o600）
├── active-runs.json       # 活跃托管进程账本（崩溃自愈指纹依据）
├── workspaces.json        # 已登记工作区注册表与工作区级默认配置（0o600）
├── runtimes.json          # 自定义运行环境路径与 prun 全局默认版本
├── update-state.json      # 更新检查缓存、可用镜像记忆与限流冷却状态
├── settings/              # 工作区项目级设置与环境变量（0o600）
├── orchestrations/        # 工作区服务编排配置
└── logs/                  # 运行日志（.log.jsonl）、history.jsonl 与 audit.jsonl
```

---

## 排障与维护

- **系统体检**：`prun doctor`（同时支持在线与 Daemon 离线体检，检查账本一致性、平台进程组能力、端口探测工具、`mise` 环境与残留标记进程）；
- **清扫孤儿残留进程**：先执行 `prun cleanup --dry-run` 预览，再执行 `prun cleanup` 安全清扫（不会误杀在线 Daemon 正常托管的服务）；
- **端口冲突定位**：服务因端口被占用启动失败时，Web UI 日志抽屉与 `prun logs` 会自动展示占用进程名、PID 及是否由 `prun` 托管。

---

## 本地构建、测试与发版

```bash
# 安装后端与前端依赖
bun install
bun install --cwd web

# 构建 Web UI、内嵌静态产物并编译单文件二进制 dist/prun（需 Bun 1.5+，本机平台自动启用 --aot）
bun run build

# 前后端类型检查（依赖已生成的 src/generated/ui-assets.ts）
bun run typecheck
bun run typecheck:web

# 运行全套测试（Core + Supervisor + Daemon/MCP + v0.2.0 特性 + 更新器 + 单二进制 E2E）
bun test
```

### 变更日志与发版

```bash
# 预览自上个 tag 至今的变更日志
bun run changelog -- --dry-run

# 一键更新版本号、自动生成 CHANGELOG.md、提交并打 tag
bun run release 0.2.1

# 推送分支与 tag，触发 GitHub Actions 5 平台自动编译打包与 Release Notes 同步
git push origin master && git push origin v0.2.1
```

---

## 设计文档

- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [GLOSSARY.md](GLOSSARY.md) — 领域词汇表
- [docs/adr/0001-global-daemon-and-local-security.md](docs/adr/0001-global-daemon-and-local-security.md) — 全局单实例 Daemon 与本地防跨站安全边界
- [docs/adr/0002-project-dir-as-default-cwd.md](docs/adr/0002-project-dir-as-default-cwd.md) — 项目自身目录作为默认启动 cwd 与 Maven 聚合根切换
- [docs/adr/0003-ndjson-streaming-log-storage.md](docs/adr/0003-ndjson-streaming-log-storage.md) — 结构化 NDJSON 异步流式日志落盘
- [docs/adr/0004-cli-self-update-and-mirror-distribution.md](docs/adr/0004-cli-self-update-and-mirror-distribution.md) — CLI 自更新与多镜像源抗限流分发
- [docs/adr/0005-lan-access-and-token-auth.md](docs/adr/0005-lan-access-and-token-auth.md) — 局域网访问模式与强制持久化访问令牌
- [docs/adr/0006-workspace-defaults-and-runtime-version-overrides.md](docs/adr/0006-workspace-defaults-and-runtime-version-overrides.md) — 工作区默认继承、Maven 智能聚合根推断与多来源运行环境管理
