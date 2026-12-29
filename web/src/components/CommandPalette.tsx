import { Play, Search, Square, Terminal, Wrench, LayoutGrid, Folder } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { FullStateSnapshot, ProjectDescriptor } from '../types'

interface CommandPaletteProps {
  open: boolean
  state: FullStateSnapshot | null
  onClose: () => void
  onNavigate: (view: 'overview' | 'workspace' | 'tools', root?: string) => void
  onStartProject: (root: string, project: ProjectDescriptor) => void
  onStopRun: (runId: string) => void
  onOpenLogs: (runId: string) => void
}

interface PaletteItem {
  id: string
  group: string
  title: string
  subtitle: string
  icon: React.ReactNode
  action: () => void
}

export function CommandPalette({
  open,
  state,
  onClose,
  onNavigate,
  onStartProject,
  onStopRun,
  onOpenLogs,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIndex(0)
      setTimeout(() => inputRef.current?.focus(), 10)
    }
  }, [open])

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [
      {
        id: 'nav-overview',
        group: '导航',
        title: '全局运行概览',
        subtitle: '查看跨工作区运行中服务与历史记录',
        icon: <LayoutGrid className="h-4 w-4 text-indigo-500" />,
        action: () => onNavigate('overview'),
      },
      {
        id: 'nav-tools',
        group: '导航',
        title: '运行环境管理',
        subtitle: '管理自定义 JDK/Node 路径、全来源已装版本、prun 默认与 mise',
        icon: <Wrench className="h-4 w-4 text-amber-500" />,
        action: () => onNavigate('tools'),
      },
    ]

    for (const ws of state?.workspaces ?? []) {
      list.push({
        id: `ws-${ws.root}`,
        group: '工作区',
        title: ws.name,
        subtitle: ws.root,
        icon: <Folder className="h-4 w-4 text-sky-500" />,
        action: () => onNavigate('workspace', ws.root),
      })
    }

    for (const run of state?.overview.running ?? []) {
      list.push({
        id: `log-${run.id}`,
        group: '运行中服务',
        title: `查看日志：${run.projectName}`,
        subtitle: `${run.rootName} · ${run.taskLabel}${run.url ? ` · ${run.url}` : ''}`,
        icon: <Terminal className="h-4 w-4 text-emerald-500" />,
        action: () => onOpenLogs(run.id),
      })
      list.push({
        id: `stop-${run.id}`,
        group: '运行中服务',
        title: `停止服务：${run.projectName}`,
        subtitle: `${run.rootName} · PID ${run.pid ?? '-'}`,
        icon: <Square className="h-4 w-4 text-rose-500" />,
        action: () => onStopRun(run.id),
      })
    }

    const wsRoot = state?.workspace?.root
    if (wsRoot) {
      for (const project of state.workspace?.projects ?? []) {
        if (!project.ready) continue
        list.push({
          id: `start-${project.id}`,
          group: '当前工作区项目',
          title: `启动 ${project.name}`,
          subtitle: `${project.relPath} · ${project.toolchain} · ${project.role}`,
          icon: <Play className="h-4 w-4 text-emerald-500" />,
          action: () => onStartProject(wsRoot, project),
        })
      }
    }

    const q = query.trim().toLowerCase()
    if (!q) return list.slice(0, 30)
    return list
      .filter((item) => `${item.title} ${item.subtitle} ${item.group}`.toLowerCase().includes(q))
      .slice(0, 30)
  }, [state, query, onNavigate, onStartProject, onStopRun, onOpenLogs])

  if (!open) return null

  const safeIdx = items.length === 0 ? 0 : Math.min(activeIndex, items.length - 1)

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh] p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex items-center gap-2.5 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <Search className="h-4 w-4 text-zinc-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose()
              else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActiveIndex((i) => Math.min(items.length - 1, i + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActiveIndex((i) => Math.max(0, i - 1))
              } else if (e.key === 'Enter' && items[safeIdx] !== undefined) {
                e.preventDefault()
                items[safeIdx]!.action()
                onClose()
              }
            }}
            placeholder="搜索项目、工作区、运行中服务或跳转视图…"
            className="flex-1 bg-transparent text-sm text-zinc-900 outline-none placeholder:text-zinc-400 dark:text-zinc-100"
          />
          <kbd className="rounded border border-zinc-200 px-1.5 py-0.5 font-mono-code text-[10px] text-zinc-400 dark:border-zinc-700">
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500">没有匹配的项目或命令</div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  item.action()
                  onClose()
                }}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition ${
                  idx === safeIdx
                    ? 'bg-indigo-500/12 text-zinc-950 dark:text-zinc-50'
                    : 'text-zinc-700 dark:text-zinc-300'
                }`}
              >
                <span className="shrink-0">{item.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium">{item.title}</div>
                  <div className="truncate text-[11px] text-zinc-500">{item.subtitle}</div>
                </div>
                <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                  {item.group}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
