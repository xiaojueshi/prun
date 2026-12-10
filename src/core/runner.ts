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

import { randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { ManagedProcess, PortOwnerInfo } from '../supervisor/platform.ts'
import type { ProcessSupervisor, ReconcileReport } from '../supervisor/index.ts'
import { loadProjectEnvOverrides } from './env.ts'
import {
  DEFAULT_RING_BYTES_PER_STREAM,
  RunLogStream,
  diagnoseFailure,
  extractLocalUrl,
  hasReadinessHint,
  type LogManager,
} from './logs.ts'
import type { MiseManager } from './mise.ts'
import type { RuntimeManager } from './runtime.ts'
import { findProjectByQuery, type WorkspaceScanner } from './scanner.ts'
import type { PrunStore } from './store.ts'
import { IGNORED_DIRECTORIES } from './toolchains/types.ts'
import type {
  GlobalOverview,
  LogChunk,
  ProjectDescriptor,
  ProjectKind,
  PrunEvent,
  RunSnapshot,
  RunStatus,
  TaskMode,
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
}

/** 运行器构造选项。 */
export interface ServiceRunnerOptions {
  readonly supervisor: ProcessSupervisor
  readonly store: PrunStore
  readonly scanner: WorkspaceScanner
  readonly mise: MiseManager
  readonly runtime?: RuntimeManager
  readonly logs: LogManager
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
  logStream: RunLogStream | null
  portProbeCancel: (() => void) | null
  readyGraceTimer: ReturnType<typeof setTimeout> | null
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
  private readonly stopGraceMs: number
  private readonly readyGraceMs: number
  private readonly ringBytesPerStream: number

  private readonly runs = new Map<string, InternalRun>()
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
      (run) => isActiveStatus(run.status) && run.root === normalized && run.projectId === projectId,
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
   * 启动一个项目的指定任务（支持 350ms 瞬时失败捕获与可选 `waitReady` 等待）。
   *
   * @param options 启动参数
   * @returns 启动后的运行快照
   * @throws {@link RunnerError} 项目不存在、工具链缺失、可执行文件缺失或启动瞬时失败时抛出
   */
  async startProject(options: StartProjectOptions): Promise<RunSnapshot> {
    const root = resolve(options.root)
    await this.store.registerWorkspace(root)
    const scan = await this.scanner.scan(root, { refresh: true })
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
    const existing = [...this.runs.values()].find(
      (run) => isActiveStatus(run.status)
        && run.root === root
        && run.projectId === project.id
        && run.taskMode === task.mode,
    )
    if (existing !== undefined) {
      return toPublicRun(existing)
    }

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
      logStream: null,
      portProbeCancel: null,
      readyGraceTimer: null,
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
      const msg = errorMessage(error)
      run.endedAt = Date.now()
      run.status = 'failed'
      run.error = msg
      run.errorSummary = msg
      run.errorKind = 'spawn'
      await logStream.close()
      this.runs.delete(runId)
      throw new RunnerError(409, 'runtime-missing', msg)
    }

    const spawnEnv: Record<string, string> = {
      ...(runtimeEnv ?? {}),
      ...workspaceEnvOverrides,
      ...projectEnvOverrides,
    }
    const executable = this.mise.resolveExecutable(task.argv[0] ?? '', spawnEnv)
    if (executable === null) {
      const msg = `找不到可执行文件：${task.argv[0] ?? ''}`
      run.endedAt = Date.now()
      run.status = 'failed'
      run.error = msg
      run.errorSummary = msg
      run.errorKind = 'spawn'
      await logStream.close()
      this.runs.delete(runId)
      throw new RunnerError(
        409,
        'toolchain-missing',
        msg,
        { command: task.argv[0] },
      )
    }

    let handle: ManagedProcess
    try {
      handle = await this.supervisor.spawn({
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
    } catch (error) {
      const msg = errorMessage(error)
      run.endedAt = Date.now()
      run.status = 'failed'
      run.error = msg
      run.errorSummary = msg
      run.errorKind = 'spawn'
      await logStream.close()
      this.runs.delete(runId)
      throw new RunnerError(500, 'spawn-failed', `启动 ${project.name} 失败：${msg}`)
    }

    run.handle = handle
    run.pid = handle.pid
    run.pgid = handle.pgid
    this.emitRunUpdate(run)

    // 绑定退出收尾流程。
    const completion = handle.done.then(async (outcome) => {
      this.stopProbes(run)
      await logStream.close()

      run.endedAt = Date.now()
      run.exitCode = outcome.exitCode
      run.signal = outcome.signal
      if (outcome.error !== undefined) {
        run.error = outcome.error
      }
      run.status = run.stopping
        ? 'stopped'
        : outcome.exitCode === 0
          ? 'exited'
          : 'failed'

      const plainText = logStream.getBufferedPlainText()
      const detectedUrl = extractLocalUrl(plainText)
      if (detectedUrl !== null) run.url = detectedUrl

      if (run.status === 'failed') {
        const diag = await diagnoseFailure(plainText, this.supervisor.adapter)
        run.errorKind = diag.kind ?? (outcome.error ? 'spawn' : 'error')
        run.errorSummary = diag.summary ?? outcome.error ?? `进程异常退出（退出码 ${outcome.exitCode ?? '-'}）`
        run.portConflict = diag.portOwner
      }

      this.pruneMemoryRuns()
      this.emitRunUpdate(run)
      await this.logs.recordHistory(toPublicRun(run))
    })

    // 启动瞬间失败快速捕获（~350ms）。
    const earlyOutcome = await Promise.race([
      completion.then(() => 'exited' as const),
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
    if (!isActiveStatus(run.status)) {
      return toPublicRun(run)
    }

    run.stopping = true
    run.status = 'stopping'
    this.stopProbes(run)
    this.emitRunUpdate(run)

    const report = await this.supervisor.stop(runId, this.stopGraceMs)
    if (report !== null && !report.exited) {
      run.leftover = true
    }

    // 等待 done 回调完成状态收尾与历史落盘（带短超时防挂死）。
    if (run.handle !== null) {
      await Promise.race([run.handle.done, Bun.sleep(2000)])
    }
    this.emitRunUpdate(run)
    return toPublicRun(run)
  }

  /**
   * 停止指定工作区（或跨全部工作区）的所有活跃运行。
   *
   * @param root 工作区路径；传 `undefined` 时停止全部工作区
   * @returns 已停止的运行快照列表
   */
  async stopAll(root?: string): Promise<RunSnapshot[]> {
    const normalized = root === undefined ? undefined : resolve(root)
    const targets = [...this.runs.values()].filter(
      (run) => isActiveStatus(run.status) && (normalized === undefined || run.root === normalized),
    )
    return Promise.all(targets.map((run) => this.stopRun(run.id)))
  }

  /**
   * 重启单个运行实例：先彻底停止，再以相同工作区、项目与任务重新启动。
   *
   * @param runId 原运行 ID
   * @param options 可选 `waitReady` 等待选项
   * @returns 新运行实例快照
   * @throws {@link RunnerError} 原运行不存在或停止超时时抛出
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

    if (live !== undefined && isActiveStatus(live.status)) {
      const stopped = await this.stopRun(runId)
      if (isActiveStatus(stopped.status) || stopped.leftover) {
        throw new RunnerError(409, 'restart-timeout', `${existing.projectName} 未能在宽限期内完全退出，无法安全重启`)
      }
    }

    return this.startProject({
      root: existing.root,
      projectId: existing.projectId,
      taskId: existing.taskId,
      waitReady: options.waitReady,
      waitTimeoutSec: options.waitTimeoutSec,
    })
  }

  /**
   * 批量并发重启工作区或全局运行中的长驻服务（并发上限 4，支持「只重启有改动的服务」）。
   *
   * @param root 工作区路径；传 `undefined` 时跨全部工作区重启
   * @param options.changedOnly 为 `true` 时跳过源码与配置未改动的运行中服务
   * @returns `{ restarted, failed, skipped }`
   */
  async restartAll(
    root?: string,
    options: { changedOnly?: boolean } = {},
  ): Promise<{
    restarted: RunSnapshot[]
    failed: Array<{ runId: string; projectName: string; message: string }>
    skipped: Array<{ runId: string; projectName: string }>
  }> {
    const normalized = root === undefined ? undefined : resolve(root)
    const targets = [...this.runs.values()].filter(
      (run) => isActiveStatus(run.status)
        && run.taskMode === 'service'
        && (normalized === undefined || run.root === normalized),
    )

    const skipped: Array<{ runId: string; projectName: string }> = []
    let queue = targets

    if (options.changedOnly === true) {
      const scans = new Map<string, Awaited<ReturnType<WorkspaceScanner['scan']>>>()
      queue = []
      for (const run of targets) {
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
   */
  async shutdownAll(): Promise<void> {
    const active = [...this.runs.values()].filter((run) => isActiveStatus(run.status))
    for (const run of active) {
      run.stopping = true
      run.status = 'stopping'
      this.stopProbes(run)
    }
    await this.supervisor.stopAll(this.stopGraceMs)
    await Promise.all(active.map((run) => run.logStream?.close().catch(() => undefined)))
  }

  // ---------------------------------------------------------------- 内部状态机与探测

  private handleLogBatch(run: InternalRun, chunks: readonly LogChunk[]): void {
    this.emit({ type: 'run:log', runId: run.id, chunks })
    if (!isActiveStatus(run.status)) return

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

function toPublicRun(run: InternalRun): RunSnapshot {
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
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
