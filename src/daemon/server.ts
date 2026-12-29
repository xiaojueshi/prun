/**
 * `prun` 全局单实例主守护进程（Daemon Server）。
 *
 * 单端口统一暴露：
 * - REST API（`/api/*`）
 * - SSE 实时事件流（`/events`，彻底取代前端定时轮询；无连接时零心跳定时器）
 * - Streamable HTTP MCP（`/mcp`，支持多 Agent 并发直连）
 * - 内嵌单文件 Web UI 静态资源（`/`）
 *
 * 安全边界（见 ADR-0001）：
 * - 默认仅绑定 `127.0.0.1:4567`，强制校验 `Host` 回环白名单与 `Origin` 同源策略；
 * - 可选 `PRUN_TOKEN` Bearer / Query 鉴权。
 *
 * @module daemon/server
 */

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { PrunCore, RunnerError, type FullStateSnapshot } from '../core/index.ts'
import type { DaemonMode, PackageManagerId, PrunEvent, WorkspaceDefaultsPatch } from '../core/types.ts'
import { EMBEDDED_UI_ASSETS } from '../generated/ui-assets.ts'
import { createPrunMcpServer } from '../mcp/tools.ts'
import {
  isAllowedHostHeader,
  isAllowedOriginHeader,
  isWildcardBindHost,
  listLanIpv4Addresses,
  loadOrCreateLanToken,
} from './network.ts'
import { PRUN_VERSION } from '../shared/version.ts'
import {
  acquireDaemonLock,
  cleanupOrphans,
  type LockAcquireResult,
  type ReconcileReport,
} from '../supervisor/index.ts'

/** 默认守护进程监听主机。 */
export const DEFAULT_DAEMON_HOST = '127.0.0.1'
/** 默认守护进程监听端口。 */
export const DEFAULT_DAEMON_PORT = 4567
export { PRUN_VERSION }
/** SSE 保活心跳周期（仅存在至少一个 SSE 连接时运行）。 */
const SSE_HEARTBEAT_MS = 25_000

/** 落盘至 `daemon.json` 的守护进程运行态元数据。 */
export interface DaemonRuntimeMeta {
  readonly pid: number
  readonly host: string
  readonly port: number
  /** 本机回环连接地址（开启 `0.0.0.0` 监听时始终写入 `127.0.0.1` 确保本机稳定可达）。 */
  readonly url: string
  readonly startedAt: number
  readonly version: string
  readonly tokenRequired: boolean
  /** 是否开启局域网访问模式。 */
  readonly lanEnabled: boolean
  /** 本机局域网可访问地址列表（未开启局域网模式时为空数组）。 */
  readonly lanUrls: readonly string[]
  /** 守护进程当前运行模式（`standard` 或 `unattended`）。 */
  readonly mode: DaemonMode
}

/** 启动守护进程选项。 */
export interface StartDaemonOptions {
  readonly prunHome?: string
  readonly host?: string
  readonly port?: number
  readonly token?: string
  /** 是否开启局域网访问模式（等价于 `PRUN_LAN=1` 或 `--host 0.0.0.0`）。 */
  readonly lan?: boolean
  /** 局域网模式下是否显式关闭强制 Token 鉴权（极少数受控内网场景使用，默认 `false`）。 */
  readonly lanNoAuth?: boolean
  /** 是否以无人值守模式启动（无工作区/项目概念，MCP 仅暴露 `service_*` 工具）。 */
  readonly unattended?: boolean
  /** 显式指定初始运行模式（优先级高于 `unattended` 与持久化配置）。 */
  readonly mode?: DaemonMode
  /** 可选额外允许的开发环境 Origin（仅本地联调 Vite dev server 时使用）。 */
  readonly devOrigin?: string
  /** 是否注册进程级 `SIGINT` / `SIGTERM` 优雅关闭钩子（测试内嵌启动时可设 `false`）。 */
  readonly installSignalHandlers?: boolean
  readonly stopGraceMs?: number
  readonly readyGraceMs?: number
}

/** 运行中的守护进程句柄。 */
export interface RunningDaemon {
  readonly meta: DaemonRuntimeMeta
  /** 本次守护进程实际生效的访问令牌（未开启鉴权时为空字符串）。 */
  readonly token: string
  readonly core: PrunCore
  readonly reconcileReport: ReconcileReport
  /** 守护进程优雅关闭并释放全部资源后兑现（供前台进程安全退出）。 */
  readonly closed: Promise<void>
  /** 优雅关闭守护进程：终止全部托管服务、清理元数据并释放单实例锁。 */
  shutdown(): Promise<void>
}

/**
 * 启动全局单实例 `prun` 守护进程。
 *
 * @param options 监听地址、端口、局域网模式、数据目录与鉴权选项
 * @returns 运行中的守护进程句柄
 * @throws 当已有活跃 Daemon 持有单实例锁或端口已被占用时抛出错误
 */
