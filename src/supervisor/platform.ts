/**
 * 跨平台进程与端口抽象层接口定义。
 *
 * 所有与操作系统进程组、进程树终止、进程启动时间指纹、环境变量追踪及端口归因
 * 相关的平台差异均收口在 {@link PlatformAdapter} 之下。
 *
 * @module supervisor/platform
 */

/** 注入到全部托管子进程环境中的追踪标记名，用于识别脱离进程组的逃逸子进程。 */
export const PRUN_RUN_ID_ENV = '__PRUN_RUN_ID'

/** 默认停止进程时的优雅退出宽限期（毫秒）。 */
export const DEFAULT_STOP_GRACE_MS = 5000

/** 托管子进程启动参数。 */
export interface ManagedSpawnOptions {
  /** 本次运行实例的唯一标识，会自动注入环境变量 `__PRUN_RUN_ID`。 */
  readonly runId: string
  /** 完整参数向量，`argv[0]` 为可执行文件路径或命令名。 */
  readonly argv: readonly string[]
  /** 子进程工作目录（绝不继承 Daemon 自身 `cwd`）。 */
  readonly cwd: string
  /** 可选追加或覆盖的环境变量（会在当前环境基础上合并）。 */
  readonly env?: Record<string, string | undefined>
  /** 标准输出分块回调。 */
  readonly onStdout?: (chunk: Uint8Array) => void
  /** 标准错误分块回调。 */
  readonly onStderr?: (chunk: Uint8Array) => void
}

/** 进程退出结果。 */
export interface ProcessExitResult {
  /** 退出码；被信号终止或拉起失败时为 `null`。 */
  readonly exitCode: number | null
  /** 导致退出的信号名（如 `SIGTERM`、`SIGKILL`）；正常退出时为 `null`。 */
  readonly signal: string | null
  /** 若拉起阶段或监听阶段抛出底层错误，记录错误信息。 */
  readonly error?: string
}

/** 终止进程树时的目标描述符（兼顾在线停止与崩溃自愈）。 */
export interface TerminateTarget {
  /** 运行实例唯一标识，用于清扫逃逸子进程。 */
  readonly runId: string
  /** 主进程 PID。 */
  readonly pid: number
  /** 进程组 ID（POSIX 下通常等于 `pid`，Windows 下可为 `null`）。 */
  readonly pgid: number | null
  /** 启动时采集的进程启动时间指纹，用于防止 PID 复用误杀。 */
  readonly processStartTime: string | null
}

/** 终止进程树的结果报告。 */
export interface TerminateReport {
  /** 目标进程树（含逃逸子进程）是否已全部退出。 */
  readonly exited: boolean
  /** 实际生效的终止阶段。 */
  readonly method: 'already-exited' | 'pid-reused-skipped' | 'graceful' | 'force-kill' | 'failed'
  /** 清扫阶段额外发现并终止的逃逸子进程 PID 列表。 */
  readonly escapedPidsKilled: number[]
  /** 终止流程结束后仍确认存活的残留 PID 列表（正常应为空）。 */
  readonly remainingPids: number[]
}

/** 托管进程运行时句柄。 */
export interface ManagedProcess {
  /** 运行实例唯一标识。 */
  readonly runId: string
  /** 主进程 PID。 */
  readonly pid: number
  /** 独立进程组 ID（POSIX 下为 `pid`，Windows 下为 `null`）。 */
  readonly pgid: number | null
  /** 进程启动时间指纹，用于写入活跃账本防 PID 复用误杀。 */
  readonly processStartTime: string | null
  /** 主进程退出后兑现的 Promise。 */
  readonly done: Promise<ProcessExitResult>
  /**
   * 优雅停止并强制清扫整棵进程树（含逃逸子进程）。
   *
   * @param graceMs 优雅等待时间（毫秒），默认 5000ms
   * @returns 终止结果报告
   */
  terminate(graceMs?: number): Promise<TerminateReport>
  /**
   * 检查主进程是否仍然存活。
   *
   * @returns 存活返回 `true`
   */
  isAlive(): Promise<boolean>
}

/** 监听端口及其归属进程信息。 */
export interface PortOwnerInfo {
  /** TCP 监听端口号。 */
  readonly port: number
  /** 监听进程 PID。 */
  readonly pid: number
  /** 监听进程命令名或命令行。 */
  readonly command: string
  /** 监听绑定地址（如 `127.0.0.1`、`*`、`::1`）。 */
  readonly address: string
  /** 若该进程带有 `__PRUN_RUN_ID`，填入对应 `runId`。 */
  readonly runId?: string | null
}

