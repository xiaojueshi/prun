/**
 * 极轻 stdio MCP 桥接（`prun mcp`）。
 *
 * 工作原理：
 * 1. 启动时确保本地全局 Daemon 已运行（未启动则后台自动拉起，本桥接退出时绝不误杀服务）；
 * 2. 将当前工作目录作为 `X-Prun-Default-Root` 透传给 Daemon 的 Streamable HTTP `/mcp` 端点；
 * 3. 从 `stdin` 逐行读取 JSON-RPC 2.0 消息转发至 `/mcp`，并将 JSON 或 SSE 响应写回 `stdout`。
 *
 * @module mcp/stdio-bridge
 */

import { createInterface } from 'node:readline'
import { DaemonClient, type DaemonClientOptions } from '../daemon/client.ts'

/** stdio 桥接启动选项。 */
export interface StdioBridgeOptions extends DaemonClientOptions {
  /** 可选默认工作区/工作目录，默认取当前桥接进程的 `process.cwd()`。 */
  readonly defaultRoot?: string
  /** 是否显式以无人值守模式连接（无项目概念，仅暴露 `service_*` 工具）。 */
  readonly unattended?: boolean
}

/**
 * 运行 stdio MCP 桥接，直到 `stdin` 关闭。
 *
 * @param options 连接与默认工作区选项
 * @returns 在标准输入结束且所有挂起请求处理完毕后兑现
 */
export async function runStdioMcpBridge(options: StdioBridgeOptions = {}): Promise<void> {
  const defaultRoot = options.defaultRoot ?? process.cwd()
  const unattended = options.unattended === true
  const client = new DaemonClient(options)
  const baseUrl = await client.ensureRunning()
  const endpoint = `${baseUrl}/mcp`

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  const writeLine = (jsonLine: string): void => {
    process.stdout.write(`${jsonLine}\n`)
  }

  const inFlight = new Set<Promise<void>>()

  const handleMessage = async (line: string): Promise<void> => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return

    let parsedId: string | number | null | undefined
    try {
      const msg = JSON.parse(trimmed) as { id?: string | number | null }
      parsedId = msg.id
    } catch {
      writeLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        }),
      )
      return
    }

    try {
      const headers = client.authHeaders()
      headers.set('content-type', 'application/json')
      headers.set('accept', 'application/json, text/event-stream')
      headers.set('x-prun-default-root', defaultRoot)
      if (unattended) {
        headers.set('x-prun-mode', 'unattended')
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: trimmed,
      })

      // 202 Accepted 通常对应 JSON-RPC Notification，无需向 stdout 回写响应。
      if (res.status === 202 || res.status === 204) {
        return
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
      if (contentType.includes('text/event-stream')) {
        const sseBody = await res.text()
        for (const payload of extractSseDataPayloads(sseBody)) {
          const compact = compactJson(payload)
          if (compact !== null) writeLine(compact)
        }
        return
      }

      const raw = (await res.text()).trim()
      if (raw.length === 0) return
      const compact = compactJson(raw)
      if (compact !== null) {
        writeLine(compact)
      } else if (parsedId !== undefined) {
        writeLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsedId,
            error: { code: -32603, message: raw.slice(0, 500) },
          }),
        )
      }
    } catch (error) {
      if (parsedId !== undefined) {
        writeLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsedId,
            error: {
              code: -32603,
              message: `连接 prun Daemon 失败：${error instanceof Error ? error.message : String(error)}`,
            },
          }),
        )
      }
    }
  }

  await new Promise<void>((resolveDone) => {
    rl.on('line', (line) => {
      const task = handleMessage(line).finally(() => {
        inFlight.delete(task)
      })
      inFlight.add(task)
    })

    rl.on('close', () => {
      void Promise.all([...inFlight]).finally(() => resolveDone())
    })
  })
}

/** 解析 SSE 文本中的所有 `data:` 负载。 */
function extractSseDataPayloads(sseText: string): string[] {
  const payloads: string[] = []
  const blocks = sseText.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (dataLines.length > 0) {
      payloads.push(dataLines.join('\n'))
    }
  }
  return payloads
}

function compactJson(raw: string): string | null {
  try {
    return JSON.stringify(JSON.parse(raw))
  } catch {
    return null
  }
}
