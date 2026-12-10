/**
 * Supervisor 统一入口：组合平台适配器、活跃账本、单实例锁与启动自愈器。
 *
 * 为上层 Core/Daemon 提供简洁的托管进程生命周期原语：
 * - 启动子进程并自动原子记入 `active-runs.json`；
 * - 进程自然退出或主动停止后自动从账本销账；
 * - Daemon 优雅退出时并行停止并等待全部活跃进程退出。
 *
 * @module supervisor
 */

import { ActiveRunLedger, type ActiveRunRecord } from './ledger.ts'
import {
  DEFAULT_STOP_GRACE_MS,
  type ManagedProcess,
  type ManagedSpawnOptions,
  type PlatformAdapter,
  type TerminateReport,
} from './platform.ts'
import { PosixPlatformAdapter } from './posix.ts'
import { reconcileOnStartup, type ReconcileReport } from './reconciler.ts'
import { WindowsPlatformAdapter } from './windows.ts'

export * from './ledger.ts'
export * from './lock.ts'
export * from './platform.ts'
export * from './posix.ts'
export * from './reconciler.ts'
export * from './windows.ts'

/**
 * 根据运行平台创建对应的 {@link PlatformAdapter} 实例。
 *
 * @param platform 可选目标平台，默认使用 `process.platform`
 * @returns 平台适配器实例
 */
export function createPlatformAdapter(platform: NodeJS.Platform = process.platform): PlatformAdapter {
  if (platform === 'win32') {
    return new WindowsPlatformAdapter()
  }
  return new PosixPlatformAdapter(platform)
}

/** 通过 {@link ProcessSupervisor} 拉起子进程时的完整描述。 */
export interface SupervisedSpawnOptions extends ManagedSpawnOptions {
  /** 所属工作区路径。 */
  readonly root: string
  /** 所属项目 ID。 */
  readonly projectId: string
  /** 所属项目展示名。 */
  readonly projectName: string
  /** 任务 ID。 */
  readonly taskId: string
  /** 展示用命令行文本。 */
  readonly command: string
}

/** `ProcessSupervisor` 构造选项。 */
export interface ProcessSupervisorOptions {
  /** 活跃账本文件路径。 */
  readonly ledgerFile: string
  /** 审计日志文件路径。 */
  readonly auditLogFile?: string
  /** 可选自定义平台适配器，默认按当前操作系统自动创建。 */
  readonly adapter?: PlatformAdapter
}

/**
 * 进程监督器：统一管理运行中的托管进程句柄与持久化账本一致性。
 */
export class ProcessSupervisor {
  readonly adapter: PlatformAdapter
  readonly ledger: ActiveRunLedger
  private readonly auditLogFile?: string
  private readonly active = new Map<string, ManagedProcess>()

  /**
   * 创建进程监督器。
   *
   * @param options 监督器配置
   */
  constructor(options: ProcessSupervisorOptions) {
    this.adapter = options.adapter ?? createPlatformAdapter()
    this.ledger = new ActiveRunLedger(options.ledgerFile)
    this.auditLogFile = options.auditLogFile
  }

  /**
   * 执行启动自愈，清扫上次异常崩溃残留的全部托管进程与逃逸进程。
   *
   * @param graceMs 优雅等待时间（毫秒）
   * @returns 自愈报告
   */
  async reconcileOnStartup(graceMs = 2500): Promise<ReconcileReport> {
    return reconcileOnStartup({
      adapter: this.adapter,
      ledger: this.ledger,
      auditLogFile: this.auditLogFile,
      graceMs,
      excludeRunIds: new Set(this.active.keys()),
    })
  }

  /**
   * 启动托管子进程并同步记录至活跃账本；进程退出时自动销账。
   *
   * @param options 启动与元数据选项
   * @returns 托管进程句柄
   * @throws 当子进程无法创建或账本写入失败时抛出错误
   */
  async spawn(options: SupervisedSpawnOptions): Promise<ManagedProcess> {
    const handle = await this.adapter.spawnManaged(options)
    this.active.set(handle.runId, handle)

    const record: ActiveRunRecord = {
      runId: handle.runId,
      pid: handle.pid,
      pgid: handle.pgid,
      processStartTime: handle.processStartTime,
      root: options.root,
      projectId: options.projectId,
      projectName: options.projectName,
      taskId: options.taskId,
      cwd: options.cwd,
      command: options.command,
      startedAt: Date.now(),
      daemonPid: process.pid,
    }

    try {
      await this.ledger.record(record)
    } catch (error) {
      // 记账失败时立即终止刚拉起的进程，防止脱离账本管理。
      this.active.delete(handle.runId)
      await handle.terminate(1000).catch(() => undefined)
      throw error
    }

    // 进程退出后自动移除内存映射并从账本销账。
    void handle.done.finally(() => {
      if (this.active.get(handle.runId) === handle) {
        this.active.delete(handle.runId)
      }
      void this.ledger.remove(handle.runId)
    })

    return handle
  }

  /**
   * 停止指定 `runId` 的托管进程并销账。
   *
   * @param runId 运行实例 ID
   * @param graceMs 优雅退出宽限期（毫秒）
   * @returns 终止报告；若未在内存中跟踪返回 `null`
   */
  async stop(runId: string, graceMs = DEFAULT_STOP_GRACE_MS): Promise<TerminateReport | null> {
    const handle = this.active.get(runId)
    if (handle === undefined) return null
    const report = await handle.terminate(graceMs)
    if (report.exited) {
      this.active.delete(runId)
      await this.ledger.remove(runId)
    }
    return report
  }

  /**
   * 获取当前由本监督器管理的活跃句柄列表。
   *
   * @returns 活跃句柄数组
   */
  listActive(): ManagedProcess[] {
    return [...this.active.values()]
  }

  /**
   * 返回当前受托管的 `runId` 集合。
   *
   * @returns `runId` 集合
   */
  activeRunIds(): Set<string> {
    return new Set(this.active.keys())
  }

  /**
   * 并行优雅终止并等待全部活跃托管进程退出（用于 Daemon 优雅关闭）。
   *
   * @param graceMs 每个进程的优雅宽限期（毫秒）
   * @returns 按 `runId` 映射的终止报告
   */
  async stopAll(graceMs = DEFAULT_STOP_GRACE_MS): Promise<Map<string, TerminateReport>> {
    const entries = [...this.active.entries()]
    const reports = new Map<string, TerminateReport>()
    await Promise.all(
      entries.map(async ([runId, handle]) => {
        const report = await handle.terminate(graceMs)
        reports.set(runId, report)
        if (report.exited) {
          this.active.delete(runId)
          await this.ledger.remove(runId)
        }
      }),
    )
    return reports
  }
}
