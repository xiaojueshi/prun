import type { RunStatus } from '../types'

const STATUS_META: Record<
  RunStatus,
  { label: string; dot: string; badge: string; pulse?: boolean }
> = {
  idle: {
    label: '空闲',
    dot: 'bg-zinc-400 dark:bg-zinc-500',
    badge: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400',
  },
  starting: {
    label: '启动中',
    dot: 'bg-amber-500',
    badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
    pulse: true,
  },
  running: {
    label: '运行中',
    dot: 'bg-emerald-500',
    badge: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    pulse: true,
  },
  stopping: {
    label: '停止中',
    dot: 'bg-orange-500',
    badge: 'bg-orange-500/15 text-orange-700 dark:text-orange-300',
    pulse: true,
  },
  stopped: {
    label: '已停止',
    dot: 'bg-zinc-400',
    badge: 'bg-zinc-200/70 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400',
  },
  exited: {
    label: '已退出',
    dot: 'bg-sky-500',
    badge: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  failed: {
    label: '失败',
    dot: 'bg-rose-500',
    badge: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
}

export function StatusBadge({ status, compact = false }: { status: RunStatus; compact?: boolean }) {
  const meta = STATUS_META[status] ?? STATUS_META.idle
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full font-medium whitespace-nowrap ${
        compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-0.5 text-xs'
      } ${meta.badge}`}
    >
      <span className="relative flex h-1.5 w-1.5">
        {meta.pulse ? (
          <span
            className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-70 ${meta.dot}`}
          />
        ) : null}
        <span className={`relative inline-flex h-1.5 w-1.5 rounded-full ${meta.dot}`} />
      </span>
      {meta.label}
    </span>
  )
}

export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m${String(sec % 60).padStart(2, '0')}s`
  const hour = Math.floor(min / 60)
  return `${hour}h${String(min % 60).padStart(2, '0')}m`
}

export function roleBadgeText(role: string): string | null {
  if (role === 'service') return '业务服务'
  if (role === 'library') return '库模块'
  if (role === 'aggregator') return '聚合模块'
  if (role === 'monorepo') return '应用根目录'
  if (role === 'broken') return '配置异常'
  return null
}
