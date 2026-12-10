# prun

面向本地开发的独立多项目运行器，统一管理跨工作区的工程发现、服务进程生命周期、组合编排与运行时工具链。

## Language

### 核心实体

**Workspace（工作区）**:
用户登记或指定的顶层扫描根目录，包含一个或多个工程目录以及归属该目录的编排与项目设置。
_Avoid_: root、会话目录、frontend workspace

**Project（项目）**:
扫描器在工作区内识别出的单个构建单元（如单个 Maven 模块、Gradle 工程或前端包），在工作区内按工具链大类与相对路径唯一标识。
_Avoid_: 服务（当指代静态工程目录时）、模块（当跨语言统称时）

**Task（任务）**:
隶属于某个 `Project` 的单个可执行命令，分为长驻运行的 `service` 模式与运行完即退出的 `oneshot` 模式。
_Avoid_: 脚本（仅限前端语境）、命令（过于宽泛）

**Run（运行实例）**:
某个 `Project` 的某个 `Task` 的一次具体执行生命周期，拥有唯一 `runId`、操作系统进程树、状态机及独立日志。
_Avoid_: 进程（单次 Run 可能派生整棵进程树）、实例、任务运行

**Orchestration（编排）**:
归属某个 `Workspace` 的一组有序 `(Project, Task?)` 启动组合，支持错峰并行或按服务就绪顺序串联拉起多个关联服务。
_Avoid_: 组合、分组、工作流

### 项目角色

**Monorepo（应用根目录）**:
包含工作空间配置（如 `workspaces` 或 `pnpm-workspace.yaml`）的前端根项目角色。
_Avoid_: workspace（避免与顶层 `Workspace` 概念冲突）

**Aggregator（聚合模块）**:
打包类型为 `pom`、用于聚合管理多个子模块的 Maven 根项目角色。
_Avoid_: 父工程（`parent` 与聚合根并非总是一致）

### 进程可靠性

**Active Run Ledger（活跃运行账本）**:
持久化记录当前托管运行实例及其操作系统进程指纹的权威账本，用于异常重启后的自愈核验。
_Avoid_: PID 文件（仅存 PID 无法防止 PID 复用误杀）

**Orphan Run（孤儿残留进程）**:
曾由 `prun` 启动，但因 Daemon 异常终止或子进程脱离进程组而失控存活的残留进程。
_Avoid_: 僵尸进程（操作系统语境下 zombie 指已退出未回收的条目，而非仍在占用端口的存活进程）
