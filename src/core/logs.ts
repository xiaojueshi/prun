/**
 * 结构化日志流引擎、环形缓冲、异步落盘、历史记录与失败诊断（含端口冲突归因）。
 *
 * 遵循 ADR-0003：
 * - 运行中每个流（`stdout` / `stderr`）在内存中保留定长环形缓冲（默认 256 KiB/流）；
 * - 实时输出按 ~80ms 合帧节流推送给订阅者（SSE），防止刷屏拖垮 CPU；
 * - 完整日志以紧凑 NDJSON（`.log.jsonl`，每行 `{ t, s, d }`）异步流式落盘，
 *   保留 ANSI 着色、流来源与时间戳；
 * - 执行磁盘安全配额：单次运行上限 50 MiB，历史最多 200 条且日志总目录上限 500 MiB 自动淘汰最旧文件。
 *
 * @module core/logs
 */

import { appendFile, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PrunPaths } from '../shared/paths.ts'
import type { PlatformAdapter } from '../supervisor/platform.ts'
import type { FailureDiagnosis, LogChunk, RunSnapshot } from './types.ts'

/** 每个输出流默认内存环形缓冲上限（256 KiB）。 */
export const DEFAULT_RING_BYTES_PER_STREAM = 256 * 1024
/** 单次运行日志落盘上限（50 MiB）。 */
export const DEFAULT_MAX_LOG_FILE_BYTES = 50 * 1024 * 1024
/** 日志目录总容量上限（500 MiB）。 */
export const DEFAULT_MAX_LOGS_TOTAL_BYTES = 500 * 1024 * 1024
/** 最多保留的历史运行条目数。 */
export const DEFAULT_MAX_HISTORY_ENTRIES = 200
/** 实时日志合帧节流窗口（毫秒）。 */
export const LOG_COALESCE_MS = 80

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

/**
 * 去除字符串中的 ANSI 终端控制序列。
 *
 * @param text 原始输出文本
 * @returns 纯文本字符串
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, '')
}

/**
 * 从日志文本中提取最后一个本地服务 URL（将 `0.0.0.0` 规范化为 `localhost`）。
 *
 * @param text 原始或去色文本
 * @returns URL 字符串或 `null`
 */
export function extractLocalUrl(text: string): string | null {
  const clean = stripAnsi(text)
  const matches = [...clean.matchAll(/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d{2,5})?(?:\/[^\s'"`<>]*)?/g)]
  if (matches.length === 0) return null
  const raw = matches[matches.length - 1]![0].replace(/[.,;:)\]}]+$/, '')
  return raw.replace('0.0.0.0', 'localhost').slice(0, 300)
}

/**
 * 从日志文本中检测常见开发框架（Spring Boot / Vite / Next / Nuxt 等）的就绪信号。
 *
 * @param text 新增日志片段
 * @returns 是否命中就绪信号
 */
export function hasReadinessHint(text: string): boolean {
  const clean = stripAnsi(text)
  return /Started\s+\S+\s+in\s+[\d.]+\s+seconds/i.test(clean)
    || /Tomcat started on port/i.test(clean)
    || /Netty started on port/i.test(clean)
    || /Undertow started on port/i.test(clean)
    || /\bLocal:\s+https?:\/\//i.test(clean)
    || /\bready\s+in\s+\d+\s*m?s\b/i.test(clean)
    || /\bListening on\b/i.test(clean)
}

/**
 * 从运行输出中提炼失败原因；若为端口冲突则异步查询端口占用进程做精准归因。
 *
 * @param text 合并后的运行输出
 * @param adapter 可选平台适配器（传入时自动探测端口占用进程）
 * @returns 结构化失败诊断信息
 */
