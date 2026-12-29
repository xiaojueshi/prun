/**
 * 与 `mise` 解耦的跨平台多源运行环境管理与版本解析引擎（参见 ADR-0006）。
 *
 * 能力边界：
 * 1. **手动自定义路径（`custom`）**：持久化于 `~/.prun/runtimes.json`，用户可登记任意本地
 *    JDK / Node / Maven / Gradle / Bun / pnpm 安装目录，保存时自动探测真实版本号；
 * 2. **无 `mise` 本地自动发现**：跨平台扫描系统标准安装目录及常见版本管理器（macOS `JavaVirtualMachines`
 *    / `java_home`、Linux `/usr/lib/jvm`、Windows `Program Files\Java|Eclipse Adoptium|Microsoft|Zulu`、
 *    `~/.jdks`、`~/.sdkman`、`~/.jenv`、`~/.nvm`、`fnm`、`volta`、`~/.asdf`）；
 * 3. **可选 `mise` 融合**：本机存在 `mise` 时合并其已装版本，并支持未安装版本自动下载；
 * 4. **彻底防冲突注入**：自定义/本地发现条目与 `mise` 混用时，目标工具的 `bin` 目录强制前置到
 *    `PATH` 最顶端并覆写 `JAVA_HOME`/`JDK_HOME`/`MAVEN_HOME`/`GRADLE_HOME`，绝不互相打架。
 *
 * @module core/runtime
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { MiseManager } from './mise.ts'

/** 受管理的标准运行时工具 ID。 */
export type RuntimeToolId = 'java' | 'node' | 'bun' | 'pnpm' | 'maven' | 'gradle'

/** 运行环境条目来源类型。 */
export type RuntimeSource =
  | 'custom'
  | 'system'
  | 'sdkman'
  | 'nvm'
  | 'fnm'
  | 'volta'
  | 'jenv'
  | 'asdf'
  | 'mise'

/** 用户手动登记并持久化于 `~/.prun/runtimes.json` 的自定义运行环境记录。 */
export interface CustomRuntimeRecord {
  readonly id: string
  readonly tool: RuntimeToolId
  readonly label: string
  readonly version: string
  readonly homePath: string
  readonly binDir: string
  readonly addedAt: number
}

/** 运行环境持久化配置文件结构（`~/.prun/runtimes.json`）。 */
export interface RuntimeConfigFile {
  readonly version: 1
  readonly custom: readonly CustomRuntimeRecord[]
  /** `prun` 级全局默认运行版本（仅影响 `prun` 启动的服务，绝不修改本机 `mise.toml`）。 */
  readonly defaults: Readonly<Record<string, string>>
}

/** 面向前端与解析器的统一运行环境条目视图。 */
export interface RuntimeEntry {
  readonly id: string
  readonly tool: RuntimeToolId
  readonly label: string
  readonly version: string
  readonly homePath: string
  readonly binDir: string
  readonly executablePath: string
  readonly source: RuntimeSource
  readonly active?: boolean
}

/** 运行环境管理页面总览快照。 */
export interface RuntimeOverview {
  readonly supportedTools: readonly RuntimeToolId[]
  readonly tools: Record<RuntimeToolId, RuntimeEntry[]>
  readonly custom: readonly CustomRuntimeRecord[]
  readonly defaults: Readonly<Record<string, string>>
  readonly miseAvailable: boolean
  readonly miseVersion: string | null
}

/** 单工具元数据规范。 */
interface RuntimeToolSpec {
  readonly id: RuntimeToolId
  readonly executable: string
  readonly windowsExecutables: readonly string[]
  readonly versionArgs: readonly string[]
  readonly homeEnvVar?: string
  readonly extraHomeEnvVars?: readonly string[]
}

/** 支持管理的标准运行时工具顺序列表。 */
export const SUPPORTED_RUNTIME_TOOLS: readonly RuntimeToolId[] = [
  'java',
  'maven',
  'gradle',
  'node',
  'bun',
  'pnpm',
]

const TOOL_SPECS: Readonly<Record<RuntimeToolId, RuntimeToolSpec>> = {
  java: {
    id: 'java',
    executable: 'java',
    windowsExecutables: ['java.exe'],
    versionArgs: ['-version'],
    homeEnvVar: 'JAVA_HOME',
    extraHomeEnvVars: ['JDK_HOME'],
  },
  maven: {
    id: 'maven',
    executable: 'mvn',
    windowsExecutables: ['mvn.cmd', 'mvn.bat', 'mvn'],
    versionArgs: ['-v'],
    homeEnvVar: 'MAVEN_HOME',
  },
  gradle: {
    id: 'gradle',
    executable: 'gradle',
    windowsExecutables: ['gradle.bat', 'gradle'],
    versionArgs: ['--version'],
    homeEnvVar: 'GRADLE_HOME',
  },
  node: {
    id: 'node',
    executable: 'node',
    windowsExecutables: ['node.exe'],
    versionArgs: ['-v'],
  },
  bun: {
    id: 'bun',
    executable: 'bun',
    windowsExecutables: ['bun.exe'],
    versionArgs: ['--version'],
  },
  pnpm: {
    id: 'pnpm',
    executable: 'pnpm',
    windowsExecutables: ['pnpm.cmd', 'pnpm.exe', 'pnpm'],
    versionArgs: ['--version'],
  },
}

