/**
 * `prun` 持久化存储层（工作区注册表、项目设置、编排配置）。
 *
 * 所有写操作均通过串行队列与原子重命名（临时文件 + `rename`）执行，
 * 避免并发请求覆盖或进程崩溃留下半截 JSON。
 *
 * @module core/store
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { PrunPaths } from '../shared/paths.ts'
import { sanitizeEnvMap } from './env.ts'
import { sanitizeToolVersions } from './runtime.ts'
import type {
  DaemonMode,
  LaunchFrom,
  MavenRunMode,
  OrchestrationItem,
  OrchestrationRecord,
  PackageManagerId,
  ProjectSetting,
  ProjectSettingPatch,
  WorkspaceDefaults,
  WorkspaceDefaultsPatch,
  WorkspaceLaunchStrategy,
  WorkspaceRecord,
} from './types.ts'

/** 允许手动覆盖的前端包管理器集合。 */
export const PACKAGE_MANAGER_IDS: readonly PackageManagerId[] = ['bun', 'pnpm', 'npm', 'yarn']

/** 工作区文件哈希前缀长度。 */
const HASH_LENGTH = 16

/**
 * 核心配置与状态存储管理器。
 */
export class PrunStore {
  private readonly paths: PrunPaths
  private daemonModeCache: DaemonMode | null = null
  private workspacesCache: WorkspaceRecord[] | null = null
  private readonly settingsCache = new Map<string, Record<string, ProjectSetting>>()
  private readonly orchestrationsCache = new Map<string, OrchestrationRecord[]>()
  private readonly writeQueues = new Map<string, Promise<void>>()

  /**
   * 创建持久化存储管理器。
   *
   * @param paths `prun` 路径集合
   */
  constructor(paths: PrunPaths) {
    this.paths = paths
  }

  // ---------------------------------------------------------------- 全局守护进程配置

  /**
   * 读取持久化的守护进程运行模式（默认 `'standard'`）。
   *
   * @returns 当前保存的模式
   */
  async getDaemonMode(): Promise<DaemonMode> {
    if (this.daemonModeCache !== null) return this.daemonModeCache
    let mode: DaemonMode = 'standard'
    try {
      const text = await readFile(this.paths.config, 'utf8')
      const parsed = JSON.parse(text) as { mode?: unknown }
      if (parsed?.mode === 'unattended' || parsed?.mode === 'standard') {
        mode = parsed.mode
      }
    } catch {
      mode = 'standard'
    }
    this.daemonModeCache = mode
    return mode
  }

