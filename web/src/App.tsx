import {
  Folder,
  LayoutGrid,
  Menu,
  Moon,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sun,
  TerminalSquare,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { CommandPalette } from './components/CommandPalette'
import { DirectoryPickerModal } from './components/DirectoryPickerModal'
import { LogDrawer } from './components/LogDrawer'
import { OverviewView } from './components/OverviewView'
import { ProjectSettingsModal } from './components/ProjectSettingsModal'
import { ToolsView } from './components/ToolsView'
import { WorkspaceView } from './components/WorkspaceView'
import { api, subscribeEvents } from './lib/api'
import type { FullStateSnapshot, LogChunk, ProjectDescriptor, PrunEvent, RunSnapshot } from './types'

type ActiveView = 'overview' | 'workspace' | 'tools'

export function App() {
  const [dark, setDark] = useState<boolean>(() => {
    const saved = localStorage.getItem('prun:theme')
    if (saved === 'dark') return true
    if (saved === 'light') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  })

  const initialUrlRoot = new URLSearchParams(window.location.search).get('root') ?? undefined
  const [view, setView] = useState<ActiveView>(initialUrlRoot ? 'workspace' : 'overview')
  const [selectedRoot, setSelectedRoot] = useState<string | undefined>(initialUrlRoot)
  const [toolsDir, setToolsDir] = useState<string | null>(null)

  const [state, setState] = useState<FullStateSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [connected, setConnected] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; tone: 'success' | 'error' | 'info' } | null>(null)
  const [now, setNow] = useState(() => Date.now())

  // 日志抽屉与实时 SSE 增量缓冲
  const [logRunId, setLogRunId] = useState<string | null>(null)
  const [liveLogMap, setLiveLogMap] = useState<Record<string, LogChunk[]>>({})
  const [liveRunMap, setLiveRunMap] = useState<Record<string, RunSnapshot>>({})

  // 弹窗与窄屏侧边栏抽屉状态
  const [settingsProject, setSettingsProject] = useState<ProjectDescriptor | null>(null)
  const [addingWs, setAddingWs] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)

  const selectedRootRef = useRef(selectedRoot)
  selectedRootRef.current = selectedRoot

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
    localStorage.setItem('prun:theme', dark ? 'dark' : 'light')
  }, [dark])

  // 全局 Cmd+K / Ctrl+K 快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // 仅当有运行中服务时每秒推进 UI 时长
  const hasRunning = (state?.overview.totals.running ?? 0) > 0
  useEffect(() => {
    if (!hasRunning) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasRunning])

  const notify = useCallback((text: string, tone: 'success' | 'error' | 'info' = 'info') => {
    setToast({ text, tone })
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(t)
  }, [toast])

  const fetchState = useCallback(
    async (opts: { root?: string; refresh?: boolean; auto?: boolean } = {}) => {
      try {
        const next = await api.getState({
          root: opts.root ?? selectedRootRef.current,
          refresh: opts.refresh,
          auto: opts.auto,
        })
        setState(next)
        if (!selectedRootRef.current && next.workspace?.root) {
          setSelectedRoot(next.workspace.root)
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        setLoading(false)
      }
    },
    [notify],
  )

  // 初始化与切换工作区时加载快照（Web UI 触发 auto=1）
  useEffect(() => {
    void fetchState({ root: selectedRoot, auto: true })
  }, [selectedRoot, fetchState])

  // SSE 实时事件推送（彻底取代定时轮询）
  useEffect(() => {
    let refreshDebounce: ReturnType<typeof setTimeout> | null = null
    const scheduleRefresh = () => {
      if (refreshDebounce !== null) return
      refreshDebounce = setTimeout(() => {
        refreshDebounce = null
        void fetchState()
      }, 160)
    }

    const unsubscribe = subscribeEvents(
      (event: PrunEvent) => {
        if (event.type === 'run:log') {
          setLiveLogMap((prev) => {
            const existing = prev[event.runId] ?? []
            const merged = [...existing, ...event.chunks]
            // 客户端保护上限，避免单页无限增长
            const trimmed = merged.length > 4000 ? merged.slice(-4000) : merged
            return { ...prev, [event.runId]: trimmed }
          })
          return
        }
        if (event.type === 'run:updated') {
          setLiveRunMap((prev) => ({ ...prev, [event.run.id]: event.run }))
          scheduleRefresh()
          return
        }
        if (
          event.type === 'workspace:changed'
          || event.type === 'workspaces:updated'
          || event.type === 'orchestrations:updated'
          || event.type === 'tools:updated'
        ) {
          scheduleRefresh()
        }
      },
      (isConnected) => setConnected(isConnected),
    )

    return () => {
      if (refreshDebounce !== null) clearTimeout(refreshDebounce)
      unsubscribe()
    }
  }, [fetchState])

  const syncUrlRoot = useCallback((root: string | undefined) => {
    const url = new URL(window.location.href)
    if (root) url.searchParams.set('root', root)
    else url.searchParams.delete('root')
    window.history.replaceState(null, '', url.toString())
  }, [])

  const selectWorkspaceRoot = useCallback(
    (root: string | undefined) => {
      selectedRootRef.current = root
      setSelectedRoot(root)
      syncUrlRoot(root)
    },
    [syncUrlRoot],
  )

  const handleSelectWorkspacePath = async (rawPath: string) => {
    const path = rawPath.trim()
    if (!path) return
    setBusy('add-ws')
    try {
      const res = await api.addWorkspace(path)
      selectWorkspaceRoot(res.workspace.root)
      setView('workspace')
      setAddingWs(false)
      notify(`已添加工作区 ${res.workspace.name}`, 'success')
      await fetchState({ root: res.workspace.root, refresh: true, auto: true })
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleStartProject = async (root: string, project: ProjectDescriptor, taskId?: string) => {
    setBusy(`start:${project.id}`)
    try {
      const { run } = await api.startRun(root, project.id, taskId)
      setLiveRunMap((prev) => ({ ...prev, [run.id]: run }))
      setLogRunId(run.id)
      notify(`已启动 ${project.name}`, 'success')
      await fetchState({ root })
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleStopRun = async (runId: string) => {
    setBusy(`stop:${runId}`)
    try {
      const { run } = await api.stopRun(runId)
      setLiveRunMap((prev) => ({ ...prev, [run.id]: run }))
      notify(`已停止 ${run.projectName}`, 'success')
      await fetchState()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleRestartRun = async (runId: string) => {
    setBusy(`restart:${runId}`)
    try {
      const { run } = await api.restartRun(runId)
      setLiveRunMap((prev) => ({ ...prev, [run.id]: run }))
      setLogRunId(run.id)
      notify(`已重启 ${run.projectName}`, 'success')
      await fetchState()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleStartAgain = async (run: RunSnapshot) => {
    setBusy(`start:${run.projectId}`)
    try {
      const { run: next } = await api.startRun(run.root, run.projectId, run.taskId)
      setLiveRunMap((prev) => ({ ...prev, [next.id]: next }))
      setLogRunId(next.id)
      notify(`已重新启动 ${next.projectName}`, 'success')
      await fetchState()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleStopAll = async (root?: string) => {
    setBusy('stop-all')
    try {
      const res = await api.stopAll(root ? { root } : { all: true })
      notify(`已停止 ${res.stopped.length} 个服务`, 'success')
      await fetchState()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const handleRestartAll = async (root: string | undefined, changedOnly: boolean) => {
    setBusy('restart-all')
    try {
      const res = await api.restartAll({ ...(root ? { root } : { all: true }), changedOnly })
      const summary = [
        `重启 ${res.restarted.length} 个`,
        res.skipped.length > 0 ? `跳过未改动 ${res.skipped.length} 个` : null,
        res.failed.length > 0 ? `失败 ${res.failed.length} 个` : null,
      ]
        .filter(Boolean)
        .join(' · ')
      notify(summary, res.failed.length > 0 ? 'error' : 'success')
      await fetchState()
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const activeWorkspace = state?.workspace ?? null

  return (
    <div className="flex h-full overflow-hidden bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      {/* 窄屏侧边栏遮罩 */}
      {sidebarOpen ? (
        <div
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-30 bg-black/45 md:hidden"
        />
      ) : null}

      {/* 左侧导航边栏（桌面常驻，窄屏滑出抽屉） */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 flex-col border-r border-zinc-200 bg-white transition-transform duration-200 md:static md:translate-x-0 dark:border-zinc-800 dark:bg-zinc-900/95 md:dark:bg-zinc-900/60 ${
          sidebarOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'
        }`}
      >
        {/* 品牌与实时连接状态 */}
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
              <TerminalSquare className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight">prun</div>
              <div className="flex items-center gap-1 text-[10px] text-zinc-500">
                <span
                  className={`inline-block h-1.5 w-1.5 rounded-full ${
                    connected ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
                {connected ? 'SSE 已连接' : '重连中…'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setDark((v) => !v)}
              title="切换深/浅色主题"
              className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              onClick={() => setSidebarOpen(false)}
              title="收起导航栏"
              className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 md:hidden dark:hover:bg-zinc-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 快捷 Cmd+K 入口 */}
        <div className="px-3 pt-3">
          <button
            onClick={() => {
              setSidebarOpen(false)
              setPaletteOpen(true)
            }}
            className="flex w-full items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-500 hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-950 dark:hover:border-zinc-700"
          >
            <Search className="h-3.5 w-3.5" />
            <span className="flex-1 text-left">快速筛选 / 命令</span>
            <kbd className="rounded border border-zinc-200 px-1 font-mono-code text-[10px] dark:border-zinc-700">
              ⌘K
            </kbd>
          </button>
        </div>

        {/* 主导航 */}
        <nav className="mt-3 space-y-0.5 px-2.5 text-xs">
          <SidebarNavButton
            active={view === 'overview'}
            onClick={() => {
              setView('overview')
              setSidebarOpen(false)
            }}
            icon={<LayoutGrid className="h-4 w-4" />}
            label="全局概览"
            badge={state?.overview.totals.running || undefined}
          />
          <SidebarNavButton
            active={view === 'tools'}
            onClick={() => {
              setToolsDir(null)
              setView('tools')
              setSidebarOpen(false)
            }}
            icon={<Wrench className="h-4 w-4" />}
            label="mise 工具链"
          />
        </nav>

        {/* 工作区列表 */}
        <div className="mt-5 flex items-center justify-between px-4 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          <span>工作区（{state?.workspaces.length ?? 0}）</span>
          <button
            onClick={() => setAddingWs(true)}
            title="添加工作区目录"
            className="rounded p-0.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="mt-1.5 flex-1 space-y-0.5 overflow-y-auto px-2.5 pb-4">
          {(state?.workspaces ?? []).length === 0 ? (
            <button
              onClick={() => setAddingWs(true)}
              className="mt-2 w-full rounded-lg border border-dashed border-zinc-200 px-3 py-3 text-center text-xs text-zinc-500 hover:border-indigo-400 hover:text-indigo-500 dark:border-zinc-800"
            >
              + 添加本地代码目录
            </button>
          ) : (
            (state?.workspaces ?? []).map((ws) => {
              const active = view === 'workspace' && activeWorkspace?.root === ws.root
              const runningCount =
                state?.overview.running.filter((r) => r.root === ws.root).length ?? 0
              return (
                <div
                  key={ws.root}
                  className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
                    active
                      ? 'bg-indigo-500/12 font-medium text-indigo-700 dark:text-indigo-300'
                      : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800/70'
                  }`}
                >
                  <button
                    onClick={() => {
                      selectWorkspaceRoot(ws.root)
                      setView('workspace')
                      setSidebarOpen(false)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    title={ws.root}
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0 opacity-75" />
                    <span className="truncate">{ws.name}</span>
                  </button>
                  {runningCount > 0 ? (
                    <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono-code text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                      {runningCount}
                    </span>
                  ) : null}
                  <button
                    onClick={() =>
                      void api
                        .updateWorkspace(ws.root, { pinned: !ws.pinned })
                        .then(() => fetchState())
                    }
                    title={ws.pinned ? '取消置顶' : '置顶工作区'}
                    className={`rounded p-0.5 ${
                      ws.pinned
                        ? 'text-indigo-500'
                        : 'opacity-0 text-zinc-400 hover:text-zinc-700 group-hover:opacity-100 dark:hover:text-zinc-200'
                    }`}
                  >
                    <Pin className="h-3 w-3" />
                  </button>
                  <button
                    onClick={() =>
                      void api.removeWorkspace(ws.root).then((res) => {
                        const nextRoot = selectedRootRef.current === ws.root
                          ? res.workspaces[0]?.root
                          : selectedRootRef.current
                        if (selectedRootRef.current === ws.root) {
                          selectWorkspaceRoot(nextRoot)
                        }
                        void fetchState({ root: nextRoot })
                      })
                    }
                    title="从列表移除"
                    className="rounded p-0.5 opacity-0 text-zinc-400 hover:text-rose-500 group-hover:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              )
            })
          )}
        </div>
      </aside>

      {/* 右侧主内容 + 可伸缩日志抽屉 */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 顶栏 */}
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white/80 px-3 py-3 backdrop-blur sm:px-5 dark:border-zinc-800 dark:bg-zinc-900/50">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button
              onClick={() => setSidebarOpen(true)}
              title="打开导航栏"
              className="shrink-0 rounded-lg border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-100 md:hidden dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {view === 'overview'
                  ? '全局运行概览'
                  : view === 'tools'
                    ? 'mise 工具链'
                    : activeWorkspace?.name ?? '工作区'}
              </h1>
              {view === 'workspace' && activeWorkspace ? (
                <p
                  className="truncate font-mono-code text-[11px] text-zinc-500"
                  title={activeWorkspace.root}
                >
                  {activeWorkspace.root} · {activeWorkspace.projects.length} 个项目 · 扫描深度{' '}
                  {activeWorkspace.depth}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {toast ? (
              <span
                title={toast.text}
                className={`max-w-[180px] truncate rounded-full px-3 py-1 text-xs font-medium sm:max-w-[260px] ${
                  toast.tone === 'error'
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                    : toast.tone === 'success'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-zinc-200/80 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'
                }`}
              >
                {toast.text}
              </span>
            ) : null}
            <button
              onClick={() => void fetchState({ refresh: true })}
              title="强制重新扫描并刷新状态"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">刷新</span>
            </button>
          </div>
        </header>

        {/* 主视图滚动区 */}
        <main className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5 sm:py-5">
          {loading && state === null ? (
            <div className="py-20 text-center text-sm text-zinc-500">正在连接 prun 守护进程…</div>
          ) : state === null ? (
            <div className="py-20 text-center text-sm text-rose-500">无法连接 prun Daemon</div>
          ) : view === 'overview' ? (
            <OverviewView
              overview={state.overview}
              now={now}
              busy={busy}
              onStop={(id) => void handleStopRun(id)}
              onRestart={(id) => void handleRestartRun(id)}
              onStartAgain={(run) => void handleStartAgain(run)}
              onStopAll={(root) => void handleStopAll(root)}
              onRestartAll={(root, changedOnly) => void handleRestartAll(root, changedOnly)}
              onOpenLogs={(id) => setLogRunId(id)}
              onSelectWorkspace={(root) => {
                selectWorkspaceRoot(root)
                setView('workspace')
              }}
            />
          ) : view === 'tools' ? (
            <ToolsView
              workspaceRoot={activeWorkspace?.root ?? state.workspaces[0]?.root ?? null}
              projects={activeWorkspace?.projects ?? []}
              initialDir={toolsDir}
              onNotify={notify}
              onChanged={() => void fetchState({ refresh: true })}
            />
          ) : activeWorkspace ? (
            <WorkspaceView
              workspace={activeWorkspace}
              now={now}
              busy={busy}
              onStartProject={(p, taskId) => void handleStartProject(activeWorkspace.root, p, taskId)}
              onStopRun={(id) => void handleStopRun(id)}
              onRestartRun={(id) => void handleRestartRun(id)}
              onOpenLogs={(id) => setLogRunId(id)}
              onOpenSettings={(p) => setSettingsProject(p)}
              onGoTools={(dir) => {
                setToolsDir(dir)
                setView('tools')
              }}
              onSaveOrchestration={async (input) => {
                await api.saveOrchestration(activeWorkspace.root, input)
                notify(`已保存编排「${input.name}」`, 'success')
                await fetchState({ root: activeWorkspace.root })
              }}
              onDeleteOrchestration={(id) =>
                void api
                  .deleteOrchestration(activeWorkspace.root, id)
                  .then(() => {
                    notify('已删除编排', 'success')
                    return fetchState({ root: activeWorkspace.root })
                  })
              }
              onStartOrchestration={(id) => {
                setBusy(`orch:${id}`)
                void api
                  .startOrchestration(activeWorkspace.root, id)
                  .then((res) => {
                    notify(
                      `编排已启动 ${res.started.length} 个服务${res.failed.length > 0 ? `，失败 ${res.failed.length} 个` : ''}`,
                      res.failed.length > 0 ? 'error' : 'success',
                    )
                    return fetchState({ root: activeWorkspace.root })
                  })
                  .catch((err) => notify(err instanceof Error ? err.message : String(err), 'error'))
                  .finally(() => setBusy(null))
              }}
              onStopOrchestration={(id) => {
                setBusy(`orch-stop:${id}`)
                void api
                  .stopOrchestration(activeWorkspace.root, id)
                  .then((res) => {
                    notify(`已停止编排的 ${res.stopped.length} 个服务`, 'success')
                    return fetchState({ root: activeWorkspace.root })
                  })
                  .finally(() => setBusy(null))
              }}
            />
          ) : (
            <div className="py-20 text-center text-sm text-zinc-500">
              尚未添加工作区，请点击左侧「+」添加本地代码目录。
            </div>
          )}
        </main>

        {/* 可伸缩专业日志抽屉 */}
        {logRunId !== null ? (
          <LogDrawer
            runId={logRunId}
            liveChunks={liveLogMap[logRunId]}
            liveRun={liveRunMap[logRunId] ?? null}
            now={now}
            onSelectRun={(nextId) => setLogRunId(nextId)}
            onClose={() => setLogRunId(null)}
            onStop={(id) => void handleStopRun(id)}
            onRestart={(id) => void handleRestartRun(id)}
            onStartAgain={(run) => void handleStartAgain(run)}
            onClearLocalChunks={(id) =>
              setLiveLogMap((prev) => {
                const next = { ...prev }
                delete next[id]
                return next
              })
            }
          />
        ) : null}
      </div>

      {/* 项目启动设置弹窗 */}
      {settingsProject !== null && activeWorkspace !== null ? (
        <ProjectSettingsModal
          project={settingsProject}
          saving={busy === `settings:${settingsProject.id}`}
          onClose={() => setSettingsProject(null)}
          onSave={async (patch) => {
            setBusy(`settings:${settingsProject.id}`)
            try {
              await api.saveProjectSettings(activeWorkspace.root, settingsProject.id, patch)
              notify(`已保存 ${settingsProject.name} 的启动设置`, 'success')
              setSettingsProject(null)
              await fetchState({ root: activeWorkspace.root, refresh: true })
            } catch (err) {
              notify(err instanceof Error ? err.message : String(err), 'error')
            } finally {
              setBusy(null)
            }
          }}
        />
      ) : null}

      {/* 逐层点选本地目录弹窗 */}
      <DirectoryPickerModal
        open={addingWs}
        initialPath={activeWorkspace?.root}
        existingRoots={(state?.workspaces ?? []).map((w) => w.root)}
        busy={busy === 'add-ws'}
        onClose={() => setAddingWs(false)}
        onSelect={handleSelectWorkspacePath}
      />

      {/* Cmd+K 快捷命令面板 */}
      <CommandPalette
        open={paletteOpen}
        state={state}
        onClose={() => setPaletteOpen(false)}
        onNavigate={(nextView, root) => {
          if (root) selectWorkspaceRoot(root)
          setView(nextView)
        }}
        onStartProject={(root, p) => void handleStartProject(root, p)}
        onStopRun={(id) => void handleStopRun(id)}
        onOpenLogs={(id) => setLogRunId(id)}
      />
    </div>
  )
}

function SidebarNavButton({
  active,
  onClick,
  icon,
  label,
  badge,
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  label: string
  badge?: number
}) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
        active
          ? 'bg-indigo-500/12 font-semibold text-indigo-700 dark:text-indigo-300'
          : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800/70 dark:hover:text-zinc-100'
      }`}
    >
      {icon}
      <span className="flex-1">{label}</span>
      {badge !== undefined ? (
        <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono-code text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
          {badge}
        </span>
      ) : null}
    </button>
  )
}
