/**
 * `mise` 工具链管理与运行时环境探测引擎。
 *
 * 特性：
 * - 真执行探测（区分 PATH 缺失与 `mise` shim 未激活）；
 * - 按 `launchCwd` 对应的有效 `mise env` 签名分组缓存并做 in-flight 并发去重，
 *   支持同一工作区下不同微服务使用不同 JDK / Node 版本；
 * - 支持全局配置与项目/子项目目录配置双视角查看、切换（`use`）、取消覆盖（`unuse`）与远程版本拉取。
 *
 * @module core/mise
 */

import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import * as os from 'node:os'
import { resolve } from 'node:path'
import type { ExecutableProbeResult, MiseOverview, MiseToolEntry } from './types.ts'

/** 工具链探测缓存 TTL（毫秒）。 */
const PROBE_TTL_MS = 30_000
/** `mise env` 缓存 TTL（毫秒）。 */
const ENV_TTL_MS = 30_000
/** `mise ls` 缓存 TTL（毫秒）。 */
const TOOLS_TTL_MS = 15_000
/** `mise ls-remote` 缓存 TTL（毫秒）。 */
const REMOTE_TTL_MS = 10 * 60_000
/** 远程版本最多返回条数。 */
const REMOTE_VERSION_LIMIT = 60

const PRERELEASE_PATTERN = /-(?:alpha|beta|rc|dev|nightly|canary|preview|next|snapshot)/i
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'cmd.exe', 'cmd'])
const VERSION_ARGS: Record<string, readonly string[]> = {
  mvn: ['-v'],
  gradle: ['--version'],
  java: ['-version'],
  mise: ['--version'],
}

interface CacheEntry<T> {
  readonly at: number
  readonly value: T
}

/**
 * `mise` 与命令行工具链管理器。
 */
export class MiseManager {
  private readonly probeCache = new Map<string, CacheEntry<ExecutableProbeResult>>()
  private readonly probeInFlight = new Map<string, Promise<ExecutableProbeResult>>()

  private readonly envCache = new Map<string, CacheEntry<Record<string, string> | undefined>>()
  private readonly envInFlight = new Map<string, Promise<Record<string, string> | undefined>>()

  private readonly toolsCache = new Map<string, CacheEntry<MiseOverview>>()
  private readonly toolsInFlight = new Map<string, Promise<MiseOverview>>()

  private readonly remoteCache = new Map<string, CacheEntry<string[]>>()
  private readonly remoteInFlight = new Map<string, Promise<string[]>>()

  private readonly isWindows: boolean

  /**
   * 创建 `MiseManager` 实例。
   *
   * @param platform 可选目标平台，默认 `process.platform`
   */
  constructor(platform: NodeJS.Platform = process.platform) {
    this.isWindows = platform === 'win32'
  }

  /**
   * 清空所有探测、环境变量与工具列表缓存（通常在 `mise use`/`unuse` 后调用）。
   */
  invalidateAll(): void {
    this.probeCache.clear()
    this.envCache.clear()
    this.toolsCache.clear()
  }

  /**
   * 解析指定工作目录下通过 `mise env --json -C <cwd> [tool@ver ...]` 计算出的运行时环境变量。
   * 带 TTL 缓存与 in-flight 并发去重。
   *
   * @param cwd 目标工作目录
   * @param toolSpecs 可选本次临时指定的工具版本列表（如 `['java@21', 'node@20']`）
   * @returns 需要叠加的环境变量映射；不可用或无额外配置时返回 `undefined`
   */
  async getRuntimeEnv(
    cwd: string,
    toolSpecs: readonly string[] = [],
  ): Promise<Record<string, string> | undefined> {
    const normalized = resolve(cwd)
    const cleanSpecs = toolSpecs.map((s) => s.trim()).filter((s) => s.length > 0).sort()
    const cacheKey = cleanSpecs.length > 0 ? `${normalized}::${cleanSpecs.join(',')}` : normalized
    const cached = this.envCache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.at < ENV_TTL_MS) {
      return cached.value
    }
    const inflight = this.envInFlight.get(cacheKey)
    if (inflight !== undefined) return inflight