export async function startDaemon(options: StartDaemonOptions = {}): Promise<RunningDaemon> {
  const configuredHost = options.host ?? process.env.PRUN_HOST
  const lanRequested = options.lan === true
    || parseBoolEnv(process.env.PRUN_LAN)
    || (configuredHost !== undefined && isWildcardBindHost(configuredHost))
  const host = configuredHost ?? (lanRequested ? '0.0.0.0' : DEFAULT_DAEMON_HOST)
  const port = options.port ?? parsePortEnv(process.env.PRUN_PORT) ?? DEFAULT_DAEMON_PORT
  const lanNoAuth = options.lanNoAuth === true || parseBoolEnv(process.env.PRUN_LAN_NO_AUTH)
  const devOrigin = options.devOrigin ?? process.env.PRUN_DEV_ORIGIN ?? ''
  const envMode = (process.env.PRUN_MODE ?? '').trim().toLowerCase()
  const initialMode: DaemonMode | undefined = options.mode !== undefined
    ? options.mode
    : options.unattended === true || parseBoolEnv(process.env.PRUN_UNATTENDED)
      ? 'unattended'
      : envMode === 'unattended' || envMode === 'standard'
        ? (envMode as DaemonMode)
        : undefined

  const core = new PrunCore({
    prunHome: options.prunHome,
    stopGraceMs: options.stopGraceMs,
    readyGraceMs: options.readyGraceMs,
    initialMode,
  })

  // 局域网模式下默认强制启用访问令牌；未手动指定时自动生成并持久化至 ~/.prun/lan-token。
  const explicitToken = (options.token ?? process.env.PRUN_TOKEN ?? '').trim()
  const token = explicitToken.length > 0
    ? explicitToken
    : lanRequested && !lanNoAuth
      ? await loadOrCreateLanToken(core.paths.lanToken)
      : ''

  const localLanIps = lanRequested ? listLanIpv4Addresses() : []

  // 1. 获取全局单实例锁（自动接管崩溃遗留的陈旧锁）。
  const lock: LockAcquireResult = await acquireDaemonLock(core.paths.daemonLock, core.adapter, {
    host,
    port,
    version: PRUN_VERSION,
  })
  if (!lock.acquired) {
    throw new Error(
      `已有 prun 守护进程正在运行（PID=${lock.holder.pid}，地址 http://${lock.holder.host}:${lock.holder.port}）`,
    )
  }

  let server: ReturnType<typeof Bun.serve> | null = null
  const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>()
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let shuttingDown = false
  const encoder = new TextEncoder()

  const broadcastSse = (event: PrunEvent): void => {
    if (sseClients.size === 0) return
    const payload = encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    for (const controller of [...sseClients]) {
      try {
        controller.enqueue(payload)
      } catch {
        sseClients.delete(controller)
      }
    }
    syncHeartbeatTimer()
  }

  const syncHeartbeatTimer = (): void => {
    if (sseClients.size > 0 && heartbeatTimer === null) {
      heartbeatTimer = setInterval(() => {
        const ping = encoder.encode(`: ping ${Date.now()}\n\n`)
        for (const controller of [...sseClients]) {
          try {
            controller.enqueue(ping)
          } catch {
            sseClients.delete(controller)
          }
        }
        if (sseClients.size === 0 && heartbeatTimer !== null) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = null
        }
      }, SSE_HEARTBEAT_MS)
      heartbeatTimer.unref?.()
    } else if (sseClients.size === 0 && heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  const unsubscribeEvents = core.runner.subscribe(broadcastSse)

  let reconcileReport: ReconcileReport
  try {
    // 2. 启动自愈：校验账本指纹并清理上次崩溃残留进程。
    reconcileReport = await core.initAndReconcile()
  } catch (error) {
    unsubscribeEvents()
    await lock.release()
    throw error
  }

  const startedAt = Date.now()
  let shutdownPromise: Promise<void> | null = null
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise
  })

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise
    shuttingDown = true
    shutdownPromise = (async () => {
      try {
        unsubscribeEvents()
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer)
          heartbeatTimer = null
        }
        for (const controller of sseClients) {
          try {
            controller.close()
          } catch {
            // 忽略已关闭连接。
          }
        }
        sseClients.clear()

        if (server !== null) {
          server.stop(true)
          server = null
        }
        await core.runner.shutdownAll()
        await unlink(core.paths.daemonMeta).catch(() => undefined)
        await lock.release()
      } finally {
        resolveClosed()
      }
    })()
    return shutdownPromise
  }

  try {
    server = Bun.serve({
      hostname: host,
      port,
      idleTimeout: 120,
      fetch: async (req) => {
        if (shuttingDown) {
          return jsonResponse(503, { error: 'shutting-down', message: '守护进程正在关闭' })
        }

        const actualPort = server?.port ?? port
        const currentLanIps = lanRequested ? listLanIpv4Addresses() : localLanIps
        const lanUrls = lanRequested ? currentLanIps.map((ip) => `http://${ip}:${actualPort}`) : []

        // 1. Host 白名单校验（防 DNS Rebinding；局域网模式放行私网 IP 与 *.local）。
        const hostHeader = (req.headers.get('host') ?? '').toLowerCase()
        if (hostHeader.length > 0 && !isAllowedHostHeader(hostHeader, host, lanRequested, currentLanIps)) {
          return jsonResponse(403, { error: 'forbidden-host', message: '拒绝非受信任 Host 访问' })
        }

        // 2. Origin 同源校验（防浏览器跨站 CSRF 滥用写接口）。
        const originHeader = req.headers.get('origin')
        const originAllowed = originHeader === null
          || isAllowedOriginHeader(originHeader, actualPort, host, lanRequested, devOrigin, currentLanIps)
        if (!originAllowed) {
          return jsonResponse(403, { error: 'forbidden-origin', message: '拒绝非同源跨站请求' })
        }

        const url = new URL(req.url)
        const pathname = url.pathname

        // CORS 预检（仅放行受信任同源或 devOrigin）。
        if (req.method === 'OPTIONS') {
          const headers = new Headers()
          if (originHeader !== null && originAllowed) {
            headers.set('access-control-allow-origin', originHeader)
            headers.set('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS')
            headers.set('access-control-allow-headers', 'content-type, authorization, mcp-session-id, x-prun-default-root, x-prun-mode')
          }
          return new Response(null, { status: 204, headers })
        }

        // 免鉴权的只读认证状态端点（仅告知前端是否需要输入 Token，绝不泄露 Token 本身）。
        if (req.method === 'GET' && pathname === '/api/auth/status') {
          const response = jsonResponse(200, {
            ok: true,
            tokenRequired: token.length > 0,
            lanEnabled: lanRequested,
            lanUrls,
            version: PRUN_VERSION,
            mode: core.getMode(),
          })
          if (originHeader !== null && originAllowed) {
            response.headers.set('access-control-allow-origin', originHeader)
          }
          return response
        }

        // 3. PRUN_TOKEN 鉴权（保护 /api、/events 与 /mcp；根页面静态资源与 /api/auth/status 免鉴权以便展示锁屏输入）。
        if (
          token.length > 0
          && (pathname.startsWith('/api/') || pathname === '/events' || pathname === '/mcp')
        ) {
          const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ?? ''
          const queryToken = url.searchParams.get('token') ?? ''
          if (bearer !== token && queryToken !== token) {
            return jsonResponse(401, { error: 'unauthorized', message: '缺少或无效的访问令牌（PRUN_TOKEN）' })
          }
        }

        try {
          // Streamable HTTP MCP 通道
          if (pathname === '/mcp') {
            const defaultRoot = req.headers.get('x-prun-default-root') ?? undefined
            const requestedMode = (req.headers.get('x-prun-mode') ?? url.searchParams.get('mode') ?? '').trim().toLowerCase()
            const mcpMode: DaemonMode = requestedMode === 'unattended' || requestedMode === 'standard'
              ? (requestedMode as DaemonMode)
              : core.getMode()
            const mcpServer = createPrunMcpServer({ core, defaultRoot, mode: mcpMode })
            const transport = new WebStandardStreamableHTTPServerTransport({
              sessionIdGenerator: undefined,
              enableJsonResponse: true,
            })
            await mcpServer.connect(transport)
            const response = await transport.handleRequest(req)
            // JSON 响应体在 handleRequest 返回时已完整生成，可立即释放本次无状态传输资源。
            if (req.method !== 'GET') {
              await transport.close().catch(() => undefined)
              await mcpServer.close().catch(() => undefined)
            }
            return response
          }

          // SSE 实时事件流通道
          if (req.method === 'GET' && pathname === '/events') {
            let ctrl!: ReadableStreamDefaultController<Uint8Array>
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                ctrl = controller
                sseClients.add(controller)
                syncHeartbeatTimer()
                const hello: PrunEvent = { type: 'heartbeat', now: Date.now() }
                controller.enqueue(encoder.encode(`event: heartbeat\ndata: ${JSON.stringify(hello)}\n\n`))
              },
              cancel() {
                sseClients.delete(ctrl)
                syncHeartbeatTimer()
              },
            })
            req.signal.addEventListener('abort', () => {
              sseClients.delete(ctrl)
              syncHeartbeatTimer()
              try {
                ctrl.close()
              } catch {
                // 忽略已关闭流。
              }
            })
            return new Response(stream, {
              status: 200,
              headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache, no-transform',
                connection: 'keep-alive',
                ...(originHeader !== null && originAllowed
                  ? { 'access-control-allow-origin': originHeader }
                  : {}),
              },
            })
          }

          // REST API 通道
          if (pathname.startsWith('/api/')) {
            const response = await handleApiRequest(req, url, {
              core,
              startedAt,
              host,
              port: actualPort,
              tokenRequired: token.length > 0,
              lanEnabled: lanRequested,
              lanUrls,
              requestShutdown: () => {
                setTimeout(() => {
                  void shutdown()
                }, 40)
              },
            })
            if (originHeader !== null && originAllowed) {
              response.headers.set('access-control-allow-origin', originHeader)
            }
            return response
          }

          // 内嵌静态 Web UI 托管
          return serveEmbeddedUi(pathname)
        } catch (error) {
          if (error instanceof RunnerError) {
            return jsonResponse(error.status, {
              error: error.code,
              message: error.message,
              ...(error.extra ?? {}),
            })
          }
          const message = error instanceof Error ? error.message : String(error)
          return jsonResponse(500, { error: 'internal', message })
        }
      },
    })
  } catch (error) {
    unsubscribeEvents()
    await lock.release()
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`守护进程监听 ${host}:${port} 失败（请检查端口是否被占用，或使用 --port 指定其他端口）：${detail}`)
  }

  const actualPort = server.port ?? port
  const connectHost = isWildcardBindHost(host) ? DEFAULT_DAEMON_HOST : host
  const lanUrls = lanRequested ? localLanIps.map((ip) => `http://${ip}:${actualPort}`) : []
  const meta: DaemonRuntimeMeta = {
    pid: process.pid,
    host,
    port: actualPort,
    url: `http://${connectHost}:${actualPort}`,
    startedAt,
    version: PRUN_VERSION,
    tokenRequired: token.length > 0,
    lanEnabled: lanRequested,
    lanUrls,
    mode: core.getMode(),
  }

  await mkdir(dirname(core.paths.daemonMeta), { recursive: true })
  await writeFile(core.paths.daemonMeta, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')

  if (options.installSignalHandlers !== false) {
    const onSignal = (): void => {
      void shutdown().finally(() => {
        process.exit(0)
      })
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }

  return {
    meta,
    token,
    core,
    reconcileReport,
    closed,
    shutdown,
  }
}

interface ApiContext {
  readonly core: PrunCore
  readonly startedAt: number
  readonly host: string
  readonly port: number
  readonly tokenRequired: boolean
  readonly lanEnabled: boolean
  readonly lanUrls: readonly string[]
  readonly requestShutdown: () => void
}

async function handleApiRequest(req: Request, url: URL, ctx: ApiContext): Promise<Response> {
  const { core } = ctx
  const path = url.pathname
  const method = req.method

  // 健康检查
  if (method === 'GET' && path === '/api/health') {
    const mem = process.memoryUsage()
    return jsonResponse(200, {
      ok: true,
      pid: process.pid,
      host: ctx.host,
      port: ctx.port,
      version: PRUN_VERSION,
      startedAt: ctx.startedAt,
      uptimeMs: Date.now() - ctx.startedAt,
      memoryRssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      activeRuns: core.runner.listActiveRuns().length,
      tokenRequired: ctx.tokenRequired,
      lanEnabled: ctx.lanEnabled,
      lanUrls: ctx.lanUrls,
      mode: core.getMode(),
    })
  }

  // 守护进程运行模式查询与热切换（standard / unattended）
  if (method === 'GET' && path === '/api/mode') {
    return jsonResponse(200, { ok: true, mode: core.getMode() })
  }
  if (method === 'POST' && path === '/api/mode') {
    const body = await readJsonBody(req)
    const raw = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : ''
    if (raw !== 'standard' && raw !== 'unattended') {
      throw new RunnerError(400, 'invalid-mode', '无效的运行模式，仅支持 `standard` 或 `unattended`')
    }
    const mode = await core.setMode(raw as DaemonMode)
    return jsonResponse(200, { ok: true, mode })
  }

  // 完整状态快照
  if (method === 'GET' && path === '/api/state') {
    const state: FullStateSnapshot = await core.buildState({
      root: url.searchParams.get('root') ?? undefined,
      refresh: url.searchParams.get('refresh') === '1',
      allowAuto: url.searchParams.get('auto') === '1',
    })
    return jsonResponse(200, state)
  }

  // 本地目录浏览（供 Web UI 逐层点选工作区）
  if (method === 'GET' && path === '/api/fs/list') {
    const rawPath = url.searchParams.get('path') ?? ''
    const showHidden = url.searchParams.get('showHidden') === '1'
    const listing = await listLocalDirectories(rawPath, showHidden)
    return jsonResponse(200, listing)
  }

  // 工作区注册表管理
  if (method === 'GET' && path === '/api/workspaces') {
    return jsonResponse(200, { workspaces: await core.store.listWorkspaces() })
  }
  if (method === 'POST' && path === '/api/workspaces') {
    const body = await readJsonBody(req)
    const root = String(body.root ?? '').trim()
    if (root.length === 0) throw new RunnerError(400, 'invalid-root', '请提供有效的工作区路径')
    const record = await core.store.registerWorkspace(root, {
      name: typeof body.name === 'string' ? body.name : undefined,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      scanDepth: typeof body.scanDepth === 'number' ? body.scanDepth : undefined,
    })
    const workspaces = await core.store.listWorkspaces()
    core.runner.emit({ type: 'workspaces:updated', workspaces })
    return jsonResponse(200, { workspace: record, workspaces })
  }
  if (method === 'PATCH' && path === '/api/workspaces') {
    const body = await readJsonBody(req)
    const root = String(body.root ?? '').trim()
    if (root.length === 0) throw new RunnerError(400, 'invalid-root', '缺少 root 参数')
    const defaultsPatch: WorkspaceDefaultsPatch | null | undefined = body.defaults === null
      ? null
      : body.defaults !== undefined && typeof body.defaults === 'object' && !Array.isArray(body.defaults)
        ? (body.defaults as WorkspaceDefaultsPatch)
        : undefined
    const workspaces = await core.store.updateWorkspace(root, {
      name: typeof body.name === 'string' ? body.name : undefined,
      pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
      scanDepth: body.scanDepth === null || typeof body.scanDepth === 'number' ? body.scanDepth : undefined,
      defaults: defaultsPatch,
    })
    core.scanner.invalidate(root)
    core.runner.emit({ type: 'workspaces:updated', workspaces })
    core.runner.emit({ type: 'workspace:changed', root })
    return jsonResponse(200, { workspaces })
  }
  if (method === 'POST' && path === '/api/workspaces/reset-projects') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    const cleared = await core.store.clearWorkspaceProjectSettings(root)
    core.scanner.invalidate(root)
    core.runner.emit({ type: 'workspace:changed', root })
    return jsonResponse(200, { ok: true, root, cleared })
  }
  if (method === 'DELETE' && path === '/api/workspaces') {
    const body = await readJsonBody(req)
    const root = String(body.root ?? url.searchParams.get('root') ?? '').trim()
    if (root.length === 0) throw new RunnerError(400, 'invalid-root', '缺少 root 参数')
    const workspaces = await core.store.removeWorkspace(root)
    core.runner.emit({ type: 'workspaces:updated', workspaces })
    return jsonResponse(200, { workspaces })
  }

  // 无项目自由命令启动（无人值守模式 / 自定义直跑服务）
  if (method === 'POST' && path === '/api/runs/command') {
    const body = await readJsonBody(req)
    const run = await core.runner.startCommand({
      command: typeof body.command === 'string' ? body.command : undefined,
      argv: Array.isArray(body.argv) ? body.argv.map((item) => String(item)) : undefined,
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      name: typeof body.name === 'string' ? body.name : undefined,
      mode: body.mode === 'oneshot' ? 'oneshot' : 'service',
      env: body.env !== null && typeof body.env === 'object' && !Array.isArray(body.env)
        ? (body.env as Record<string, string>)
        : undefined,
      envFile: typeof body.envFile === 'string' ? body.envFile : undefined,
      toolVersions: body.toolVersions !== null && typeof body.toolVersions === 'object' && !Array.isArray(body.toolVersions)
        ? (body.toolVersions as Record<string, string>)
        : undefined,
      waitReady: body.waitReady === true,
      waitTimeoutSec: typeof body.waitTimeoutSec === 'number' ? body.waitTimeoutSec : undefined,
    })
    return jsonResponse(200, { run, overview: await core.runner.buildOverview() })
  }

  // 服务运行生命周期
  if (method === 'POST' && path === '/api/runs/start') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    const run = await core.runner.startProject({
      root,
      projectId: String(body.projectId ?? ''),
      taskId: typeof body.taskId === 'string' ? body.taskId : undefined,
      waitReady: body.waitReady === true,
      waitTimeoutSec: typeof body.waitTimeoutSec === 'number' ? body.waitTimeoutSec : undefined,
    })
    return jsonResponse(200, { run, overview: await core.runner.buildOverview() })
  }

  if (method === 'POST' && path === '/api/runs/stop') {
    const body = await readJsonBody(req)
    const run = await core.runner.stopRun(String(body.runId ?? ''))
    return jsonResponse(200, { run, overview: await core.runner.buildOverview() })
  }

  if (method === 'POST' && path === '/api/runs/stop-all') {
    const body = await readJsonBody(req)
    const root = body.all === true ? undefined : requireRoot(body.root)
    const stopped = await core.runner.stopAll(root)
    return jsonResponse(200, { stopped, overview: await core.runner.buildOverview() })
  }

  if (method === 'POST' && path === '/api/runs/restart') {
    const body = await readJsonBody(req)
    const run = await core.runner.restartRun(String(body.runId ?? ''), {
      waitReady: body.waitReady === true,
      waitTimeoutSec: typeof body.waitTimeoutSec === 'number' ? body.waitTimeoutSec : undefined,
    })
    return jsonResponse(200, { run, overview: await core.runner.buildOverview() })
  }

  if (method === 'POST' && path === '/api/runs/restart-all') {
    const body = await readJsonBody(req)
    const root = body.all === true ? undefined : requireRoot(body.root)
    const result = await core.runner.restartAll(root, { changedOnly: body.changedOnly === true })
    return jsonResponse(200, { ...result, overview: await core.runner.buildOverview() })
  }

  // 日志读取与项目历史运行列表
  if (method === 'GET' && path === '/api/runs/logs') {
    const runId = url.searchParams.get('runId') ?? ''
    const fromFile = url.searchParams.get('fromFile') === '1'
    const data = await core.runner.readRunLogChunks(runId, { fromFile })
    return jsonResponse(200, data)
  }

  if (method === 'GET' && path === '/api/runs/logs/text') {
    const runId = url.searchParams.get('runId') ?? ''
    const tail = Number(url.searchParams.get('tail') ?? '0')
    const stripColors = url.searchParams.get('stripAnsi') !== '0'
    const { run, chunks } = await core.runner.readRunLogChunks(runId, { fromFile: true })
    const body = core.logs.formatChunksAsText(chunks, {
      tailLines: Number.isFinite(tail) && tail > 0 ? Math.floor(tail) : undefined,
      stripColors,
    })
    const header = [
      `# prun run ${run.id}`,
      `project: ${run.projectName} (${run.projectId})`,
      `task: ${run.taskLabel}`,
      `command: ${run.command}`,
      `cwd: ${run.cwd}`,
      `status: ${run.status}${run.exitCode === null ? '' : ` exit=${run.exitCode}`}`,
      `error: ${run.errorSummary ?? '-'}`,
      '',
      body,
    ].join('\n')
    const headers = new Headers({
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    })
    if (run.logFile !== null) headers.set('x-log-file', run.logFile)
    return new Response(header, { status: 200, headers })
  }

  if (method === 'GET' && path === '/api/runs/history') {
    const root = requireRoot(url.searchParams.get('root'))
    const projectId = url.searchParams.get('projectId') ?? ''
    if (projectId.length === 0) throw new RunnerError(400, 'invalid-project', '缺少 projectId')
    const runs = await core.runner.listProjectRuns(root, projectId, 25)
    return jsonResponse(200, { runs })
  }

  // 项目启动设置（含 workingDirectory、launchFrom 与项目级环境变量）
  if (method === 'POST' && path === '/api/projects/settings') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    const projectId = String(body.projectId ?? '')
    const saved = await core.store.saveProjectSetting(root, projectId, {
      defaultTaskId: typeof body.defaultTaskId === 'string' || body.defaultTaskId === null ? body.defaultTaskId : undefined,
      customCommand: typeof body.customCommand === 'string' || body.customCommand === null ? body.customCommand : undefined,
      manager: typeof body.manager === 'string' || body.manager === null ? (body.manager as PackageManagerId | null) : undefined,
      workingDirectory: typeof body.workingDirectory === 'string' || body.workingDirectory === null ? body.workingDirectory : undefined,
      launchFrom: body.launchFrom === 'project' || body.launchFrom === 'aggregator' || body.launchFrom === null
        ? body.launchFrom
        : undefined,
      mavenRunMode: body.mavenRunMode === 'direct' || body.mavenRunMode === 'spring-boot' || body.mavenRunMode === null
        ? body.mavenRunMode
        : undefined,
      mainClass: typeof body.mainClass === 'string' || body.mainClass === null ? body.mainClass : undefined,
      jvmArgs: typeof body.jvmArgs === 'string' || body.jvmArgs === null ? body.jvmArgs : undefined,
      includeProvidedScope: typeof body.includeProvidedScope === 'boolean' || body.includeProvidedScope === null
        ? body.includeProvidedScope
        : undefined,
      envFile: typeof body.envFile === 'string' || body.envFile === null ? body.envFile : undefined,
      env: body.env === null
        ? null
        : body.env !== undefined && typeof body.env === 'object' && !Array.isArray(body.env)
          ? (body.env as Record<string, string>)
          : undefined,
      toolVersions: body.toolVersions === null
        ? null
        : body.toolVersions !== undefined && typeof body.toolVersions === 'object' && !Array.isArray(body.toolVersions)
          ? (body.toolVersions as Record<string, string>)
          : undefined,
    })
    core.scanner.invalidate(root)
    core.runner.emit({ type: 'workspace:changed', root })
    return jsonResponse(200, { ok: true, projectId, settings: saved })
  }

  // 服务编排
  if (method === 'POST' && path === '/api/orchestrations/save') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    const items = Array.isArray(body.items)
      ? (body.items as Array<{ projectId: string; taskId?: string | null; waitReady?: boolean }>)
      : []
    const { record } = await core.orchestrator.save(root, {
      id: typeof body.id === 'string' ? body.id : undefined,
      name: String(body.name ?? ''),
      items,
      autoStart: body.autoStart === true,
      readyTimeoutSec: typeof body.readyTimeoutSec === 'number' ? body.readyTimeoutSec : undefined,
    })
    const scan = await core.scanner.scan(root)
    return jsonResponse(200, {
      record,
      orchestrations: await core.orchestrator.describe(root, scan),
    })
  }

  if (method === 'POST' && path === '/api/orchestrations/delete') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    await core.orchestrator.delete(root, String(body.id ?? ''))
    const scan = await core.scanner.scan(root)
    return jsonResponse(200, { orchestrations: await core.orchestrator.describe(root, scan) })
  }

  if (method === 'POST' && path === '/api/orchestrations/start') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    const key = String(body.id ?? body.name ?? '')
    const result = await core.orchestrator.start(root, key)
    return jsonResponse(200, { ...result, overview: await core.runner.buildOverview() })
  }

  if (method === 'POST' && path === '/api/orchestrations/stop') {
    const body = await readJsonBody(req)
    const root = requireRoot(body.root)
    const key = String(body.id ?? body.name ?? '')
    const result = await core.orchestrator.stop(root, key)
    return jsonResponse(200, { ...result, overview: await core.runner.buildOverview() })
  }

  // 运行环境管理（自定义路径、本地自动发现、prun 全局默认与可选 mise 融合）
  if (method === 'GET' && path === '/api/runtimes') {
    const refresh = url.searchParams.get('refresh') === '1'
    return jsonResponse(200, await core.runtime.getOverview({ refresh }))
  }

  if (method === 'POST' && path === '/api/runtimes/custom') {
    const body = await readJsonBody(req)
    const result = await core.runtime.addCustomRuntime({
      tool: String(body.tool ?? ''),
      path: String(body.path ?? ''),
      label: typeof body.label === 'string' ? body.label : undefined,
    })
    core.scanner.invalidate()
    core.runner.emit({ type: 'tools:updated', dir: result.record.homePath })
    return jsonResponse(200, result)
  }

  if (method === 'DELETE' && path === '/api/runtimes/custom') {
    const body = await readJsonBody(req)
    const id = String(body.id ?? url.searchParams.get('id') ?? '').trim()
    if (id.length === 0) throw new RunnerError(400, 'invalid-runtime', '缺少自定义运行环境 id')
    const overview = await core.runtime.removeCustomRuntime(id)
    core.scanner.invalidate()
    core.runner.emit({ type: 'tools:updated', dir: '' })
    return jsonResponse(200, { ok: true, overview })
  }

  if (method === 'POST' && path === '/api/runtimes/default') {
    const body = await readJsonBody(req)
    const tool = String(body.tool ?? '')
    const spec = typeof body.spec === 'string' ? body.spec : null
    const overview = await core.runtime.setPrunDefault(tool, spec)
    core.scanner.invalidate()
    core.runner.emit({ type: 'tools:updated', dir: '' })
    return jsonResponse(200, { ok: true, overview })
  }

  if (method === 'POST' && path === '/api/runtimes/install') {
    const body = await readJsonBody(req)
    const tool = String(body.tool ?? '').trim()
    const version = String(body.version ?? '').trim()
    const logs: string[] = []
    await core.mise.installToolVersion(tool, version, (chunk) => logs.push(chunk))
    core.runtime.invalidate()
    core.scanner.invalidate()
    core.runner.emit({ type: 'tools:updated', dir: '' })
    return jsonResponse(200, {
      ok: true,
      tool,
      version,
      output: logs.join(''),
      overview: await core.runtime.getOverview({ refresh: true }),
    })
  }

  // mise 工具链（支持工作区根或任意子项目目录）
  if (method === 'GET' && path === '/api/mise') {
    const dir = requireRoot(url.searchParams.get('dir') ?? url.searchParams.get('root'))
    const refresh = url.searchParams.get('refresh') === '1'
    return jsonResponse(200, await core.mise.listTools(dir, { refresh }))
  }

  if (method === 'GET' && path === '/api/mise/versions') {
    const dir = requireRoot(url.searchParams.get('dir') ?? url.searchParams.get('root'))
    const tool = url.searchParams.get('tool') ?? ''
    return jsonResponse(200, await core.mise.fetchRemoteVersions(dir, tool))
  }

  if (method === 'POST' && path === '/api/mise/use') {
    const body = await readJsonBody(req)
    const dir = requireRoot(body.dir ?? body.root)
    const res = await core.mise.useVersion({
      dir,
      tool: String(body.tool ?? ''),
      version: String(body.version ?? ''),
      scope: body.scope === 'project' ? 'project' : 'global',
    })
    core.runtime.invalidate()
    core.scanner.invalidate()
    core.runner.emit({ type: 'tools:updated', dir })
    return jsonResponse(200, { ...res, tools: await core.mise.listTools(dir, { refresh: true }) })
  }

  if (method === 'POST' && path === '/api/mise/unuse') {
    const body = await readJsonBody(req)
    const dir = requireRoot(body.dir ?? body.root)
    const res = await core.mise.unuseVersion({
      dir,
      tool: String(body.tool ?? ''),
    })
    core.runtime.invalidate()
    core.scanner.invalidate()
    core.runner.emit({ type: 'tools:updated', dir })
    return jsonResponse(200, { ...res, tools: await core.mise.listTools(dir, { refresh: true }) })
  }

  // 在线安全孤儿清扫（自动保护当前活跃 runId）
  if (method === 'POST' && path === '/api/cleanup') {
    const body = await readJsonBody(req)
    const report = await cleanupOrphans({
      adapter: core.adapter,
      ledger: core.supervisor.ledger,
      auditLogFile: core.paths.auditLogFile,
      excludeRunIds: core.supervisor.activeRunIds(),
      dryRun: body.dryRun === true,
    })
    return jsonResponse(200, report)
  }

  // 系统健康诊断
  if (method === 'GET' && path === '/api/doctor') {
    const capabilities = await core.adapter.checkCapabilities()
    const miseProbe = await core.mise.probeCommand('mise')
    const ledger = await core.supervisor.ledger.list()
    const activeIds = core.supervisor.activeRunIds()
    const tracked = await core.adapter.findProcessesByRunId()
    const orphans = tracked.filter((proc) => !activeIds.has(proc.runId))
    const mem = process.memoryUsage()
    return jsonResponse(200, {
      ok: capabilities.issues.length === 0 && orphans.length === 0,
      daemon: {
        running: true,
        pid: process.pid,
        host: ctx.host,
        port: ctx.port,
        uptimeMs: Date.now() - ctx.startedAt,
        memoryRssBytes: mem.rss,
        activeRuns: activeIds.size,
      },
      ledger: {
        path: core.paths.activeRuns,
        entries: ledger.length,
        consistent: ledger.length === activeIds.size,
      },
      capabilities,
      mise: miseProbe,
      orphans,
    })
  }

  // 优雅关闭守护进程
  if (method === 'POST' && path === '/api/daemon/shutdown') {
    ctx.requestShutdown()
    return jsonResponse(200, { ok: true, message: '守护进程正在优雅关闭并停止所有托管服务' })
  }

  throw new RunnerError(404, 'not-found', `未知接口：${method} ${path}`)
}

