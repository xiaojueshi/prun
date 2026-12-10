/** REST API 与 SSE 实时流客户端封装。 */

import type {
  FullStateSnapshot,
  LaunchFrom,
  LogChunk,
  MiseOverview,
  PackageManagerId,
  PrunEvent,
  RunSnapshot,
  WorkspaceRecord,
} from '../types'

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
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

  updateWorkspace(root: string, patch: { name?: string; pinned?: boolean; scanDepth?: number | null }): Promise<{ workspaces: WorkspaceRecord[] }> {
    return request('PATCH', '/api/workspaces', { root, ...patch })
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
    },
  ): Promise<{ ok: boolean }> {
    return request('POST', '/api/projects/settings', { root, projectId, ...patch })
  },

  saveOrchestration(
    root: string,
    input: { id?: string; name: string; items: Array<{ projectId: string; taskId?: string | null }>; autoStart?: boolean },
  ): Promise<{ orchestrations: FullStateSnapshot['workspace'] }> {
    return request('POST', '/api/orchestrations/save', { root, ...input })
  },

  deleteOrchestration(root: string, id: string): Promise<unknown> {
    return request('POST', '/api/orchestrations/delete', { root, id })
  },

  startOrchestration(root: string, id: string): Promise<{ started: RunSnapshot[]; failed: Array<{ projectId: string; message: string }> }> {
    return request('POST', '/api/orchestrations/start', { root, id })
  },

  stopOrchestration(root: string, id: string): Promise<{ stopped: RunSnapshot[] }> {
    return request('POST', '/api/orchestrations/stop', { root, id })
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
  const source = new EventSource('/events')
  const eventTypes: PrunEvent['type'][] = [
    'run:updated',
    'run:log',
    'workspace:changed',
    'workspaces:updated',
    'orchestrations:updated',
    'tools:updated',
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
