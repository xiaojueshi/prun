---
name: prun
description: 使用独立的本地项目运行器 prun 管理工作区内的 Java (Maven/Gradle) 与前端 (Bun/pnpm/npm/Yarn) 开发服务、编排与运行日志。当用户要求启动、停止、重启本地服务、排查启动报错或端口冲突、或批量重启有改动的服务时使用此技能。
---

# prun — 本地多项目运行器使用指南

当需要启动、停止、重启本地前后端开发服务或查看服务输出时，**一律通过 `prun` 执行**，不要直接在终端/Bash 中裸跑 `mvn spring-boot:run`、`./mvnw`、`pnpm dev`、`npm run dev` 或 `bun run dev`——裸跑进程脱离统一管理，极易留下占端口的幽灵进程且无法统一启停。

## 1. 接入方式（按优先级）

### 方式 A：Streamable HTTP MCP（推荐，多 Agent 共享单实例）
确保守护进程已启动（`prun daemon start`），在 Agent 的 MCP 配置中添加：
```json
{
  "mcpServers": {
    "prun": {
      "url": "http://127.0.0.1:4567/mcp"
    }
  }
}
```
> 提示：直连 HTTP `/mcp` 且已登记多个工作区时，调用工具请显式传入 `root`（工作区绝对路径）。若 Daemon 开启了 `--lan` 或 `PRUN_TOKEN` 口令保护，请在配置中添加 `"headers": { "Authorization": "Bearer <口令>" }`（口令可通过 `prun daemon status` 查看）。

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
> `prun mcp` 会在 Daemon 未启动时自动后台拉起，并自动将当前工作目录透传为默认 `root`；Agent 会话退出时不会误杀运行中的服务。

### 方式 C：CLI + `--json` 兜底（无 MCP 环境通用）
```bash
prun list --json
prun start <project> --wait --json
prun logs <project> -n 120 --json
prun restart --all --changed-only --json
prun stop <project> --json
```

## 2. MCP 工具标准工作流

### 标准工作区模式（6 个 `project_runner_*` 工具）

1. **`project_runner_list`**（操作前先调用）：查看工作区内的项目列表（`id`、类型、角色、默认任务、`launchFrom`、是否就绪）、编排列表以及当前全部运行中服务的 `runId` / `pid` / 监听端口 / URL。
2. **`project_runner_start`**：按项目名、ID（如 `java:order-service`）或相对路径启动服务；支持 `task` 指定特定任务（如 `install-deps`、`script:build`），需要确认端口就绪后再联调时可传 `waitReady: true`。
3. **`project_runner_logs`**：读取运行中或已结束服务的尾部日志（支持 `lines` 与 `stream: 'all' | 'stdout' | 'stderr'`），自动返回失败摘要与端口冲突占用进程信息。
4. **`project_runner_restart`**：重启单个服务（`run` / `project`）或批量并发重启工作区（`all: true`）/ 全局（`global: true`），修改代码后推荐配合 `changedOnly: true` 只重启源码或配置有变动的服务。
5. **`project_runner_stop`**：停止单个服务（`run` / `project`）、整个工作区（`all: true`）或全局（`global: true`），底层自动终止整棵进程树并清扫逃逸子进程。
6. **`project_runner_orchestration`**：通过 `action`（`list` / `start` / `stop` / `save` / `delete`）管理一键错峰或按就绪顺序串联（`waitReady`）的多服务编排组合。

### 无人值守模式（`--unattended`，5 个无项目 `service_*` 工具）

通过 `prun daemon start --unattended`、`prun ui --unattended`、`prun mcp --unattended`、`prun mode unattended` 或在 Web UI 侧边栏切换至「无人值守」模式后，不再存在工作区与项目扫描概念，MCP 仅暴露以下 5 个无项目服务工具：

1. **`service_list`**：列出所有运行中服务与近期历史运行（含 `runId`、状态、端口、URL、`cwd` 与启动命令）。
2. **`service_start`**：直接运行任意命令或服务（传入 `command` 或 `argv`，可选 `cwd`、`name`、`mode`、`env`、`envFile`、`toolVersions`、`waitReady`）。
3. **`service_restart`**：按 `runId` / 服务名重启运行中服务（或重新启动已停止的历史服务），或传 `all: true` 并发重启全部运行中服务。
4. **`service_stop`**：按 `runId` / 服务名停止单个服务，或传 `all: true` 停止全部活跃服务。
5. **`service_logs`**：读取运行中或历史服务的尾部日志与失败/端口冲突诊断。

## 3. 工作目录、运行环境、环境变量与局域网提示

- **工作目录默认策略（智能默认）**：普通项目与常规 Maven 多模块子模块默认以自身目录为 `cwd` 启动；若检测到聚合根含 `bootstrap.yaml`/`bootstrap.yml` 且子模块自身不含，则自动推断为「从聚合根启动」（`-pl <模块> -Dspring-boot.run.workingDirectory=<聚合根>`），也可在 Web UI（`prun ui`）工作区设置或项目设置中显式覆盖。
- **工作区默认继承与多来源运行环境**：支持在工作区级与单项目级配置默认启动策略、包管理器、`envFile`/`env` 与运行版本覆盖（如某旧微服务固定 Java 8，其余服务用 Java 21）；与 `mise` 解耦，支持自定义本地目录、本机自动扫描与可选 `mise`，`project_runner_list` 会展示已生效的 `runtime=[...]` 覆盖与环境变量键名（绝不暴露敏感值）。
- **环境变量合并顺序**：`运行时环境 < 工作区 envFile < 工作区 env < 单项目 envFile < 单项目 env`。
- **局域网访问与口令保护**：
  - `prun daemon start --lan`（或 `prun daemon restart --lan`）开启局域网访问并自动生成持久化口令（`~/.prun/lan-token`），也可用 `--token <口令>` 或 `PRUN_TOKEN` 自定义（仅受控内网可用 `--lan-no-auth` 关闭）；
  - 本机 CLI 与 `prun mcp` 自动复用 `~/.prun/lan-token` 零配置直连，运行 `prun daemon status` 可查看局域网直达链接与口令；
  - Daemon 与 Web UI 共享同一进程（`daemon start` 即同时托管 UI，`daemon stop` 会一并停止全部托管服务与 UI）。
- **健康检查、升级与残留清扫**：
  - `prun doctor --json`：检查 Daemon 状态、账本一致性、端口工具与 `mise` 环境。
  - `prun cleanup --dry-run` / `prun cleanup`：预览或清扫异常遗留的孤儿进程（不会误杀在线 Daemon 正常托管的服务）。
  - `prun update --check --json` / `prun update`：检查并自动升级 `prun` 二进制（多镜像源回退 + SHA-256 校验，存在运行中服务时不会强杀业务进程）。
