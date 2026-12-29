/** REST API 与 SSE 实时流客户端封装。 */

import type {
  AuthStatus,
  CustomRuntimeRecord,
  DaemonMode,
  FullStateSnapshot,
  LaunchFrom,
  LogChunk,
  MavenRunMode,
  MiseOverview,
  PackageManagerId,
  PrunEvent,
  RunSnapshot,
  RuntimeOverview,
  WorkspaceLaunchStrategy,
  WorkspaceRecord,
} from '../types'

const AUTH_TOKEN_KEY = 'prun:token'

/** 读取浏览器中已保存的访问口令（`PRUN_TOKEN`）。 */
export function getStoredAuthToken(): string {
  try {
    return (localStorage.getItem(AUTH_TOKEN_KEY) ?? '').trim()
  } catch {
    return ''
  }
}

/** 保存访问口令到浏览器本地存储。 */
export function setStoredAuthToken(token: string): void {
  try {
    const trimmed = token.trim()
    if (trimmed.length > 0) localStorage.setItem(AUTH_TOKEN_KEY, trimmed)
    else localStorage.removeItem(AUTH_TOKEN_KEY)
  } catch {
    // 忽略隐私模式存储限制。
  }
}

/** 清除浏览器本地保存的访问口令（退出锁定）。 */
export function clearStoredAuthToken(): void {
  try {
    localStorage.removeItem(AUTH_TOKEN_KEY)
  } catch {
    // 忽略异常。
  }
}

/**
 * 若当前地址栏携带 `?token=...`，立即存入 `localStorage` 并通过 `history.replaceState`
 * 从地址栏剥离 `token` 参数（避免截图或复制网址时意外泄露口令）。
 */
export function bootstrapAuthTokenFromUrl(): string {
  try {
    const url = new URL(window.location.href)
    const tokenFromUrl = (url.searchParams.get('token') ?? '').trim()
    if (tokenFromUrl.length > 0) {
      setStoredAuthToken(tokenFromUrl)
      url.searchParams.delete('token')
      window.history.replaceState(null, '', url.toString())
      return tokenFromUrl
    }
  } catch {
    // 忽略异常。
  }
  return getStoredAuthToken()
}

/**
 * 局域网服务 URL 自适应重写：
 * 当浏览器通过非回环局域网主机（如 `192.168.x.x` 或 `*.local`）打开面板时，
 * 自动将服务卡片上的 `localhost` / `127.0.0.1` / `0.0.0.0` 链接映射为当前访问的局域网主机名。
 */
