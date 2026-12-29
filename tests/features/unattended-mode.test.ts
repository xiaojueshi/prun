/**
 * 无人值守模式（Unattended Mode）集成测试：
 * - 模式持久化（config.json）与热切换（GET/POST /api/mode + SSE mode:updated）；
 * - 无人值守模式下 buildState 跳过工作区与项目扫描；
 * - MCP 工具集随模式动态切换（standard 暴露 6 个 project_runner_*；unattended 仅暴露 5 个 service_*）；
 * - 无项目自由命令启动（command / argv / env / waitReady）、日志查看、停止、重启与历史再启动（含 env 保持与历史轨迹关联）；
 * - `POST /api/runs/command` 与 `restartAll`。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

/** 在临时目录创建一个简单的 Bun HTTP 服务脚本（无 package.json / pom.xml，不是任何项目）。 */
async function createStandaloneScriptDir(): Promise<{ dir: string; scriptPath: string }> {
  const dir = await createTempDir('prun-unattended-cwd-')
  const scriptPath = join(dir, 'server.ts')
  await writeFile(
    scriptPath,
    `
const label = process.env.SERVICE_TAG ?? 'default-tag'
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: () => new Response('ok:' + label),
})
console.log('BOOT_TAG=' + label)
console.log('Local:   http://127.0.0.1:' + server.port)
setInterval(() => {}, 1000)
`,
    'utf8',
  )
  return { dir, scriptPath }
}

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

