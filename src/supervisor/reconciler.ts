/**
 * 启动自愈与孤儿进程清扫器（Reconciler）。
 *
 * 职责：
 * 1. Daemon 启动时校验 `active-runs.json` 账本指纹，自动清理上次异常崩溃残留的全部托管进程，
 *    同时扫描带 `__PRUN_RUN_ID` 标记的逃逸进程一并清扫，并写入审计日志（绝不自动重启服务）；
 * 2. 为 `prun cleanup` 提供独立的孤儿清扫与 `--dry-run` 预览能力，运行中 Daemon 的合法服务受白名单保护。
 *
 * @module supervisor/reconciler
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ActiveRunLedger, ActiveRunRecord } from './ledger.ts'
import type { PlatformAdapter, TerminateReport, TrackedProcessInfo } from './platform.ts'

/** 单条清扫结果项。 */
export interface ReconciledEntry {
  /** 运行实例 ID。 */
  readonly runId: string
  /** 来源：账本遗留记录，或未记账的逃逸进程扫描发现。 */
  readonly source: 'ledger' | 'env-scan'
  /** 主 PID。 */
  readonly pid: number
  /** 进程组 ID。 */
  readonly pgid: number | null
  /** 项目展示名（逃逸进程可能未知）。 */
  readonly projectName: string | null
  /** 项目 ID（若来自账本）。 */
  readonly projectId: string | null
  /** 工作区路径（若来自账本）。 */
  readonly root: string | null
  /** 命令摘要。 */
  readonly command: string
  /** 终止报告（`dryRun` 模式下为 `null`）。 */
  readonly terminate: TerminateReport | null
  /** 本条记录是否执行了实际终止动作（非 already-exited / skipped / dryRun）。 */
  readonly reaped: boolean
}

/** 一次自愈或清扫任务的汇总报告。 */
export interface ReconcileReport {
  /** 执行时间戳（毫秒）。 */
  readonly timestamp: number
  /** 触发原因：`startup-reconcile` 或 `manual-cleanup`。 */
  readonly reason: 'startup-reconcile' | 'manual-cleanup'
  /** 是否为预览模式（未实际发信号或修改账本）。 */
  readonly dryRun: boolean
  /** 从账本中扫描到的记录总数。 */
  readonly ledgerEntriesChecked: number
  /** 实际清扫终止的运行实例数（含逃逸进程）。 */
  readonly reapedCount: number
  /** 早已退出仅需销账的条目数。 */
  readonly alreadyExitedCount: number
  /** 因 PID 复用被安全跳过的条目数。 */
  readonly skippedPidReusedCount: number
  /** 清扫结束后仍未能退出的残留进程数。 */
  readonly failedCount: number
  /** 逐条明细。 */
  readonly entries: ReconciledEntry[]
}

/** 自愈/清扫执行参数。 */
export interface ReconcileOptions {
  /** 平台进程适配器。 */
  readonly adapter: PlatformAdapter
  /** 活跃运行账本。 */
  readonly ledger: ActiveRunLedger
  /** 审计日志落盘路径（`audit.jsonl`），为空时不落盘。 */
  readonly auditLogFile?: string
  /** 优雅退出宽限期（毫秒，自愈场景默认缩短为 2500ms 加快恢复）。 */
  readonly graceMs?: number
  /** 受保护的合法运行 ID 白名单（在线 `prun cleanup` 时跳过这些运行实例）。 */
  readonly excludeRunIds?: ReadonlySet<string>
  /** 是否仅预览不执行实际杀进程与销账。 */
  readonly dryRun?: boolean
  /** 审计原因标签。 */
  readonly reason?: 'startup-reconcile' | 'manual-cleanup'
}

/**
 * Daemon 启动自愈：核验账本与环境变量标记，清扫全部崩溃残留进程并落盘审计记录。
 *
 * @param options 自愈配置
 * @returns 自愈汇总报告
 */
export async function reconcileOnStartup(options: ReconcileOptions): Promise<ReconcileReport> {
  return runReconciliation({
    ...options,
    reason: options.reason ?? 'startup-reconcile',
    dryRun: options.dryRun ?? false,
  })
}

/**
 * 手动孤儿清扫（供 `prun cleanup` 调用），支持 `--dry-run` 预览与在线白名单保护。
 *
 * @param options 清扫配置
 * @returns 清扫汇总报告
 */
export async function cleanupOrphans(options: ReconcileOptions): Promise<ReconcileReport> {
  return runReconciliation({
    ...options,
    reason: options.reason ?? 'manual-cleanup',
    dryRun: options.dryRun ?? false,
  })
}

