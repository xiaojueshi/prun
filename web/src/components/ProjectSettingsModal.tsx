import { FolderOpen, GitFork, RotateCcw, X } from 'lucide-react'
import { useState } from 'react'
import type { LaunchFrom, PackageManagerId, ProjectDescriptor } from '../types'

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

  const canLaunchFromAggregator = project.meta?.canLaunchFromAggregator === true
  const aggregatorDir = typeof project.meta?.aggregatorDir === 'string' ? project.meta.aggregatorDir : null
  const hasBootstrap = project.meta?.aggregatorHasBootstrapYaml === true

  const handleReset = () => {
    setDefaultTaskId('')
    setCustomCommand('')
    setManager('')
    setWorkingDirectory('')
    setLaunchFrom('project')
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    await onSave({
      defaultTaskId: defaultTaskId.trim() || null,
      customCommand: customCommand.trim() || null,
      manager: project.kind === 'frontend' && manager ? (manager as PackageManagerId) : null,
      workingDirectory: workingDirectory.trim() || null,
      launchFrom: project.toolchainId === 'maven' ? launchFrom : null,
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
        className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900"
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