describe('无人值守模式（Unattended Mode）', () => {
  test('模式切换持久化、跳过工作区扫描，且 MCP 工具集随模式实时切换', async () => {
    const home = await createTempDir('prun-mode-home-')
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      unattended: true,
      stopGraceMs: 1000,
      installSignalHandlers: false,
    })
    runningDaemons.push(daemon)

    // 1. 初始状态即为 unattended，/api/health、/api/auth/status、/api/state 均返回 mode=unattended 且无工作区。
    expect(daemon.meta.mode).toBe('unattended')
    const authRes = await fetch(`${daemon.meta.url}/api/auth/status`)
    const authData = (await authRes.json()) as { mode: string }
    expect(authData.mode).toBe('unattended')

    const stateRes = await fetch(`${daemon.meta.url}/api/state`)
    const stateData = (await stateRes.json()) as {
      mode: string
      workspaces: unknown[]
      workspace: unknown
    }
    expect(stateData.mode).toBe('unattended')
    expect(stateData.workspaces).toEqual([])
    expect(stateData.workspace).toBeNull()

    // 2. 无人值守模式下 /mcp 仅暴露 5 个无项目 service_* 工具。
    const unattendedToolsResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })
    const unattendedTools = ((unattendedToolsResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
    expect(unattendedTools.sort()).toEqual([
      'service_list',
      'service_logs',
      'service_restart',
      'service_start',
      'service_stop',
    ])

    // 3. 监听 SSE 并热切换回 standard 模式，验证收到 mode:updated 事件且 MCP 立即切回 6 个 project_runner_* 工具。
    const sseAbort = new AbortController()
    const sseEvents: string[] = []
    const sseRes = await fetch(`${daemon.meta.url}/events`, { signal: sseAbort.signal })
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
        // 忽略中止错误
      }
    })()

    const switchRes = await fetch(`${daemon.meta.url}/api/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'standard' }),
    })
    expect(switchRes.status).toBe(200)
    expect(((await switchRes.json()) as { mode: string }).mode).toBe('standard')

    await Bun.sleep(80)
    sseAbort.abort()
    await ssePump
    expect(sseEvents.join('')).toContain('event: mode:updated')
    expect(sseEvents.join('')).toContain('"mode":"standard"')

    const standardToolsResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    })
    const standardTools = ((standardToolsResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
    expect(standardTools.sort()).toEqual([
      'project_runner_list',
      'project_runner_logs',
      'project_runner_orchestration',
      'project_runner_restart',
      'project_runner_start',
      'project_runner_stop',
    ])

    // 4. 在标准模式下，显式携带 x-prun-mode: unattended 仍可访问无人值守工具集（供 prun mcp --unattended 使用）。
    const headerOverrideResp = await callMcpHttp(
      daemon.meta.url,
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { 'x-prun-mode': 'unattended' },
    )
    const overrideTools = ((headerOverrideResp.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
    expect(overrideTools.sort()).toEqual([
      'service_list',
      'service_logs',
      'service_restart',
      'service_start',
      'service_stop',
    ])

    // 5. 切回 unattended 后重启 Daemon（不显式传 unattended），应自动恢复持久化的 unattended 模式。
    await fetch(`${daemon.meta.url}/api/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'unattended' }),
    })
    await daemon.shutdown()
    runningDaemons.pop()

    const restarted = await startDaemon({
      prunHome: home,
      port: 0,
      stopGraceMs: 1000,
      installSignalHandlers: false,
    })
    runningDaemons.push(restarted)
    expect(restarted.meta.mode).toBe('unattended')
  })

  test('MCP 无人值守全生命周期：service_start -> service_list -> service_logs -> service_restart -> service_stop -> 历史再启动', async () => {
    const home = await createTempDir('prun-unattended-home-')
    const { dir, scriptPath } = await createStandaloneScriptDir()
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      unattended: true,
      stopGraceMs: 1000,
      installSignalHandlers: false,
    })
    runningDaemons.push(daemon)

    // 1. 通过 MCP service_start 直接运行无项目脚本（带自定义 env、name 与 waitReady）。
    const startResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'service_start',
        arguments: {
          name: 'ai-demo-api',
          command: `${JSON.stringify(process.execPath)} run ${JSON.stringify(scriptPath)}`,
          cwd: dir,
          env: { SERVICE_TAG: 'alpha-42' },
          waitReady: true,
          waitTimeoutSec: 10,
        },
      },
    })
    const startText = JSON.stringify(startResp)
    expect(startText).toContain('已启动 ai-demo-api')
    expect(startText).toContain('status=running')
    expect(startText).toContain('http://127.0.0.1:')

    // 确认不会隐式登记任何工作区。
    expect(await daemon.core.store.listWorkspaces()).toEqual([])

    // 2. service_list 返回该活跃服务（含 cwd 和 cmd）。
    const listResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'service_list', arguments: {} },
    })
    const listText = JSON.stringify(listResp)
    expect(listText).toContain('ai-demo-api')
    expect(listText).toContain(dir)

    // 3. service_logs 读取输出（验证自定义 env 生效）。
    const logsResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'service_logs', arguments: { name: 'ai-demo-api', lines: 30 } },
    })
    expect(JSON.stringify(logsResp)).toContain('BOOT_TAG=alpha-42')

    // 4. 记录初始 runId 与 pid，随后通过 REST API /api/runs/restart（模拟用户在 Web UI 点击「重启」）重启服务。
    const firstActive = daemon.core.runner.listActiveRuns()[0]!
    expect(firstActive.adHoc).toBe(true)
    expect(firstActive.launchSpec?.envKeys).toEqual(['SERVICE_TAG'])

    const restartRes = await fetch(`${daemon.meta.url}/api/runs/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: firstActive.id, waitReady: true, waitTimeoutSec: 10 }),
    })
    expect(restartRes.status).toBe(200)
    const restartedBody = (await restartRes.json()) as {
      run: { id: string; pid: number | null; projectId: string; status: string }
    }
    expect(restartedBody.run.id).not.toBe(firstActive.id)
    expect(restartedBody.run.projectId).toBe(firstActive.projectId)
    expect(restartedBody.run.status).toBe('running')

    // 重启后仍保留原有 env（BOOT_TAG=alpha-42）。
    const logsAfterRestart = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'service_logs', arguments: { run: restartedBody.run.id, lines: 30 } },
    })
    expect(JSON.stringify(logsAfterRestart)).toContain('BOOT_TAG=alpha-42')

    // 5. 停止服务，再对已停止的历史 run 调用 service_restart（模拟「再启动」）。
    const stopResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'service_stop', arguments: { name: 'ai-demo-api' } },
    })
    expect(JSON.stringify(stopResp)).toContain('已停止 ai-demo-api')
    expect(daemon.core.runner.listActiveRuns().length).toBe(0)

    const reviveResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'service_restart',
        arguments: { name: 'ai-demo-api', waitReady: true, waitTimeoutSec: 10 },
      },
    })
    expect(JSON.stringify(reviveResp)).toContain('已重启 ai-demo-api')
    expect(JSON.stringify(reviveResp)).toContain('status=running')

    // 6. 验证同一服务的历史运行记录（LogDrawer 历史下拉数据源）串联了全部 3 次运行。
    const historyRes = await fetch(
      `${daemon.meta.url}/api/runs/history?root=${encodeURIComponent(dir)}&projectId=${encodeURIComponent(firstActive.projectId)}`,
    )
    expect(historyRes.status).toBe(200)
    const historyBody = (await historyRes.json()) as { runs: Array<{ id: string }> }
    expect(historyBody.runs.length).toBe(3)

    // 7. service_stop all=true 清理。
    const stopAllResp = await callMcpHttp(daemon.meta.url, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'service_stop', arguments: { all: true } },
    })
    expect(JSON.stringify(stopAllResp)).toContain('已停止全部 1 个服务')
    expect(daemon.core.runner.listActiveRuns().length).toBe(0)
  })

  test('REST /api/runs/command 支持 argv 直起与 restartAll 并发重启', async () => {
    const home = await createTempDir('prun-cmd-rest-home-')
    const { dir, scriptPath } = await createStandaloneScriptDir()
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      unattended: true,
      stopGraceMs: 1000,
      installSignalHandlers: false,
    })
    runningDaemons.push(daemon)

    const startRes = await fetch(`${daemon.meta.url}/api/runs/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'argv-worker',
        argv: [process.execPath, 'run', scriptPath],
        cwd: dir,
        waitReady: true,
        waitTimeoutSec: 10,
      }),
    })
    expect(startRes.status).toBe(200)
    const started = (await startRes.json()) as { run: { id: string; status: string; adHoc?: boolean } }
    expect(started.run.status).toBe('running')
    expect(started.run.adHoc).toBe(true)

    const restartAllRes = await fetch(`${daemon.meta.url}/api/runs/restart-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ all: true, changedOnly: true }),
    })
    expect(restartAllRes.status).toBe(200)
    const restarted = (await restartAllRes.json()) as {
      restarted: Array<{ id: string }>
      failed: unknown[]
    }
    expect(restarted.restarted.length).toBe(1)
    expect(restarted.failed.length).toBe(0)
    expect(restarted.restarted[0]!.id).not.toBe(started.run.id)
  })
})