    const task = this.computeRuntimeEnv(normalized, cleanSpecs, cacheKey).finally(() => {
      this.envInFlight.delete(cacheKey)
    })
    this.envInFlight.set(cacheKey, task)
    return task
  }

  /**
   * 在指定工作目录或给定运行时环境变量上下文中，真执行探测某个命令是否真正可用。
   *
   * @param command 命令名或绝对路径
   * @param cwd 可选目标工作目录（用于加载对应 `mise env`）
   * @param envOverride 可选已解析好的运行时环境变量覆盖（传入时不再重复调用 `mise env`）
   * @returns 探测结果
   */
  async probeCommand(
    command: string,
    cwd?: string,
    envOverride?: Record<string, string>,
  ): Promise<ExecutableProbeResult> {
    if (typeof command !== 'string' || command.trim().length === 0) {
      return { ok: false, status: 'invalid', executable: null, version: null, hint: '空命令' }
    }
    if (SHELL_COMMANDS.has(command)) {
      return { ok: true, status: 'ok', executable: command, version: null, hint: null }
    }
    if (command.includes('/') || command.includes('\\')) {
      const ok = this.isRunnablePath(command)
      return {
        ok,
        status: ok ? 'ok' : 'missing',
        executable: ok ? command : null,
        version: null,
        hint: ok ? null : '文件不存在或没有执行权限',
      }
    }

    // `mise` 自身不依赖 `mise env`，直接在系统环境中探测避免循环递归。
    const runtimeEnv = envOverride !== undefined
      ? envOverride
      : command === 'mise' || cwd === undefined
        ? undefined
        : await this.getRuntimeEnv(cwd)
    const effectivePath = runtimeEnv?.PATH ?? process.env.PATH ?? ''
    const envSignature = hashEnvSignature(effectivePath, runtimeEnv?.JAVA_HOME ?? process.env.JAVA_HOME ?? '')
    const cacheKey = `${command}::${envSignature}`

    const cached = this.probeCache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.at < PROBE_TTL_MS) {
      return cached.value
    }
    const inflight = this.probeInFlight.get(cacheKey)
    if (inflight !== undefined) return inflight

    const task = this.executeProbe(command, runtimeEnv, effectivePath)
      .then((value) => {
        this.probeCache.set(cacheKey, { at: Date.now(), value })
        return value
      })
      .finally(() => {
        this.probeInFlight.delete(cacheKey)
      })
    this.probeInFlight.set(cacheKey, task)
    return task
  }

  /**
   * 在给定运行时 `PATH` 下解析命令对应的可执行文件绝对路径。
   *
   * @param command 命令名或绝对路径
   * @param runtimeEnv 可选运行时覆盖环境
   * @returns 可执行文件绝对路径，找不到返回 `null`
   */
  resolveExecutable(command: string, runtimeEnv?: Record<string, string>): string | null {
    if (command.includes('/') || command.includes('\\')) {
      return this.isRunnablePath(command) ? command : null
    }
    const effectivePath = runtimeEnv?.PATH ?? process.env.PATH ?? ''
    return Bun.which(command, { PATH: effectivePath }) ?? null
  }

  /**
   * 读取指定目录视角下的 `mise` 工具链版本表（全局与项目双层配置）。
   *
   * @param dir 目标目录（工作区根或具体子项目目录）
   * @param options.refresh 是否跳过 TTL 缓存
   * @returns `mise` 视图快照
   */
  async listTools(dir: string, options: { refresh?: boolean } = {}): Promise<MiseOverview> {
    const normalized = resolve(dir)
    if (options.refresh !== true) {
      const cached = this.toolsCache.get(normalized)
      if (cached !== undefined && Date.now() - cached.at < TOOLS_TTL_MS) {
        return cached.value
      }
    }
    const inflight = this.toolsInFlight.get(normalized)
    if (inflight !== undefined && options.refresh !== true) return inflight

    const task = this.buildToolsOverview(normalized)
      .then((value) => {
        this.toolsCache.set(normalized, { at: Date.now(), value })
        return value
      })
      .finally(() => {
        this.toolsInFlight.delete(normalized)
      })
    this.toolsInFlight.set(normalized, task)
    return task
  }

  /**
   * 拉取某个工具的远程可用版本列表（默认过滤预发布版本，带 10 分钟 TTL 缓存与并发去重）。
   *
   * @param dir 执行目录
   * @param tool 工具名（如 `java`、`node`、`maven`）
   * @returns `{ tool, versions, error }`
   * @throws 当工具名不合法时抛出错误
   */
  async fetchRemoteVersions(
    dir: string,
    tool: string,
  ): Promise<{ tool: string; versions: string[]; error: string | null }> {
    assertSafeToken(tool, 120, '工具名不合法')
    const cached = this.remoteCache.get(tool)
    if (cached !== undefined && Date.now() - cached.at < REMOTE_TTL_MS) {
      return { tool, versions: cached.value, error: null }
    }
    const inflight = this.remoteInFlight.get(tool)
    if (inflight !== undefined) {
      const versions = await inflight
      return { tool, versions, error: null }
    }

    let fetchError: string | null = null
    const task = (async () => {
      const res = await runCollect(['mise', 'ls-remote', tool], resolve(dir), { timeoutMs: 60_000 })
      if (!res.ok) {
        fetchError = firstLine(res.stderr) ?? 'mise ls-remote 失败'
        return []
      }
      const all = res.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      const stable = all.filter((line) => !PRERELEASE_PATTERN.test(line))
      const versions = (stable.length > 0 ? stable : all).slice(-REMOTE_VERSION_LIMIT).reverse()
      this.remoteCache.set(tool, { at: Date.now(), value: versions })
      return versions
    })().finally(() => {
      this.remoteInFlight.delete(tool)
    })

    this.remoteInFlight.set(tool, task)
    const versions = await task
    return { tool, versions, error: fetchError }
  }

  /**
   * 列出本机 `mise` 已安装的全部工具版本及其安装目录路径（供 `RuntimeManager` 融合展示）。
   *
   * @returns 已安装工具条目数组；若本机未安装 `mise` 返回空数组
   */
  async listInstalledEntries(): Promise<
    Array<{
      readonly tool: string
      readonly version: string
      readonly installPath: string
      readonly active: boolean
    }>
  > {
    const probe = await this.probeCommand('mise')
    if (!probe.ok) return []
    const res = await runCollect(['mise', 'ls', '--installed', '--json'], os.homedir(), { timeoutMs: 20_000 })
    if (!res.ok) return []
    try {
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>
      if (parsed === null || typeof parsed !== 'object') return []
      const entries: Array<{ tool: string; version: string; installPath: string; active: boolean }> = []
      for (const [tool, list] of Object.entries(parsed)) {
        if (!Array.isArray(list)) continue
        for (const item of list) {
          const rec = (item ?? {}) as Record<string, unknown>
          const version = typeof rec.version === 'string' ? rec.version.trim() : ''
          const installPath = typeof rec.install_path === 'string' ? rec.install_path.trim() : ''
          if (version.length === 0 || installPath.length === 0 || rec.installed === false) continue
          entries.push({
            tool,
            version,
            installPath,
            active: rec.active === true,
          })
        }
      }
      return entries
    } catch {
      return []
    }
  }

  /**
   * 通过 `mise install <tool>@<version>` 安装指定版本的运行时，并实时输出安装日志。
   *
   * @param tool 工具名（如 `java`、`node`）
   * @param version 版本号（如 `8`、`17`、`21`、`temurin-8`）
   * @param onOutput 可选实时输出回调（用于透传至服务运行日志抽屉）
   * @throws 当 `mise` 不可用或安装失败时抛出错误
   */
  async installToolVersion(
    tool: string,
    version: string,
    onOutput?: (chunk: string) => void,
  ): Promise<void> {
    assertSafeToken(tool, 120, '工具名不合法')
    assertSafeToken(version, 120, '版本号不合法')
    const spec = `${tool}@${version}`
    const probe = await this.probeCommand('mise')
    if (!probe.ok) {
      throw new Error(`未检测到 mise，无法自动下载安装 ${spec}`)
    }

    onOutput?.(`[prun] 正在通过 mise 安装运行环境 ${spec}…\n`)
    const proc = Bun.spawn(['mise', 'install', spec], {
      cwd: os.homedir(),
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
      windowsHide: true,
    })

    const tailLines: string[] = []
    const pump = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
      if (stream === null) return
      const reader = stream.getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        onOutput?.(text)
        for (const line of stripAnsi(text).split(/\r?\n/)) {
          if (line.trim().length > 0) {
            tailLines.push(line.trim())
            if (tailLines.length > 20) tailLines.shift()
          }
        }
      }
    }

    const [exitCode] = await Promise.all([
      proc.exited,
      pump(proc.stdout),
      pump(proc.stderr),
    ])

    this.invalidateAll()
    if (exitCode !== 0) {
      throw new Error(`mise install ${spec} 失败（exit=${exitCode}）：${tailLines.slice(-3).join(' | ') || '未知错误'}`)
    }
    onOutput?.(`[prun] 运行环境 ${spec} 安装完成。\n`)
  }

  /**
   * 切换指定工具的全局或目录级版本（必要时自动下载安装）。
   *
   * @param params 切换参数
   * @returns 切换结果与尾部输出
   * @throws 当参数非法或 `mise use` 失败时抛出错误
   */
  async useVersion(params: {
    dir: string
    tool: string
    version: string
    scope: 'global' | 'project'
  }): Promise<{ ok: true; tool: string; version: string; scope: 'global' | 'project'; output: string }> {
    assertSafeToken(params.tool, 120, '工具名不合法')
    assertSafeToken(params.version, 80, '版本号不合法')
    const argv = ['mise', 'use', ...(params.scope === 'global' ? ['-g'] : []), `${params.tool}@${params.version}`]
    const res = await runCollect(argv, resolve(params.dir), {
      timeoutMs: 600_000,
      env: { MISE_YES: '1' },
    })
    this.invalidateAll()
    const output = tailOutput(res.stdout, res.stderr, 12)
    if (!res.ok) {
      throw new Error(output.length > 0 ? output : 'mise use 执行失败')
    }
    return { ok: true, tool: params.tool, version: params.version, scope: params.scope, output }
  }

  /**
   * 取消指定工具在当前目录的配置覆盖，使其恢复继承全局版本。
   *
   * @param params 取消参数
   * @returns 取消结果与尾部输出
   * @throws 当工具名非法或 `mise unuse` 失败时抛出错误
   */
  async unuseVersion(params: {
    dir: string
    tool: string
  }): Promise<{ ok: true; tool: string; output: string }> {
    assertSafeToken(params.tool, 120, '工具名不合法')
    const res = await runCollect(['mise', 'unuse', params.tool], resolve(params.dir), {
      timeoutMs: 120_000,
      env: { MISE_YES: '1' },
    })
    this.invalidateAll()
    const output = tailOutput(res.stdout, res.stderr, 8)
    if (!res.ok) {
      throw new Error(output.length > 0 ? output : 'mise unuse 执行失败')
    }
    return { ok: true, tool: params.tool, output }
  }

  // ---------------------------------------------------------------- 内部实现

  private async computeRuntimeEnv(
    cwd: string,
    toolSpecs: readonly string[],
    cacheKey: string,
  ): Promise<Record<string, string> | undefined> {
    const miseExe = Bun.which('mise')
    if (miseExe === null) {
      this.envCache.set(cacheKey, { at: Date.now(), value: undefined })
      return undefined
    }
    const argv = [miseExe, 'env', '--json', '-C', cwd, ...toolSpecs]
    const res = await runCollect(argv, cwd, { timeoutMs: 15_000 })
    let value: Record<string, string> | undefined
    if (res.ok) {
      try {
        const parsed = JSON.parse(res.stdout) as unknown
        if (parsed !== null && typeof parsed === 'object') {
          const env: Record<string, string> = {}
          for (const [key, raw] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof raw !== 'string' || raw.length === 0) continue
            if (key === 'PWD' || key === 'OLDPWD' || key === '_') continue
            env[key] = raw
          }
          if (Object.keys(env).length > 0) value = env
        }
      } catch {
        value = undefined
      }
    }
    this.envCache.set(cacheKey, { at: Date.now(), value })
    return value
  }

  private async executeProbe(
    command: string,
    runtimeEnv: Record<string, string> | undefined,
    effectivePath: string,
  ): Promise<ExecutableProbeResult> {
    const executable = Bun.which(command, { PATH: effectivePath })
    if (executable === null) {
      return {
        ok: false,
        status: 'missing',
        executable: null,
        version: null,
        hint: `PATH 中找不到 ${command}`,
      }
    }
    const args = VERSION_ARGS[command] ?? ['--version']
    const res = await runCollect([executable, ...args], os.tmpdir(), {
      timeoutMs: 6000,
      env: runtimeEnv,
    })
    const stdout = stripAnsi(res.stdout).trim()
    const stderr = stripAnsi(res.stderr).trim()
    if (res.ok) {
      return {
        ok: true,
        status: 'ok',
        executable,
        version: firstLine(stdout) ?? firstLine(stderr),
        hint: null,
      }
    }
    const shimInactive = /No version is set for shim/i.test(stderr)
    return {
      ok: false,
      status: shimInactive ? 'inactive' : 'error',
      executable,
      version: null,
      hint: shimInactive
        ? `${command} 由 mise 管理但尚未启用版本，可在「工具链」中启用`
        : firstLine(stderr) ?? `退出码 ${String(res.exitCode)}`,
    }
  }

  private async buildToolsOverview(dir: string): Promise<MiseOverview> {
    const mise = await this.probeCommand('mise')
    if (!mise.ok) {
      return {
        available: false,
        version: null,
        dir,
        tools: [],
        error: mise.hint ?? '未检测到 mise',
      }
    }
    const listing = await runCollect(['mise', 'ls', '--json'], dir, { timeoutMs: 30_000 })
    if (!listing.ok) {
      return {
        available: true,
        version: mise.version,
        dir,
        tools: [],
        error: firstLine(listing.stderr) ?? 'mise ls 执行失败',
      }
    }
    let parsed: Record<string, unknown> = {}
    try {
      const obj = JSON.parse(listing.stdout) as unknown
      if (obj !== null && typeof obj === 'object') parsed = obj as Record<string, unknown>
    } catch {
      return {
        available: true,
        version: mise.version,
        dir,
        tools: [],
        error: 'mise ls 输出无法解析',
      }
    }

    const tools: MiseToolEntry[] = Object.entries(parsed).map(([name, rawEntries]) => {
      const list = Array.isArray(rawEntries) ? rawEntries : []
      const versions = list.map((entry) => {
        const rec = (entry ?? {}) as Record<string, unknown>
        const sourceObj = rec.source as Record<string, unknown> | undefined
        const sourcePath = typeof sourceObj?.path === 'string' ? sourceObj.path : null
        return {
          version: String(rec.version ?? ''),
          installed: rec.installed !== false,
          active: rec.active === true,
          requested: typeof rec.requested_version === 'string' ? rec.requested_version : null,
          source: sourcePath === null ? null : shortenHome(sourcePath),
          scope: classifyMiseConfigScope(dir, sourcePath),
        }
      })

      const active = versions.find((entry) => entry.active) ?? null
      const globalVersions = versions.filter((entry) => entry.scope === 'global')
      const projectVersions = versions.filter((entry) => entry.scope === 'project')
      const globalActive = globalVersions.find((entry) => entry.active) ?? globalVersions[0] ?? null
      const projectActive = projectVersions.find((entry) => entry.active) ?? null

      return {
        name,
        command: toolCommandName(name),
        effective: active?.version ?? null,
        effectiveScope: active?.scope ?? null,
        global: {
          active: globalActive?.version ?? null,
          source: globalActive?.source ?? null,
          versions: globalVersions.map((entry) => entry.version),
        },
        project: {
          active: projectActive?.version ?? null,
          source: projectActive?.source ?? null,
          versions: projectVersions.map((entry) => entry.version),
        },
        versions,
      }
    })

    tools.sort((a, b) => {
      const overridden = Number(b.project.active !== null) - Number(a.project.active !== null)
      if (overridden !== 0) return overridden
      return a.name.localeCompare(b.name)
    })

    return {
      available: true,
      version: mise.version,
      dir,
      tools,
      error: null,
    }
  }

  private isRunnablePath(filePath: string): boolean {
    if (!existsSync(filePath)) return false
    if (this.isWindows) return true
    try {
      accessSync(filePath, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
}

/** 运行短命令并收集输出（带硬超时）。 */
async function runCollect(
  argv: readonly string[],
  cwd: string,
  options: { timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn([...argv], {
      cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: options.env !== undefined ? { ...process.env, ...options.env } : process.env,
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // 忽略超时清理异常。
      }
    }, options.timeoutMs ?? 20_000)

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    return {
      ok: exitCode === 0,
      exitCode,
      stdout: stripAnsi(stdout),
      stderr: stripAnsi(stderr),
    }
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    }
  }
}

