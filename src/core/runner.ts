/**
 * 核心服务运行器（ServiceRunner）。
 *
 * 负责：
 * - 精细化六态状态机：`idle → starting → running → stopping → stopped / exited / failed`；
 * - 单项目并发控制：同一 `Project` 最多同时运行 1 个 `service` Run + 1 个 `oneshot` Run；
 * - 按需低开销端口/URL 探测与混合就绪判定（无活跃服务时零后台定时器）；
 * - 350ms 瞬时崩溃检测 + 可选 `waitReady` 阻塞等待；
 * - 并发上限 4 的批量重启与精确文件变更检测；
 * - 发布实时 {@link PrunEvent} 供 SSE 推送。
 *
 * @module core/runner
 */

import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile, stat, unlink } from 'node:fs/promises'
import * as os from 'node:os'
import { basename, delimiter, join, resolve } from 'node:path'
import type { ManagedProcess, PortOwnerInfo, ProcessExitResult } from '../supervisor/platform.ts'
import type { ProcessSupervisor, ReconcileReport, SupervisedSpawnOptions } from '../supervisor/index.ts'
import { loadProjectEnvOverrides, sanitizeEnvMap } from './env.ts'
import {
  DEFAULT_RING_BYTES_PER_STREAM,
  RunLogStream,
  diagnoseFailure,
  extractLocalUrl,
  hasReadinessHint,
  type LogManager,
} from './logs.ts'
import type { MiseManager } from './mise.ts'
import { sanitizeToolVersions, type RuntimeManager } from './runtime.ts'
import { findProjectByQuery, type WorkspaceScanner } from './scanner.ts'
import type { PrunStore } from './store.ts'
import {
  buildMavenDirectPrebuildArgv,
  buildMavenDirectProvidedClasspathArgv,
  collectMavenReactorModules,
  detectJavaMajorVersion,
  discoverSpringBootMainClasses,
  prepareClasspathLaunchArgs,
  resolveDirectClasspath,
  splitJvmArgs,
  withAggregatorCompileLock,
} from './toolchains/maven-direct.ts'
import { IGNORED_DIRECTORIES } from './toolchains/types.ts'
import type {
  GlobalOverview,
  LogChunk,
  PersistedAdHocSpec,
  ProjectDescriptor,
  ProjectKind,
  ProjectTask,
  PrunEvent,
  RunSnapshot,
  RunStatus,
  TaskMode,
  WorkspaceDefaults,
} from './types.ts'

/** 内存保留的已结束运行条数上限。 */
const MAX_FINISHED_IN_MEMORY = 40
/** 启动瞬时失败快速捕获窗口（毫秒）。 */
const EARLY_CRASH_WINDOW_MS = 350
/** 无端口后台服务自动从 `starting` 转 `running` 的存活宽限时间（毫秒）。 */
const DEFAULT_READY_GRACE_MS = 3000
/** 批量并发重启最大并发度。 */
const MAX_RESTART_CONCURRENCY = 4

/** 领域错误：携带 HTTP 状态码与机器可读错误码，方便 REST / MCP / CLI 统一处理。 */
export class RunnerError extends Error {
  readonly status: number
  readonly code: string
  readonly extra?: Record<string, unknown>

  /**
   * 构造领域错误。
   *
   * @param status HTTP 对应状态码
   * @param code 机器可读错误码
   * @param message 中文可读提示
   * @param extra 可选附加结构化信息
   */
  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message)
    this.name = 'RunnerError'
    this.status = status
    this.code = code
    this.extra = extra
  }
}

/** 启动任务参数。 */
export interface StartProjectOptions {
  /** 工作区路径。 */
  readonly root: string
  /** 项目 ID（或名称/相对路径）。 */
  readonly projectId: string
  /** 可选任务 ID 或标签；省略时使用项目默认任务。 */
  readonly taskId?: string
  /** 是否等待进入 `running`（就绪）或终态后再返回。 */
  readonly waitReady?: boolean
  /** `waitReady` 最大等待秒数（默认 30 秒）。 */
  readonly waitTimeoutSec?: number
  /** IDEA 直起模式下是否跳过单模块预编译（供编排器合并预编译后直起复用）。 */
  readonly skipDirectPrebuild?: boolean
}

/** 无项目自由命令启动参数（无人值守模式 / AI MCP 直跑服务）。 */
export interface StartCommandOptions {
  /** 要执行的 Shell 命令字符串（与 `argv` 二选一）。 */
  readonly command?: string
  /** 直接执行的命令向量（不经 Shell 包装，与 `command` 二选一）。 */
  readonly argv?: readonly string[]
  /** 工作目录（默认当前进程工作目录；不登记工作区、不扫描项目）。 */
  readonly cwd?: string
  /** 自定义服务名称（省略时从命令自动推导）。 */
  readonly name?: string
  /** 任务模式：`'service'`（默认，常驻服务）或 `'oneshot'`（一次性命令）。 */
  readonly mode?: TaskMode
  /** 可选自定义环境变量键值对。 */
  readonly env?: Readonly<Record<string, string>>
  /** 可选 `.env` 文件路径（相对 `cwd` 或绝对路径）。 */
  readonly envFile?: string
  /** 可选运行环境版本覆盖（如 `{ node: '20', java: '21' }`）。 */
  readonly toolVersions?: Readonly<Record<string, string>>
  /** 是否等待进入 `running` 就绪态或终态后再返回（默认 `false`）。 */
  readonly waitReady?: boolean
  /** `waitReady` 最大等待秒数（默认 30 秒）。 */
  readonly waitTimeoutSec?: number
  /** 内部复用标识（重启/再启动时保留同一服务历史轨迹）。 */
  readonly serviceKey?: string
}

/** 内部保存的无项目完整启动规格（含内存环境变量）。 */
interface InternalAdHocSpec extends PersistedAdHocSpec {
  readonly env?: Readonly<Record<string, string>>
}

interface PendingStart {
  readonly root: string
  readonly adHoc: boolean
  cancelled: boolean
}

/** 运行器构造选项。 */
export interface ServiceRunnerOptions {
  readonly supervisor: ProcessSupervisor
  readonly store: PrunStore
  readonly scanner: WorkspaceScanner
  readonly mise: MiseManager
  readonly runtime?: RuntimeManager
  readonly logs: LogManager
  readonly tmpDir?: string
  readonly stopGraceMs?: number
  readonly readyGraceMs?: number
  readonly ringBytesPerStream?: number
}

/** 内部活跃/最近运行实体。 */
interface InternalRun {
  id: string
  root: string
  projectId: string
  projectName: string
  kind: ProjectKind
  group: string
  taskId: string
  taskLabel: string
  taskMode: TaskMode
  command: string
  cwd: string
  status: RunStatus
  pid: number | null
  pgid: number | null
  ports: number[]
  url: string | null
  startedAt: number
  readyAt: number | null
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  stopping: boolean
  error: string | null
  errorSummary: string | null
  errorKind: 'port' | 'error' | 'spawn' | 'reaped' | null
  portConflict: PortOwnerInfo | null
  leftover: boolean
  logFile: string | null
  handle: ManagedProcess | null
  /** IDEA 直起预编译阶段的子进程句柄（用于 `stopRun` 及时中止编译）。 */
  prebuildHandle: ManagedProcess | null
  /** 监管器登记进程后才会返回句柄，停止时需等待登记完成。 */
  pendingSpawn?: Promise<ManagedProcess | null>
  completion?: Promise<void>
  stopPromise?: Promise<RunSnapshot>
  /** 是否正处于 IDEA 直起预编译阶段（期间禁止提前判定服务就绪）。 */
  prebuildActive: boolean
  /** 本次运行生成的临时文件（`@argfile` / Manifest JAR），进程结束后自动清理。 */
  tempFiles: string[]
  logStream: RunLogStream | null
  portProbeCancel: (() => void) | null
  readyGraceTimer: ReturnType<typeof setTimeout> | null
  adHoc: boolean
  adHocSpec?: InternalAdHocSpec
}

/**
 * 服务运行器：管理全部工作区中运行实例的生命周期、状态机、日志流与事件分发。
 */
export class ServiceRunner {
  private readonly supervisor: ProcessSupervisor
  private readonly store: PrunStore
  private readonly scanner: WorkspaceScanner
  private readonly mise: MiseManager
  private readonly runtime?: RuntimeManager
  private readonly logs: LogManager
  private readonly tmpDir: string
  private readonly stopGraceMs: number
  private readonly readyGraceMs: number
  private readonly ringBytesPerStream: number

  private readonly runs = new Map<string, InternalRun>()
  private readonly pendingStarts = new Set<PendingStart>()
  private readonly groupSpawns = new Set<Promise<ManagedProcess>>()
  private shutdownPromise?: Promise<void>
  private readonly adHocEnvCache = new Map<string, Readonly<Record<string, string>>>()
  private readonly listeners = new Set<(event: PrunEvent) => void>()

  /**
   * 创建服务运行器实例。
   *
   * @param options 依赖模块与超时配置
   */
  constructor(options: ServiceRunnerOptions) {
    this.supervisor = options.supervisor
    this.store = options.store
    this.scanner = options.scanner
    this.mise = options.mise
    this.runtime = options.runtime
    this.logs = options.logs
    this.tmpDir = options.tmpDir ?? join(os.tmpdir(), 'prun-tmp')
    this.stopGraceMs = options.stopGraceMs ?? 5000
    this.readyGraceMs = options.readyGraceMs ?? DEFAULT_READY_GRACE_MS
    this.ringBytesPerStream = options.ringBytesPerStream ?? DEFAULT_RING_BYTES_PER_STREAM
  }

