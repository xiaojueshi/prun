/**
 * 服务编排器（Orchestrator）。
 *
 * 负责编排组合的视图拼装、错峰启动、一键停止编排内全部服务、
 * 以及单 Daemon 生命周期内每条编排最多触发一次的 `autoStart`。
 *
 * @module core/orchestrator
 */

import { resolve } from 'node:path'
import { RunnerError, type ServiceRunner } from './runner.ts'
import type { PrunStore } from './store.ts'
import type { OrchestrationRecord, OrchestrationView, RunSnapshot, WorkspaceScanResult } from './types.ts'

/** 编排内服务错峰启动间隔（毫秒），防止同时争抢构建锁与端口。 */
const STAGGER_DELAY_MS = 250
/** 编排内 `waitReady` 条目的默认等待就绪超时（秒）。 */
const DEFAULT_READY_TIMEOUT_SEC = 60

/**
 * 服务编排管理器。
 */
export class Orchestrator {
  private readonly store: PrunStore
  private readonly runner: ServiceRunner
  /** 记录本 Daemon 周期内已触发过自动启动的 `root::id`。 */
  private readonly autoStarted = new Set<string>()

  /**
   * 创建服务编排器。
   *
   * @param store 持久化存储
   * @param runner 服务运行器
   */
  constructor(store: PrunStore, runner: ServiceRunner) {
    this.store = store
    this.runner = runner
  }

  /**
   * 拼装用于前端/MCP 展示的编排视图（附带实时运行态与失效项目检测）。
   *
   * @param root 工作区路径
   * @param scan 工作区扫描结果
   * @returns 编排展示数组
   */
  async describe(root: string, scan: WorkspaceScanResult): Promise<OrchestrationView[]> {
    const normalized = resolve(root)
    const list = await this.store.loadOrchestrations(normalized)
    return list.map((entry) => ({
      id: entry.id,
      name: entry.name,
      autoStart: entry.autoStart,
      readyTimeoutSec: entry.readyTimeoutSec ?? DEFAULT_READY_TIMEOUT_SEC,
      createdAt: entry.createdAt,
      items: entry.items.map((item) => {
        const project = scan.projects.find((candidate) => candidate.id === item.projectId)
        const wanted = item.taskId ?? project?.primaryTask ?? null
        const task = project?.tasks.find((candidate) => candidate.id === wanted) ?? null
        return {
          projectId: item.projectId,
          taskId: item.taskId,
          waitReady: item.waitReady === true,
          name: project?.name ?? item.projectId,
          taskLabel: task?.label ?? null,
          missing: project === undefined,
          running: project === undefined
            ? false
            : this.runner.findActiveRun(normalized, item.projectId, 'service') !== null,
        }
      }),
    }))
  }

  /**
   * 新增或更新编排并触发事件通知。
   *
   * @param root 工作区路径
   * @param input 编排输入
   * @returns 保存后的记录与完整列表
   */
  async save(
    root: string,
    input: {
      id?: string
      name: string
      items: readonly { projectId: string; taskId?: string | null; waitReady?: boolean }[]
      autoStart?: boolean
      readyTimeoutSec?: number
    },
  ): Promise<{ record: OrchestrationRecord; list: OrchestrationRecord[] }> {
    const normalized = resolve(root)
    const result = await this.store.saveOrchestration(normalized, input)
    this.runner.emit({ type: 'orchestrations:updated', root: normalized })
    return result
  }

  /**
   * 删除指定编排并触发事件通知。
   *
   * @param root 工作区路径
   * @param id 编排 ID
   * @returns 剩余编排列表
   */
  async delete(root: string, id: string): Promise<OrchestrationRecord[]> {
    const normalized = resolve(root)
    const remaining = await this.store.deleteOrchestration(normalized, id)
    this.runner.emit({ type: 'orchestrations:updated', root: normalized })
    return remaining
  }

  /**
   * 按编排 ID 或名称错峰启动其中全部服务。
   *
   * @param root 工作区路径
   * @param idOrName 编排 ID 或名称
   * @returns `{ orchestration, started, failed }`
   * @throws {@link RunnerError} 编排不存在时抛出 404
   */
  async start(
    root: string,
    idOrName: string,
  ): Promise<{
    orchestration: OrchestrationRecord
    started: RunSnapshot[]
    failed: Array<{ projectId: string; message: string }>
    skipped: Array<{ projectId: string; reason: string }>
  }> {
    const normalized = resolve(root)
    const orchestration = await this.findOrchestration(normalized, idOrName)
    if (orchestration === null) {
      throw new RunnerError(404, 'orchestration-not-found', `编排不存在：${idOrName}`)
    }
    const result = await this.startRecord(normalized, orchestration)
    return { orchestration, ...result }
  }