/** 托管内嵌 Web UI 静态资源（SPA 路径自动回落至 `/index.html`）。 */
function serveEmbeddedUi(pathname: string): Response {
  const key = pathname === '/' ? '/index.html' : pathname
  const asset = EMBEDDED_UI_ASSETS[key] ?? EMBEDDED_UI_ASSETS['/index.html']
  if (asset === undefined) {
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>prun</title><body style="font-family:system-ui;padding:32px"><h1>prun Daemon 正在运行</h1><p>尚未嵌入前端产物，请先构建 Web UI（<code>bun run build</code>）。</p></body>',
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  }
  const bytes = Buffer.from(asset.base64, 'base64')
  const immutable = key.startsWith('/assets/')
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': asset.contentType,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    },
  })
}

function jsonResponse(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text()
  if (text.trim().length === 0) return {}
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed !== null && typeof parsed === 'object') return parsed as Record<string, unknown>
    throw new Error('not object')
  } catch {
    throw new RunnerError(400, 'invalid-json', '请求体必须是合法 JSON 对象')
  }
}

function requireRoot(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RunnerError(400, 'invalid-root', '缺少工作区路径参数 `root`')
  }
  return value.trim()
}

function parsePortEnv(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim().length === 0) return null
  const num = Number(raw)
  return Number.isInteger(num) && num > 0 && num <= 65535 ? num : null
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const val = raw.trim().toLowerCase()
  return val === '1' || val === 'true' || val === 'yes'
}

