/**
 * `prun` MCP 工具定义（复用于 Streamable HTTP `/mcp` 与 stdio 桥接）。
 *
 * 按守护进程运行模式自动切换工具集：
 * - 标准模式（`standard`，6 个工作区/项目工具）：
 *   `project_runner_list` / `project_runner_start` / `project_runner_stop` /
 *   `project_runner_restart` / `project_runner_logs` / `project_runner_orchestration`
 * - 无人值守模式（`unattended`，5 个无项目直跑服务工具）：
 *   `service_list` / `service_start` / `service_stop` / `service_restart` / `service_logs`
 *
 * @module mcp/tools
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { resolve } from 'node:path'
import { z } from 'zod'
import { findProjectByQuery, type PrunCore } from '../core/index.ts'
import type { DaemonMode, RunSnapshot } from '../core/types.ts'
import { PRUN_VERSION } from '../shared/version.ts'

/** MCP 工具注册上下文。 */
export interface McpToolContext {
  readonly core: PrunCore
  /** 可选默认工作区/工作目录（例如由 `prun mcp` stdio 桥接透传的调用端 `cwd`）。 */
  readonly defaultRoot?: string
  /** 显式指定工具集模式；省略时跟随 `core.getMode()`。 */
  readonly mode?: DaemonMode
}

/**
 * 创建并注册 `prun` 工具集的 {@link McpServer} 实例。
 *
 * 无人值守模式下仅注册无项目概念的 5 个 `service_*` 工具；
 * 标准模式下注册完整的 6 个 `project_runner_*` 工具。
 *
 * @param context 工具运行上下文（核心引擎、可选默认目录与模式）
 * @returns 已注册对应模式工具的 `McpServer`
 */
