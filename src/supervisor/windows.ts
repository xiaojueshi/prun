/**
 * Windows 平台进程管理与端口归因兼容实现。
 *
 * 适配要点：
 * - 进程树终止使用 `taskkill /PID <pid> /T`（优雅）与 `taskkill /PID <pid> /T /F`（强制）；
 * - 进程创建时间指纹优先通过 PowerShell CIM (`Win32_Process.CreationDate`) 采集，防止 PID 复用误杀；
 * - 端口归因使用 `netstat -ano -p tcp` 解析 `LISTENING` 条目；
 * - 包装器脚本（`mvnw.cmd` / `gradlew.bat`）自动通过 `cmd.exe /d /s /c` 调用。
 *
 * @module supervisor/windows
 */

import { spawn } from 'node:child_process'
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

/** 宽限期轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 100
/** 强杀后确认退出等待上限（毫秒）。 */
const FORCE_KILL_CONFIRM_MS = 2000

/**
 * Windows 平台进程适配器实现。
 */
export class WindowsPlatformAdapter implements PlatformAdapter {
  readonly platform: NodeJS.Platform = 'win32'

  /**
   * 在 Windows 上启动托管子进程，并注入 `__PRUN_RUN_ID`。
   *
   * @param options 启动参数
   * @returns 托管进程句柄
   * @throws 当 `argv` 为空或进程无法拉起时抛出错误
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

    // `.cmd` / `.bat` 文件在 Windows 上需经 cmd.exe 执行。
    const [cmd, ...args] = /\.(?:cmd|bat)$/i.test(options.argv[0])
      ? ['cmd.exe', '/d', '/s', '/c', ...options.argv]
      : [...options.argv]

    const child = spawn(cmd!, args, {
      cwd: options.cwd,
      env: mergedEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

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

    child.once('exit', (code, signal) => {
      settle({ exitCode: code, signal })
    })
    child.once('error', (error: Error) => {
      settle({ exitCode: null, signal: null, error: error.message })
    })

    const pid = spawnOutcome.pid
    const processStartTime = await this.getProcessStartTime(pid)
    const adapter = this

    return {
      runId: options.runId,
      pid,
      pgid: null,
      processStartTime,
      done,
      async terminate(graceMs = DEFAULT_STOP_GRACE_MS): Promise<TerminateReport> {
        return adapter.terminateTree(
          { runId: options.runId, pid, pgid: null, processStartTime },
          graceMs,
        )
      },
      async isAlive(): Promise<boolean> {
        return adapter.isPidAlive(pid)
      },
    }
  }

  /**
   * 检查指定 PID 在 Windows 上是否存活。
   *
   * @param pid 进程 ID
   * @returns 存活返回 `true`
   */
  async isPidAlive(pid: number): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  }

  /**
   * 采集 Windows 进程创建时间指纹（ISO 时间戳字符串）。
   *
   * @param pid 进程 ID
   * @returns 创建时间指纹，进程不存在或查询失败时返回 `null`
   */
  async getProcessStartTime(pid: number): Promise<string | null> {
    if (!Number.isInteger(pid) || pid <= 0) return null
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { $p.CreationDate.ToUniversalTime().ToString("o") }`
    const res = await runQuickCommand(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script])
    if (!res.ok) return null
    const text = res.stdout.trim()
    return text.length > 0 ? text : null
  }

  /**
   * 终止 Windows 进程树：先校验创建时间指纹，再优雅 `taskkill /T`，超时后升级 `/T /F`。
   *
   * @param target 终止目标
   * @param graceMs 优雅等待时间（毫秒）
   * @returns 终止报告
   */
  async terminateTree(target: TerminateTarget, graceMs = DEFAULT_STOP_GRACE_MS): Promise<TerminateReport> {
    const safeGraceMs = Math.max(100, Math.floor(graceMs))
    const alive = await this.isPidAlive(target.pid)
    if (!alive) {
      return {
        exited: true,
        method: 'already-exited',
        escapedPidsKilled: [],
        remainingPids: [],
      }
    }

    // 指纹校验，防 PID 复用误杀。
    if (target.processStartTime !== null && target.processStartTime.length > 0) {
      const currentStart = await this.getProcessStartTime(target.pid)
      if (currentStart !== null && currentStart !== target.processStartTime) {
        return {
          exited: true,
          method: 'pid-reused-skipped',
          escapedPidsKilled: [],
          remainingPids: [],
        }
      }
    }

    const descendantsBefore = await this.listDescendantPids(target.pid)

    // 先尝试优雅关闭整棵进程树。
    await runQuickCommand(['taskkill', '/PID', String(target.pid), '/T'])
    const deadline = Date.now() + safeGraceMs
    while (Date.now() < deadline) {
      const stillAlive = await this.filterAlivePids(descendantsBefore)
      if (stillAlive.length === 0) {
        return {
          exited: true,
          method: 'graceful',
          escapedPidsKilled: [],
          remainingPids: [],
        }
      }
      await Bun.sleep(POLL_INTERVAL_MS)
    }

    // 超时升级强制终止。
    await runQuickCommand(['taskkill', '/PID', String(target.pid), '/T', '/F'])
    const latestDescendants = await this.listDescendantPids(target.pid)
    const toKill = new Set<number>([...descendantsBefore, ...latestDescendants])
    for (const pid of toKill) {
      if (await this.isPidAlive(pid)) {
        await runQuickCommand(['taskkill', '/PID', String(pid), '/T', '/F'])
      }
    }

    const killDeadline = Date.now() + FORCE_KILL_CONFIRM_MS
    let remaining: number[] = []
    while (Date.now() < killDeadline) {
      remaining = await this.filterAlivePids([...toKill])
      if (remaining.length === 0) {
        return {
          exited: true,
          method: 'force-kill',
          escapedPidsKilled: [],
          remainingPids: [],
        }
      }
      await Bun.sleep(POLL_INTERVAL_MS)
    }

    return {
      exited: remaining.length === 0,
      method: remaining.length === 0 ? 'force-kill' : 'failed',
      escapedPidsKilled: [],
      remainingPids: remaining,
    }
  }

  /**
   * Windows 用户态不具备无特权全进程环境变量读取接口，返回空列表（由进程树 + 账本指纹兜底）。
   *
   * @param _runId 可选过滤值
   * @returns 空数组
   */
  async findProcessesByRunId(_runId?: string): Promise<TrackedProcessInfo[]> {
    return []
  }

  /**
   * 使用 `netstat -ano -p tcp` 解析当前处于 `LISTENING` 状态的端口与 PID。
   *
   * @param pids 可选 PID 白名单过滤
   * @returns 监听端口列表
   */
  async listListeningPorts(pids?: readonly number[]): Promise<PortOwnerInfo[]> {
    const pidFilter = pids !== undefined ? new Set(pids) : null
    if (pidFilter !== null && pidFilter.size === 0) return []

    const res = await runQuickCommand(['netstat', '-ano', '-p', 'tcp'])
    if (!res.ok) return []

    const entries: PortOwnerInfo[] = []
    const seen = new Set<string>()
    for (const line of res.stdout.split(/\r?\n/)) {
      const match = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line)
      if (match === null) continue
      const local = match[1] ?? ''
      const pid = Number(match[2])
      if (pidFilter !== null && !pidFilter.has(pid)) continue
      const lastColon = local.lastIndexOf(':')
      if (lastColon === -1) continue
      const address = local.slice(0, lastColon).replace(/^\[|\]$/g, '') || '0.0.0.0'
      const port = Number(local.slice(lastColon + 1))
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
      const key = `${pid}:${port}:${address}`
      if (seen.has(key)) continue
      seen.add(key)
      entries.push({ pid, port, address, command: '' })
    }

    // 补充进程名。
    if (entries.length > 0) {
      const names = await this.lookupProcessNames(entries.map((entry) => entry.pid))
      return entries.map((entry) => ({
        ...entry,
        command: names.get(entry.pid) ?? `PID ${entry.pid}`,
      }))
    }
    return entries
  }

  /**
   * 查询占用指定 TCP 端口的监听进程。
   *
   * @param port 目标端口号
   * @returns 占用进程信息，未占用时返回 `null`
   */
  async findPortOwner(port: number): Promise<PortOwnerInfo | null> {
    const list = await this.listListeningPorts()
    return list.find((entry) => entry.port === port) ?? null
  }

  /**
   * 通过 CIM 查询 Windows 进程父子关系并递归列出全部子孙 PID。
   *
   * @param rootPid 根进程 PID
   * @returns PID 列表
   */
  async listDescendantPids(rootPid: number): Promise<number[]> {
    if (!Number.isInteger(rootPid) || rootPid <= 0) return []
    const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'
    const res = await runQuickCommand(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script])
    if (!res.ok) {
      return (await this.isPidAlive(rootPid)) ? [rootPid] : []
    }

    const childrenByParent = new Map<number, number[]>()
    const knownPids = new Set<number>()
    for (const line of res.stdout.split(/\r?\n/)) {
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
    const queue = [rootPid]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)
      if (knownPids.has(current)) result.push(current)
      for (const child of childrenByParent.get(current) ?? []) {
        if (!visited.has(child)) queue.push(child)
      }
    }
    return result
  }

  /**
   * 构造 Windows 包装器命令（`.cmd` / `.bat` 通过 `cmd.exe /d /s /c` 执行）。
   *
   * @param wrapperPath 包装器绝对路径
   * @returns 命令前缀数组
   */
  prepareWrapperCommand(wrapperPath: string): string[] {
    if (/\.(?:cmd|bat)$/i.test(wrapperPath)) {
      return ['cmd.exe', '/d', '/s', '/c', wrapperPath]
    }
    return [wrapperPath]
  }

  /**
   * 检查 Windows 平台 `taskkill` 与 `netstat` 可用性。
   *
   * @returns 平台能力诊断结果
   */
  async checkCapabilities(): Promise<PlatformCapabilities> {
    const issues: string[] = []
    const taskkill = await runQuickCommand(['where', 'taskkill'])
    if (!taskkill.ok) issues.push('未检测到 `taskkill`，进程树强杀能力不可用')
    const netstat = await runQuickCommand(['where', 'netstat'])
    if (!netstat.ok) issues.push('未检测到 `netstat`，端口归因不可用')
    return {
      platform: 'win32',
      supportsProcessGroup: false,
      supportsEnvTagScan: false,
      portTool: netstat.ok ? 'netstat' : null,
      issues,
    }
  }

  private async filterAlivePids(pids: readonly number[]): Promise<number[]> {
    const alive: number[] = []
    for (const pid of pids) {
      if (await this.isPidAlive(pid)) alive.push(pid)
    }
    return alive
  }

  private async lookupProcessNames(pids: readonly number[]): Promise<Map<number, string>> {
    const map = new Map<number, string>()
    const unique = [...new Set(pids)]
    if (unique.length === 0) return map
    const filter = unique.map((pid) => `ProcessId=${pid}`).join(' OR ')
    const script = `Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessId)\t$($_.Name)" }`
    const res = await runQuickCommand(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script])
    if (!res.ok) return map
    for (const line of res.stdout.split(/\r?\n/)) {
      const [pidText, name] = line.split('\t')
      const pid = Number(pidText)
      if (Number.isInteger(pid) && name !== undefined && name.trim().length > 0) {
        map.set(pid, name.trim())
      }
    }
    return map
  }
}

/** 快速执行命令并回收 stdout/stderr。 */
async function runQuickCommand(
  argv: string[],
  timeoutMs = 5000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(argv, {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // 忽略超时清理异常。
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