/** 解析单个运行环境请求的结果。 */
export interface ResolvedRuntimeEnvResult {
  /** 合并后的完整环境变量表（可直接传给子进程，已处理防冲突前置 PATH 与 JAVA_HOME 覆写）。 */
  readonly env: Record<string, string>
  /** 每个工具实际生效的解析摘要（用于调试与展示）。 */
  readonly resolved: Record<string, { spec: string; source: RuntimeSource | 'path'; homePath?: string; version?: string }>
  /** 在只读扫描阶段检测到尚未安装、启动时将通过 `mise` 自动安装的条目。 */
  readonly pendingInstall: readonly { tool: RuntimeToolId; version: string }[]
}

const DISCOVER_TTL_MS = 30_000

/**
 * 校验并清洗 `toolVersions` 映射表（过滤非法工具名与空值）。
 *
 * @param raw 原始输入对象
 * @returns 规范化后的 `tool -> spec` 映射
 */
export function sanitizeToolVersions(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase()
    if (!isRuntimeToolId(key)) continue
    if (typeof rawVal !== 'string') continue
    const val = rawVal.trim()
    if (val.length === 0 || val.length > 500 || val.includes('\n') || val.includes('\0')) continue
    out[key] = val
  }
  return out
}

/**
 * 判断字符串是否为受支持的运行时工具 ID。
 *
 * @param value 待检查字符串
 * @returns 合法工具 ID 返回 `true`
 */
export function isRuntimeToolId(value: string): value is RuntimeToolId {
  return (SUPPORTED_RUNTIME_TOOLS as readonly string[]).includes(value)
}

/**
 * 判断一个版本声明值是否为本地文件系统路径（绝对路径或 `~/` 开头）。
 *
 * @param spec 版本号或路径字符串
 * @returns 若为本地路径返回 `true`
 */
export function isPathRuntimeSpec(spec: string): boolean {
  const trimmed = spec.trim()
  if (trimmed.length === 0) return false
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true
  if (isAbsolute(trimmed)) return true
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true
  return false
}

/**
 * 判断候选版本号是否满足用户请求的版本表达式（支持 `8` 匹配 `1.8.0_402` / `8.0.412` / `temurin-8.0.412` 等）。
 *
 * @param candidateVersion 候选运行环境的实际版本号（如 `1.8.0_402`、`21.0.13+9.0.LTS`、`20.11.1`）
 * @param requestedSpec 用户请求的版本表达式（如 `8`、`17`、`21`、`20.11`、`temurin-8`）
 * @param candidateLabel 可选候选标签名（如 `temurin-8`）
 * @returns 匹配返回 `true`
 */
export function matchRuntimeVersionSpec(
  candidateVersion: string,
  requestedSpec: string,
  candidateLabel?: string,
): boolean {
  const req = requestedSpec.trim().toLowerCase().replace(/^v(?=\d)/, '')
  const ver = candidateVersion.trim().toLowerCase().replace(/^v(?=\d)/, '')
  const lbl = (candidateLabel ?? '').trim().toLowerCase()
  if (req.length === 0) return false

  if (ver === req || lbl === req) return true
  if (ver.startsWith(`${req}.`) || ver.startsWith(`${req}_`) || ver.startsWith(`${req}+`) || ver.startsWith(`${req}-`)) {
    return true
  }
  if (lbl.length > 0 && (lbl.startsWith(`${req}.`) || lbl.startsWith(`${req}-`) || lbl.includes(`-${req}`))) {
    return true
  }

  // Java 8 经典兼容：用户输入 `8` 匹配 `1.8.0_xxx`；输入 `1.8` 匹配 `8.0.xxx`。
  if (req === '8' && (ver.startsWith('1.8.') || ver === '1.8')) return true
  if ((req === '1.8' || req.startsWith('1.8.')) && (ver.startsWith('8.') || ver === '8')) return true

  // 候选版本本身带发行商前缀（如 `temurin-17.0.11+9`、`zulu-8.78.0.19`）时，剥离前缀再匹配纯版本号。
  const strippedVer = ver.replace(/^[a-z][a-z0-9]*[-_](?=\d)/, '')
  if (strippedVer !== ver && matchRuntimeVersionSpec(strippedVer, req)) {
    return true
  }

  // 支持 `temurin-21` 等带发行商前缀的模糊匹配。
  const numericTail = /[-_](\d+(?:\.\d+)*)$/.exec(req)?.[1]
  if (numericTail !== undefined && matchRuntimeVersionSpec(ver, numericTail)) {
    const vendor = req.slice(0, req.length - numericTail.length - 1)
    if (lbl.includes(vendor) || ver.includes(vendor)) return true
  }

  return false
}

