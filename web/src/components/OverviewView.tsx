import {
  ChevronRight,
  ExternalLink,
  FolderOpen,
  Play,
  RotateCw,
  Square,
  Terminal,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { resolveDisplayServiceUrl } from '../lib/api'
import type { GlobalOverview, RunSnapshot } from '../types'
import { StatusBadge, formatElapsed } from './StatusBadge'

interface OverviewViewProps {
  overview: GlobalOverview
  now: number
  busy: string | null
  onStop: (runId: string) => void
  onRestart: (runId: string) => void
  onStartAgain: (run: RunSnapshot) => void
  onStopAll: (root?: string) => void
  onRestartAll: (root: string | undefined, changedOnly: boolean) => void
  onOpenLogs: (runId: string) => void
  onSelectWorkspace: (root: string) => void
}

/**
 * 展示全局活跃运行和历史记录，并提供全局及工作区批量操作。
 *
 * @param props 概览快照、操作状态和运行管理回调
 * @returns 全局运行概览
 */
export function OverviewView({
  overview,
  now,
  busy,
  onStop,
  onRestart,
  onStartAgain,
  onStopAll,
  onRestartAll,
  onOpenLogs,
  onSelectWorkspace,
}: OverviewViewProps) {
  const [changedOnly, setChangedOnly] = useState(true)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const [expandedRoots, setExpandedRoots] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    if (confirmKey === null) return
    const timer = setTimeout(() => setConfirmKey(null), 4000)
    return () => clearTimeout(timer)
  }, [confirmKey])

  const triggerConfirm = (key: string, action: () => void) => {
    if (confirmKey === key) {
      setConfirmKey(null)
      action()
      return
    }
    setConfirmKey(key)
  }

  const toggleRoot = (root: string) => {
    setExpandedRoots((prev) => {
      const next = new Set(prev)
      if (next.has(root)) next.delete(root)
      else next.add(root)
      return next
    })
  }

  // 只按工作区归组项目运行，直接启动单独展示。
  const directRuns: RunSnapshot[] = []
  const runningByRoot = new Map<string, RunSnapshot[]>()
  for (const run of overview.running) {
    if (run.adHoc) {
      directRuns.push(run)
      continue
    }
    const list = runningByRoot.get(run.root) ?? []
    list.push(run)
    runningByRoot.set(run.root, list)
  }
  const hasRunningServices = overview.running.some((run) => run.taskMode === 'service')
  const renderRun = (run: RunSnapshot) => (
    <RunRow
      key={run.id}
      run={run}
      now={now}
      busy={busy !== null}
      onStop={onStop}
      onRestart={onRestart}
      onStartAgain={onStartAgain}
      onOpenLogs={onOpenLogs}
    />
  )

  return (
    <div className="space-y-6">
      {/* 顶部指标卡 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MetricCard label="活跃运行" value={overview.totals.running} accent="emerald" />
        <MetricCard label="Java 服务" value={overview.totals.java} accent="amber" />
        <MetricCard label="前端服务" value={overview.totals.frontend} accent="sky" />
        <MetricCard label="活跃工作区" value={runningByRoot.size} accent="indigo" />
      </div>

      {/* 全局批量控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900/70">
        <div className="space-y-2 text-xs">
          <p className="text-zinc-700 dark:text-zinc-300">
            全局停止涵盖所有活跃运行。全局重启涵盖所有活跃的常驻服务。两者均包含直接启动。
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-zinc-500 dark:text-zinc-400">
            <input
              type="checkbox"
              checked={changedOnly}
              disabled={busy !== null}
              onChange={(e) => {
                setChangedOnly(e.target.checked)
                setConfirmKey(null)
              }}
              className="h-3.5 w-3.5 rounded accent-indigo-600"
            />
            <span>项目服务只重启有改动的项，直接启动的常驻服务照常重启</span>
          </label>
        </div>
        <div className="flex items-center gap-2">
          <button
            disabled={!hasRunningServices || busy !== null}
            onClick={() => triggerConfirm('restart:all', () => onRestartAll(undefined, changedOnly))}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
              confirmKey === 'restart:all'
                ? 'border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800'
            }`}
          >
            <RotateCw className="h-3.5 w-3.5" />
            {confirmKey === 'restart:all' ? '确认全局重启' : '全局重启'}
          </button>
          <button
            disabled={overview.running.length === 0 || busy !== null}
            onClick={() => triggerConfirm('stop:all', () => onStopAll(undefined))}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
              confirmKey === 'stop:all'
                ? 'border-rose-500 bg-rose-500 text-white'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-600 hover:bg-rose-500/20 dark:text-rose-400'
            }`}
          >
            <Square className="h-3.5 w-3.5" />
            {confirmKey === 'stop:all' ? '确认全局停止' : '全局停止'}
          </button>
        </div>
      </div>

      {/* 按工作区分组的活跃服务 */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
          正在运行（{overview.running.length}）
        </h2>
        {overview.running.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200 py-12 text-center text-sm text-zinc-500 dark:border-zinc-800">
            当前没有活跃运行。可在工作区启动项目，或在终端使用 prun run 直接启动。
          </div>
        ) : (
          [...runningByRoot.entries()].map(([root, runs]) => {
            const open = expandedRoots.has(root) || runningByRoot.size === 1
            const name = runs[0]?.rootName ?? root
            return (
              <div
                key={root}
                className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/70"
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-zinc-100 px-3.5 py-2.5 dark:border-zinc-800/80">
                  <button
                    onClick={() => toggleRoot(root)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <ChevronRight
                      className={`h-4 w-4 shrink-0 text-zinc-400 transition-transform ${open ? 'rotate-90' : ''}`}
                    />
                    <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      {name}
                    </span>
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                      {runs.length} 运行中
                    </span>
                    <span className="hidden truncate font-mono-code text-[11px] text-zinc-400 sm:inline">
                      {root}
                    </span>
                  </button>
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => onSelectWorkspace(root)}
                      title="打开工作区"
                      className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                    </button>
                    <button
                      disabled={busy !== null || !runs.some((run) => run.taskMode === 'service')}
                      onClick={() => triggerConfirm(`restart:${root}`, () => onRestartAll(root, changedOnly))}
                      className="rounded-md border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      {confirmKey === `restart:${root}` ? '确认重启' : '重启本组'}
                    </button>
                    <button
                      disabled={busy !== null}
                      onClick={() => triggerConfirm(`stop:${root}`, () => onStopAll(root))}
                      className="rounded-md border border-rose-500/30 px-2 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-500/10 disabled:opacity-40 dark:text-rose-400"
                    >
                      {confirmKey === `stop:${root}` ? '确认停止' : '停止本组'}
                    </button>
                  </div>
                </div>
                {open ? (
                  <div className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                    {runs.map(renderRun)}
                  </div>
                ) : null}
              </div>
            )
          })
        )}
        {directRuns.length > 0 ? (
          <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800/70 dark:border-zinc-800 dark:bg-zinc-900/70">
            {directRuns.map(renderRun)}
          </div>
        ) : null}
      </section>

      {/* 最近结束的历史记录 */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
          最近结束历史（{overview.finished.length}）
        </h2>
        {overview.finished.length === 0 ? (
          <div className="rounded-xl border border-zinc-200 bg-white py-8 text-center text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/50">
            暂无已结束运行记录
          </div>
        ) : (
          <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800/70 dark:border-zinc-800 dark:bg-zinc-900/70">
            {overview.finished.map(renderRun)}
          </div>
        )}
      </section>
    </div>
  )
}

