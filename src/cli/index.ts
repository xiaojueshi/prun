/**
 * `prun` CLI 命令行解析与全部子命令实现。
 *
 * 子命令列表：
 * - `prun daemon [start|stop|status|restart]`
 * - `prun mcp`
 * - `prun ui`
 * - `prun list`
 * - `prun start <project>`
 * - `prun stop [target]`
 * - `prun restart [target]`
 * - `prun logs <runId|project>`
 * - `prun cleanup`
 * - `prun doctor`
 * - `prun update`
 *
 * 所有业务子命令均支持 `--json` 输出结构化 JSON 供多 Agent 脚本兜底调用。
 *
 * @module cli
 */

import { spawn } from 'node:child_process'
import * as os from 'node:os'
import { resolve } from 'node:path'
import { MiseManager, PrunStore, type FullStateSnapshot } from '../core/index.ts'
import type { DaemonMode, LogChunk, RunSnapshot } from '../core/types.ts'
import { DaemonClient, readDaemonMeta } from '../daemon/client.ts'
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, PRUN_VERSION, startDaemon } from '../daemon/server.ts'
import { runStdioMcpBridge } from '../mcp/stdio-bridge.ts'
import { getPrunPaths } from '../shared/paths.ts'
import { ActiveRunLedger, cleanupOrphans, createPlatformAdapter } from '../supervisor/index.ts'
import {
  checkForUpdate,
  cleanupStaleWindowsBackup,
  performSelfUpdate,
  startPassiveUpdateCheck,
} from './updater.ts'

/** 解析后的 CLI 参数对象。 */
interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean>
}

