/**
 * POSIX（macOS / Linux）进程管理与端口归因深度实现。
 *
 * 核心防幽灵机制：
 * 1. 所有托管进程通过 `detached: true` 启动为独立进程组首进程（`pgid === pid`），
 *    并注入环境变量 `__PRUN_RUN_ID=<runId>`；
 * 2. 停止或崩溃自愈时先校验进程启动时间指纹（`ps -o lstart=`）防止 PID 复用误杀；
 * 3. 按 `SIGTERM(-pgid)` → 宽限期轮询 → `SIGKILL(-pgid)` → 扫描并清扫带相同
 *    `__PRUN_RUN_ID` 的逃逸子进程（含调用 `setsid()` 脱离原进程组的进程）四步彻底收尾；
 * 4. 端口归因在 macOS 使用 `lsof`，Linux 优先 `ss` 并回落 `lsof`。
 *
 * @module supervisor/posix
 */

import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import {
  DEFAULT_STOP_GRACE_MS,
  PRUN_RUN_ID_ENV,
  type ManagedProcess,
  type ManagedSpawnOptions,
  type PlatformAdapter,
  type PlatformCapabilities,
  type PortOwnerInfo,
  type ProcessExitResult,
  type TerminateReport,
  type TerminateTarget,
  type TrackedProcessInfo,
} from './platform.ts'

/** 宽限期与强杀确认阶段的轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 80
/** `SIGKILL` 后等待内核回收进程的最大确认时长（毫秒）。 */
const FORCE_KILL_CONFIRM_MS = 1500
/** 环境变量值合法格式，用于安全提取 `__PRUN_RUN_ID`。 */
const RUN_ID_ENV_PATTERN = new RegExp(`(?:^|\\s)${PRUN_RUN_ID_ENV}=([A-Za-z0-9._-]{1,128})(?=\\s|$)`)

/** `ps -o pid=,ppid=,pgid=,lstart=,command=` 单行解析结果。 */
interface PsEntry {
  pid: number
  ppid: number
  pgid: number
  lstart: string
  command: string
}

/**
 * POSIX 平台进程适配器实现（适用于 macOS 与 Linux）。
 */
export class PosixPlatformAdapter implements PlatformAdapter {
  readonly platform: NodeJS.Platform