export function resolveDisplayServiceUrl(rawUrl: string): {
  href: string
  label: string
  rewritten: boolean
} {
  try {
    const pageHost = window.location.hostname
    const isPageLoopback = pageHost === '127.0.0.1' || pageHost === 'localhost' || pageHost === '::1' || pageHost === '[::1]'
    if (!isPageLoopback && pageHost.length > 0) {
      const parsed = new URL(rawUrl)
      const h = parsed.hostname.toLowerCase()
      if (h === '127.0.0.1' || h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '[::1]') {
        parsed.hostname = pageHost
        const href = parsed.toString().replace(/\/$/, '')
        return {
          href,
          label: href.replace(/^https?:\/\//, ''),
          rewritten: true,
        }
      }
    }
  } catch {
    // 非法 URL 原样回退。
  }
  return {
    href: rawUrl,
    label: rawUrl.replace(/^https?:\/\//, ''),
    rewritten: false,
  }
}

async function request<T>(method: string, path: string, body?: unknown, skipAuth = false): Promise<T> {
  const token = skipAuth ? '' : getStoredAuthToken()
  const res = await fetch(path, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token.length > 0 ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error(payload?.message ?? `请求失败（HTTP ${res.status}）`) as Error & {
      code?: string
      status?: number
    }
    err.code = payload?.error
    err.status = res.status
    throw err
  }
  return payload as T
}

export const api = {
  getAuthStatus(): Promise<AuthStatus> {
    return request<AuthStatus>('GET', '/api/auth/status', undefined, true)
  },

  getMode(): Promise<{ ok: boolean; mode: DaemonMode }> {
    return request('GET', '/api/mode')
  },

  setMode(mode: DaemonMode): Promise<{ ok: boolean; mode: DaemonMode }> {
    return request('POST', '/api/mode', { mode })
  },

  getState(params: { root?: string; refresh?: boolean; auto?: boolean } = {}): Promise<FullStateSnapshot> {
    const q = new URLSearchParams()
    if (params.root) q.set('root', params.root)
    if (params.refresh) q.set('refresh', '1')
    if (params.auto) q.set('auto', '1')
    const qs = q.toString()
    return request<FullStateSnapshot>('GET', `/api/state${qs ? `?${qs}` : ''}`)
  },

  addWorkspace(root: string, name?: string): Promise<{ workspace: WorkspaceRecord; workspaces: WorkspaceRecord[] }> {
    return request('POST', '/api/workspaces', { root, name })
  },

  updateWorkspace(
    root: string,
    patch: {
      name?: string
      pinned?: boolean
      scanDepth?: number | null
      defaults?: {
        launchFrom?: WorkspaceLaunchStrategy | null
        mavenRunMode?: MavenRunMode | null
        jvmArgs?: string | null
        includeProvidedScope?: boolean | null
        manager?: PackageManagerId | null
        envFile?: string | null
        env?: Record<string, string> | null
        toolVersions?: Record<string, string> | null
      } | null
    },
  ): Promise<{ workspaces: WorkspaceRecord[] }> {
    return request('PATCH', '/api/workspaces', { root, ...patch })
  },

  resetWorkspaceProjectSettings(root: string): Promise<{ ok: boolean; root: string; cleared: number }> {
    return request('POST', '/api/workspaces/reset-projects', { root })
  },

  removeWorkspace(root: string): Promise<{ workspaces: WorkspaceRecord[] }> {
    return request('DELETE', '/api/workspaces', { root })
  },

  listDirectories(path?: string, showHidden = false): Promise<{
    path: string
    home: string
    parent: string | null
    breadcrumbs: Array<{ label: string; path: string }>
    entries: Array<{ name: string; path: string; markers: string[] }>
  }> {
    const q = new URLSearchParams()
    if (path && path.trim().length > 0) q.set('path', path.trim())
    if (showHidden) q.set('showHidden', '1')
    const qs = q.toString()
    return request('GET', `/api/fs/list${qs ? `?${qs}` : ''}`)
  },

  startRun(root: string, projectId: string, taskId?: string): Promise<{ run: RunSnapshot }> {
    return request('POST', '/api/runs/start', { root, projectId, taskId })
  },

  stopRun(runId: string): Promise<{ run: RunSnapshot }> {
    return request('POST', '/api/runs/stop', { runId })
  },

  stopAll(target: { all: true } | { root: string }): Promise<{ stopped: RunSnapshot[] }> {
    return request('POST', '/api/runs/stop-all', target)
  },

  restartRun(runId: string): Promise<{ run: RunSnapshot }> {
    return request('POST', '/api/runs/restart', { runId })
  },

  restartAll(target: ({ all: true } | { root: string }) & { changedOnly?: boolean }): Promise<{
    restarted: RunSnapshot[]
    failed: Array<{ runId: string; projectName: string; message: string }>
    skipped: Array<{ runId: string; projectName: string }>
  }> {
    return request('POST', '/api/runs/restart-all', target)
  },

  getRunLogs(runId: string, fromFile = false): Promise<{ run: RunSnapshot; chunks: LogChunk[] }> {
    return request('GET', `/api/runs/logs?runId=${encodeURIComponent(runId)}${fromFile ? '&fromFile=1' : ''}`)
  },

  getProjectHistory(root: string, projectId: string): Promise<{ runs: RunSnapshot[] }> {
    return request(
      'GET',
      `/api/runs/history?root=${encodeURIComponent(root)}&projectId=${encodeURIComponent(projectId)}`,
    )
  },

  saveProjectSettings(
    root: string,
    projectId: string,
    patch: {
      defaultTaskId?: string | null
      customCommand?: string | null
      manager?: PackageManagerId | null
      workingDirectory?: string | null
      launchFrom?: LaunchFrom | null
      mavenRunMode?: MavenRunMode | null
      mainClass?: string | null
      jvmArgs?: string | null
      includeProvidedScope?: boolean | null
      envFile?: string | null
      env?: Record<string, string> | null
      toolVersions?: Record<string, string> | null
    },
  ): Promise<{ ok: boolean }> {
    return request('POST', '/api/projects/settings', { root, projectId, ...patch })
  },

  saveOrchestration(
    root: string,
    input: {
      id?: string
      name: string
      items: Array<{ projectId: string; taskId?: string | null; waitReady?: boolean }>
      autoStart?: boolean
      readyTimeoutSec?: number
    },
  ): Promise<{ orchestrations: FullStateSnapshot['workspace'] }> {
    return request('POST', '/api/orchestrations/save', { root, ...input })
  },

  deleteOrchestration(root: string, id: string): Promise<unknown> {
    return request('POST', '/api/orchestrations/delete', { root, id })
  },

  startOrchestration(
    root: string,
    id: string,
  ): Promise<{
    started: RunSnapshot[]
    failed: Array<{ projectId: string; message: string }>
    skipped?: Array<{ projectId: string; reason: string }>
  }> {
    return request('POST', '/api/orchestrations/start', { root, id })
  },

  stopOrchestration(root: string, id: string): Promise<{ stopped: RunSnapshot[] }> {
    return request('POST', '/api/orchestrations/stop', { root, id })
  },

  getRuntimes(refresh = false): Promise<RuntimeOverview> {
    return request('GET', `/api/runtimes${refresh ? '?refresh=1' : ''}`)
  },

  addCustomRuntime(input: {
    tool: string
    path: string
    label?: string
  }): Promise<{ record: CustomRuntimeRecord; overview: RuntimeOverview }> {
    return request('POST', '/api/runtimes/custom', input)
  },

  removeCustomRuntime(id: string): Promise<{ ok: boolean; overview: RuntimeOverview }> {
    return request('DELETE', '/api/runtimes/custom', { id })
  },

  setPrunDefaultRuntime(tool: string, spec: string | null): Promise<{ ok: boolean; overview: RuntimeOverview }> {
    return request('POST', '/api/runtimes/default', { tool, spec })
  },

  installRuntimeVersion(tool: string, version: string): Promise<{ ok: boolean; overview: RuntimeOverview }> {
    return request('POST', '/api/runtimes/install', { tool, version })
  },

  getMiseTools(dir: string, refresh = false): Promise<MiseOverview> {
    return request('GET', `/api/mise?dir=${encodeURIComponent(dir)}${refresh ? '&refresh=1' : ''}`)
  },

  getMiseRemoteVersions(dir: string, tool: string): Promise<{ tool: string; versions: string[]; error: string | null }> {
    return request('GET', `/api/mise/versions?dir=${encodeURIComponent(dir)}&tool=${encodeURIComponent(tool)}`)
  },

  useMiseVersion(dir: string, tool: string, version: string, scope: 'global' | 'project'): Promise<{ tools: MiseOverview }> {
    return request('POST', '/api/mise/use', { dir, tool, version, scope })
  },

  unuseMiseVersion(dir: string, tool: string): Promise<{ tools: MiseOverview }> {
    return request('POST', '/api/mise/unuse', { dir, tool })
  },
}

/**
 * 订阅 Daemon `/events` SSE 事件流（自动重连，零轮询）。
 */
export function subscribeEvents(
  onEvent: (event: PrunEvent) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  const token = getStoredAuthToken()
  const eventsUrl = token.length > 0 ? `/events?token=${encodeURIComponent(token)}` : '/events'
  const source = new EventSource(eventsUrl)
  const eventTypes: PrunEvent['type'][] = [
    'run:updated',
    'run:log',
    'workspace:changed',
    'workspaces:updated',
    'orchestrations:updated',
    'tools:updated',
    'mode:updated',
    'heartbeat',
  ]

  source.onopen = () => onStatus?.(true)
  source.onerror = () => onStatus?.(false)

  for (const type of eventTypes) {
    source.addEventListener(type, (evt) => {
      try {
        const data = JSON.parse((evt as MessageEvent).data) as PrunEvent
        onEvent(data)
      } catch {
        // 忽略非法事件帧。
      }
    })
  }

  return () => {
    source.close()
  }
}