export function createPrunMcpServer(context: McpToolContext): McpServer {
  const { core, defaultRoot } = context
  const mode: DaemonMode = context.mode ?? core.getMode()
  const server = new McpServer({
    name: 'prun',
    version: PRUN_VERSION,
  })

  if (mode === 'unattended') {
    registerUnattendedTools(server, core, defaultRoot)
    return server
  }

  /** 解析工作区路径：显式 `root` > `defaultRoot` > 唯一已登记工作区；多工作区无上下文时提示列出。 */
  const resolveWorkspaceRoot = async (requested?: string): Promise<string> => {
    if (typeof requested === 'string' && requested.trim().length > 0) {
      return resolve(requested.trim())
    }
    if (typeof defaultRoot === 'string' && defaultRoot.trim().length > 0) {
      return resolve(defaultRoot.trim())
    }
    const workspaces = await core.store.listWorkspaces()
    if (workspaces.length === 1 && workspaces[0] !== undefined) {
      return workspaces[0].root
    }
    if (workspaces.length === 0) {
      throw new Error('未指定 `root` 参数且当前没有已登记的工作区，请显式传入工作区绝对路径 `root`。')
    }
    const list = workspaces.map((w) => `- ${w.name}: ${w.root}`).join('\n')
    throw new Error(`当前存在多个已登记工作区，请显式传入 \`root\` 参数指定目标目录：\n${list}`)
  }

  // 1. project_runner_list
  server.registerTool(
    'project_runner_list',
    {
      title: '列出工作区项目与运行状态',
      description:
        'List projects, orchestrations, and running services managed by prun. Call this FIRST before starting, stopping, restarting, or inspecting logs of any local service.',
      inputSchema: {
        root: z.string().optional().describe('工作区目录路径；省略时使用调用方工作目录或唯一已登记工作区'),
        refresh: z.boolean().optional().describe('是否强制绕过缓存重新扫描目录'),
      },
    },
    async ({ root, refresh }) => {
      const targetRoot = await resolveWorkspaceRoot(root)
      await core.store.registerWorkspace(targetRoot)
      const scan = await core.scanner.scan(targetRoot, { refresh: refresh === true })
      const projects = await core.runner.attachRunsToProjects(scan.root, scan.projects)
      const orchestrations = await core.orchestrator.describe(scan.root, scan)
      const activeRuns = core.runner.listActiveRuns()

      const lines: string[] = [
        `工作区 ${scan.root}：${projects.length} 个项目，全局共 ${activeRuns.length} 个活跃运行`,
      ]

      const listed = projects.slice(0, 60)
      for (const project of listed) {
        const primary = project.tasks.find((t) => t.id === project.primaryTask)
        const taskLabel = primary?.label ?? '—'
        const readiness = project.ready ? '可启动' : `不可启动（${project.reason ?? '缺少工具链'}）`
        const runPart = project.lastRun !== null && (project.lastRun.status === 'running' || project.lastRun.status === 'starting')
          ? ` | 运行中 status=${project.lastRun.status} runId=${project.lastRun.id}${project.lastRun.url ? ` url=${project.lastRun.url}` : ''}`
          : ''
        const envKeys = Object.keys(project.env)
        const envPart = envKeys.length > 0 || project.envFile !== null
          ? ` env=[${[project.envFile ? `file:${project.envFile}` : null, ...envKeys].filter(Boolean).join(',')}]`
          : ''
        const runtimeEntries = Object.entries(project.effectiveToolVersions)
        const runtimePart = runtimeEntries.length > 0
          ? ` runtime=[${runtimeEntries.map(([k, v]) => `${k}@${v}`).join(',')}]`
          : ''
        lines.push(
          `- ${project.name} [${project.kind}/${project.role}] id=${project.id} 默认任务=${taskLabel} cwd模式=${project.launchFrom}${runtimePart}${envPart} ${readiness}${runPart}`,
        )
      }
      if (projects.length > listed.length) {
        lines.push(`… 另有 ${projects.length - listed.length} 个项目未展开`)
      }

      if (orchestrations.length > 0) {
        lines.push('\n已保存编排：')
        for (const orch of orchestrations) {
          const itemNames = orch.items.map((i) => `${i.name}${i.running ? '(运行中)' : ''}`).join('、')
          lines.push(`- ${orch.name} (id=${orch.id}, autoStart=${orch.autoStart}): ${itemNames}`)
        }
      }

      if (activeRuns.length > 0) {
        lines.push('\n全局活跃运行：')
        for (const run of activeRuns) {
          const elapsedSec = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000))
          const ports = run.ports.length > 0 ? ` ports=[${run.ports.join(',')}]` : ''
          const url = run.url !== null ? ` url=${run.url}` : ''
          lines.push(
            `- ${run.projectName} [${run.rootName}] status=${run.status} runId=${run.id} pid=${run.pid ?? '-'} 任务=${run.taskLabel} 已运行=${elapsedSec}s${ports}${url}`,
          )
        }
      }

      return textResult(lines.join('\n'))
    },
  )

  // 2. project_runner_start
  server.registerTool(
    'project_runner_start',
    {
      title: '启动项目服务或任务',
      description:
        'Start a project service or task through prun (never run mvn spring-boot:run, pnpm dev, etc. directly in bash). Supports optional waitReady to wait until listening port/ready state.',
      inputSchema: {
        project: z.string().describe('项目名称、id（如 java:order-service）或相对路径'),
        task: z.string().optional().describe('可选任务 ID 或名称（如 run、script:dev、install-deps），省略则用默认任务'),
        root: z.string().optional().describe('工作区目录路径'),
        waitReady: z.boolean().optional().describe('是否等待进入 running 就绪态（默认 false，快速返回）'),
        waitTimeoutSec: z.number().int().min(1).max(300).optional().describe('waitReady 最长等待秒数，默认 30'),
      },
    },
    async ({ project, task, root, waitReady, waitTimeoutSec }) => {
      const targetRoot = await resolveWorkspaceRoot(root)
      const run = await core.runner.startProject({
        root: targetRoot,
        projectId: project,
        taskId: task,
        waitReady,
        waitTimeoutSec,
      })
      return textResult(formatRunSummary('已启动', run))
    },
  )

  // 3. project_runner_stop
  server.registerTool(
    'project_runner_stop',
    {
      title: '停止运行中的服务',
      description:
        'Stop one running service (by runId or project name/id), all services in a workspace (all=true), or all services across all workspaces (global=true).',
      inputSchema: {
        run: z.string().optional().describe('运行实例 ID（runId）'),
        project: z.string().optional().describe('项目名称、ID 或相对路径'),
        all: z.boolean().optional().describe('停止当前工作区的全部活跃运行'),
        global: z.boolean().optional().describe('停止跨所有工作区的全部活跃运行'),
        root: z.string().optional().describe('工作区目录路径'),
      },
    },
    async ({ run, project, all, global: stopGlobal, root }) => {
      if (typeof run === 'string' && run.trim().length > 0) {
        const stopped = await core.runner.stopRun(run.trim())
        return textResult(formatRunSummary('已停止', stopped))
      }
      if (stopGlobal === true) {
        const stopped = await core.runner.stopAll(undefined)
        return textResult(
          stopped.length === 0
            ? '全局当前没有运行中的服务。'
            : `已停止全局 ${stopped.length} 个运行：${stopped.map((r) => `${r.projectName}(${r.status})`).join('、')}`,
        )
      }
      const targetRoot = await resolveWorkspaceRoot(root)
      if (typeof project === 'string' && project.trim().length > 0) {
        const scan = await core.scanner.scan(targetRoot)
        const found = findProjectByQuery(scan, project)
        if (found === undefined) {
          throw new Error(`工作区 ${targetRoot} 中找不到项目「${project}」`)
        }
        const active = core.runner.findActiveRun(targetRoot, found.id)
        if (active === null) {
          return textResult(`${found.name} 当前没有在运行。`)
        }
        const stopped = await core.runner.stopRun(active.id)
        return textResult(formatRunSummary('已停止', stopped))
      }
      if (all === true) {
        const stopped = await core.runner.stopAll(targetRoot)
        return textResult(
          stopped.length === 0
            ? `工作区 ${targetRoot} 当前没有运行中的服务。`
            : `已停止 ${stopped.length} 个运行：${stopped.map((r) => `${r.projectName}(${r.status})`).join('、')}`,
        )
      }
      throw new Error('请至少提供 `run`、`project`、`all: true` 或 `global: true` 之一。')
    },
  )

  // 4. project_runner_restart
  server.registerTool(
    'project_runner_restart',
    {
      title: '重启单个或批量服务',
      description:
        'Restart a single run/project, all running services in a workspace (all=true), or across all workspaces (global=true). Supports changedOnly to skip unchanged services.',
      inputSchema: {
        run: z.string().optional().describe('要重启的运行 ID'),
        project: z.string().optional().describe('要重启的项目名称、ID 或相对路径'),
        all: z.boolean().optional().describe('并发重启当前工作区全部运行中服务（上限 4）'),
        global: z.boolean().optional().describe('并发重启跨所有工作区的运行中服务（上限 4）'),
        changedOnly: z.boolean().optional().describe('批量重启时是否只重启源码/配置有改动的服务'),
        root: z.string().optional().describe('工作区目录路径'),
        waitReady: z.boolean().optional().describe('单个重启时是否等待进入 running 就绪态'),
        waitTimeoutSec: z.number().int().min(1).max(300).optional().describe('waitReady 最长等待秒数'),
      },
    },
    async ({ run, project, all, global: restartGlobal, changedOnly, root, waitReady, waitTimeoutSec }) => {
      if (typeof run === 'string' && run.trim().length > 0) {
        const next = await core.runner.restartRun(run.trim(), { waitReady, waitTimeoutSec })
        return textResult(formatRunSummary('已重启', next))
      }
      if (restartGlobal === true) {
        const res = await core.runner.restartAll(undefined, { changedOnly: changedOnly === true })
        return textResult(formatBatchRestartResult('全局', res))
      }
      const targetRoot = await resolveWorkspaceRoot(root)
      if (typeof project === 'string' && project.trim().length > 0) {
        const scan = await core.scanner.scan(targetRoot)
        const found = findProjectByQuery(scan, project)
        if (found === undefined) {
          throw new Error(`工作区 ${targetRoot} 中找不到项目「${project}」`)
        }
        const active = core.runner.findActiveRun(targetRoot, found.id, 'service')
        const next = active !== null
          ? await core.runner.restartRun(active.id, { waitReady, waitTimeoutSec })
          : await core.runner.startProject({ root: targetRoot, projectId: found.id, waitReady, waitTimeoutSec })
        return textResult(formatRunSummary('已重启', next))
      }
      if (all === true) {
        const res = await core.runner.restartAll(targetRoot, { changedOnly: changedOnly === true })
        return textResult(formatBatchRestartResult(`工作区 ${targetRoot}`, res))
      }
      throw new Error('请至少提供 `run`、`project`、`all: true` 或 `global: true` 之一。')
    },
  )

  // 5. project_runner_logs
  server.registerTool(
    'project_runner_logs',
    {
      title: '查看运行日志',
      description:
        'Read tail logs of a running or finished service by runId or project name. Supports filtering by stdout/stderr stream.',
      inputSchema: {
        run: z.string().optional().describe('运行 ID（runId）'),
        project: z.string().optional().describe('项目名称、ID 或相对路径'),
        lines: z.number().int().min(1).max(2000).optional().describe('返回尾部行数，默认 80，最大 2000'),
        stream: z.enum(['all', 'stdout', 'stderr']).optional().describe('日志流过滤：all / stdout / stderr'),
        root: z.string().optional().describe('工作区目录路径'),
      },
    },
    async ({ run, project, lines, stream, root }) => {
      const limit = lines ?? 80
      const streamFilter = stream ?? 'all'
      let targetRunId = typeof run === 'string' && run.trim().length > 0 ? run.trim() : null

      if (targetRunId === null) {
        if (typeof project !== 'string' || project.trim().length === 0) {
          throw new Error('请提供 `run` 或 `project` 参数之一。')
        }
        const targetRoot = await resolveWorkspaceRoot(root)
        const scan = await core.scanner.scan(targetRoot)
        const found = findProjectByQuery(scan, project)
        if (found === undefined) {
          throw new Error(`工作区 ${targetRoot} 中找不到项目「${project}」`)
        }
        const history = await core.runner.listProjectRuns(targetRoot, found.id, 1)
        const latest = history[0]
        if (latest === undefined) {
          throw new Error(`${found.name} 还没有任何运行记录。`)
        }
        targetRunId = latest.id
      }

      const { run: snapshot, chunks } = await core.runner.readRunLogChunks(targetRunId)
      const filtered = streamFilter === 'all'
        ? chunks
        : chunks.filter((c) => (streamFilter === 'stdout' ? c.s === 'o' : c.s === 'e'))
      const body = core.logs.formatChunksAsText(filtered, { tailLines: limit, stripColors: true })
      const header = [
        `${snapshot.projectName}（${snapshot.taskLabel}）status=${snapshot.status} runId=${snapshot.id}`,
        snapshot.url ? `url=${snapshot.url}` : null,
        snapshot.errorSummary ? `error=${snapshot.errorSummary}` : null,
      ].filter(Boolean).join(' · ')

      return textResult(`${header}\n${body.length > 0 ? body : '(暂无输出)'}`)
    },
  )

  // 6. project_runner_orchestration
  server.registerTool(
    'project_runner_orchestration',
    {
      title: '管理与执行服务编排',
      description:
        'List, start (staggered), stop, save, or delete service orchestrations in a workspace.',
      inputSchema: {
        action: z.enum(['list', 'start', 'stop', 'save', 'delete']).describe('编排操作类型'),
        root: z.string().optional().describe('工作区目录路径'),
        id: z.string().optional().describe('编排 ID（start/stop/delete/更新 时使用）'),
        name: z.string().optional().describe('编排名称（save 时必填；start/stop 时可按名称查找）'),
        items: z
          .array(
            z.object({
              projectId: z.string().describe('项目 ID 或项目名'),
              taskId: z.string().nullable().optional().describe('可选任务 ID'),
              waitReady: z.boolean().optional().describe('是否等待该服务就绪后再启动后续服务'),
            }),
          )
          .optional()
          .describe('编排包含的服务列表（save 时必填）'),
        autoStart: z.boolean().optional().describe('是否在打开 Web UI 时单周期自动启动'),
        readyTimeoutSec: z.number().int().min(5).max(300).optional().describe('waitReady 等待超时秒数（默认 60）'),
      },
    },
    async ({ action, root, id, name, items, autoStart, readyTimeoutSec }) => {
      const targetRoot = await resolveWorkspaceRoot(root)
      await core.store.registerWorkspace(targetRoot)

      if (action === 'list') {
        const scan = await core.scanner.scan(targetRoot)
        const list = await core.orchestrator.describe(targetRoot, scan)
        if (list.length === 0) return textResult(`工作区 ${targetRoot} 还没有保存任何编排。`)
        const lines = list.map((o) => {
          const members = o.items
            .map((i) => `${i.name}${i.waitReady ? '[等就绪]' : ''}${i.running ? '(运行中)' : ''}${i.missing ? '(已缺失)' : ''}`)
            .join('、')
          return `- ${o.name} [id=${o.id}, autoStart=${o.autoStart}, readyTimeout=${o.readyTimeoutSec}s]: ${members}`
        })
        return textResult(lines.join('\n'))
      }

      if (action === 'start') {
        const key = id ?? name
        if (key === undefined || key.trim().length === 0) throw new Error('`start` 需要提供 `id` 或 `name`。')
        const res = await core.orchestrator.start(targetRoot, key)
        const parts = [`编排「${res.orchestration.name}」：已启动 ${res.started.length} 个服务`]
        if (res.failed.length > 0) {
          parts.push(`失败 ${res.failed.length} 个：${res.failed.map((f) => `${f.projectId}(${f.message})`).join('；')}`)
        }
        if (res.skipped.length > 0) {
          parts.push(`中止跳过 ${res.skipped.length} 个：${res.skipped.map((s) => s.projectId).join('、')}`)
        }
        return textResult(parts.join('，'))
      }

      if (action === 'stop') {
        const key = id ?? name
        if (key === undefined || key.trim().length === 0) throw new Error('`stop` 需要提供 `id` 或 `name`。')
        const res = await core.orchestrator.stop(targetRoot, key)
        return textResult(
          res.stopped.length === 0
            ? `编排「${res.orchestration.name}」中没有正在运行的服务。`
            : `已停止编排「${res.orchestration.name}」的 ${res.stopped.length} 个服务：${res.stopped.map((r) => r.projectName).join('、')}`,
        )
      }

      if (action === 'save') {
        if (typeof name !== 'string' || name.trim().length === 0) throw new Error('`save` 需要提供 `name`。')
        if (!Array.isArray(items) || items.length === 0) throw new Error('`save` 需要提供至少一项 `items`。')
        const scan = await core.scanner.scan(targetRoot)
        const resolvedItems = items.map((item) => {
          const found = findProjectByQuery(scan, item.projectId)
          return {
            projectId: found?.id ?? item.projectId,
            taskId: item.taskId ?? null,
            waitReady: item.waitReady === true,
          }
        })
        const { record } = await core.orchestrator.save(targetRoot, {
          id,
          name,
          items: resolvedItems,
          autoStart,
          readyTimeoutSec,
        })
        return textResult(`已保存编排「${record.name}」(id=${record.id})，包含 ${record.items.length} 个服务。`)
      }

      if (action === 'delete') {
        if (typeof id !== 'string' || id.trim().length === 0) throw new Error('`delete` 需要提供编排 `id`。')
        await core.orchestrator.delete(targetRoot, id.trim())
        return textResult(`已删除编排 ${id.trim()}。`)
      }

      throw new Error(`不支持的操作：${String(action)}`)
    },
  )

  return server
}

