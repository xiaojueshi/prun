/**
 * Supervisor 防幽灵进程、崩溃自愈、PID 指纹保护与单实例锁自动化测试。
 *
 * 覆盖场景：
 * 1. 多层子进程树（父 -> 子 -> 孙，且忽略 SIGTERM）完整终止；
 * 2. 脱离原进程组（detached/setsid）的逃逸子进程清扫；
 * 3. 模拟 Daemon 被 `SIGKILL` (`kill -9`) 崩溃后的启动自愈与审计落盘；
 * 4. PID 复用场景下通过 `processStartTime` 指纹防止误杀无关进程；
 * 5. `daemon.lock` 单实例互斥与陈旧锁自动接管；
 * 6. 活跃账本并发写入原子性与监听端口归因。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { getPrunPaths } from '../../src/shared/paths.ts'
import {
  ActiveRunLedger,
  ProcessSupervisor,
  acquireDaemonLock,
  cleanupOrphans,
  createPlatformAdapter,
} from '../../src/supervisor/index.ts'

const isPosix = process.platform !== 'win32'
const tempDirs: string[] = []
const fallbackCleanupPids: number[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 轮询等待某文件写入期望行数并返回内容。 */
async function waitForFileLines(filePath: string, expectedLines: number, timeoutMs = 5000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, 'utf8')
      const lines = content.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      if (lines.length >= expectedLines) return lines
    } catch {
      // 文件尚未创建时继续等待。
    }
    await Bun.sleep(60)
  }
  throw new Error(`等待文件 ${filePath} 达到 ${expectedLines} 行超时`)
}