  /**
   * 持久化保存守护进程运行模式（`standard` 或 `unattended`）。
   *
   * @param mode 目标模式
   * @returns 保存后的模式
   */
  async setDaemonMode(mode: DaemonMode): Promise<DaemonMode> {
    const normalized: DaemonMode = mode === 'unattended' ? 'unattended' : 'standard'
    await this.enqueueWrite(this.paths.config, async () => {
      let existing: Record<string, unknown> = {}
      try {
        const text = await readFile(this.paths.config, 'utf8')
        const parsed = JSON.parse(text) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>
        }
      } catch {
        existing = {}
      }
      await writeJsonAtomic(
        this.paths.config,
        {
          ...existing,
          version: 1,
          mode: normalized,
          updatedAt: Date.now(),
        },
        0o600,
      )
      this.daemonModeCache = normalized
    })
    return normalized
  }

  // ---------------------------------------------------------------- 工作区注册表

  /**
   * 读取全部已登记工作区（置顶优先，其次按最近访问倒序）。
   *
   * @returns 工作区列表
   */
  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    if (this.workspacesCache !== null) return [...this.workspacesCache]
    const list = await this.readWorkspacesFromDisk()
    this.workspacesCache = list
    return [...list]
  }

  /** 直接从磁盘读取最新工作区列表（写入前用于避免陈旧内存缓存覆盖磁盘最新数据）。 */
  private async readWorkspacesFromDisk(): Promise<WorkspaceRecord[]> {
    let list: WorkspaceRecord[] = []
    try {
      const text = await readFile(this.paths.workspaces, 'utf8')
      const parsed = JSON.parse(text) as { workspaces?: unknown }
      if (Array.isArray(parsed?.workspaces)) {
        list = parsed.workspaces.filter(isWorkspaceRecord)
      }
    } catch {
      list = []
    }
    return sortWorkspaces(list)
  }

  /**
   * 登记或刷新一个工作区目录（首次访问自动加入，已存在则更新访问时间）。
   *
   * @param root 工作区路径
   * @param options 可选名称、置顶或扫描深度设置
   * @returns 更新后的工作区记录
   * @throws 当目录不存在或不是目录时抛出错误
   */
  async registerWorkspace(
    root: string,
    options: { name?: string; pinned?: boolean; scanDepth?: number } = {},
  ): Promise<WorkspaceRecord> {
    const normalized = resolve(root)
    const info = await stat(normalized).catch(() => null)
    if (info === null || !info.isDirectory()) {
      throw new Error(`工作区目录不存在或不是有效目录：${normalized}`)
    }

    let result!: WorkspaceRecord
    await this.enqueueWrite(this.paths.workspaces, async () => {
      const current = await this.readWorkspacesFromDisk()
      const now = Date.now()
      const existing = current.find((entry) => entry.root === normalized)
      const nextRecord: WorkspaceRecord = {
        root: normalized,
        name: typeof options.name === 'string' && options.name.trim().length > 0
          ? options.name.trim().slice(0, 80)
          : existing?.name ?? basename(normalized),
        pinned: options.pinned ?? existing?.pinned ?? false,
        addedAt: existing?.addedAt ?? now,
        lastAccessedAt: now,
        scanDepth: options.scanDepth !== undefined
          ? clampInt(options.scanDepth, 1, 8, 4)
          : existing?.scanDepth,
        ...(existing?.defaults !== undefined ? { defaults: existing.defaults } : {}),
      }
      const nextList = sortWorkspaces([
        ...current.filter((entry) => entry.root !== normalized),
        nextRecord,
      ])
      await writeJsonAtomic(this.paths.workspaces, { version: 1, workspaces: nextList }, 0o600)
      this.workspacesCache = nextList
      result = nextRecord
    })
    return result
  }

  /**
   * 更新工作区的置顶状态、名称、扫描深度或工作区级默认配置。
   *
   * @param root 工作区路径
   * @param patch 更新字段
   * @returns 更新后的完整工作区列表
   */
  async updateWorkspace(
    root: string,
    patch: {
      name?: string
      pinned?: boolean
      scanDepth?: number | null
      defaults?: WorkspaceDefaultsPatch | null
    },
  ): Promise<WorkspaceRecord[]> {
    const normalized = resolve(root)
    let updated: WorkspaceRecord[] = []
    await this.enqueueWrite(this.paths.workspaces, async () => {
      const current = await this.readWorkspacesFromDisk()
      const nextList = sortWorkspaces(
        current.map((entry) => {
          if (entry.root !== normalized) return entry
          let nextDefaults = entry.defaults
          if (patch.defaults === null) {
            nextDefaults = undefined
          } else if (patch.defaults !== undefined) {
            const merged: Record<string, unknown> = { ...(entry.defaults ?? {}) }
            for (const [key, val] of Object.entries(patch.defaults)) {
              if (val === null || val === undefined) delete merged[key]
              else merged[key] = val
            }
            const clean = sanitizeWorkspaceDefaults(merged)
            nextDefaults = Object.keys(clean).length > 0 ? clean : undefined
          }
          return {
            ...entry,
            name: typeof patch.name === 'string' && patch.name.trim().length > 0
              ? patch.name.trim().slice(0, 80)
              : entry.name,
            pinned: typeof patch.pinned === 'boolean' ? patch.pinned : entry.pinned,
            scanDepth: patch.scanDepth === null
              ? undefined
              : typeof patch.scanDepth === 'number'
                ? clampInt(patch.scanDepth, 1, 8, 4)
                : entry.scanDepth,
            ...(nextDefaults !== undefined ? { defaults: nextDefaults } : { defaults: undefined }),
          }
        }),
      )
      await writeJsonAtomic(this.paths.workspaces, { version: 1, workspaces: nextList }, 0o600)
      this.workspacesCache = nextList
      updated = [...nextList]
    })
    return updated
  }

  /**
   * 从注册表中移除指定工作区（不会删除磁盘代码）。
   *
   * @param root 工作区路径
   * @returns 移除后的工作区列表
   */
  async removeWorkspace(root: string): Promise<WorkspaceRecord[]> {
    const normalized = resolve(root)
    let remaining: WorkspaceRecord[] = []
    await this.enqueueWrite(this.paths.workspaces, async () => {
      const current = await this.readWorkspacesFromDisk()
      const nextList = current.filter((entry) => entry.root !== normalized)
      await writeJsonAtomic(this.paths.workspaces, { version: 1, workspaces: nextList }, 0o600)
      this.workspacesCache = nextList
      remaining = [...nextList]
    })
    return remaining
  }

  // ---------------------------------------------------------------- 项目设置

  /**
   * 读取指定工作区的全部项目级设置。
   *
   * @param root 工作区路径
   * @returns `projectId -> ProjectSetting` 映射副本
   */
  async loadProjectSettings(root: string): Promise<Record<string, ProjectSetting>> {
    const normalized = resolve(root)
    const cached = this.settingsCache.get(normalized)
    if (cached !== undefined) return { ...cached }

    const map: Record<string, ProjectSetting> = {}
    try {
      const text = await readFile(this.settingsFile(normalized), 'utf8')
      const parsed = JSON.parse(text) as { projects?: Record<string, unknown> }
      if (parsed?.projects !== null && typeof parsed?.projects === 'object') {
        for (const [key, value] of Object.entries(parsed.projects)) {
          const clean = sanitizeProjectSetting(value)
          if (Object.keys(clean).length > 0) map[key] = clean
        }
      }
    } catch {
      // 文件不存在或损坏时返回空映射。
    }
    this.settingsCache.set(normalized, map)
    return { ...map }
  }

  /**
   * 合并并持久化单个项目的启动设置（字段传 `null` 表示清除覆盖）。
   *
   * @param root 工作区路径
   * @param projectId 项目 ID
   * @param patch 设置更新补丁
   * @returns 保存后的干净项目设置
   * @throws 当 `projectId` 非法时抛出错误
   */
  async saveProjectSetting(
    root: string,
    projectId: string,
    patch: ProjectSettingPatch,
  ): Promise<ProjectSetting> {
    if (typeof projectId !== 'string' || !/^[a-z0-9_-]+:.+/.test(projectId)) {
      throw new Error(`项目 ID 不合法：${projectId}`)
    }
    const normalized = resolve(root)
    const file = this.settingsFile(normalized)
    let saved: ProjectSetting = {}

    await this.enqueueWrite(file, async () => {
      const map = await this.loadProjectSettings(normalized)
      const merged: Record<string, unknown> = { ...(map[projectId] ?? {}) }
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined) delete merged[key]
        else merged[key] = value
      }
      const clean = sanitizeProjectSetting(merged)
      if (Object.keys(clean).length === 0) delete map[projectId]
      else map[projectId] = clean
      await writeJsonAtomic(file, { version: 1, root: normalized, projects: map }, 0o600)
      this.settingsCache.set(normalized, map)
      saved = clean
    })

    return saved
  }

  /**
   * 批量清空指定工作区内所有单项目设置覆盖，使其统一回归工作区默认与自动推断。
   *
   * @param root 工作区路径
   * @returns 本次被清空的项目设置数量
   */
  async clearWorkspaceProjectSettings(root: string): Promise<number> {
    const normalized = resolve(root)
    const file = this.settingsFile(normalized)
    let clearedCount = 0

    await this.enqueueWrite(file, async () => {
      const current = await this.loadProjectSettings(normalized)
      clearedCount = Object.keys(current).length
      await writeJsonAtomic(file, { version: 1, root: normalized, projects: {} }, 0o600)
      this.settingsCache.set(normalized, {})
    })

    return clearedCount
  }

  // ---------------------------------------------------------------- 编排

  /**
   * 读取指定工作区的编排列表。
   *
   * @param root 工作区路径
   * @returns 编排数组副本
   */
  async loadOrchestrations(root: string): Promise<OrchestrationRecord[]> {
    const normalized = resolve(root)
    const cached = this.orchestrationsCache.get(normalized)
    if (cached !== undefined) return [...cached]

    let list: OrchestrationRecord[] = []
    try {
      const text = await readFile(this.orchestrationsFile(normalized), 'utf8')
      const parsed = JSON.parse(text) as { orchestrations?: unknown }
      if (Array.isArray(parsed?.orchestrations)) {
        list = parsed.orchestrations.filter(isOrchestrationRecord)
      }
    } catch {
      list = []
    }
    this.orchestrationsCache.set(normalized, list)
    return [...list]
  }

  /**
   * 新增或更新一条工作区编排。
   *
   * @param root 工作区路径
   * @param input 编排输入数据
   * @returns 保存后的完整编排列表与本次保存的编排记录
   * @throws 当名称或服务列表非法时抛出错误
   */
  async saveOrchestration(
    root: string,
    input: {
      id?: string
      name: string
      items: readonly { projectId: string; taskId?: string | null; waitReady?: boolean }[]
      autoStart?: boolean
      readyTimeoutSec?: number
    },
  ): Promise<{ record: OrchestrationRecord; list: OrchestrationRecord[] }> {
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : ''
    if (name.length === 0) throw new Error('编排名称不能为空')
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('编排至少要包含一个服务')
    }
    if (input.items.length > 50) {
      throw new Error('一条编排最多包含 50 个服务')
    }
    const items: OrchestrationItem[] = input.items.map((item) => {
      if (typeof item?.projectId !== 'string' || item.projectId.trim().length === 0) {
        throw new Error('编排项缺少合法的 projectId')
      }
      return {
        projectId: item.projectId.trim(),
        taskId: typeof item.taskId === 'string' && item.taskId.trim().length > 0 ? item.taskId.trim() : null,
        ...(item.waitReady === true ? { waitReady: true } : {}),
      }
    })
    const readyTimeoutSec = typeof input.readyTimeoutSec === 'number'
      ? clampInt(input.readyTimeoutSec, 5, 300, 60)
      : undefined

    const normalized = resolve(root)
    const file = this.orchestrationsFile(normalized)
    let savedRecord!: OrchestrationRecord
    let savedList: OrchestrationRecord[] = []

    await this.enqueueWrite(file, async () => {
      const list = await this.loadOrchestrations(normalized)
      const id = typeof input.id === 'string' && input.id.trim().length > 0 ? input.id.trim() : randomUUID()
      const existing = list.find((entry) => entry.id === id)
      savedRecord = {
        id,
        name,
        items,
        autoStart: input.autoStart === true,
        ...(readyTimeoutSec !== undefined
          ? { readyTimeoutSec }
          : existing?.readyTimeoutSec !== undefined
            ? { readyTimeoutSec: existing.readyTimeoutSec }
            : {}),
        createdAt: existing?.createdAt ?? Date.now(),
      }
      savedList = existing === undefined
        ? [...list, savedRecord]
        : list.map((entry) => (entry.id === id ? savedRecord : entry))
      await writeJsonAtomic(file, { version: 1, root: normalized, orchestrations: savedList })
      this.orchestrationsCache.set(normalized, savedList)
    })

    return { record: savedRecord, list: [...savedList] }
  }

  /**
   * 删除指定编排。
   *
   * @param root 工作区路径
   * @param id 编排 ID
   * @returns 删除后的编排列表
   */
  async deleteOrchestration(root: string, id: string): Promise<OrchestrationRecord[]> {
    const normalized = resolve(root)
    const file = this.orchestrationsFile(normalized)
    let remaining: OrchestrationRecord[] = []

    await this.enqueueWrite(file, async () => {
      const list = await this.loadOrchestrations(normalized)
      remaining = list.filter((entry) => entry.id !== id)
      await writeJsonAtomic(file, { version: 1, root: normalized, orchestrations: remaining })
      this.orchestrationsCache.set(normalized, remaining)
    })

    return [...remaining]
  }

  // ---------------------------------------------------------------- 辅助

  private settingsFile(root: string): string {
    return join(this.paths.settingsDir, `projects-${hashRoot(root)}.json`)
  }

  private orchestrationsFile(root: string): string {
    return join(this.paths.orchestrationsDir, `orchestrations-${hashRoot(root)}.json`)
  }

  private enqueueWrite(key: string, operation: () => Promise<void>): Promise<void> {
    const prev = this.writeQueues.get(key) ?? Promise.resolve()
    const next = prev.then(operation, operation)
    this.writeQueues.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    )
    return next
  }
}

