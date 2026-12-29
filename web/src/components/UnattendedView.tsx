import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Play,
  RotateCw,
  Search,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { resolveDisplayServiceUrl } from '../lib/api'
import type { GlobalOverview, RunSnapshot } from '../types'
import { StatusBadge, formatElapsed } from './StatusBadge'

interface UnattendedViewProps {
  overview: GlobalOverview
  now: number
  busy: string | null
  tokenRequired: boolean
  onStop: (runId: string) => void
  onRestart: (runId: string) => void
  onStartAgain: (run: RunSnapshot) => void
  onStopAll: () => void
  onRestartAll: () => void
  onOpenLogs: (runId: string) => void
  onNotify: (text: string, tone?: 'success' | 'error' | 'info') => void
}

const UNATTENDED_MCP_TOOLS = [
  { name: 'service_list', desc: '查看运行中服务与近期历史' },
  { name: 'service_start', desc: '直接运行任意命令/服务（无项目概念）' },
  { name: 'service_restart', desc: '重启运行中或重新启动已停止服务' },
  { name: 'service_stop', desc: '停止单个或全部托管服务' },
  { name: 'service_logs', desc: '读取尾部日志与端口冲突诊断' },
] as const

export function UnattendedView({
  overview,
  now,
  busy,
  tokenRequired,
  onStop,
  onRestart,
  onStartAgain,
  onStopAll,
  onRestartAll,
  onOpenLogs,
  onNotify,
}: UnattendedViewProps) {
  const [query, setQuery] = useState('')
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const [showMcpGuide, setShowMcpGuide] = useState(
    () => overview.running.length === 0 && overview.finished.length === 0,
  )
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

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

  const filterNeedle = query.trim().toLowerCase()
  const matchRun = (run: RunSnapshot): boolean => {
    if (filterNeedle.length === 0) return true
    const haystack = [
      run.projectName,
      run.command,
      run.cwd,
      run.id,
      run.url ?? '',
      run.ports.map((p) => `:${p}`).join(' '),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(filterNeedle)
  }

  const running = useMemo(
    () => overview.running.filter(matchRun),
    [overview.running, filterNeedle],
  )
  const finished = useMemo(
    () => overview.finished.filter(matchRun),
    [overview.finished, filterNeedle],
  )

  const mcpHttpUrl = `${window.location.origin}/mcp`
  const mcpHttpSnippet = JSON.stringify(
    {
      mcpServers: {
        prun: {
          url: mcpHttpUrl,
          ...(tokenRequired ? { headers: { Authorization: 'Bearer <你的 PRUN_TOKEN>' } } : {}),
        },
      },
    },
    null,
    2,
  )
  const mcpStdioSnippet = JSON.stringify(
    {
      mcpServers: {
        prun: {
          command: 'prun',
          args: ['mcp', '--unattended'],
        },
      },
    },
    null,
    2,
  )

  const copySnippet = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      onNotify(`已复制${label}`, 'success')
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800)
    } catch {
      onNotify('复制失败，请手动选中复制', 'error')
    }
  }

  return (
    <div className="space-y-6">
      {/* 顶部概览指标卡 */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <MetricCard label="运行中服务" value={String(overview.totals.running)} accent="emerald" />
        <MetricCard label="启动中" value={String(overview.totals.starting)} accent="amber" />
        <MetricCard label="近期历史" value={String(overview.finished.length)} accent="sky" />
        <button
          type="button"
          onClick={() => setShowMcpGuide((v) => !v)}
          className="rounded-xl border border-indigo-500/30 bg-indigo-500/8 p-4 text-left transition hover:border-indigo-500/50 hover:bg-indigo-500/12 dark:border-indigo-500/30 dark:bg-indigo-500/10"
        >
          <div className="flex items-center justify-between text-xs text-indigo-700 dark:text-indigo-300">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Bot className="h-3.5 w-3.5" /> MCP 无人值守
            </span>
            {showMcpGuide ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </div>
          <div className="mt-1.5 font-mono-code text-sm font-semibold text-indigo-800 dark:text-indigo-200">
            5 个无项目工具
          </div>
          <div className="mt-0.5 text-[11px] text-indigo-600/80 dark:text-indigo-300/80">
            {showMcpGuide ? '收起接入配置' : '查看接入配置'}
          </div>
        </button>
      </div>

      {/* 可折叠的 MCP 接入指引卡 */}
      {showMcpGuide ? (
        <div className="rounded-xl border border-indigo-200/80 bg-white p-4 shadow-xs dark:border-indigo-500/25 dark:bg-zinc-900/75">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                AI Agent MCP 接入（无人值守无项目模式）
              </h2>
              <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                此模式下不扫描工作区与项目，AI 直接通过以下 5 个 MCP 工具运行任意命令；你可随时在下方一键重启、停止或查看实时日志。
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowMcpGuide(false)}
              className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
              title="收起指引"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-3 flex flex-wrap gap-1.5">
            {UNATTENDED_MCP_TOOLS.map((tool) => (
              <span
                key={tool.name}
                title={tool.desc}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono-code text-[11px] text-zinc-700 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300"
              >
                {tool.name}
              </span>
            ))}
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3 dark:border-zinc-800 dark:bg-zinc-950/80">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-zinc-700 dark:text-zinc-300">
                <span>Streamable HTTP MCP（推荐）</span>
                <button
                  type="button"
                  onClick={() => void copySnippet('http', mcpHttpSnippet, ' HTTP MCP 配置')}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[11px] text-zinc-600 hover:border-indigo-400 hover:text-indigo-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                >
                  {copiedKey === 'http' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                  复制
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto font-mono-code text-[11px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                {mcpHttpSnippet}
              </pre>
            </div>

            <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3 dark:border-zinc-800 dark:bg-zinc-950/80">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-zinc-700 dark:text-zinc-300">
                <span>stdio MCP 桥接（自动拉起 Daemon）</span>
                <button
                  type="button"
                  onClick={() => void copySnippet('stdio', mcpStdioSnippet, ' stdio MCP 配置')}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-0.5 text-[11px] text-zinc-600 hover:border-indigo-400 hover:text-indigo-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                >
                  {copiedKey === 'stdio' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                  复制
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto font-mono-code text-[11px] leading-relaxed text-zinc-700 dark:text-zinc-300">
                {mcpStdioSnippet}
              </pre>
            </div>
          </div>
        </div>
      ) : null}

      {/* 搜索筛选与全局批量控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900/70">
        <div className="relative min-w-[200px] flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选服务名、命令、目录或端口…"
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 py-1.5 pr-7 pl-8 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
          />
          {query.length > 0 ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={overview.running.length === 0 || busy !== null}
            onClick={() => triggerConfirm('restart:all', onRestartAll)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
              confirmKey === 'restart:all'
                ? 'border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800'
            }`}
          >
            <RotateCw className="h-3.5 w-3.5" />
            {confirmKey === 'restart:all' ? '再次点击确认全部重启' : '全部重启'}
          </button>
          <button
            type="button"
            disabled={overview.running.length === 0 || busy !== null}
            onClick={() => triggerConfirm('stop:all', onStopAll)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
              confirmKey === 'stop:all'
                ? 'border-rose-500 bg-rose-500 text-white'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-600 hover:bg-rose-500/20 dark:text-rose-400'
            }`}
          >
            <Square className="h-3.5 w-3.5" />
            {confirmKey === 'stop:all' ? '确认全部停止' : '全部停止'}
          </button>
        </div>
      </div>

      {/* 正在运行的托管服务（扁平列表，无工作区/项目分组） */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
          正在运行（{running.length}{filterNeedle ? ` / ${overview.running.length}` : ''}）
        </h2>
        {running.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200 bg-white/60 py-12 text-center dark:border-zinc-800 dark:bg-zinc-900/30">
            <Bot className="mx-auto h-8 w-8 text-zinc-300 dark:text-zinc-600" />
            <div className="mt-2.5 text-sm font-medium text-zinc-600 dark:text-zinc-300">
              {filterNeedle ? '没有匹配筛选条件的运行中服务' : '无人值守模式已就绪，等待 AI 通过 MCP 启动服务'}
            </div>
            <p className="mt-1 text-xs text-zinc-400 dark:text-zinc-500">
              {filterNeedle
                ? '可清空上方筛选关键词查看全部托管服务'
                : 'AI 调用 service_start 后服务会实时出现在这里，你可以随时一键重启、停止或查看日志'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800/70 dark:border-zinc-800 dark:bg-zinc-900/70">
            {running.map((run) => (
              <ServiceRow
                key={run.id}
                run={run}
                now={now}
                busy={busy}
                onStop={onStop}
                onRestart={onRestart}
                onStartAgain={onStartAgain}
                onOpenLogs={onOpenLogs}
              />
            ))}
          </div>
        )}
      </section>

      {/* 最近结束历史（停止或退出后可随时一键再启动） */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
          最近结束历史（{finished.length}{filterNeedle ? ` / ${overview.finished.length}` : ''}）
        </h2>
        {finished.length === 0 ? (
          <div className="rounded-xl border border-zinc-200 bg-white py-8 text-center text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/50">
            {filterNeedle ? '没有匹配筛选条件的历史记录' : '暂无已结束运行记录，停止后的服务也会保留在此方便随时再启动'}
          </div>
        ) : (
          <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800/70 dark:border-zinc-800 dark:bg-zinc-900/70">
            {finished.map((run) => (
              <ServiceRow
                key={run.id}
                run={run}
                now={now}
                busy={busy}
                onStop={onStop}
                onRestart={onRestart}
                onStartAgain={onStartAgain}
                onOpenLogs={onOpenLogs}
              />
            ))}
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
  value: string
  accent: 'emerald' | 'amber' | 'sky'
}) {
  const colorMap = {
    emerald: 'text-emerald-600 dark:text-emerald-400',
    amber: 'text-amber-600 dark:text-amber-400',
    sky: 'text-sky-600 dark:text-sky-400',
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

function ServiceRow({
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
  busy: string | null
  onStop: (runId: string) => void
  onRestart: (runId: string) => void
  onStartAgain: (run: RunSnapshot) => void
  onOpenLogs: (runId: string) => void
}) {
  const active = run.status === 'running' || run.status === 'starting' || run.status === 'stopping'
  const elapsed = formatElapsed(((active ? now : run.endedAt) ?? now) - run.startedAt)
  const rowBusy = busy === `stop:${run.id}` || busy === `restart:${run.id}` || busy === `start:${run.projectId}`

  return (
    <div className="flex flex-col gap-3 px-4 py-3.5 hover:bg-zinc-50/70 sm:flex-row sm:items-center dark:hover:bg-zinc-800/40">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {run.projectName}
          </span>
          <StatusBadge status={run.status} compact />
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
            {run.taskMode === 'oneshot' ? '一次性' : '常驻服务'}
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

        {/* 完整启动命令 */}
        <div
          className="mt-1.5 truncate font-mono-code text-xs text-zinc-700 dark:text-zinc-300"
          title={run.command}
        >
          $ {run.command}
        </div>

        {/* 工作目录、运行时长与 PID */}
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
          <span className="max-w-md truncate font-mono-code" title={run.cwd}>
            {run.cwd}
          </span>
          <span>·</span>
          <span className="font-mono-code">{elapsed}</span>
          {run.pid ? (
            <>
              <span>·</span>
              <span className="font-mono-code">PID {run.pid}</span>
            </>
          ) : null}
          {!active && run.exitCode !== null ? (
            <>
              <span>·</span>
              <span className="font-mono-code">exit {run.exitCode}</span>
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
              type="button"
              disabled={rowBusy}
              onClick={() => onRestart(run.id)}
              title="重启该服务"
              className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-500/20 disabled:opacity-40 dark:text-indigo-300"
            >
              <RotateCw className="h-3.5 w-3.5" /> 重启
            </button>
            <button
              type="button"
              disabled={rowBusy}
              onClick={() => onStop(run.id)}
              title="停止该服务"
              className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-400"
            >
              <Square className="h-3 w-3" /> 停止
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={rowBusy}
            onClick={() => onStartAgain(run)}
            title="使用原命令与工作目录重新启动"
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Play className="h-3 w-3" /> 再启动
          </button>
        )}
        <button
          type="button"
          onClick={() => onOpenLogs(run.id)}
          title="查看实时与历史日志"
          className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2.5 py-1.5 text-xs font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <Terminal className="h-3.5 w-3.5" /> 日志
        </button>
      </div>
    </div>
  )
}