/**
 * CLI 主入口函数。
 *
 * @param argv 命令行参数数组（不含二进制名与脚本路径，即 `process.argv.slice(2)`）
 * @returns 进程退出码（0 表示成功，非 0 表示失败）
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  void cleanupStaleWindowsBackup()

  const parsed = parseArgs(argv)
  const cmd = parsed.positionals[0]
  const asJson = parsed.flags.json === true

  if (cmd === 'version' || (cmd !== 'update' && (parsed.flags.version === true || parsed.flags.v === true))) {
    console.log(`prun v${PRUN_VERSION}`)
    return 0
  }
  if (cmd === undefined || cmd === 'help' || parsed.flags.help === true || parsed.flags.h === true) {
    printHelp()
    return 0
  }

  const prunHome = stringFlag(parsed.flags, 'home')
  const host = stringFlag(parsed.flags, 'host')
  const port = numberFlag(parsed.flags, 'port')
  const token = stringFlag(parsed.flags, 'token')
  const lan = parsed.flags.lan === true
  const lanNoAuth = parsed.flags['lan-no-auth'] === true
  const unattended = parsed.flags.unattended === true
  const client = new DaemonClient({ prunHome, host, port, token, lan, lanNoAuth, unattended })
  const finishUpdateCheck = startPassiveUpdateCheck({ cmd, asJson, prunHome })

  try {
    let exitCode: number
    switch (cmd) {
      case 'daemon':
        exitCode = await handleDaemon(parsed, client, { prunHome, host, port, token, lan, lanNoAuth, unattended, asJson })
        break
      case 'mcp':
        await runStdioMcpBridge({
          prunHome,
          host,
          port,
          token,
          unattended,
          defaultRoot: stringFlag(parsed.flags, 'root') ?? process.cwd(),
        })
        return 0
      case 'ui':
        exitCode = await handleUi(parsed, client, { unattended, asJson })
        break
      case 'mode':
        exitCode = await handleMode(parsed, client, { prunHome, asJson })
        break
      case 'run':
        exitCode = await handleRunCommand(parsed, client, asJson)
        break
      case 'list':
        exitCode = await handleList(parsed, client, asJson)
        break
      case 'start':
        exitCode = await handleStart(parsed, client, asJson)
        break
      case 'stop':
        exitCode = await handleStop(parsed, client, asJson)
        break
      case 'restart':
        exitCode = await handleRestart(parsed, client, asJson)
        break
      case 'logs':
        exitCode = await handleLogs(parsed, client, asJson)
        break
      case 'cleanup':
        exitCode = await handleCleanup(parsed, client, { prunHome, asJson })
        break
      case 'doctor':
        exitCode = await handleDoctor(client, { prunHome, asJson })
        break
      case 'update':
        exitCode = await handleUpdate(parsed, client, { prunHome, asJson })
        break
      default:
        throw new Error(`未知子命令：${cmd}（运行 \`prun --help\` 查看全部命令）`)
    }

    if (exitCode === 0) {
      const notice = await finishUpdateCheck()
      if (notice !== null) {
        console.error(
          `\n提示：发现新版本 prun v${notice.latestVersion}（当前 v${notice.currentVersion}），运行 \`prun update\` 即可自动升级`,
        )
      }
    }
    return exitCode
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: message }, null, 2))
    } else {
      console.error(`错误：${message}`)
    }
    return 1
  }
}

async function handleDaemon(
  parsed: ParsedArgs,
  client: DaemonClient,
  opts: {
    prunHome?: string
    host?: string
    port?: number
    token?: string
    lan: boolean
    lanNoAuth: boolean
    unattended: boolean
    asJson: boolean
  },
): Promise<number> {
  const action = parsed.positionals[1] ?? 'start'
  const foreground = parsed.flags.foreground === true || parsed.flags.f === true

  if (action === 'status') {
    const alive = await client.probe()
    const meta = await readDaemonMeta(opts.prunHome)
    const result = alive !== null
      ? { running: true, url: alive.url, ...alive.health }
      : { running: false, lastMeta: meta }
    if (opts.asJson) {
      console.log(JSON.stringify(result, null, 2))
    } else if (alive !== null) {
      const rssMb = ((Number(alive.health.memoryRssBytes ?? 0)) / 1024 / 1024).toFixed(1)
      const modeLabel = alive.health.mode === 'unattended' ? '无人值守' : '标准'
      console.log(
        `prun Daemon 运行中：${alive.url} (PID=${alive.health.pid}, 模式=${modeLabel}, 活跃运行=${alive.health.activeRuns}, RSS=${rssMb} MB)`,
      )
      printLanAccessInfo(alive.health.lanEnabled === true, alive.health.lanUrls, client.getEffectiveToken(), alive.health.tokenRequired === true)
    } else {
      console.log('prun Daemon 未运行')
    }
    return alive !== null ? 0 : 1
  }

  if (action === 'stop') {
    const alive = await client.probe()
    if (alive === null) {
      if (opts.asJson) console.log(JSON.stringify({ ok: true, stopped: false, message: '守护进程未运行' }))
      else console.log('prun Daemon 未运行')
      return 0
    }
    const targetPid = Number(alive.health.pid ?? 0)
    await client.requestJson('POST', '/api/daemon/shutdown', {}, { autoStart: false })
    const adapter = createPlatformAdapter()
    // 同时确认 HTTP 下线且 Daemon 进程本身真正退出，避免留下空转进程。
    for (let i = 0; i < 60; i += 1) {
      const httpDown = (await client.probe()) === null
      const pidDown = targetPid <= 0 || !(await adapter.isPidAlive(targetPid))
      if (httpDown && pidDown) break
      await Bun.sleep(150)
    }
    if (opts.asJson) console.log(JSON.stringify({ ok: true, stopped: true }))
    else console.log('prun Daemon 已优雅停止')
    return 0
  }

  if (action === 'restart') {
    const alive = await client.probe()
    if (alive !== null) {
      const targetPid = Number(alive.health.pid ?? 0)
      await client.requestJson('POST', '/api/daemon/shutdown', {}, { autoStart: false })
      const adapter = createPlatformAdapter()
      for (let i = 0; i < 60; i += 1) {
        const httpDown = (await client.probe()) === null
        const pidDown = targetPid <= 0 || !(await adapter.isPidAlive(targetPid))
        if (httpDown && pidDown) break
        await Bun.sleep(150)
      }
    }
    const url = await client.ensureRunning()
    const nextAlive = await client.probe()
    if (opts.asJson) console.log(JSON.stringify({ ok: true, url, ...(nextAlive?.health ?? {}) }, null, 2))
    else {
      console.log(`prun Daemon 已重启：${url}`)
      printLanAccessInfo(nextAlive?.health.lanEnabled === true, nextAlive?.health.lanUrls, client.getEffectiveToken(), nextAlive?.health.tokenRequired === true)
    }
    return 0
  }

  if (action === 'start') {
    if (foreground) {
      const daemon = await startDaemon({
        prunHome: opts.prunHome,
        host: opts.host,
        port: opts.port ?? DEFAULT_DAEMON_PORT,
        token: opts.token,
        lan: opts.lan,
        lanNoAuth: opts.lanNoAuth,
        unattended: opts.unattended,
        installSignalHandlers: true,
      })
      if (opts.asJson) {
        console.log(JSON.stringify({ ok: true, ...daemon.meta, reconciled: daemon.reconcileReport }))
      } else {
        const modeLabel = daemon.meta.mode === 'unattended' ? '，无人值守模式' : ''
        console.log(`prun Daemon 已在前台启动：${daemon.meta.url} (PID=${daemon.meta.pid}${modeLabel})`)
        printLanAccessInfo(daemon.meta.lanEnabled, daemon.meta.lanUrls, daemon.token, daemon.meta.tokenRequired)
        if (daemon.reconcileReport.reapedCount > 0) {
          console.log(`启动自愈已清理 ${daemon.reconcileReport.reapedCount} 个上次异常残留进程`)
        }
      }
      // 等待优雅关闭完成后立即退出进程（不再永久挂起或空转）。
      await daemon.closed
      return 0
    }

    const url = await client.ensureRunning()
    if (opts.unattended) {
      await client.requestJson('POST', '/api/mode', { mode: 'unattended' })
    }
    const alive = await client.probe()
    if (opts.asJson) {
      console.log(JSON.stringify({ ok: true, url, ...(alive?.health ?? {}) }, null, 2))
    } else {
      const modeLabel = alive?.health.mode === 'unattended' ? ', 模式=无人值守' : ''
      console.log(`prun Daemon 已就绪：${url} (PID=${alive?.health.pid ?? '-'}${modeLabel})`)
      printLanAccessInfo(alive?.health.lanEnabled === true, alive?.health.lanUrls, client.getEffectiveToken(), alive?.health.tokenRequired === true)
    }
    return 0
  }

  throw new Error(`未知 daemon 子操作：${action}（可选：start / stop / status / restart）`)
}

async function handleUi(
  parsed: ParsedArgs,
  client: DaemonClient,
  opts: { unattended: boolean; asJson: boolean },
): Promise<number> {
  const explicitRoot = stringFlag(parsed.flags, 'root')
  const cwd = resolve(explicitRoot ?? process.cwd())
  const baseUrl = await client.ensureRunning()
  if (opts.unattended) {
    await client.requestJson('POST', '/api/mode', { mode: 'unattended' })
  }
  // 仅当显式指定 --root，或当前目录并非用户主目录/系统根目录且非无人值守模式时自动登记为工作区。
  const isHomeOrFsRoot = cwd === resolve(os.homedir()) || cwd === '/' || /^[A-Za-z]:\\?$/.test(cwd)
  const alive = await client.probe()
  const isUnattended = opts.unattended || alive?.health.mode === 'unattended'
  const activeToken = client.getEffectiveToken()
  let targetUrl = `${baseUrl}/`
  const params = new URLSearchParams()
  const registerRoot = !isUnattended && (explicitRoot !== undefined || !isHomeOrFsRoot)
  if (registerRoot) {
    await client.requestJson('POST', '/api/workspaces', { root: cwd })
    params.set('root', cwd)
  }
  if (alive?.health.tokenRequired === true && activeToken.length > 0) {
    params.set('token', activeToken)
  }
  const qs = params.toString()
  if (qs.length > 0) {
    targetUrl = `${baseUrl}/?${qs}`
  }

  if (parsed.flags['no-open'] !== true) {
    openInBrowser(targetUrl)
  }

  if (opts.asJson) {
    console.log(JSON.stringify({
      ok: true,
      url: targetUrl,
      mode: isUnattended ? 'unattended' : 'standard',
      root: registerRoot ? cwd : null,
      lanEnabled: alive?.health.lanEnabled === true,
      lanUrls: alive?.health.lanUrls ?? [],
    }))
  } else {
    console.log(`prun Web UI${isUnattended ? '（无人值守模式）' : ''}：${targetUrl}`)
    printLanAccessInfo(alive?.health.lanEnabled === true, alive?.health.lanUrls, activeToken, alive?.health.tokenRequired === true)
  }
  return 0
}

async function handleMode(
  parsed: ParsedArgs,
  client: DaemonClient,
  opts: { prunHome?: string; asJson: boolean },
): Promise<number> {
  const target = parsed.positionals[1]?.trim().toLowerCase()
  const alive = await client.probe()

  if (target === undefined || target.length === 0) {
    let mode: DaemonMode
    if (alive !== null) {
      const res = await client.requestJson<{ mode: DaemonMode }>('GET', '/api/mode', undefined, { autoStart: false })
      mode = res.mode
    } else {
      const store = new PrunStore(getPrunPaths(opts.prunHome))
      mode = await store.getDaemonMode()
    }
    if (opts.asJson) {
      console.log(JSON.stringify({ ok: true, mode, daemonRunning: alive !== null }, null, 2))
    } else {
      console.log(`当前模式：${mode === 'unattended' ? 'unattended（无人值守模式）' : 'standard（标准工作区模式）'}`)
    }
    return 0
  }

  if (target !== 'standard' && target !== 'unattended') {
    throw new Error(`无效模式：${target}（可选：standard / unattended）`)
  }

  const nextMode = target as DaemonMode
  if (alive !== null) {
    await client.requestJson('POST', '/api/mode', { mode: nextMode }, { autoStart: false })
  } else {
    const store = new PrunStore(getPrunPaths(opts.prunHome))
    await store.setDaemonMode(nextMode)
  }

  if (opts.asJson) {
    console.log(JSON.stringify({ ok: true, mode: nextMode, daemonRunning: alive !== null }, null, 2))
  } else {
    console.log(`已切换为 ${nextMode === 'unattended' ? '无人值守模式（unattended）' : '标准工作区模式（standard）'}`)
  }
  return 0
}

async function handleRunCommand(
  parsed: ParsedArgs,
  client: DaemonClient,
  asJson: boolean,
): Promise<number> {
  const command = parsed.positionals.slice(1).join(' ').trim()
  if (command.length === 0) {
    throw new Error('请提供要运行的命令，例如：prun run "python3 -m http.server 8000" --name web')
  }
  const cwd = resolve(stringFlag(parsed.flags, 'cwd') ?? process.cwd())
  const name = stringFlag(parsed.flags, 'name')
  const mode = parsed.flags.oneshot === true ? 'oneshot' : 'service'
  const waitReady = parsed.flags.wait === true || parsed.flags['wait-ready'] === true
  const waitTimeoutSec = numberFlag(parsed.flags, 'wait-timeout')

  const res = await client.requestJson<{ run: RunSnapshot }>('POST', '/api/runs/command', {
    command,
    cwd,
    name,
    mode,
    waitReady,
    waitTimeoutSec,
  })
  if (asJson) console.log(JSON.stringify(res, null, 2))
  else printRunLine('已启动', res.run)
  return 0
}

async function handleList(parsed: ParsedArgs, client: DaemonClient, asJson: boolean): Promise<number> {
  const root = resolve(stringFlag(parsed.flags, 'root') ?? process.cwd())
  const refresh = parsed.flags.refresh === true ? '&refresh=1' : ''
  const state = await client.requestJson<FullStateSnapshot>(
    'GET',
    `/api/state?root=${encodeURIComponent(root)}${refresh}`,
  )
  if (asJson) {
    console.log(JSON.stringify(state, null, 2))
    return 0
  }

  if (state.mode === 'unattended') {
    console.log(`无人值守模式（运行中 ${state.overview.running.length} 个，近期历史 ${state.overview.finished.length} 条）`)
    if (state.overview.running.length > 0) {
      console.log('\n运行中服务：')
      for (const run of state.overview.running) {
        const ports = run.ports.length > 0 ? ` ports=${run.ports.join(',')}` : ''
        const url = run.url !== null ? ` ${run.url}` : ''
        console.log(`  * ${run.projectName} [${run.status}] runId=${run.id} pid=${run.pid ?? '-'}${ports}${url}`)
        console.log(`    cwd=${run.cwd} cmd=${run.command}`)
      }
    }
    if (state.overview.finished.length > 0) {
      console.log('\n最近已结束：')
      for (const run of state.overview.finished.slice(0, 10)) {
        console.log(`  - ${run.projectName} [${run.status}] runId=${run.id} cmd=${run.command}`)
      }
    }
    return 0
  }

  const ws = state.workspace
  console.log(`工作区：${ws?.root ?? root}（共 ${ws?.projects.length ?? 0} 个项目，全局 ${state.overview.totals.running} 个运行中）`)
  for (const project of ws?.projects ?? []) {
    const status = project.lastRun !== null && (project.lastRun.status === 'running' || project.lastRun.status === 'starting')
      ? ` [${project.lastRun.status}${project.lastRun.url ? ` ${project.lastRun.url}` : ''}]`
      : project.ready
        ? ''
        : ` [不可启动: ${project.reason ?? '缺少工具链'}]`
    console.log(`  - ${project.name} (${project.id}) [${project.kind}/${project.role}] cwd=${project.launchFrom}${status}`)
  }
  if (state.overview.running.length > 0) {
    console.log('\n运行中服务：')
    for (const run of state.overview.running) {
      const ports = run.ports.length > 0 ? ` ports=${run.ports.join(',')}` : ''
      const url = run.url !== null ? ` ${run.url}` : ''
      console.log(`  * ${run.projectName} [${run.status}] runId=${run.id} pid=${run.pid ?? '-'}${ports}${url}`)
    }
  }
  return 0
}

async function handleStart(parsed: ParsedArgs, client: DaemonClient, asJson: boolean): Promise<number> {
  const root = resolve(stringFlag(parsed.flags, 'root') ?? process.cwd())
  const orch = stringFlag(parsed.flags, 'orchestration')
  if (orch !== undefined) {
    const res = await client.requestJson<{
      orchestration: { name: string }
      started: RunSnapshot[]
      failed: Array<{ projectId: string; message: string }>
      skipped?: Array<{ projectId: string; reason: string }>
    }>('POST', '/api/orchestrations/start', { root, id: orch, name: orch })
    if (asJson) console.log(JSON.stringify(res, null, 2))
    else {
      const skippedList = res.skipped ?? []
      console.log(
        `编排「${res.orchestration.name}」已启动 ${res.started.length} 个服务，失败 ${res.failed.length} 个${skippedList.length > 0 ? `，中止跳过 ${skippedList.length} 个` : ''}`,
      )
      for (const run of res.started) console.log(`  + ${run.projectName} runId=${run.id} status=${run.status}`)
      for (const fail of res.failed) console.error(`  ! ${fail.projectId}: ${fail.message}`)
      for (const skip of skippedList) console.error(`  - ${skip.projectId}: ${skip.reason}`)
    }
    return res.failed.length > 0 ? 1 : 0
  }

  const project = parsed.positionals[1]
  if (project === undefined || project.trim().length === 0) {
    throw new Error('请指定要启动的项目名/ID，或使用 `--orchestration <名称>` 启动编排')
  }
  const taskId = stringFlag(parsed.flags, 'task')
  const waitReady = parsed.flags.wait === true || parsed.flags['wait-ready'] === true
  const waitTimeoutSec = numberFlag(parsed.flags, 'wait-timeout')

  const res = await client.requestJson<{ run: RunSnapshot }>('POST', '/api/runs/start', {
    root,
    projectId: project,
    taskId,
    waitReady,
    waitTimeoutSec,
  })
  if (asJson) console.log(JSON.stringify(res, null, 2))
  else printRunLine('已启动', res.run)
  return 0
}

async function handleStop(parsed: ParsedArgs, client: DaemonClient, asJson: boolean): Promise<number> {
  const root = resolve(stringFlag(parsed.flags, 'root') ?? process.cwd())
  const orch = stringFlag(parsed.flags, 'orchestration')
  if (orch !== undefined) {
    const res = await client.requestJson<{ orchestration: { name: string }; stopped: RunSnapshot[] }>(
      'POST',
      '/api/orchestrations/stop',
      { root, id: orch, name: orch },
    )
    if (asJson) console.log(JSON.stringify(res, null, 2))
    else console.log(`已停止编排「${res.orchestration.name}」的 ${res.stopped.length} 个服务`)
    return 0
  }

  if (parsed.flags.global === true || parsed.flags.all === true) {
    const res = await client.requestJson<{ stopped: RunSnapshot[] }>(
      'POST',
      '/api/runs/stop-all',
      parsed.flags.global === true ? { all: true } : { root },
    )
    if (asJson) console.log(JSON.stringify(res, null, 2))
    else console.log(`已停止 ${res.stopped.length} 个服务`)
    return 0
  }

  const target = parsed.positionals[1]
  if (target === undefined || target.trim().length === 0) {
    throw new Error('请提供要停止的 runId / 项目名，或使用 `--all` / `--global`')
  }

  const runId = await resolveRunId(client, root, target)
  const res = await client.requestJson<{ run: RunSnapshot }>('POST', '/api/runs/stop', { runId })
  if (asJson) console.log(JSON.stringify(res, null, 2))
  else printRunLine('已停止', res.run)
  return 0
}

async function handleRestart(parsed: ParsedArgs, client: DaemonClient, asJson: boolean): Promise<number> {
  const root = resolve(stringFlag(parsed.flags, 'root') ?? process.cwd())
  const changedOnly = parsed.flags['changed-only'] === true || parsed.flags.changedOnly === true

  if (parsed.flags.global === true || parsed.flags.all === true) {
    const res = await client.requestJson<{
      restarted: RunSnapshot[]
      failed: Array<{ projectName: string; message: string }>
      skipped: Array<{ projectName: string }>
    }>('POST', '/api/runs/restart-all', {
      ...(parsed.flags.global === true ? { all: true } : { root }),
      changedOnly,
    })
    if (asJson) console.log(JSON.stringify(res, null, 2))
    else {
      console.log(`批量重启完成：重启 ${res.restarted.length} 个，跳过 ${res.skipped.length} 个，失败 ${res.failed.length} 个`)
      for (const fail of res.failed) console.error(`  ! ${fail.projectName}: ${fail.message}`)
    }
    return res.failed.length > 0 ? 1 : 0
  }

  const target = parsed.positionals[1]
  if (target === undefined || target.trim().length === 0) {
    throw new Error('请提供要重启的 runId / 项目名，或使用 `--all` / `--global`')
  }

  const waitReady = parsed.flags.wait === true || parsed.flags['wait-ready'] === true
  const waitTimeoutSec = numberFlag(parsed.flags, 'wait-timeout')
  const runId = await resolveRunId(client, root, target, true)
  const res = await client.requestJson<{ run: RunSnapshot }>('POST', '/api/runs/restart', {
    runId,
    waitReady,
    waitTimeoutSec,
  })
  if (asJson) console.log(JSON.stringify(res, null, 2))
  else printRunLine('已重启', res.run)
  return 0
}

async function handleLogs(parsed: ParsedArgs, client: DaemonClient, asJson: boolean): Promise<number> {
  const target = parsed.positionals[1]
  if (target === undefined || target.trim().length === 0) {
    throw new Error('请提供要查看日志的 runId 或项目名')
  }
  const root = resolve(stringFlag(parsed.flags, 'root') ?? process.cwd())
  const tail = numberFlag(parsed.flags, 'lines') ?? numberFlag(parsed.flags, 'n') ?? 100
  const follow = parsed.flags.follow === true || parsed.flags.f === true
  const stream = stringFlag(parsed.flags, 'stream') ?? 'all'

  const runId = await resolveRunId(client, root, target, true)
  const data = await client.requestJson<{ run: RunSnapshot; chunks: LogChunk[] }>(
    'GET',
    `/api/runs/logs?runId=${encodeURIComponent(runId)}&fromFile=1`,
  )

  const filterChunk = (c: LogChunk): boolean =>
    stream === 'all' || (stream === 'stdout' ? c.s === 'o' : c.s === 'e')

  if (asJson) {
    const filtered = data.chunks.filter(filterChunk)
    console.log(JSON.stringify({ run: data.run, chunks: filtered.slice(-tail) }, null, 2))
    return 0
  }

  const rawText = data.chunks.filter(filterChunk).map((c) => c.d).join('')
  const tailText = rawText.split('\n').slice(-tail).join('\n')
  if (tailText.length > 0) process.stdout.write(`${tailText}\n`)

  if (!follow || (data.run.status !== 'running' && data.run.status !== 'starting')) {
    return 0
  }

  // 通过 SSE 实时跟踪后续日志直到运行结束或 Ctrl+C。
  const baseUrl = await client.ensureRunning()
  const res = await fetch(`${baseUrl}/events`, { headers: client.authHeaders() })
  if (!res.ok || res.body === null) return 0

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop() ?? ''
    for (const block of blocks) {
      const dataLine = block.split('\n').find((line) => line.startsWith('data:'))
      if (dataLine === undefined) continue
      try {
        const evt = JSON.parse(dataLine.slice(5).trim()) as {
          type?: string
          runId?: string
          chunks?: LogChunk[]
          run?: RunSnapshot
        }
        if (evt.type === 'run:log' && evt.runId === runId && Array.isArray(evt.chunks)) {
          for (const chunk of evt.chunks) {
            if (filterChunk(chunk)) process.stdout.write(chunk.d)
          }
        } else if (evt.type === 'run:updated' && evt.run?.id === runId) {
          if (evt.run.status === 'stopped' || evt.run.status === 'exited' || evt.run.status === 'failed') {
            return 0
          }
        }
      } catch {
        // 忽略非法帧。
      }
    }
  }
  return 0
}

async function handleCleanup(
  parsed: ParsedArgs,
  client: DaemonClient,
  opts: { prunHome?: string; asJson: boolean },
): Promise<number> {
  const dryRun = parsed.flags['dry-run'] === true || parsed.flags.dryRun === true
  const stopDaemonFirst = parsed.flags.all === true
  const alive = await client.probe()

  if (alive !== null && stopDaemonFirst && !dryRun) {
    await client.requestJson('POST', '/api/daemon/shutdown', {}, { autoStart: false })
    for (let i = 0; i < 60; i += 1) {
      if ((await client.probe()) === null) break
      await Bun.sleep(150)
    }
  }

  const stillAlive = await client.probe()
  if (stillAlive !== null) {
    const report = await client.requestJson<Record<string, unknown>>(
      'POST',
      '/api/cleanup',
      { dryRun },
      { autoStart: false },
    )
    if (opts.asJson) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(
        `${dryRun ? '[预览] ' : ''}在线孤儿清扫完成（受保护的活跃运行未受影响）：清理=${report.reapedCount}，已退出=${report.alreadyExitedCount}，失败=${report.failedCount}`,
      )
    }
    return 0
  }

  // Daemon 离线时直接基于账本与 __PRUN_RUN_ID 标记执行本地清扫。
  const paths = getPrunPaths(opts.prunHome)
  const adapter = createPlatformAdapter()
  const ledger = new ActiveRunLedger(paths.activeRuns)
  const report = await cleanupOrphans({
    adapter,
    ledger,
    auditLogFile: paths.auditLogFile,
    dryRun,
  })
  if (opts.asJson) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(
      `${dryRun ? '[预览] ' : ''}离线孤儿清扫完成：检查账本 ${report.ledgerEntriesChecked} 条，清理 ${report.reapedCount} 个残留进程，跳过 PID 复用 ${report.skippedPidReusedCount} 个`,
    )
  }
  return report.failedCount > 0 ? 1 : 0
}

async function handleDoctor(
  client: DaemonClient,
  opts: { prunHome?: string; asJson: boolean },
): Promise<number> {
  const alive = await client.probe()
  if (alive !== null) {
    const report = await client.requestJson<Record<string, unknown>>('GET', '/api/doctor', undefined, {
      autoStart: false,
    })
    if (opts.asJson) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      const daemon = report.daemon as Record<string, unknown>
      const caps = report.capabilities as Record<string, unknown>
      const mise = report.mise as Record<string, unknown>
      const orphans = report.orphans as unknown[]
      const rssMb = (Number(daemon.memoryRssBytes ?? 0) / 1024 / 1024).toFixed(1)
      console.log(`prun doctor（在线体检）`)
      console.log(`  Daemon: 运行中 PID=${daemon.pid} 地址=http://${daemon.host}:${daemon.port} RSS=${rssMb} MB 活跃服务=${daemon.activeRuns}`)
      console.log(`  平台能力: ${caps.platform} 进程组=${caps.supportsProcessGroup} 端口工具=${caps.portTool ?? '无'}`)
      console.log(`  mise: ${mise.ok ? `正常 (${mise.version ?? ''})` : `不可用 (${mise.hint ?? ''})`}`)
      console.log(`  孤儿进程: ${orphans.length} 个`)
    }
    return 0
  }

  // 离线诊断
  const paths = getPrunPaths(opts.prunHome)
  const adapter = createPlatformAdapter()
  const capabilities = await adapter.checkCapabilities()
  const mise = await new MiseManager(adapter.platform).probeCommand('mise')
  const ledger = await new ActiveRunLedger(paths.activeRuns).list()
  const orphans = await adapter.findProcessesByRunId()

  const offlineReport = {
    ok: capabilities.issues.length === 0 && orphans.length === 0 && ledger.length === 0,
    daemon: { running: false },
    ledger: { path: paths.activeRuns, entries: ledger.length },
    capabilities,
    mise,
    orphans,
  }
  if (opts.asJson) {
    console.log(JSON.stringify(offlineReport, null, 2))
  } else {
    console.log('prun doctor（离线体检）')
    console.log('  Daemon: 未运行')
    console.log(`  账本遗留: ${ledger.length} 条 (${paths.activeRuns})`)
    console.log(`  平台能力: ${capabilities.platform} 进程组=${capabilities.supportsProcessGroup} 端口工具=${capabilities.portTool ?? '无'}`)
    console.log(`  mise: ${mise.ok ? `正常 (${mise.version ?? ''})` : `不可用 (${mise.hint ?? ''})`}`)
    console.log(`  带标记残留进程: ${orphans.length} 个`)
  }
  return 0
}

async function handleUpdate(
  parsed: ParsedArgs,
  client: DaemonClient,
  opts: { prunHome?: string; asJson: boolean },
): Promise<number> {
  const checkOnly = parsed.flags.check === true
  const force = parsed.flags.force === true
  const direct = parsed.flags.direct === true
  const restartDaemon = parsed.flags['restart-daemon'] === true
  const mirror = stringFlag(parsed.flags, 'mirror')
  const targetVersion = stringFlag(parsed.flags, 'version') ?? parsed.positionals[1]
  const targetBinaryPath = stringFlag(parsed.flags, 'target-path')
  const repo = stringFlag(parsed.flags, 'repo')

  if (checkOnly) {
    const result = await checkForUpdate({
      repo,
      targetVersion,
      mirror,
      direct,
      prunHome: opts.prunHome,
    })
    if (opts.asJson) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2))
    } else if (result.hasUpdate) {
      console.log(
        `发现新版本：v${result.latestVersion}（当前 v${result.currentVersion}，平台 ${result.platformTarget}，来源 ${result.mirrorUsed}）`,
      )
      console.log(`发布页：${result.releaseUrl}`)
      console.log('运行 `prun update` 即可自动下载校验并升级。')
    } else {
      console.log(`当前已是最新版本 v${result.currentVersion}（最新 ${result.latestTag}，来源 ${result.mirrorUsed}）`)
    }
    return 0
  }

  const result = await performSelfUpdate({
    repo,
    targetVersion,
    mirror,
    direct,
    force,
    restartDaemon,
    targetBinaryPath,
    prunHome: opts.prunHome,
    daemonClient: client,
    onProgress: opts.asJson ? undefined : (msg) => console.log(msg),
  })

  if (opts.asJson) {
    console.log(JSON.stringify({ ok: true, ...result }, null, 2))
  } else {
    console.log(result.message)
  }
  return 0
}

/** 将用户输入的 runId 或项目名解析为具体 runId。 */
async function resolveRunId(
  client: DaemonClient,
  root: string,
  target: string,
  includeFinished = false,
): Promise<string> {
  const state = await client.requestJson<FullStateSnapshot>(
    'GET',
    `/api/state?root=${encodeURIComponent(root)}`,
  )
  const all = includeFinished
    ? [...state.overview.running, ...state.overview.finished]
    : [...state.overview.running]

  const byId = all.find((run) => run.id === target || run.id.startsWith(target))
  if (byId !== undefined) return byId.id

  const lower = target.toLowerCase()
  const byProject = all.find(
    (run) =>
      run.root === root
      && (run.projectId.toLowerCase() === lower
        || run.projectName.toLowerCase() === lower
        || run.projectName.toLowerCase().includes(lower)),
  ) ?? all.find(
    (run) =>
      run.projectId.toLowerCase() === lower
      || run.projectName.toLowerCase() === lower
      || run.projectName.toLowerCase().includes(lower),
  )
  if (byProject !== undefined) return byProject.id

  throw new Error(`找不到匹配的运行记录：${target}`)
}

