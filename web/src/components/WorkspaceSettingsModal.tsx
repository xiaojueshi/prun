import {
  ClipboardPaste,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  GitFork,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type {
  FullStateSnapshot,
  MavenRunMode,
  PackageManagerId,
  RuntimeEntry,
  RuntimeOverview,
  RuntimeToolId,
  WorkspaceLaunchStrategy,
} from '../types'

interface EnvRow {
  id: number
  key: string
  value: string
}

const SENSITIVE_KEY_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH)/i

const RUNTIME_TOOLS: ReadonlyArray<{ id: RuntimeToolId; label: string; placeholder: string }> = [
  { id: 'java', label: 'Java (JDK)', placeholder: '例如：8 / 17 / 21 或本地 JDK 目录路径' },
  { id: 'maven', label: 'Maven', placeholder: '例如：3.9.16 或本地目录路径' },
  { id: 'gradle', label: 'Gradle', placeholder: '例如：8.10 或本地目录路径' },
  { id: 'node', label: 'Node.js', placeholder: '例如：20 / 22 或本地目录路径' },
  { id: 'bun', label: 'Bun', placeholder: '例如：1.4.5 或本地目录路径' },
  { id: 'pnpm', label: 'pnpm', placeholder: '例如：10 / 12 或本地目录路径' },
]

const SOURCE_LABELS: Record<string, string> = {
  custom: '自定义',
  system: '系统',
  sdkman: 'sdkman',
  nvm: 'nvm',
  fnm: 'fnm',
  volta: 'volta',
  jenv: 'jenv',
  asdf: 'asdf',
  mise: 'mise',
}

function parsePastedDotEnv(text: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = []
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) continue
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    } else {
      const commentIdx = val.search(/\s+#/)
      if (commentIdx !== -1) val = val.slice(0, commentIdx).trim()
    }
    entries.push({ key, value: val })
  }
  return entries
}

function isSpecInstalledLocally(entries: readonly RuntimeEntry[], spec: string): boolean {
  const trimmed = spec.trim()
  if (!trimmed) return true
  if (trimmed.startsWith('/') || trimmed.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(trimmed)) return true
  const lower = trimmed.toLowerCase().replace(/^v(?=\d)/, '')
  return entries.some((e) => {
    if (e.id === trimmed) return true
    const v = e.version.toLowerCase().replace(/^v(?=\d)/, '')
    const l = e.label.toLowerCase()
    if (v === lower || l === lower) return true
    if (v.startsWith(`${lower}.`) || v.startsWith(`${lower}_`) || v.startsWith(`${lower}+`) || v.startsWith(`${lower}-`)) return true
    if (lower === '8' && (v.startsWith('1.8.') || v === '1.8')) return true
    return false
  })
}

interface WorkspaceSettingsModalProps {
  workspace: NonNullable<FullStateSnapshot['workspace']>
  saving: boolean
  onClose: () => void
  onSave: (patch: {
    name: string
    pinned: boolean
    scanDepth: number
    defaults: {
      launchFrom: WorkspaceLaunchStrategy | null
      mavenRunMode: MavenRunMode | null
      jvmArgs: string | null
      includeProvidedScope: boolean | null
      manager: PackageManagerId | null
      envFile: string | null
      env: Record<string, string> | null
      toolVersions: Record<string, string> | null
    }
  }) => Promise<void>
  onResetAllProjects: () => Promise<void>
  onNotify: (text: string, tone?: 'success' | 'error' | 'info') => void
}