function MetricCard({
  label,
  value,
  accent,
}: {
  label: string
  value: number
  accent: 'emerald' | 'amber' | 'sky' | 'indigo'
}) {
  const colorMap = {
    emerald: 'text-emerald-600 dark:text-emerald-400',
    amber: 'text-amber-600 dark:text-amber-400',
    sky: 'text-sky-600 dark:text-sky-400',
    indigo: 'text-indigo-600 dark:text-indigo-400',
  }
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/70">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className={`mt-1.5 font-mono-code text-2xl font-bold tabular-nums ${colorMap[accent]}`}>
        {value}
      </div>
    </div>
  )
}

function RunRow({
  run,
  now,
  busy,
  onStop,
  onRestart,
  onStartAgain,
  onOpenLogs,
}: {
  run: RunSnapshot
  now: number
  busy: boolean
  onStop: (runId: string) => void
  onRestart: (runId: string) => void
  onStartAgain: (run: RunSnapshot) => void
  onOpenLogs: (runId: string) => void
}) {
  const active = run.status === 'running' || run.status === 'starting' || run.status === 'stopping'
  const elapsed = formatElapsed(((active ? now : run.endedAt) ?? now) - run.startedAt)
  const kindLabel = run.adHoc ? '直接启动' : formatProjectKind(run.kind)
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-zinc-50/70 dark:hover:bg-zinc-800/40">
      <div className="min-w-0 basis-full sm:flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {run.projectName}
          </span>
          <StatusBadge status={run.status} compact />
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
            {kindLabel}
          </span>
          {run.ports.length > 0 ? (
            <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono-code text-[11px] text-emerald-700 dark:text-emerald-300">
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
                className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {display.label}
                <ExternalLink className="h-3 w-3" />
              </a>
            )
          })() : null}
        </div>
        {run.adHoc ? (
          <div className="mt-1.5 break-all font-mono-code text-xs text-zinc-700 dark:text-zinc-300">
            $ {run.command}
          </div>
        ) : null}
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-zinc-500">
          {run.adHoc ? (
            <span className="break-all font-mono-code" title="工作目录">
              {run.cwd}
            </span>
          ) : (
            <>
              <span>{run.rootName}</span>
              <span>·</span>
              <span>{run.taskLabel}</span>
            </>
          )}
          <span>·</span>
          <span className="font-mono-code">{elapsed}</span>
          {run.pid ? (
            <>
              <span>·</span>
              <span className="font-mono-code">PID {run.pid}</span>
            </>
          ) : null}
        </div>
        {run.errorSummary ? (
          <div className="mt-1 truncate text-xs text-rose-600 dark:text-rose-400" title={run.errorSummary}>
            {run.errorSummary}
          </div>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {active ? (
          <>
            <button
              disabled={busy || run.status === 'stopping'}
              onClick={() => onStop(run.id)}
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
            >
              <Square className="h-3 w-3" /> 停止
            </button>
            <button
              disabled={busy || run.status === 'stopping'}
              onClick={() => onRestart(run.id)}
              title="重启"
              className="rounded-md border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          <button
            disabled={busy}
            onClick={() => onStartAgain(run)}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Play className="h-3 w-3" /> 再启动
          </button>
        )}
        <button
          onClick={() => onOpenLogs(run.id)}
          title="查看日志"
          className="rounded-md border border-zinc-200 p-1.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <Terminal className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}

function formatProjectKind(kind: string): string {
  switch (kind) {
    case 'java': return 'Java'
    case 'frontend': return '前端'
    case 'command': return '自由服务'
    default: return kind
  }
}