/**
 * 跨平台多源运行环境管理器（整合自定义路径、本机自动发现与可选 `mise`）。
 */
export class RuntimeManager {
  private readonly configFile: string
  private readonly mise: MiseManager
  private readonly platform: NodeJS.Platform
  private readonly isWindows: boolean

  private configCache: RuntimeConfigFile | null = null
  private overviewCache: { at: number; value: RuntimeOverview } | null = null
  private localCache: { at: number; entries: RuntimeEntry[] } | null = null

  /**
   * 创建运行环境管理器。
   *
   * @param options 配置文件路径、`MiseManager` 与平台标识
   */
  constructor(options: {
    readonly configFile: string
    readonly mise: MiseManager
    readonly platform?: NodeJS.Platform
  }) {
    this.configFile = options.configFile
    this.mise = options.mise
    this.platform = options.platform ?? process.platform
    this.isWindows = this.platform === 'win32'
  }

  /** 清空所有运行环境发现与配置缓存。 */
  invalidate(): void {
    this.configCache = null
    this.overviewCache = null
    this.localCache = null
    this.mise.invalidateAll()
  }

  /**
   * 读取 `~/.prun/runtimes.json` 配置（含自定义条目与 `prun` 全局默认版本）。
   *
   * @returns 规范化配置对象
   */
  async loadConfig(): Promise<RuntimeConfigFile> {
    if (this.configCache !== null) return this.configCache
    try {
      const text = await readFile(this.configFile, 'utf8')
      const parsed = JSON.parse(text) as Partial<RuntimeConfigFile>
      const custom: CustomRuntimeRecord[] = Array.isArray(parsed.custom)
        ? parsed.custom.filter(isCustomRuntimeRecord)
        : []
      const defaults = sanitizeToolVersions(parsed.defaults)
      this.configCache = { version: 1, custom, defaults }
      return this.configCache
    } catch {
      this.configCache = { version: 1, custom: [], defaults: {} }
      return this.configCache
    }
  }

  /**
   * 校验并登记一个用户自定义运行环境路径到 `~/.prun/runtimes.json`。
   *
   * 自动处理 macOS `.jdk/Contents/Home`、`bin` 子目录与真实版本号探测。
   *
   * @param input 工具 ID、目录路径与可选展示名称
   * @returns 保存后的自定义记录与最新总览
   * @throws 当工具名非法、目录不存在或找不到对应可执行文件时抛出错误
   */
  async addCustomRuntime(input: {
    readonly tool: string
    readonly path: string
    readonly label?: string
  }): Promise<{ record: CustomRuntimeRecord; overview: RuntimeOverview }> {
    const toolId = input.tool.trim().toLowerCase()
    if (!isRuntimeToolId(toolId)) {
      throw new Error(`不支持的运行时工具类型：${input.tool}（支持：${SUPPORTED_RUNTIME_TOOLS.join(', ')}）`)
    }
    const inspected = await this.inspectRuntimePath(toolId, input.path)
    const label = typeof input.label === 'string' && input.label.trim().length > 0
      ? input.label.trim().slice(0, 60)
      : `${toolId}-${inspected.version}`

    const current = await this.loadConfig()
    // 同一工具同一 homePath 更新而非重复插入。
    const existing = current.custom.find((c) => c.tool === toolId && c.homePath === inspected.homePath)
    const record: CustomRuntimeRecord = {
      id: existing?.id ?? `custom:${randomUUID().slice(0, 8)}`,
      tool: toolId,
      label,
      version: inspected.version,
      homePath: inspected.homePath,
      binDir: inspected.binDir,
      addedAt: existing?.addedAt ?? Date.now(),
    }

    const nextCustom = existing !== undefined
      ? current.custom.map((c) => (c.id === existing.id ? record : c))
      : [...current.custom, record]

    await this.saveConfig({ version: 1, custom: nextCustom, defaults: current.defaults })
    this.overviewCache = null
    return { record, overview: await this.getOverview() }
  }