export function WorkspaceSettingsModal({
  workspace,
  saving,
  onClose,
  onSave,
  onResetAllProjects,
  onNotify,
}: WorkspaceSettingsModalProps) {
  const [name, setName] = useState(workspace.name)
  const [scanDepth, setScanDepth] = useState(workspace.depth || 4)
  const [pinned, setPinned] = useState(workspace.pinned)
  const [launchFrom, setLaunchFrom] = useState<WorkspaceLaunchStrategy>(workspace.defaults?.launchFrom ?? 'auto')
  const [mavenRunMode, setMavenRunMode] = useState<MavenRunMode>(workspace.defaults?.mavenRunMode ?? 'direct')
  const [jvmArgs, setJvmArgs] = useState(workspace.defaults?.jvmArgs ?? '')
  const [includeProvidedScope, setIncludeProvidedScope] = useState(workspace.defaults?.includeProvidedScope === true)
  const [manager, setManager] = useState<string>(workspace.defaults?.manager ?? '')
  const [envFile, setEnvFile] = useState(workspace.defaults?.envFile ?? '')
  const [toolVersions, setToolVersions] = useState<Record<string, string>>(() => ({
    ...(workspace.defaults?.toolVersions ?? {}),
  }))
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    Object.entries(workspace.defaults?.env ?? {}).map(([key, value], idx) => ({ id: idx + 1, key, value })),
  )
  const [revealedIds, setRevealedIds] = useState<Set<number>>(() => new Set())
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [nextRowId, setNextRowId] = useState(() => Object.keys(workspace.defaults?.env ?? {}).length + 10)
  const [confirmResetProjects, setConfirmResetProjects] = useState(false)
  const [runtimes, setRuntimes] = useState<RuntimeOverview | null>(null)
  const [installingTool, setInstallingTool] = useState<string | null>(null)

  useEffect(() => {
    void api.getRuntimes().then(setRuntimes).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (!confirmResetProjects) return
    const t = setTimeout(() => setConfirmResetProjects(false), 4000)
    return () => clearTimeout(t)
  }, [confirmResetProjects])

  const addEnvRow = () => {
    const id = nextRowId
    setNextRowId((n) => n + 1)
    setEnvRows((prev) => [...prev, { id, key: '', value: '' }])
  }

  const updateEnvRow = (id: number, field: 'key' | 'value', nextVal: string) => {
    setEnvRows((prev) => prev.map((row) => (row.id === id ? { ...row, [field]: nextVal } : row)))
  }

  const removeEnvRow = (id: number) => {
    setEnvRows((prev) => prev.filter((row) => row.id !== id))
  }

  const toggleReveal = (id: number) => {
    setRevealedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleImportDotEnv = () => {
    const parsed = parsePastedDotEnv(pasteText)
    if (parsed.length === 0) return
    let seq = nextRowId
    setEnvRows((prev) => {
      const byKey = new Map(prev.filter((r) => r.key.trim().length > 0).map((r) => [r.key.trim(), r]))
      for (const item of parsed) {
        const existing = byKey.get(item.key)
        if (existing) byKey.set(item.key, { ...existing, value: item.value })
        else byKey.set(item.key, { id: seq++, key: item.key, value: item.value })
      }
      return [...byKey.values()]
    })
    setNextRowId(seq)
    setPasteText('')
    setPasteOpen(false)
  }

  const handleInstallRuntime = async (tool: RuntimeToolId, version: string) => {
    setInstallingTool(tool)
    try {
      const res = await api.installRuntimeVersion(tool, version)
      setRuntimes(res.overview)
      onNotify(`已通过 mise 安装 ${tool}@${version}`, 'success')
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setInstallingTool(null)
    }
  }

  const handleResetDefaults = () => {
    setScanDepth(4)
    setLaunchFrom('auto')
    setMavenRunMode('direct')
    setJvmArgs('')
    setIncludeProvidedScope(false)
    setManager('')
    setEnvFile('')
    setEnvRows([])
    setToolVersions({})
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const envMap: Record<string, string> = {}
    for (const row of envRows) {
      const k = row.key.trim()
      if (k.length > 0) envMap[k] = row.value
    }
    const cleanVersions: Record<string, string> = {}
    for (const [k, v] of Object.entries(toolVersions)) {
      if (v.trim().length > 0) cleanVersions[k] = v.trim()
    }
    await onSave({
      name: name.trim() || workspace.name,
      pinned,
      scanDepth: Math.max(1, Math.min(8, Math.round(scanDepth) || 4)),
      defaults: {
        launchFrom: launchFrom === 'auto' ? null : launchFrom,
        mavenRunMode: mavenRunMode === 'direct' ? null : mavenRunMode,
        jvmArgs: jvmArgs.trim() || null,
        includeProvidedScope: includeProvidedScope ? true : null,
        manager: manager ? (manager as PackageManagerId) : null,
        envFile: envFile.trim() || null,
        env: Object.keys(envMap).length > 0 ? envMap : null,
        toolVersions: Object.keys(cleanVersions).length > 0 ? cleanVersions : null,
      },
    })
  }

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4 backdrop-blur-[2px]"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-200 px-4 py-3.5 sm:px-5 dark:border-zinc-800">
          <div className="min-w-0 flex-1">
            <h3 className="flex items-center gap-2 truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              <SlidersHorizontal className="h-4 w-4 text-indigo-500" />
              工作区设置 · {workspace.name}
            </h3>
            <p className="mt-0.5 break-all font-mono-code text-[11px] leading-relaxed text-zinc-500">
              {workspace.root}（此处配置的默认项自动向下继承给全部项目，单项目设置仍可独立覆盖）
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

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 text-sm sm:px-5">
          {/* 工作区基础信息 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
            <label className="block space-y-1 sm:col-span-6">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">工作区名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              />
            </label>
            <label className="block space-y-1 sm:col-span-3">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">扫描深度（1–8）</span>
              <input
                type="number"
                min={1}
                max={8}
                value={scanDepth}
                onChange={(e) => setScanDepth(Number(e.target.value) || 4)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              />
            </label>
            <label className="flex cursor-pointer items-center gap-2 pt-5 text-xs text-zinc-700 sm:col-span-3 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-indigo-600"
              />
              <span>侧边栏置顶</span>
            </label>
          </div>

          {/* 默认构建与启动策略 */}
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 sm:grid-cols-2 dark:border-zinc-800 dark:bg-zinc-950/60">
            <label className="block space-y-1.5">
              <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-300">
                <GitFork className="h-3.5 w-3.5 text-indigo-500" />
                Maven 多模块默认启动位置
              </span>
              <select
                value={launchFrom}
                onChange={(e) => setLaunchFrom(e.target.value as WorkspaceLaunchStrategy)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              >
                <option value="auto">自动识别（聚合根含 bootstrap.yaml 时自动切聚合根）</option>
                <option value="aggregator">一律从聚合根启动</option>
                <option value="project">一律从模块自身目录启动</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Maven 默认运行模式</span>
              <select
                value={mavenRunMode}
                onChange={(e) => setMavenRunMode(e.target.value as MavenRunMode)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              >
                <option value="direct">IDEA 直起（零 install，自动加载同仓库兄弟模块）</option>
                <option value="spring-boot">spring-boot:run（传统 Maven 插件）</option>
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">前端默认包管理器</span>
              <select
                value={manager}
                onChange={(e) => setManager(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              >
                <option value="">自动按锁文件推断</option>
                {(['bun', 'pnpm', 'npm', 'yarn'] as const).map((pm) => (
                  <option key={pm} value={pm}>
                    {pm}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">默认 JVM 参数（IDEA 直起）</span>
              <input
                value={jvmArgs}
                onChange={(e) => setJvmArgs(e.target.value)}
                placeholder="例如：-Xmx512m -Xms256m"
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              />
            </label>

            <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-zinc-700 sm:col-span-2 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={includeProvidedScope}
                onChange={(e) => setIncludeProvidedScope(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-indigo-600"
              />
              <span>IDEA 直起默认包含 provided 依赖（类比 IDEA Include dependencies with &quot;Provided&quot; scope）</span>
            </label>
          </div>

          {/* 工作区默认运行依赖版本（解耦 mise：支持自定义条目、本地发现、mise 与直填路径） */}
          <div className="space-y-2.5 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                <Cpu className="h-3.5 w-3.5 text-amber-500" />
                工作区默认运行依赖版本（不修改代码仓库 mise.toml）
              </span>
              <span className="text-[11px] text-zinc-500">
                留空继承 prun 全局/系统默认 · 可选已装版本、输版本号或本地目录路径
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {RUNTIME_TOOLS.map((tool) => {
                const value = toolVersions[tool.id] ?? ''
                const entries = runtimes?.tools[tool.id] ?? []
                const globalDefault = runtimes?.defaults[tool.id]
                const missingLocally = value.trim().length > 0 && !isSpecInstalledLocally(entries, value)
                const datalistId = `ws-rt-${tool.id}`
                return (
                  <div key={tool.id} className="space-y-1 rounded-md border border-zinc-200/80 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900">
                    <div className="flex items-center justify-between gap-1 text-[11px]">
                      <span className="font-medium text-zinc-700 dark:text-zinc-300">{tool.label}</span>
                      {globalDefault ? (
                        <span className="truncate font-mono-code text-[10px] text-zinc-400">
                          全局默认: {globalDefault}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1">
                      <input
                        list={datalistId}
                        value={value}
                        onChange={(e) => setToolVersions((prev) => ({ ...prev, [tool.id]: e.target.value }))}
                        placeholder={tool.placeholder}
                        className="min-w-0 flex-1 rounded border border-zinc-200 bg-zinc-50 px-2 py-1 font-mono-code text-[11px] text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                      />
                      <datalist id={datalistId}>
                        {entries.map((entry) => (
                          <option
                            key={entry.id}
                            value={entry.source === 'custom' ? entry.id : entry.version}
                          >
                            {entry.label} ({entry.version} · {SOURCE_LABELS[entry.source] ?? entry.source})
                          </option>
                        ))}
                      </datalist>
                      {missingLocally && runtimes?.miseAvailable ? (
                        <button
                          type="button"
                          disabled={installingTool === tool.id}
                          onClick={() => void handleInstallRuntime(tool.id, value.trim())}
                          title="通过 mise 提前下载安装该版本"
                          className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/15 px-1.5 py-1 text-[10px] font-medium text-amber-700 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-300"
                        >
                          <Download className="h-3 w-3" />
                          {installingTool === tool.id ? '安装中' : '安装'}
                        </button>
                      ) : null}
                    </div>
                    {missingLocally ? (
                      <p className="text-[10px] text-amber-600 dark:text-amber-400">
                        {runtimes?.miseAvailable
                          ? '本机尚未安装该版本，可点右侧提前安装，或启动服务时自动安装。'
                          : '本机未检测到该版本且未安装 mise，请改选已装版本或填写本地目录路径。'}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </div>

          {/* 工作区共享环境变量 */}
          <div className="space-y-2.5 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                <FileCode2 className="h-3.5 w-3.5 text-indigo-500" />
                工作区共享环境变量（系统 &lt; 工作区 &lt; 单项目）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setPasteOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  <ClipboardPaste className="h-3 w-3" /> 粘贴 .env
                </button>
                <button
                  type="button"
                  onClick={addEnvRow}
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-600 hover:bg-indigo-500/20 dark:text-indigo-400"
                >
                  <Plus className="h-3 w-3" /> 添加变量
                </button>
              </div>
            </div>

            <input
              value={envFile}
              onChange={(e) => setEnvFile(e.target.value)}
              placeholder="可选：工作区共享环境变量文件（如 .env.shared 或绝对路径）"
              className="w-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />

            {pasteOpen ? (
              <div className="space-y-1.5 rounded-md border border-indigo-500/30 bg-white p-2.5 dark:bg-zinc-900">
                <textarea
                  rows={3}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={'粘贴 KEY=VALUE 批量导入\nSPRING_PROFILES_ACTIVE=dev'}
                  className="w-full resize-y rounded border border-zinc-200 bg-zinc-50 p-2 font-mono-code text-[11px] text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPasteOpen(false)}
                    className="rounded px-2 py-1 text-[11px] text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={handleImportDotEnv}
                    className="rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
                  >
                    解析并合并
                  </button>
                </div>
              </div>
            ) : null}

            {envRows.length === 0 ? (
              <p className="text-[11px] text-zinc-400">暂未配置工作区级共享环境变量。</p>
            ) : (
              <div className="space-y-1.5">
                {envRows.map((row) => {
                  const sensitive = SENSITIVE_KEY_RE.test(row.key)
                  const masked = sensitive && !revealedIds.has(row.id)
                  return (
                    <div key={row.id} className="flex items-center gap-1.5">
                      <input
                        value={row.key}
                        onChange={(e) => updateEnvRow(row.id, 'key', e.target.value)}
                        placeholder="变量名"
                        className="w-[38%] min-w-0 rounded-md border border-zinc-200 bg-white px-2 py-1 font-mono-code text-[11px] text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                      />
                      <div className="relative flex min-w-0 flex-1 items-center">
                        <input
                          type={masked ? 'password' : 'text'}
                          value={row.value}
                          onChange={(e) => updateEnvRow(row.id, 'value', e.target.value)}
                          placeholder="值"
                          className="w-full rounded-md border border-zinc-200 bg-white py-1 pr-7 pl-2 font-mono-code text-[11px] text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                        />
                        {sensitive ? (
                          <button
                            type="button"
                            onClick={() => toggleReveal(row.id)}
                            className="absolute right-1.5 rounded p-0.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                          >
                            {masked ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                          </button>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => removeEnvRow(row.id)}
                        className="rounded p-1 text-zinc-400 hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-zinc-200 px-4 py-3 sm:px-5 dark:border-zinc-800">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleResetDefaults}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <RotateCcw className="h-3.5 w-3.5" /> 恢复默认
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                if (confirmResetProjects) {
                  setConfirmResetProjects(false)
                  void onResetAllProjects()
                } else {
                  setConfirmResetProjects(true)
                }
              }}
              className={`rounded-lg border px-2.5 py-1.5 text-xs transition ${
                confirmResetProjects
                  ? 'border-rose-500 bg-rose-500 text-white'
                  : 'border-rose-500/30 bg-rose-500/5 text-rose-600 hover:bg-rose-500/15 dark:text-rose-400'
              }`}
            >
              {confirmResetProjects ? '再次点击确认清空全部单项目覆盖' : '清空全部单项目覆盖'}
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving ? '保存中…' : '保存工作区设置'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