  /**
   * 订阅运行器实时事件（用于 SSE 推送或内部等待）。
   *
   * @param listener 事件回调函数
   * @returns 取消订阅函数
   */
  subscribe(listener: (event: PrunEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 向全部订阅者广播事件。
   *
   * @param event 事件对象
   */
  emit(event: PrunEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个订阅者异常不影响其他订阅者。
      }
    }
  }

  /**
   * 将启动自愈清扫掉的崩溃残留进程归档到 `history.jsonl`（标为 `failed` + `reaped`）。
   *
   * @param report 自愈报告
   */
  async recordStartupReconcile(report: ReconcileReport): Promise<void> {
    const now = Date.now()
    for (const entry of report.entries) {
      if (!entry.reaped) continue
      const root = entry.root ?? ''
      const snapshot: RunSnapshot = {
        id: entry.runId,
        root,
        rootName: root.length > 0 ? basename(root) : 'unknown',
        projectId: entry.projectId ?? `orphan:${entry.pid}`,
        projectName: entry.projectName ?? `pid-${entry.pid}`,
        kind: 'other',
        group: '',
        taskId: 'unknown',
        taskLabel: '崩溃残留进程',
        taskMode: 'service',
        command: entry.command,
        cwd: root,
        status: 'failed',
        pid: entry.pid,
        pgid: entry.pgid,
        ports: [],
        url: null,
        startedAt: report.timestamp,
        readyAt: null,
        endedAt: now,
        exitCode: null,
        signal: 'SIGKILL',
        stopping: false,
        error: '上次守护进程异常退出，启动自愈已自动清理残留进程',
        errorSummary: '上次守护进程异常退出，启动自愈已自动清理残留进程',
        errorKind: 'reaped',
        portConflict: null,
        leftover: entry.terminate !== null && !entry.terminate.exited,
        logFile: null,
        persisted: true,
      }
      await this.logs.recordHistory(snapshot)
    }
  }

  /**
   * 查找指定项目当前活跃的运行记录（按任务模式隔离：`service` 与 `oneshot` 互不阻塞）。
   *
   * @param root 工作区绝对路径
   * @param projectId 项目 ID
   * @param mode 可选任务模式；省略时优先返回活跃 `service`
   * @returns 活跃运行快照或 `null`
   */
  findActiveRun(root: string, projectId: string, mode?: TaskMode): RunSnapshot | null {
    const normalized = resolve(root)
    const active = [...this.runs.values()].filter(
      (run) => isActiveStatus(run.status) && !run.adHoc && run.root === normalized && run.projectId === projectId,
    )
    if (mode !== undefined) {
      const match = active.find((run) => run.taskMode === mode)
      return match === undefined ? null : toPublicRun(match)
    }
    const preferred = active.find((run) => run.taskMode === 'service') ?? active[0]
    return preferred === undefined ? null : toPublicRun(preferred)
  }

  /**
   * 按 `runId` 获取运行快照（优先内存，未命中时查持久化历史）。
   *
   * @param runId 运行实例 ID
   * @returns 运行快照或 `null`
   */
  async getRun(runId: string): Promise<RunSnapshot | null> {
    const live = this.runs.get(runId)
    if (live !== undefined) return toPublicRun(live)
    const history = await this.logs.loadHistory()
    return history.find((item) => item.id === runId) ?? null
  }

  /**
   * 列出当前内存中所有活跃运行（`starting` / `running` / `stopping`）。
   *
   * @param root 可选工作区过滤
   * @returns 活跃运行快照数组
   */
  listActiveRuns(root?: string): RunSnapshot[] {
    const normalized = root === undefined ? undefined : resolve(root)
    return [...this.runs.values()]
      .filter((run) => isActiveStatus(run.status) && (normalized === undefined || run.root === normalized))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(toPublicRun)
  }

  /**
   * 按 `runId`（支持前缀）或服务名称查找运行记录（优先活跃运行，其次按需回落至历史记录）。
   *
   * @param query `runId`、前缀或服务名称
   * @param options.root 可选工作区范围
   * @param options.includeFinished 是否包含已结束/历史运行（默认 `false`）
   * @param options.adHocOnly 是否仅查找直接启动的运行
   * @returns 匹配的运行快照或 `null`
   */
  async findRunByQuery(
    query: string,
    options: { root?: string; includeFinished?: boolean; adHocOnly?: boolean } = {},
  ): Promise<RunSnapshot | null> {
    const trimmed = query.trim()
    if (trimmed.length === 0) return null
    const lower = trimmed.toLowerCase()

    const root = options.root === undefined ? undefined : resolve(options.root)
    const inScope = (run: RunSnapshot): boolean => matchesRunScope(run, root, options.adHocOnly)
    const active = this.listActiveRuns(root).filter(inScope)
    const matchIn = (list: readonly RunSnapshot[]): RunSnapshot | undefined =>
      list.find((r) => r.id === trimmed)
      ?? list.find((r) => r.id.startsWith(trimmed))
      ?? list.find((r) => r.projectName.toLowerCase() === lower)
      ?? list.find((r) => r.projectName.toLowerCase().includes(lower))

    const activeHit = matchIn(active)
    if (activeHit !== undefined) return activeHit
    if (options.includeFinished !== true) return null

    const liveFinished = [...this.runs.values()]
      .filter((r) => !isActiveStatus(r.status))
      .map(toPublicRun)
    const liveIds = new Set(liveFinished.map((r) => r.id))
    const history = (await this.logs.loadHistory()).filter((item) => !liveIds.has(item.id))
    const allFinished = [...liveFinished, ...history].sort(
      (a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt),
    )
    return matchIn(allFinished.filter(inScope)) ?? null
  }

  /**
   * 启动一个项目的指定任务（支持 350ms 瞬时失败捕获与可选 `waitReady` 等待）。
   *
   * @param options 启动参数
   * @returns 启动后的运行快照
   * @throws {@link RunnerError} 项目不存在、工具链缺失、可执行文件缺失或启动瞬时失败时抛出
   */
  async startProject(options: StartProjectOptions): Promise<RunSnapshot> {
    return this.withPendingStart(resolve(options.root), false, (pending) => this.startProjectRun(options, pending))
  }

