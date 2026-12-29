/**
 * `prun` 核心领域类型定义。
 *
 * 严格遵循 `GLOSSARY.md` 中的领域语言：
 * `Workspace` / `Project` / `Task` / `Run` / `Orchestration`。
 *
 * @module core/types
 */

import type { PortOwnerInfo } from '../supervisor/platform.ts'

/** 守护进程运行模式：`standard`（工作区/项目模式）或 `unattended`（无人值守模式，无项目概念）。 */
export type DaemonMode = 'standard' | 'unattended'

/** 无项目自由命令运行快照中可安全落盘的启动元数据（不包含敏感环境变量明文）。 */
export interface PersistedAdHocSpec {
  /** 原始 Shell 命令字符串（若以命令字符串启动）。 */
  readonly command?: string
  /** 原始参数向量（若以直起 `argv` 启动）。 */
  readonly argv?: readonly string[]
  /** 可选 `.env` 文件路径。 */
  readonly envFile?: string
  /** 可选运行环境版本覆盖。 */
  readonly toolVersions?: Readonly<Record<string, string>>
  /** 传入的自定义环境变量键名列表（仅用于展示，不落盘值）。 */
  readonly envKeys?: readonly string[]
}

/** 项目工具链大类（内置 `java` / `frontend` / `command`，支持后续适配器任意扩展）。 */
export type ProjectKind = 'java' | 'frontend' | 'command' | (string & {})

/** 项目角色分类（`monorepo` 替代原版前端 `workspace`，避免与顶层 `Workspace` 重名）。 */
export type ProjectRole = 'service' | 'library' | 'aggregator' | 'monorepo' | 'broken'

/** 任务执行模式：长驻服务或一次性命令。 */
export type TaskMode = 'service' | 'oneshot'

/** `Run` 精细化状态机。 */
export type RunStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'exited'
  | 'failed'

/** Maven 多模块启动目录模式：模块自身目录，或从聚合根启动。 */
export type LaunchFrom = 'project' | 'aggregator'

/** 工作区级 Maven 多模块启动策略（`auto` 按聚合根是否含 `bootstrap.yaml` 智能推断）。 */
export type WorkspaceLaunchStrategy = 'auto' | LaunchFrom

/** Maven Spring Boot 运行模式：`direct`（IDEA 风格直起，零 install）或 `spring-boot`（传统插件）。 */
export type MavenRunMode = 'direct' | 'spring-boot'

/** 支持手动覆盖的前端包管理器标识。 */
export type PackageManagerId = 'bun' | 'pnpm' | 'npm' | 'yarn'

/** 工作区级默认项目配置（向下继承给未显式覆盖的所有项目，单项目设置优先）。 */
export interface WorkspaceDefaults {
  /** 工作区默认 Maven 多模块启动策略（默认 `'auto'`）。 */
  readonly launchFrom?: WorkspaceLaunchStrategy
  /** 工作区默认 Maven Spring Boot 运行模式（默认 `'direct'`）。 */
  readonly mavenRunMode?: MavenRunMode
  /** 工作区默认 JVM 参数（供 IDEA 直起模式使用）。 */
  readonly jvmArgs?: string
  /** 工作区默认是否在 IDEA 直起模式中包含 `provided` 依赖。 */
  readonly includeProvidedScope?: boolean
  /** 工作区默认前端包管理器。 */
  readonly manager?: PackageManagerId
  /** 工作区共享环境变量文件路径（相对工作区或绝对路径）。 */
  readonly envFile?: string
  /** 工作区共享环境变量键值对（`系统 < 工作区 envFile < 工作区 env < 项目 envFile < 项目 env`）。 */
  readonly env?: Readonly<Record<string, string>>
  /** 工作区默认运行依赖版本（如 `{ java: "21", node: "20" }` 或自定义目录路径）。 */
  readonly toolVersions?: Readonly<Record<string, string>>
}

/** 工作区级默认配置更新补丁（显式传 `null` 表示清除覆盖）。 */
export interface WorkspaceDefaultsPatch {
  readonly launchFrom?: WorkspaceLaunchStrategy | null
  readonly mavenRunMode?: MavenRunMode | null
  readonly jvmArgs?: string | null
  readonly includeProvidedScope?: boolean | null
  readonly manager?: PackageManagerId | null
  readonly envFile?: string | null
  readonly env?: Readonly<Record<string, string>> | null
  readonly toolVersions?: Readonly<Record<string, string>> | null
}