  /**
   * 创建 POSIX 适配器实例。
   *
   * @param platform 平台标识（默认 `process.platform`）
   */
  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform
  }

  /**
   * 以独立进程组方式启动托管子进程，并注入 `__PRUN_RUN_ID`。
   *
   * @param options 启动参数
   * @returns 托管进程句柄
   * @throws 当 `argv` 为空或进程创建失败（无 PID）时抛出错误
   */
  async spawnManaged(options: ManagedSpawnOptions): Promise<ManagedProcess> {
    if (options.argv.length === 0 || options.argv[0] === undefined || options.argv[0].length === 0) {
      throw new Error('启动命令 argv 不能为空')
    }

    const mergedEnv: Record<string, string | undefined> = {
      ...process.env,
      ...options.env,
      [PRUN_RUN_ID_ENV]: options.runId,
    }

    const child = spawn(options.argv[0], [...options.argv.slice(1)], {
      cwd: options.cwd,
      env: mergedEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    // 绑定 stdout / stderr 流监听，确保数据尽早消费不阻塞管道缓冲区。
    if (child.stdout !== null && options.onStdout !== undefined) {
      const onStdout = options.onStdout
      child.stdout.on('data', (chunk: Buffer | string) => {
        onStdout(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk))
      })
    } else if (child.stdout !== null) {
      child.stdout.resume()
    }

    if (child.stderr !== null && options.onStderr !== undefined) {
      const onStderr = options.onStderr
      child.stderr.on('data', (chunk: Buffer | string) => {
        onStderr(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk))
      })
    } else if (child.stderr !== null) {
      child.stderr.resume()
    }

    let settled = false
    let resolveDone!: (result: ProcessExitResult) => void
    const done = new Promise<ProcessExitResult>((resolvePromise) => {
      resolveDone = resolvePromise
    })

    const settle = (result: ProcessExitResult): void => {
      if (settled) return
      settled = true
      resolveDone(result)
    }

    // 等待内核完成 spawn 或立即失败（如 ENOENT / EACCES）。
    const spawnOutcome = await new Promise<{ ok: true; pid: number } | { ok: false; error: Error }>((resolveSpawn) => {
      let resolved = false
      const finish = (outcome: { ok: true; pid: number } | { ok: false; error: Error }): void => {
        if (resolved) return
        resolved = true
        resolveSpawn(outcome)
      }

      child.once('spawn', () => {
        if (typeof child.pid === 'number' && child.pid > 0) {
          finish({ ok: true, pid: child.pid })
        } else {
          finish({ ok: false, error: new Error('子进程已创建但未返回有效 PID') })
        }
      })

      child.once('error', (error: Error) => {
        settle({ exitCode: null, signal: null, error: error.message })
        finish({ ok: false, error })
      })

      child.once('exit', (code, signal) => {
        settle({ exitCode: code, signal })
        if (typeof child.pid === 'number' && child.pid > 0) {
          finish({ ok: true, pid: child.pid })
        }
      })
    })

    if (!spawnOutcome.ok) {
      throw spawnOutcome.error
    }

    // 注册后续退出监听（若尚未在 spawn 瞬间退出）。
    child.once('exit', (code, signal) => {
      settle({ exitCode: code, signal })
    })
    child.once('error', (error: Error) => {
      settle({ exitCode: null, signal: null, error: error.message })
    })

    const pid = spawnOutcome.pid
    // `detached: true` 会让子进程成为新会话与新进程组的首进程（pgid === pid）。
    const pgid = pid
    const processStartTime = await this.getProcessStartTime(pid)
    const adapter = this

    return {
      runId: options.runId,
      pid,
      pgid,
      processStartTime,
      done,
      async terminate(graceMs = DEFAULT_STOP_GRACE_MS): Promise<TerminateReport> {
        return adapter.terminateTree(
          { runId: options.runId, pid, pgid, processStartTime },
          graceMs,
        )
      },
      async isAlive(): Promise<boolean> {
        return adapter.isPidAlive(pid)
      },
    }
  }

  /**
   * 通过 `kill(pid, 0)` 检查指定 PID 是否存活（排除僵尸进程）。
   *
   * @param pid 进程 ID
   * @returns 存活且非 zombie 时返回 `true`
   */
  async isPidAlive(pid: number): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return false
      // EPERM 表示进程存活但属于其他用户。
      if (code !== 'EPERM') return false
    }
    // 额外确认不是已退出等待父进程回收的 zombie（STAT 以 Z 开头）。
    const stat = await runQuickCommand(['ps', '-o', 'stat=', '-p', String(pid)])
    if (!stat.ok) return false
    const trimmed = stat.stdout.trim()
    if (trimmed.length === 0) return false
    return !trimmed.startsWith('Z')
  }

  /**
   * 采集进程启动时间指纹（`ps -o lstart=`）。
   *
   * @param pid 进程 ID
   * @returns 归一化时间字符串；进程不存在时返回 `null`
   */
  async getProcessStartTime(pid: number): Promise<string | null> {
    if (!Number.isInteger(pid) || pid <= 0) return null
    const res = await runQuickCommand(['ps', '-o', 'lstart=', '-p', String(pid)])
    if (!res.ok) return null
    const normalized = normalizeStartTime(res.stdout)
    return normalized.length > 0 ? normalized : null
  }

  /**
   * 完整终止进程树并清扫所有带相同 `__PRUN_RUN_ID` 的逃逸子进程。
   *
   * 流程：
   * 1. 指纹核验：防止 PID 已被 OS 复用到无关进程；
   * 2. 向进程组（`-pgid`）及已知子孙/逃逸进程发送 `SIGTERM`；
   * 3. 在宽限期内轮询等待全部退出；
   * 4. 若仍有存活，升级 `SIGKILL` 强杀进程组、全部子孙与新发现的逃逸子进程；
   * 5. 确认回收并汇总报告。
   *
   * @param target 终止目标描述
   * @param graceMs 优雅退出宽限期（毫秒）
   * @returns 终止结果报告
   */
  async terminateTree(target: TerminateTarget, graceMs = DEFAULT_STOP_GRACE_MS): Promise<TerminateReport> {
    const safeGraceMs = Math.max(100, Math.floor(graceMs))
    const escapedPidsKilled = new Set<number>()

    // 第一步：核验主 PID 是否存活以及指纹是否匹配（防 PID 复用误杀）。
    const primaryAlive = await this.isPidAlive(target.pid)
    let primaryTrusted = false
    let pidReused = false

    if (primaryAlive) {
      primaryTrusted = await this.verifyPrimaryOwnership(target)
      if (!primaryTrusted) {
        pidReused = true
      }
    }

    // 无论主进程是否已退出或 PID 被复用，都必须按 runId 扫描是否有逃逸子进程存活。
    const initialTracked = await this.findProcessesByRunId(target.runId)
    const initialGroupPids = primaryTrusted && target.pgid !== null
      ? await this.listPidsInProcessGroup(target.pgid)
      : []
    const initialDescendants = primaryTrusted ? await this.listDescendantPids(target.pid) : []

    const anyAliveInitially = primaryTrusted
      || initialGroupPids.length > 0
      || initialDescendants.length > 0
      || initialTracked.length > 0

    if (!anyAliveInitially) {
      return {
        exited: true,
        method: pidReused ? 'pid-reused-skipped' : 'already-exited',
        escapedPidsKilled: [],
        remainingPids: [],
      }
    }

    // 第二步：发送 SIGTERM（优雅终止）。
    const primaryKnownPids = new Set<number>([
      ...(primaryTrusted ? [target.pid] : []),
      ...initialGroupPids,
      ...initialDescendants,
    ])

    if (primaryTrusted && target.pgid !== null && target.pgid > 0) {
      safeSignal(-target.pgid, 'SIGTERM')
    }
    for (const pid of primaryKnownPids) {
      safeSignal(pid, 'SIGTERM')
    }
    for (const proc of initialTracked) {
      if (!primaryKnownPids.has(proc.pid)) {
        escapedPidsKilled.add(proc.pid)
        this.signalEscapedProcess(proc, 'SIGTERM')
      }
    }

    // 第三步：宽限期内轮询等待进程组、子孙及逃逸进程全部退出。
    const deadline = Date.now() + safeGraceMs
    while (Date.now() < deadline) {
      const alive = await this.collectRemainingPids(target, primaryTrusted)
      if (alive.all.length === 0) {
        return {
          exited: true,
          method: 'graceful',
          escapedPidsKilled: [...escapedPidsKilled],
          remainingPids: [],
        }
      }
      await Bun.sleep(POLL_INTERVAL_MS)
    }

    // 第四步：宽限期满，升级 SIGKILL 强杀进程组、全部子孙与逃逸子进程。
    const stillAliveBeforeKill = await this.collectRemainingPids(target, primaryTrusted)
    if (stillAliveBeforeKill.all.length === 0) {
      return {
        exited: true,
        method: 'graceful',
        escapedPidsKilled: [...escapedPidsKilled],
        remainingPids: [],
      }
    }

    if (primaryTrusted && target.pgid !== null && target.pgid > 0) {
      safeSignal(-target.pgid, 'SIGKILL')
    }
    for (const pid of stillAliveBeforeKill.treePids) {
      safeSignal(pid, 'SIGKILL')
    }
    for (const proc of stillAliveBeforeKill.escapedProcs) {
      escapedPidsKilled.add(proc.pid)
      this.signalEscapedProcess(proc, 'SIGKILL')
    }

    // 第五步：短暂确认内核完成进程清理；若发现 SIGKILL 间隙又 fork 出的逃逸子进程，再清扫一次。
    const killDeadline = Date.now() + FORCE_KILL_CONFIRM_MS
    let remaining: number[] = []
    while (Date.now() < killDeadline) {
      const check = await this.collectRemainingPids(target, primaryTrusted)
      remaining = check.all
      if (remaining.length === 0) {
        return {
          exited: true,
          method: 'force-kill',
          escapedPidsKilled: [...escapedPidsKilled],
          remainingPids: [],
        }
      }
      // 对顽固残留或新派生进程补发 SIGKILL。
      if (primaryTrusted && target.pgid !== null && target.pgid > 0) {
        safeSignal(-target.pgid, 'SIGKILL')
      }
      for (const pid of check.treePids) {
        safeSignal(pid, 'SIGKILL')
      }
      for (const proc of check.escapedProcs) {
        escapedPidsKilled.add(proc.pid)
        this.signalEscapedProcess(proc, 'SIGKILL')
      }
      await Bun.sleep(POLL_INTERVAL_MS)
    }

    return {
      exited: remaining.length === 0,
      method: remaining.length === 0 ? 'force-kill' : 'failed',
      escapedPidsKilled: [...escapedPidsKilled],
      remainingPids: remaining,
    }
  }

  /**
   * 扫描系统中环境变量包含 `__PRUN_RUN_ID` 的存活进程。
   *
   * - Linux：直接遍历 `/proc/<pid>/environ`，零外部进程开销且准确；
   * - macOS：通过 `ps eww -ax` 提取环境变量，再批量用 `ps` 补充结构化元数据。
   *
   * @param runId 可选 `runId` 过滤值
   * @returns 匹配的存活进程列表
   */
  async findProcessesByRunId(runId?: string): Promise<TrackedProcessInfo[]> {
    const matched = this.platform === 'linux'
      ? await this.scanLinuxProcEnv(runId)
      : await this.scanDarwinPsEnv(runId)

    if (matched.size === 0) return []

    const pids = [...matched.keys()]
    const metaMap = await this.inspectPids(pids)
    const result: TrackedProcessInfo[] = []
    for (const [pid, foundRunId] of matched) {
      const meta = metaMap.get(pid)
      if (meta === undefined) continue
      result.push({
        pid,
        ppid: meta.ppid,
        pgid: meta.pgid,
        command: meta.command,
        processStartTime: meta.lstart.length > 0 ? meta.lstart : null,
        runId: foundRunId,
      })
    }
    return result
  }

  /**
   * 列出当前系统的 TCP 监听端口及归属进程。
   *
   * @param pids 可选 PID 白名单过滤
   * @returns 监听端口列表
   */
  async listListeningPorts(pids?: readonly number[]): Promise<PortOwnerInfo[]> {
    const pidFilter = pids !== undefined ? new Set(pids) : null
    if (pidFilter !== null && pidFilter.size === 0) return []

    let entries: PortOwnerInfo[]
    if (this.platform === 'linux') {
      const ssResult = await this.listPortsWithSs()
      entries = ssResult ?? (await this.listPortsWithLsof(pidFilter))
    } else {
      entries = await this.listPortsWithLsof(pidFilter)
    }

    if (pidFilter !== null) {
      return entries.filter((entry) => pidFilter.has(entry.pid))
    }
    return entries
  }

  /**
   * 查询占用指定 TCP 端口的监听进程。
   *
   * @param port 目标端口号
   * @returns 占用进程信息，未找到时返回 `null`
   */
  async findPortOwner(port: number): Promise<PortOwnerInfo | null> {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    const all = await this.listListeningPorts()
    const owner = all.find((entry) => entry.port === port) ?? null
    if (owner === null) return null

    // 顺带检测占用该端口的进程是否属于 prun 托管（带 __PRUN_RUN_ID）。
    const tracked = await this.findProcessesByRunId()
    const match = tracked.find((proc) => proc.pid === owner.pid)
    return match !== undefined ? { ...owner, runId: match.runId } : owner
  }

  /**
   * 递归列出根进程及其全部子孙进程的 PID（包含 `rootPid` 本身，若仍存活）。
   *
   * @param rootPid 根进程 PID
   * @returns PID 列表
   */
  async listDescendantPids(rootPid: number): Promise<number[]> {
    if (!Number.isInteger(rootPid) || rootPid <= 0) return []
    const res = await runQuickCommand(['ps', '-axo', 'pid=,ppid='])
    if (!res.ok) return []

    const childrenByParent = new Map<number, number[]>()
    const knownPids = new Set<number>()
    for (const line of res.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (match === null) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      knownPids.add(pid)
      const list = childrenByParent.get(ppid)
      if (list === undefined) childrenByParent.set(ppid, [pid])
      else list.push(pid)
    }

    const result: number[] = []
    const visited = new Set<number>()
    const queue: number[] = [rootPid]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)
      if (knownPids.has(current)) {
        result.push(current)
      }
      const children = childrenByParent.get(current)
      if (children !== undefined) {
        for (const child of children) {
          if (!visited.has(child)) queue.push(child)
        }
      }
    }
    return result
  }

  /**
   * 构造 POSIX 包装器命令：有执行位直接运行，无执行位改用 `sh <wrapper>`。
   *
   * @param wrapperPath 包装器绝对路径
   * @returns 命令前缀数组
   */
  prepareWrapperCommand(wrapperPath: string): string[] {
    if (existsSync(wrapperPath)) {
      try {
        accessSync(wrapperPath, constants.X_OK)
        return [wrapperPath]
      } catch {
        return ['sh', wrapperPath]
      }
    }
    return [wrapperPath]
  }

  /**
   * 检查 POSIX 平台依赖工具（`ps`、`lsof` / `ss`）可用性。
   *
   * @returns 平台能力诊断对象
   */
  async checkCapabilities(): Promise<PlatformCapabilities> {
    const issues: string[] = []
    const psCheck = await runQuickCommand(['ps', '-o', 'pid=', '-p', String(process.pid)])
    if (!psCheck.ok) {
      issues.push('系统命令 `ps` 不可用，进程指纹校验与子孙进程扫描将受限')
    }

    let portTool: string | null = null
    if (this.platform === 'linux') {
      const ssCheck = await runQuickCommand(['ss', '-V'])
      if (ssCheck.ok) {
        portTool = 'ss'
      } else {
        const lsofCheck = await runQuickCommand(['lsof', '-v'])
        if (lsofCheck.ok || lsofCheck.stderr.includes('lsof')) portTool = 'lsof'
      }
    } else {
      const lsofCheck = await runQuickCommand(['lsof', '-v'])
      if (lsofCheck.ok || lsofCheck.stderr.includes('lsof')) portTool = 'lsof'
    }

    if (portTool === null) {
      issues.push('未检测到 `lsof` 或 `ss`，监听端口探测与端口冲突归因将降级为日志解析')
    }

    return {
      platform: this.platform,
      supportsProcessGroup: true,
      supportsEnvTagScan: this.platform === 'linux' || psCheck.ok,
      portTool,
      issues,
    }
  }

  // ---------------------------------------------------------------- 内部辅助

  /**
   * 校验目标主 PID 是否确实仍归属于指定运行实例，防止 PID 复用误杀无关进程。
   */
  private async verifyPrimaryOwnership(target: TerminateTarget): Promise<boolean> {
    // 1. 若有启动时间指纹，优先严格比对 lstart。
    if (target.processStartTime !== null && target.processStartTime.length > 0) {
      const currentStart = await this.getProcessStartTime(target.pid)
      if (currentStart !== null && currentStart === target.processStartTime) {
        return true
      }
      // lstart 不匹配时，额外检查环境变量是否仍带有同一 runId（防止极少数时钟跳变误判）。
      const tracked = await this.findProcessesByRunId(target.runId)
      return tracked.some((proc) => proc.pid === target.pid)
    }

    // 2. 若未采集到启动时间指纹（极端瞬时场景），通过 __PRUN_RUN_ID 确认归属。
    const tracked = await this.findProcessesByRunId(target.runId)
    return tracked.some((proc) => proc.pid === target.pid)
  }

  /**
   * 汇总当前仍存活的托管进程（原进程树 + 带目标 runId 的逃逸进程）。
   */
  private async collectRemainingPids(
    target: TerminateTarget,
    primaryTrusted: boolean,
  ): Promise<{ all: number[]; treePids: number[]; escapedProcs: TrackedProcessInfo[] }> {
    const treeSet = new Set<number>()
    if (primaryTrusted) {
      if (await this.isPidAlive(target.pid)) {
        treeSet.add(target.pid)
      }
      if (target.pgid !== null && target.pgid > 0) {
        for (const pid of await this.listPidsInProcessGroup(target.pgid)) {
          treeSet.add(pid)
        }
      }
      for (const pid of await this.listDescendantPids(target.pid)) {
        if (await this.isPidAlive(pid)) treeSet.add(pid)
      }
    }

    const tracked = await this.findProcessesByRunId(target.runId)
    const escapedProcs: TrackedProcessInfo[] = []
    const allSet = new Set<number>(treeSet)
    for (const proc of tracked) {
      if (proc.pid === process.pid) continue
      allSet.add(proc.pid)
      if (!treeSet.has(proc.pid)) {
        escapedProcs.push(proc)
      }
    }

    return {
      all: [...allSet],
      treePids: [...treeSet],
      escapedProcs,
    }
  }

  /**
   * 向逃逸子进程发信号：若它通过 `setsid()` 成为独立进程组组长（`pgid === pid`），
   * 直接向其整组发信号，避免它自己又派生出孙进程。
   */
  private signalEscapedProcess(proc: TrackedProcessInfo, signal: NodeJS.Signals): void {
    if (proc.pid === process.pid) return
    if (proc.pgid !== null && proc.pgid === proc.pid && proc.pgid !== process.pid) {
      safeSignal(-proc.pgid, signal)
    }
    safeSignal(proc.pid, signal)
  }

  /**
   * 列出当前仍在指定进程组内存活的所有 PID。
   */
  private async listPidsInProcessGroup(pgid: number): Promise<number[]> {
    if (!Number.isInteger(pgid) || pgid <= 0) return []
    const res = await runQuickCommand(['ps', '-axo', 'pid=,pgid=,stat='])
    if (!res.ok) return []

    const pids: number[] = []
    for (const line of res.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line)
      if (match === null) continue
      const pid = Number(match[1])
      const group = Number(match[2])
      const stat = match[3] ?? ''
      if (group === pgid && !stat.startsWith('Z') && pid !== process.pid) {
        pids.push(pid)
      }
    }
    return pids
  }

  /**
   * Linux：扫描 `/proc/<pid>/environ` 查找含 `__PRUN_RUN_ID` 的进程。
   */
  private async scanLinuxProcEnv(targetRunId?: string): Promise<Map<number, string>> {
    const found = new Map<number, string>()
    let entries: string[]
    try {
      entries = await readdir('/proc')
    } catch {
      return found
    }

    const prefix = `${PRUN_RUN_ID_ENV}=`
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue
      const pid = Number(name)
      if (pid === process.pid) continue
      let raw: string
      try {
        raw = await readFile(`/proc/${name}/environ`, 'utf8')
      } catch {
        continue
      }
      for (const pair of raw.split('\0')) {
        if (!pair.startsWith(prefix)) continue
        const value = pair.slice(prefix.length).trim()
        if (value.length === 0) break
        if (targetRunId === undefined || value === targetRunId) {
          found.set(pid, value)
        }
        break
      }
    }
    return found
  }

  /**
   * macOS / BSD：使用 `ps eww -ax` 扫描当前用户可观测进程的环境变量。
   * 注意：macOS 上不能同时传 `-o`，否则 `e` 选项会被覆盖而不输出环境变量。
   */
  private async scanDarwinPsEnv(targetRunId?: string): Promise<Map<number, string>> {
    const found = new Map<number, string>()
    const res = await runQuickCommand(['ps', 'eww', '-ax'])
    if (!res.ok) return found

    const lines = res.stdout.split('\n')
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (line === undefined || !line.includes(`${PRUN_RUN_ID_ENV}=`)) continue
      // 默认列：PID TT STAT TIME COMMAND [ENV...]
      const rowMatch = /^\s*(\d+)\s+\S+\s+(\S+)\s+\S+\s+(.*)$/.exec(line)
      if (rowMatch === null) continue
      const pid = Number(rowMatch[1])
      const stat = rowMatch[2] ?? ''
      const rest = rowMatch[3] ?? ''
      if (pid === process.pid || stat.startsWith('Z')) continue
      // 跳过扫描命令自身或把标记作为文本参数传入的 `ps` 命令。
      if (/^(?:\/bin\/)?ps\b/.test(rest.trim())) continue
      const envMatch = RUN_ID_ENV_PATTERN.exec(rest)
      if (envMatch === null || envMatch[1] === undefined) continue
      const value = envMatch[1]
      if (targetRunId === undefined || value === targetRunId) {
        found.set(pid, value)
      }
    }
    return found
  }

  /**
   * 批量通过 `ps` 读取指定 PID 列表的结构化字段（排除 zombie）。
   */
  private async inspectPids(pids: readonly number[]): Promise<Map<number, PsEntry>> {
    const map = new Map<number, PsEntry>()
    if (pids.length === 0) return map
    const res = await runQuickCommand([
      'ps',
      '-o',
      'pid=,ppid=,pgid=,stat=,lstart=,command=',
      '-p',
      pids.join(','),
    ])
    if (!res.ok) return map

    // lstart 固定占 5 个空白分隔字段，例如：Thu Dec 10 10:25:09 2026
    const linePattern = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/
    for (const line of res.stdout.split('\n')) {
      const match = linePattern.exec(line)
      if (match === null) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      const pgid = Number(match[3])
      const stat = match[4] ?? ''
      if (stat.startsWith('Z')) continue
      map.set(pid, {
        pid,
        ppid,
        pgid,
        lstart: normalizeStartTime(match[5] ?? ''),
        command: (match[6] ?? '').trim(),
      })
    }
    return map
  }

  /**
   * 使用 `lsof -F pcn` 机器可读格式解析当前 TCP 监听端口。
   */
  private async listPortsWithLsof(pidFilter: Set<number> | null): Promise<PortOwnerInfo[]> {
    const args = ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']
    if (pidFilter !== null && pidFilter.size > 0 && pidFilter.size <= 32) {
      args.push('-a', '-p', [...pidFilter].join(','))
    }
    const res = await runQuickCommand(args)
    if (!res.ok && res.stdout.trim().length === 0) return []

    const results: PortOwnerInfo[] = []
    const seen = new Set<string>()
    let currentPid = 0
    let currentCommand = ''

    for (const line of res.stdout.split('\n')) {
      if (line.length < 2) continue
      const tag = line[0]
      const value = line.slice(1).trim()
      if (tag === 'p') {
        currentPid = Number(value)
        currentCommand = ''
      } else if (tag === 'c') {
        currentCommand = value
      } else if (tag === 'n' && currentPid > 0) {
        const parsed = parseHostPort(value)
        if (parsed === null) continue
        const dedupKey = `${currentPid}:${parsed.port}:${parsed.address}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        results.push({
          pid: currentPid,
          command: currentCommand,
          address: parsed.address,
          port: parsed.port,
        })
      }
    }
    return results
  }

  /**
   * Linux 下使用 `ss -H -ltnp` 解析监听端口；命令不存在时返回 `null` 触发回落。
   */
  private async listPortsWithSs(): Promise<PortOwnerInfo[] | null> {
    const res = await runQuickCommand(['ss', '-H', '-ltnp'])
    if (!res.ok) return null

    const results: PortOwnerInfo[] = []
    const seen = new Set<string>()
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const cols = trimmed.split(/\s+/)
      // 常见列：LISTEN 0 128 127.0.0.1:4567 0.0.0.0:* users:(("bun",pid=1234,fd=12))
      const localAddr = cols[3]
      if (localAddr === undefined) continue
      const parsed = parseHostPort(localAddr)
      if (parsed === null) continue
      const usersCol = cols.slice(5).join(' ')
      const userMatches = usersCol.matchAll(/\("([^"]+)",pid=(\d+)/g)
      for (const match of userMatches) {
        const command = match[1] ?? ''
        const pid = Number(match[2])
        if (!Number.isInteger(pid) || pid <= 0) continue
        const dedupKey = `${pid}:${parsed.port}:${parsed.address}`
        if (seen.has(dedupKey)) continue
        seen.add(dedupKey)
        results.push({
          pid,
          command,
          address: parsed.address,
          port: parsed.port,
        })
      }
    }
    return results
  }
}

/** 安全向进程或进程组发信号，忽略 ESRCH / EPERM 等瞬时竞态错误。 */
function safeSignal(pidOrGroup: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pidOrGroup, signal)
  } catch {
    // 进程已退出或权限不足时忽略，后续由存活检查确认状态。
  }
}

/** 归一化 `ps lstart` 文本（折叠多余空格）。 */
function normalizeStartTime(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ')
}

/** 解析 `127.0.0.1:8080`、`*:3000`、`[::1]:5173` 等监听地址字符串。 */
function parseHostPort(raw: string): { address: string; port: number } | null {
  const cleaned = raw.replace(/\s*\(LISTEN\)\s*$/i, '').trim()
  const lastColon = cleaned.lastIndexOf(':')
  if (lastColon === -1) return null
  const address = cleaned.slice(0, lastColon).replace(/^\[|\]$/g, '') || '*'
  const port = Number(cleaned.slice(lastColon + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return { address, port }
}

/** 快速执行系统诊断命令并收集输出（带硬超时防卡死）。 */
async function runQuickCommand(
  argv: string[],
  timeoutMs = 5000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(argv, {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // 忽略超时强杀失败。
      }
    }, timeoutMs)
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    return { ok: exitCode === 0, stdout, stderr }
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    }
  }
}
