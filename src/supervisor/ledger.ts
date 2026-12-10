/**
 * 活跃托管进程账本（`active-runs.json`）。
 *
 * 每次启动或停止托管子进程时通过串行队列与原子重命名（tmp + rename）更新，
 * 保证并发启停不丢记录、异常断电/崩溃不留半截 JSON。
 *
 * @module supervisor/ledger
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 账本文件版本号。 */
const LEDGER_VERSION = 1

/** 单条活跃托管进程的持久化指纹记录。 */
export interface ActiveRunRecord {
  /** 运行实例唯一标识。 */
  readonly runId: string
  /** 主进程 PID。 */
  readonly pid: number
  /** 独立进程组 ID（POSIX 下等于 `pid`，Windows 下为 `null`）。 */
  readonly pgid: number | null
  /** 进程启动时间指纹，用于自愈时防止 PID 复用误杀。 */
  readonly processStartTime: string | null
  /** 所属工作区绝对路径。 */
  readonly root: string
  /** 所属项目 ID。 */
  readonly projectId: string
  /** 所属项目展示名。 */
  readonly projectName: string
  /** 执行的任务 ID。 */
  readonly taskId: string
  /** 子进程实际工作目录。 */
  readonly cwd: string
  /** 人类可读的启动命令。 */
  readonly command: string
  /** 启动时间戳（毫秒）。 */
  readonly startedAt: number
  /** 启动该子进程的 Daemon PID。 */
  readonly daemonPid: number
}

/** 落盘 JSON 结构。 */
interface LedgerFileShape {
  version: number
  updatedAt: number
  runs: ActiveRunRecord[]
}

/**
 * 活跃运行账本管理器。
 */
export class ActiveRunLedger {
  private readonly filePath: string
  /** 串行化全部写入操作，防止并发启停覆盖彼此的更新。 */
  private writeQueue: Promise<void> = Promise.resolve()

  /**
   * 创建账本管理器实例。
   *
   * @param filePath 账本文件绝对路径（通常为 `~/.prun/active-runs.json`）
   */
  constructor(filePath: string) {
    this.filePath = filePath
  }

  /**
   * 返回账本文件路径。
   *
   * @returns 文件绝对路径
   */
  get path(): string {
    return this.filePath
  }

  /**
   * 读取当前账本中的全部活跃进程记录。
   *
   * @returns 合法的记录数组；文件缺失或损坏时返回空数组
   */
  async list(): Promise<ActiveRunRecord[]> {
    try {
      const text = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(text) as Partial<LedgerFileShape>
      if (!Array.isArray(parsed?.runs)) return []
      return parsed.runs.filter(isActiveRunRecord)
    } catch {
      return []
    }
  }

  /**
   * 新增或更新一条活跃进程记录（原子落盘）。
   *
   * @param record 活跃运行记录
   * @returns 更新完成后兑现
   * @throws 当磁盘写入失败时抛出错误
   */
  async record(record: ActiveRunRecord): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.list()
      const next = current.filter((item) => item.runId !== record.runId)
      next.push(record)
      await this.writeAtomic(next)
    })
  }

  /**
   * 按 `runId` 移除一条记录（原子落盘）。
   *
   * @param runId 要移除的运行 ID
   * @returns 更新完成后兑现
   */
  async remove(runId: string): Promise<void> {
    await this.enqueue(async () => {
      const current = await this.list()
      const next = current.filter((item) => item.runId !== runId)
      if (next.length === current.length) return
      await this.writeAtomic(next)
    })
  }

  /**
   * 批量移除指定 `runId` 集合对应的记录。
   *
   * @param runIds 要移除的运行 ID 集合
   * @returns 更新完成后兑现
   */
  async removeMany(runIds: ReadonlySet<string>): Promise<void> {
    if (runIds.size === 0) return
    await this.enqueue(async () => {
      const current = await this.list()
      const next = current.filter((item) => !runIds.has(item.runId))
      if (next.length === current.length) return
      await this.writeAtomic(next)
    })
  }

  /**
   * 用给定集合原子替换整个账本内容。
   *
   * @param records 新记录列表
   * @returns 更新完成后兑现
   */
  async replaceAll(records: readonly ActiveRunRecord[]): Promise<void> {
    await this.enqueue(async () => {
      await this.writeAtomic([...records])
    })
  }

  /**
   * 清空全部账本记录。
   *
   * @returns 清空完成后兑现
   */
  async clear(): Promise<void> {
    await this.replaceAll([])
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const task = this.writeQueue.then(operation, operation)
    this.writeQueue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async writeAtomic(runs: ActiveRunRecord[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    const payload: LedgerFileShape = {
      version: LEDGER_VERSION,
      updatedAt: Date.now(),
      runs,
    }
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await rename(tempPath, this.filePath)
    } catch (error) {
      await unlink(tempPath).catch(() => undefined)
      throw error
    }
  }
}

/** 校验落盘记录结构是否合法。 */
function isActiveRunRecord(value: unknown): value is ActiveRunRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.runId === 'string'
    && record.runId.length > 0
    && typeof record.pid === 'number'
    && Number.isInteger(record.pid)
    && record.pid > 0
    && (record.pgid === null || (typeof record.pgid === 'number' && Number.isInteger(record.pgid)))
    && (record.processStartTime === null || typeof record.processStartTime === 'string')
    && typeof record.cwd === 'string'
    && typeof record.command === 'string'
}