export async function diagnoseFailure(
  text: string,
  adapter?: PlatformAdapter,
): Promise<FailureDiagnosis> {
  const clean = stripAnsi(text)
  const portMatch = /Port (\d+) was already in use|Web server failed to start\.\s*Port (\d+)|EADDRINUSE[^\n]*?(?::|port\s+)(\d{2,5})|Address already in use[^\n]*?(?::|port\s+)(\d{2,5})|Port (\d{2,5}) is already in use/i.exec(clean)
  if (portMatch !== null) {
    const portNum = Number(portMatch[1] ?? portMatch[2] ?? portMatch[3] ?? portMatch[4] ?? portMatch[5])
    if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
      const owner = adapter !== undefined ? await adapter.findPortOwner(portNum).catch(() => null) : null
      const ownerDesc = owner !== null
        ? `（占用进程：${owner.command || 'unknown'} PID=${owner.pid}${owner.runId ? `，由 prun 托管 runId=${owner.runId}` : ''}）`
        : ''
      return {
        kind: 'port',
        summary: `端口 ${portNum} 已被占用${ownerDesc}`,
        port: portNum,
        portOwner: owner,
      }
    }
  }

  if (/Address already in use|EADDRINUSE/i.test(clean)) {
    return {
      kind: 'port',
      summary: '服务监听端口已被其他进程占用',
      port: null,
      portOwner: null,
    }
  }

  const lines = clean.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
  const first = lines.find((line) => /APPLICATION FAILED TO START|BUILD FAILURE|Caused by:/.test(line))
    ?? lines.find((line) => /\bERROR\b/.test(line))
    ?? lines.find((line) => /Exception|Error\b/.test(line))

  return {
    kind: first === undefined ? null : 'error',
    summary: first === undefined ? null : first.slice(0, 240),
    port: null,
    portOwner: null,
  }
}

/** 单个运行实例的实时日志流控制器（环形缓冲 + ~80ms 合帧 + 异步 NDJSON 落盘）。 */
export class RunLogStream {
  readonly runId: string
  readonly logFile: string
  private readonly maxBytesPerStream: number
  private readonly maxFileBytes: number
  private readonly onFlushedBatch?: (chunks: readonly LogChunk[]) => void

  private readonly chunks: LogChunk[] = []
  private stdoutBytes = 0
  private stderrBytes = 0
  private totalWrittenBytes = 0
  private fileTruncated = false
  private closed = false

  private readonly pendingEmit: LogChunk[] = []
  private emitTimer: ReturnType<typeof setTimeout> | null = null

  private readonly pendingDiskLines: string[] = []
  private diskWriting = false
  private diskFlushResolvers: Array<() => void> = []

  private readonly stdoutDecoder = new TextDecoder('utf-8', { fatal: false })
  private readonly stderrDecoder = new TextDecoder('utf-8', { fatal: false })

  /**
   * 创建单个运行实例的日志流控制器。
   *
   * @param options 控制器配置
   */
  constructor(options: {
    readonly runId: string
    readonly logFile: string
    readonly maxBytesPerStream?: number
    readonly maxFileBytes?: number
    readonly onFlushedBatch?: (chunks: readonly LogChunk[]) => void
  }) {
    this.runId = options.runId
    this.logFile = options.logFile
    this.maxBytesPerStream = options.maxBytesPerStream ?? DEFAULT_RING_BYTES_PER_STREAM
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_LOG_FILE_BYTES
    this.onFlushedBatch = options.onFlushedBatch
  }

  /**
   * 写入一段原始字节流（自动 UTF-8 流式解码，进入环形缓冲、节流推送队列与异步落盘队列）。
   *
   * @param stream 输出流标识：`o` = stdout，`e` = stderr
   * @param raw 原始字节块
   */
  pushBytes(stream: 'o' | 'e', raw: Uint8Array): void {
    if (raw.byteLength === 0) return
    const decoder = stream === 'o' ? this.stdoutDecoder : this.stderrDecoder
    const text = decoder.decode(raw, { stream: true })
    if (text.length === 0) return
    this.pushText(stream, text)
  }

