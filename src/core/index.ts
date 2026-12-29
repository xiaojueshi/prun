/**
 * Core 引擎统一组装入口（PrunCore）。
 *
 * 将 Supervisor、Store、MiseManager、WorkspaceScanner、LogManager、ServiceRunner
 * 与 Orchestrator 组装为一个低耦合、可测试的运行时实例。
 *
 * @module core
 */

import { ensurePrunDirectories, getPrunPaths, type PrunPaths } from '../shared/paths.ts'
import {
  ProcessSupervisor,
  createPlatformAdapter,
  type PlatformAdapter,
  type ReconcileReport,
} from '../supervisor/index.ts'
import { LogManager } from './logs.ts'
import { MiseManager } from './mise.ts'
import { Orchestrator } from './orchestrator.ts'
import { ServiceRunner } from './runner.ts'
import { RuntimeManager } from './runtime.ts'
import { WorkspaceScanner } from './scanner.ts'
import { PrunStore } from './store.ts'
import type {
  DaemonMode,
  ExecutableProbeResult,
  GlobalOverview,
  OrchestrationView,
  ProjectDescriptor,
  WorkspaceDefaults,
  WorkspaceRecord,
} from './types.ts'

export * from './env.ts'
export * from './logs.ts'
export * from './mise.ts'
export * from './orchestrator.ts'
export * from './runner.ts'
export * from './runtime.ts'
export * from './scanner.ts'
export * from './store.ts'
export * from './toolchains/index.ts'
export * from './types.ts'

/** 完整工作区 + 全局快照结构（供 Web UI 初始化与刷新）。 */
export interface FullStateSnapshot {
  readonly now: number
  readonly mode: DaemonMode
  readonly workspaces: readonly WorkspaceRecord[]
  readonly workspace: {
    readonly root: string
    readonly name: string
    readonly pinned: boolean
    readonly scannedAt: number
    readonly depth: number
    readonly defaults: WorkspaceDefaults
    readonly projects: readonly ProjectDescriptor[]
    readonly orchestrations: readonly OrchestrationView[]
  } | null
  readonly overview: GlobalOverview
  readonly toolchains: Record<string, ExecutableProbeResult>
}

/** 创建 {@link PrunCore} 的可选配置。 */
export interface PrunCoreOptions {
  readonly prunHome?: string
  readonly adapter?: PlatformAdapter
  readonly stopGraceMs?: number
  readonly readyGraceMs?: number
  /** 显式覆盖初始运行模式（省略时于启动阶段从 `~/.prun/config.json` 读取，默认 `standard`）。 */
  readonly initialMode?: DaemonMode
}

/**
 * `prun` 核心引擎聚合对象。
 */
export class PrunCore {
  readonly paths: PrunPaths
  readonly adapter: PlatformAdapter
  readonly supervisor: ProcessSupervisor
  readonly store: PrunStore
  readonly mise: MiseManager
  readonly runtime: RuntimeManager
  readonly scanner: WorkspaceScanner
  readonly logs: LogManager
  readonly runner: ServiceRunner
  readonly orchestrator: Orchestrator
  private mode: DaemonMode
  private readonly explicitInitialMode?: DaemonMode

  /**
   * 构造 `PrunCore` 引擎实例。
   *
   * @param options 路径与超时配置
   */
  constructor(options: PrunCoreOptions = {}) {
    this.explicitInitialMode = options.initialMode
    this.mode = options.initialMode ?? 'standard'
    this.paths = getPrunPaths(options.prunHome)
    this.adapter = options.adapter ?? createPlatformAdapter()
    this.supervisor = new ProcessSupervisor({
      ledgerFile: this.paths.activeRuns,
      auditLogFile: this.paths.auditLogFile,
      adapter: this.adapter,
    })
    this.store = new PrunStore(this.paths)
    this.mise = new MiseManager(this.adapter.platform)
    this.runtime = new RuntimeManager({
      configFile: this.paths.runtimes,
      mise: this.mise,
      platform: this.adapter.platform,
    })
    this.scanner = new WorkspaceScanner({
      store: this.store,
      mise: this.mise,
      runtime: this.runtime,
      platform: this.adapter,
    })
    this.logs = new LogManager(this.paths)
    this.runner = new ServiceRunner({
      supervisor: this.supervisor,
      store: this.store,
      scanner: this.scanner,
      mise: this.mise,
      runtime: this.runtime,
      logs: this.logs,
      tmpDir: this.paths.tmpDir,
      stopGraceMs: options.stopGraceMs,
      readyGraceMs: options.readyGraceMs,
    })
    this.orchestrator = new Orchestrator(this.store, this.runner)
  }