/** 通过 `__PRUN_RUN_ID` 追踪到的存活进程快照。 */
export interface TrackedProcessInfo {
  /** 进程 PID。 */
  readonly pid: number
  /** 父进程 PID。 */
  readonly ppid: number | null
  /** 进程组 ID。 */
  readonly pgid: number | null
  /** 命令行摘要。 */
  readonly command: string
  /** 进程启动时间指纹。 */
  readonly processStartTime: string | null
  /** 从进程环境中解析出的 `__PRUN_RUN_ID`。 */
  readonly runId: string
}

/** 平台底层工具能力诊断结果（供 `prun doctor` 使用）。 */
export interface PlatformCapabilities {
  /** 操作系统平台标识。 */
  readonly platform: NodeJS.Platform
  /** 是否支持独立进程组信号隔离。 */
  readonly supportsProcessGroup: boolean
  /** 是否支持按环境变量扫描逃逸子进程。 */
  readonly supportsEnvTagScan: boolean
  /** 当前可用的端口探测工具名（如 `lsof`、`ss`、`netstat`），缺失时为 `null`。 */
  readonly portTool: string | null
  /** 发现的环境异常或降级提示列表。 */
  readonly issues: string[]
}

/**
 * 跨平台进程与端口适配器契约。
 */
export interface PlatformAdapter {
  /** 适配器对应的平台标识。 */
  readonly platform: NodeJS.Platform

  /**
   * 以隔离方式启动一个托管子进程，并自动注入 `__PRUN_RUN_ID`。
   *
   * @param options 启动参数
   * @returns 托管进程句柄
   * @throws 当参数非法或进程无法创建时抛出错误
   */
  spawnManaged(options: ManagedSpawnOptions): Promise<ManagedProcess>

  /**
   * 检查指定 PID 当前是否存活。
   *
   * @param pid 进程 ID
   * @returns 存活返回 `true`，否则返回 `false`
   */
  isPidAlive(pid: number): Promise<boolean>

  /**
   * 采集指定 PID 的启动时间指纹，用于防止 PID 复用导致的误杀。
   *
   * @param pid 进程 ID
   * @returns 归一化后的启动时间字符串；进程不存在或无法读取时返回 `null`
   */
  getProcessStartTime(pid: number): Promise<string | null>

  /**
   * 终止指定目标的整棵进程树，并清扫带有相同 `runId` 的逃逸子进程。
   *
   * @param target 终止目标（含 `pid`、`pgid`、`runId`、`processStartTime`）
   * @param graceMs 宽限期毫秒数，默认 {@link DEFAULT_STOP_GRACE_MS}
   * @returns 终止报告
   */
  terminateTree(target: TerminateTarget, graceMs?: number): Promise<TerminateReport>

  /**
   * 扫描系统中环境变量带有 `__PRUN_RUN_ID` 的存活进程。
   *
   * @param runId 可选过滤条件；传入时仅返回匹配该 `runId` 的进程，省略时返回全部带标记进程
   * @returns 存活进程列表
   */
  findProcessesByRunId(runId?: string): Promise<TrackedProcessInfo[]>

  /**
   * 列出当前正在监听的 TCP 端口与归属进程。
   *
   * @param pids 可选 PID 白名单；传入时仅返回属于这些 PID 的监听端口
   * @returns 监听端口列表
   */
  listListeningPorts(pids?: readonly number[]): Promise<PortOwnerInfo[]>

  /**
   * 查询占用指定 TCP 端口的监听进程（用于端口冲突诊断）。
   *
   * @param port 目标端口号
   * @returns 占用进程信息，未占用时返回 `null`
   */
  findPortOwner(port: number): Promise<PortOwnerInfo | null>

  /**
   * 递归列出指定根进程及其全部子孙进程的 PID（包含 `rootPid` 本身，若其存活）。
   *
   * @param rootPid 根进程 PID
   * @returns PID 数组
   */
  listDescendantPids(rootPid: number): Promise<number[]>

  /**
   * 构造跨平台包装器脚本（如 `mvnw`/`gradlew`/`mvnw.cmd`）的执行命令前缀。
   *
   * @param wrapperPath 包装器文件绝对路径
   * @returns 可直接用于 `spawn` 的命令前缀数组
   */
  prepareWrapperCommand(wrapperPath: string): string[]

  /**
   * 检查当前操作系统的进程与端口工具可用性。
   *
   * @returns 能力诊断结果
   */
  checkCapabilities(): Promise<PlatformCapabilities>
}
