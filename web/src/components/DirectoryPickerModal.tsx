import {
  ArrowUp,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderCode,
  Home,
  Search,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'

interface DirectoryListing {
  path: string
  home: string
  parent: string | null
  breadcrumbs: Array<{ label: string; path: string }>
  entries: Array<{ name: string; path: string; markers: string[] }>
}

interface DirectoryPickerModalProps {
  open: boolean
  initialPath?: string
  existingRoots: readonly string[]
  busy: boolean
  onClose: () => void
  onSelect: (path: string) => Promise<void>
}

export function DirectoryPickerModal({
  open,
  initialPath,
  existingRoots,
  busy,
  onClose,
  onSelect,
}: DirectoryPickerModalProps) {
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [pathInput, setPathInput] = useState('')
  const [filter, setFilter] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const existingSet = useMemo(() => new Set(existingRoots), [existingRoots])

  const navigate = useCallback(
    async (targetPath?: string, hiddenOverride?: boolean) => {
      setLoading(true)
      setError(null)
      try {
        const res = await api.listDirectories(targetPath, hiddenOverride ?? showHidden)
        setListing(res)
        setPathInput(res.path)
        setFilter('')
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [showHidden],
  )

  useEffect(() => {
    if (!open) return
    void navigate(initialPath || undefined, false)
    setShowHidden(false)
  }, [open, initialPath])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const filteredEntries = useMemo(() => {
    const entries = listing?.entries ?? []
    const q = filter.trim().toLowerCase()
    if (!q) return entries
    return entries.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q)
        || entry.markers.some((m) => m.toLowerCase().includes(q)),
    )
  }, [listing, filter])

  if (!open) return null

  const currentPath = listing?.path ?? pathInput.trim()
  const alreadyAdded = currentPath.length > 0 && existingSet.has(currentPath)

  const handlePathJump = (e: React.FormEvent) => {
    e.preventDefault()
    if (!pathInput.trim()) return
    void navigate(pathInput.trim())
  }

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        {/* 头部 */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-4 py-3.5 sm:px-5 dark:border-zinc-800">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">选择工作区目录</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
              点击文件夹逐层进入，或直接输入路径回车跳转；识别到 Maven / Gradle / 前端工程会自动标注。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 路径栏 + 快捷按钮 */}
        <div className="space-y-2 border-b border-zinc-200 bg-zinc-50/70 px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950/60">
          <form onSubmit={handlePathJump} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
            <button
              type="button"
              onClick={() => void navigate(listing?.home)}
              title="回到主目录 (~)"
              className="rounded-lg border border-zinc-200 bg-white p-2 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <Home className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={!listing?.parent || loading}
              onClick={() => listing?.parent && void navigate(listing.parent)}
              title="返回上一级目录"
              className="rounded-lg border border-zinc-200 bg-white p-2 text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <input
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              placeholder="/Users/you/workspace"
              className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
            <button
              type="submit"
              disabled={loading || !pathInput.trim()}
              className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              跳转
            </button>
            <button
              type="button"
              onClick={() => {
                const next = !showHidden
                setShowHidden(next)
                void navigate(listing?.path, next)
              }}
              title={showHidden ? '隐藏以 . 开头的目录' : '显示隐藏目录'}
              className={`rounded-lg border p-2 transition ${
                showHidden
                  ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-600 dark:text-indigo-400'
                  : 'border-zinc-200 bg-white text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800'
              }`}
            >
              {showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            </button>
          </form>

          {/* 可点击面包屑导航 + 当前层筛选 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 text-xs">
              {(listing?.breadcrumbs ?? []).map((crumb, idx, arr) => {
                const isLast = idx === arr.length - 1
                return (
                  <div key={crumb.path} className="flex items-center">
                    {idx > 0 ? <ChevronRight className="mx-0.5 h-3 w-3 text-zinc-400" /> : null}
                    <button
                      type="button"
                      onClick={() => void navigate(crumb.path)}
                      className={`max-w-[160px] truncate rounded px-1.5 py-0.5 font-mono-code transition ${
                        isLast
                          ? 'bg-indigo-500/12 font-semibold text-indigo-700 dark:text-indigo-300'
                          : 'text-zinc-600 hover:bg-zinc-200/70 dark:text-zinc-400 dark:hover:bg-zinc-800'
                      }`}
                      title={crumb.path}
                    >
                      {crumb.label}
                    </button>
                  </div>
                )
              })}
            </div>

            <div className="flex w-full items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 py-1 sm:w-44 dark:border-zinc-700 dark:bg-zinc-900">
              <Search className="h-3 w-3 text-zinc-400" />
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="筛选当前目录…"
                className="w-full bg-transparent text-[11px] outline-none placeholder:text-zinc-400"
              />
            </div>
          </div>
        </div>

        {/* 子目录列表 */}
        <div className="min-h-[260px] flex-1 overflow-y-auto p-2">
          {error ? (
            <div className="m-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-600 dark:text-rose-400">
              {error}
            </div>
          ) : loading && listing === null ? (
            <div className="py-16 text-center text-xs text-zinc-500">正在读取目录…</div>
          ) : filteredEntries.length === 0 ? (
            <div className="py-16 text-center text-xs text-zinc-500">
              {listing?.entries.length === 0 ? '该目录下没有子文件夹，可直接点击右下角添加当前目录' : '没有匹配的文件夹'}
            </div>
          ) : (
            <div className="space-y-0.5">
              {filteredEntries.map((entry) => {
                const isProject = entry.markers.length > 0
                const isAdded = existingSet.has(entry.path)
                return (
                  <div
                    key={entry.path}
                    role="button"
                    tabIndex={0}
                    onClick={() => void navigate(entry.path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        void navigate(entry.path)
                      }
                    }}
                    className="group flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      {isProject ? (
                        <FolderCode className="h-4 w-4 shrink-0 text-indigo-500" />
                      ) : (
                        <Folder className="h-4 w-4 shrink-0 text-amber-500/80 dark:text-amber-400/80" />
                      )}
                      <span className="truncate font-medium text-zinc-800 dark:text-zinc-200">
                        {entry.name}
                      </span>
                      {entry.markers.map((m) => (
                        <span
                          key={m}
                          className="shrink-0 rounded bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300"
                        >
                          {m}
                        </span>
                      ))}
                      {isAdded ? (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                          <Check className="h-2.5 w-2.5" /> 已添加
                        </span>
                      ) : null}
                    </div>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation()
                        void onSelect(entry.path)
                      }}
                      className="shrink-0 cursor-pointer rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-700 opacity-0 transition hover:bg-indigo-600 hover:text-white group-hover:opacity-100 dark:text-indigo-300"
                    >
                      选择此目录
                    </button>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400 group-hover:text-zinc-700 dark:group-hover:text-zinc-200" />
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* 底部确认栏 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-200 bg-zinc-50/70 px-5 py-3 dark:border-zinc-800 dark:bg-zinc-950/60">
          <div className="min-w-0 flex-1">
            <div className="text-[10px] text-zinc-400">当前浏览目录</div>
            <div className="truncate font-mono-code text-xs text-zinc-700 dark:text-zinc-200" title={currentPath}>
              {currentPath || '—'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!currentPath || busy || loading}
              onClick={() => void onSelect(currentPath)}
              className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {busy ? '添加中…' : alreadyAdded ? '切换到当前目录' : '添加当前目录'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
