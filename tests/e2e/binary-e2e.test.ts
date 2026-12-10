/**
 * 单文件可执行二进制 `dist/prun` 端到端（E2E）验收与性能测试。
 *
 * 将编译产物 `dist/prun` 复制到完全隔离的临时目录（无源码、无 node_modules、无 web/dist），
 * 验证：
 * 1. 零外部依赖运行，内嵌 Web UI HTML/JS/CSS 完整可用；
 * 2. CLI 全链路（daemon start / list / start --wait / HTTP 实测 / logs / restart --changed-only / doctor / cleanup / daemon stop）；
 * 3. 单二进制 `prun mcp` stdio 桥接与 Streamable HTTP `/mcp` 端到端工具调用；
 * 4. 单二进制 Daemon 被 `kill -9` 崩溃后重启自愈自动清理残留进程；
 * 5. 无 UI 空闲态 CPU 与 RSS 内存占用测量。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { createPlatformAdapter } from '../../src/supervisor/index.ts'

const DIST_BINARY = join(process.cwd(), 'dist', 'prun')
const tempDirs: string[] = []
const activeCleanupTargets: Array<{ bin: string; home: string; port: number }> = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runBin(bin: string, args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const res = Bun.spawnSync([bin, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    code: res.exitCode,
    stdout: res.stdout.toString('utf8').trim(),
    stderr: res.stderr.toString('utf8').trim(),
  }
}

afterEach(async () => {
  while (activeCleanupTargets.length > 0) {
    const target = activeCleanupTargets.pop()!
    try {
      runBin(target.bin, ['daemon', 'stop', '--home', target.home, '--port', String(target.port)], os.tmpdir())
    } catch {
      // 忽略清理异常。
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('单二进制 prun 端到端（E2E）验收与性能检查', () => {
  test('孤立目录单二进制完整生命周期、内嵌 Web UI、MCP 桥接、崩溃自愈与空闲性能检查', async () => {
    // 1. 将单二进制复制到完全孤立目录（零外部文件依赖验证）。
    const binDir = await createTempDir('prun-isolated-bin-')
    const isolatedBin = join(binDir, 'prun')
    await copyFile(DIST_BINARY, isolatedBin)
    await chmod(isolatedBin, 0o755)

    const prunHome = await createTempDir('prun-e2e-home-')
    const ws = await createTempDir('prun-e2e-ws-')
    const port = 22000 + Math.floor(Math.random() * 10000)
    activeCleanupTargets.push({ bin: isolatedBin, home: prunHome, port })

    // 构造包含 2 个真实可运行服务 + 1 个 Maven 多模块工程的混合工作区。
    for (const svcName of ['web-app', 'api-gateway']) {
      const dir = join(ws, svcName)
      await mkdir(join(dir, 'src'), { recursive: true })
      await writeFile(join(dir, 'bun.lock'), '', 'utf8')
      await writeFile(
        join(dir, 'src', 'server.ts'),
        `
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: () => new Response('ok:' + ${JSON.stringify(svcName)}),
})
console.log('\\u001b[32mLocal:   http://127.0.0.1:' + server.port + '\\u001b[0m')
setInterval(() => {}, 1000)
`,
        'utf8',
      )
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
          name: svcName,
          devDependencies: svcName === 'web-app' ? { vite: '^6.0.0' } : {},
          scripts: { dev: 'bun run src/server.ts' },
        }),
        'utf8',
      )
    }

    // 额外放一个 Maven 多模块结构检验混合识别。
    await mkdir(join(ws, 'java-suite', 'billing-svc'), { recursive: true })
    await writeFile(
      join(ws, 'java-suite', 'pom.xml'),
      `<project><artifactId>java-suite</artifactId><packaging>pom</packaging><modules><module>billing-svc</module></modules></project>`,
      'utf8',
    )
    await writeFile(join(ws, 'java-suite', 'bootstrap.yaml'), 'spring:\n  profiles: dev\n', 'utf8')
    await writeFile(
      join(ws, 'java-suite', 'billing-svc', 'pom.xml'),
      `<project><parent><artifactId>java-suite</artifactId></parent><artifactId>billing-svc</artifactId><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`,
      'utf8',
    )

    const baseFlags = ['--home', prunHome, '--port', String(port)]

    // 2. 启动独立单二进制 Daemon。
    const startDaemonRes = runBin(isolatedBin, ['daemon', 'start', ...baseFlags, '--json'], binDir)
    expect(startDaemonRes.code).toBe(0)
    const daemonInfo = JSON.parse(startDaemonRes.stdout) as { ok: boolean; pid: number; url: string }
    expect(daemonInfo.ok).toBe(true)
    expect(daemonInfo.pid).toBeGreaterThan(0)

    // 3. 验证内嵌 Web UI HTML 与静态 JS/CSS 资源零外部文件即可访问。
    const uiHtmlRes = await fetch(`${daemonInfo.url}/`)
    expect(uiHtmlRes.status).toBe(200)
    const html = await uiHtmlRes.text()
    expect(html).toContain('<title>prun')
    const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html)
    const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(html)
    expect(jsMatch).not.toBeNull()
    expect(cssMatch).not.toBeNull()
    const jsRes = await fetch(`${daemonInfo.url}${jsMatch![1]}`)
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('content-type')).toContain('javascript')
    const cssRes = await fetch(`${daemonInfo.url}${cssMatch![1]}`)
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')

    // 4. `prun list --json` 验证发现全部 4 个项目（web-app、api-gateway、java-suite、billing-svc）。
    const listRes = runBin(isolatedBin, ['list', '--root', ws, ...baseFlags, '--json'], binDir)
    expect(listRes.code).toBe(0)
    const state = JSON.parse(listRes.stdout) as {
      workspace: { projects: Array<{ name: string; launchFrom: string; meta: Record<string, unknown> }> }
    }
    const names = state.workspace.projects.map((p) => p.name)
    expect(names).toContain('web-app')
    expect(names).toContain('api-gateway')
    expect(names).toContain('billing-svc')
    const billing = state.workspace.projects.find((p) => p.name === 'billing-svc')!
    // 聚合根 java-suite 有 bootstrap.yaml 且 billing-svc 无自身 bootstrap.* -> 智能默认从聚合根启动。
    expect(billing.launchFrom).toBe('aggregator')
    expect(billing.meta.canLaunchFromAggregator).toBe(true)
    expect(billing.meta.autoInferredAggregator).toBe(true)

    // 5. 启动 web-app 和 api-gateway（--wait 等待就绪），并直接 HTTP 请求它们验证真实可用！
    const startWeb = runBin(isolatedBin, ['start', 'web-app', '--root', ws, '--wait', ...baseFlags, '--json'], binDir)
    expect(startWeb.code).toBe(0)
    const webRun = (JSON.parse(startWeb.stdout) as { run: { id: string; pid: number; status: string; url: string } }).run
    expect(webRun.status).toBe('running')
    expect(webRun.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(await (await fetch(webRun.url)).text()).toBe('ok:web-app')

    const startApi = runBin(isolatedBin, ['start', 'api-gateway', '--root', ws, '--wait', ...baseFlags, '--json'], binDir)
    expect(startApi.code).toBe(0)
    const apiRun = (JSON.parse(startApi.stdout) as { run: { id: string; pid: number; status: string; url: string } }).run
    expect(apiRun.status).toBe('running')
    expect(await (await fetch(apiRun.url)).text()).toBe('ok:api-gateway')

    // 6. `prun logs` 验证日志读取。
    const logsRes = runBin(isolatedBin, ['logs', 'web-app', '--root', ws, '-n', '20', ...baseFlags, '--json'], binDir)
    expect(logsRes.code).toBe(0)
    expect(logsRes.stdout).toContain('Local:')

    // 7. 修改 api-gateway 源码并执行 `prun restart --all --changed-only`，验证跳过未改动的 web-app！
    await Bun.sleep(60)
    await writeFile(join(ws, 'api-gateway', 'src', 'touched.ts'), 'export const v = 2\n', 'utf8')
    const restartChanged = runBin(
      isolatedBin,
      ['restart', '--all', '--changed-only', '--root', ws, ...baseFlags, '--json'],
      binDir,
    )
    expect(restartChanged.code).toBe(0)
    const restartObj = JSON.parse(restartChanged.stdout) as {
      restarted: Array<{ projectName: string }>
      skipped: Array<{ projectName: string }>
    }
    expect(restartObj.restarted.map((r) => r.projectName)).toEqual(['api-gateway'])
    expect(restartObj.skipped.map((s) => s.projectName)).toEqual(['web-app'])

    // 8. `prun doctor --json` 在线体检：账本一致、0 孤儿。
    const doctorRes = runBin(isolatedBin, ['doctor', ...baseFlags, '--json'], binDir)
    expect(doctorRes.code).toBe(0)
    const doctorObj = JSON.parse(doctorRes.stdout) as {
      daemon: { running: boolean; activeRuns: number }
      ledger: { consistent: boolean }
      orphans: unknown[]
    }
    expect(doctorObj.daemon.running).toBe(true)
    expect(doctorObj.daemon.activeRuns).toBe(2)
    expect(doctorObj.ledger.consistent).toBe(true)
    expect(doctorObj.orphans.length).toBe(0)

    // 9. 单二进制 `prun mcp` stdio 桥接调用 `project_runner_stop(all: true)`。
    const mcpProc = spawn(isolatedBin, ['mcp', ...baseFlags, '--root', ws], {
      cwd: binDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const mcpReply = await new Promise<string>((resolveReply, rejectReply) => {
      let buf = ''
      const timer = setTimeout(() => rejectReply(new Error('单二进制 MCP 桥接响应超时')), 10_000)
      mcpProc.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        if (buf.includes('\n')) {
          clearTimeout(timer)
          resolveReply(buf.trim())
        }
      })
      mcpProc.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'project_runner_stop', arguments: { all: true } },
        })}\n`,
      )
    })
    mcpProc.stdin.end()
    await new Promise<void>((r) => mcpProc.once('exit', () => r()))
    expect(mcpReply).toContain('已停止')

    // 10. 空闲性能检查（无 UI、无运行服务静置 800ms 后采样 CPU 与 RSS）。
    await Bun.sleep(800)
    const healthRes = await fetch(`${daemonInfo.url}/api/health`)
    const health = (await healthRes.json()) as {
      pid: number
      activeRuns: number
      memoryRssBytes: number
    }
    expect(health.activeRuns).toBe(0)
    const rssMb = health.memoryRssBytes / 1024 / 1024
    console.log(`[E2E 性能实测] 单二进制 Daemon 空闲 RSS = ${rssMb.toFixed(1)} MB (PID=${health.pid})`)

    if (process.platform !== 'win32') {
      const psCpu = Bun.spawnSync(['ps', '-o', 'pcpu=,rss=', '-p', String(health.pid)])
      console.log(`[E2E 性能实测] ps 采样 (pcpu% rssKiB): ${psCpu.stdout.toString('utf8').trim()}`)
    }

    // 11. 终极防幽灵测试：启动服务后对单二进制 Daemon 直接 `kill -9`，再重启 Daemon 验证自动清扫残留！
    const startBeforeCrash = runBin(
      isolatedBin,
      ['start', 'web-app', '--root', ws, '--wait', ...baseFlags, '--json'],
      binDir,
    )
    expect(startBeforeCrash.code).toBe(0)
    const doomedRun = (JSON.parse(startBeforeCrash.stdout) as { run: { pid: number } }).run
    const adapter = createPlatformAdapter()
    expect(await adapter.isPidAlive(doomedRun.pid)).toBe(true)

    // 强杀单二进制 Daemon！
    process.kill(health.pid, 'SIGKILL')
    await Bun.sleep(300)
    expect(await adapter.isPidAlive(health.pid)).toBe(false)
    // 崩溃后服务暂成孤儿存活。
    expect(await adapter.isPidAlive(doomedRun.pid)).toBe(true)

    // 重新启动单二进制 Daemon -> 自动接管陈旧锁 + 自愈清扫残留进程！
    const recoverRes = runBin(isolatedBin, ['daemon', 'start', ...baseFlags, '--json'], binDir)
    expect(recoverRes.code).toBe(0)
    expect(await adapter.isPidAlive(doomedRun.pid)).toBe(false)

    // 11.5 回归测试：工作区持久化与删除不复活 + 重启后已添加工作区完整保留。
    const extraWs = await createTempDir('prun-e2e-ws-extra-')
    const addWsRes = await fetch(`${daemonInfo.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: extraWs }),
    })
    expect(addWsRes.status).toBe(200)
    const delWsRes = await fetch(`${daemonInfo.url}/api/workspaces`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: ws }),
    })
    expect(delWsRes.status).toBe(200)
    // 请求只读 /api/state?root=<刚删掉的 ws>，确认绝不会把已删除工作区重新写回！
    const stateAfterDel = (await (
      await fetch(`${daemonInfo.url}/api/state?root=${encodeURIComponent(ws)}`)
    ).json()) as { workspaces: Array<{ root: string }> }
    expect(stateAfterDel.workspaces.some((w) => w.root === ws)).toBe(false)
    expect(stateAfterDel.workspaces.some((w) => w.root === extraWs)).toBe(true)

    // 12. 最终优雅停止 Daemon，并验证 Daemon 进程本身真正退出（绝不空转滞留），重启后 extraWs 依然保留！
    const recoveredInfo = JSON.parse(recoverRes.stdout) as { pid: number; url: string }
    const stopRes = runBin(isolatedBin, ['daemon', 'stop', ...baseFlags, '--json'], binDir)
    expect(stopRes.code).toBe(0)
    expect(await adapter.isPidAlive(recoveredInfo.pid)).toBe(false)

    // 再次重启验证 extraWs 持久保留、已删的 ws 不复活，随后再干净停止并校验进程退出。
    const restartVerifyRes = runBin(isolatedBin, ['daemon', 'start', ...baseFlags, '--json'], binDir)
    expect(restartVerifyRes.code).toBe(0)
    const restartedInfo = JSON.parse(restartVerifyRes.stdout) as { pid: number; url: string }
    const wsAfterRestart = (await (await fetch(`${restartedInfo.url}/api/workspaces`)).json()) as {
      workspaces: Array<{ root: string }>
    }
    expect(wsAfterRestart.workspaces.some((w) => w.root === extraWs)).toBe(true)
    expect(wsAfterRestart.workspaces.some((w) => w.root === ws)).toBe(false)

    const finalStop = runBin(isolatedBin, ['daemon', 'stop', ...baseFlags, '--json'], binDir)
    expect(finalStop.code).toBe(0)
    expect(await adapter.isPidAlive(restartedInfo.pid)).toBe(false)
  }, 45_000)
})
