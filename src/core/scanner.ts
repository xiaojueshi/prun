/**
 * 工作区项目扫描器。
 *
 * 特性：
 * - 默认目录扫描深度 `4`（支持工作区级配置 `1–8`），结合 Maven `<modules>` 显式声明辅助发现深层模块；
 * - TTL 缓存（默认 8 秒）与 in-flight 并发去重，防止多客户端同时刷新引发磁盘风暴；
 * - 按每个任务的实际 `launchCwd` 探测工具链与 JDK（配合 {@link MiseManager} 环境签名缓存），
 *   正确支持同一微服务仓库内不同子服务使用不同 JDK 版本。
 *
 * @module core/scanner
 */

import { readdir } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import type { PlatformAdapter } from '../supervisor/platform.ts'
import type { MiseManager } from './mise.ts'
import type { RuntimeManager } from './runtime.ts'
import type { PrunStore } from './store.ts'
import {
  IGNORED_DIRECTORIES,
  TOOLCHAINS,
  detectProjectsInDirectory,
  type AggregatorContext,
  type ToolchainAdapter,
} from './toolchains/index.ts'
import type { ProjectDescriptor, ProjectTask, WorkspaceDefaults, WorkspaceScanResult } from './types.ts'

/** 默认目录扫描深度。 */
export const DEFAULT_SCAN_DEPTH = 4
/** 单工作区最大识别项目数。 */
export const DEFAULT_MAX_PROJECTS = 200
/** 扫描缓存有效期（毫秒）。 */
const SCAN_TTL_MS = 8000

/** 扫描器构造参数。 */
export interface WorkspaceScannerOptions {
  readonly store: PrunStore
  readonly mise: MiseManager
  readonly runtime?: RuntimeManager
  readonly platform: PlatformAdapter
  readonly adapters?: readonly ToolchainAdapter[]
  readonly defaultScanDepth?: number
  readonly maxProjects?: number
}

interface QueueItem {
  dir: string
  depth: number
  group: string
  aggregator: Omit<AggregatorContext, 'modulePath'> | null
  /** 来自 Maven `<modules>` 显式声明的节点允许突破常规深度上限继续扫描。 */
  explicitModule?: boolean
}

/**
 * 工作区扫描器（带 TTL 缓存与 in-flight 并发去重）。
 */
export class WorkspaceScanner {
  private readonly store: PrunStore
  private readonly mise: MiseManager
  private readonly runtime?: RuntimeManager
  private readonly platform: PlatformAdapter
  private readonly adapters: readonly ToolchainAdapter[]
  private readonly defaultScanDepth: number
  private readonly maxProjects: number

  private readonly cache = new Map<string, { at: number; value: WorkspaceScanResult }>()
  private readonly inFlight = new Map<string, Promise<WorkspaceScanResult>>()

  /**
   * 创建工作区扫描器实例。
   *
   * @param options 依赖与扫描上限配置
   */
  constructor(options: WorkspaceScannerOptions) {
    this.store = options.store
    this.mise = options.mise
    this.runtime = options.runtime
    this.platform = options.platform
    this.adapters = options.adapters ?? TOOLCHAINS
    this.defaultScanDepth = options.defaultScanDepth ?? DEFAULT_SCAN_DEPTH
    this.maxProjects = options.maxProjects ?? DEFAULT_MAX_PROJECTS
  }

  /**
   * 失效指定工作区或全部工作区的扫描缓存。
   *
   * @param root 可选工作区路径；省略时清空全部缓存
   */
  invalidate(root?: string): void {
    if (root === undefined) {
      this.cache.clear()
      return
    }
    this.cache.delete(resolve(root))
  }