  /**
   * 获取当前守护进程生效模式（`standard` 或 `unattended`）。
   */
  getMode(): DaemonMode {
    return this.mode
  }

  /**
   * 切换守护进程运行模式，持久化至 `config.json` 并通过事件总线广播 `mode:updated`。
   *
   * @param next 目标模式
   * @returns 生效后的模式
   */
  async setMode(next: DaemonMode): Promise<DaemonMode> {
    const normalized: DaemonMode = next === 'unattended' ? 'unattended' : 'standard'
    this.mode = normalized
    await this.store.setDaemonMode(normalized)
    this.runner.emit({ type: 'mode:updated', mode: normalized })
    return normalized
  }

  /**
   * 初始化数据目录并执行启动自愈，把清扫掉的崩溃残留进程记入历史记录。
   *
   * @returns 自愈报告
   */
  async initAndReconcile(): Promise<ReconcileReport> {
    await ensurePrunDirectories(this.paths)
    if (this.explicitInitialMode !== undefined) {
      this.mode = this.explicitInitialMode
      await this.store.setDaemonMode(this.explicitInitialMode)
    } else {
      this.mode = await this.store.getDaemonMode()
    }
    const report = await this.supervisor.reconcileOnStartup()
    if (report.reapedCount > 0) {
      await this.runner.recordStartupReconcile(report)
    }
    return report
  }

  /**
   * 构造完整状态快照（工作区列表、当前工作区项目与编排、全局概览、工具链状态）。
   *
   * 无人值守模式（`unattended`）下跳过一切工作区注册表与项目目录扫描，仅返回托管服务运行态。
   *
   * @param options.root 可选目标工作区；省略时回落到首个已登记工作区
   * @param options.refresh 是否绕过扫描缓存
   * @param options.allowAuto 是否允许触发工作区编排自动启动（仅 Web UI 传 `true`）
   * @returns 完整状态快照
   */
  async buildState(options: {
    root?: string
    refresh?: boolean
    allowAuto?: boolean
  } = {}): Promise<FullStateSnapshot> {
    const overview = await this.runner.buildOverview()
    if (this.mode === 'unattended') {
      return {
        now: Date.now(),
        mode: 'unattended',
        workspaces: [],
        workspace: null,
        overview,
        toolchains: {},
      }
    }

    // 保持 GET /api/state 为纯只读操作，绝不隐式写入 workspaces.json（防止删除工作区后被刷新/竞态复活）。
    const workspaces = await this.store.listWorkspaces()
    const requestedRoot = options.root !== undefined && options.root.trim().length > 0
      ? options.root.trim()
      : undefined
    const targetRoot = requestedRoot ?? workspaces[0]?.root

    if (targetRoot === undefined) {
      return {
        now: Date.now(),
        mode: this.mode,
        workspaces,
        workspace: null,
        overview,
        toolchains: {},
      }
    }

    const scan = await this.scanner.scan(targetRoot, { refresh: options.refresh })
    if (options.allowAuto === true) {
      await this.orchestrator.maybeAutoStart(scan.root)
    }
    const projects = await this.runner.attachRunsToProjects(scan.root, scan.projects)
    const orchestrations = await this.orchestrator.describe(scan.root, scan)

    // 收集本工作区涉及到的命令探测结果摘要。
    const toolchains: Record<string, ExecutableProbeResult> = {}
    const commands = new Set<string>()
    for (const p of scan.projects) {
      if (p.kind === 'java') commands.add('java')
      for (const task of p.tasks) {
        if (task.argv[0] !== undefined) commands.add(task.argv[0])
      }
    }
    await Promise.all(
      [...commands].map(async (cmd) => {
        toolchains[cmd] = await this.mise.probeCommand(cmd, scan.root)
      }),
    )

    const wsInfo = workspaces.find((w) => w.root === scan.root)
    return {
      now: Date.now(),
      mode: this.mode,
      workspaces,
      workspace: {
        root: scan.root,
        name: wsInfo?.name ?? scan.root,
        pinned: wsInfo?.pinned === true,
        scannedAt: scan.scannedAt,
        depth: scan.depth,
        defaults: wsInfo?.defaults ?? {},
        projects,
        orchestrations,
      },
      overview: await this.runner.buildOverview(),
      toolchains,
    }
  }
}