/** 计算工作区路径的短 SHA-256 哈希。 */
function hashRoot(root: string): string {
  return createHash('sha256').update(root).digest('hex').slice(0, HASH_LENGTH)
}

/** 原子写入 JSON 文件（tmp + rename，可选收紧 POSIX 文件权限）。 */
async function writeJsonAtomic(filePath: string, data: unknown, mode?: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    if (mode !== undefined && process.platform !== 'win32') {
      await chmod(tempPath, mode).catch(() => undefined)
    }
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

/** 清洗工作区级默认配置对象。 */
function sanitizeWorkspaceDefaults(value: unknown): WorkspaceDefaults {
  if (value === null || typeof value !== 'object') return {}
  const raw = value as Record<string, unknown>
  const out: {
    launchFrom?: WorkspaceLaunchStrategy
    mavenRunMode?: MavenRunMode
    jvmArgs?: string
    includeProvidedScope?: boolean
    manager?: PackageManagerId
    envFile?: string
    env?: Record<string, string>
    toolVersions?: Record<string, string>
  } = {}

  if (raw.launchFrom === 'auto' || raw.launchFrom === 'project' || raw.launchFrom === 'aggregator') {
    if (raw.launchFrom !== 'auto') out.launchFrom = raw.launchFrom
  }
  if (raw.mavenRunMode === 'direct' || raw.mavenRunMode === 'spring-boot') {
    if (raw.mavenRunMode !== 'direct') out.mavenRunMode = raw.mavenRunMode
  }
  if (typeof raw.jvmArgs === 'string') {
    const args = raw.jvmArgs.trim()
    if (args.length > 0 && args.length <= 1000 && !args.includes('\n') && !args.includes('\0')) {
      out.jvmArgs = args
    }
  }
  if (raw.includeProvidedScope === true) {
    out.includeProvidedScope = true
  }
  if (typeof raw.manager === 'string' && (PACKAGE_MANAGER_IDS as readonly string[]).includes(raw.manager)) {
    out.manager = raw.manager as PackageManagerId
  }
  if (typeof raw.envFile === 'string') {
    const ef = raw.envFile.trim()
    if (ef.length > 0 && ef.length <= 500 && !ef.includes('\n') && !ef.includes('\0')) {
      out.envFile = ef
    }
  }
  if (raw.env !== null && typeof raw.env === 'object') {
    const cleanEnv = sanitizeEnvMap(raw.env)
    if (Object.keys(cleanEnv).length > 0) out.env = cleanEnv
  }
  if (raw.toolVersions !== null && typeof raw.toolVersions === 'object') {
    const cleanVersions = sanitizeToolVersions(raw.toolVersions)
    if (Object.keys(cleanVersions).length > 0) out.toolVersions = cleanVersions
  }
  return out
}

/** 清洗项目设置对象，仅保留合法非空字段。 */
function sanitizeProjectSetting(value: unknown): ProjectSetting {
  if (value === null || typeof value !== 'object') return {}
  const raw = value as Record<string, unknown>
  const out: {
    defaultTaskId?: string
    customCommand?: string
    manager?: PackageManagerId
    workingDirectory?: string
    launchFrom?: LaunchFrom
    mavenRunMode?: MavenRunMode
    mainClass?: string
    jvmArgs?: string
    includeProvidedScope?: boolean
    envFile?: string
    env?: Record<string, string>
    toolVersions?: Record<string, string>
  } = {}

  if (typeof raw.defaultTaskId === 'string') {
    const id = raw.defaultTaskId.trim()
    if (id.length > 0 && id.length <= 80) out.defaultTaskId = id
  }
  if (typeof raw.customCommand === 'string') {
    const command = raw.customCommand.trim()
    if (command.length > 0 && command.length <= 500 && !command.includes('\n')) {
      out.customCommand = command
    }
  }
  if (typeof raw.manager === 'string' && (PACKAGE_MANAGER_IDS as readonly string[]).includes(raw.manager)) {
    out.manager = raw.manager as PackageManagerId
  }
  if (typeof raw.workingDirectory === 'string') {
    const wd = raw.workingDirectory.trim()
    if (wd.length > 0 && wd.length <= 500 && !wd.includes('\n')) {
      out.workingDirectory = wd
    }
  }
  if (raw.launchFrom === 'project' || raw.launchFrom === 'aggregator') {
    out.launchFrom = raw.launchFrom
  }
  if (raw.mavenRunMode === 'direct' || raw.mavenRunMode === 'spring-boot') {
    out.mavenRunMode = raw.mavenRunMode
  }
  if (typeof raw.mainClass === 'string') {
    const mc = raw.mainClass.trim()
    if (mc.length > 0 && mc.length <= 300 && /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(mc)) {
      out.mainClass = mc
    }
  }
  if (typeof raw.jvmArgs === 'string') {
    const args = raw.jvmArgs.trim()
    if (args.length > 0 && args.length <= 1000 && !args.includes('\n') && !args.includes('\0')) {
      out.jvmArgs = args
    }
  }
  if (typeof raw.includeProvidedScope === 'boolean') {
    out.includeProvidedScope = raw.includeProvidedScope
  }
  if (typeof raw.envFile === 'string') {
    const ef = raw.envFile.trim()
    if (ef.length > 0 && ef.length <= 500 && !ef.includes('\n') && !ef.includes('\0')) {
      out.envFile = ef
    }
  }
  if (raw.env !== null && typeof raw.env === 'object') {
    const cleanEnv = sanitizeEnvMap(raw.env)
    if (Object.keys(cleanEnv).length > 0) {
      out.env = cleanEnv
    }
  }
  if (raw.toolVersions !== null && typeof raw.toolVersions === 'object') {
    const cleanVersions = sanitizeToolVersions(raw.toolVersions)
    if (Object.keys(cleanVersions).length > 0) {
      out.toolVersions = cleanVersions
    }
  }
  return out
}

function isWorkspaceRecord(value: unknown): value is WorkspaceRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.root === 'string'
    && record.root.length > 0
    && typeof record.name === 'string'
    && typeof record.pinned === 'boolean'
    && typeof record.addedAt === 'number'
    && typeof record.lastAccessedAt === 'number'
}

function isOrchestrationRecord(value: unknown): value is OrchestrationRecord {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && typeof record.name === 'string'
    && Array.isArray(record.items)
    && record.items.every(
      (item) => item !== null && typeof item === 'object' && typeof (item as Record<string, unknown>).projectId === 'string',
    )
}

function sortWorkspaces(list: readonly WorkspaceRecord[]): WorkspaceRecord[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.lastAccessedAt - a.lastAccessedAt
  })
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}