  /**
   * 删除一条用户自定义运行环境记录（若正被 `prun` 全局默认引用则一并清除）。
   *
   * @param id 自定义记录 ID
   * @returns 删除后的最新总览
   */
  async removeCustomRuntime(id: string): Promise<RuntimeOverview> {
    const trimmed = id.trim()
    const current = await this.loadConfig()
    const nextCustom = current.custom.filter((c) => c.id !== trimmed)
    const nextDefaults: Record<string, string> = { ...current.defaults }
    for (const [tool, spec] of Object.entries(nextDefaults)) {
      if (spec === trimmed) delete nextDefaults[tool]
    }
    await this.saveConfig({ version: 1, custom: nextCustom, defaults: nextDefaults })
    this.overviewCache = null
    return this.getOverview()
  }

  /**
   * 设置或清除某个工具的 `prun` 全局默认版本（不修改本机 `mise.toml` 或 Shell 配置）。
   *
   * @param tool 工具 ID
   * @param spec 版本号、自定义 ID 或本地路径；传 `null`/空字符串表示清除默认回归系统/`mise`
   * @returns 最新运行环境总览
   */
  async setPrunDefault(tool: string, spec: string | null): Promise<RuntimeOverview> {
    const toolId = tool.trim().toLowerCase()
    if (!isRuntimeToolId(toolId)) {
      throw new Error(`不支持的运行时工具类型：${tool}`)
    }
    const current = await this.loadConfig()
    const nextDefaults: Record<string, string> = { ...current.defaults }
    const cleaned = typeof spec === 'string' ? spec.trim() : ''
    if (cleaned.length === 0) {
      delete nextDefaults[toolId]
    } else {
      if (isPathRuntimeSpec(cleaned)) {
        await this.inspectRuntimePath(toolId, cleaned)
      }
      nextDefaults[toolId] = cleaned
    }
    await this.saveConfig({ version: 1, custom: current.custom, defaults: nextDefaults })
    this.overviewCache = null
    return this.getOverview()
  }

  /**
   * 汇总本机全部来源的运行环境视图（自定义 > 本机多源扫描 > `mise`）。
   *
   * @param options.refresh 是否绕过 30 秒缓存强制重新扫描
   * @returns 统一运行环境总览
   */
  async getOverview(options: { refresh?: boolean } = {}): Promise<RuntimeOverview> {
    if (options.refresh !== true && this.overviewCache !== null && Date.now() - this.overviewCache.at < DISCOVER_TTL_MS) {
      return this.overviewCache.value
    }

    const [config, localEntries, miseProbe, miseInstalled] = await Promise.all([
      this.loadConfig(),
      this.discoverLocalRuntimes(options.refresh === true),
      this.mise.probeCommand('mise'),
      this.mise.listInstalledEntries(),
    ])

    const tools = {} as Record<RuntimeToolId, RuntimeEntry[]>
    for (const toolId of SUPPORTED_RUNTIME_TOOLS) {
      tools[toolId] = []
    }

    const seenByTool = new Map<RuntimeToolId, Set<string>>()
    const pushEntry = (entry: RuntimeEntry): void => {
      let seen = seenByTool.get(entry.tool)
      if (seen === undefined) {
        seen = new Set()
        seenByTool.set(entry.tool, seen)
      }
      const dedupeKey = `${entry.source}:${entry.homePath}`
      if (seen.has(dedupeKey)) return
      seen.add(dedupeKey)
      tools[entry.tool].push(entry)
    }

    // 1. 最高优先级：用户手动登记的自定义运行环境。
    for (const rec of config.custom) {
      const exe = this.findExecutableInBin(rec.tool, rec.binDir)
      pushEntry({
        id: rec.id,
        tool: rec.tool,
        label: rec.label,
        version: rec.version,
        homePath: rec.homePath,
        binDir: rec.binDir,
        executablePath: exe ?? join(rec.binDir, TOOL_SPECS[rec.tool].executable),
        source: 'custom',
      })
    }

    // 2. 次优先级：本机无 mise 自动发现的运行环境。
    for (const entry of localEntries) {
      pushEntry(entry)
    }

    // 3. 可选增强：本机 mise 已安装运行环境。
    for (const m of miseInstalled) {
      if (!isRuntimeToolId(m.tool)) continue
      const binDir = this.resolveBinDirFromHome(m.tool, m.installPath)
      if (binDir === null) continue
      const exe = this.findExecutableInBin(m.tool, binDir)
      if (exe === null) continue
      pushEntry({
        id: `mise:${m.tool}@${m.version}`,
        tool: m.tool,
        label: m.version,
        version: m.version,
        homePath: m.installPath,
        binDir,
        executablePath: exe,
        source: 'mise',
        active: m.active,
      })
    }

    const overview: RuntimeOverview = {
      supportedTools: SUPPORTED_RUNTIME_TOOLS,
      tools,
      custom: config.custom,
      defaults: config.defaults,
      miseAvailable: miseProbe.ok,
      miseVersion: miseProbe.version,
    }
    this.overviewCache = { at: Date.now(), value: overview }
    return overview
  }