afterEach(async () => {
  // 兜底清理任何异常情况下遗留的测试进程，避免污染宿主机。
  while (fallbackCleanupPids.length > 0) {
    const pid = fallbackCleanupPids.pop()!
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 进程已退出。
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Supervisor 防幽灵与崩溃自愈', () => {
  test('活跃账本并发写入不会丢失或损坏记录', async () => {
    const dir = await createTempDir('prun-ledger-')
    const ledger = new ActiveRunLedger(join(dir, 'active-runs.json'))

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        ledger.record({
          runId: `run-${idx}`,
          pid: 10000 + idx,
          pgid: 10000 + idx,
          processStartTime: 'Thu Dec 10 10:00:00 2026',
          root: dir,
          projectId: `java:svc-${idx}`,
          projectName: `svc-${idx}`,
          taskId: 'run',
          cwd: dir,
          command: 'mvn spring-boot:run',
          startedAt: Date.now(),
          daemonPid: process.pid,
        }),
      ),
    )

    const all = await ledger.list()
    expect(all.length).toBe(12)

    await Promise.all([
      ledger.remove('run-0'),
      ledger.remove('run-5'),
      ledger.remove('run-11'),
    ])
    const afterRemove = await ledger.list()
    expect(afterRemove.length).toBe(9)
    expect(afterRemove.some((entry) => entry.runId === 'run-5')).toBe(false)
  })

  test('多层子进程树（含忽略 SIGTERM 的孙进程）被彻底终止无残留', async () => {
    if (!isPosix) return
    const dir = await createTempDir('prun-tree-')
    const pidsFile = join(dir, 'tree-pids.txt')
    const scriptFile = join(dir, 'spawn-tree.ts')

    // 父 -> 子 -> 孙三层进程，且均屏蔽 SIGTERM，迫使 Supervisor 升级 SIGKILL 杀整棵树。
    await writeFile(
      scriptFile,
      `
import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const mode = process.argv[2]
const outFile = process.argv[3]
process.on('SIGTERM', () => {})
appendFileSync(outFile, mode + ':' + process.pid + '\\n')
if (mode === 'root') {
  spawn(process.execPath, [import.meta.filename, 'child', outFile], { stdio: 'ignore' })
} else if (mode === 'child') {
  spawn(process.execPath, [import.meta.filename, 'grandchild', outFile], { stdio: 'ignore' })
}
setInterval(() => {}, 1000)
`,
      'utf8',
    )

    const paths = getPrunPaths(dir)
    const supervisor = new ProcessSupervisor({
      ledgerFile: paths.activeRuns,
      auditLogFile: paths.auditLogFile,
    })

    const runId = `tree-${randomUUID().slice(0, 8)}`
    const handle = await supervisor.spawn({
      runId,
      argv: [process.execPath, scriptFile, 'root', pidsFile],
      cwd: dir,
      root: dir,
      projectId: 'frontend:tree',
      projectName: 'tree-app',
      taskId: 'dev',
      command: 'bun spawn-tree.ts',
    })

    const lines = await waitForFileLines(pidsFile, 3)
    const pids = lines.map((line) => Number(line.split(':')[1]))
    for (const pid of pids) {
      fallbackCleanupPids.push(pid)
      expect(await supervisor.adapter.isPidAlive(pid)).toBe(true)
    }

    // 确认账本已记录主进程。
    expect((await supervisor.ledger.list()).some((item) => item.runId === runId)).toBe(true)

    const report = await supervisor.stop(runId, 300)
    expect(report).not.toBeNull()
    expect(report!.exited).toBe(true)
    expect(report!.method).toBe('force-kill')
    expect(report!.remainingPids).toEqual([])

    for (const pid of pids) {
      expect(await supervisor.adapter.isPidAlive(pid)).toBe(false)
    }
    expect((await supervisor.ledger.list()).length).toBe(0)
  }, 15_000)

  test('脱离原进程组（detached/setsid）的逃逸子进程被 `__PRUN_RUN_ID` 清扫', async () => {
    if (!isPosix) return
    const dir = await createTempDir('prun-escape-')
    const escapedPidFile = join(dir, 'escaped.pid')
    const launcherScript = join(dir, 'launcher.ts')
    const escapedScript = join(dir, 'escaped.ts')

    await writeFile(
      escapedScript,
      `
import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => {})
writeFileSync(process.argv[2], String(process.pid) + '\\n')
setInterval(() => {}, 1000)
`,
      'utf8',
    )

    // 主进程以 detached: true 拉起一个完全脱离原进程组的逃逸子进程（新 pgid）。
    await writeFile(
      launcherScript,
      `
import { spawn } from 'node:child_process'
const child = spawn(process.execPath, [${JSON.stringify(escapedScript)}, ${JSON.stringify(escapedPidFile)}], {
  detached: true,
  stdio: 'ignore',
})
child.unref()
setInterval(() => {}, 1000)
`,
      'utf8',
    )

    const paths = getPrunPaths(dir)
    const supervisor = new ProcessSupervisor({
      ledgerFile: paths.activeRuns,
      auditLogFile: paths.auditLogFile,
    })

    const runId = `escape-${randomUUID().slice(0, 8)}`
    const handle = await supervisor.spawn({
      runId,
      argv: [process.execPath, launcherScript],
      cwd: dir,
      root: dir,
      projectId: 'frontend:escape',
      projectName: 'escape-app',
      taskId: 'dev',
      command: 'bun launcher.ts',
    })
    fallbackCleanupPids.push(handle.pid)

    const [pidText] = await waitForFileLines(escapedPidFile, 1)
    const escapedPid = Number(pidText)
    fallbackCleanupPids.push(escapedPid)

    // 逃逸进程应该存活，且其进程组不再等于主进程组，但仍带相同 __PRUN_RUN_ID。
    expect(await supervisor.adapter.isPidAlive(escapedPid)).toBe(true)
    const tracked = await supervisor.adapter.findProcessesByRunId(runId)
    const escapedInfo = tracked.find((proc) => proc.pid === escapedPid)
    expect(escapedInfo).toBeDefined()
    expect(escapedInfo!.pgid).not.toBe(handle.pgid)

    const report = await supervisor.stop(runId, 300)
    expect(report).not.toBeNull()
    expect(report!.exited).toBe(true)
    expect(report!.escapedPidsKilled).toContain(escapedPid)
    expect(await supervisor.adapter.isPidAlive(handle.pid)).toBe(false)
    expect(await supervisor.adapter.isPidAlive(escapedPid)).toBe(false)
  }, 15_000)

  test('模拟 Daemon 被 kill -9 崩溃后，新 Daemon 启动自愈自动清理全部残留进程并写审计日志', async () => {
    if (!isPosix) return
    const dir = await createTempDir('prun-crash-')
    const paths = getPrunPaths(dir)
    const readyFile = join(dir, 'daemon-ready.json')
    const fakeDaemonScript = join(dir, 'fake-daemon.ts')
    const workerScript = join(dir, 'worker.ts')

    // 模拟一个带逃逸孙进程的服务进程。
    await writeFile(
      workerScript,
      `
import { spawn } from 'node:child_process'
const mode = process.argv[2]
if (mode === 'service') {
  const grandchild = spawn(process.execPath, [import.meta.filename, 'escaped'], {
    detached: true,
    stdio: 'ignore',
  })
  grandchild.unref()
  console.log('ESCAPED:' + grandchild.pid)
}
setInterval(() => {}, 1000)
`,
      'utf8',
    )

    const supervisorEntry = join(process.cwd(), 'src/supervisor/index.ts')
    await writeFile(
      fakeDaemonScript,
      `
import { writeFileSync } from 'node:fs'
import { ProcessSupervisor, acquireDaemonLock } from ${JSON.stringify(supervisorEntry)}

const lock = await acquireDaemonLock(${JSON.stringify(paths.daemonLock)}, new ProcessSupervisor({ ledgerFile: ${JSON.stringify(paths.activeRuns)} }).adapter)
if (!lock.acquired) throw new Error('未能获取测试锁')

const supervisor = new ProcessSupervisor({
  ledgerFile: ${JSON.stringify(paths.activeRuns)},
  auditLogFile: ${JSON.stringify(paths.auditLogFile)},
})

let escapedPid = 0
const handle = await supervisor.spawn({
  runId: 'crash-run-001',
  argv: [process.execPath, ${JSON.stringify(workerScript)}, 'service'],
  cwd: ${JSON.stringify(dir)},
  root: ${JSON.stringify(dir)},
  projectId: 'java:order-service',
  projectName: 'order-service',
  taskId: 'run',
  command: 'bun worker.ts service',
  onStdout(chunk) {
    const text = Buffer.from(chunk).toString('utf8')
    const match = /ESCAPED:(\\d+)/.exec(text)
    if (match) escapedPid = Number(match[1])
  },
})

// 等到逃逸孙进程也打印出 PID 后再通知外部测试进程可以 kill -9 本 Daemon。
for (let i = 0; i < 60 && escapedPid === 0; i++) {
  await Bun.sleep(50)
}
writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({
  daemonPid: process.pid,
  servicePid: handle.pid,
  escapedPid,
}))
setInterval(() => {}, 1000)
`,
      'utf8',
    )

    const fakeDaemon = spawn(process.execPath, [fakeDaemonScript], {
      cwd: process.cwd(),
      stdio: 'ignore',
    })
    if (fakeDaemon.pid !== undefined) fallbackCleanupPids.push(fakeDaemon.pid)

    await waitForFileLines(readyFile, 1, 8000)
    const info = JSON.parse(await readFile(readyFile, 'utf8')) as {
      daemonPid: number
      servicePid: number
      escapedPid: number
    }
    fallbackCleanupPids.push(info.servicePid)
    if (info.escapedPid > 0) fallbackCleanupPids.push(info.escapedPid)

    // 模拟 Daemon 遭遇 kill -9 极端崩溃！
    process.kill(info.daemonPid, 'SIGKILL')
    await new Promise<void>((resolveExit) => {
      fakeDaemon.once('exit', () => resolveExit())
      setTimeout(resolveExit, 1500)
    })

    const adapter = createPlatformAdapter()
    // 崩溃后：Daemon 已死，但服务进程与逃逸进程仍存活（成为幽灵进程）。
    expect(await adapter.isPidAlive(info.daemonPid)).toBe(false)
    expect(await adapter.isPidAlive(info.servicePid)).toBe(true)
    expect(info.escapedPid).toBeGreaterThan(0)
    expect(await adapter.isPidAlive(info.escapedPid)).toBe(true)

    // 新 Daemon 启动：先自动接管陈旧锁，再执行 reconcileOnStartup 启动自愈！
    const recoveredLock = await acquireDaemonLock(paths.daemonLock, adapter)
    expect(recoveredLock.acquired).toBe(true)
    if (recoveredLock.acquired) {
      expect(recoveredLock.staleRecovered).toBe(true)
      try {
        const nextSupervisor = new ProcessSupervisor({
          ledgerFile: paths.activeRuns,
          auditLogFile: paths.auditLogFile,
          adapter,
        })
        const report = await nextSupervisor.reconcileOnStartup(500)
        expect(report.ledgerEntriesChecked).toBe(1)
        expect(report.reapedCount).toBe(1)
        expect(report.failedCount).toBe(0)

        // 两个残留进程均被彻底清扫，账本清空，审计日志落盘。
        expect(await adapter.isPidAlive(info.servicePid)).toBe(false)
        expect(await adapter.isPidAlive(info.escapedPid)).toBe(false)
        expect((await nextSupervisor.ledger.list()).length).toBe(0)

        const auditText = await readFile(paths.auditLogFile, 'utf8')
        expect(auditText).toContain('startup-reconcile')
        expect(auditText).toContain('crash-run-001')
      } finally {
        await recoveredLock.release()
      }
    }
  }, 20_000)

  test('PID 复用时校验 processStartTime 指纹跳过无关进程，绝不误杀', async () => {
    if (!isPosix) return
    const dir = await createTempDir('prun-pid-reuse-')
    const paths = getPrunPaths(dir)
    const adapter = createPlatformAdapter()

    // 启动一个完全无关的“无辜”进程（没有 __PRUN_RUN_ID）。
    const innocent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    })
    expect(innocent.pid).toBeDefined()
    const innocentPid = innocent.pid!
    fallbackCleanupPids.push(innocentPid)
    await Bun.sleep(100)
    expect(await adapter.isPidAlive(innocentPid)).toBe(true)

    // 伪造一条账本记录：PID 碰巧撞上了无辜进程，但启动时间指纹完全不符。
    const ledger = new ActiveRunLedger(paths.activeRuns)
    await ledger.record({
      runId: 'stale-reused-run',
      pid: innocentPid,
      pgid: innocentPid,
      processStartTime: 'Mon Jan 01 00:00:00 2020',
      root: dir,
      projectId: 'java:demo',
      projectName: 'demo',
      taskId: 'run',
      cwd: dir,
      command: 'mvn spring-boot:run',
      startedAt: Date.now() - 100000,
      daemonPid: 999999,
    })

    const report = await cleanupOrphans({
      adapter,
      ledger,
      auditLogFile: paths.auditLogFile,
      graceMs: 300,
    })

    expect(report.skippedPidReusedCount).toBe(1)
    expect(report.reapedCount).toBe(0)
    // 无辜进程毫发无损，且过期账本已安全清理。
    expect(await adapter.isPidAlive(innocentPid)).toBe(true)
    expect((await ledger.list()).length).toBe(0)
  }, 10_000)

  test('单实例锁在持有者存活时拒绝第二个实例，释放后允许重新获取', async () => {
    const dir = await createTempDir('prun-lock-')
    const lockPath = join(dir, 'daemon.lock')
    const adapter = createPlatformAdapter()

    const first = await acquireDaemonLock(lockPath, adapter, { port: 4567 })
    expect(first.acquired).toBe(true)
    if (!first.acquired) return

    const second = await acquireDaemonLock(lockPath, adapter, { port: 4567 })
    expect(second.acquired).toBe(false)
    if (!second.acquired) {
      expect(second.holder.pid).toBe(process.pid)
      expect(second.holder.port).toBe(4567)
    }

    await first.release()

    const third = await acquireDaemonLock(lockPath, adapter, { port: 4568 })
    expect(third.acquired).toBe(true)
    if (third.acquired) {
      await third.release()
    }
  })

  test('能够准确探测进程监听的 TCP 端口并归因到当前进程 PID', async () => {
    const adapter = createPlatformAdapter()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('ok'),
    })
    try {
      const port = server.port
      expect(typeof port).toBe('number')
      const ports = await adapter.listListeningPorts([process.pid])
      expect(ports.some((item) => item.port === port && item.pid === process.pid)).toBe(true)

      const owner = await adapter.findPortOwner(port!)
      expect(owner).not.toBeNull()
      expect(owner!.pid).toBe(process.pid)
      expect(owner!.port).toBe(port!)
    } finally {
      server.stop(true)
    }
  }, 10_000)
})