function printLanAccessInfo(
  lanEnabled: boolean,
  lanUrlsRaw: unknown,
  token: string,
  tokenRequired: boolean,
): void {
  if (!lanEnabled) return
  const urls = Array.isArray(lanUrlsRaw)
    ? lanUrlsRaw.filter((u): u is string => typeof u === 'string' && u.length > 0)
    : []
  if (urls.length === 0) {
    console.log('  局域网模式：已开启（未检测到可用非回环 IPv4 网卡）')
  } else {
    console.log('  局域网访问地址：')
    for (const url of urls) {
      const suffix = tokenRequired && token.length > 0 ? `/?token=${encodeURIComponent(token)}` : '/'
      console.log(`    - ${url}${suffix}`)
    }
  }
  if (tokenRequired) {
    console.log(token.length > 0 ? `  访问口令（PRUN_TOKEN）：${token}` : '  访问口令：已启用（未在当前终端提供）')
  } else {
    console.log('  安全提示：已通过 --lan-no-auth 关闭局域网鉴权，请仅在受信任内网使用')
  }
}

function printRunLine(verb: string, run: RunSnapshot): void {
  const extras = [
    `status=${run.status}`,
    `runId=${run.id}`,
    run.pid !== null ? `pid=${run.pid}` : null,
    run.url !== null ? `url=${run.url}` : null,
  ].filter(Boolean).join(' · ')
  console.log(`${verb} ${run.projectName}（${run.taskLabel}）· ${extras}`)
}