  /**
   * 计算给定工作目录与版本覆写表（`prun 默认 < 工作区默认 < 单项目覆写`）对应的最终运行时环境变量。
   *
   * 冲突消解保证：
   * - 自定义/本地发现的工具与 `mise` 混用时，强制前置目标 `binDir` 到 `PATH` 最顶端并覆写
   *   `JAVA_HOME`/`JDK_HOME`/`MAVEN_HOME`/`GRADLE_HOME`，彻底压过 `mise` 目录与 shims；
   * - 未安装版本在 `autoInstall=true` 且本机有 `mise` 时自动下载安装；无 `mise` 时给出清晰报错与本地可用版本列表。
   *
   * @param options.cwd 启动工作目录
   * @param options.workspaceToolVersions 工作区级默认版本覆盖
   * @param options.projectToolVersions 单项目级版本覆盖
   * @param options.autoInstall 遇到未安装版本且有 `mise` 时是否自动 `mise install`（启动服务时传 `true`，扫描阶段传 `false`）
   * @param options.strict 找不到指定版本时是否抛出错误（启动服务时传 `true`，扫描探测时传 `false`）
   * @param options.onInstallOutput 自动安装时的实时输出回调
   * @returns 最终可注入子进程的环境变量与解析摘要
   */
  async resolveRuntimeEnv(options: {
    readonly cwd: string
    readonly workspaceToolVersions?: Readonly<Record<string, string>> | null
    readonly projectToolVersions?: Readonly<Record<string, string>> | null
    readonly autoInstall?: boolean
    readonly strict?: boolean
    readonly onInstallOutput?: (chunk: string) => void
  }): Promise<ResolvedRuntimeEnvResult> {
    const overview = await this.getOverview()
    const mergedSpecs: Record<string, string> = {
      ...overview.defaults,
      ...(options.workspaceToolVersions ?? {}),
      ...(options.projectToolVersions ?? {}),
    }

    const directOverrides: Array<{ tool: RuntimeToolId; homePath: string; binDir: string; source: RuntimeSource | 'path'; version: string; spec: string }> = []
    const miseToolSpecs: string[] = []
    const pendingInstall: Array<{ tool: RuntimeToolId; version: string }> = []
    const resolved: ResolvedRuntimeEnvResult['resolved'] = {}

    for (const [rawTool, rawSpec] of Object.entries(mergedSpecs)) {
      if (!isRuntimeToolId(rawTool)) continue
      const spec = rawSpec.trim()
      if (spec.length === 0) continue

      // 1. 显式本地路径直填（最高优先，零外部依赖）。
      if (isPathRuntimeSpec(spec)) {
        try {
          const inspected = await this.inspectRuntimePath(rawTool, spec)
          directOverrides.push({
            tool: rawTool,
            homePath: inspected.homePath,
            binDir: inspected.binDir,
            source: 'path',
            version: inspected.version,
            spec,
          })
          resolved[rawTool] = { spec, source: 'path', homePath: inspected.homePath, version: inspected.version }
        } catch (error) {
          if (options.strict) throw error
        }
        continue
      }

      const candidates = overview.tools[rawTool] ?? []
      const matched = this.pickBestCandidate(candidates, spec)

      if (matched !== null) {
        if (matched.source === 'mise') {
          miseToolSpecs.push(`${rawTool}@${matched.version}`)
          resolved[rawTool] = { spec, source: 'mise', homePath: matched.homePath, version: matched.version }
        } else {
          directOverrides.push({
            tool: rawTool,
            homePath: matched.homePath,
            binDir: matched.binDir,
            source: matched.source,
            version: matched.version,
            spec,
          })
          resolved[rawTool] = { spec, source: matched.source, homePath: matched.homePath, version: matched.version }
        }
        continue
      }

      // 未在本地找到匹配版本：
      if (overview.miseAvailable) {
        if (options.autoInstall) {
          await this.mise.installToolVersion(rawTool, spec, options.onInstallOutput)
          this.invalidate()
          miseToolSpecs.push(`${rawTool}@${spec}`)
          resolved[rawTool] = { spec, source: 'mise', version: spec }
        } else {
          pendingInstall.push({ tool: rawTool, version: spec })
        }
      } else if (options.strict) {
        const availableDesc = candidates.length > 0
          ? candidates.map((c) => `${c.version}(${c.source})`).join('、')
          : '无'
        throw new Error(
          `找不到指定的运行环境 ${rawTool}@${spec}（当前电脑未安装 mise）。本机已发现版本：${availableDesc}。请在「运行环境管理」中登记本地安装目录路径、选择已装版本，或安装 mise 以启用自动下载。`,
        )
      }
    }

    // 先拉取基础环境（系统环境 + mise env 对非覆盖/mise 覆盖工具的计算结果）。
    const baseEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') baseEnv[k] = v
    }
    const miseEnv = await this.mise.getRuntimeEnv(options.cwd, miseToolSpecs)
    if (miseEnv !== undefined) {
      Object.assign(baseEnv, miseEnv)
    }