  /**
   * 扫描指定工作区内的全部工程（支持 TTL 缓存与并发去重）。
   *
   * @param root 工作区根目录路径
   * @param options.refresh 传 `true` 时绕过缓存强制重新扫描
   * @param options.scanDepth 可选显式扫描深度（1–8）
   * @returns 扫描结果快照
   */
  async scan(
    root: string,
    options: { refresh?: boolean; scanDepth?: number } = {},
  ): Promise<WorkspaceScanResult> {
    const normalized = resolve(root)
    if (options.refresh !== true) {
      const cached = this.cache.get(normalized)
      if (cached !== undefined && Date.now() - cached.at < SCAN_TTL_MS) {
        return cached.value
      }
      const pending = this.inFlight.get(normalized)
      if (pending !== undefined) return pending
    }

    const workspaces = await this.store.listWorkspaces()
    const wsRecord = workspaces.find((entry) => entry.root === normalized)
    const depth = clampInt(options.scanDepth ?? wsRecord?.scanDepth ?? this.defaultScanDepth, 1, 8, this.defaultScanDepth)

    const task = this.executeScan(normalized, depth, wsRecord?.defaults)
      .then((value) => {
        this.cache.set(normalized, { at: Date.now(), value })
        return value
      })
      .finally(() => {
        if (this.inFlight.get(normalized) === task) {
          this.inFlight.delete(normalized)
        }
      })

    this.inFlight.set(normalized, task)
    return task
  }