  /**
   * 停止指定编排内当前正在运行的全部服务。
   *
   * @param root 工作区路径
   * @param idOrName 编排 ID 或名称
   * @returns `{ orchestration, stopped }`
   * @throws {@link RunnerError} 编排不存在时抛出 404
   */
  async stop(
    root: string,
    idOrName: string,
  ): Promise<{ orchestration: OrchestrationRecord; stopped: RunSnapshot[] }> {
    const normalized = resolve(root)
    const orchestration = await this.findOrchestration(normalized, idOrName)
    if (orchestration === null) {
      throw new RunnerError(404, 'orchestration-not-found', `编排不存在：${idOrName}`)
    }
    const activeRuns: RunSnapshot[] = []
    for (const item of orchestration.items) {
      const active = this.runner.findActiveRun(normalized, item.projectId, 'service')
      if (active !== null) activeRuns.push(active)
    }
    const stopped = await Promise.all(activeRuns.map((run) => this.runner.stopRun(run.id)))
    return { orchestration, stopped }
  }

  /**
   * Web UI 首次打开工作区时触发开启了 `autoStart` 的编排；每个 Daemon 周期内仅触发一次。
   *
   * @param root 工作区路径
   */
  async maybeAutoStart(root: string): Promise<void> {
    const normalized = resolve(root)
    const list = await this.store.loadOrchestrations(normalized)
    for (const entry of list) {
      if (!entry.autoStart) continue
      const key = `${normalized}::${entry.id}`
      if (this.autoStarted.has(key)) continue
      this.autoStarted.add(key)

      const anyRunning = entry.items.some(
        (item) => this.runner.findActiveRun(normalized, item.projectId, 'service') !== null,
      )
      if (anyRunning) continue
      void this.startRecord(normalized, entry)
    }
  }

  private async findOrchestration(root: string, idOrName: string): Promise<OrchestrationRecord | null> {
    const needle = idOrName.trim().toLowerCase()
    const list = await this.store.loadOrchestrations(root)
    return list.find((entry) => entry.id.toLowerCase() === needle)
      ?? list.find((entry) => entry.name.toLowerCase() === needle)
      ?? null
  }

  private async startRecord(
    root: string,
    orchestration: OrchestrationRecord,
  ): Promise<{
    started: RunSnapshot[]
    failed: Array<{ projectId: string; message: string }>
    skipped: Array<{ projectId: string; reason: string }>
  }> {
    const started: RunSnapshot[] = []
    const failed: Array<{ projectId: string; message: string }> = []
    const skipped: Array<{ projectId: string; reason: string }> = []
    const timeoutSec = orchestration.readyTimeoutSec ?? DEFAULT_READY_TIMEOUT_SEC

    // 同一聚合根下包含 >= 2 个待启动的 IDEA 直起微服务时，合并为单次 Maven Reactor 预编译，
    // 避免公共兄弟库（如 commons）被重复编译多次。
    const prebuiltProjectIds = await this.tryBatchPrebuildMavenDirect(root, orchestration)

    for (let i = 0; i < orchestration.items.length; i += 1) {
      const item = orchestration.items[i]!
      const waitReady = item.waitReady === true
      try {
        const run = await this.runner.startProject({
          root,
          projectId: item.projectId,
          taskId: item.taskId ?? undefined,
          waitReady,
          waitTimeoutSec: waitReady ? timeoutSec : undefined,
          skipDirectPrebuild: prebuiltProjectIds.has(item.projectId),
        })

        if (waitReady && run.status !== 'running') {
          const reason = run.status === 'starting'
            ? `等待就绪超时（${timeoutSec}s 内未探测到监听端口/就绪状态）`
            : `服务在就绪前退出（status=${run.status}${run.errorSummary ? `：${run.errorSummary}` : ''}）`
          failed.push({ projectId: item.projectId, message: reason })
          if (run.status === 'starting') {
            started.push(run)
          }
          // 前置依赖未就绪或失败时，立即中止后续服务启动并标记为 skipped。
          for (const rest of orchestration.items.slice(i + 1)) {
            skipped.push({
              projectId: rest.projectId,
              reason: `前置服务 ${item.projectId} 未就绪，已中止后续启动`,
            })
          }
          break
        }

        started.push(run)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        failed.push({ projectId: item.projectId, message: msg })
        if (waitReady) {
          for (const rest of orchestration.items.slice(i + 1)) {
            skipped.push({
              projectId: rest.projectId,
              reason: `前置服务 ${item.projectId} 启动失败，已中止后续启动`,
            })
          }
          break
        }
      }
      if (!waitReady && i + 1 < orchestration.items.length) {
        await Bun.sleep(STAGGER_DELAY_MS)
      }
    }
    return { started, failed, skipped }
  }