/** 列出指定路径下的子目录、面包屑与轻量工程标记（供 Web UI 逐层点选目录）。 */
async function listLocalDirectories(
  rawPath: string,
  showHidden: boolean,
): Promise<{
  path: string
  home: string
  parent: string | null
  breadcrumbs: Array<{ label: string; path: string }>
  entries: Array<{ name: string; path: string; markers: string[] }>
}> {
  const home = resolve(os.homedir())
  const trimmed = rawPath.trim()
  const expanded = trimmed.length === 0
    ? home
    : trimmed === '~'
      ? home
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(home, trimmed.slice(2))
        : trimmed
  const target = resolve(expanded)

  const info = await stat(target).catch(() => null)
  if (info === null || !info.isDirectory()) {
    throw new RunnerError(400, 'invalid-directory', `目录不存在或无权限访问：${target}`)
  }

  let dirEntries
  try {
    dirEntries = await readdir(target, { withFileTypes: true })
  } catch {
    throw new RunnerError(403, 'unreadable-directory', `无法读取目录内容：${target}`)
  }

  const dirs = dirEntries
    .filter((entry) => {
      if (!showHidden && entry.name.startsWith('.')) return false
      if (entry.isDirectory()) return true
      // 允许跟随符号链接目录。
      if (entry.isSymbolicLink()) {
        try {
          return existsSync(join(target, entry.name))
        } catch {
          return false
        }
      }
      return false
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

  const entries: Array<{ name: string; path: string; markers: string[] }> = []
  for (let i = 0; i < dirs.length; i += 1) {
    const entry = dirs[i]!
    const full = join(target, entry.name)
    if (entry.isSymbolicLink()) {
      const linkInfo = await stat(full).catch(() => null)
      if (linkInfo === null || !linkInfo.isDirectory()) continue
    }
    const markers: string[] = []
    // 对前 120 个子目录做微秒级工程标志文件探测，方便快速识别代码仓库。
    if (i < 120) {
      if (existsSync(join(full, 'pom.xml'))) markers.push('Maven')
      if (existsSync(join(full, 'build.gradle')) || existsSync(join(full, 'build.gradle.kts'))) {
        markers.push('Gradle')
      }
      if (existsSync(join(full, 'package.json'))) markers.push('前端')
    }
    entries.push({ name: entry.name, path: full, markers })
  }

  const parentDir = dirname(target)
  const parent = parentDir === target ? null : parentDir

  // 构建可点击面包屑（若在 home 之下以 `~` 开头更简洁）。
  const breadcrumbs: Array<{ label: string; path: string }> = []
  const parsed = parse(target)
  const rootPrefix = parsed.root
  const remainder = target.slice(rootPrefix.length)
  const segments = remainder.split(/[\\/]+/).filter((seg) => seg.length > 0)
  breadcrumbs.push({ label: rootPrefix || '/', path: rootPrefix || '/' })
  let acc = rootPrefix
  for (const seg of segments) {
    acc = join(acc, seg)
    breadcrumbs.push({ label: seg, path: acc })
  }

  return {
    path: target,
    home,
    parent,
    breadcrumbs,
    entries,
  }
}