  /**
   * 写入一段文本日志块。
   *
   * @param stream 输出流标识：`o` = stdout，`e` = stderr
   * @param text 原始含 ANSI 文本
   * @param timestamp 可选毫秒时间戳，默认 `Date.now()`
   */
  pushText(stream: 'o' | 'e', text: string, timestamp = Date.now()): void {
    if (text.length === 0) return
    const chunk: LogChunk = { t: timestamp, s: stream, d: text }
    const byteLen = Buffer.byteLength(text, 'utf8')

    // 1. 写入定长环形缓冲（按流分别控制字节上限）。
    this.chunks.push(chunk)
    if (stream === 'o') this.stdoutBytes += byteLen
    else this.stderrBytes += byteLen
    this.evictRingIfNeeded()

    // 2. 进入 ~80ms 合帧节流推送队列。
    if (this.onFlushedBatch !== undefined) {
      this.pendingEmit.push(chunk)
      if (this.emitTimer === null) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null
          this.flushEmitQueue()
        }, LOG_COALESCE_MS)
        this.emitTimer.unref?.()
      }
    }

    // 3. 进入异步流式落盘队列（遵守单文件大小配额）。
    if (!this.fileTruncated) {
      const line = `${JSON.stringify(chunk)}\n`
      const lineBytes = Buffer.byteLength(line, 'utf8')
      if (this.totalWrittenBytes + lineBytes > this.maxFileBytes) {
        this.fileTruncated = true
        const notice: LogChunk = {
          t: Date.now(),
          s: 'e',
          d: `\n[prun] 日志文件已达到单次运行上限（${Math.round(this.maxFileBytes / 1024 / 1024)} MiB），后续输出仅保留在内存环形缓冲中。\n`,
        }
        this.pendingDiskLines.push(`${JSON.stringify(notice)}\n`)
      } else {
        this.totalWrittenBytes += lineBytes
        this.pendingDiskLines.push(line)
      }
      this.scheduleDiskDrain()
    }
  }

  /**
   * 返回当前内存环形缓冲中的所有结构化日志块副本。
   *
   * @returns 结构化日志块数组
   */
  getBufferedChunks(): LogChunk[] {
    return [...this.chunks]
  }

  /**
   * 返回当前内存环形缓冲合并后的纯文本（供失败诊断与快速摘要）。
   *
   * @returns 去色后的纯文本
   */
  getBufferedPlainText(): string {
    return stripAnsi(this.chunks.map((c) => c.d).join(''))
  }

  /**
   * 结束日志流：冲刷剩余解码字节、立即发出节流队列并等待全部异步落盘完成。
   *
   * @returns 所有挂起数据落盘完成后兑现
   */
  async close(): Promise<void> {
    if (this.closed) {
      await this.waitForDiskDrain()
      return
    }
    this.closed = true

    const tailOut = this.stdoutDecoder.decode()
    if (tailOut.length > 0) this.pushText('o', tailOut)
    const tailErr = this.stderrDecoder.decode()
    if (tailErr.length > 0) this.pushText('e', tailErr)

    if (this.emitTimer !== null) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    this.flushEmitQueue()
    await this.waitForDiskDrain()
  }

  private evictRingIfNeeded(): void {
    while (this.chunks.length > 0 && (this.stdoutBytes > this.maxBytesPerStream || this.stderrBytes > this.maxBytesPerStream)) {
      // 优先淘汰已超限流中最旧的一块。
      const targetStream: 'o' | 'e' = this.stdoutBytes > this.maxBytesPerStream ? 'o' : 'e'
      const idx = this.chunks.findIndex((c) => c.s === targetStream)
      if (idx === -1) break
      const removed = this.chunks.splice(idx, 1)[0]!
      const bytes = Buffer.byteLength(removed.d, 'utf8')
      if (targetStream === 'o') this.stdoutBytes = Math.max(0, this.stdoutBytes - bytes)
      else this.stderrBytes = Math.max(0, this.stderrBytes - bytes)
    }
  }

  private flushEmitQueue(): void {
    if (this.pendingEmit.length === 0 || this.onFlushedBatch === undefined) return
    // 合并相邻同流小块以减少 JSON 体积。
    const merged: LogChunk[] = []
    for (const chunk of this.pendingEmit.splice(0, this.pendingEmit.length)) {
      const prev = merged[merged.length - 1]
      if (prev !== undefined && prev.s === chunk.s && chunk.t - prev.t <= LOG_COALESCE_MS) {
        merged[merged.length - 1] = { t: prev.t, s: prev.s, d: prev.d + chunk.d }
      } else {
        merged.push(chunk)
      }
    }
    this.onFlushedBatch(merged)
  }

  private scheduleDiskDrain(): void {
    if (this.diskWriting) return
    this.diskWriting = true
    void this.drainDiskLoop()
  }

  private async drainDiskLoop(): Promise<void> {
    try {
      await mkdir(join(this.logFile, '..'), { recursive: true })
      while (this.pendingDiskLines.length > 0) {
        const batch = this.pendingDiskLines.splice(0, this.pendingDiskLines.length).join('')
        await appendFile(this.logFile, batch, 'utf8')
      }
    } catch {
      // 磁盘写满或权限异常时不阻塞服务运行。
    } finally {
      this.diskWriting = false
      if (this.pendingDiskLines.length > 0) {
        this.scheduleDiskDrain()
      } else {
        const resolvers = this.diskFlushResolvers.splice(0, this.diskFlushResolvers.length)
        for (const resolve of resolvers) resolve()
      }
    }
  }

  private waitForDiskDrain(): Promise<void> {
    if (!this.diskWriting && this.pendingDiskLines.length === 0) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.diskFlushResolvers.push(resolve)
    })
  }
}