/**
 * 注册无人值守模式下的 5 个无项目服务管理工具：
 * `service_list` / `service_start` / `service_stop` / `service_restart` / `service_logs`。
 */
function registerUnattendedTools(
  server: McpServer,
  core: PrunCore,
  defaultCwd?: string,
): void {
  const resolveTargetCwd = (requested?: string): string => {
    if (typeof requested === 'string' && requested.trim().length > 0) {
      return resolve(requested.trim())
    }
    if (typeof defaultCwd === 'string' && defaultCwd.trim().length > 0) {
      return resolve(defaultCwd.trim())
    }
    return process.cwd()
  }

  // 1. service_list
  server.registerTool(
    'service_list',
    {
      title: '列出托管服务与历史运行',
      description:
        'List all running services and recent finished runs managed by prun in unattended mode (no workspace or project discovery). Call this FIRST to inspect active services, runIds, ports, URLs, and statuses.',
      inputSchema: {
        includeFinished: z.boolean().optional().describe('是否附带最近已结束的历史运行记录（默认 true）'),
      },
    },
    async ({ includeFinished }) => {
      const overview = await core.runner.buildOverview()
      const lines: string[] = [
        `无人值守模式：当前 ${overview.running.length} 个活跃服务，${overview.finished.length} 条近期历史`,
      ]

      if (overview.running.length === 0) {
        lines.push('运行中服务：无（可调用 service_start 直接运行任意命令）')
      } else {
        lines.push('\n运行中服务：')
        for (const run of overview.running) {
          const elapsedSec = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000))
          const ports = run.ports.length > 0 ? ` ports=[${run.ports.join(',')}]` : ''
          const url = run.url !== null ? ` url=${run.url}` : ''
          lines.push(
            `- ${run.projectName} status=${run.status} runId=${run.id} pid=${run.pid ?? '-'} mode=${run.taskMode} 已运行=${elapsedSec}s${ports}${url}\n  cwd=${run.cwd} cmd=${run.command}`,
          )
        }
      }

      if (includeFinished !== false && overview.finished.length > 0) {
        lines.push('\n最近已结束：')
        for (const run of overview.finished.slice(0, 15)) {
          const exitPart = run.exitCode !== null ? ` exit=${run.exitCode}` : ''
          const errPart = run.errorSummary !== null ? ` error=${run.errorSummary}` : ''
          lines.push(
            `- ${run.projectName} status=${run.status}${exitPart} runId=${run.id} cwd=${run.cwd} cmd=${run.command}${errPart}`,
          )
        }
      }

      return textResult(lines.join('\n'))
    },
  )

  // 2. service_start
  server.registerTool(
    'service_start',
    {
      title: '启动自定义服务或命令',
      description:
        'Start a local service or command directly through prun in unattended mode (no project concept; never run long-lived servers directly in bash). Supports custom command/argv, cwd, name, env, envFile, runtime versions, and waitReady.',
      inputSchema: {
        command: z
          .string()
          .optional()
          .describe('Shell 命令字符串（如 "npm run dev"、"python3 app.py"、"go run ."），与 argv 二选一'),
        argv: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe('直接执行的命令向量（不经过 Shell，如 ["node", "server.js"]），与 command 二选一'),
        cwd: z.string().optional().describe('启动工作目录路径；省略时默认使用调用方当前工作目录'),
        name: z.string().optional().describe('服务展示名（如 "api-server"、"web"）；省略时自动从命令推导'),
        mode: z
          .enum(['service', 'oneshot'])
          .optional()
          .describe('运行模式：service（默认，长驻服务）或 oneshot（一次性命令）'),
        env: z.record(z.string(), z.string()).optional().describe('可选自定义环境变量键值对'),
        envFile: z.string().optional().describe('可选 .env 文件路径（相对 cwd 或绝对路径）'),
        toolVersions: z
          .record(z.string(), z.string())
          .optional()
          .describe('可选运行环境版本覆盖（如 { "node": "20", "java": "21" }）'),
        waitReady: z.boolean().optional().describe('是否等待进入 running 就绪态（或退出）再返回，默认 false'),
        waitTimeoutSec: z.number().int().min(1).max(300).optional().describe('waitReady 最长等待秒数，默认 30'),
      },
    },
    async ({ command, argv, cwd, name, mode, env, envFile, toolVersions, waitReady, waitTimeoutSec }) => {
      const run = await core.runner.startCommand({
        command,
        argv,
        cwd: resolveTargetCwd(cwd),
        name,
        mode,
        env,
        envFile,
        toolVersions,
        waitReady,
        waitTimeoutSec,
      })
      return textResult(formatAdHocRunSummary('已启动', run))
    },
  )

  // 3. service_stop
  server.registerTool(
    'service_stop',
    {
      title: '停止托管服务',
      description:
        'Stop a running service by runId or service name, or stop all currently running services (all=true). Automatically terminates the entire process tree.',
      inputSchema: {
        run: z.string().optional().describe('运行实例 ID（runId 或前缀）'),
        name: z.string().optional().describe('服务名称（支持精确或模糊匹配活跃服务）'),
        all: z.boolean().optional().describe('停止当前全部活跃服务'),
      },
    },
    async ({ run, name, all }) => {
      if (all === true) {
        const stopped = await core.runner.stopAll(undefined)
        return textResult(
          stopped.length === 0
            ? '当前没有运行中的服务。'
            : `已停止全部 ${stopped.length} 个服务：${stopped.map((r) => `${r.projectName}(${r.status})`).join('、')}`,
        )
      }
      const query = (run ?? name ?? '').trim()
      if (query.length === 0) {
        throw new Error('请至少提供 `run`、`name` 或 `all: true` 之一。')
      }
      const matched = await core.runner.findRunByQuery(query, { includeFinished: false })
      if (matched === null) {
        throw new Error(`找不到运行中的服务「${query}」`)
      }
      const stopped = await core.runner.stopRun(matched.id)
      return textResult(formatAdHocRunSummary('已停止', stopped))
    },
  )

  // 4. service_restart
  server.registerTool(
    'service_restart',
    {
      title: '重启或重新启动托管服务',
      description:
        'Restart a running service (or re-start a previously stopped/exited historical service) by runId or service name, or restart all active services (all=true).',
      inputSchema: {
        run: z.string().optional().describe('运行实例 ID（runId 或前缀）'),
        name: z.string().optional().describe('服务名称（优先匹配活跃服务，否则匹配最近历史记录）'),
        all: z.boolean().optional().describe('并发重启当前全部运行中的长驻服务（上限 4）'),
        waitReady: z.boolean().optional().describe('单个重启时是否等待进入 running 就绪态'),
        waitTimeoutSec: z.number().int().min(1).max(300).optional().describe('waitReady 最长等待秒数'),
      },
    },
    async ({ run, name, all, waitReady, waitTimeoutSec }) => {
      if (all === true) {
        const res = await core.runner.restartAll(undefined, { changedOnly: false })
        return textResult(formatBatchRestartResult('全部服务', res))
      }
      const query = (run ?? name ?? '').trim()
      if (query.length === 0) {
        throw new Error('请至少提供 `run`、`name` 或 `all: true` 之一。')
      }
      const matched = await core.runner.findRunByQuery(query, { includeFinished: true })
      if (matched === null) {
        throw new Error(`找不到匹配的服务运行记录「${query}」`)
      }
      const next = await core.runner.restartRun(matched.id, { waitReady, waitTimeoutSec })
      return textResult(formatAdHocRunSummary('已重启', next))
    },
  )

  // 5. service_logs
  server.registerTool(
    'service_logs',
    {
      title: '查看托管服务日志',
      description:
        'Read tail logs of a running or finished service by runId or service name, with failure summary and port conflict owner details.',
      inputSchema: {
        run: z.string().optional().describe('运行实例 ID（runId 或前缀）'),
        name: z.string().optional().describe('服务名称（优先匹配活跃服务，否则匹配最近历史记录）'),
        lines: z.number().int().min(1).max(2000).optional().describe('返回尾部行数，默认 80，最大 2000'),
        stream: z.enum(['all', 'stdout', 'stderr']).optional().describe('日志流过滤：all / stdout / stderr'),
      },
    },
    async ({ run, name, lines, stream }) => {
      const query = (run ?? name ?? '').trim()
      if (query.length === 0) {
        throw new Error('请提供 `run` 或 `name` 参数之一。')
      }
      const matched = await core.runner.findRunByQuery(query, { includeFinished: true })
      if (matched === null) {
        throw new Error(`找不到匹配的服务运行记录「${query}」`)
      }
      const limit = lines ?? 80
      const streamFilter = stream ?? 'all'
      const { run: snapshot, chunks } = await core.runner.readRunLogChunks(matched.id)
      const filtered = streamFilter === 'all'
        ? chunks
        : chunks.filter((c) => (streamFilter === 'stdout' ? c.s === 'o' : c.s === 'e'))
      const body = core.logs.formatChunksAsText(filtered, { tailLines: limit, stripColors: true })
      const header = [
        `${snapshot.projectName} status=${snapshot.status} runId=${snapshot.id}`,
        `cwd=${snapshot.cwd}`,
        `cmd=${snapshot.command}`,
        snapshot.url ? `url=${snapshot.url}` : null,
        snapshot.errorSummary ? `error=${snapshot.errorSummary}` : null,
      ].filter(Boolean).join(' · ')
      return textResult(`${header}\n${body.length > 0 ? body : '(暂无输出)'}`)
    },
  )
}