/** 核心清扫流程。 */
async function runReconciliation(
  options: ReconcileOptions & { reason: 'startup-reconcile' | 'manual-cleanup'; dryRun: boolean },
): Promise<ReconcileReport> {
  const { adapter, ledger, excludeRunIds, dryRun, reason } = options
  const graceMs = options.graceMs ?? 2500
  const ledgerRecords = await ledger.list()
  const entries: ReconciledEntry[] = []
  const handledRunIds = new Set<string>()
  const toRemoveFromLedger = new Set<string>()

  // 第一阶段：逐条核验并清理账本中的遗留运行记录。
  for (const record of ledgerRecords) {
    if (excludeRunIds?.has(record.runId) === true) continue
    handledRunIds.add(record.runId)

    if (dryRun) {
      const alive = await isRecordOrEscapedAlive(adapter, record)
      entries.push({
        runId: record.runId,
        source: 'ledger',
        pid: record.pid,
        pgid: record.pgid,
        projectName: record.projectName,
        projectId: record.projectId,
        root: record.root,
        command: record.command,
        terminate: null,
        reaped: alive,
      })
      continue
    }

    const report = await adapter.terminateTree(
      {
        runId: record.runId,
        pid: record.pid,
        pgid: record.pgid,
        processStartTime: record.processStartTime,
      },
      graceMs,
    )

    const reaped = report.method === 'graceful'
      || report.method === 'force-kill'
      || report.escapedPidsKilled.length > 0

    // 只要未残留存活进程，即可从活跃账本中销账。
    if (report.exited) {
      toRemoveFromLedger.add(record.runId)
    }

    entries.push({
      runId: record.runId,
      source: 'ledger',
      pid: record.pid,
      pgid: record.pgid,
      projectName: record.projectName,
      projectId: record.projectId,
      root: record.root,
      command: record.command,
      terminate: report,
      reaped,
    })
  }

  // 第二阶段：扫描未被账本覆盖但带有 `__PRUN_RUN_ID` 的孤儿/逃逸进程（按 runId 分组）。
  const tracked = await adapter.findProcessesByRunId()
  const untrackedByRunId = new Map<string, TrackedProcessInfo[]>()
  for (const proc of tracked) {
    if (excludeRunIds?.has(proc.runId) === true) continue
    if (handledRunIds.has(proc.runId)) continue
    const group = untrackedByRunId.get(proc.runId)
    if (group === undefined) untrackedByRunId.set(proc.runId, [proc])
    else group.push(proc)
  }

  for (const [runId, procs] of untrackedByRunId) {
    const primary = procs[0]
    if (primary === undefined) continue

    if (dryRun) {
      entries.push({
        runId,
        source: 'env-scan',
        pid: primary.pid,
        pgid: primary.pgid,
        projectName: null,
        projectId: null,
        root: null,
        command: primary.command,
        terminate: null,
        reaped: true,
      })
      continue
    }

    const report = await adapter.terminateTree(
      {
        runId,
        pid: primary.pid,
        pgid: primary.pgid,
        processStartTime: primary.processStartTime,
      },
      graceMs,
    )

    entries.push({
      runId,
      source: 'env-scan',
      pid: primary.pid,
      pgid: primary.pgid,
      projectName: null,
      projectId: null,
      root: null,
      command: primary.command,
      terminate: report,
      reaped: report.method === 'graceful' || report.method === 'force-kill' || report.escapedPidsKilled.length > 0,
    })
  }

  if (!dryRun && toRemoveFromLedger.size > 0) {
    await ledger.removeMany(toRemoveFromLedger)
  }

  let reapedCount = 0
  let alreadyExitedCount = 0
  let skippedPidReusedCount = 0
  let failedCount = 0
  for (const entry of entries) {
    if (entry.terminate === null) {
      if (entry.reaped) reapedCount += 1
      else alreadyExitedCount += 1
      continue
    }
    if (!entry.terminate.exited) {
      failedCount += 1
    } else if (entry.terminate.method === 'pid-reused-skipped') {
      skippedPidReusedCount += 1
    } else if (entry.reaped) {
      reapedCount += 1
    } else {
      alreadyExitedCount += 1
    }
  }

  const report: ReconcileReport = {
    timestamp: Date.now(),
    reason,
    dryRun,
    ledgerEntriesChecked: ledgerRecords.length,
    reapedCount,
    alreadyExitedCount,
    skippedPidReusedCount,
    failedCount,
    entries,
  }

  // 只要有账本条目或清扫动作，且非预览模式，即落盘审计记录。
  if (!dryRun && options.auditLogFile !== undefined && entries.length > 0) {
    await appendAuditRecord(options.auditLogFile, report)
  }

  return report
}

/** 预览模式下判断某条账本记录或其逃逸子进程是否仍存活。 */
async function isRecordOrEscapedAlive(
  adapter: PlatformAdapter,
  record: ActiveRunRecord,
): Promise<boolean> {
  if (await adapter.isPidAlive(record.pid)) {
    if (record.processStartTime === null) return true
    const currentStart = await adapter.getProcessStartTime(record.pid)
    if (currentStart === null || currentStart === record.processStartTime) return true
  }
  const escaped = await adapter.findProcessesByRunId(record.runId)
  return escaped.length > 0
}

/** 将一次自愈/清扫报告追加到 `audit.jsonl`。 */
async function appendAuditRecord(auditLogFile: string, report: ReconcileReport): Promise<void> {
  try {
    await mkdir(dirname(auditLogFile), { recursive: true })
    await appendFile(auditLogFile, `${JSON.stringify(report)}\n`, 'utf8')
  } catch {
    // 审计落盘失败不阻断自愈流程本身。
  }
}