function hashEnvSignature(pathValue: string, javaHome: string): string {
  return createHash('sha256').update(`${pathValue}\0${javaHome}`).digest('hex').slice(0, 12)
}

function assertSafeToken(value: string, maxLen: number, message: string): void {
  if (typeof value !== 'string' || !new RegExp(`^[A-Za-z0-9_.:@/+-]{1,${maxLen}}$`).test(value)) {
    throw new Error(message)
  }
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

function firstLine(text: string): string | null {
  const line = text.split('\n').map((entry) => entry.trim()).find((entry) => entry.length > 0)
  return line === undefined ? null : line.slice(0, 240)
}

function tailOutput(stdout: string, stderr: string, maxLines: number): string {
  return [...stdout.split('\n'), ...stderr.split('\n')]
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-maxLines)
    .join('\n')
}

function isInside(dir: string, targetPath: string): boolean {
  const normDir = resolve(dir)
  const normTarget = resolve(targetPath)
  return normTarget === normDir || normTarget.startsWith(`${normDir}/`) || normTarget.startsWith(`${normDir}\\`)
}

/**
 * 判断 `mise` 配置来源文件是否属于全局配置（如 `~/.config/mise/*`、
 * `$XDG_CONFIG_HOME/mise/*`、`$MISE_CONFIG_DIR/*`、`$MISE_GLOBAL_CONFIG_FILE` 或 `/etc/mise/*`）。
 *
 * @param sourcePath 配置文件绝对路径
 * @returns 属于全局配置返回 `true`
 */