/** 单条工作区持久化注册信息。 */
export interface WorkspaceRecord {
  /** 工作区绝对路径。 */
  readonly root: string
  /** 工作区展示名（默认目录基名）。 */
  readonly name: string
  /** 是否在左侧栏置顶。 */
  readonly pinned: boolean
  /** 首次登记时间戳（毫秒）。 */
  readonly addedAt: number
  /** 最近访问时间戳（毫秒）。 */
  readonly lastAccessedAt: number
  /** 可选的工作区级目录扫描深度（1–8）。 */
  readonly scanDepth?: number
  /** 可选的工作区级默认配置（向下继承给全部项目）。 */
  readonly defaults?: WorkspaceDefaults
}

/** 单个项目的用户持久化设置。 */
export interface ProjectSetting {
  /** 用户指定的默认任务 ID。 */
  readonly defaultTaskId?: string
  /** 用户覆盖的自定义启动命令。 */
  readonly customCommand?: string
  /** 前端项目强制指定的包管理器。 */
  readonly manager?: PackageManagerId
  /** 自定义覆盖的启动工作目录（绝对路径或相对项目路径）。 */
  readonly workingDirectory?: string
  /** Maven 多模块启动位置：`project` 或 `aggregator`。 */
  readonly launchFrom?: LaunchFrom
  /** Maven Spring Boot 运行模式覆盖：`direct`（IDEA 直起）或 `spring-boot`。 */
  readonly mavenRunMode?: MavenRunMode
  /** IDEA 直起模式下显式指定的主类全限定名。 */
  readonly mainClass?: string
  /** IDEA 直起模式下附加的 JVM 参数（覆盖或追加在工作区默认 JVM 参数之后）。 */
  readonly jvmArgs?: string
  /** IDEA 直起模式下是否包含 `provided` 依赖（类比 IDEA Include provided scope）。 */
  readonly includeProvidedScope?: boolean
  /** 显式指定的 `.env` 文件路径（绝对路径或相对项目路径）。 */
  readonly envFile?: string
  /** 项目级自定义环境变量键值对（覆盖系统环境与 `envFile`）。 */
  readonly env?: Readonly<Record<string, string>>
  /** 项目级运行依赖版本覆盖（如 `{ java: "8" }`、自定义条目 ID 或本地路径）。 */
  readonly toolVersions?: Readonly<Record<string, string>>
}

/** 项目设置更新补丁（显式传 `null` 表示清除该项覆盖）。 */
export interface ProjectSettingPatch {
  readonly defaultTaskId?: string | null
  readonly customCommand?: string | null
  readonly manager?: PackageManagerId | null
  readonly workingDirectory?: string | null
  readonly launchFrom?: LaunchFrom | null
  readonly mavenRunMode?: MavenRunMode | null
  readonly mainClass?: string | null
  readonly jvmArgs?: string | null
  readonly includeProvidedScope?: boolean | null
  readonly envFile?: string | null
  readonly env?: Readonly<Record<string, string>> | null
  readonly toolVersions?: Readonly<Record<string, string>> | null
}

/** 单个可执行任务描述（附带实时工具链可用性）。 */
export interface ProjectTask {
  /** 任务稳定 ID（如 `run`、`script:dev`、`custom`）。 */
  readonly id: string
  /** 展示名。 */
  readonly label: string
  /** 原始命令向量。 */
  readonly argv: readonly string[]
  /** 实际执行工作目录。 */
  readonly cwd: string
  /** 相对工作区精简后的可读命令行。 */
  readonly command: string
  /** 任务模式：`service`（长驻）或 `oneshot`（构建/清理等）。 */
  readonly mode: TaskMode
  /** 是否为长驻服务（兼容字段，等价于 `mode === 'service'`）。 */
  readonly service: boolean
  /** 经真实探测后该任务是否可直接运行。 */
  readonly available: boolean
  /** 不可用时的原因与修复建议。 */
  readonly hint: string | null
  /** 可选特殊执行策略（如 `'maven-direct'` 表示两阶段 IDEA 直起）。 */
  readonly strategy?: 'maven-direct'
}

