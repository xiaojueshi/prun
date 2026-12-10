import {
  ClipboardPaste,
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
import { useState } from 'react'
import type { LaunchFrom, PackageManagerId, ProjectDescriptor } from '../types'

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
    envFile: string | null
    env: Record<string, string> | null
  }) => Promise<void>
}

export function ProjectSettingsModal({
  project,
  saving,
  onClose,
  onSave,
}: ProjectSettingsModalProps) {
  const [defaultTaskId, setDefaultTaskId] = useState(project.defaultTaskId ?? '')
  const [customCommand, setCustomCommand] = useState(project.customCommand ?? '')
  const [manager, setManager] = useState<string>(project.manager ?? '')
  const [workingDirectory, setWorkingDirectory] = useState(project.workingDirectory ?? '')
  const [launchFrom, setLaunchFrom] = useState<LaunchFrom>(project.launchFrom)
  const [envFile, setEnvFile] = useState(project.envFile ?? '')
  const [envRows, setEnvRows] = useState<EnvRow[]>(() =>
    Object.entries(project.env ?? {}).map(([key, value], idx) => ({ id: idx + 1, key, value })),
  )
  const [revealedIds, setRevealedIds] = useState<Set<number>>(() => new Set())
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [nextRowId, setNextRowId] = useState(() => Object.keys(project.env ?? {}).length + 10)

  const canLaunchFromAggregator = project.meta?.canLaunchFromAggregator === true
  const aggregatorDir = typeof project.meta?.aggregatorDir === 'string' ? project.meta.aggregatorDir : null
  const hasBootstrap = project.meta?.aggregatorHasBootstrapYaml === true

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

  const handleReset = () => {
    setDefaultTaskId('')
    setCustomCommand('')
    setManager('')
    setWorkingDirectory('')
    setLaunchFrom('project')
    setEnvFile('')
    setEnvRows([])
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const envMap: Record<string, string> = {}
    for (const row of envRows) {
      const k = row.key.trim()
      if (k.length > 0) envMap[k] = row.value
    }
    await onSave({
      defaultTaskId: defaultTaskId.trim() || null,
      customCommand: customCommand.trim() || null,
      manager: project.kind === 'frontend' && manager ? (manager as PackageManagerId) : null,
      workingDirectory: workingDirectory.trim() || null,
      launchFrom: project.toolchainId === 'maven' ? launchFrom : null,
      envFile: envFile.trim() || null,
      env: Object.keys(envMap).length > 0 ? envMap : null,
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
          {/* Maven 多模块一键切换「从聚合根启动」 */}
          {canLaunchFromAggregator ? (
            <div className="overflow-hidden rounded-lg border border-indigo-500/30 bg-indigo-500/5 p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                    <GitFork className="h-3.5 w-3.5 shrink-0" />
                    <span>Maven 多模块启动位置</span>
                  </div>
                  <p className="break-words text-xs leading-relaxed text-zinc-600 dark:text-zinc-400">
                    默认在模块自身目录启动；检测到聚合根存在
                    {hasBootstrap ? ' bootstrap.yaml / mvnw' : ' mvnw'}
                    ，开启后将自动从聚合根执行{' '}
                    <code className="break-all font-mono-code text-[11px]">-pl</code> 并注入{' '}
                    <code className="break-all font-mono-code text-[11px]">
                      -Dspring-boot.run.workingDirectory
                    </code>
                    。
                  </p>
                  {aggregatorDir ? (
                    <p className="break-all font-mono-code text-[11px] leading-relaxed text-zinc-500">
                      聚合根：{aggregatorDir}
                    </p>
                  ) : null}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={launchFrom === 'aggregator'}
                  onClick={() => setLaunchFrom((v) => (v === 'aggregator' ? 'project' : 'aggregator'))}
                  className={`relative mt-0.5 h-5 w-9 shrink-0 cursor-pointer rounded-full transition ${
                    launchFrom === 'aggregator' ? 'bg-indigo-600' : 'bg-zinc-300 dark:bg-zinc-700'
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${
                      launchFrom === 'aggregator' ? 'translate-x-4' : ''
                    }`}
                  />
                </button>
              </div>
            </div>
          ) : null}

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