/**
 * 日志文件与 `history.jsonl` 持久化管理器（含磁盘配额与淘汰策略）。
 */
export class LogManager {
  private readonly paths: PrunPaths
  private readonly maxHistoryEntries: number
  private readonly maxTotalBytes: number
  private historyCache: RunSnapshot[] | null = null
  private appendsSinceCompact = 0
  private writeQueue: Promise<void> = Promise.resolve()

  /**
   * 创建日志与历史管理器。
   *
   * @param paths `prun` 路径集合
   * @param options 可选配额覆盖
   */
  constructor(
    paths: PrunPaths,
    options: { maxHistoryEntries?: number; maxTotalBytes?: number } = {},
  ) {
    this.paths = paths
    this.maxHistoryEntries = options.maxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_LOGS_TOTAL_BYTES
  }

  /**
   * 为一次新运行分配规范的 `.log.jsonl` 文件路径。
   *
   * @param runId 运行 ID
   * @param projectName 项目名称
   * @param startedAt 启动毫秒时间戳
   * @returns 日志文件绝对路径
   */
  allocateLogFile(runId: string, projectName: string, startedAt: number): string {
    return join(
      this.paths.logsDir,
      `${stampOf(startedAt)}-${safeSegment(projectName)}-${runId.slice(0, 8)}.log.jsonl`,
    )
  }

  /**
   * 加载持久化历史运行记录（按结束时间倒序，最多保留配额条数）。
   *
   * @returns 历史运行快照数组
   */
  async loadHistory(): Promise<RunSnapshot[]> {
    if (this.historyCache !== null) return [...this.historyCache]
    const loaded: RunSnapshot[] = []
    try {
      const text = await readFile(this.paths.historyFile, 'utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        try {
          const parsed = JSON.parse(trimmed) as RunSnapshot
          if (parsed !== null && typeof parsed === 'object' && typeof parsed.id === 'string') {
            loaded.push({ ...parsed, persisted: true })
          }
        } catch {
          // 单行损坏不影响其余历史记录。
        }
      }
    } catch {
      // 首次运行时文件尚不存在。
    }