  private async startProjectRun(options: StartProjectOptions, pending: PendingStart): Promise<RunSnapshot> {
    const { root } = pending
    await this.store.registerWorkspace(root)
    this.checkPendingStart(pending)
    const scan = await this.scanner.scan(root, { refresh: true })
    this.checkPendingStart(pending)
    const project = scan.projects.find((entry) => entry.id === options.projectId)
      ?? findProjectByQuery(scan, options.projectId)
    if (project === undefined) {
      throw new RunnerError(404, 'project-not-found', `工作区中不存在项目：${options.projectId}`)
    }

    const wantedTask = options.taskId !== undefined && options.taskId.trim().length > 0
      ? options.taskId.trim()
      : project.primaryTask
    const task = project.tasks.find((entry) => entry.id === wantedTask)
      ?? project.tasks.find((entry) => entry.label === wantedTask)
      ?? project.tasks[0]
    if (task === undefined) {
      throw new RunnerError(400, 'no-task', `${project.name} 没有可用任务`)
    }

    // 单项目并发隔离：允许 1 个 service + 1 个 oneshot 并行，同类活跃时直接幂等返回。
    const findExisting = (): RunSnapshot | null => this.findActiveRun(root, project.id, task.mode)
    const existing = findExisting()
    if (existing !== null) return existing

    if (!task.available) {
      throw new RunnerError(
        409,
        'toolchain-missing',
        `${project.name}：${task.hint ?? '缺少运行所需工具链'}`,
        { command: task.argv[0] },
      )
    }

    const runCwd = task.cwd || project.launchCwd || project.path
    const workspaces = await this.store.listWorkspaces()
    const wsDefaults = workspaces.find((w) => w.root === root)?.defaults

    let workspaceEnvOverrides: Record<string, string> = {}
    if (wsDefaults?.envFile || wsDefaults?.env) {
      try {
        workspaceEnvOverrides = await loadProjectEnvOverrides({
          projectDir: root,
          launchCwd: runCwd,
          envFile: wsDefaults.envFile,
          env: wsDefaults.env,
        })
      } catch (error) {
        throw new RunnerError(400, 'invalid-env-file', `工作区环境变量加载失败：${errorMessage(error)}`)
      }
    }

    let projectEnvOverrides: Record<string, string>
    try {
      projectEnvOverrides = await loadProjectEnvOverrides({
        projectDir: project.path,
        launchCwd: runCwd,
        envFile: project.envFile,
        env: project.env,
      })
    } catch (error) {
      throw new RunnerError(400, 'invalid-env-file', errorMessage(error))
    }

    this.checkPendingStart(pending)
    const concurrent = findExisting()
    if (concurrent !== null) return concurrent

    const runId = randomUUID()
    const startedAt = Date.now()
    const logFile = this.logs.allocateLogFile(runId, project.name, startedAt)

    const run: InternalRun = {
      id: runId,
      root,
      projectId: project.id,
      projectName: project.name,
      kind: project.kind,
      group: project.group,
      taskId: task.id,
      taskLabel: task.label,
      taskMode: task.mode,
      command: task.command,
      cwd: runCwd,
      status: 'starting',
      pid: null,
      pgid: null,
      ports: [],
      url: null,
      startedAt,
      readyAt: null,
      endedAt: null,
      exitCode: null,
      signal: null,
      stopping: false,
      error: null,
      errorSummary: null,
      errorKind: null,
      portConflict: null,
      leftover: false,
      logFile,
      handle: null,
      prebuildHandle: null,
      prebuildActive: task.strategy === 'maven-direct',
      tempFiles: [],
      logStream: null,
      portProbeCancel: null,
      readyGraceTimer: null,
      adHoc: false,
    }

    const logStream = new RunLogStream({
      runId,
      logFile,
      maxBytesPerStream: this.ringBytesPerStream,
      onFlushedBatch: (chunks) => {
        this.handleLogBatch(run, chunks)
      },
    })
    run.logStream = logStream
    this.runs.set(runId, run)
    this.emitRunUpdate(run)
    if (run.stopping) return run.stopPromise ?? toPublicRun(run)

    // 解析运行时版本覆盖（支持自定义路径、本机多源自动发现及 mise 按需自动下载，下载日志实时入流）。
    const encoder = new TextEncoder()
    let runtimeEnv: Record<string, string> | undefined
    try {
      if (this.runtime !== undefined) {
        const resolvedRt = await this.runtime.resolveRuntimeEnv({
          cwd: runCwd,
          workspaceToolVersions: wsDefaults?.toolVersions,
          projectToolVersions: project.toolVersions,
          autoInstall: true,
          strict: true,
          onInstallOutput: (chunk) => logStream.pushBytes('o', encoder.encode(chunk)),
        })
        runtimeEnv = resolvedRt.env
      } else {
        runtimeEnv = await this.mise.getRuntimeEnv(runCwd)
      }
    } catch (error) {
      return this.failLaunch(run, new RunnerError(409, 'runtime-missing', errorMessage(error)))
    }

    if (run.stopping) return run.stopPromise ?? toPublicRun(run)

    const spawnEnv: Record<string, string> = {
      ...(runtimeEnv ?? {}),
      ...workspaceEnvOverrides,
      ...projectEnvOverrides,
    }

    // Maven IDEA 直起两阶段流水线：先 Reactor 增量编译导出 classpath（不写 ~/.m2），再直起 JVM。
    if (task.strategy === 'maven-direct') {
      return this.startMavenDirectRun({
        run,
        root,
        project,
        task,
        runCwd,
        spawnEnv,
        wsDefaults,
        logStream,
        skipDirectPrebuild: options.skipDirectPrebuild === true,
        waitReady: options.waitReady === true,
        waitTimeoutSec: options.waitTimeoutSec,
      })
    }

    const executable = this.mise.resolveExecutable(task.argv[0] ?? '', spawnEnv)
    if (executable === null) {
      return this.failLaunch(run, new RunnerError(
        409,
        'toolchain-missing',
        `找不到可执行文件：${task.argv[0] ?? ''}`,
        { command: task.argv[0] },
      ))
    }

    try {
      const handle = await this.spawnForRun(run, {
        runId,
        argv: [executable, ...task.argv.slice(1)],
        cwd: runCwd,
        env: spawnEnv,
        root,
        projectId: project.id,
        projectName: project.name,
        taskId: task.id,
        command: task.command,
        onStdout: (chunk) => logStream.pushBytes('o', chunk),
        onStderr: (chunk) => logStream.pushBytes('e', chunk),
      })
      if (handle === null) return run.stopPromise ?? toPublicRun(run)
    } catch (error) {
      return this.failLaunch(run, new RunnerError(500, 'spawn-failed', `启动 ${project.name} 失败：${errorMessage(error)}`))
    }

    if (run.stopping) return run.stopPromise ?? toPublicRun(run)

    const earlyOutcome = await Promise.race([
      run.completion!.then(() => 'exited' as const),
      Bun.sleep(EARLY_CRASH_WINDOW_MS).then(() => 'still-alive' as const),
    ])

    if (earlyOutcome === 'exited') {
      if (run.status === 'failed') {
        throw new RunnerError(
          500,
          'start-failed',
          `${project.name} 启动后立即失败：${run.errorSummary ?? run.error ?? '未知错误'}`,
          { run: toPublicRun(run) },
        )
      }
      return toPublicRun(run)
    }

    // 通过瞬时失败检测后，启动状态机就绪转换策略。
    if (run.taskMode === 'oneshot') {
      this.markRunning(run)
    } else {
      this.startServiceReadinessProbe(run)
    }

    if (options.waitReady === true) {
      const timeoutMs = Math.max(1000, Math.min(300_000, (options.waitTimeoutSec ?? 30) * 1000))
      await this.waitForRunReady(run, timeoutMs)
    }

    return toPublicRun(run)
  }

  /**
   * 直接启动一条无项目归属的自由服务或命令（用于无人值守模式 / AI MCP 直跑）。
   *
   * 不登记工作区、不扫描工程文件；完整享有进程组隔离、端口探测、实时日志流与一键重启能力。
   *
   * @param options 命令、工作目录、可选名称/环境变量与等待选项
   * @returns 启动后的运行快照
   */
  async startCommand(options: StartCommandOptions): Promise<RunSnapshot> {
    const rawCwd = typeof options.cwd === 'string' && options.cwd.trim().length > 0
      ? options.cwd.trim()
      : process.cwd()
    return this.withPendingStart(resolve(rawCwd), true, (pending) => this.startCommandRun(options, pending))
  }