  private async tryBatchPrebuildMavenDirect(
    root: string,
    orchestration: OrchestrationRecord,
  ): Promise<Set<string>> {
    const prebuilt = new Set<string>()
    if (orchestration.items.length < 2) return prebuilt

    let scan: WorkspaceScanResult
    try {
      scan = await this.runner.scanWorkspace(root)
    } catch {
      return prebuilt
    }
    const workspaces = await this.store.listWorkspaces()
    const wsDefaults = workspaces.find((w) => w.root === root)?.defaults

    interface BatchGroup {
      readonly aggregatorDir: string
      readonly includeProvidedScope: boolean
      readonly mvnCommand: readonly string[]
      readonly projectToolVersions?: Readonly<Record<string, string>>
      readonly modulePaths: string[]
      readonly projectIds: string[]
    }

    const groups = new Map<string, BatchGroup>()
    const aggServiceCount = new Map<string, number>()

    for (const item of orchestration.items) {
      const project = scan.projects.find((p) => p.id === item.projectId)
      if (project === undefined) continue
      if (this.runner.findActiveRun(root, project.id, 'service') !== null) continue

      const wantedTask = item.taskId !== null && item.taskId.trim().length > 0
        ? item.taskId.trim()
        : project.primaryTask
      const task = project.tasks.find((t) => t.id === wantedTask)
        ?? project.tasks.find((t) => t.label === wantedTask)
        ?? project.tasks[0]
      if (task?.strategy !== 'maven-direct') continue

      const aggregatorDir = typeof project.meta.aggregatorDir === 'string' && project.meta.aggregatorDir.length > 0
        ? project.meta.aggregatorDir
        : null
      const modulePath = typeof project.meta.modulePath === 'string' && project.meta.modulePath.length > 0
        ? project.meta.modulePath
        : null
      if (aggregatorDir === null || modulePath === null) continue

      const includeProvidedScope = project.includeProvidedScope ?? wsDefaults?.includeProvidedScope ?? false
      const mvnCommand = Array.isArray(project.meta.mvnCommand) && project.meta.mvnCommand.length > 0
        ? (project.meta.mvnCommand as string[])
        : ['mvn']
      const toolKey = JSON.stringify(project.effectiveToolVersions ?? {})
      // 同聚合根不再按 mvnCommand 拆组（统一用聚合根 mvnw 预编译），防止部分模块拆出后并发重编清空 target/classes。
      const groupKey = `${aggregatorDir}::${includeProvidedScope}::${toolKey}`

      aggServiceCount.set(aggregatorDir, (aggServiceCount.get(aggregatorDir) ?? 0) + 1)

      let group = groups.get(groupKey)
      if (group === undefined) {
        group = {
          aggregatorDir,
          includeProvidedScope,
          mvnCommand,
          projectToolVersions: project.toolVersions,
          modulePaths: [],
          projectIds: [],
        }
        groups.set(groupKey, group)
      }
      if (!group.modulePaths.includes(modulePath)) {
        group.modulePaths.push(modulePath)
      }
      group.projectIds.push(project.id)
    }

    for (const group of groups.values()) {
      // 只要同一聚合根下有 >= 2 个待启动服务，该聚合根下的所有分组都在拉起任何 JVM 前全部预编完成，
      // 彻底消除“已启动 JVM 读取 target/classes 时另一分组触发 mvn compile 清空目录”的竞态。
      if ((aggServiceCount.get(group.aggregatorDir) ?? 0) < 2) continue
      const res = await this.runner.prebuildMavenDirectGroup({
        root,
        aggregatorDir: group.aggregatorDir,
        modulePaths: group.modulePaths,
        mvnCommand: group.mvnCommand,
        includeProvidedScope: group.includeProvidedScope,
        workspaceToolVersions: wsDefaults?.toolVersions,
        projectToolVersions: group.projectToolVersions,
      })
      if (res.ok) {
        for (const id of group.projectIds) {
          prebuilt.add(id)
        }
      }
    }

    return prebuilt
  }
}