  private async executeScan(
    root: string,
    scanDepth: number,
    workspaceDefaults?: WorkspaceDefaults,
  ): Promise<WorkspaceScanResult> {
    const projects: ProjectDescriptor[] = []
    const seenProjectIds = new Set<string>()
    const settings = await this.store.loadProjectSettings(root)
    const runtimeConfig = this.runtime !== undefined ? await this.runtime.loadConfig() : null
    const prunToolDefaults = runtimeConfig?.defaults ?? {}
    const queue: QueueItem[] = [{ dir: root, depth: 0, group: '', aggregator: null }]
    const visited = new Set<string>()
    const isWindows = this.platform.platform === 'win32'

    while (queue.length > 0 && projects.length < this.maxProjects) {
      const item = queue.shift()!
      const canonicalDir = resolve(item.dir)
      if (visited.has(canonicalDir)) continue
      visited.add(canonicalDir)

      let entries
      try {
        entries = await readdir(canonicalDir, { withFileTypes: true })
      } catch {
        continue
      }

      const names = new Set(entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name))
      const relPath = relativePath(root, canonicalDir)
      const inherited: AggregatorContext | null = item.aggregator === null
        ? null
        : {
            ...item.aggregator,
            modulePath: canonicalDir === item.aggregator.dir
              ? '.'
              : relativePath(item.aggregator.dir, canonicalDir),
          }

      // 优先以 `${kind}:${relPath}` 查找项目设置；对前端同时兼容继承工作区默认 manager。
      const frontendSetting = settings[`frontend:${relPath}`]
      const javaSetting = settings[`java:${relPath}`]
      const drafts = await detectProjectsInDirectory(
        {
          dir: canonicalDir,
          names,
          aggregator: inherited,
          setting: names.has('pom.xml') || names.has('build.gradle') || names.has('build.gradle.kts')
            ? javaSetting
            : frontendSetting,
          workspaceDefaults,
          manager: frontendSetting?.manager ?? workspaceDefaults?.manager,
          platform: this.platform,
        },
        this.adapters,
      )

      let nextGroup = item.group
      let nextAggregator = item.aggregator

      for (const draft of drafts) {
        const id = `${draft.kind}:${relPath}`
        if (seenProjectIds.has(id)) continue
        seenProjectIds.add(id)

        const override = settings[id] ?? {}
        // 如果同一目录命中多种工具链，为该工具链重新精准匹配对应 setting（若上面传入不同）。
        const effectiveDraft = (draft.kind === 'frontend' && javaSetting !== undefined && frontendSetting !== undefined)
          ? (await detectProjectsInDirectory(
              {
                dir: canonicalDir,
                names,
                aggregator: inherited,
                setting: override,
                workspaceDefaults,
                manager: override.manager ?? workspaceDefaults?.manager,
                platform: this.platform,
              },
              this.adapters.filter((a) => a.id === draft.toolchainId),
            ))[0] ?? draft
          : draft

        const launchCwd = effectiveDraft.tasks.find((task) => typeof task.cwd === 'string')?.cwd ?? canonicalDir
        const effectiveToolVersions: Record<string, string> = {
          ...prunToolDefaults,
          ...(workspaceDefaults?.toolVersions ?? {}),
          ...(override.toolVersions ?? {}),
        }
        const hasVersionOverrides = Object.keys(effectiveToolVersions).length > 0
        const resolvedRuntime = this.runtime !== undefined && hasVersionOverrides
          ? await this.runtime.resolveRuntimeEnv({
              cwd: launchCwd,
              workspaceToolVersions: workspaceDefaults?.toolVersions,
              projectToolVersions: override.toolVersions,
              autoInstall: false,
              strict: false,
            })
          : null
        const probeEnv = resolvedRuntime?.env
        const pendingJavaInstall = resolvedRuntime?.pendingInstall.some((p) => p.tool === 'java') === true

        // 并发探测任务所需可执行命令与（Java 工程）对应目录的 JDK。
        const [javaStatus, taskStatuses] = await Promise.all([
          effectiveDraft.kind === 'java'
            ? pendingJavaInstall
              ? Promise.resolve({ ok: true, status: 'ok' as const, executable: 'java', version: effectiveToolVersions.java ?? null, hint: null })
              : this.mise.probeCommand('java', launchCwd, probeEnv)
            : Promise.resolve(null),
          Promise.all(
            effectiveDraft.tasks.map((task) =>
              this.mise.probeCommand(task.argv[0] ?? '', task.cwd ?? canonicalDir, probeEnv),
            ),
          ),
        ])

        const javaMissing = javaStatus !== null && !javaStatus.ok
        const tasks: ProjectTask[] = effectiveDraft.tasks.map((task, idx) => {
          const status = taskStatuses[idx]!
          const available = status.ok && !javaMissing
          return {
            id: task.id,
            label: task.label,
            argv: task.argv,
            cwd: task.cwd ?? canonicalDir,
            command: task.displayCommand ?? displayCommand(task.argv, root),
            mode: task.mode,
            service: task.mode === 'service',
            available,
            hint: available ? null : javaMissing ? javaStatus.hint : status.hint,
            ...(task.strategy !== undefined ? { strategy: task.strategy } : {}),
          }
        })

        // 自定义启动命令：置于最前，默认工作目录遵循项目计算出的 launchCwd（含 workingDirectory/aggregator 覆盖）。
        const customCommand = typeof override.customCommand === 'string' ? override.customCommand.trim() : ''
        if (customCommand.length > 0) {
          const shellArgv = isWindows
            ? ['cmd.exe', '/d', '/s', '/c', customCommand]
            : ['bash', '-lc', customCommand]
          tasks.unshift({
            id: 'custom',
            label: '自定义命令',
            argv: shellArgv,
            cwd: launchCwd,
            command: customCommand,
            mode: 'service',
            service: true,
            available: true,
            hint: null,
          })
        }

        const autoTask = tasks.find((task) => task.mode === 'service') ?? tasks[0] ?? null
        const preferred = typeof override.defaultTaskId === 'string'
          && tasks.some((task) => task.id === override.defaultTaskId)
          ? override.defaultTaskId
          : customCommand.length > 0
            ? 'custom'
            : autoTask?.id ?? null
        const primary = tasks.find((task) => task.id === preferred) ?? autoTask
        const services = tasks.filter((task) => task.mode === 'service')

        projects.push({
          id,
          kind: effectiveDraft.kind,
          toolchain: effectiveDraft.toolchain,
          toolchainId: effectiveDraft.toolchainId,
          name: effectiveDraft.name,
          role: effectiveDraft.role,
          path: canonicalDir,
          relPath,
          group: item.group,
          groupName: item.group === '' ? null : basename(item.group),
          tasks,
          primaryTask: primary?.id ?? null,
          defaultTaskId: preferred,
          customCommand: customCommand.length > 0 ? customCommand : null,
          manager: effectiveDraft.kind === 'frontend' ? (override.manager ?? null) : null,
          workingDirectory: override.workingDirectory ?? null,
          launchFrom: effectiveDraft.launchFrom ?? 'project',
          launchFromOverride: override.launchFrom ?? null,
          ...(effectiveDraft.mavenRunMode !== undefined ? { mavenRunMode: effectiveDraft.mavenRunMode } : {}),
          mavenRunModeOverride: override.mavenRunMode ?? null,
          mainClass: override.mainClass ?? null,
          jvmArgs: override.jvmArgs ?? null,
          includeProvidedScope: typeof override.includeProvidedScope === 'boolean' ? override.includeProvidedScope : null,
          launchCwd,
          envFile: override.envFile ?? null,
          env: override.env !== undefined ? { ...override.env } : {},
          toolVersions: override.toolVersions !== undefined ? { ...override.toolVersions } : {},
          effectiveToolVersions,
          serviceTaskCount: services.length,
          ready: primary !== null && primary.available,
          missingCommand: primary === null || primary.available
            ? null
            : javaMissing
              ? 'java'
              : basename(primary.argv[0] ?? ''),
          reason: primary === null
            ? '没有可用任务'
            : primary.available
              ? null
              : javaMissing
                ? javaStatus.hint
                : primary.hint,
          meta: effectiveDraft.meta,
          lastRun: null,
        })

        if (effectiveDraft.role === 'aggregator' || effectiveDraft.role === 'monorepo') {
          nextGroup = relPath
          nextAggregator = {
            dir: canonicalDir,
            relPath,
            toolchainId: effectiveDraft.toolchainId,
            wrapper: effectiveDraft.aggregatorMeta?.wrapper ?? null,
            hasBootstrapYaml: effectiveDraft.aggregatorMeta?.hasBootstrapYaml ?? false,
          }

          // 若聚合根显式声明了子模块（Maven <modules>），直接入队确保深层微服务不被深度上限漏扫。
          if (effectiveDraft.childModulePaths !== undefined) {
            for (const modRel of effectiveDraft.childModulePaths) {
              const modDir = resolve(canonicalDir, modRel)
              // 防止通过 `../` 逃出工作区范围。
              if (!isWithinRoot(root, modDir)) continue
              if (!visited.has(modDir)) {
                queue.push({
                  dir: modDir,
                  depth: item.depth + 1,
                  group: nextGroup,
                  aggregator: nextAggregator,
                  explicitModule: true,
                })
              }
            }
          }
        }
      }

      if (item.depth + 1 <= scanDepth) {
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          if (entry.name.startsWith('.')) continue
          if (IGNORED_DIRECTORIES.has(entry.name)) continue
          const childDir = join(canonicalDir, entry.name)
          if (!visited.has(childDir)) {
            queue.push({
              dir: childDir,
              depth: item.depth + 1,
              group: nextGroup,
              aggregator: nextAggregator,
            })
          }
        }
      }
    }

    projects.sort((a, b) => a.kind.localeCompare(b.kind) || a.relPath.localeCompare(b.relPath))
    return {
      root,
      scannedAt: Date.now(),
      depth: scanDepth,
      projects,
    }
  }
}

