/**
 * 全局单实例守护进程锁（`daemon.lock`）。
 *
 * 通过操作系统级原子独占创建（`O_CREAT | O_EXCL`）防止多 Daemon 同时启动；
 * 结合进程存活与启动时间指纹校验，能够自动识别并安全接管崩溃后遗留的陈旧锁。
 *
 * @module supervisor/lock
 */

import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { PlatformAdapter } from './platform.ts'

/** 锁文件落盘元数据。 */
export interface DaemonLockInfo {
  /** 锁持有者唯一令牌，防止释放锁时误删新实例的锁。 */
  readonly token: string
  /** 锁持有者 PID。 */
  readonly pid: number
  /** 锁持有者进程启动时间指纹。 */
  readonly processStartTime: string | null
  /** 获取锁的时间戳（毫秒）。 */
  readonly startedAt: number
  /** 监听地址。 */
  readonly host: string
  /** 监听端口。 */
  readonly port: number
  /** `prun` 版本号。 */
  readonly version: string
}

/** 获取单实例锁的返回结果。 */
export type LockAcquireResult =
  | {
      readonly acquired: true
      readonly info: DaemonLockInfo
      readonly staleRecovered: boolean
      /** 释放当前持有的锁。 */
      release(): Promise<void>
    }
  | {
      readonly acquired: false
      readonly holder: DaemonLockInfo
    }

/** 获取锁时的可选上下文参数。 */
export interface AcquireLockOptions {
  /** Daemon 监听地址。 */
  readonly host?: string
  /** Daemon 监听端口。 */
  readonly port?: number
  /** `prun` 版本号。 */
  readonly version?: string
}

/**
 * 读取当前锁文件内容（若存在且可解析）。
 *
 * @param lockPath 锁文件绝对路径
 * @returns 锁元数据或 `null`
 */
export async function readDaemonLock(lockPath: string): Promise<DaemonLockInfo | null> {
  try {
    const text = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(text) as Partial<DaemonLockInfo>
    if (
      typeof parsed?.token === 'string'
      && typeof parsed.pid === 'number'
      && Number.isInteger(parsed.pid)
      && parsed.pid > 0
    ) {
      return {
        token: parsed.token,
        pid: parsed.pid,
        processStartTime: typeof parsed.processStartTime === 'string' ? parsed.processStartTime : null,
        startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
        host: typeof parsed.host === 'string' ? parsed.host : '127.0.0.1',
        port: typeof parsed.port === 'number' ? parsed.port : 4567,
        version: typeof parsed.version === 'string' ? parsed.version : '0.0.0',
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 检查现有锁文件的持有进程是否仍然存活且未被 PID 复用。
 *
 * @param info 已读取的锁元数据
 * @param adapter 平台进程适配器
 * @returns 若原锁持有者确实仍在运行返回 `true`，否则返回 `false`
 */
export async function isLockHolderAlive(
  info: DaemonLockInfo,
  adapter: PlatformAdapter,
): Promise<boolean> {
  if (info.pid === process.pid) return true
  const alive = await adapter.isPidAlive(info.pid)
  if (!alive) return false
  if (info.processStartTime !== null && info.processStartTime.length > 0) {
    const currentStart = await adapter.getProcessStartTime(info.pid)
    if (currentStart !== null && currentStart !== info.processStartTime) {
      // PID 已被系统复用到其他进程，原 Daemon 已不存在。
      return false
    }
  }
  return true
}

/**
 * 原子获取全局单实例守护进程锁。
 *
 * 若锁文件已存在但持有者已退出或 PID 已复用，自动清理陈旧锁并重新获取（最多尝试 3 次）。
 *
 * @param lockPath 锁文件绝对路径
 * @param adapter 平台进程适配器
 * @param options 可选监听与版本信息
 * @returns 获取结果：成功时附带 `release()` 释放函数，失败时返回当前存活持有者信息
 * @throws 当锁目录不可写或发生非 `EEXIST` 的底层 I/O 错误时抛出
 */
export async function acquireDaemonLock(
  lockPath: string,
  adapter: PlatformAdapter,
  options: AcquireLockOptions = {},
): Promise<LockAcquireResult> {
  await mkdir(dirname(lockPath), { recursive: true })
  const selfStartTime = await adapter.getProcessStartTime(process.pid)
  const info: DaemonLockInfo = {
    token: randomUUID(),
    pid: process.pid,
    processStartTime: selfStartTime,
    startedAt: Date.now(),
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 4567,
    version: options.version ?? '0.1.0',
  }

  let staleRecovered = false

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // `wx` 对应底层 O_CREAT | O_EXCL，保证多进程并发启动的互斥性。
      const handle = await open(lockPath, 'wx')
      try {
        await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`, 'utf8')
      } finally {
        await handle.close()
      }

      let released = false
      return {
        acquired: true,
        info,
        staleRecovered,
        async release(): Promise<void> {
          if (released) return
          released = true
          // 仅在锁文件仍属于自己时才删除，避免误删后来者的锁。
          const current = await readDaemonLock(lockPath)
          if (current !== null && current.token === info.token && current.pid === info.pid) {
            await unlink(lockPath).catch(() => undefined)
          }
        },
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error

      const existing = await readDaemonLock(lockPath)
      if (existing !== null && (await isLockHolderAlive(existing, adapter))) {
        return { acquired: false, holder: existing }
      }

      // 持有者已死或锁文件损坏：删除陈旧锁并重试。
      staleRecovered = true
      await unlink(lockPath).catch(() => undefined)
    }
  }

  // 重试耗尽后最后读一次当前持有者。
  const holder = await readDaemonLock(lockPath)
  if (holder !== null) {
    return { acquired: false, holder }
  }
  throw new Error(`无法获取守护进程单实例锁：${lockPath}`)
}