function formatAdHocRunSummary(verb: string, run: RunSnapshot): string {
  const details = [
    `${verb} ${run.projectName}`,
    `status=${run.status}`,
    `runId=${run.id}`,
    run.pid !== null ? `pid=${run.pid}` : null,
    run.ports.length > 0 ? `ports=[${run.ports.join(',')}]` : null,
    run.url !== null ? `url=${run.url}` : null,
    `cwd=${run.cwd}`,
    `cmd=${run.command}`,
    run.errorSummary !== null ? `error=${run.errorSummary}` : null,
    run.leftover ? '警告：可能仍有残留进程存活' : null,
  ].filter(Boolean)
  return details.join(' · ')
}

function textResult(text: string): { content: [{ type: 'text'; text: string }] } {
  return { content: [{ type: 'text', text }] }
}

function formatRunSummary(verb: string, run: RunSnapshot): string {
  const details = [
    `${verb} ${run.projectName}（${run.taskLabel}）`,
    `status=${run.status}`,
    `runId=${run.id}`,
    run.pid !== null ? `pid=${run.pid}` : null,
    run.ports.length > 0 ? `ports=[${run.ports.join(',')}]` : null,
    run.url !== null ? `url=${run.url}` : null,
    run.errorSummary !== null ? `error=${run.errorSummary}` : null,
    run.leftover ? '警告：可能仍有残留进程存活' : null,
  ].filter(Boolean)
  return details.join(' · ')
}

function formatBatchRestartResult(
  scope: string,
  res: {
    restarted: RunSnapshot[]
    failed: Array<{ runId: string; projectName: string; message: string }>
    skipped: Array<{ runId: string; projectName: string }>
  },
): string {
  const parts = [`${scope}批量重启完成：重启 ${res.restarted.length} 个`]
  if (res.skipped.length > 0) {
    parts.push(`跳过未改动 ${res.skipped.length} 个（${res.skipped.map((s) => s.projectName).join('、')}）`)
  }
  if (res.failed.length > 0) {
    parts.push(`失败 ${res.failed.length} 个（${res.failed.map((f) => `${f.projectName}: ${f.message}`).join('；')}）`)
  }
  return parts.join(' · ')
}