export function isGlobalMiseConfig(sourcePath: string): boolean {
  const normTarget = resolve(sourcePath)
  const home = os.homedir()

  const globalFile = process.env.MISE_GLOBAL_CONFIG_FILE
  if (typeof globalFile === 'string' && globalFile.trim().length > 0 && resolve(globalFile.trim()) === normTarget) {
    return true
  }

  const globalDirs: string[] = [
    resolve(home, '.config', 'mise'),
    '/etc/mise',
  ]
  const xdgConfig = process.env.XDG_CONFIG_HOME
  if (typeof xdgConfig === 'string' && xdgConfig.trim().length > 0) {
    globalDirs.push(resolve(xdgConfig.trim(), 'mise'))
  }
  const miseConfigDir = process.env.MISE_CONFIG_DIR
  if (typeof miseConfigDir === 'string' && miseConfigDir.trim().length > 0) {
    globalDirs.push(resolve(miseConfigDir.trim()))
  }

  return globalDirs.some((dir) => isInside(dir, normTarget))
}

/**
 * 判定单条 `mise` 工具版本来源属于全局配置还是当前项目配置。
 * 优先识别全局配置目录，避免工作区位于用户主目录（`~`）时将 `~/.config/mise/config.toml` 误判为项目覆盖。
 *
 * @param dir 当前查看的工作区或子项目目录
 * @param sourcePath `mise ls --json` 返回的 `source.path`
 * @returns `'global'`、`'project'` 或 `null`
 */
export function classifyMiseConfigScope(
  dir: string,
  sourcePath: string | null,
): 'global' | 'project' | null {
  if (sourcePath === null || sourcePath.trim().length === 0) return null
  if (isGlobalMiseConfig(sourcePath)) return 'global'
  return isInside(dir, sourcePath) ? 'project' : 'global'
}

function shortenHome(filePath: string): string {
  const home = os.homedir()
  return filePath.startsWith(home) ? `~${filePath.slice(home.length)}` : filePath
}

function toolCommandName(tool: string): string {
  if (tool === 'npm:bun') return 'bun'
  if (tool.startsWith('npm:')) return tool.slice(4)
  if (tool === 'maven') return 'mvn'
  return tool
}