    // 再以最高优先级强制叠加自定义/本地发现工具：前置 binDir 到 PATH 顶端并覆写 *_HOME。
    if (directOverrides.length > 0) {
      const prependBins: string[] = []
      for (const ov of directOverrides) {
        if (!prependBins.includes(ov.binDir)) {
          prependBins.push(ov.binDir)
        }
        const toolSpec = TOOL_SPECS[ov.tool]
        if (toolSpec.homeEnvVar !== undefined) {
          baseEnv[toolSpec.homeEnvVar] = ov.homePath
        }
        for (const extra of toolSpec.extraHomeEnvVars ?? []) {
          baseEnv[extra] = ov.homePath
        }
        // 清理可能残留的 mise 单工具版本环境变量，避免与自定义/本地路径覆写打架。
        delete baseEnv[`MISE_${ov.tool.toUpperCase()}_VERSION`]
      }
      const existingPath = baseEnv.PATH ?? baseEnv.Path ?? ''
      const nextPath = existingPath.length > 0
        ? `${prependBins.join(delimiter)}${delimiter}${existingPath}`
        : prependBins.join(delimiter)
      baseEnv.PATH = nextPath
      if (this.isWindows && 'Path' in baseEnv) {
        baseEnv.Path = nextPath
      }
    }

    return { env: baseEnv, resolved, pendingInstall }
  }

  /**
   * 校验用户提供的本地运行环境目录并探测其真实版本号。
   *
   * @param tool 工具 ID
   * @param rawPath 目录路径（支持 `~/` 与 macOS `.jdk` 包根目录）
   * @returns `{ homePath, binDir, executablePath, version }`
   * @throws 当目录不存在或找不到对应可执行文件时抛出错误
   */
  async inspectRuntimePath(
    tool: RuntimeToolId,
    rawPath: string,
  ): Promise<{ homePath: string; binDir: string; executablePath: string; version: string }> {
    const trimmed = rawPath.trim()
    if (trimmed.length === 0) {
      throw new Error('请提供有效的本地安装目录路径')
    }
    const expanded = trimmed === '~'
      ? os.homedir()
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(os.homedir(), trimmed.slice(2))
        : trimmed
    let candidate = resolve(expanded)

    const info = await stat(candidate).catch(() => null)
    if (info === null || !info.isDirectory()) {
      throw new Error(`目录不存在或无法访问：${candidate}`)
    }

    // macOS JDK 安装包（如 xxx.jdk）自动进入 Contents/Home。
    if (tool === 'java' && existsSync(join(candidate, 'Contents', 'Home'))) {
      candidate = join(candidate, 'Contents', 'Home')
    }

    // 允许用户既可填工具根目录（含 bin/），也可直接填 bin 目录本身。
    let homePath = candidate
    let binDir = this.resolveBinDirFromHome(tool, candidate)
    if (binDir === null && basename(candidate).toLowerCase() === 'bin') {
      const parent = dirname(candidate)
      if (this.findExecutableInBin(tool, candidate) !== null) {
        homePath = parent
        binDir = candidate
      }
    }
    if (binDir === null) {
      throw new Error(`在 ${candidate}（及其 bin 子目录）中未找到 ${TOOL_SPECS[tool].executable} 可执行文件`)
    }
    const executablePath = this.findExecutableInBin(tool, binDir)
    if (executablePath === null) {
      throw new Error(`在 ${binDir} 中找不到可执行的 ${TOOL_SPECS[tool].executable}`)
    }

    const version = await this.probeExecutableVersion(tool, executablePath, homePath)
    return { homePath, binDir, executablePath, version }
  }

  // ---------------------------------------------------------------- 内部实现

  private pickBestCandidate(candidates: readonly RuntimeEntry[], spec: string): RuntimeEntry | null {
    // 1. 精确 ID 命中（例如 `custom:a1b2c3d4` 或 `mise:java@21`）。
    const byId = candidates.find((c) => c.id === spec)
    if (byId !== undefined) return byId

    // 2. 按来源优先级分组匹配（custom > 本机自动发现 > mise）。
    const tiers: RuntimeEntry[][] = [
      candidates.filter((c) => c.source === 'custom'),
      candidates.filter((c) => c.source !== 'custom' && c.source !== 'mise'),
      candidates.filter((c) => c.source === 'mise'),
    ]
    for (const tier of tiers) {
      const exact = tier.find((c) => c.label.toLowerCase() === spec.toLowerCase() || c.version.toLowerCase() === spec.toLowerCase())
      if (exact !== undefined) return exact
      const matched = tier.find((c) => matchRuntimeVersionSpec(c.version, spec, c.label))
      if (matched !== undefined) return matched
    }
    return null
  }

  private async discoverLocalRuntimes(forceRefresh: boolean): Promise<RuntimeEntry[]> {
    if (!forceRefresh && this.localCache !== null && Date.now() - this.localCache.at < DISCOVER_TTL_MS) {
      return this.localCache.entries
    }

    const home = os.homedir()
    const scanJobs: Array<{ tool: RuntimeToolId; source: RuntimeSource; dir: string; childSubdir?: string }> = []

    // Java 跨平台常见安装位置
    if (this.platform === 'darwin') {
      scanJobs.push(
        { tool: 'java', source: 'system', dir: '/Library/Java/JavaVirtualMachines', childSubdir: 'Contents/Home' },
        { tool: 'java', source: 'system', dir: join(home, 'Library', 'Java', 'JavaVirtualMachines'), childSubdir: 'Contents/Home' },
      )
    } else if (this.platform === 'linux') {
      scanJobs.push({ tool: 'java', source: 'system', dir: '/usr/lib/jvm' })
    } else if (this.isWindows) {
      const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
      scanJobs.push(
        { tool: 'java', source: 'system', dir: join(pf, 'Java') },
        { tool: 'java', source: 'system', dir: join(pf, 'Eclipse Adoptium') },
        { tool: 'java', source: 'system', dir: join(pf, 'Microsoft') },
        { tool: 'java', source: 'system', dir: join(pf, 'Zulu') },
        { tool: 'java', source: 'system', dir: join(pf, 'BellSoft') },
      )
    }
    scanJobs.push(
      { tool: 'java', source: 'system', dir: join(home, '.jdks') },
      { tool: 'java', source: 'sdkman', dir: join(home, '.sdkman', 'candidates', 'java') },
      { tool: 'java', source: 'jenv', dir: join(home, '.jenv', 'versions') },
      { tool: 'java', source: 'asdf', dir: join(home, '.asdf', 'installs', 'java') },
      // Maven / Gradle via sdkman
      { tool: 'maven', source: 'sdkman', dir: join(home, '.sdkman', 'candidates', 'maven') },
      { tool: 'gradle', source: 'sdkman', dir: join(home, '.sdkman', 'candidates', 'gradle') },
      // Node via nvm / fnm / volta / asdf
      { tool: 'node', source: 'nvm', dir: process.env.NVM_DIR ? join(process.env.NVM_DIR, 'versions', 'node') : join(home, '.nvm', 'versions', 'node') },
      { tool: 'node', source: 'fnm', dir: join(home, '.local', 'share', 'fnm', 'node-versions'), childSubdir: 'installation' },
      { tool: 'node', source: 'fnm', dir: join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), childSubdir: 'installation' },
      { tool: 'node', source: 'volta', dir: join(home, '.volta', 'tools', 'image', 'node') },
      { tool: 'node', source: 'asdf', dir: join(home, '.asdf', 'installs', 'nodejs') },
    )
    if (this.isWindows && process.env.NVM_HOME) {
      scanJobs.push({ tool: 'node', source: 'nvm', dir: process.env.NVM_HOME })
    }

    const candidates: Array<{ tool: RuntimeToolId; source: RuntimeSource; homePath: string; fallbackLabel: string }> = []
    const seenPaths = new Set<string>()

    const addCandidate = (tool: RuntimeToolId, source: RuntimeSource, homePath: string, fallbackLabel: string): void => {
      const norm = resolve(homePath)
      const key = `${tool}:${norm}`
      if (seenPaths.has(key)) return
      seenPaths.add(key)
      candidates.push({ tool, source, homePath: norm, fallbackLabel })
    }

    for (const job of scanJobs) {
      let entries
      try {
        entries = await readdir(job.dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'current' || entry.name === 'system') continue
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
        const childPath = join(job.dir, entry.name)
        const targetHome = job.childSubdir && existsSync(join(childPath, job.childSubdir))
          ? join(childPath, job.childSubdir)
          : childPath
        addCandidate(job.tool, job.source, targetHome, entry.name)
      }
    }

    // 若环境变量 JAVA_HOME 已设置且不在上述列表，也加入作为 system 候选。
    if (process.env.JAVA_HOME && existsSync(process.env.JAVA_HOME)) {
      addCandidate('java', 'system', process.env.JAVA_HOME, basename(process.env.JAVA_HOME))
    }

    // 并发探测候选条目版本号（单次扫描上限 40 个防极端目录耗时）。
    const found: RuntimeEntry[] = []
    await Promise.all(
      candidates.slice(0, 40).map(async (item) => {
        const binDir = this.resolveBinDirFromHome(item.tool, item.homePath)
        if (binDir === null) return
        const exe = this.findExecutableInBin(item.tool, binDir)
        if (exe === null) return
        const version = await this.probeExecutableVersion(item.tool, exe, item.homePath)
        found.push({
          id: `${item.source}:${item.tool}@${version}:${item.fallbackLabel}`,
          tool: item.tool,
          label: item.fallbackLabel,
          version,
          homePath: item.homePath,
          binDir,
          executablePath: exe,
          source: item.source,
        })
      }),
    )

    found.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))
    this.localCache = { at: Date.now(), entries: found }
    return found
  }

  private resolveBinDirFromHome(tool: RuntimeToolId, homePath: string): string | null {
    const binSub = join(homePath, 'bin')
    if (this.findExecutableInBin(tool, binSub) !== null) return binSub
    if (this.findExecutableInBin(tool, homePath) !== null) return homePath
    // 兼容 mise 某些 tarball 解压自带一层子目录（如 apache-maven-3.9.16/bin）。
    try {
      const subDirs = existsSync(homePath) ? readdirSyncSafe(homePath) : []
      for (const sub of subDirs) {
        const nestedBin = join(homePath, sub, 'bin')
        if (this.findExecutableInBin(tool, nestedBin) !== null) return nestedBin
      }
    } catch {
      // 忽略读取异常。
    }
    return null
  }

  private findExecutableInBin(tool: RuntimeToolId, binDir: string): string | null {
    const spec = TOOL_SPECS[tool]
    const names = this.isWindows ? spec.windowsExecutables : [spec.executable]
    for (const name of names) {
      const candidate = join(binDir, name)
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  private async probeExecutableVersion(tool: RuntimeToolId, executablePath: string, homePath: string): Promise<string> {
    const spec = TOOL_SPECS[tool]
    try {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string') env[k] = v
      }
      if (spec.homeEnvVar !== undefined) env[spec.homeEnvVar] = homePath
      // 使用异步 Bun.spawn 真正并发探测并加超时保护，绝不阻塞 Daemon 主事件循环。
      const proc = Bun.spawn([executablePath, ...spec.versionArgs], {
        cwd: os.tmpdir(),
        stdout: 'pipe',
        stderr: 'pipe',
        env,
        windowsHide: true,
      })
      const timer = setTimeout(() => {
        try {
          proc.kill()
        } catch {
          // 忽略已退出进程。
        }
      }, 4_000)
      try {
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])
        await proc.exited
        const output = `${stdout}\n${stderr}`
        const parsed = extractVersionNumber(tool, output)
        if (parsed !== null) return parsed
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // 回退到目录名推断。
    }
    return basename(homePath)
  }

  private async saveConfig(config: RuntimeConfigFile): Promise<void> {
    await mkdir(dirname(this.configFile), { recursive: true })
    const tmp = `${this.configFile}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
      await rename(tmp, this.configFile)
      this.configCache = config
    } catch (error) {
      await unlink(tmp).catch(() => undefined)
      throw error
    }
  }
}

function readdirSyncSafe(dir: string): string[] {
  try {
    const { readdirSync } = require('node:fs') as typeof import('node:fs')
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .slice(0, 6)
  } catch {
    return []
  }
}

function extractVersionNumber(tool: RuntimeToolId, rawOutput: string): string | null {
  if (tool === 'java') {
    const quoted = /version\s+"([^"]+)"/i.exec(rawOutput)
    if (quoted?.[1]) return quoted[1].trim()
  }
  if (tool === 'maven') {
    const mvn = /Apache Maven\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/i.exec(rawOutput)
    if (mvn?.[1]) return mvn[1].trim()
  }
  if (tool === 'gradle') {
    const gr = /Gradle\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?[^\s]*)/i.exec(rawOutput)
    if (gr?.[1]) return gr[1].trim()
  }
  const generic = /v?([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[._+-][0-9A-Za-z.-]+)?)/.exec(rawOutput)
  return generic?.[1] ?? null
}

function isCustomRuntimeRecord(value: unknown): value is CustomRuntimeRecord {
  if (value === null || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return typeof rec.id === 'string'
    && typeof rec.tool === 'string'
    && isRuntimeToolId(rec.tool)
    && typeof rec.label === 'string'
    && typeof rec.version === 'string'
    && typeof rec.homePath === 'string'
    && typeof rec.binDir === 'string'
}
