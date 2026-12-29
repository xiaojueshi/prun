import { afterEach, describe, expect, spyOn, test } from 'bun:test'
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
  const dir = await createTempDir('prun-direct-cwd-')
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

describe('直接启动服务', () => {
  test('MCP 直跑默认关闭，显式启用后保留项目工具', async () => {
    const listTools = async (url: string): Promise<string[]> => {
      const response = await callMcpHttp(url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      const result = response.result as { tools: Array<{ name: string }> }
      return result.tools.map((tool) => tool.name).sort()
    }

    const projectTools = [
      'project_runner_list',
      'project_runner_logs',
      'project_runner_orchestration',
      'project_runner_restart',
      'project_runner_start',
      'project_runner_stop',
    ]
    const home = await createTempDir('prun-direct-mcp-')
    const options = { prunHome: home, port: 0, installSignalHandlers: false }
    const standard = await startDaemon({ ...options, allowMcpCommands: false })
    runningDaemons.push(standard)
    expect(await listTools(standard.meta.url)).toEqual(projectTools)
    const echo = await standard.core.runner.startCommand({ command: 'echo prun-direct-shell' })
    const log = await standard.core.runner.readRunLogChunks(echo.id)
    expect(JSON.stringify(log.chunks)).toContain('prun-direct-shell')
    await standard.shutdown()

    const enabled = await startDaemon({ ...options, allowMcpCommands: true })
    runningDaemons.push(enabled)
    expect(await listTools(enabled.meta.url)).toEqual([
      ...projectTools, 'service_list', 'service_logs', 'service_restart', 'service_start', 'service_stop',
    ])
  }, 20_000)

  test('MCP 直接启动服务全生命周期：service_start -> service_list -> service_logs -> service_restart -> service_stop -> 历史再启动', async () => {
    const home = await createTempDir('prun-direct-home-')
    const { dir, scriptPath } = await createStandaloneScriptDir()
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      allowMcpCommands: true,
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
          argv: [process.execPath, 'run', scriptPath],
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
    const listResult = listResp.result as { content: Array<{ text: string }> }
    const listText = listResult.content.map((item) => item.text).join('\n')
    expect(listText).toContain('ai-demo-api')
    expect(listText).toContain(`cwd=${dir}`)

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
  }, 20_000)

  test('CLI 保留参数边界，工作区批量停止不影响直跑服务', async () => {
    const home = await createTempDir('prun-cmd-rest-home-')
    const { dir, scriptPath } = await createStandaloneScriptDir()
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      allowMcpCommands: false,
      stopGraceMs: 1000,
      installSignalHandlers: false,
    })
    runningDaemons.push(daemon)

    await daemon.core.store.registerWorkspace(dir, {})
    const executable = join(import.meta.dir, '../../dist', process.platform === 'win32' ? 'prun.exe' : 'prun')
    const cli = await Bun.file(executable).exists()
      ? [executable]
      : [process.execPath, 'run', join(import.meta.dir, '../../src/index.ts')]
    const child = Bun.spawn([
      ...cli,
      'run', '--home', home, '--port', String(daemon.meta.port), '--cwd', dir,
      '--name', 'argv-worker', '--wait', '--json', '--',
      process.execPath, 'run', scriptPath, '--literal-flag', '', 'two words',
    ], { stdout: 'pipe', stderr: 'pipe' })
    const [output, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
    const started = JSON.parse(output) as { run: { id: string; status: string; adHoc?: boolean; launchSpec?: { argv?: string[] } } }
    expect(started.run.status).toBe('running')
    expect(started.run.adHoc).toBe(true)
    expect(started.run.launchSpec?.argv?.slice(-3)).toEqual(['--literal-flag', '', 'two words'])

    const projectStop = await fetch(`${daemon.meta.url}/api/runs/stop-all`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: dir }),
    })
    expect(projectStop.status).toBe(200)
    expect(((await projectStop.json()) as { stopped: unknown[] }).stopped).toEqual([])
    expect(daemon.core.runner.listActiveRuns().some((run) => run.id === started.run.id)).toBe(true)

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
  }, 20_000)

  test('关闭 Daemon 释放端口，重启后仅手动恢复可运行的历史服务', async () => {
    const home = await createTempDir('prun-direct-shutdown-')
    const { dir, scriptPath } = await createStandaloneScriptDir()
    const options = { prunHome: home, port: 0, stopGraceMs: 1000, installSignalHandlers: false }
    const daemon = await startDaemon(options)
    runningDaemons.push(daemon)
    const run = await daemon.core.runner.startCommand({
      argv: [process.execPath, 'run', scriptPath], cwd: dir, waitReady: true,
    })
    expect(run.url).not.toBeNull()
    expect(await (await fetch(run.url!)).text()).toBe('ok:default-tag')
    const needsEnv = await daemon.core.runner.startCommand({
      argv: [process.execPath, 'run', scriptPath], cwd: dir, name: 'env-worker',
      env: { SERVICE_TAG: 'session-only' }, waitReady: true,
    })
    await daemon.shutdown()
    expect(await fetch(run.url!).then(() => true, () => false)).toBe(false)
    expect(await Bun.file(scriptPath).exists()).toBe(true)

    const restarted = await startDaemon(options)
    runningDaemons.push(restarted)
    expect(restarted.core.runner.listActiveRuns()).toEqual([])
    const historical = await restarted.core.runner.getRun(run.id)
    expect(historical?.status).toBe('stopped')
    await expect(restarted.core.runner.restartRun(needsEnv.id)).rejects.toThrow('SERVICE_TAG')
    expect(restarted.core.runner.listActiveRuns()).toEqual([])
    const revived = await restarted.core.runner.restartRun(run.id, { waitReady: true })
    expect(revived.id).not.toBe(run.id)
    expect(revived.status).toBe('running')
  }, 20_000)

  test('停止仍在准备运行环境的直接启动时不创建服务进程', async () => {
    const home = await createTempDir('prun-direct-cancel-')
    const { dir, scriptPath } = await createStandaloneScriptDir()
    const daemon = await startDaemon({ prunHome: home, port: 0, installSignalHandlers: false })
    runningDaemons.push(daemon)
    let entered!: () => void
    let release!: () => void
    const preparing = new Promise<void>((resolve) => { entered = resolve })
    const pending = new Promise<void>((resolve) => { release = resolve })
    const original = daemon.core.runtime.resolveRuntimeEnv.bind(daemon.core.runtime)
    const resolution = spyOn(daemon.core.runtime, 'resolveRuntimeEnv').mockImplementation(async (options) => {
      entered()
      await pending
      return original(options)
    })
    const launched = daemon.core.runner.startCommand({
      argv: [process.execPath, 'run', scriptPath], cwd: dir,
    }).catch(() => null)
    try {
      await preparing
      const [starting] = daemon.core.runner.listActiveRuns()
      expect(starting?.status).toBe('starting')
      const stopping = daemon.core.runner.stopRun(starting!.id)
      release()
      const [stopped] = await Promise.all([stopping, launched])
      expect(stopped.status).toBe('stopped')
      expect(stopped.pid).toBeNull()
      expect(daemon.core.runner.listActiveRuns()).toEqual([])
    } finally {
      release()
      await launched
      resolution.mockRestore()
    }
  })
})
