import {
  Check,
  CloudDownload,
  Cpu,
  FolderGit2,
  FolderOpen,
  Globe,
  Plus,
  RefreshCw,
  Star,
  Trash2,
  Wrench,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type {
  MiseOverview,
  MiseToolEntry,
  ProjectDescriptor,
  RuntimeEntry,
  RuntimeOverview,
  RuntimeToolId,
} from '../types'
import { DirectoryPickerModal } from './DirectoryPickerModal'

interface ToolsViewProps {
  workspaceRoot: string | null
  projects: ProjectDescriptor[]
  initialDir?: string | null
  onNotify: (msg: string, tone?: 'success' | 'error') => void
  onChanged: () => void
}

const TOOL_LABELS: Record<RuntimeToolId, string> = {
  java: 'Java (JDK)',
  maven: 'Maven',
  gradle: 'Gradle',
  node: 'Node.js',
  bun: 'Bun',
  pnpm: 'pnpm',
}

const SOURCE_BADGES: Record<string, { text: string; cls: string }> = {
  custom: { text: '自定义路径', cls: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300' },
  system: { text: '系统安装', cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  sdkman: { text: 'sdkman', cls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  nvm: { text: 'nvm', cls: 'bg-teal-500/15 text-teal-700 dark:text-teal-300' },
  fnm: { text: 'fnm', cls: 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300' },
  volta: { text: 'volta', cls: 'bg-violet-500/15 text-violet-700 dark:text-violet-300' },
  jenv: { text: 'jenv', cls: 'bg-blue-500/15 text-blue-700 dark:text-blue-300' },
  asdf: { text: 'asdf', cls: 'bg-purple-500/15 text-purple-700 dark:text-purple-300' },
  mise: { text: 'mise', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
}

export function ToolsView({
  workspaceRoot,
  projects,
  initialDir,
  onNotify,
  onChanged,
}: ToolsViewProps) {
  const [activeTab, setActiveTab] = useState<'runtimes' | 'mise'>('runtimes')

  // 主视图：全来源运行环境 & 自定义路径管理（与 mise 解耦，无 mise 也完整可用）
  const [runtimes, setRuntimes] = useState<RuntimeOverview | null>(null)
  const [loadingRuntimes, setLoadingRuntimes] = useState(false)
  const [addingCustom, setAddingCustom] = useState(false)
  const [customTool, setCustomTool] = useState<RuntimeToolId>('java')
  const [customPath, setCustomPath] = useState('')
  const [customLabel, setCustomLabel] = useState('')
  const [pickingDir, setPickingDir] = useState(false)
  const [savingCustom, setSavingCustom] = useState(false)

  // 可选增强视图：mise 远程下载与 mise.toml 配置管理
  const [scope, setScope] = useState<'global' | 'project'>('global')
  const [targetDir, setTargetDir] = useState<string>(initialDir ?? workspaceRoot ?? '')
  const [miseOverview, setMiseOverview] = useState<MiseOverview | null>(null)
  const [loadingMise, setLoadingMise] = useState(false)
  const [busyTool, setBusyTool] = useState<string | null>(null)

  useEffect(() => {
    if (initialDir) setTargetDir(initialDir)
    else if (workspaceRoot && !targetDir) setTargetDir(workspaceRoot)
  }, [initialDir, workspaceRoot])

  const loadRuntimes = async (refresh = false) => {
    setLoadingRuntimes(true)
    try {
      const data = await api.getRuntimes(refresh)
      setRuntimes(data)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setLoadingRuntimes(false)
    }
  }

  const loadMise = async (refresh = false) => {
    if (!targetDir) return
    setLoadingMise(true)
    try {
      const data = await api.getMiseTools(targetDir, refresh)
      setMiseOverview(data)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setLoadingMise(false)
    }
  }

  useEffect(() => {
    void loadRuntimes(false)
  }, [])

  useEffect(() => {
    if (activeTab === 'mise' && targetDir) {
      void loadMise(false)
    }
  }, [activeTab, targetDir])

  const handleAddCustom = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!customPath.trim()) {
      onNotify('请输入或选择本地运行环境安装目录', 'error')
      return
    }
    setSavingCustom(true)
    try {
      const res = await api.addCustomRuntime({
        tool: customTool,
        path: customPath.trim(),
        label: customLabel.trim() || undefined,
      })
      setRuntimes(res.overview)
      setCustomPath('')
      setCustomLabel('')
      setAddingCustom(false)
      onNotify(`已登记 ${res.record.tool} (${res.record.version}) -> ${res.record.homePath}`, 'success')
      onChanged()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSavingCustom(false)
    }
  }

  const handleRemoveCustom = async (id: string) => {
    try {
      const res = await api.removeCustomRuntime(id)
      setRuntimes(res.overview)
      onNotify('已删除自定义运行环境记录', 'success')
      onChanged()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleSetDefault = async (tool: RuntimeToolId, spec: string | null) => {
    try {
      const res = await api.setPrunDefaultRuntime(tool, spec)
      setRuntimes(res.overview)
      onNotify(
        spec === null ? `已清除 ${tool} 的 prun 全局默认` : `已将 prun 全局默认 ${tool} 设为 ${spec}`,
        'success',
      )
      onChanged()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleMiseUse = async (tool: string, version: string) => {
    if (!targetDir) return
    setBusyTool(tool)
    try {
      const res = await api.useMiseVersion(targetDir, tool, version, scope)
      setMiseOverview(res.tools)
      void loadRuntimes(true)
      onNotify(
        scope === 'global'
          ? `已将 mise 全局 ${tool} 切换为 ${version}`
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

  const handleMiseUnuse = async (tool: string) => {
    if (!targetDir) return
    setBusyTool(tool)
    try {
      const res = await api.unuseMiseVersion(targetDir, tool)
      setMiseOverview(res.tools)
      void loadRuntimes(true)
      onNotify(`已取消 ${tool} 在当前目录的 mise 覆盖`, 'success')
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

  return (
    <div className="space-y-4">
      {/* 顶栏与双视图切换 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/70">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-600 dark:text-indigo-400">
            <Cpu className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">运行环境管理</h2>
            <p className="text-xs text-zinc-500">
              统一管理手动登记路径、本机已装运行时与可选 mise（自定义路径优先级最高，绝不修改本机 mise.toml）
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-700 dark:bg-zinc-950">
            <button
              onClick={() => setActiveTab('runtimes')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium ${
                activeTab === 'runtimes'
                  ? 'bg-indigo-600 text-white'
                  : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
              }`}
            >
              <Cpu className="h-3.5 w-3.5" /> 运行环境与自定义路径
            </button>
            <button
              onClick={() => setActiveTab('mise')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium ${
                activeTab === 'mise'
                  ? 'bg-amber-600 text-white'
                  : 'text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
              }`}
            >
              <Wrench className="h-3.5 w-3.5" /> mise 远程下载与配置
              {runtimes?.miseAvailable ? (
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              ) : null}
            </button>
          </div>

          {activeTab === 'runtimes' ? (
            <>
              <button
                onClick={() => setAddingCustom((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                <Plus className="h-3.5 w-3.5" /> 添加自定义路径
              </button>
              <button
                onClick={() => void loadRuntimes(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingRuntimes ? 'animate-spin' : ''}`} />
                重新扫描
              </button>
            </>
          ) : (
            <button
              onClick={() => void loadMise(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingMise ? 'animate-spin' : ''}`} />
              刷新
            </button>
          )}
        </div>
      </div>

      {activeTab === 'runtimes' ? (
        <>
          {/* 添加自定义运行环境路径面板 */}
          {addingCustom ? (
            <form
              onSubmit={(e) => void handleAddCustom(e)}
              className="space-y-3 rounded-xl border border-indigo-500/35 bg-white p-4 shadow-sm dark:bg-zinc-900/80"
            >
              <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                登记本地运行环境目录（保存时自动校验可执行文件并识别真实版本号）
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                <label className="space-y-1 sm:col-span-3">
                  <span className="text-[11px] text-zinc-500">工具类型</span>
                  <select
                    value={customTool}
                    onChange={(e) => setCustomTool(e.target.value as RuntimeToolId)}
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    {(Object.entries(TOOL_LABELS) as Array<[RuntimeToolId, string]>).map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1 sm:col-span-3">
                  <span className="text-[11px] text-zinc-500">别名（可选）</span>
                  <input
                    value={customLabel}
                    onChange={(e) => setCustomLabel(e.target.value)}
                    placeholder="如 company-jdk8"
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
                  />
                </label>
                <label className="space-y-1 sm:col-span-6">
                  <span className="text-[11px] text-zinc-500">安装目录路径（根目录或 bin 目录，macOS 支持选 .jdk）</span>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={customPath}
                      onChange={(e) => setCustomPath(e.target.value)}
                      placeholder="/Library/Java/JavaVirtualMachines/temurin-8.jdk/Contents/Home"
                      className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-mono-code text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
                    />
                    <button
                      type="button"
                      onClick={() => setPickingDir(true)}
                      title="浏览目录"
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      <FolderOpen className="h-3.5 w-3.5" /> 浏览
                    </button>
                  </div>
                </label>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAddingCustom(false)}
                  className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={savingCustom}
                  className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {savingCustom ? '探测并保存中…' : '校验并保存'}
                </button>
              </div>
            </form>
          ) : null}

          {/* 说明横幅：解析与冲突消解规则 */}
          <div className="rounded-xl border border-zinc-200 bg-zinc-50/80 px-4 py-2.5 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/50 dark:text-zinc-400">
            生效优先级：<strong className="text-zinc-800 dark:text-zinc-200">系统 / mise.toml</strong> &lt;{' '}
            <strong className="text-zinc-800 dark:text-zinc-200">prun 全局默认</strong> &lt;{' '}
            <strong className="text-zinc-800 dark:text-zinc-200">工作区默认</strong> &lt;{' '}
            <strong className="text-zinc-800 dark:text-zinc-200">单项目覆盖</strong>。
            当使用自定义或系统路径时，prun 会强制前置其 <code className="font-mono-code">bin</code> 到{' '}
            <code className="font-mono-code">PATH</code> 最顶端并覆写{' '}
            <code className="font-mono-code">JAVA_HOME</code>，与 <code className="font-mono-code">mise</code> 互不冲突、可自由混用。
          </div>

          {/* 6 大工具全来源卡片 */}
          {runtimes === null ? (
            <div className="py-12 text-center text-xs text-zinc-500">正在扫描本机运行环境…</div>
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {runtimes.supportedTools.map((toolId) => {
                const list = runtimes.tools[toolId] ?? []
                const defaultSpec = runtimes.defaults[toolId] ?? null
                return (
                  <div
                    key={toolId}
                    className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/70"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                          {TOOL_LABELS[toolId]}
                        </span>
                        <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-mono-code text-[10px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                          {list.length} 个可用
                        </span>
                      </div>
                      {defaultSpec ? (
                        <div className="flex items-center gap-1.5">
                          <span className="rounded bg-indigo-500/12 px-2 py-0.5 font-mono-code text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                            prun 默认: {defaultSpec}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleSetDefault(toolId, null)}
                            title="清除 prun 全局默认"
                            className="rounded p-1 text-zinc-400 hover:bg-rose-500/10 hover:text-rose-500"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] text-zinc-400">跟随系统 / mise</span>
                      )}
                    </div>

                    {list.length === 0 ? (
                      <div className="mt-3 rounded-lg border border-dashed border-zinc-200 px-3 py-4 text-center text-[11px] text-zinc-400 dark:border-zinc-800">
                        未自动发现本机 {TOOL_LABELS[toolId]}，可点击右上角「添加自定义路径」手动登记。
                      </div>
                    ) : (
                      <div className="mt-3 divide-y divide-zinc-100 dark:divide-zinc-800/80">
                        {list.map((entry: RuntimeEntry) => {
                          const badge = SOURCE_BADGES[entry.source] ?? {
                            text: entry.source,
                            cls: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400',
                          }
                          const specValue = entry.source === 'custom' ? entry.id : entry.version
                          const isDefault = defaultSpec === specValue || defaultSpec === entry.id
                          return (
                            <div key={entry.id} className="flex items-center gap-2 py-2 first:pt-0 last:pb-0">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono-code text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                                    {entry.version}
                                  </span>
                                  {entry.label !== entry.version ? (
                                    <span className="text-[11px] text-zinc-500">({entry.label})</span>
                                  ) : null}
                                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}>
                                    {badge.text}
                                  </span>
                                </div>
                                <div
                                  className="mt-0.5 truncate font-mono-code text-[10px] text-zinc-400"
                                  title={entry.homePath}
                                >
                                  {entry.homePath}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void handleSetDefault(toolId, isDefault ? null : specValue)}
                                  title={isDefault ? '取消 prun 全局默认' : '设为 prun 全局默认（不修改 mise.toml）'}
                                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-medium transition ${
                                    isDefault
                                      ? 'border-indigo-500/40 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
                                      : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800'
                                  }`}
                                >
                                  {isDefault ? <Check className="h-3 w-3" /> : <Star className="h-3 w-3" />}
                                  {isDefault ? '已默认' : '设默认'}
                                </button>
                                {entry.source === 'custom' ? (
                                  <button
                                    type="button"
                                    onClick={() => void handleRemoveCustom(entry.id)}
                                    title="移除自定义路径"
                                    className="rounded p-1 text-zinc-400 hover:bg-rose-500/10 hover:text-rose-500"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          <DirectoryPickerModal
            open={pickingDir}
            initialPath={customPath || undefined}
            existingRoots={[]}
            busy={false}
            onClose={() => setPickingDir(false)}
            onSelect={async (selected) => {
              setCustomPath(selected)
              setPickingDir(false)
            }}
          />
        </>
      ) : (
        /* 可选增强视图：mise 远程下载与 mise.toml 管理 */
        <div className="space-y-3">
          {!targetDir ? (
            <div className="rounded-xl border border-dashed border-zinc-200 py-10 text-center text-xs text-zinc-500 dark:border-zinc-800">
              请先在左侧添加一个工作区，再查看目录级 mise 配置。
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200 bg-white px-4 py-3 text-xs dark:border-zinc-800 dark:bg-zinc-900/70">
                <span className="text-zinc-500">
                  {miseOverview?.available
                    ? `已连接 mise ${miseOverview.version ?? ''}（仅在需要在线下载新版本或修改 mise.toml 时使用）`
                    : '本机未检测到 mise（无需 mise 也可切回左侧「运行环境与自定义路径」自由管理 JDK / Node）'}
                </span>
                <div className="inline-flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-700 dark:bg-zinc-950">
                  <button
                    onClick={() => setScope('global')}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                      scope === 'global'
                        ? 'bg-indigo-600 text-white'
                        : 'text-zinc-600 dark:text-zinc-400'
                    }`}
                  >
                    <Globe className="h-3.5 w-3.5" /> mise 全局
                  </button>
                  <button
                    onClick={() => setScope('project')}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
                      scope === 'project'
                        ? 'bg-indigo-600 text-white'
                        : 'text-zinc-600 dark:text-zinc-400'
                    }`}
                  >
                    <FolderGit2 className="h-3.5 w-3.5" /> 目录 mise.toml
                  </button>
                </div>
              </div>

              {scope === 'project' && dirOptions.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 bg-white px-4 py-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900/70">
                  <span className="text-zinc-500">目标目录：</span>
                  <select
                    value={targetDir}
                    onChange={(e) => setTargetDir(e.target.value)}
                    className="min-w-[240px] flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 font-mono-code text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    {dirOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              {miseOverview && !miseOverview.available ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-6 text-center text-sm text-amber-700 dark:text-amber-300">
                  未检测到本机 `mise`（{miseOverview.error ?? 'PATH 中找不到 mise'}）。
                  你可以直接使用「运行环境与自定义路径」登记本地 JDK / Node 目录，或访问{' '}
                  <code className="font-mono-code">https://mise.jdx.dev</code> 安装 mise 以启用在线下载。
                </div>
              ) : miseOverview === null ? (
                <div className="py-12 text-center text-xs text-zinc-500">正在加载 mise 工具链…</div>
              ) : (
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  {miseOverview.tools.map((tool) => (
                    <MiseToolCard
                      key={tool.name}
                      tool={tool}
                      dir={targetDir}
                      scope={scope}
                      busy={busyTool === tool.name}
                      onUse={(ver) => void handleMiseUse(tool.name, ver)}
                      onUnuse={() => void handleMiseUnuse(tool.name)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function MiseToolCard({
  tool,
  dir,
  scope,
  busy,
  onUse,
  onUnuse,
}: {
  tool: MiseToolEntry
  dir: string
  scope: 'global' | 'project'
  busy: boolean
  onUse: (version: string) => void
  onUnuse: () => void
}) {
  const [selected, setSelected] = useState('')
  const [remote, setRemote] = useState<string[] | null>(null)
  const [loadingRemote, setLoadingRemote] = useState(false)

  const installedVersions = tool.versions.filter((v) => v.installed).map((v) => v.version)
  const activeInScope = scope === 'global' ? tool.global.active : tool.project.active

  const loadRemote = async () => {
    setLoadingRemote(true)
    try {
      const res = await api.getMiseRemoteVersions(dir, tool.name)
      setRemote(res.versions)
    } finally {
      setLoadingRemote(false)
    }
  }

  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900/70">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{tool.name}</span>
            {tool.effective ? (
              <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono-code text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                生效：{tool.effective}
              </span>
            ) : (
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-500 dark:bg-zinc-800">
                未激活
              </span>
            )}
          </div>
          <div className="mt-1 space-y-0.5 text-[11px] text-zinc-500">
            <div>全局：{tool.global.active ?? '—'}</div>
            <div>项目目录：{tool.project.active ? `${tool.project.active}（已覆盖）` : '继承全局'}</div>
          </div>
        </div>
        {scope === 'project' && tool.project.active ? (
          <button
            disabled={busy}
            onClick={onUnuse}
            title="取消项目目录覆盖，恢复继承全局"
            className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 px-2 py-1 text-[11px] text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
          >
            <Trash2 className="h-3 w-3" /> 取消覆盖
          </button>
        ) : null}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {installedVersions.map((ver) => (
          <button
            key={ver}
            disabled={busy}
            onClick={() => onUse(ver)}
            className={`rounded-md border px-2 py-0.5 font-mono-code text-[11px] transition ${
              activeInScope === ver
                ? 'border-indigo-500 bg-indigo-600 text-white'
                : 'border-zinc-200 bg-zinc-50 text-zinc-700 hover:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300'
            }`}
          >
            {ver}
          </button>
        ))}
      </div>

      <div className="mt-3 flex items-center gap-1.5 border-t border-zinc-100 pt-2.5 dark:border-zinc-800/80">
        {remote === null ? (
          <button
            disabled={loadingRemote || busy}
            onClick={() => void loadRemote()}
            className="inline-flex items-center gap-1 text-[11px] text-indigo-600 hover:underline dark:text-indigo-400"
          >
            <CloudDownload className="h-3.5 w-3.5" />
            {loadingRemote ? '正在拉取远程版本列表…' : '安装其他版本…'}
          </button>
        ) : (
          <>
            <select
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
              className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 font-mono-code text-xs outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950"
            >
              <option value="">选择要安装并切换的版本…</option>
              {remote.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
            <button
              disabled={!selected || busy}
              onClick={() => {
                onUse(selected)
                setSelected('')
              }}
              className="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {busy ? '切换中…' : '安装并切换'}
            </button>
          </>
        )}
      </div>
    </div>
  )
}
