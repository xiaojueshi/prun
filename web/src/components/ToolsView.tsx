import { CloudDownload, FolderGit2, Globe, RefreshCw, Trash2, Wrench } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { MiseOverview, MiseToolEntry, ProjectDescriptor } from '../types'

interface ToolsViewProps {
  workspaceRoot: string | null
  projects: ProjectDescriptor[]
  initialDir?: string | null
  onNotify: (msg: string, tone?: 'success' | 'error') => void
  onChanged: () => void
}

export function ToolsView({
  workspaceRoot,
  projects,
  initialDir,
  onNotify,
  onChanged,
}: ToolsViewProps) {
  const [scope, setScope] = useState<'global' | 'project'>('global')
  const [targetDir, setTargetDir] = useState<string>(initialDir ?? workspaceRoot ?? '')
  const [overview, setOverview] = useState<MiseOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyTool, setBusyTool] = useState<string | null>(null)

  useEffect(() => {
    if (initialDir) setTargetDir(initialDir)
    else if (workspaceRoot && !targetDir) setTargetDir(workspaceRoot)
  }, [initialDir, workspaceRoot])

  const load = async (refresh = false) => {
    if (!targetDir) return
    setLoading(true)
    try {
      const data = await api.getMiseTools(targetDir, refresh)
      setOverview(data)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(false)
  }, [targetDir])

  const handleUse = async (tool: string, version: string) => {
    if (!targetDir) return
    setBusyTool(tool)
    try {
      const res = await api.useMiseVersion(targetDir, tool, version, scope)
      setOverview(res.tools)
      onNotify(
        scope === 'global'
          ? `已将全局 ${tool} 切换为 ${version}`
          : `已写入 ${targetDir}/mise.toml：${tool}@${version}`,
        'success',
      )
      onChanged()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyTool(null)
    }
  }

  const handleUnuse = async (tool: string) => {
    if (!targetDir) return
    setBusyTool(tool)
    try {
      const res = await api.unuseMiseVersion(targetDir, tool)
      setOverview(res.tools)
      onNotify(`已取消 ${tool} 在当前目录的覆盖，恢复继承全局配置`, 'success')
      onChanged()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusyTool(null)
    }
  }

  const dirOptions = workspaceRoot
    ? [
        { label: `工作区根目录 (${workspaceRoot})`, value: workspaceRoot },
        ...projects
          .filter((p) => p.path !== workspaceRoot)
          .map((p) => ({ label: `子项目 · ${p.name} (${p.relPath})`, value: p.path })),
      ]
    : []

  if (!targetDir) {
    return (
      <div className="rounded-xl border border-dashed border-zinc-200 py-14 text-center text-sm text-zinc-500 dark:border-zinc-800">
        请先在左侧添加一个工作区，即可查看并管理全局与项目级 mise 工具链。
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/70">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
            <Wrench className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">mise 工具链管理</h2>
            <p className="text-xs text-zinc-500">
              {overview?.available ? `mise ${overview.version ?? ''}` : '正在检测 mise…'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-700 dark:bg-zinc-950">
            <button
              onClick={() => setScope('global')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium ${
                scope === 'global'
                  ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <Globe className="h-3.5 w-3.5" /> 全局配置
            </button>
            <button
              onClick={() => setScope('project')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium ${
                scope === 'project'
                  ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              <FolderGit2 className="h-3.5 w-3.5" /> 项目 / 子目录配置
            </button>
          </div>
          <button
            onClick={() => void load(true)}
            disabled={loading}
            className="rounded-lg border border-zinc-200 p-2 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            title="强制刷新"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 项目配置作用域说明 + 多微服务子目录切换器 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-500/25 bg-indigo-500/5 px-4 py-3 text-xs text-zinc-700 dark:text-zinc-300">
        <div className="min-w-0 flex-1">
          {scope === 'global'
            ? '当前编辑全局 ~/.config/mise/config.toml，对所有项目生效；项目/子目录配置可覆盖全局。'
            : '当前编辑所选目录的 mise.toml（支持为单个微服务模块独立锁定 JDK/Node 版本）。'}
        </div>
        {scope === 'project' && dirOptions.length > 0 ? (
          <select
            value={targetDir}
            onChange={(e) => setTargetDir(e.target.value)}
            className="w-full max-w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs outline-none focus:border-indigo-500 sm:w-auto sm:max-w-md dark:border-zinc-700 dark:bg-zinc-900"
          >
            {dirOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ) : null}
      </div>

      {overview === null || loading ? (
        <div className="py-12 text-center text-xs text-zinc-500">正在读取 mise 工具链…</div>
      ) : !overview.available ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-center text-sm text-amber-700 dark:text-amber-300">
          未检测到 mise：{overview.error ?? '请先安装 mise 后刷新页面'}
        </div>
      ) : overview.tools.length === 0 ? (
        <div className="rounded-xl border border-zinc-200 bg-white py-12 text-center text-xs text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900/50">
          当前目录未发现已安装或配置的 mise 工具。
        </div>
      ) : (
        <div className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-white dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-900/70">
          {overview.tools.map((tool) => (
            <ToolItemRow
              key={`${tool.name}:${scope}:${targetDir}`}
              tool={tool}
              scope={scope}
              dir={targetDir}
              busy={busyTool === tool.name}
              onUse={(v) => void handleUse(tool.name, v)}
              onUnuse={() => void handleUnuse(tool.name)}
              onNotify={onNotify}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function ToolItemRow({
  tool,
  scope,
  dir,
  busy,
  onUse,
  onUnuse,
  onNotify,
}: {
  tool: MiseToolEntry
  scope: 'global' | 'project'
  dir: string
  busy: boolean
  onUse: (version: string) => void
  onUnuse: () => void
  onNotify: (msg: string, tone?: 'success' | 'error') => void
}) {
  const installed = tool.versions.filter((v) => v.installed).map((v) => v.version)
  const activeInScope = scope === 'global' ? tool.global.active : tool.project.active
  const [selected, setSelected] = useState(activeInScope ?? tool.global.active ?? installed[0] ?? '')
  const [remote, setRemote] = useState<string[]>([])
  const [fetching, setFetching] = useState(false)
  const [confirming, setConfirming] = useState<'use' | 'unuse' | null>(null)

  useEffect(() => {
    setSelected(activeInScope ?? tool.global.active ?? installed[0] ?? '')
  }, [activeInScope, tool.global.active])

  useEffect(() => {
    if (confirming === null) return
    const t = setTimeout(() => setConfirming(null), 4000)
    return () => clearTimeout(t)
  }, [confirming])

  const options = [...new Set([...installed, ...remote, ...(activeInScope ? [activeInScope] : [])])]

  const fetchRemote = async () => {
    setFetching(true)
    try {
      const res = await api.getMiseRemoteVersions(dir, tool.name)
      if (res.error) onNotify(res.error, 'error')
      else {
        setRemote(res.versions)
        onNotify(`已拉取 ${tool.name} 的 ${res.versions.length} 个远程版本`, 'success')
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setFetching(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{tool.name}</span>
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono-code text-[11px] text-zinc-500 dark:bg-zinc-800">
            {tool.command}
          </span>
          {activeInScope ? (
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
              {scope === 'global' ? `当前 ${activeInScope}` : `覆盖为 ${activeInScope}`}
            </span>
          ) : (
            <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-500 dark:bg-zinc-800">
              {scope === 'global' ? '未启用' : `继承全局 ${tool.global.active ?? '—'}`}
            </span>
          )}
          {scope === 'global' && tool.effectiveScope === 'project' ? (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">
              已被项目覆盖 ({tool.effective})
            </span>
          ) : null}
        </div>
        <div className="break-all text-[11px] text-zinc-500">
          已安装 {installed.length} 个版本 · 生效版本 {tool.effective ?? '—'}
          {scope === 'global' && tool.global.source ? ` · ${tool.global.source}` : ''}
          {scope === 'project' && tool.project.source ? ` · ${tool.project.source}` : ''}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <select
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
          className="min-w-[130px] rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono-code text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
        >
          {options.length === 0 ? <option value="">无已安装版本</option> : null}
          {options.map((v) => (
            <option key={v} value={v}>
              {v}{activeInScope === v ? ' ✓' : ''}
            </option>
          ))}
        </select>

        <button
          disabled={busy || !selected}
          onClick={() => {
            if (confirming === 'use') {
              setConfirming(null)
              onUse(selected)
            } else {
              setConfirming('use')
            }
          }}
          className={`rounded-md px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
            confirming === 'use'
              ? 'bg-amber-600 text-white'
              : 'bg-indigo-600 text-white hover:bg-indigo-500'
          }`}
        >
          {busy ? '切换中…' : confirming === 'use' ? '确认切换？' : scope === 'global' ? '设为全局' : '仅此目录'}
        </button>

        {scope === 'project' && tool.project.active ? (
          <button
            disabled={busy}
            onClick={() => {
              if (confirming === 'unuse') {
                setConfirming(null)
                onUnuse()
              } else {
                setConfirming('unuse')
              }
            }}
            className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {confirming === 'unuse' ? '确认取消？' : '取消覆盖'}
          </button>
        ) : null}

        <button
          disabled={fetching || busy}
          onClick={() => void fetchRemote()}
          className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <CloudDownload className="h-3.5 w-3.5" />
          {fetching ? '拉取中…' : '远程版本'}
        </button>
      </div>
    </div>
  )
}
