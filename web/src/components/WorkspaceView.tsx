import {
  AlertCircle,
  ChevronRight,
  ExternalLink,
  GitFork,
  Layers,
  Pencil,
  Play,
  RotateCw,
  Search,
  Settings2,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { resolveDisplayServiceUrl } from '../lib/api'
import type { FullStateSnapshot, OrchestrationView, ProjectDescriptor } from '../types'
import { StatusBadge, formatElapsed, roleBadgeText } from './StatusBadge'

interface WorkspaceViewProps {
  workspace: NonNullable<FullStateSnapshot['workspace']>
  now: number
  busy: string | null
  onStartProject: (project: ProjectDescriptor, taskId?: string) => void
  onStopRun: (runId: string) => void
  onRestartRun: (runId: string) => void
  onOpenLogs: (runId: string) => void
  onOpenSettings: (project: ProjectDescriptor) => void
  onGoTools: (dir: string) => void
  onSaveOrchestration: (input: {
    id?: string
    name: string
    items: Array<{ projectId: string; taskId?: string | null; waitReady?: boolean }>
    autoStart?: boolean
    readyTimeoutSec?: number
  }) => Promise<void>
  onDeleteOrchestration: (id: string) => void
  onStartOrchestration: (id: string) => void
  onStopOrchestration: (id: string) => void
}

const ROLE_ORDER: Record<string, string[]> = {
  java: ['service', 'library', 'aggregator', 'broken'],
  frontend: ['service', 'monorepo', 'broken'],
}

export function WorkspaceView({
  workspace,
  now,
  busy,
  onStartProject,
  onStopRun,
  onRestartRun,
  onOpenLogs,
  onOpenSettings,
  onGoTools,
  onSaveOrchestration,
  onDeleteOrchestration,
  onStartOrchestration,
  onStopOrchestration,
}: WorkspaceViewProps) {
  const [filterQuery, setFilterQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [waitReadyMap, setWaitReadyMap] = useState<Record<string, boolean>>({})
  const [readyTimeoutSec, setReadyTimeoutSec] = useState(60)
  const [creatingOrch, setCreatingOrch] = useState(false)
  const [newOrchName, setNewOrchName] = useState('')
  const [editingOrch, setEditingOrch] = useState<{ id: string; name: string; autoStart: boolean } | null>(null)
  const [confirmDeleteOrch, setConfirmDeleteOrch] = useState<string | null>(null)

  // 默认展开大类与「业务服务」角色，库模块/聚合模块默认收起
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(['kind:java', 'kind:frontend', 'role:java:service', 'role:frontend:service']),
  )

  useEffect(() => {
    setSelectedIds([])
    setWaitReadyMap({})
    setReadyTimeoutSec(60)
    setEditingOrch(null)
    setCreatingOrch(false)
  }, [workspace.root])

  useEffect(() => {
    if (confirmDeleteOrch === null) return
    const t = setTimeout(() => setConfirmDeleteOrch(null), 4000)
    return () => clearTimeout(t)
  }, [confirmDeleteOrch])

  const needle = filterQuery.trim().toLowerCase()
  const filtering = needle.length > 0

  const grouped = useMemo(() => {
    const matches = (p: ProjectDescriptor) => {
      if (!filtering) return true
      return [p.name, p.relPath, p.toolchain, String(p.meta?.framework ?? ''), p.groupName ?? '']
        .join(' ')
        .toLowerCase()
        .includes(needle)
    }
    const kindList = [...new Set(['java', 'frontend', ...workspace.projects.map((p) => p.kind)])]
    return kindList
      .map((kind) => {
        const rows = workspace.projects.filter((p) => p.kind === kind && matches(p))
        if (rows.length === 0) return null
        const order = ROLE_ORDER[kind] ?? [...new Set(rows.map((r) => r.role))]
        const roles = order
          .map((role) => {
            const list = rows.filter((p) => p.role === role).sort((a, b) => a.name.localeCompare(b.name))
            if (list.length === 0) return null
            return { role, list }
          })
          .filter((x): x is { role: string; list: ProjectDescriptor[] } => x !== null)
        return { kind, count: rows.length, roles }
      })
      .filter((x): x is { kind: string; count: number; roles: Array<{ role: string; list: ProjectDescriptor[] }> } => x !== null)
  }, [workspace.projects, filtering, needle])

  const isOpen = (key: string) => filtering || expanded.has(key)
  const toggleGroup = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleSelect = (projectId: string) => {
    setSelectedIds((prev) => (prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]))
  }

  const startEditOrch = (orch: OrchestrationView) => {
    setEditingOrch({ id: orch.id, name: orch.name, autoStart: orch.autoStart })
    const valid = orch.items.filter((i) => !i.missing)
    setSelectedIds(valid.map((i) => i.projectId))
    const nextWait: Record<string, boolean> = {}
    for (const item of valid) {
      if (item.waitReady) nextWait[item.projectId] = true
    }
    setWaitReadyMap(nextWait)
    setReadyTimeoutSec(orch.readyTimeoutSec || 60)
    setCreatingOrch(false)
  }

  const allWaitReady = selectedIds.length > 0 && selectedIds.every((id) => waitReadyMap[id] === true)
  const toggleAllWaitReady = (checked: boolean) => {
    const next: Record<string, boolean> = {}
    if (checked) {
      for (const id of selectedIds) next[id] = true
    }
    setWaitReadyMap(next)
  }

  const toggleItemWaitReady = (projectId: string) => {
    setWaitReadyMap((prev) => ({ ...prev, [projectId]: !prev[projectId] }))
  }

  const handleSaveNewOrch = async () => {
    const trimmed = newOrchName.trim()
    if (!trimmed || selectedIds.length === 0) return
    await onSaveOrchestration({
      name: trimmed,
      items: selectedIds.map((projectId) => ({
        projectId,
        taskId: null,
        waitReady: waitReadyMap[projectId] === true,
      })),
      autoStart: false,
      readyTimeoutSec,
    })
    setNewOrchName('')
    setCreatingOrch(false)
    setSelectedIds([])
    setWaitReadyMap({})
    setReadyTimeoutSec(60)
  }

  const handleSaveEditOrch = async () => {
    if (editingOrch === null || !editingOrch.name.trim() || selectedIds.length === 0) return
    await onSaveOrchestration({
      id: editingOrch.id,
      name: editingOrch.name.trim(),
      items: selectedIds.map((projectId) => ({
        projectId,
        taskId: null,
        waitReady: waitReadyMap[projectId] === true,
      })),
      autoStart: editingOrch.autoStart,
      readyTimeoutSec,
    })
    setEditingOrch(null)
    setSelectedIds([])
    setWaitReadyMap({})
    setReadyTimeoutSec(60)
  }

  return (
    <div className="space-y-5 pb-16">
      {/* 编排区 */}
      <section className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/70">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-500">
            <Layers className="h-3.5 w-3.5 text-indigo-500" />
            服务编排（{workspace.orchestrations.length}）
          </div>
          <span className="text-[11px] text-zinc-400">勾选下方服务即可保存或编辑编排</span>
        </div>

        {workspace.orchestrations.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-200 py-5 text-center text-xs text-zinc-500 dark:border-zinc-800">
            勾选下方的业务服务卡片，即可组合成一键错峰启动的本地编排。
          </div>
        ) : (
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
            {workspace.orchestrations.map((orch) => {
              const anyRunning = orch.items.some((i) => i.running)
              return (
                <div key={orch.id} className="flex flex-wrap items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                        {orch.name}
                      </span>
                      <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                        {orch.items.length} 个服务
                      </span>
                      {orch.items.some((i) => i.waitReady) ? (
                        <span
                          title={`开启按序等待就绪（超时 ${orch.readyTimeoutSec}s）`}
                          className="rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-400"
                        >
                          串行等就绪 · {orch.readyTimeoutSec}s
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
                      {orch.items.map((item) => (
                        <span
                          key={item.projectId}
                          className={`rounded px-1.5 py-0.5 text-[11px] ${
                            item.missing
                              ? 'bg-rose-500/10 text-rose-500 line-through'
                              : item.running
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400'
                          }`}
                        >
                          {item.name}
                          {item.waitReady ? ' ⏳' : ''}
                        </span>
                      ))}
                    </div>
                  </div>

                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-zinc-500">
                    <input
                      type="checkbox"
                      checked={orch.autoStart}
                      onChange={(e) =>
                        void onSaveOrchestration({
                          id: orch.id,
                          name: orch.name,
                          items: orch.items.map((i) => ({
                            projectId: i.projectId,
                            taskId: i.taskId,
                            waitReady: i.waitReady,
                          })),
                          autoStart: e.target.checked,
                          readyTimeoutSec: orch.readyTimeoutSec,
                        })
                      }
                      className="h-3.5 w-3.5 rounded accent-indigo-600"
                    />
                    打开自动启动
                  </label>

                  <div className="flex items-center gap-1.5">
                    <button
                      disabled={busy !== null}
                      onClick={() => onStartOrchestration(orch.id)}
                      className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      <Play className="h-3 w-3" /> 启动
                    </button>
                    {anyRunning ? (
                      <button
                        disabled={busy !== null}
                        onClick={() => onStopOrchestration(orch.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
                      >
                        <Square className="h-3 w-3" /> 停止
                      </button>
                    ) : null}
                    <button
                      onClick={() => startEditOrch(orch)}
                      title="编辑编排"
                      className="rounded-md border border-zinc-200 p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:border-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      onClick={() => {
                        if (confirmDeleteOrch === orch.id) {
                          setConfirmDeleteOrch(null)
                          onDeleteOrchestration(orch.id)
                        } else {
                          setConfirmDeleteOrch(orch.id)
                        }
                      }}
                      title="删除编排"
                      className={`rounded-md border px-2 py-1 text-xs ${
                        confirmDeleteOrch === orch.id
                          ? 'border-rose-500 bg-rose-500 text-white'
                          : 'border-zinc-200 text-zinc-500 hover:border-rose-400 hover:text-rose-500 dark:border-zinc-700'
                      }`}
                    >
                      {confirmDeleteOrch === orch.id ? '确认删除' : <Trash2 className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 筛选条与展开控制 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-900">
          <Search className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <input
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={`筛选 ${workspace.projects.length} 个项目（名称、路径、框架）…`}
            className="min-w-0 flex-1 bg-transparent text-xs text-zinc-800 outline-none placeholder:text-zinc-400 dark:text-zinc-200"
          />
        </div>
        <button
          onClick={() => {
            const allKeys = grouped.flatMap((g) => [
              `kind:${g.kind}`,
              ...g.roles.map((r) => `role:${g.kind}:${r.role}`),
            ])
            const allOpen = allKeys.every((k) => expanded.has(k))
            setExpanded(allOpen ? new Set() : new Set(allKeys))
          }}
          className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          全部展开 / 收起
        </button>
      </div>

      {/* 项目分级列表 */}
      {workspace.projects.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-200 py-14 text-center text-sm text-zinc-500 dark:border-zinc-800">
          当前工作区未发现 Java（Maven/Gradle）或前端（package.json）项目。
        </div>
      ) : grouped.length === 0 ? (
        <div className="rounded-xl border border-zinc-200 py-10 text-center text-xs text-zinc-500 dark:border-zinc-800">
          没有匹配「{filterQuery}」的项目
        </div>
      ) : (
        grouped.map(({ kind, count, roles }) => {
          const kindKey = `kind:${kind}`
          const kindOpen = isOpen(kindKey)
          return (
            <section
              key={kind}
              className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/70"
            >
              <button
                onClick={() => toggleGroup(kindKey)}
                className="flex w-full items-center gap-2 bg-zinc-50/90 px-4 py-2.5 text-left dark:bg-zinc-900"
              >
                <ChevronRight
                  className={`h-4 w-4 text-zinc-400 transition-transform ${kindOpen ? 'rotate-90' : ''}`}
                />
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                  {kind === 'java' ? 'Java 工程' : kind === 'frontend' ? '前端工程' : kind}
                </span>
                <span className="rounded-full bg-zinc-200/80 px-2 py-0.5 text-[11px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                  {count}
                </span>
              </button>

              {kindOpen ? (
                <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                  {roles.map(({ role, list }) => {
                    const roleKey = `role:${kind}:${role}`
                    const roleOpen = isOpen(roleKey)
                    return (
                      <div key={role} className="px-3 py-2">
                        <button
                          onClick={() => toggleGroup(roleKey)}
                          className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs font-medium text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
                        >
                          <ChevronRight
                            className={`h-3.5 w-3.5 transition-transform ${roleOpen ? 'rotate-90' : ''}`}
                          />
                          <span>{roleBadgeText(role) ?? role}</span>
                          <span className="ml-1 text-[11px] text-zinc-400">({list.length})</span>
                        </button>

                        {roleOpen ? (
                          <div className="mt-2 grid grid-cols-1 gap-2.5 xl:grid-cols-2">
                            {list.map((project) => (
                              <ServiceCard
                                key={project.id}
                                project={project}
                                now={now}
                                selected={selectedIds.includes(project.id)}
                                busy={busy}
                                onToggleSelect={() => toggleSelect(project.id)}
                                onStart={(taskId) => onStartProject(project, taskId)}
                                onStop={onStopRun}
                                onRestart={onRestartRun}
                                onOpenLogs={onOpenLogs}
                                onOpenSettings={() => onOpenSettings(project)}
                                onGoTools={() => onGoTools(project.launchCwd)}
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              ) : null}
            </section>
          )
        })
      )}

      {/* 底部多选编排浮条 */}
      {selectedIds.length > 0 || editingOrch !== null ? (
        <div className="sticky bottom-3 z-20 space-y-2 rounded-xl border border-indigo-500/30 bg-white/95 px-4 py-2.5 shadow-xl backdrop-blur dark:bg-zinc-900/95">
          {(editingOrch !== null || creatingOrch) && selectedIds.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 pb-2 text-[11px] dark:border-zinc-800">
              <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={allWaitReady}
                  onChange={(e) => toggleAllWaitReady(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-indigo-600"
                />
                <span>顺序等待就绪</span>
              </label>
              <label className="inline-flex items-center gap-1 text-zinc-500">
                <span>超时</span>
                <input
                  type="number"
                  min={5}
                  max={300}
                  value={readyTimeoutSec}
                  onChange={(e) => setReadyTimeoutSec(Math.max(5, Math.min(300, Number(e.target.value) || 60)))}
                  className="w-14 rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono-code text-[11px] dark:border-zinc-700 dark:bg-zinc-950"
                />
                <span>秒</span>
              </label>
              <span className="text-zinc-400">点击项可单独切换等待就绪：</span>
              <div className="flex flex-wrap items-center gap-1">
                {selectedIds.map((pid, idx) => {
                  const proj = workspace.projects.find((p) => p.id === pid)
                  const waiting = waitReadyMap[pid] === true
                  return (
                    <button
                      key={pid}
                      type="button"
                      onClick={() => toggleItemWaitReady(pid)}
                      title={waiting ? '已开启等待就绪后再启动下一项，点击关闭' : '点击开启等待该服务就绪'}
                      className={`rounded-md border px-1.5 py-0.5 text-[11px] transition ${
                        waiting
                          ? 'border-indigo-500/40 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
                          : 'border-zinc-200 bg-zinc-50 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-400'
                      }`}
                    >
                      {idx + 1}. {proj?.name ?? pid}
                      {waiting ? ' ⏳' : ''}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
          {editingOrch !== null ? (
            <>
              <span className="text-xs font-medium text-amber-600 dark:text-amber-400">编辑编排</span>
              <input
                value={editingOrch.name}
                onChange={(e) => setEditingOrch({ ...editingOrch, name: e.target.value })}
                placeholder="编排名称"
                className="min-w-[160px] flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <span className="text-xs text-zinc-500">已选 {selectedIds.length} 项</span>
              <button
                disabled={selectedIds.length === 0 || !editingOrch.name.trim()}
                onClick={() => void handleSaveEditOrch()}
                className="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                保存修改
              </button>
              <button
                onClick={() => {
                  setEditingOrch(null)
                  setSelectedIds([])
                  setWaitReadyMap({})
                }}
                className="rounded-md border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
              >
                取消
              </button>
            </>
          ) : creatingOrch ? (
            <>
              <input
                value={newOrchName}
                onChange={(e) => setNewOrchName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSaveNewOrch()
                }}
                autoFocus
                placeholder="输入编排名称，如「本地全栈」"
                className="min-w-[180px] flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
              />
              <button
                disabled={!newOrchName.trim()}
                onClick={() => void handleSaveNewOrch()}
                className="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                保存编排
              </button>
              <button
                onClick={() => setCreatingOrch(false)}
                className="rounded-md border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
              >
                取消
              </button>
            </>
          ) : (
            <>
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-200">
                已选择 {selectedIds.length} 个服务
              </span>
              <div className="ml-auto flex items-center gap-2">
                <button
                  onClick={() => setCreatingOrch(true)}
                  className="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500"
                >
                  保存为编排…
                </button>
                <button
                  onClick={() => {
                    setSelectedIds([])
                    setWaitReadyMap({})
                  }}
                  className="rounded-md border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
                >
                  清空
                </button>
              </div>
            </>
          )}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ServiceCard({
  project,
  now,
  selected,
  busy,
  onToggleSelect,
  onStart,
  onStop,
  onRestart,
  onOpenLogs,
  onOpenSettings,
  onGoTools,
}: {
  project: ProjectDescriptor
  now: number
  selected: boolean
  busy: string | null
  onToggleSelect: () => void
  onStart: (taskId?: string) => void
  onStop: (runId: string) => void
  onRestart: (runId: string) => void
  onOpenLogs: (runId: string) => void
  onOpenSettings: () => void
  onGoTools: () => void
}) {
  const [pickedTaskId, setPickedTaskId] = useState(project.primaryTask ?? '')
  useEffect(() => {
    setPickedTaskId(project.primaryTask ?? '')
  }, [project.primaryTask])

  const run = project.lastRun
  const isActive = run?.status === 'running' || run?.status === 'starting' || run?.status === 'stopping'
  const status = run?.status ?? 'idle'
  const selectable = project.serviceTaskCount > 0
  const selectedTask = project.tasks.find((t) => t.id === pickedTaskId) ?? project.tasks[0]
  const framework = typeof project.meta?.framework === 'string' ? project.meta.framework : null

  return (
    <div
      className={`group flex min-w-0 flex-col justify-between overflow-hidden rounded-xl border p-3.5 transition ${
        status === 'running'
          ? 'border-emerald-500/35 bg-emerald-500/[0.03] dark:border-emerald-500/30'
          : status === 'failed'
            ? 'border-rose-500/35 bg-rose-500/[0.03] dark:border-rose-500/30'
            : 'border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-950/60 dark:hover:border-zinc-700'
      }`}
    >
      <div>
        {/* 卡片头部：勾选 + 名称 + 状态徽章 + 设置按钮 */}
        <div className="flex items-start gap-2">
          <input
            type="checkbox"
            checked={selected}
            disabled={!selectable}
            onChange={onToggleSelect}
            title={selectable ? '勾选加入编排' : '该项目无长驻服务任务'}
            className="mt-1 h-3.5 w-3.5 shrink-0 cursor-pointer rounded accent-indigo-600 disabled:opacity-30"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100" title={project.path}>
                {project.name}
              </span>
              <StatusBadge status={status} compact />
              {project.launchFrom === 'aggregator' ? (
                <span
                  title={
                    project.launchFromOverride === 'aggregator'
                      ? '已手动固定为从聚合根启动'
                      : '已自动/按工作区策略从聚合根启动（加载共享 bootstrap.yaml）'
                  }
                  className="inline-flex items-center gap-0.5 rounded bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:text-indigo-400"
                >
                  <GitFork className="h-2.5 w-2.5" /> 聚合根
                </span>
              ) : null}
              {Object.entries(project.effectiveToolVersions ?? {})
                .filter(([tool]) => (project.kind === 'java' ? ['java', 'maven', 'gradle'].includes(tool) : ['node', 'bun', 'pnpm'].includes(tool)))
                .map(([tool, ver]) => (
                  <span
                    key={tool}
                    title={`运行依赖版本覆盖：${tool} = ${ver}`}
                    className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono-code text-[10px] font-medium text-sky-700 dark:text-sky-300"
                  >
                    {tool}@{ver.startsWith('custom:') ? '自定义' : ver.length > 16 ? `${ver.slice(0, 14)}…` : ver}
                  </span>
                ))}
              {Object.keys(project.env ?? {}).length > 0 || project.envFile ? (
                <span
                  title={`已配置环境变量${project.envFile ? `（${project.envFile}）` : ''}：${Object.keys(project.env ?? {}).join(', ') || '仅 envFile'}`}
                  className="rounded bg-amber-500/12 px-1.5 py-0.5 font-mono-code text-[10px] font-medium text-amber-700 dark:text-amber-300"
                >
                  ENV
                </span>
              ) : null}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-zinc-500">
              <span className="break-all font-mono-code">{project.relPath}</span>
              <span>·</span>
              <span>{project.toolchain}</span>
              {framework ? (
                <>
                  <span>·</span>
                  <span className="text-sky-600 dark:text-sky-400">{framework}</span>
                </>
              ) : null}
            </div>
          </div>
          <button
            onClick={onOpenSettings}
            title="项目启动设置（cwd / 聚合根模式 / 自定义命令）"
            className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 运行态元信息：端口、URL、PID、时长 */}
        {isActive && run ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-lg bg-zinc-100/80 px-2.5 py-1.5 text-[11px] dark:bg-zinc-900">
            <span className="font-mono-code text-zinc-600 dark:text-zinc-300">
              PID {run.pid ?? '—'}
            </span>
            <span className="font-mono-code text-zinc-500">
              {formatElapsed(now - run.startedAt)}
            </span>
            {run.ports.length > 0 ? (
              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono-code font-semibold text-emerald-700 dark:text-emerald-300">
                :{run.ports.join(', :')}
              </span>
            ) : null}
            {run.url ? (() => {
              const display = resolveDisplayServiceUrl(run.url)
              return (
                <a
                  href={display.href}
                  target="_blank"
                  rel="noreferrer"
                  title={display.rewritten ? `已自动适配局域网地址（原：${run.url}）` : run.url}
                  className="ml-auto inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                >
                  {display.label}
                  <ExternalLink className="h-3 w-3" />
                </a>
              )
            })() : null}
          </div>
        ) : null}

        {/* 缺少工具链提示 */}
        {!project.ready && !isActive ? (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{project.reason ?? `缺少 ${project.missingCommand}`}</span>
            </span>
            <button onClick={onGoTools} className="shrink-0 font-medium underline">
              去工具链
            </button>
          </div>
        ) : null}

        {/* 失败诊断摘要 */}
        {!isActive && run?.status === 'failed' && run.errorSummary ? (
          <div
            onClick={() => onOpenLogs(run.id)}
            title="点击打开日志与诊断详情"
            className="mt-2 cursor-pointer truncate rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 hover:bg-rose-500/15 dark:text-rose-400"
          >
            {run.errorSummary}
          </div>
        ) : null}
      </div>

      {/* 卡片底部动作条 */}
      <div className="mt-3 flex items-center gap-1.5 border-t border-zinc-100 pt-2.5 dark:border-zinc-800/80">
        {project.tasks.length > 0 ? (
          <select
            value={pickedTaskId}
            onChange={(e) => setPickedTaskId(e.target.value)}
            className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-700 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
          >
            {project.tasks.map((task) => (
              <option key={task.id} value={task.id}>
                {task.label}{task.mode === 'oneshot' ? ' [一次性]' : ''}
              </option>
            ))}
          </select>
        ) : (
          <span className="flex-1 text-[11px] text-zinc-400">无可执行任务</span>
        )}

        {isActive && run ? (
          <>
            <button
              disabled={busy === `stop:${run.id}`}
              onClick={() => onStop(run.id)}
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
            >
              <Square className="h-3 w-3" /> 停止
            </button>
            <button
              disabled={busy === `restart:${run.id}`}
              onClick={() => onRestart(run.id)}
              title="重启"
              className="rounded-md border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          <button
            disabled={!selectedTask?.available || busy === `start:${project.id}`}
            onClick={() => onStart(selectedTask?.id)}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            {selectedTask?.mode === 'oneshot' ? '运行' : '启动'}
          </button>
        )}

        {run ? (
          <button
            onClick={() => onOpenLogs(run.id)}
            title="打开实时日志抽屉"
            className="rounded-md border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  )
}
