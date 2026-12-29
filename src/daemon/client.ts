/**
 * `prun` Daemon HTTP 客户端与自动拉起器。
 *
 * 供 CLI 与 `prun mcp` stdio 桥接使用：
 * - 自动从 `~/.prun/daemon.json` 发现正在运行的 Daemon；
 * - 若 Daemon 未启动，自动以完全分离的后台进程拉起 `prun daemon start --foreground`
 *   并等待 `/api/health` 就绪，调用方退出时绝不误杀 Daemon 及其托管服务。
 *
 * @module daemon/client
 */

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { getPrunPaths } from '../shared/paths.ts'
import { isWildcardBindHost, readSavedLanToken } from './network.ts'
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, type DaemonRuntimeMeta } from './server.ts'

/** 客户端构造选项。 */
export interface DaemonClientOptions {
  readonly prunHome?: string
  readonly host?: string
  readonly port?: number
  readonly token?: string
  /** 自动拉起 Daemon 时是否启用局域网模式。 */
  readonly lan?: boolean
  /** 自动拉起局域网 Daemon 时是否关闭强制 Token 鉴权。 */
  readonly lanNoAuth?: boolean
  /** 自动拉起 Daemon 时是否启用无人值守模式。 */
  readonly unattended?: boolean
  /** 开发模式下（非单文件编译二进制）用于自拉起守护进程的入口脚本路径。 */
  readonly entryScript?: string
}

/**
 * 读取当前持久化在 `daemon.json` 中的守护进程运行态元数据。
 *
 * @param prunHome 可选数据根目录
 * @returns 元数据对象，文件不存在或损坏时返回 `null`
 */