  private async startCommandRun(options: StartCommandOptions, pending: PendingStart): Promise<RunSnapshot> {
    const rawCommand = typeof options.command === 'string' ? options.command.trim() : ''
    const cleanArgv = Array.isArray(options.argv) ? [...options.argv] : []
    const hasCommand = options.command !== undefined
    const hasArgv = options.argv !== undefined
    if (hasCommand === hasArgv
      || (hasCommand && rawCommand.length === 0)
      || (hasArgv && (cleanArgv.some((part) => typeof part !== 'string') || !cleanArgv[0]?.trim()))) {
      throw new RunnerError(400, 'invalid-command', '必须且只能提供一种启动方式：非空的 `command` 或有效的 `argv`')
    }
    if (rawCommand.includes('\0') || cleanArgv.some((part) => part.includes('\0'))) {
      throw new RunnerError(400, 'invalid-command', '启动命令包含非法空字符')
    }

    const runCwd = pending.root
    const cwdInfo = await stat(runCwd).catch(() => null)
    if (cwdInfo === null || !cwdInfo.isDirectory()) {
      throw new RunnerError(400, 'invalid-cwd', `工作目录不存在或不是有效目录：${runCwd}`)
    }

    const mode: TaskMode = options.mode === 'oneshot' ? 'oneshot' : 'service'
    const displayCommand = rawCommand.length > 0 ? rawCommand : cleanArgv.join(' ')
    const name = typeof options.name === 'string' && options.name.trim().length > 0
      ? options.name.trim().slice(0, 80)
      : deriveAdHocName(displayCommand, cleanArgv, runCwd)
    const cleanEnv = options.env !== undefined ? sanitizeEnvMap(options.env) : {}
    const cleanEnvFile = typeof options.envFile === 'string' && options.envFile.trim().length > 0
      ? options.envFile.trim()
      : undefined
    const cleanToolVersions = options.toolVersions !== undefined
      ? sanitizeToolVersions(options.toolVersions)
      : {}

    // 展示文本会丢失 argv 边界，服务标识需使用原始启动规格。
    const invocation = JSON.stringify(hasArgv ? cleanArgv : rawCommand)
    const serviceKey = typeof options.serviceKey === 'string' && options.serviceKey.trim().length > 0
      ? options.serviceKey.trim()
      : buildAdHocServiceKey(name, runCwd, invocation)

    const findExisting = (): InternalRun | undefined => mode === 'service'
      ? [...this.runs.values()].find((run) => isActiveStatus(run.status)
        && run.adHoc && run.taskMode === mode && run.cwd === runCwd && run.projectName === name
        && JSON.stringify(run.adHocSpec?.argv ?? run.adHocSpec?.command) === invocation)
      : undefined
    this.checkPendingStart(pending)
    const existing = findExisting()
    if (existing !== undefined) return toPublicRun(existing)

    let envOverrides: Record<string, string> = {}
    if (cleanEnvFile !== undefined || Object.keys(cleanEnv).length > 0) {
      try {
        envOverrides = await loadProjectEnvOverrides({
          projectDir: runCwd,
          launchCwd: runCwd,
          envFile: cleanEnvFile,
          env: cleanEnv,
        })
      } catch (error) {
        throw new RunnerError(400, 'invalid-env-file', errorMessage(error))
      }
    }

    this.checkPendingStart(pending)
    const concurrent = findExisting()
    if (concurrent !== undefined) return toPublicRun(concurrent)

    const runId = randomUUID()
    const startedAt = Date.now()
    const logFile = this.logs.allocateLogFile(runId, name, startedAt)

    const adHocSpec: InternalAdHocSpec = {
      ...(rawCommand.length > 0 ? { command: rawCommand } : {}),
      ...(cleanArgv.length > 0 ? { argv: cleanArgv } : {}),
      ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv, envKeys: Object.keys(cleanEnv) } : {}),
      ...(cleanEnvFile !== undefined ? { envFile: cleanEnvFile } : {}),
      ...(Object.keys(cleanToolVersions).length > 0 ? { toolVersions: cleanToolVersions } : {}),
    }

    const run: InternalRun = {
      id: runId,
      root: runCwd,
      projectId: serviceKey,
      projectName: name,
      kind: 'command',
      group: '',
      taskId: mode === 'oneshot' ? 'oneshot' : 'command',
      taskLabel: mode === 'oneshot' ? '一次性命令' : '托管服务',
      taskMode: mode,
      command: displayCommand,
      cwd: runCwd,
      status: 'starting',
      pid: null,
      pgid: null,
      ports: [],
      url: null,
      startedAt,
      readyAt: null,
      endedAt: null,
      exitCode: null,
      signal: null,
      stopping: false,
      error: null,
      errorSummary: null,
      errorKind: null,
      portConflict: null,
      leftover: false,
      logFile,
      handle: null,
      prebuildHandle: null,
      prebuildActive: false,
      tempFiles: [],
      logStream: null,
      portProbeCancel: null,
      readyGraceTimer: null,
      adHoc: true,
      adHocSpec,
    }

    const logStream = new RunLogStream({
      runId,
      logFile,
      maxBytesPerStream: this.ringBytesPerStream,
      onFlushedBatch: (chunks) => {
        this.handleLogBatch(run, chunks)
      },
    })
    run.logStream = logStream
    this.runs.set(runId, run)
    if (Object.keys(cleanEnv).length > 0) {
      this.rememberAdHocEnv(runId, cleanEnv)
    }
    this.emitRunUpdate(run)
    if (run.stopping) return run.stopPromise ?? toPublicRun(run)

    const encoder = new TextEncoder()
    let runtimeEnv: Record<string, string> | undefined
    try {
      if (this.runtime !== undefined) {
        const hasVersionOverrides = Object.keys(cleanToolVersions).length > 0
        const resolvedRt = await this.runtime.resolveRuntimeEnv({
          cwd: runCwd,
          projectToolVersions: hasVersionOverrides ? cleanToolVersions : undefined,
          autoInstall: hasVersionOverrides,
          strict: hasVersionOverrides,
          onInstallOutput: (chunk) => logStream.pushBytes('o', encoder.encode(chunk)),
        })
        runtimeEnv = resolvedRt.env
      } else {
        runtimeEnv = await this.mise.getRuntimeEnv(runCwd)
      }
    } catch (error) {
      return this.failLaunch(run, new RunnerError(409, 'runtime-missing', errorMessage(error)))
    }

    if (run.stopping) return run.stopPromise ?? toPublicRun(run)

    const spawnEnv: Record<string, string> = {
      ...(runtimeEnv ?? {}),
      ...envOverrides,
    }

    let spawnArgv: string[]
    if (cleanArgv.length > 0) {
      const command = cleanArgv[0]!
      const executable = this.mise.resolveExecutable(
        command.includes('/') || command.includes('\\') ? resolve(runCwd, command) : command,
        spawnEnv,
      )
      if (executable === null) {
        return this.failLaunch(run, new RunnerError(409, 'toolchain-missing', `找不到可执行文件：${cleanArgv[0]!}`, { command: cleanArgv[0] }))
      }
      spawnArgv = [executable, ...cleanArgv.slice(1)]
    } else if (this.supervisor.adapter.platform === 'win32') {
      const cmdExe = this.mise.resolveExecutable('cmd.exe', spawnEnv) ?? 'cmd.exe'
      spawnArgv = [cmdExe, '/d', '/s', '/c', rawCommand]
    } else {
      const shellExe = this.mise.resolveExecutable('bash', spawnEnv)
        ?? this.mise.resolveExecutable('sh', spawnEnv)
      if (shellExe === null) {
        return this.failLaunch(run, new RunnerError(409, 'toolchain-missing', '找不到可用的 Shell（bash / sh）执行命令', { command: 'sh' }))
      }
      spawnArgv = [shellExe, '-c', rawCommand]
    }

    try {
      const handle = await this.spawnForRun(run, {
        runId,
        argv: spawnArgv,
        cwd: runCwd,
        env: spawnEnv,
        root: runCwd,
        projectId: serviceKey,
        projectName: name,
        taskId: run.taskId,
        command: displayCommand,
        onStdout: (chunk) => logStream.pushBytes('o', chunk),
        onStderr: (chunk) => logStream.pushBytes('e', chunk),
      })
      if (handle === null) return run.stopPromise ?? toPublicRun(run)
    } catch (error) {
      return this.failLaunch(run, new RunnerError(500, 'spawn-failed', `启动 ${name} 失败：${errorMessage(error)}`))
    }

    if (run.stopping) return run.stopPromise ?? toPublicRun(run)

    const earlyOutcome = await Promise.race([
      run.completion!.then(() => 'exited' as const),
      Bun.sleep(EARLY_CRASH_WINDOW_MS).then(() => 'still-alive' as const),
    ])

    if (earlyOutcome === 'exited') {
      if (run.status === 'failed') {
        throw new RunnerError(
          500,
          'start-failed',
          `${name} 启动后立即失败：${run.errorSummary ?? run.error ?? '未知错误'}`,
          { run: toPublicRun(run) },
        )
      }
      return toPublicRun(run)
    }

    if (run.taskMode === 'oneshot') {
      this.markRunning(run)
    } else {
      this.startServiceReadinessProbe(run)
    }

    if (options.waitReady === true) {
      const timeoutMs = Math.max(1000, Math.min(300_000, (options.waitTimeoutSec ?? 30) * 1000))
      await this.waitForRunReady(run, timeoutMs)
    }

    return toPublicRun(run)
  }

  /**
   * 停止指定运行实例（进入 `stopping` → 终止整棵进程树与逃逸子进程 → 确认退出）。
   *
   * @param runId 运行 ID
   * @returns 停止后的运行快照
   * @throws {@link RunnerError} 运行不存在时抛出 404
   */
  async stopRun(runId: string): Promise<RunSnapshot> {
    const run = this.runs.get(runId)
    if (run === undefined) {
      throw new RunnerError(404, 'run-not-found', `运行记录不存在：${runId}`)
    }
    if (run.stopPromise !== undefined) return run.stopPromise
    if (!isActiveStatus(run.status)) return toPublicRun(run)

    run.stopping = true
    run.status = 'stopping'
    this.stopProbes(run)
    run.stopPromise = Promise.resolve().then(() => this.finishStop(run)).finally(() => {
      if (isActiveStatus(run.status)) run.stopPromise = undefined
    })
    this.emitRunUpdate(run)
    return run.stopPromise
  }

  /**
   * 停止指定工作区（或跨全部工作区）的所有活跃运行。
   *
   * @param root 工作区路径；指定时只停止该工作区的项目运行
   * @param options.adHocOnly 是否仅停止直接启动的运行
   * @returns 已停止的运行快照列表
   * @throws 当监管器停止进程失败时抛出
   */
  async stopAll(root?: string, options: { adHocOnly?: boolean } = {}): Promise<RunSnapshot[]> {
    const normalized = root === undefined ? undefined : resolve(root)
    for (const pending of this.pendingStarts) {
      if (matchesRunScope(pending, normalized, options.adHocOnly)) pending.cancelled = true
    }
    const targets = [...this.runs.values()].filter(
      (run) => isActiveStatus(run.status) && matchesRunScope(run, normalized, options.adHocOnly),
    )
    const results = await Promise.allSettled(targets.map((run) => this.stopRun(run.id)))
    return results.map((result) => {
      if (result.status === 'rejected') throw result.reason
      return result.value
    })
  }

  /**
   * 重启单个运行实例：先彻底停止，再以相同工作区、项目与任务重新启动。
   *
   * @param runId 原运行 ID
   * @param options 可选 `waitReady` 等待选项
   * @returns 新运行实例快照
   * @throws {@link RunnerError} 原运行不存在、停止超时或缺少历史临时环境变量时抛出
   */
  async restartRun(
    runId: string,
    options: { waitReady?: boolean; waitTimeoutSec?: number } = {},
  ): Promise<RunSnapshot> {
    const live = this.runs.get(runId)
    const existing = live !== undefined ? toPublicRun(live) : await this.getRun(runId)
    if (existing === null) {
      throw new RunnerError(404, 'run-not-found', `运行记录不存在：${runId}`)
    }

    return this.withPendingStart(existing.root, existing.adHoc === true, async (pending) => {
      const spec = live?.adHocSpec ?? existing.launchSpec
      const env = live?.adHocSpec?.env ?? this.adHocEnvCache.get(existing.id)
      const missingEnvKeys = spec?.envKeys?.filter((key) => env === undefined || !Object.hasOwn(env, key)) ?? []
      if (existing.adHoc === true && missingEnvKeys.length > 0) {
        throw new RunnerError(
          409,
          'restart-env-missing',
          `无法重启 ${existing.projectName}：临时环境变量已丢失（${missingEnvKeys.join('、')}），请重新启动并传入这些变量`,
          { envKeys: missingEnvKeys },
        )
      }

      const stopped = live !== undefined && isActiveStatus(live.status) ? await this.stopRun(runId) : existing
      if (isActiveStatus(stopped.status) || stopped.leftover) {
        throw new RunnerError(409, 'restart-timeout', `${existing.projectName} 未能在宽限期内完全退出，无法安全重启`)
      }
      this.checkPendingStart(pending)

      if (existing.adHoc === true) {
        // 旧版本可能同时保存两种规格，实际启动时优先使用 argv。
        const invocation = spec?.argv?.length
          ? { argv: spec.argv }
          : { command: spec?.command ?? existing.command }
        return this.startCommand({
          ...invocation,
          cwd: existing.cwd,
          name: existing.projectName,
          mode: existing.taskMode,
          env,
          envFile: spec?.envFile,
          toolVersions: spec?.toolVersions,
          serviceKey: existing.projectId,
          waitReady: options.waitReady,
          waitTimeoutSec: options.waitTimeoutSec,
        })
      }

      return this.startProject({
        root: existing.root,
        projectId: existing.projectId,
        taskId: existing.taskId,
        waitReady: options.waitReady,
        waitTimeoutSec: options.waitTimeoutSec,
      })
    })
  }

  /**
   * 批量并发重启工作区或全局运行中的长驻服务（并发上限 4，支持「只重启有改动的服务」）。
   *
   * @param root 工作区路径；指定时只重启该工作区的项目服务
   * @param options.changedOnly 为 `true` 时跳过源码与配置未改动的运行中服务
   * @param options.adHocOnly 是否仅重启直接启动的服务
   * @param options.excludeAdHoc 是否排除直接启动的服务
   * @returns `{ restarted, failed, skipped }`
   * @throws 当变更检测无法扫描工作区时抛出
   */
  async restartAll(
    root?: string,
    options: { changedOnly?: boolean; adHocOnly?: boolean; excludeAdHoc?: boolean } = {},
  ): Promise<{
    restarted: RunSnapshot[]
    failed: Array<{ runId: string; projectName: string; message: string }>
    skipped: Array<{ runId: string; projectName: string }>
  }> {
    const normalized = root === undefined ? undefined : resolve(root)
    const targets = [...this.runs.values()].filter(
      (run) => isActiveStatus(run.status)
        && run.taskMode === 'service'
        && matchesRunScope(run, normalized, options.adHocOnly)
        && (options.excludeAdHoc !== true || !run.adHoc),
    )

    const skipped: Array<{ runId: string; projectName: string }> = []
    let queue = targets

    if (options.changedOnly === true) {
      const scans = new Map<string, Awaited<ReturnType<WorkspaceScanner['scan']>>>()
      queue = []
      for (const run of targets) {
        if (run.adHoc) {
          queue.push(run)
          continue
        }
        let scan = scans.get(run.root)
        if (scan === undefined) {
          scan = await this.scanner.scan(run.root)
          scans.set(run.root, scan)
        }
        const project = scan.projects.find((entry) => entry.id === run.projectId)
        const changed = project === undefined ? true : await projectChangedSince(project, run.startedAt)
        if (changed) queue.push(run)
        else skipped.push({ runId: run.id, projectName: run.projectName })
      }
    }

    const restarted: RunSnapshot[] = []
    const failed: Array<{ runId: string; projectName: string; message: string }> = []
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < queue.length) {
        const current = queue[cursor]!
        cursor += 1
        if (current.stopping) {
          skipped.push({ runId: current.id, projectName: current.projectName })
          continue
        }
        try {
          restarted.push(await this.restartRun(current.id))
        } catch (error) {
          failed.push({
            runId: current.id,
            projectName: current.projectName,
            message: errorMessage(error),
          })
        }
      }
    }

    const workerCount = Math.min(MAX_RESTART_CONCURRENCY, queue.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return { restarted, failed, skipped }
  }

  /**
   * 读取某次运行的结构化日志块（在线优先读内存环形缓冲，历史从 `.log.jsonl` 读取）。
   *
   * @param runId 运行 ID
   * @param options.fromFile 若为 `true` 且文件存在则直接读完整落盘文件
   * @returns 运行快照与结构化日志块数组
   * @throws {@link RunnerError} 运行不存在时抛出 404
   */
  async readRunLogChunks(
    runId: string,
    options: { fromFile?: boolean } = {},
  ): Promise<{ run: RunSnapshot; chunks: LogChunk[] }> {
    const live = this.runs.get(runId)
    if (live !== undefined) {
      if (options.fromFile === true && live.logFile !== null) {
        const disk = await this.logs.readStructuredLog(live.logFile)
        if (disk.length > 0) return { run: toPublicRun(live), chunks: disk }
      }
      return {
        run: toPublicRun(live),
        chunks: live.logStream?.getBufferedChunks() ?? [],
      }
    }

    const history = await this.logs.loadHistory()
    const entry = history.find((item) => item.id === runId)
    if (entry === undefined) {
      throw new RunnerError(404, 'run-not-found', `运行记录不存在：${runId}`)
    }
    const chunks = entry.logFile !== null ? await this.logs.readStructuredLog(entry.logFile) : []
    return { run: entry, chunks }
  }

  /**
   * 列出某个项目的历史与当前运行记录（供 Web UI 日志头部下拉切换不同运行次）。
   *
   * @param root 工作区路径
   * @param projectId 项目 ID
   * @param limit 最多返回条数（默认 20）
   * @returns 按启动时间倒序的运行快照列表
   */
  async listProjectRuns(root: string, projectId: string, limit = 20): Promise<RunSnapshot[]> {
    const normalized = resolve(root)
    const map = new Map<string, RunSnapshot>()
    for (const run of this.runs.values()) {
      if (run.root === normalized && run.projectId === projectId) {
        map.set(run.id, toPublicRun(run))
      }
    }
    for (const item of await this.logs.loadHistory()) {
      if (item.root === normalized && item.projectId === projectId && !map.has(item.id)) {
        map.set(item.id, item)
      }
    }
    return [...map.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, limit)
  }

  /**
   * 将运行状态附加到工作区扫描出的项目列表上。
   *
   * @param root 工作区路径
   * @param projects 原始项目描述数组
   * @returns 附带 `lastRun` 与 `activeOneshotRun` 的项目数组
   */
  async attachRunsToProjects(
    root: string,
    projects: readonly ProjectDescriptor[],
  ): Promise<ProjectDescriptor[]> {
    const normalized = resolve(root)
    const latestService = new Map<string, RunSnapshot>()
    const activeOneshot = new Map<string, RunSnapshot>()

    const consider = (snap: RunSnapshot): void => {
      if (snap.root !== normalized) return
      if (snap.taskMode === 'oneshot' && isActiveStatus(snap.status)) {
        const cur = activeOneshot.get(snap.projectId)
        if (cur === undefined || snap.startedAt > cur.startedAt) {
          activeOneshot.set(snap.projectId, snap)
        }
        return
      }
      const cur = latestService.get(snap.projectId)
      // 活跃运行始终优先于历史运行。
      if (cur === undefined) {
        latestService.set(snap.projectId, snap)
      } else if (isActiveStatus(snap.status) && !isActiveStatus(cur.status)) {
        latestService.set(snap.projectId, snap)
      } else if (isActiveStatus(snap.status) === isActiveStatus(cur.status) && snap.startedAt > cur.startedAt) {
        latestService.set(snap.projectId, snap)
      }
    }

    for (const run of this.runs.values()) consider(toPublicRun(run))
    for (const item of await this.logs.loadHistory()) consider(item)

    return projects.map((project) => ({
      ...project,
      lastRun: latestService.get(project.id) ?? null,
      activeOneshotRun: activeOneshot.get(project.id) ?? null,
    }))
  }

  /**
   * 汇总全局概览（跨工作区的运行中与最近结束记录）。
   *
   * @returns 全局概览对象
   */
  async buildOverview(): Promise<GlobalOverview> {
    const allLive = [...this.runs.values()]
    const running = allLive
      .filter((run) => isActiveStatus(run.status))
      .sort((a, b) => a.startedAt - b.startedAt)

    const liveFinished = allLive
      .filter((run) => !isActiveStatus(run.status))
      .map(toPublicRun)
    const liveIds = new Set(liveFinished.map((r) => r.id))
    const persisted = (await this.logs.loadHistory()).filter((item) => !liveIds.has(item.id))

    const finished = [...liveFinished, ...persisted]
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
      .slice(0, 30)

    const roots = new Map<string, { root: string; name: string; running: number; java: number; frontend: number; total: number }>()
    for (const run of allLive) {
      const entry = roots.get(run.root) ?? {
        root: run.root,
        name: basename(run.root),
        running: 0,
        java: 0,
        frontend: 0,
        total: 0,
      }
      entry.total += 1
      if (isActiveStatus(run.status)) {
        entry.running += 1
        if (run.kind === 'java') entry.java += 1
        if (run.kind === 'frontend') entry.frontend += 1
      }
      roots.set(run.root, entry)
    }

    const runningJava = running.filter((r) => r.kind === 'java').length
    const runningFrontend = running.filter((r) => r.kind === 'frontend').length
    const startingCount = running.filter((r) => r.status === 'starting').length

    return {
      totals: {
        running: running.length,
        starting: startingCount,
        java: runningJava,
        frontend: runningFrontend,
        other: running.length - runningJava - runningFrontend,
        roots: roots.size,
      },
      roots: [...roots.values()].sort((a, b) => b.running - a.running || a.name.localeCompare(b.name)),
      running: running.map(toPublicRun),
      finished,
    }
  }

  /**
   * 优雅关闭全部活跃运行并冲刷全部日志（用于 Daemon 退出）。
   *
   * @returns 关闭后的 Promise
   * @throws 当监管器停止进程失败时抛出
   */
  async shutdownAll(): Promise<void> {
    this.shutdownPromise ??= Promise.resolve().then(async () => {
      try {
        await this.stopAll()
      } finally {
        // 合并预编译不属于单个运行，等待登记结束后统一清扫。
        await Promise.allSettled(this.groupSpawns)
        await this.supervisor.stopAll(this.stopGraceMs)
      }
    })
    return this.shutdownPromise
  }

  /**
   * 供编排器调用：扫描当前工作区快照（复用运行器内部扫描器）。
   *
   * @param root 工作区路径
   * @returns 工作区扫描结果
   */
  async scanWorkspace(root: string): Promise<Awaited<ReturnType<WorkspaceScanner['scan']>>> {
    return this.scanner.scan(resolve(root), { refresh: true })
  }

  /**
   * 供编排器调用：对同一聚合根下的多个 Maven IDEA 直起模块执行单次合并 Reactor 预编译，
   * 让公共兄弟库（如 `commons`）只编译一次并同时生成全部目标模块的 `target/prun.classpath`。
   *
   * @param options 聚合根、模块相对路径列表、Maven 命令前缀、运行环境及 `provided` 开关
   * @returns 合并预编译结果
   */
  async prebuildMavenDirectGroup(options: {
    readonly root: string
    readonly aggregatorDir: string
    readonly modulePaths: readonly string[]
    readonly mvnCommand: readonly string[]
    readonly includeProvidedScope: boolean
    readonly workspaceToolVersions?: Readonly<Record<string, string>>
    readonly projectToolVersions?: Readonly<Record<string, string>>
    readonly envOverrides?: Readonly<Record<string, string>>
  }): Promise<{ ok: boolean; error?: string }> {
    const compileCwd = resolve(options.aggregatorDir)
    let runtimeEnv: Record<string, string> | undefined
    try {
      if (this.runtime !== undefined) {
        const resolved = await this.runtime.resolveRuntimeEnv({
          cwd: compileCwd,
          workspaceToolVersions: options.workspaceToolVersions,
          projectToolVersions: options.projectToolVersions,
          autoInstall: true,
          strict: true,
        })
        runtimeEnv = resolved.env
      } else {
        runtimeEnv = await this.mise.getRuntimeEnv(compileCwd)
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }

    const spawnEnv: Record<string, string> = {
      ...(runtimeEnv ?? {}),
      ...(options.envOverrides ?? {}),
    }
    const prebuildArgv = buildMavenDirectPrebuildArgv({
      mvn: options.mvnCommand,
      modulePaths: options.modulePaths,
    })
    const providedArgv = options.includeProvidedScope
      ? buildMavenDirectProvidedClasspathArgv({
          mvn: options.mvnCommand,
          modulePaths: options.modulePaths,
        })
      : null
    const executable = this.mise.resolveExecutable(prebuildArgv[0] ?? '', spawnEnv)
    if (executable === null) {
      return { ok: false, error: `找不到 Maven 可执行文件：${prebuildArgv[0] ?? ''}` }
    }

    const outputChunks: string[] = []
    const decoder = new TextDecoder()

    const runStep = async (stepArgv: readonly string[], suffix: string): Promise<{ ok: boolean; error?: string }> => {
      if (this.shutdownPromise !== undefined) return { ok: false, error: '运行器正在关闭' }
      const groupRunId = `prebuild:group:${suffix}:${randomUUID()}`
      try {
        const spawn = this.supervisor.spawn({
          runId: groupRunId,
          argv: [executable, ...stepArgv.slice(1)],
          cwd: compileCwd,
          env: spawnEnv,
          root: resolve(options.root),
          projectId: `prebuild:${basename(compileCwd)}`,
          projectName: `${basename(compileCwd)} (批量预编译)`,
          taskId: 'direct-prebuild',
          command: stepArgv.join(' '),
          onStdout: (chunk) => {
            if (outputChunks.length < 200) outputChunks.push(decoder.decode(chunk, { stream: true }))
          },
          onStderr: (chunk) => {
            if (outputChunks.length < 200) outputChunks.push(decoder.decode(chunk, { stream: true }))
          },
        })
        this.groupSpawns.add(spawn)
        const handle = await spawn.finally(() => this.groupSpawns.delete(spawn))
        const outcome = await handle.done
        if (outcome.exitCode === 0) {
          return { ok: true }
        }
        const tail = outputChunks.join('').trim().split(/\r?\n/).slice(-12).join('\n')
        return {
          ok: false,
          error: outcome.error ?? (tail.length > 0 ? tail : `批量预编译失败（退出码 ${outcome.exitCode ?? '-'}）`),
        }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    }

    return withAggregatorCompileLock(compileCwd, async () => {
      const mainRes = await runStep(prebuildArgv, 'runtime')
      if (!mainRes.ok || providedArgv === null) return mainRes
      return runStep(providedArgv, 'provided')
    })
  }

  // ---------------------------------------------------------------- Maven IDEA 直起流水线

  private async startMavenDirectRun(ctx: {
    readonly run: InternalRun
    readonly root: string
    readonly project: ProjectDescriptor
    readonly task: ProjectTask
    readonly runCwd: string
    readonly spawnEnv: Record<string, string>
    readonly wsDefaults?: WorkspaceDefaults
    readonly logStream: RunLogStream
    readonly skipDirectPrebuild: boolean
    readonly waitReady: boolean
    readonly waitTimeoutSec?: number
  }): Promise<RunSnapshot> {
    const { run, root, project, task, runCwd, spawnEnv, wsDefaults, logStream } = ctx
    const encoder = new TextEncoder()
    const logInfo = (line: string): void => {
      logStream.pushBytes('o', encoder.encode(`${line}\n`))
    }
    const logErr = (line: string): void => {
      logStream.pushBytes('e', encoder.encode(`${line}\n`))
    }

    const finalizeEarlyFailure = async (message: string, kind: 'spawn' | 'error' = 'error'): Promise<void> => {
      run.prebuildActive = false
      this.stopProbes(run)
      await this.cleanupTempFiles(run.tempFiles.splice(0))
      if (run.stopping || !isActiveStatus(run.status)) return
      run.endedAt = Date.now()
      run.status = 'failed'
      run.error = message
      run.errorSummary = message
      run.errorKind = kind
      logErr(`[prun] ${message}`)
      await logStream.close()
      this.pruneMemoryRuns()
      this.emitRunUpdate(run)
      await this.logs.recordHistory(toPublicRun(run))
    }

    const pipeline = (async (): Promise<void> => {
      const aggregatorDir = typeof project.meta.aggregatorDir === 'string' && project.meta.aggregatorDir.length > 0
        ? project.meta.aggregatorDir
        : null
      const modulePath = typeof project.meta.modulePath === 'string' && project.meta.modulePath.length > 0
        ? project.meta.modulePath
        : null
      const compileCwd = aggregatorDir ?? project.path
      const mvnCmd = Array.isArray(project.meta.mvnCommand) && project.meta.mvnCommand.length > 0
        ? (project.meta.mvnCommand as string[])
        : ['mvn']
      const includeProvided = project.includeProvidedScope ?? wsDefaults?.includeProvidedScope ?? false

      // 阶段一：Reactor 增量编译 + 导出 classpath（零 install，不写 ~/.m2）。
      if (!ctx.skipDirectPrebuild) {
        const moduleList = aggregatorDir !== null && modulePath !== null ? [modulePath] : undefined
        const prebuildArgv = buildMavenDirectPrebuildArgv({
          mvn: mvnCmd,
          modulePaths: moduleList,
        })
        const providedArgv = includeProvided
          ? buildMavenDirectProvidedClasspathArgv({
              mvn: mvnCmd,
              modulePaths: moduleList,
            })
          : null
        const mvnExec = this.mise.resolveExecutable(prebuildArgv[0] ?? '', spawnEnv)
        if (mvnExec === null) {
          await finalizeEarlyFailure(`找不到 Maven 可执行文件：${prebuildArgv[0] ?? ''}`, 'spawn')
          return
        }

        logInfo('[prun] IDEA 直起：正在通过 Maven Reactor 增量编译模块及依赖（不写入 ~/.m2）...')
        logInfo(`[prun] 编译命令：${prebuildArgv.join(' ')}`)

        const compileOutcome = await withAggregatorCompileLock(compileCwd, async () => {
          const spawnPrebuild = async (stepArgv: readonly string[], stepSuffix: string) => {
            if (run.stopping) return { cancelled: true as const }
            const prebuildRunId = `prebuild:${run.id}:${stepSuffix}`
            try {
              const preHandle = await this.spawnForRun(run, {
                runId: prebuildRunId,
                argv: [mvnExec, ...stepArgv.slice(1)],
                cwd: compileCwd,
                env: spawnEnv,
                root,
                projectId: project.id,
                projectName: project.name,
                taskId: `${task.id}:prebuild`,
                command: stepArgv.join(' '),
                onStdout: (chunk) => logStream.pushBytes('o', chunk),
                onStderr: (chunk) => logStream.pushBytes('e', chunk),
              }, true)
              if (preHandle === null) return { cancelled: true as const }
              const done = await preHandle.done
              return { cancelled: false as const, done }
            } catch (error) {
              return { cancelled: false as const, spawnError: errorMessage(error) }
            } finally {
              run.prebuildHandle = null
            }
          }

          const first = await spawnPrebuild(prebuildArgv, 'runtime')
          if (first.cancelled || ('spawnError' in first && first.spawnError !== undefined)) return first
          if (first.done !== undefined && first.done.exitCode !== 0) return first
          if (providedArgv === null || run.stopping) return first

          logInfo('[prun] 正在补充解析 provided 作用域依赖...')
          logInfo(`[prun] 补充命令：${providedArgv.join(' ')}`)
          return spawnPrebuild(providedArgv, 'provided')
        })

        if (run.stopping || compileOutcome.cancelled) {
          await finalizeEarlyFailure('预编译已被取消')
          return
        }
        if ('spawnError' in compileOutcome && compileOutcome.spawnError !== undefined) {
          await finalizeEarlyFailure(`启动 Maven 预编译失败：${compileOutcome.spawnError}`, 'spawn')
          return
        }
        if (compileOutcome.done !== undefined && compileOutcome.done.exitCode !== 0) {
          run.exitCode = compileOutcome.done.exitCode
          run.signal = compileOutcome.done.signal
          const plain = logStream.getBufferedPlainText()
          const diag = await diagnoseFailure(plain, this.supervisor.adapter)
          await finalizeEarlyFailure(
            diag.summary ?? `Maven 预编译失败（退出码 ${compileOutcome.done.exitCode ?? '-'}）`,
            'error',
          )
          return
        }
      } else {
        logInfo('[prun] IDEA 直起：已复用编排批量 Reactor 预编译产物，跳过重复编译')
      }

      if (run.stopping) {
        await finalizeEarlyFailure('启动已被取消')
        return
      }

      // 阶段二：解析 Workspace Classpath、主类并直起 JVM。
      const cpFilePath = join(project.path, 'target', 'prun.classpath')
      let rawCpText: string
      try {
        rawCpText = await readFile(cpFilePath, 'utf8')
      } catch {
        await finalizeEarlyFailure(`未找到编译生成的 Classpath 文件：${cpFilePath}`)
        return
      }

      if (includeProvided) {
        const providedCpPath = join(project.path, 'target', 'prun.provided.classpath')
        const providedText = await readFile(providedCpPath, 'utf8').catch(() => '')
        if (providedText.trim().length > 0) {
          rawCpText = rawCpText.trim().length > 0
            ? `${rawCpText}${delimiter}${providedText}`
            : providedText
        }
      }

      const reactorModules = aggregatorDir !== null
        ? await collectMavenReactorModules(aggregatorDir)
        : []
      const resolvedCp = resolveDirectClasspath({
        targetModuleDir: project.path,
        rawClasspathText: rawCpText,
        reactorModules,
      })

      if (resolvedCp.replacedModules.length > 0) {
        const names = resolvedCp.replacedModules.map((m) => `${m.artifactId} -> ${m.modulePath}/target/classes`)
        logInfo(`[prun] Workspace Resolution 已直连兄弟模块：${names.join('，')}`)
      }

      // 确定主类：显式设置 > pom.xml > 源码扫描。
      const pomMainClass = typeof project.meta.pomMainClass === 'string' && project.meta.pomMainClass.length > 0
        ? project.meta.pomMainClass
        : null
      let mainClass = project.mainClass ?? pomMainClass
      if (mainClass === null) {
        const discovered = Array.isArray(project.meta.discoveredMainClasses) && project.meta.discoveredMainClasses.length > 0
          ? (project.meta.discoveredMainClasses as string[])
          : await discoverSpringBootMainClasses(project.path)
        mainClass = discovered[0] ?? null
      }
      if (mainClass === null) {
        await finalizeEarlyFailure(
          '未能自动识别 Spring Boot 启动主类（@SpringBootApplication），请在项目设置中手动指定 mainClass，或切回 spring-boot:run',
        )
        return
      }

      const javaExecutable = this.mise.resolveExecutable('java', spawnEnv)
      if (javaExecutable === null) {
        await finalizeEarlyFailure('找不到 java 可执行文件，请检查 JDK 运行环境配置', 'spawn')
        return
      }

      if (run.stopping) return
      const javaMajor = await detectJavaMajorVersion(javaExecutable, spawnEnv)
      if (run.stopping) return
      const cpLaunch = await prepareClasspathLaunchArgs({
        runId: run.id,
        tmpDir: this.tmpDir,
        entries: resolvedCp.entries,
        javaMajorVersion: javaMajor,
        isWindows: this.supervisor.adapter.platform === 'win32',
      })
      run.tempFiles.push(...cpLaunch.tempFiles)

      // 合并 JVM 参数：默认 UTF-8 / ANSI 配色 + pom.xml + 工作区默认 + 项目覆盖。
      const pomJvmArgs = splitJvmArgs(typeof project.meta.pomJvmArgs === 'string' ? project.meta.pomJvmArgs : null)
      const wsJvmArgs = splitJvmArgs(wsDefaults?.jvmArgs)
      const projJvmArgs = splitJvmArgs(project.jvmArgs)
      const userJvmArgs = [...pomJvmArgs, ...wsJvmArgs, ...projJvmArgs]
      const defaultJvmArgs: string[] = []
      if (!userJvmArgs.some((a) => a.startsWith('-Dfile.encoding='))) {
        defaultJvmArgs.push('-Dfile.encoding=UTF-8')
      }
      if (!userJvmArgs.some((a) => a.startsWith('-Dspring.output.ansi.enabled='))) {
        defaultJvmArgs.push('-Dspring.output.ansi.enabled=ALWAYS')
      }

      const pomProgramArgs = splitJvmArgs(
        typeof project.meta.pomProgramArgs === 'string' ? project.meta.pomProgramArgs : null,
      )
      const pomProfiles = Array.isArray(project.meta.pomProfiles)
        ? (project.meta.pomProfiles as string[]).filter((p) => p.length > 0)
        : []
      const hasProfileArg = [...userJvmArgs, ...pomProgramArgs].some(
        (a) => a.includes('spring.profiles.active'),
      ) || typeof spawnEnv.SPRING_PROFILES_ACTIVE === 'string'
      const profileArgs = pomProfiles.length > 0 && !hasProfileArg
        ? [`--spring.profiles.active=${pomProfiles.join(',')}`]
        : []

      const javaArgv = [
        javaExecutable,
        ...defaultJvmArgs,
        ...userJvmArgs,
        ...cpLaunch.cpArgs,
        mainClass,
        ...profileArgs,
        ...pomProgramArgs,
      ]

      if (run.stopping) {
        await finalizeEarlyFailure('启动已被取消')
        return
      }

      run.command = `java (${cpLaunch.mode}) ${mainClass}`
      run.prebuildActive = false
      logInfo(`[prun] 编译完成，直起 JVM：${mainClass}（Java ${javaMajor ?? '?'}，classpath=${cpLaunch.mode}，cwd=${runCwd}）`)

      try {
        const handle = await this.spawnForRun(run, {
          runId: run.id,
          argv: javaArgv,
          cwd: runCwd,
          env: spawnEnv,
          root,
          projectId: project.id,
          projectName: project.name,
          taskId: task.id,
          command: run.command,
          onStdout: (chunk) => logStream.pushBytes('o', chunk),
          onStderr: (chunk) => logStream.pushBytes('e', chunk),
        })
        if (handle === null) return
      } catch (error) {
        await finalizeEarlyFailure(`启动 JVM 失败：${errorMessage(error)}`, 'spawn')
        return
      }

      this.startServiceReadinessProbe(run)
      await run.completion
    })().catch((error) => finalizeEarlyFailure(errorMessage(error)))

    const earlyOutcome = await Promise.race([
      pipeline.then(() => 'exited' as const),
      Bun.sleep(EARLY_CRASH_WINDOW_MS).then(() => 'still-alive' as const),
    ])

    if (earlyOutcome === 'exited' && run.status === 'failed') {
      throw new RunnerError(
        500,
        'start-failed',
        `${project.name} 启动后立即失败：${run.errorSummary ?? run.error ?? '未知错误'}`,
        { run: toPublicRun(run) },
      )
    }

    if (ctx.waitReady) {
      const timeoutMs = Math.max(1000, Math.min(300_000, (ctx.waitTimeoutSec ?? 30) * 1000))
      await this.waitForRunReady(run, timeoutMs)
    }

    return toPublicRun(run)
  }

  private async withPendingStart<T>(
    root: string,
    adHoc: boolean,
    start: (pending: PendingStart) => Promise<T>,
  ): Promise<T> {
    const pending = { root, adHoc, cancelled: false }
    this.checkPendingStart(pending)
    this.pendingStarts.add(pending)
    try {
      return await start(pending)
    } finally {
      this.pendingStarts.delete(pending)
    }
  }

  private checkPendingStart(pending: PendingStart): void {
    if (this.shutdownPromise !== undefined || pending.cancelled) {
      throw new RunnerError(409, 'start-cancelled', '启动已被取消')
    }
  }

  private spawnForRun(
    run: InternalRun,
    options: SupervisedSpawnOptions,
    prebuild = false,
  ): Promise<ManagedProcess | null> {
    // 启动调用期间监管器可能已创建进程但尚未登记，停止需等待句柄。
    run.pendingSpawn = Promise.resolve().then(async () => {
      if (run.stopping || this.shutdownPromise !== undefined) return null
      const handle = await this.supervisor.spawn(options)
      if (prebuild) {
        run.prebuildHandle = handle
      } else {
        run.handle = handle
        run.pid = handle.pid
        run.pgid = handle.pgid
        run.completion = handle.done.then((outcome) => this.finishRun(run, outcome))
        this.emitRunUpdate(run)
      }
      return handle
    }).finally(() => {
      run.pendingSpawn = undefined
    })
    return run.pendingSpawn
  }

  private async failLaunch(run: InternalRun, error: RunnerError): Promise<RunSnapshot> {
    if (run.stopping) return run.stopPromise ?? toPublicRun(run)
    run.endedAt = Date.now()
    run.status = 'failed'
    run.error = error.message
    run.errorSummary = error.message
    run.errorKind = 'spawn'
    await run.logStream?.close()
    this.emitRunUpdate(run)
    this.runs.delete(run.id)
    this.adHocEnvCache.delete(run.id)
    throw error
  }

  private async finishStop(run: InternalRun): Promise<RunSnapshot> {
    await run.pendingSpawn?.catch(() => undefined)
    const handle = run.handle ?? run.prebuildHandle
    if (handle !== null) {
      const report = await this.supervisor.stop(handle.runId, this.stopGraceMs)
      run.leftover = report !== null && !report.exited
      await Promise.race([run.completion ?? handle.done, Bun.sleep(2000)])
    }
    if (run.handle === null) await this.finishRun(run)
    return toPublicRun(run)
  }

  private async finishRun(run: InternalRun, outcome?: ProcessExitResult): Promise<void> {
    this.stopProbes(run)
    await this.cleanupTempFiles(run.tempFiles.splice(0))
    await run.logStream?.close()

    run.endedAt = Date.now()
    run.exitCode = outcome?.exitCode ?? null
    run.signal = outcome?.signal ?? null
    if (outcome?.error !== undefined) run.error = outcome.error
    run.status = run.stopping ? 'stopped' : outcome?.exitCode === 0 ? 'exited' : 'failed'

    const plainText = run.logStream?.getBufferedPlainText() ?? ''
    const detectedUrl = extractLocalUrl(plainText)
    if (detectedUrl !== null) run.url = detectedUrl
    if (run.status === 'failed') {
      const diag = await diagnoseFailure(plainText, this.supervisor.adapter)
      run.errorKind = diag.kind ?? (outcome?.error ? 'spawn' : 'error')
      run.errorSummary = diag.summary ?? outcome?.error ?? `进程异常退出（退出码 ${outcome?.exitCode ?? '-'}）`
      run.portConflict = diag.portOwner
    }

    this.pruneMemoryRuns()
    this.emitRunUpdate(run)
    await this.logs.recordHistory(toPublicRun(run))
  }

  private async cleanupTempFiles(files: readonly string[]): Promise<void> {
    if (files.length === 0) return
    await Promise.all(files.map((file) => unlink(file).catch(() => undefined)))
  }

  // ---------------------------------------------------------------- 内部状态机与探测

  private handleLogBatch(run: InternalRun, chunks: readonly LogChunk[]): void {
    this.emit({ type: 'run:log', runId: run.id, chunks })
    if (!isActiveStatus(run.status) || run.prebuildActive) return

    const joined = chunks.map((c) => c.d).join('')
    let changed = false

    const url = extractLocalUrl(joined)
    if (url !== null && url !== run.url) {
      run.url = url
      changed = true
    }

    if (run.status === 'starting' && (url !== null || hasReadinessHint(joined))) {
      this.markRunning(run)
      changed = false // markRunning 已触发 emitRunUpdate
    } else if (changed) {
      this.emitRunUpdate(run)
    }
  }

  private markRunning(run: InternalRun): void {
    if (run.status !== 'starting') return
    if (run.readyGraceTimer !== null) {
      clearTimeout(run.readyGraceTimer)
      run.readyGraceTimer = null
    }
    run.status = 'running'
    run.readyAt = Date.now()
    this.emitRunUpdate(run)
  }

  private startServiceReadinessProbe(run: InternalRun): void {
    if (run.stopping || !isActiveStatus(run.status)) return
    // 1. 存活宽限定时器：兜底不监听端口的后台 Worker。
    run.readyGraceTimer = setTimeout(() => {
      run.readyGraceTimer = null
      if (run.status === 'starting') {
        this.markRunning(run)
      }
    }, this.readyGraceMs)
    run.readyGraceTimer.unref?.()

    // 2. 按需有限次数进程树端口探测（发现端口后立即停止，零常驻轮询）。
    let cancelled = false
    run.portProbeCancel = () => {
      cancelled = true
    }

    void (async () => {
      // 启动初期较密（400ms × 10 = 4s），之后降频（1500ms × 14 = 21s，照顾慢启动 Spring Boot），总计最多 25s。
      const delays = [
        400, 400, 400, 400, 400, 500, 500, 600, 800, 1000,
        1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500, 1500,
      ]
      for (const waitMs of delays) {
        if (cancelled || !isActiveStatus(run.status) || run.stopping || run.pid === null) return
        await Bun.sleep(waitMs)
        if (cancelled || !isActiveStatus(run.status) || run.stopping || run.pid === null) return

        const descendants = await this.supervisor.adapter.listDescendantPids(run.pid)
        if (descendants.length === 0) continue
        const portInfos = await this.supervisor.adapter.listListeningPorts(descendants)
        if (portInfos.length > 0) {
          const ports = [...new Set(portInfos.map((info) => info.port))].sort((a, b) => a - b)
          const portsChanged = ports.join(',') !== run.ports.join(',')
          run.ports = ports
          if (run.url === null && ports[0] !== undefined) {
            run.url = `http://localhost:${ports[0]}`
          }
          if (run.status === 'starting') {
            this.markRunning(run)
          } else if (portsChanged) {
            this.emitRunUpdate(run)
          }
          // 已经探测到真实监听端口，结束后台探测释放资源。
          return
        }
      }
    })()
  }

  private stopProbes(run: InternalRun): void {
    if (run.readyGraceTimer !== null) {
      clearTimeout(run.readyGraceTimer)
      run.readyGraceTimer = null
    }
    if (run.portProbeCancel !== null) {
      run.portProbeCancel()
      run.portProbeCancel = null
    }
  }

  private async waitForRunReady(run: InternalRun, timeoutMs: number): Promise<void> {
    if (run.status === 'running' || !isActiveStatus(run.status)) return
    await new Promise<void>((resolveWait) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        unsubscribe()
        resolveWait()
      }
      const unsubscribe = this.subscribe((event) => {
        if (event.type === 'run:updated' && event.run.id === run.id) {
          if (event.run.status === 'running' || !isActiveStatus(event.run.status)) {
            finish()
          }
        }
      })
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
    })
  }

  private emitRunUpdate(run: InternalRun): void {
    this.emit({ type: 'run:updated', run: toPublicRun(run) })
  }

  private pruneMemoryRuns(): void {
    const finished = [...this.runs.values()]
      .filter((run) => !isActiveStatus(run.status))
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    for (const old of finished.slice(MAX_FINISHED_IN_MEMORY)) {
      this.runs.delete(old.id)
    }
  }

  private rememberAdHocEnv(runId: string, env: Readonly<Record<string, string>>): void {
    this.adHocEnvCache.set(runId, { ...env })
    if (this.adHocEnvCache.size > 200) {
      const oldestKey = this.adHocEnvCache.keys().next().value
      if (oldestKey !== undefined) {
        this.adHocEnvCache.delete(oldestKey)
      }
    }
  }
}