function openInBrowser(url: string): void {
  const [cmd, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd.exe', ['/c', 'start', '', url]]
      : ['xdg-open', [url]]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.unref()
  } catch {
    // 无图形环境时静默回退为打印 URL。
  }
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  const valueFlags = new Set([
    'root', 'task', 'home', 'host', 'port', 'token', 'lines', 'n', 'stream',
    'orchestration', 'wait-timeout', 'mirror', 'version', 'target-path', 'repo',
    'name', 'cwd',
  ])

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
      } else {
        const key = token.slice(2)
        const next = argv[i + 1]
        if (valueFlags.has(key) && next !== undefined && !next.startsWith('-')) {
          flags[key] = next
          i += 1
        } else {
          flags[key] = true
        }
      }
    } else if (token.startsWith('-') && token.length === 2) {
      const key = token.slice(1)
      const next = argv[i + 1]
      if (valueFlags.has(key) && next !== undefined && !next.startsWith('-')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    } else {
      positionals.push(token)
    }
  }
  return { positionals, flags }
}

function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key]
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
}

function numberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const val = flags[key]
  if (typeof val !== 'string') return undefined
  const num = Number(val)
  return Number.isFinite(num) ? num : undefined
}

function printHelp(): void {
  console.log(`prun v${PRUN_VERSION} — 独立多 Agent 通用本地项目运行器

用法：
  prun <command> [options]

核心子命令：
  daemon [start|stop|status|restart] [--unattended] [--lan] [--lan-no-auth] [--token <token>] [-f|--foreground]
                                       管理全局单实例守护进程（默认 127.0.0.1:4567）；
                                       Daemon 同时托管内置 Web UI 与 MCP，\`daemon stop\` 会一并停止全部托管服务与 UI
  ui [--unattended] [--root <dir>] [--no-open] [--lan] [--token <token>]
                                       复用（或自动拉起）Daemon 并在浏览器中打开内置 Web UI，不额外启动独立进程
  mcp [--unattended] [--root <dir>]    启动极轻 stdio MCP 桥接（自动拉起守护进程并复用本机口令）
  mode [standard|unattended]           查看或切换守护进程运行模式（标准工作区模式 / 无人值守无项目模式）
  run <command> [--name <name>] [--cwd <dir>] [--oneshot] [--wait]
                                       直接运行任意命令作为托管服务（无需工作区或项目扫描）
  list [--root <dir>] [--refresh]      列出工作区项目与运行中的服务
  start <project> [--task <id>] [--wait] [--orchestration <name>]
                                       启动项目服务/任务或编排
  stop <runId|project> [--all|--global|--orchestration <name>]
                                       停止指定服务、工作区或全局服务
  restart <runId|project> [--all|--global] [--changed-only] [--wait]
                                       重启服务（批量并发上限 4，支持只重启改动项）
  logs <runId|project> [-n <lines>] [-f|--follow] [--stream all|stdout|stderr]
                                       查看或实时跟踪服务日志
  cleanup [--dry-run] [--all]          清扫异常残留孤儿进程
  doctor                               体检守护进程、账本、平台能力与 mise 工具链
  update [--check] [--version <tag>] [--mirror <url>] [--direct] [--force] [--restart-daemon]
                                       检查并自动更新 prun 二进制（默认直连 GitHub，不可达时自动回退镜像）

通用选项：
  --json                               以结构化 JSON 输出（适合 Agent 与脚本集成）
  --root <dir>                         指定目标工作区目录（默认当前目录）
  --port <port> / --host <host>        覆盖 Daemon 监听端口或地址（亦可用 PRUN_PORT / PRUN_HOST）
  --unattended                         以无人值守模式启动（隐藏工作区/项目概念，MCP 仅暴露无项目 service_* 工具，亦可用 PRUN_UNATTENDED=1）
  --lan                                开启局域网访问（监听 0.0.0.0 并默认强制启用持久化口令 ~/.prun/lan-token，亦可用 PRUN_LAN=1）
  --lan-no-auth                        仅限隔离内网：在 --lan 模式下显式关闭强制口令鉴权（亦可用 PRUN_LAN_NO_AUTH=1）
  --token <token>                      指定访问口令（保护 /api、/events、/mcp，亦可用 PRUN_TOKEN）
  --home <dir>                         覆盖数据目录（默认 ~/.prun，亦可用 PRUN_HOME）

局域网与口令常用示例：
  prun daemon start --lan                         开启局域网访问并自动生成持久化口令
  prun daemon start --lan --token my-secret       开启局域网访问并指定自定义口令
  prun daemon start --token my-secret             仅本机监听并开启口令保护
  prun daemon status                              查看运行状态、局域网直达链接与当前口令
`)
}
