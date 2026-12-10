import { useVirtualizer } from '@tanstack/react-virtual'
import {
  AlertTriangle,
  ArrowDown,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Maximize2,
  Minimize2,
  Palette,
  Play,
  RotateCw,
  Search,
  Square,
  Trash2,
  WrapText,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import {
  chunksToLines,
  formatTimestamp,
  parseAnsiLine,
  type ParsedLogLine,
} from '../lib/ansi'
import type { LogChunk, RunSnapshot } from '../types'
import { StatusBadge, formatElapsed } from './StatusBadge'

type StreamFilter = 'all' | 'stdout' | 'stderr' | 'warn-error'

interface LogDrawerProps {
  runId: string
  liveChunks?: LogChunk[]
  liveRun?: RunSnapshot | null
  now: number
  onSelectRun: (runId: string) => void
  onClose: () => void
  onStop: (runId: string) => void
  onRestart: (runId: string) => void
  onStartAgain: (run: RunSnapshot) => void
  onClearLocalChunks: (runId: string) => void
}

export function LogDrawer({
  runId,
  liveChunks,
  liveRun,
  now,
  onSelectRun,
  onClose,
  onStop,
  onRestart,
  onStartAgain,
  onClearLocalChunks,
}: LogDrawerProps) {
  const [loadedRun, setLoadedRun] = useState<RunSnapshot | null>(null)
  const [initialChunks, setInitialChunks] = useState<LogChunk[]>([])
  const [historyRuns, setHistoryRuns] = useState<RunSnapshot[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // 视图控制
  const [height, setHeight] = useState(380)
  const [fullscreen, setFullscreen] = useState(false)
  const [filter, setFilter] = useState<StreamFilter>('all')
  const [search, setSearch] = useState('')
  const [useRegex, setUseRegex] = useState(false)
  const [ansiColor, setAnsiColor] = useState(true)
  const [showTimestamp, setShowTimestamp] = useState(false)
  const [wrapLines, setWrapLines] = useState(true)
  const [autoFollow, setAutoFollow] = useState(true)
  const [activeMatchCursor, setActiveMatchCursor] = useState(0)
  const [copied, setCopied] = useState(false)
  const [clearedAtCount, setClearedAtCount] = useState(0)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const dragStartY = useRef<number | null>(null)
  const dragStartHeight = useRef<number>(380)

  const run = liveRun?.id === runId ? liveRun : loadedRun

  // 加载初始完整日志与同项目历史运行列表
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setClearedAtCount(0)
    setActiveMatchCursor(0)
    setAutoFollow(true)

    api
      .getRunLogs(runId, true)
      .then((res) => {
        if (cancelled) return
        setLoadedRun(res.run)
        setInitialChunks(res.chunks)
        setLoading(false)
        return api.getProjectHistory(res.run.root, res.run.projectId)
      })
      .then((hist) => {
        if (!cancelled && hist !== undefined) {
          setHistoryRuns(hist.runs)
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [runId])

  // 合并初始加载块与实时 SSE 追加块（按时间戳/长度去重拼接）
  const combinedChunks = useMemo(() => {
    const extra = liveChunks ?? []
    if (extra.length === 0) return initialChunks
    if (initialChunks.length === 0) return extra
    const lastInitTime = initialChunks[initialChunks.length - 1]?.t ?? 0
    const appended = extra.filter((c) => c.t >= lastInitTime)
    return [...initialChunks, ...appended]
  }, [initialChunks, liveChunks])

  const allLines = useMemo(() => {
    const parsed = chunksToLines(combinedChunks)
    return clearedAtCount > 0 ? parsed.slice(clearedAtCount) : parsed
  }, [combinedChunks, clearedAtCount])

  // 维度过滤
  const filteredLines = useMemo(() => {
    if (filter === 'all') return allLines
    if (filter === 'stdout') return allLines.filter((l) => l.stream === 'o')
    if (filter === 'stderr') return allLines.filter((l) => l.stream === 'e')
    return allLines.filter((l) => l.level === 'warn' || l.level === 'error')
  }, [allLines, filter])

  // 编译搜索正则
  const { matcher, regexInvalid } = useMemo(() => {
    const q = search.trim()
    if (q.length === 0) return { matcher: null as RegExp | null, regexInvalid: false }
    try {
      const pattern = useRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return { matcher: new RegExp(pattern, 'gi'), regexInvalid: false }
    } catch {
      return { matcher: null, regexInvalid: true }
    }
  }, [search, useRegex])

  // 计算匹配行索引表
  const matchedRowIndices = useMemo(() => {
    if (matcher === null) return [] as number[]
    const indices: number[] = []
    for (let i = 0; i < filteredLines.length; i += 1) {
      matcher.lastIndex = 0
      if (matcher.test(filteredLines[i]!.plain)) {
        indices.push(i)
      }
    }
    return indices
  }, [filteredLines, matcher])

  const safeMatchCursor = matchedRowIndices.length === 0
    ? 0
    : ((activeMatchCursor % matchedRowIndices.length) + matchedRowIndices.length) % matchedRowIndices.length
  const activeMatchRowIndex = matchedRowIndices[safeMatchCursor] ?? -1

  const virtualizer = useVirtualizer({
    count: filteredLines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (wrapLines ? 22 : 20),
    overscan: 25,
  })

  // 智能自动跟随滚动到底部
  useEffect(() => {
    if (!autoFollow || filteredLines.length === 0) return
    const el = scrollRef.current
    if (el !== null) {
      el.scrollTop = el.scrollHeight
    }
  }, [filteredLines.length, autoFollow])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (el === null) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setAutoFollow(distanceFromBottom <= 36)
  }, [])

  const jumpToMatch = (delta: number) => {
    if (matchedRowIndices.length === 0) return
    const next = ((safeMatchCursor + delta) % matchedRowIndices.length + matchedRowIndices.length) % matchedRowIndices.length
    setActiveMatchCursor(next)
    setAutoFollow(false)
    const targetRow = matchedRowIndices[next]
    if (targetRow !== undefined) {
      virtualizer.scrollToIndex(targetRow, { align: 'center' })
    }
  }

  // 拖拽调整抽屉高度
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault()
    dragStartY.current = e.clientY
    dragStartHeight.current = height
    const onMove = (ev: MouseEvent) => {
      if (dragStartY.current === null) return
      const diff = dragStartY.current - ev.clientY
      setHeight(Math.max(220, Math.min(window.innerHeight - 120, dragStartHeight.current + diff)))
    }
    const onUp = () => {
      dragStartY.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const copyAllLogs = async () => {
    const text = filteredLines.map((l) => (showTimestamp ? `[${formatTimestamp(l.timestamp)}] ${l.plain}` : l.plain)).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // 忽略剪贴板受限环境。
    }
  }

  const downloadPlainLog = () => {
    const a = document.createElement('a')
    a.href = `/api/runs/logs/text?runId=${encodeURIComponent(runId)}&stripAnsi=1`
    a.download = `${run?.projectName ?? 'prun'}-${runId.slice(0, 8)}.log`
    a.click()
  }

  const clearView = () => {
    setClearedAtCount(chunksToLines(combinedChunks).length)
    onClearLocalChunks(runId)
  }

  const isActive = run?.status === 'running' || run?.status === 'starting' || run?.status === 'stopping'
  const elapsed = run
    ? formatElapsed(((isActive ? now : run.endedAt) ?? now) - run.startedAt)
    : '—'

  return (
    <div
      style={fullscreen ? undefined : { height }}
      className={`${
        fullscreen
          ? 'fixed inset-3 z-40 rounded-xl shadow-2xl'
          : 'relative shrink-0 border-t'
      } flex flex-col border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950`}
    >
      {/* 拖拽手柄 */}
      {!fullscreen ? (
        <div
          onMouseDown={startResize}
          title="拖动调整日志面板高度"
          className="group absolute -top-1.5 left-0 right-0 z-10 flex h-3 cursor-row-resize items-center justify-center"
        >
          <div className="h-1 w-12 rounded-full bg-zinc-300/80 transition group-hover:w-20 group-hover:bg-indigo-500 dark:bg-zinc-700" />
        </div>
      ) : null}

      {/* 抽屉头部：项目名、状态、历史运行下拉、端口/URL、启停按钮 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {run?.projectName ?? '日志查看器'}
          </span>
          {run ? <StatusBadge status={run.status} compact /> : null}
          {run?.pid ? (
            <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono-code text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
              PID {run.pid}
            </span>
          ) : null}
          {run && run.ports.length > 0 ? (
            <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono-code text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
              :{run.ports.join(', :')}
            </span>
          ) : null}
          {run?.url ? (
            <a
              href={run.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded bg-indigo-500/10 px-2 py-0.5 text-xs font-medium text-indigo-600 hover:bg-indigo-500/20 dark:text-indigo-400"
            >
              {run.url.replace(/^https?:\/\//, '')}
              <ExternalLink className="h-3 w-3" />
            </a>
          ) : null}
          <span className="text-xs text-zinc-500 dark:text-zinc-400">{elapsed}</span>
        </div>

        {/* 历史运行记录下拉切换 */}
        {historyRuns.length > 1 ? (
          <select
            value={runId}
            onChange={(e) => onSelectRun(e.target.value)}
            title="切换本次或历史运行日志"
            className="ml-1 max-w-[230px] rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-xs text-zinc-700 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
          >
            {historyRuns.map((item) => (
              <option key={item.id} value={item.id}>
                {new Date(item.startedAt).toLocaleTimeString()} · {item.taskLabel} ({item.status})
              </option>
            ))}
          </select>
        ) : null}

        <div className="ml-auto flex items-center gap-1.5">
          {run ? (
            isActive ? (
              <>
                <button
                  onClick={() => onStop(run.id)}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
                >
                  <Square className="h-3 w-3" /> 停止
                </button>
                <button
                  onClick={() => onRestart(run.id)}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  <RotateCw className="h-3 w-3" /> 重启
                </button>
              </>
            ) : (
              <button
                onClick={() => onStartAgain(run)}
                className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500"
              >
                <Play className="h-3 w-3" /> 重新启动
              </button>
            )
          ) : null}
          <button
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? '还原抽屉大小' : '全屏查看日志'}
            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
          <button
            onClick={onClose}
            title="关闭日志抽屉"
            className="rounded-md p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 顶部固定失败诊断卡（含端口占用进程信息） */}
      {run?.status === 'failed' ? (
        <div className="flex items-start gap-2.5 border-b border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-semibold">
              {run.errorKind === 'port' ? '端口冲突诊断' : '运行失败诊断'}
              {run.exitCode !== null ? ` · 退出码 ${run.exitCode}` : ''}
            </div>
            <div className="break-all font-mono-code text-[11px] opacity-90">
              {run.errorSummary ?? run.error ?? '进程异常退出，请查看下方 stderr 日志'}
            </div>
            {run.portConflict ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                <span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono-code font-semibold">
                  端口 :{run.portConflict.port}
                </span>
                <span>占用进程：{run.portConflict.command || 'unknown'}</span>
                <span className="font-mono-code">PID {run.portConflict.pid}</span>
                {run.portConflict.runId ? (
                  <button
                    onClick={() => onStop(run.portConflict!.runId!)}
                    className="rounded bg-rose-600 px-2 py-0.5 font-medium text-white hover:bg-rose-500"
                  >
                    停止占用该端口的托管服务
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 专业日志工具栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-zinc-50/80 px-3 py-1.5 text-xs dark:border-zinc-800 dark:bg-zinc-900/70">
        {/* 维度过滤 */}
        <div className="inline-flex rounded-md border border-zinc-200 bg-white p-0.5 dark:border-zinc-700 dark:bg-zinc-950">
          {(
            [
              ['all', 'All'],
              ['stdout', 'stdout'],
              ['stderr', 'stderr'],
              ['warn-error', 'WARN & ERROR'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setFilter(id)}
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition ${
                filter === id
                  ? 'bg-indigo-600 text-white'
                  : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* 关键词 / 正则搜索 */}
        <div
          className={`flex items-center gap-1 rounded-md border bg-white px-2 py-0.5 dark:bg-zinc-950 ${
            regexInvalid
              ? 'border-rose-500'
              : 'border-zinc-200 focus-within:border-indigo-500 dark:border-zinc-700'
          }`}
        >
          <Search className="h-3.5 w-3.5 text-zinc-400" />
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setActiveMatchCursor(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') jumpToMatch(e.shiftKey ? -1 : 1)
            }}
            placeholder="搜索日志…"
            className="w-24 bg-transparent text-xs text-zinc-800 outline-none placeholder:text-zinc-400 sm:w-36 dark:text-zinc-200"
          />
          <button
            onClick={() => setUseRegex((v) => !v)}
            title="切换正则表达式模式"
            className={`rounded px-1 font-mono-code text-[11px] ${
              useRegex
                ? 'bg-indigo-600 text-white'
                : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            .*
          </button>
          {search.trim().length > 0 ? (
            <>
              <span className="px-1 font-mono-code text-[11px] text-zinc-500">
                {matchedRowIndices.length === 0 ? '0' : `${safeMatchCursor + 1}/${matchedRowIndices.length}`}
              </span>
              <button
                onClick={() => jumpToMatch(-1)}
                title="上一处匹配"
                className="rounded p-0.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => jumpToMatch(1)}
                title="下一处匹配"
                className="rounded p-0.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </>
          ) : null}
        </div>

        {/* 右侧显示与导出控制 */}
        <div className="ml-auto flex items-center gap-1">
          <ToolbarToggle
            active={ansiColor}
            onClick={() => setAnsiColor((v) => !v)}
            title={ansiColor ? '当前：ANSI 彩色（点击切纯文本）' : '当前：纯文本（点击开 ANSI 彩色）'}
          >
            <Palette className="h-3.5 w-3.5" />
          </ToolbarToggle>
          <ToolbarToggle
            active={showTimestamp}
            onClick={() => setShowTimestamp((v) => !v)}
            title="显示/隐藏每行时间戳"
          >
            <Clock className="h-3.5 w-3.5" />
          </ToolbarToggle>
          <ToolbarToggle
            active={wrapLines}
            onClick={() => setWrapLines((v) => !v)}
            title="切换自动换行"
          >
            <WrapText className="h-3.5 w-3.5" />
          </ToolbarToggle>
          <div className="mx-1 h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
          <button
            onClick={clearView}
            title="清空当前日志视图"
            className="rounded p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => void copyAllLogs()}
            title="复制当前过滤日志"
            className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Copy className="h-3.5 w-3.5" />
            {copied ? <span className="text-[11px] text-emerald-500">已复制</span> : null}
          </button>
          <button
            onClick={downloadPlainLog}
            title="下载纯文本日志 (.log)"
            className="rounded p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 虚拟滚动日志正文区 */}
      <div className="relative min-h-0 flex-1 bg-zinc-950 text-zinc-100">
        {loading ? (
          <div className="flex h-full items-center justify-center text-xs text-zinc-400">正在加载日志流…</div>
        ) : error ? (
          <div className="flex h-full items-center justify-center text-xs text-rose-400">{error}</div>
        ) : filteredLines.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-zinc-500">
            {allLines.length === 0 ? '暂无输出，等待进程日志…' : '当前过滤条件下没有匹配的日志行'}
          </div>
        ) : (
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="h-full overflow-auto px-3 py-2 font-mono-code text-[12px] leading-[1.6]"
          >
            <div
              style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}
            >
              {virtualizer.getVirtualItems().map((vRow) => {
                const line = filteredLines[vRow.index]!
                const isActiveMatch = vRow.index === activeMatchRowIndex
                return (
                  <div
                    key={vRow.key}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${vRow.start}px)`,
                    }}
                    className={`flex gap-2 rounded px-1 ${
                      isActiveMatch
                        ? 'bg-amber-500/25'
                        : line.level === 'error'
                          ? 'bg-rose-500/10'
                          : line.level === 'warn'
                            ? 'bg-amber-500/5'
                            : 'hover:bg-white/[0.03]'
                    }`}
                  >
                    <span className="w-9 shrink-0 select-none text-right text-[11px] text-zinc-600">
                      {line.index + 1}
                    </span>
                    {showTimestamp ? (
                      <span className="shrink-0 select-none text-[11px] text-zinc-500">
                        {formatTimestamp(line.timestamp)}
                      </span>
                    ) : null}
                    <span
                      className={`min-w-0 flex-1 ${
                        wrapLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
                      } ${line.stream === 'e' && !ansiColor ? 'text-rose-300' : ''}`}
                    >
                      <LogLineContent line={line} ansiColor={ansiColor} matcher={matcher} />
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* 智能暂停跟随后的回到底部浮动胶囊 */}
        {!autoFollow && filteredLines.length > 0 ? (
          <button
            onClick={() => {
              setAutoFollow(true)
              if (scrollRef.current !== null) {
                scrollRef.current.scrollTop = scrollRef.current.scrollHeight
              }
            }}
            className="absolute bottom-3 right-4 inline-flex items-center gap-1 rounded-full bg-indigo-600 px-3 py-1 text-xs font-medium text-white shadow-lg hover:bg-indigo-500"
          >
            <ArrowDown className="h-3.5 w-3.5" /> 回到底部并跟随
          </button>
        ) : null}
      </div>

      {/* 底部元信息栏 */}
      <div className="flex min-w-0 items-center gap-3 overflow-hidden border-t border-zinc-200 bg-zinc-50 px-3 py-1 text-[11px] text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
        <span className="truncate font-mono-code" title={run?.command}>
          $ {run?.command ?? '—'}
        </span>
        <span className="hidden truncate font-mono-code md:inline" title={run?.cwd}>
          cwd: {run?.cwd ?? '—'}
        </span>
        <span className="ml-auto shrink-0">
          {filteredLines.length} / {allLines.length} 行
        </span>
      </div>
    </div>
  )
}

function ToolbarToggle({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean
  onClick: () => void
  title: string
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={`rounded p-1.5 transition ${
        active
          ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400'
          : 'text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-200'
      }`}
    >
      {children}
    </button>
  )
}

function LogLineContent({
  line,
  ansiColor,
  matcher,
}: {
  line: ParsedLogLine
  ansiColor: boolean
  matcher: RegExp | null
}) {
  if (!ansiColor) {
    return <>{highlightMatches(line.plain, matcher)}</>
  }
  const spans = parseAnsiLine(line.raw)
  return (
    <>
      {spans.map((span, idx) => (
        <span
          key={idx}
          style={{
            color: span.style.fg ?? (line.stream === 'e' ? '#fca5a5' : undefined),
            backgroundColor: span.style.bg,
            fontWeight: span.style.bold ? 600 : undefined,
            opacity: span.style.dim ? 0.65 : undefined,
            fontStyle: span.style.italic ? 'italic' : undefined,
            textDecoration:
              span.style.underline && span.style.strike
                ? 'underline line-through'
                : span.style.underline
                  ? 'underline'
                  : span.style.strike
                    ? 'line-through'
                    : undefined,
          }}
        >
          {highlightMatches(span.text, matcher)}
        </span>
      ))}
    </>
  )
}

function highlightMatches(text: string, matcher: RegExp | null): React.ReactNode {
  if (matcher === null || text.length === 0) return text
  const parts: React.ReactNode[] = []
  matcher.lastIndex = 0
  let last = 0
  let m: RegExpExecArray | null
  let guard = 0
  while ((m = matcher.exec(text)) !== null && guard < 100) {
    guard += 1
    if (m[0].length === 0) {
      matcher.lastIndex += 1
      continue
    }
    if (m.index > last) parts.push(text.slice(last, m.index))
    parts.push(
      <mark key={m.index} className="rounded bg-amber-400/90 px-0.5 text-zinc-950">
        {m[0]}
      </mark>,
    )
    last = m.index + m[0].length
  }
  if (last === 0) return text
  if (last < text.length) parts.push(text.slice(last))
  return parts
}