/**
 * 精确检测项目源码与关键配置文件自给定时间戳后是否被修改（用于「只重启有改动的服务」）。
 *
 * @param project 项目描述
 * @param since 比较基准时间戳（毫秒）
 * @returns 若有更新返回 `true`
 */
export async function projectChangedSince(
  project: ProjectDescriptor,
  since: number,
): Promise<boolean> {
  let newest = 0
  let budget = 5000

  const walk = async (targetPath: string, depth: number): Promise<void> => {
    if (budget <= 0 || depth > 12) return
    const info = await stat(targetPath).catch(() => null)
    if (info === null) return
    budget -= 1
    if (info.isFile()) {
      if (info.mtimeMs > newest) newest = info.mtimeMs
      return
    }
    if (!info.isDirectory()) return
    const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (budget <= 0) return
      if (entry.name.startsWith('.') && !entry.name.startsWith('.env')) continue
      if (IGNORED_DIRECTORIES.has(entry.name)) continue
      await walk(join(targetPath, entry.name), depth + 1)
    }
  }

  const checkDirPatternFiles = async (dir: string, matcher: RegExp): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!matcher.test(entry.name)) continue
      await walk(join(dir, entry.name), 0)
    }
  }

  if (project.kind === 'java') {
    for (const rel of ['src', 'pom.xml', 'build.gradle', 'build.gradle.kts']) {
      await walk(join(project.path, rel), 0)
    }
    await checkDirPatternFiles(project.path, /^(?:application|bootstrap).*\.(?:ya?ml|properties)$/i)
    // 若开启从聚合根启动，一并监听聚合根的 pom.xml 与 bootstrap 配置文件。
    const aggDir = typeof project.meta.aggregatorDir === 'string' ? project.meta.aggregatorDir : null
    if (project.launchFrom === 'aggregator' && aggDir !== null) {
      await walk(join(aggDir, 'pom.xml'), 0)
      await checkDirPatternFiles(aggDir, /^bootstrap.*\.(?:ya?ml|properties)$/i)
    }
  } else {
    for (const rel of ['src', 'package.json']) {
      await walk(join(project.path, rel), 0)
    }
    await checkDirPatternFiles(
      project.path,
      /^(?:(?:vite|next|nuxt|astro|svelte)\.config\.[^/]+|tsconfig[^/]*\.json|\.env(?:\.[^/]+)?)$/i,
    )
  }

  return newest > since
}

