import {
  ClipboardPaste,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  FolderOpen,
  GitFork,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type {
  LaunchFrom,
  MavenRunMode,
  PackageManagerId,
  ProjectDescriptor,
  RuntimeEntry,
  RuntimeOverview,
  RuntimeToolId,
} from '../types'

interface EnvRow {
  id: number
  key: string
  value: string
}

const SENSITIVE_KEY_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH)/i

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

interface ProjectSettingsModalProps {
  project: ProjectDescriptor
  saving: boolean
  onClose: () => void
  onSave: (patch: {
    defaultTaskId: string | null
    customCommand: string | null
    manager: PackageManagerId | null
    workingDirectory: string | null
    launchFrom: LaunchFrom | null
    mavenRunMode: MavenRunMode | null
    mainClass: string | null
    jvmArgs: string | null
    includeProvidedScope: boolean | null
    envFile: string | null
    env: Record<string, string> | null
    toolVersions: Record<string, string> | null
  }) => Promise<void>
  onNotify?: (text: string, tone?: 'success' | 'error' | 'info') => void
}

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

export function ProjectSettingsModal({
  project,
  saving,
  onClose,
  onSave,
  onNotify,
}: ProjectSettingsModalProps) {
  const [defaultTaskId, setDefaultTaskId] = useState(project.defaultTaskId ?? '')
  const [customCommand, setCustomCommand] = useState(project.customCommand ?? '')
  const [manager, setManager] = useState<string>(project.manager ?? '')
  const [workingDirectory, setWorkingDirectory] = useState(project.workingDirectory ?? '')
  const [launchFromOverride, setLaunchFromOverride] = useState<'' | LaunchFrom>(project.launchFromOverride ?? '')
  const [mavenRunModeOverride, setMavenRunModeOverride] = useState<'' | MavenRunMode>(project.mavenRunModeOverride ?? '')
  const [mainClass, setMainClass] = useState(project.mainClass ?? '')
  const [jvmArgs, setJvmArgs] = useState(project.jvmArgs ?? '')
  const [includeProvidedOverride, setIncludeProvidedOverride] = useState<'inherit' | 'true' | 'false'>(() =>
    project.includeProvidedScope === true ? 'true' : project.includeProvidedScope === false ? 'false' : 'inherit',
  )
  const [envFile, setEnvFile] = useState(project.envFile ?? '')
  const [toolVersions, setToolVersions] = useState<Record<string, string>>(() => ({
    ...(project.toolVersions ?? {}),
  }))
  const [runtimes, setRuntimes] = useState<RuntimeOverview | null>(null)
  const [installingTool, setInstallingTool] = useState<string | null>(null)
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    Object.entries(project.env ?? {}).map(([key, value], idx) => ({ id: idx + 1, key, value })),
  )
  const [revealedIds, setRevealedIds] = useState<Set<number>>(() => new Set())
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [nextRowId, setNextRowId] = useState(() => Object.keys(project.env ?? {}).length + 10)

  useEffect(() => {
    void api.getRuntimes().then(setRuntimes).catch(() => undefined)
  }, [])

  const canLaunchFromAggregator = project.meta?.canLaunchFromAggregator === true
  const isMavenBoot = project.toolchainId === 'maven' && project.meta?.springBoot === true
  const discoveredMainClasses = Array.isArray(project.meta?.discoveredMainClasses)
    ? (project.meta.discoveredMainClasses as string[])
    : []
  const aggregatorDir = typeof project.meta?.aggregatorDir === 'string' ? project.meta.aggregatorDir : null
  const hasBootstrap = project.meta?.aggregatorHasBootstrapYaml === true
  const autoInferredAggregator = project.meta?.autoInferredAggregator === true

  const relevantRuntimeTools: ReadonlyArray<{ id: RuntimeToolId; label: string; placeholder: string }> =
    project.kind === 'java'
      ? [
          { id: 'java', label: 'Java (JDK)', placeholder: '如 8 / 17 / 21 或本地 JDK 路径' },
          { id: 'maven', label: 'Maven', placeholder: '如 3.9.16 或本地路径' },
          { id: 'gradle', label: 'Gradle', placeholder: '如 8.10 或本地路径' },
        ]
      : [
          { id: 'node', label: 'Node.js', placeholder: '如 18 / 20 / 22 或本地路径' },
          { id: 'bun', label: 'Bun', placeholder: '如 1.4.5 或本地路径' },
          { id: 'pnpm', label: 'pnpm', placeholder: '如 10 / 12 或本地路径' },
        ]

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
        if (existing) {
          byKey.set(item.key, { ...existing, value: item.value })
        } else {
          byKey.set(item.key, { id: seq++, key: item.key, value: item.value })
        }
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
      onNotify?.(`已通过 mise 安装 ${tool}@${version}`, 'success')
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setInstallingTool(null)
    }
  }

  const handleReset = () => {
    setDefaultTaskId('')
    setCustomCommand('')
    setManager('')
    setWorkingDirectory('')
    setLaunchFromOverride('')
    setMavenRunModeOverride('')
    setMainClass('')
    setJvmArgs('')
    setIncludeProvidedOverride('inherit')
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
      defaultTaskId: defaultTaskId.trim() || null,
      customCommand: customCommand.trim() || null,
      manager: project.kind === 'frontend' && manager ? (manager as PackageManagerId) : null,
      workingDirectory: workingDirectory.trim() || null,
      launchFrom: project.toolchainId === 'maven' ? (launchFromOverride || null) : null,
      mavenRunMode: isMavenBoot ? (mavenRunModeOverride || null) : null,
      mainClass: isMavenBoot ? (mainClass.trim() || null) : null,
      jvmArgs: isMavenBoot ? (jvmArgs.trim() || null) : null,
      includeProvidedScope: isMavenBoot
        ? includeProvidedOverride === 'inherit'
          ? null
          : includeProvidedOverride === 'true'
        : null,
      envFile: envFile.trim() || null,
      env: Object.keys(envMap).length > 0 ? envMap : null,
      toolVersions: Object.keys(cleanVersions).length > 0 ? cleanVersions : null,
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
        className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-200 px-4 py-3.5 sm:px-5 dark:border-zinc-800">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              启动设置 · {project.name}
            </h3>
            <p className="mt-0.5 break-all font-mono-code text-[11px] leading-relaxed text-zinc-500">
              {project.path}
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
          {/* Maven 多模块启动位置（支持跟随工作区/自动推断、从聚合根或从模块目录） */}
          {canLaunchFromAggregator ? (
            <div className="space-y-2 overflow-hidden rounded-lg border border-indigo-500/30 bg-indigo-500/5 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                  <GitFork className="h-3.5 w-3.5 shrink-0" />
                  <span>Maven 多模块启动位置</span>
                </div>
                <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                  当前生效：{project.launchFrom === 'aggregator' ? '聚合根' : '模块自身目录'}
                </span>
              </div>
              <select
                value={launchFromOverride}
                onChange={(e) => setLaunchFromOverride(e.target.value as '' | LaunchFrom)}
                className="w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              >
                <option value="">
                  跟随工作区默认 / 自动识别（当前推断：{autoInferredAggregator ? '从聚合根启动' : '从模块目录启动'}）
                </option>
                <option value="aggregator">固定：从聚合根启动（-pl + -Dspring-boot.run.workingDirectory）</option>
                <option value="project">固定：从模块自身目录启动</option>
              </select>
              <p className="break-words text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-400">
                {hasBootstrap
                  ? '检测到聚合根存在 bootstrap.yaml，未单独固定时将自动从聚合根启动以加载共享配置。'
                  : '检测到聚合根存在 mvnw，可按需切为从聚合根启动。'}
              </p>
              {aggregatorDir ? (
                <p className="break-all font-mono-code text-[11px] leading-relaxed text-zinc-500">
                  聚合根：{aggregatorDir}
                </p>
              ) : null}
            </div>
          ) : null}

          {/* Maven Spring Boot IDEA 直起设置 */}
          {isMavenBoot ? (
            <div className="space-y-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                  Maven IDEA 直起设置（零 install，免跨仓库串包）
                </span>
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  当前生效：{project.mavenRunMode === 'spring-boot' ? 'spring-boot:run' : 'IDEA 直起'}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300">运行模式覆盖</span>
                  <select
                    value={mavenRunModeOverride}
                    onChange={(e) => setMavenRunModeOverride(e.target.value as '' | MavenRunMode)}
                    className="w-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                  >
                    <option value="">跟随工作区默认</option>
                    <option value="direct">固定：IDEA 直起</option>
                    <option value="spring-boot">固定：spring-boot:run</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300">包含 provided 依赖</span>
                  <select
                    value={includeProvidedOverride}
                    onChange={(e) => setIncludeProvidedOverride(e.target.value as 'inherit' | 'true' | 'false')}
                    className="w-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                  >
                    <option value="inherit">跟随工作区默认</option>
                    <option value="true">开启（含 provided）</option>
                    <option value="false">关闭（仅 runtime）</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300">
                  启动主类（mainClass，留空自动探测 @SpringBootApplication）
                </span>
                <input
                  list="proj-main-classes"
                  value={mainClass}
                  onChange={(e) => setMainClass(e.target.value)}
                  placeholder={discoveredMainClasses[0] ? `自动探测：${discoveredMainClasses[0]}` : '例如：com.example.AdminApplication'}
                  className="w-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                />
                <datalist id="proj-main-classes">
                  {discoveredMainClasses.map((cls) => (
                    <option key={cls} value={cls} />
                  ))}
                </datalist>
              </label>

              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300">JVM 参数（可选）</span>
                <input
                  value={jvmArgs}
                  onChange={(e) => setJvmArgs(e.target.value)}
                  placeholder="例如：-Xmx1024m -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=5005"
                  className="w-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-emerald-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                />
              </label>
            </div>
          ) : null}

          {/* 项目级运行依赖版本覆盖（如 Java 8 vs Java 21 / Node 18 vs 20） */}
          <div className="space-y-2 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                <Cpu className="h-3.5 w-3.5 text-amber-500" />
                运行依赖版本覆盖
              </span>
              <span className="text-[11px] text-zinc-500">
                支持选已装版本、手输版本号或本地目录路径（不修改仓库 mise.toml）
              </span>
            </div>
            <div className="space-y-2">
              {relevantRuntimeTools.map((tool) => {
                const value = toolVersions[tool.id] ?? ''
                const inherited = project.effectiveToolVersions?.[tool.id]
                const entries = runtimes?.tools[tool.id] ?? []
                const missingLocally = value.trim().length > 0 && !isSpecInstalledLocally(entries, value)
                const datalistId = `proj-rt-${tool.id}`
                return (
                  <div key={tool.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-medium text-zinc-700 dark:text-zinc-300">{tool.label}</span>
                      {inherited && !value ? (
                        <span className="font-mono-code text-[10px] text-zinc-400">
                          当前继承：{inherited}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        list={datalistId}
                        value={value}
                        onChange={(e) => setToolVersions((prev) => ({ ...prev, [tool.id]: e.target.value }))}
                        placeholder={inherited ? `留空继承：${inherited}` : tool.placeholder}
                        className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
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
                          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-2 py-1.5 text-[11px] font-medium text-amber-700 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-300"
                        >
                          <Download className="h-3 w-3" />
                          {installingTool === tool.id ? '安装中…' : '提前安装'}
                        </button>
                      ) : null}
                    </div>
                    {missingLocally ? (
                      <p className="text-[10px] text-amber-600 dark:text-amber-400">
                        {runtimes?.miseAvailable
                          ? '本机尚未安装该版本，可点右侧提前安装，或启动服务时自动通过 mise 安装。'
                          : '本机未检测到该版本且未安装 mise，请改选已装版本、填写本地目录路径，或先在「运行环境管理」中登记。'}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">默认启动任务</span>
            <select
              value={defaultTaskId}
              onChange={(e) => setDefaultTaskId(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            >
              <option value="">自动（优先长驻服务任务）</option>
              {project.tasks.map((task) => (
                <option key={task.id} value={task.id}>
                  {task.label} ({task.mode === 'service' ? '服务' : '一次性'})
                </option>
              ))}
            </select>
          </label>

          {project.kind === 'frontend' ? (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">包管理器覆盖</span>
              <select
                value={manager}
                onChange={(e) => setManager(e.target.value)}
                className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              >
                <option value="">自动推断（当前：{project.toolchain}）</option>
                {(['bun', 'pnpm', 'npm', 'yarn'] as const).map((pm) => (
                  <option key={pm} value={pm}>
                    {pm}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <label className="block space-y-1.5">
            <span className="flex items-center gap-1 text-xs font-medium text-zinc-700 dark:text-zinc-300">
              <FolderOpen className="h-3.5 w-3.5 shrink-0" /> 自定义工作目录（workingDirectory）
            </span>
            <input
              value={workingDirectory}
              onChange={(e) => setWorkingDirectory(e.target.value)}
              placeholder={`留空默认：${project.launchCwd}`}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">自定义启动命令</span>
            <input
              value={customCommand}
              onChange={(e) => setCustomCommand(e.target.value)}
              placeholder="例如：./mvnw -DskipTests spring-boot:run 或 bun run dev --port 3001"
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            />
            <span className="block text-[11px] leading-relaxed text-zinc-500">
              填写后将作为主任务执行，工作目录遵循上方配置与 `mise env` 运行时环境。
            </span>
          </label>

          {/* 项目级环境变量配置（系统 env < envFile < 显式键值） */}
          <div className="space-y-2.5 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                <FileCode2 className="h-3.5 w-3.5 text-indigo-500" />
                自定义环境变量（优先级：系统 &lt; envFile &lt; 键值）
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

            <label className="block space-y-1">
              <span className="text-[11px] text-zinc-500">
                额外加载的环境变量文件（可选，如 `.env.local` 或绝对路径；留空时不干扰框架自带 `.env`）
              </span>
              <input
                value={envFile}
                onChange={(e) => setEnvFile(e.target.value)}
                placeholder="例如：.env.dev"
                className="w-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono-code text-xs text-zinc-900 outline-none focus:border-indigo-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
              />
            </label>

            {pasteOpen ? (
              <div className="space-y-1.5 rounded-md border border-indigo-500/30 bg-white p-2.5 dark:bg-zinc-900">
                <textarea
                  rows={4}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder={'粘贴 KEY=VALUE（支持 export 前缀与 # 注释）\nSPRING_PROFILES_ACTIVE=dev\nSERVER_PORT=8081'}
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
              <p className="text-[11px] text-zinc-400">暂未配置覆盖环境变量。</p>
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
                            title={masked ? '显示明文' : '隐藏敏感值'}
                            className="absolute right-1.5 rounded p-0.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                          >
                            {masked ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                          </button>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => removeEnvRow(row.id)}
                        title="删除该环境变量"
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
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            <RotateCcw className="h-3.5 w-3.5" /> 恢复默认
          </button>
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
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </div>
      </form>
    </div>
  )
}