export async function readDaemonMeta(prunHome?: string): Promise<DaemonRuntimeMeta | null> {
  const paths = getPrunPaths(prunHome)
  try {
    const text = await readFile(paths.daemonMeta, 'utf8')
    const parsed = JSON.parse(text) as Partial<DaemonRuntimeMeta>
    if (
      typeof parsed?.pid === 'number'
      && typeof parsed.url === 'string'
      && typeof parsed.port === 'number'
    ) {
      return {
        pid: parsed.pid,
        host: parsed.host ?? DEFAULT_DAEMON_HOST,
        port: parsed.port,
        url: parsed.url,
        startedAt: parsed.startedAt ?? 0,
        version: parsed.version ?? '0.1.0',
        tokenRequired: parsed.tokenRequired === true,
        lanEnabled: parsed.lanEnabled === true,
        lanUrls: Array.isArray(parsed.lanUrls)
          ? parsed.lanUrls.filter((u): u is string => typeof u === 'string')
          : [],
        mode: parsed.mode === 'unattended' ? 'unattended' : 'standard',
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 与本地 `prun` Daemon 通信的轻量客户端。
 */
export class DaemonClient {
  private readonly prunHome?: string
  private readonly host: string
  private readonly port?: number
  private readonly explicitToken: string
  private cachedLanToken = ''
  private readonly lan: boolean
  private readonly lanNoAuth: boolean
  private readonly unattended: boolean
  private readonly entryScript?: string

  /**
   * 创建 Daemon 客户端。
   *
   * @param options 连接与自动拉起选项
   */
  constructor(options: DaemonClientOptions = {}) {
    this.prunHome = options.prunHome
    this.host = options.host ?? process.env.PRUN_HOST ?? DEFAULT_DAEMON_HOST
    this.port = options.port ?? (process.env.PRUN_PORT ? Number(process.env.PRUN_PORT) : undefined)
    this.explicitToken = (options.token ?? process.env.PRUN_TOKEN ?? '').trim()
    this.lan = options.lan === true || process.env.PRUN_LAN === '1' || process.env.PRUN_LAN === 'true'
    this.lanNoAuth = options.lanNoAuth === true || process.env.PRUN_LAN_NO_AUTH === '1'
    this.unattended = options.unattended === true
      || process.env.PRUN_UNATTENDED === '1'
      || process.env.PRUN_UNATTENDED === 'true'
      || process.env.PRUN_MODE === 'unattended'
    this.entryScript = options.entryScript
  }

  /** 获取当前有效鉴权令牌（显式传入优先，其次自动复用本机 `~/.prun/lan-token`）。 */
  getEffectiveToken(): string {
    return this.explicitToken.length > 0 ? this.explicitToken : this.cachedLanToken
  }

  /** 若未显式传入令牌，尝试从本机 `~/.prun/lan-token` 同步已持久化的局域网令牌。 */
  async syncSavedToken(): Promise<string> {
    if (this.explicitToken.length > 0) return this.explicitToken
    const paths = getPrunPaths(this.prunHome)
    const saved = await readSavedLanToken(paths.lanToken)
    if (saved !== null) {
      this.cachedLanToken = saved
    }
    return this.cachedLanToken
  }

  /**
   * 探测 Daemon 当前是否健康在线，在线时返回基础地址与健康状态。
   *
   * @returns 在线返回 `{ url, health }`，否则返回 `null`
   */
  async probe(): Promise<{ url: string; health: Record<string, unknown> } | null> {
    const connectHost = isWildcardBindHost(this.host) ? DEFAULT_DAEMON_HOST : this.host
    const candidates: string[] = []
    if (this.port !== undefined) {
      candidates.push(`http://${connectHost}:${this.port}`)
    }
    const meta = await readDaemonMeta(this.prunHome)
    if (meta !== null && !candidates.includes(meta.url)) {
      candidates.push(meta.url)
    }
    if (this.explicitToken.length === 0 && (meta?.tokenRequired === true || this.lan)) {
      await this.syncSavedToken()
    }
    const fallbackUrl = `http://${connectHost}:${DEFAULT_DAEMON_PORT}`
    if (!candidates.includes(fallbackUrl)) {
      candidates.push(fallbackUrl)
    }

    for (const url of candidates) {
      try {
        let res = await fetch(`${url}/api/health`, {
          headers: this.authHeaders(),
          signal: AbortSignal.timeout(1200),
        })
        if (res.status === 401 && this.explicitToken.length === 0) {
          await this.syncSavedToken()
          if (this.cachedLanToken.length > 0) {
            res = await fetch(`${url}/api/health`, {
              headers: this.authHeaders(),
              signal: AbortSignal.timeout(1200),
            })
          }
        }
        if (res.ok) {
          const health = (await res.json()) as Record<string, unknown>
          if (health.ok === true) return { url, health }
        }
      } catch {
        // 尝试下一个候选地址。
      }
    }
    return null
  }

  /**
   * 确保 Daemon 处于健康在线状态；若尚未运行则自动在后台拉起并等待就绪。
   *
   * @param timeoutMs 最大等待启动超时（默认 10 秒）
   * @returns 可用的 Daemon 基础 URL
   * @throws 当守护进程无法启动或超时未就绪时抛出错误
   */
  async ensureRunning(timeoutMs = 10_000): Promise<string> {
    const alive = await this.probe()
    if (alive !== null) return alive.url

    this.spawnDetachedDaemon()

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const check = await this.probe()
      if (check !== null) return check.url
      await Bun.sleep(100)
    }
    throw new Error('自动拉起 prun 守护进程超时，请运行 `prun daemon start --foreground` 查看详细报错')
  }

  /**
   * 发起 JSON API 请求（默认在 Daemon 未启动时自动拉起）。
   *
   * @param method HTTP 方法
   * @param path API 路径（以 `/api/` 开头）
   * @param body 可选 JSON 请求体
   * @param options.autoStart 未启动时是否自动拉起 Daemon（默认 `true`）
   * @returns 解析后的 JSON 响应
   * @throws HTTP 非 2xx 或网络失败时抛出带中文原因的错误
   */
  async requestJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    options: { autoStart?: boolean } = {},
  ): Promise<T> {
    const baseUrl = options.autoStart === false
      ? (await this.probe())?.url
      : await this.ensureRunning()

    if (baseUrl === undefined) {
      throw new Error('prun 守护进程未运行')
    }

    const headers = this.authHeaders()
    if (body !== undefined) {
      headers.set('content-type', 'application/json')
    }

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })

    const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok) {
      const msg = typeof payload?.message === 'string'
        ? payload.message
        : `请求 ${path} 失败（HTTP ${res.status}）`
      throw new Error(msg)
    }
    return (payload ?? {}) as T
  }

  /**
   * 发起纯文本 API 请求（例如获取纯文本日志）。
   *
   * @param path API 路径
   * @returns 响应纯文本
   */
  async requestText(path: string): Promise<string> {
    const baseUrl = await this.ensureRunning()
    const res = await fetch(`${baseUrl}${path}`, { headers: this.authHeaders() })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
      throw new Error(typeof payload?.message === 'string' ? payload.message : `请求失败（HTTP ${res.status}）`)
    }
    return res.text()
  }

  /**
   * 构造包含可选 Bearer Token 的请求头。
   *
   * @returns Headers 实例
   */
  authHeaders(): Headers {
    const headers = new Headers({ accept: 'application/json' })
    const token = this.getEffectiveToken()
    if (token.length > 0) {
      headers.set('authorization', `Bearer ${token}`)
    }
    return headers
  }

  /**
   * 以完全分离（detached + unref）模式在后台拉起 `prun daemon start --foreground`。
   */
  private spawnDetachedDaemon(): void {
    const daemonArgs = ['daemon', 'start', '--foreground']
    if (this.host !== DEFAULT_DAEMON_HOST) daemonArgs.push('--host', this.host)
    if (this.port !== undefined) daemonArgs.push('--port', String(this.port))
    if (this.lan) daemonArgs.push('--lan')
    if (this.lanNoAuth) daemonArgs.push('--lan-no-auth')
    if (this.unattended) daemonArgs.push('--unattended')

    const isCompiledBinary = isCompiledPrunBinary()
    const [exe, argv] = isCompiledBinary
      ? [process.execPath, daemonArgs]
      : [process.execPath, ['run', this.entryScript ?? process.argv[1]!, ...daemonArgs]]

    const env: Record<string, string | undefined> = {
      ...process.env,
      ...(this.prunHome !== undefined ? { PRUN_HOME: this.prunHome } : {}),
      ...(this.explicitToken.length > 0 ? { PRUN_TOKEN: this.explicitToken } : {}),
      ...(this.lan ? { PRUN_LAN: '1' } : {}),
      ...(this.lanNoAuth ? { PRUN_LAN_NO_AUTH: '1' } : {}),
      ...(this.unattended ? { PRUN_UNATTENDED: '1' } : {}),
    }

    const child = spawn(exe, argv, {
      detached: true,
      stdio: 'ignore',
      env,
      windowsHide: true,
    })
    child.unref()
  }
}

/**
 * 判断当前进程是否是经 `bun build --compile` 打包的单文件可执行二进制。
 * 编译产物下 `process.argv[1]` 通常是 `/$bunfs/...` 或指向自身而非 `.ts`/`.js` 源码脚本。
 */
export function isCompiledPrunBinary(): boolean {
  const script = process.argv[1] ?? ''
  if (script.startsWith('/$bunfs/') || script.startsWith('B:\\~BUN\\')) return true
  const exeName = process.execPath.toLowerCase()
  if (exeName.endsWith('/prun') || exeName.endsWith('\\prun.exe')) return true
  return false
}