function isActiveStatus(status: RunStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'stopping'
}

function matchesRunScope(run: { root: string; adHoc?: boolean }, root?: string, adHocOnly?: boolean): boolean {
  return (root === undefined || (run.root === root && run.adHoc !== true))
    && (adHocOnly !== true || run.adHoc === true)
}

function toPublicRun(run: InternalRun): RunSnapshot {
  let launchSpec: PersistedAdHocSpec | undefined
  if (run.adHoc && run.adHocSpec !== undefined) {
    const spec = run.adHocSpec
    const envKeys = spec.envKeys ?? []
    launchSpec = {
      ...(spec.command !== undefined ? { command: spec.command } : {}),
      ...(spec.argv !== undefined ? { argv: [...spec.argv] } : {}),
      ...(spec.envFile !== undefined ? { envFile: spec.envFile } : {}),
      ...(spec.toolVersions !== undefined && Object.keys(spec.toolVersions).length > 0
        ? { toolVersions: { ...spec.toolVersions } }
        : {}),
      ...(envKeys.length > 0 ? { envKeys } : {}),
    }
  }

  return {
    id: run.id,
    root: run.root,
    rootName: basename(run.root),
    projectId: run.projectId,
    projectName: run.projectName,
    kind: run.kind,
    group: run.group,
    taskId: run.taskId,
    taskLabel: run.taskLabel,
    taskMode: run.taskMode,
    command: run.command,
    cwd: run.cwd,
    status: run.status,
    pid: run.pid,
    pgid: run.pgid,
    ports: [...run.ports],
    url: run.url,
    startedAt: run.startedAt,
    readyAt: run.readyAt,
    endedAt: run.endedAt,
    exitCode: run.exitCode,
    signal: run.signal,
    stopping: run.stopping,
    error: run.error,
    errorSummary: run.errorSummary,
    errorKind: run.errorKind,
    portConflict: run.portConflict,
    leftover: run.leftover,
    logFile: run.logFile,
    persisted: false,
    ...(run.adHoc ? { adHoc: true } : {}),
    ...(launchSpec !== undefined ? { launchSpec } : {}),
  }
}

function buildAdHocServiceKey(name: string, cwd: string, command: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'service'
  const hash = createHash('sha256').update(`${cwd}\0${name}\0${command}`).digest('hex').slice(0, 10)
  return `adhoc:${slug}:${hash}`
}

function deriveAdHocName(command: string, argv: readonly string[], cwd: string): string {
  const tokens = argv.length > 0
    ? argv
    : command.trim().split(/\s+/).filter((t) => t.length > 0)
  const first = tokens[0]
  if (first === undefined) return basename(cwd) || 'service'
  const bin = basename(first).replace(/\.(exe|cmd|bat|sh)$/i, '')
  const second = tokens[1]
  if (second && !second.startsWith('-') && second.length <= 32) {
    const secondShort = second.includes('/') || second.includes('\\') ? basename(second) : second
    return `${bin} ${secondShort}`.slice(0, 60)
  }
  return (bin.length > 0 ? bin : basename(cwd) || 'service').slice(0, 60)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