/** 扫描后的完整项目视图。 */
export interface ProjectDescriptor {
  /** 工作区内唯一标识，格式 `${kind}:${relPath}`。 */
  readonly id: string
  /** 大类（`java` / `frontend` / ...）。 */
  readonly kind: ProjectKind
  /** 工具链展示名（`Maven` / `Gradle` / `pnpm` 等）。 */
  readonly toolchain: string
  /** 工具链稳定 ID。 */
  readonly toolchainId: string
  /** 项目名称。 */
  readonly name: string
  /** 项目角色。 */
  readonly role: ProjectRole
  /** 项目绝对路径。 */
  readonly path: string
  /** 相对工作区路径（根目录为 `.`）。 */
  readonly relPath: string
  /** 所属聚合/工作空间分组路径（空字符串表示顶层）。 */
  readonly group: string
  /** 分组展示名。 */
  readonly groupName: string | null
  /** 全部可用任务列表。 */
  readonly tasks: readonly ProjectTask[]
  /** 生效的主任务 ID。 */
  readonly primaryTask: string | null
  /** 用户配置的默认任务 ID（未配置时同 `primaryTask`）。 */
  readonly defaultTaskId: string | null
  /** 自定义启动命令（未设置时为 `null`）。 */
  readonly customCommand: string | null
  /** 前端包管理器覆盖值。 */
  readonly manager: PackageManagerId | null
  /** 用户自定义的 `workingDirectory` 覆盖值。 */
  readonly workingDirectory: string | null
  /** 当前生效的 Maven 启动目录模式。 */
  readonly launchFrom: LaunchFrom
  /** 单项目显式覆盖的 `launchFrom`（未单独覆盖时为 `null`，表示继承工作区或自动推断）。 */
  readonly launchFromOverride: LaunchFrom | null
  /** 当前生效的 Maven Spring Boot 运行模式（非 Maven Spring Boot 项目可省略）。 */
  readonly mavenRunMode?: MavenRunMode
  /** 单项目显式覆盖的 Maven 运行模式（未覆盖为 `null`）。 */
  readonly mavenRunModeOverride?: MavenRunMode | null
  /** 单项目显式指定的 IDEA 直起主类（未覆盖为 `null`）。 */
  readonly mainClass?: string | null
  /** 单项目显式配置的 JVM 参数（未覆盖为 `null`）。 */
  readonly jvmArgs?: string | null
  /** 单项目显式配置的 `provided` 依赖开关（未覆盖为 `null`）。 */
  readonly includeProvidedScope?: boolean | null
  /** 该项目默认启动工作目录。 */
  readonly launchCwd: string
  /** 项目显式指定的环境变量文件路径（未配置时为 `null`）。 */
  readonly envFile: string | null
  /** 项目级自定义环境变量键值对。 */
  readonly env: Readonly<Record<string, string>>
  /** 项目级显式配置的运行依赖版本覆盖。 */
  readonly toolVersions: Readonly<Record<string, string>>
  /** 经 `prun默认 < 工作区默认 < 单项目覆盖` 合并后实际生效的运行依赖版本表。 */
  readonly effectiveToolVersions: Readonly<Record<string, string>>
  /** 长驻服务任务数量。 */
  readonly serviceTaskCount: number
  /** 主任务是否就绪可启动。 */
  readonly ready: boolean
  /** 缺失的可执行命令名（就绪时为 `null`）。 */
  readonly missingCommand: string | null
  /** 不可启动原因说明。 */
  readonly reason: string | null
  /** 工具链扩展元数据（框架、聚合根信息、是否可切聚合根启动等）。 */
  readonly meta: Record<string, unknown>
  /** 最近一次 `service` 运行快照（在线或历史）。 */
  readonly lastRun: RunSnapshot | null
  /** 当前正在运行的 `oneshot` 任务快照（如有）。 */
  readonly activeOneshotRun?: RunSnapshot | null
}

/** 单个工作区扫描快照。 */
export interface WorkspaceScanResult {
  readonly root: string
  readonly scannedAt: number
  readonly depth: number
  readonly projects: readonly ProjectDescriptor[]
}

/** 编排中的单个服务条目。 */
export interface OrchestrationItem {
  readonly projectId: string
  readonly taskId: string | null
  /** 是否等待该服务进入就绪状态（`running`）后再继续启动后续条目。 */
  readonly waitReady?: boolean
}

/** 落盘的编排记录。 */
export interface OrchestrationRecord {
  readonly id: string
  readonly name: string
  readonly items: readonly OrchestrationItem[]
  readonly autoStart: boolean
  /** `waitReady` 条目等待就绪的超时秒数（默认 60 秒）。 */
  readonly readyTimeoutSec?: number
  readonly createdAt: number
}

/** 面向前端/API 展示的编排视图（含失效检测与运行态）。 */
export interface OrchestrationView {
  readonly id: string
  readonly name: string
  readonly autoStart: boolean
  readonly readyTimeoutSec: number
  readonly createdAt: number
  readonly items: readonly {
    readonly projectId: string
    readonly taskId: string | null
    readonly waitReady: boolean
    readonly name: string
    readonly taskLabel: string | null
    readonly missing: boolean
    readonly running: boolean
  }[]
}

