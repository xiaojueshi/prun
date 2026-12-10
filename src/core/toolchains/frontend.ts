/**
 * 前端工具链适配器（`package.json`）。
 *
 * 按锁文件与 `packageManager` 字段推断 Bun / pnpm / npm / Yarn，支持用户手动覆盖；
 * 自动识别主流前端框架，并将前端 monorepo 根标记为 `monorepo` 角色。
 *
 * @module core/toolchains/frontend
 */

import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { PackageManagerId } from '../types.ts'
import type { ProjectDraft, TaskDraft, ToolchainAdapter } from './types.ts'

/** 脚本优先展示顺序，其余脚本按声明顺序追加。 */
const SCRIPT_PRIORITY = ['dev', 'start', 'serve', 'dev:all', 'watch']

/** 视为长驻服务的前端脚本名匹配模式。 */
const LONG_RUNNING_SCRIPT = /^(dev|start|serve|watch|preview)(?::|$)/i

/** 单项目最多展示的脚本任务数量。 */
const MAX_SCRIPT_TASKS = 10

interface ManagerSpec {
  readonly id: PackageManagerId
  readonly label: string
  readonly command: string
  readonly run: (script: string) => readonly string[]
  readonly install: readonly string[]
}

const PACKAGE_MANAGERS: Record<PackageManagerId, ManagerSpec> = {
  bun: { id: 'bun', label: 'Bun', command: 'bun', run: (script) => ['run', script], install: ['install'] },
  pnpm: { id: 'pnpm', label: 'pnpm', command: 'pnpm', run: (script) => ['run', script], install: ['install'] },
  npm: { id: 'npm', label: 'npm', command: 'npm', run: (script) => ['run', script], install: ['install'] },
  yarn: { id: 'yarn', label: 'Yarn', command: 'yarn', run: (script) => ['run', script], install: ['install'] },
}

const FRONTEND_FRAMEWORKS: readonly (readonly [string, string])[] = [
  ['next', 'Next.js'],
  ['nuxt', 'Nuxt'],
  ['@sveltejs/kit', 'SvelteKit'],
  ['@remix-run/dev', 'Remix'],
  ['astro', 'Astro'],
  ['vite', 'Vite'],
  ['@vue/cli-service', 'Vue CLI'],
  ['react-scripts', 'Create React App'],
  ['webpack', 'Webpack'],
  ['umi', 'Umi'],
]

function pickManager(names: ReadonlySet<string>, pkg: Record<string, unknown> | null): ManagerSpec {
  if (names.has('bun.lockb') || names.has('bun.lock')) return PACKAGE_MANAGERS.bun
  if (names.has('pnpm-lock.yaml') || names.has('pnpm-workspace.yaml')) return PACKAGE_MANAGERS.pnpm
  if (names.has('yarn.lock')) return PACKAGE_MANAGERS.yarn
  if (names.has('package-lock.json') || names.has('npm-shrinkwrap.json')) return PACKAGE_MANAGERS.npm
  const declared = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : ''
  if (declared !== undefined && declared in PACKAGE_MANAGERS) {
    return PACKAGE_MANAGERS[declared as PackageManagerId]
  }
  return PACKAGE_MANAGERS.npm
}

function pickScripts(scripts: Record<string, unknown>): string[] {
  const all = Object.keys(scripts)
  const ordered: string[] = []
  for (const name of SCRIPT_PRIORITY) {
    if (name in scripts) ordered.push(name)
  }
  for (const name of all) {
    if (!ordered.includes(name)) ordered.push(name)
  }
  return ordered.slice(0, MAX_SCRIPT_TASKS)
}

/**
 * 前端适配器实例。
 */
export const frontendToolchain: ToolchainAdapter = {
  id: 'frontend',
  label: '前端',
  kind: 'frontend',

  detect(names: ReadonlySet<string>): boolean {
    return names.has('package.json')
  },

  async describe({ dir, names, setting, manager: managerOverride }): Promise<ProjectDraft | null> {
    let text: string
    try {
      text = await readFile(join(dir, 'package.json'), 'utf8')
    } catch {
      return null
    }

    let pkg: Record<string, unknown>
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed === null || typeof parsed !== 'object') throw new Error('invalid')
      pkg = parsed as Record<string, unknown>
    } catch {
      return {
        kind: 'frontend',
        toolchainId: 'frontend',
        toolchain: '前端',
        name: basename(dir),
        role: 'broken',
        tasks: [],
        launchFrom: 'project',
        meta: { reason: 'package.json 无法解析', directory: basename(dir) },
      }
    }

    const preferredManager = managerOverride ?? setting?.manager
    const manager = preferredManager !== undefined && preferredManager in PACKAGE_MANAGERS
      ? PACKAGE_MANAGERS[preferredManager]
      : pickManager(names, pkg)

    const runCwd = typeof setting?.workingDirectory === 'string' && setting.workingDirectory.trim().length > 0
      ? resolve(dir, setting.workingDirectory.trim())
      : dir

    const scripts = pkg.scripts !== null && typeof pkg.scripts === 'object'
      ? (pkg.scripts as Record<string, unknown>)
      : {}

    const tasks: TaskDraft[] = [
      {
        id: 'install',
        label: `${manager.command} install`,
        argv: [manager.command, ...manager.install],
        cwd: runCwd,
        mode: 'oneshot',
      },
    ]

    for (const script of pickScripts(scripts)) {
      tasks.push({
        id: `script:${script}`,
        label: `${manager.command} ${script}`,
        argv: [manager.command, ...manager.run(script)],
        cwd: runCwd,
        mode: LONG_RUNNING_SCRIPT.test(script) ? 'service' : 'oneshot',
      })
    }

    const deps = {
      ...(pkg.dependencies !== null && typeof pkg.dependencies === 'object' ? (pkg.dependencies as Record<string, unknown>) : {}),
      ...(pkg.devDependencies !== null && typeof pkg.devDependencies === 'object' ? (pkg.devDependencies as Record<string, unknown>) : {}),
    }
    const framework = FRONTEND_FRAMEWORKS.find(([dep]) => dep in deps)?.[1] ?? null
    const isMonorepo = Array.isArray(pkg.workspaces) || names.has('pnpm-workspace.yaml')
    const services = tasks.filter((task) => task.mode === 'service')

    return {
      kind: 'frontend',
      toolchainId: 'frontend',
      toolchain: manager.label,
      name: typeof pkg.name === 'string' && pkg.name.length > 0 ? pkg.name : basename(dir),
      role: services.length === 0 ? (isMonorepo ? 'monorepo' : 'broken') : isMonorepo ? 'monorepo' : 'service',
      tasks,
      launchFrom: 'project',
      meta: {
        framework,
        manager: manager.id,
        scriptCount: Object.keys(scripts).length,
        monorepo: isMonorepo,
        directory: basename(dir),
      },
    }
  },
}