/**
 * 按项目 ID、名称、相对路径或模糊名称在扫描结果中查找项目。
 *
 * @param scan 工作区扫描快照
 * @param query 查找关键字
 * @returns 命中的项目，未命中返回 `undefined`
 */
export function findProjectByQuery(
  scan: WorkspaceScanResult,
  query: string,
): ProjectDescriptor | undefined {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) return undefined
  return scan.projects.find((p) => p.id.toLowerCase() === needle)
    ?? scan.projects.find((p) => p.name.toLowerCase() === needle)
    ?? scan.projects.find((p) => p.relPath.toLowerCase() === needle)
    ?? scan.projects.find((p) => p.name.toLowerCase().includes(needle))
}

function relativePath(root: string, target: string): string {
  if (root === target) return '.'
  const rel = relative(root, target).replace(/\\/g, '/')
  return rel.length === 0 ? '.' : rel
}

function isWithinRoot(root: string, target: string): boolean {
  const normRoot = resolve(root)
  const normTarget = resolve(target)
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`) || normTarget.startsWith(`${normRoot}\\`)
}

function displayCommand(argv: readonly string[], baseDir: string): string {
  return argv
    .map((part) => {
      if (baseDir.length > 1 && (part.startsWith(`${baseDir}/`) || part.startsWith(`${baseDir}\\`))) {
        return `./${part.slice(baseDir.length + 1)}`
      }
      return part
    })
    .join(' ')
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}