/** 结构化单条日志块（用于内存缓冲、SSE 推送与 `.log.jsonl` 落盘）。 */
export interface LogChunk {
  /** 产生时间戳（毫秒）。 */
  readonly t: number
  /** 输出流：`o` = stdout，`e` = stderr。 */
  readonly s: 'o' | 'e'
  /** 原始输出文本（保留 ANSI 控制序列）。 */
  readonly d: string
}

/** 失败诊断结果（含端口占用归因）。 */
export interface FailureDiagnosis {
  readonly kind: 'port' | 'error' | 'spawn' | 'reaped' | null
  readonly summary: string | null
  readonly port: number | null
  readonly portOwner: PortOwnerInfo | null
}

/** 对外可序列化的 `Run` 视图。 */
export interface RunSnapshot {
  readonly id: string
  readonly root: string
  readonly rootName: string
  readonly projectId: string
  readonly projectName: string
  readonly kind: ProjectKind
  readonly group: string
  readonly taskId: string
  readonly taskLabel: string
  readonly taskMode: TaskMode
  readonly command: string
  readonly cwd: string
  readonly status: RunStatus
  readonly pid: number | null
  readonly pgid: number | null
  readonly ports: readonly number[]
  readonly url: string | null
  readonly startedAt: number
  readonly readyAt: number | null
  readonly endedAt: number | null
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stopping: boolean
  readonly error: string | null
  readonly errorSummary: string | null
  readonly errorKind: 'port' | 'error' | 'spawn' | 'reaped' | null
  readonly portConflict: PortOwnerInfo | null
  readonly leftover: boolean
  readonly logFile: string | null
  readonly persisted: boolean
  /** 是否为无项目自由命令启动的运行实例（无人值守模式 / `startCommand`）。 */
  readonly adHoc?: boolean
  /** 无项目运行的可安全落盘启动规格（供停止后重启或再启动复用）。 */
  readonly launchSpec?: PersistedAdHocSpec
}

/** 单条工具链命令可用性探测结果。 */
export interface ExecutableProbeResult {
  readonly ok: boolean
  readonly status: 'ok' | 'missing' | 'inactive' | 'error' | 'invalid'
  readonly executable: string | null
  readonly version: string | null
  readonly hint: string | null
}

/** `mise` 工具链单条工具详情。 */
export interface MiseToolEntry {
  readonly name: string
  readonly command: string
  readonly effective: string | null
  readonly effectiveScope: 'global' | 'project' | null
  readonly global: {
    readonly active: string | null
    readonly source: string | null
    readonly versions: readonly string[]
  }
  readonly project: {
    readonly active: string | null
    readonly source: string | null
    readonly versions: readonly string[]
  }
  readonly versions: readonly {
    readonly version: string
    readonly installed: boolean
    readonly active: boolean
    readonly requested: string | null
    readonly source: string | null
    readonly scope: 'global' | 'project' | null
  }[]
}

/** `mise` 视图快照。 */
export interface MiseOverview {
  readonly available: boolean
  readonly version: string | null
  readonly dir: string
  readonly tools: readonly MiseToolEntry[]
  readonly error: string | null
}

/** 全局运行概览视图。 */
export interface GlobalOverview {
  readonly totals: {
    readonly running: number
    readonly starting: number
    readonly java: number
    readonly frontend: number
    readonly other: number
    readonly roots: number
  }
  readonly roots: readonly {
    readonly root: string
    readonly name: string
    readonly running: number
    readonly java: number
    readonly frontend: number
    readonly total: number
  }[]
  readonly running: readonly RunSnapshot[]
  readonly finished: readonly RunSnapshot[]
}

/** SSE 实时推送事件联合类型。 */
export type PrunEvent =
  | { readonly type: 'run:updated'; readonly run: RunSnapshot }
  | { readonly type: 'run:log'; readonly runId: string; readonly chunks: readonly LogChunk[] }
  | { readonly type: 'workspace:changed'; readonly root: string }
  | { readonly type: 'workspaces:updated'; readonly workspaces: readonly WorkspaceRecord[] }
  | { readonly type: 'orchestrations:updated'; readonly root: string }
  | { readonly type: 'tools:updated'; readonly dir: string }
  | { readonly type: 'mode:updated'; readonly mode: DaemonMode }
  | { readonly type: 'heartbeat'; readonly now: number }
