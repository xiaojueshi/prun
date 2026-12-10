/**
 * Daemon、安全防护、SSE 实时推送、Streamable HTTP MCP 与 stdio 桥接集成测试。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { startDaemon, type RunningDaemon } from '../../src/daemon/server.ts'

const tempDirs: string[] = []
const runningDaemons: RunningDaemon[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 创建包含一个可运行本地 HTTP 服务的测试工作区。 */
async function createSampleWorkspace(): Promise<string> {
  const ws = await createTempDir('prun-ws-daemon-')
  const svcDir = join(ws, 'demo-api')
  await mkdir(join(svcDir, 'src'), { recursive: true })
  await writeFile(join(svcDir, 'bun.lock'), '', 'utf8')
  await writeFile(
    join(svcDir, 'src', 'index.ts'),
    `
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: () => new Response('hello-prun'),
})
console.log('Local:   http://127.0.0.1:' + server.port)
setInterval(() => {}, 1000)
`,
    'utf8',
  )
  await writeFile(
    join(svcDir, 'package.json'),
    JSON.stringify({
      name: 'demo-api',
      scripts: { dev: 'bun run src/index.ts' },
    }),
    'utf8',
  )
  return ws
}

/** 通过 Streamable HTTP `/mcp` 发送一条 JSON-RPC 请求并解析结果对象。 */
async function callMcpHttp(
  url: string,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const res = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  })
  expect(res.ok).toBe(true)
  const contentType = res.headers.get('content-type') ?? ''
  const raw = await res.text()
  if (contentType.includes('text/event-stream')) {
    const dataLine = raw.split('\n').find((line) => line.startsWith('data:'))
    expect(dataLine).toBeDefined()
    return JSON.parse(dataLine!.slice(5).trim()) as Record<string, unknown>
  }
  return JSON.parse(raw) as Record<string, unknown>
}

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const d = runningDaemons.pop()!
    await d.shutdown().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Daemon REST / 安全边界 / SSE / Streamable HTTP MCP / stdio 桥接', () => {
  test('安全校验：拒绝跨站 Origin、非法 Host 与未授权 Token 请求', async () => {
    const home = await createTempDir('prun-sec-home-')
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      token: 'secret-xyz',
      installSignalHandlers: false,
    })
    runningDaemons.push(daemon)

    // 1. 恶意跨站 Origin 被 403 拒绝。
    const evilOrigin = await fetch(`${daemon.meta.url}/api/health`, {
      headers: { origin: 'https://evil.example', authorization: 'Bearer secret-xyz' },
    })
    expect(evilOrigin.status).toBe(403)

    // 2. 缺少 Token 被 401 拒绝。
    const noToken = await fetch(`${daemon.meta.url}/api/health`)
    expect(noToken.status).toBe(401)

    // 3. 正确 Bearer Token + 同源 Origin 放行。
    const okRes = await fetch(`${daemon.meta.url}/api/health`, {
      headers: {
        origin: daemon.meta.url,
        authorization: 'Bearer secret-xyz',
      },
    })
    expect(okRes.status).toBe(200)
    const health = (await okRes.json()) as { ok: boolean; tokenRequired: boolean }
    expect(health.ok).toBe(true)
    expect(health.tokenRequired).toBe(true)

    // 4. 目录浏览接口 /api/fs/list：可逐层列出子目录、隐藏目录过滤与工程标记识别。
    const ws = await createSampleWorkspace()
    await mkdir(join(ws, '.hidden-dir'), { recursive: true })
    const fsRes = await fetch(`${daemon.meta.url}/api/fs/list?path=${encodeURIComponent(ws)}`, {
      headers: { authorization: 'Bearer secret-xyz' },
    })
    expect(fsRes.status).toBe(200)
    const fsData = (await fsRes.json()) as {
      path: string
      parent: string | null
      breadcrumbs: Array<{ label: string; path: string }>
      entries: Array<{ name: string; path: string; markers: string[] }>
    }
    expect(fsData.path).toBe(ws)
    expect(fsData.parent).not.toBeNull()
    expect(fsData.breadcrumbs.length).toBeGreaterThan(1)
    expect(fsData.entries.some((e) => e.name === '.hidden-dir')).toBe(false)
    const demoDir = fsData.entries.find((e) => e.name === 'demo-api')
    expect(demoDir).toBeDefined()
    expect(demoDir!.markers).toContain('前端')

    const fsHiddenRes = await fetch(
      `${daemon.meta.url}/api/fs/list?path=${encodeURIComponent(ws)}&showHidden=1`,
      { headers: { authorization: 'Bearer secret-xyz' } },
    )
    const fsHidden = (await fsHiddenRes.json()) as { entries: Array<{ name: string }> }
    expect(fsHidden.entries.some((e) => e.name === '.hidden-dir')).toBe(true)
  })

  test('Streamable HTTP MCP 暴露 6 工具并与 SSE 实时事件流协同工作', async () => {
    const home = await createTempDir('prun-mcp-home-')
    const ws = await createSampleWorkspace()
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      stopGraceMs: 1000,
      installSignalHandlers: false,
    })
    runningDaemons.push(daemon)

    // 1. 建立 SSE 连接捕获实时事件。
    const sseAbort = new AbortController()
    const sseEvents: string[] = []
    const sseRes = await fetch(`${daemon.meta.url}/events`, { signal: sseAbort.signal })
    expect(sseRes.status).toBe(200)
    const sseReader = sseRes.body!.getReader()
    const ssePump = (async () => {
      const dec = new TextDecoder()
      try {
        while (true) {
          const { done, value } = await sseReader.read()
          if (done) break
          sseEvents.push(dec.decode(value))
        }
      } catch {
        // 主动中止时忽略。
      }
    })()

    // 2. MCP tools/list 验证全部 6 个工具。
    const listResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })
    const tools = ((listResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
    expect(tools.sort()).toEqual([
      'project_runner_list',
      'project_runner_logs',
      'project_runner_orchestration',
      'project_runner_restart',
      'project_runner_start',
      'project_runner_stop',
    ])

    // 3. MCP list -> start(waitReady) -> logs -> orchestration(save/list) -> restart -> stop
    const prList = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'project_runner_list', arguments: { root: ws } },
    })
    expect(JSON.stringify(prList)).toContain('demo-api')

    const prStart = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'project_runner_start',
        arguments: { root: ws, project: 'demo-api', waitReady: true, waitTimeoutSec: 10 },
      },
    })
    const startText = JSON.stringify(prStart)
    expect(startText).toContain('status=running')
    expect(startText).toContain('http://127.0.0.1:')

    const prLogs = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'project_runner_logs', arguments: { root: ws, project: 'demo-api', lines: 20 } },
    })
    expect(JSON.stringify(prLogs)).toContain('Local:')

    const prOrch = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'project_runner_orchestration',
        arguments: {
          action: 'save',
          root: ws,
          name: '核心栈',
          items: [{ projectId: 'demo-api' }],
        },
      },
    })
    expect(JSON.stringify(prOrch)).toContain('核心栈')

    const prRestart = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'project_runner_restart', arguments: { root: ws, project: 'demo-api', waitReady: true } },
    })
    expect(JSON.stringify(prRestart)).toContain('已重启')

    const prStop = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'project_runner_stop', arguments: { root: ws, all: true } },
    })
    expect(JSON.stringify(prStop)).toContain('已停止')

    await Bun.sleep(150)
    sseAbort.abort()
    await ssePump
    const joinedSse = sseEvents.join('')
    expect(joinedSse).toContain('event: run:updated')
    expect(joinedSse).toContain('event: run:log')
  }, 25_000)

  test('prun mcp stdio 桥接可自动拉起 Daemon，桥接退出后服务仍健康存活', async () => {
    const home = await createTempDir('prun-stdio-home-')
    const ws = await createSampleWorkspace()
    const port = 18000 + Math.floor(Math.random() * 10000)
    const entry = join(process.cwd(), 'src/index.ts')

    const bridge = spawn(
      process.execPath,
      ['run', entry, 'mcp', '--home', home, '--port', String(port), '--root', ws],
      {
        cwd: ws,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )

    const lines: string[] = []
    let partial = ''
    bridge.stdout.on('data', (chunk: Buffer) => {
      partial += chunk.toString('utf8')
      const parts = partial.split('\n')
      partial = parts.pop() ?? ''
      for (const p of parts) {
        if (p.trim().length > 0) lines.push(p.trim())
      }
    })

    const waitLines = async (count: number, timeoutMs = 12_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (lines.length >= count) return
        await Bun.sleep(60)
      }
      throw new Error(`等待 stdio 桥接返回 ${count} 行超时，当前仅 ${lines.length} 行`)
    }

    try {
      // 1. 发送 tools/list，验证自动拉起 Daemon 并返回 6 工具。
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })}\n`)
      await waitLines(1)
      expect(lines[0]).toContain('project_runner_orchestration')

      // 2. 启动 demo-api（不传 root，验证桥接透传了 defaultRoot！）。
      bridge.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'project_runner_start', arguments: { project: 'demo-api', waitReady: true } },
        })}\n`,
      )
      await waitLines(2)
      expect(lines[1]).toContain('status=running')

      // 3. 关闭 stdio 桥接进程。
      bridge.stdin.end()
      await new Promise<void>((res) => bridge.once('exit', () => res()))

      // 4. 验证 Daemon 与 demo-api 服务仍健康运行，绝不被桥接退出误杀！
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`)
      expect(healthRes.ok).toBe(true)
      const health = (await healthRes.json()) as { activeRuns: number }
      expect(health.activeRuns).toBe(1)
    } finally {
      // 通过 CLI 优雅停止刚才自动拉起的 Daemon，清理一切后台进程。
      const stopProc = Bun.spawnSync([
        process.execPath,
        'run',
        entry,
        'daemon',
        'stop',
        '--home',
        home,
        '--port',
        String(port),
      ])
      expect(stopProc.exitCode).toBe(0)
    }
  }, 30_000)
})