    // 去重（保留最新）并按结束/开始时间倒序。
    const dedup = new Map<string, RunSnapshot>()
    for (const item of loaded) {
      dedup.set(item.id, item)
    }
    this.historyCache = [...dedup.values()]
      .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
      .slice(0, this.maxHistoryEntries)
    return [...this.historyCache]
  }

  /**
   * 将一次已结束运行的元数据追加写入 `history.jsonl`，并在后台执行配额淘汰。
   *
   * @param snapshot 已结束运行快照
   */
  async recordHistory(snapshot: RunSnapshot): Promise<void> {
    const persistedEntry: RunSnapshot = { ...snapshot, persisted: true }
    await this.enqueue(async () => {
      const list = await this.loadHistory()
      const next = [persistedEntry, ...list.filter((item) => item.id !== persistedEntry.id)]
        .slice(0, this.maxHistoryEntries)
      this.historyCache = next

      await mkdir(this.paths.logsDir, { recursive: true })
      this.appendsSinceCompact += 1
      if (this.appendsSinceCompact >= 40) {
        this.appendsSinceCompact = 0
        const body = next.map((item) => JSON.stringify(item)).join('\n')
        await writeFile(this.paths.historyFile, body.length > 0 ? `${body}\n` : '', 'utf8')
      } else {
        await appendFile(this.paths.historyFile, `${JSON.stringify(persistedEntry)}\n`, 'utf8')
      }

      await this.enforceRetentionQuota(next)
    })
  }

  /**
   * 读取落盘的 `.log.jsonl` 结构化日志块（支持 Web UI 历史回放着色与流过滤）。
   *
   * @param logFile 日志文件绝对路径
   * @param maxChunks 可选返回最大尾部块数（默认 10000）
   * @returns 结构化日志块数组
   */
  async readStructuredLog(logFile: string, maxChunks = 10_000): Promise<LogChunk[]> {
    try {
      const text = await readFile(logFile, 'utf8')
      const lines = text.split('\n')
      const start = Math.max(0, lines.length - maxChunks)
      const chunks: LogChunk[] = []
      for (let i = start; i < lines.length; i += 1) {
        const line = lines[i]?.trim()
        if (line === undefined || line.length === 0) continue
        try {
          const parsed = JSON.parse(line) as Partial<LogChunk>
          if (typeof parsed.d === 'string' && (parsed.s === 'o' || parsed.s === 'e')) {
            chunks.push({
              t: typeof parsed.t === 'number' ? parsed.t : 0,
              s: parsed.s,
              d: parsed.d,
            })
          }
        } catch {
          // 跳过截断行。
        }
      }
      return chunks
    } catch {
      return []
    }
  }

  /**
   * 将结构化日志块格式化为纯文本尾部（供 CLI、MCP 与“下载纯文本”导出使用）。
   *
   * @param chunks 结构化日志块数组
   * @param options.tailLines 可选仅返回最后 N 行
   * @param options.stripColors 是否剥离 ANSI 转义序列（默认 `true`）
   * @returns 纯文本日志字符串
   */
  formatChunksAsText(
    chunks: readonly LogChunk[],
    options: { tailLines?: number; stripColors?: boolean } = {},
  ): string {
    const raw = chunks.map((chunk) => chunk.d).join('')
    const text = options.stripColors === false ? raw : stripAnsi(raw)
    if (options.tailLines !== undefined && options.tailLines > 0) {
      return text.split('\n').slice(-options.tailLines).join('\n')
    }
    return text
  }

  private async enforceRetentionQuota(keptHistory: readonly RunSnapshot[]): Promise<void> {
    try {
      const keptFiles = new Set(
        keptHistory.map((item) => item.logFile).filter((f): f is string => typeof f === 'string' && f.length > 0),
      )
      const names = await readdir(this.paths.logsDir)
      const logFiles: Array<{ path: string; size: number; mtimeMs: number; inHistory: boolean }> = []
      let totalSize = 0

      for (const name of names) {
        if (!name.endsWith('.log.jsonl')) continue
        const fullPath = join(this.paths.logsDir, name)
        const info = await stat(fullPath).catch(() => null)
        if (info === null || !info.isFile()) continue
        totalSize += info.size
        logFiles.push({
          path: fullPath,
          size: info.size,
          mtimeMs: info.mtimeMs,
          inHistory: keptFiles.has(fullPath),
        })
      }

      // 优先清理已被历史淘汰且超过 1 小时的陈旧日志，再按最旧时间淘汰直到总容量回到配额内。
      logFiles.sort((a, b) => Number(a.inHistory) - Number(b.inHistory) || a.mtimeMs - b.mtimeMs)

      for (const file of logFiles) {
        if (totalSize <= this.maxTotalBytes && logFiles.length <= this.maxHistoryEntries * 2) break
        if (!file.inHistory || totalSize > this.maxTotalBytes) {
          await unlink(file.path).catch(() => undefined)
          totalSize -= file.size
        }
      }
    } catch {
      // 配额清理失败不影响主流程。
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(operation, operation)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

function stampOf(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function safeSegment(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return (cleaned.length === 0 ? 'run' : cleaned).slice(0, 40)
}
