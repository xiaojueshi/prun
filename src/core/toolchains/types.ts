/**
 * 工具链适配器契约定义。
 *
 * 新增一门语言（如 Go / Python / Rust / Docker Compose）只需实现
 * {@link ToolchainAdapter} 并注册到 {@link TOOLCHAINS}，无需修改扫描器、运行器或 UI。
 *
 * @module core/toolchains/types
 */

import type { PlatformAdapter } from '../../supervisor/platform.ts'
import type {
  LaunchFrom,
  MavenRunMode,
  PackageManagerId,
  ProjectKind,
  ProjectRole,
  ProjectSetting,
  TaskMode,
  WorkspaceDefaults,
} from '../types.ts'

/** 扫描时永不进入的目录（依赖、版本库、构建产物、语言缓存、日志目录）。 */
export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.svn', '.hg', '.idea', '.vscode', '.turbo', '.next', '.nuxt',
  '.svelte-kit', '.gradle', '.mvn', 'target', 'build', 'dist', 'out', 'bin', 'obj',
  'coverage', 'vendor', 'venv', '__pycache__', '.venv', 'logs', 'log',
])

/** 最近一层聚合工程上下文（由扫描器沿目录树向下传递）。 */
export interface AggregatorContext {
  /** 聚合根绝对路径。 */
  readonly dir: string
  /** 聚合根相对工作区的路径。 */
  readonly relPath: string
  /** 聚合根所属工具链 ID（如 `maven`）。 */
  readonly toolchainId: string
  /** 聚合根包装器绝对路径（如 `<root>/mvnw` 或 `mvnw.cmd`），无则为 `null`。 */
  readonly wrapper: string | null
  /** 聚合根是否存在 `bootstrap.yaml` / `bootstrap.yml`。 */
  readonly hasBootstrapYaml: boolean
  /** 当前模块相对于聚合根的路径（用于 Maven `-pl <modulePath>`）。 */
  readonly modulePath: string
}

/** 适配器 `describe` 阶段接收的上下文。 */
export interface ToolchainDescribeContext {
  /** 当前工程目录绝对路径。 */
  readonly dir: string
  /** 当前目录内的非目录文件名集合。 */
  readonly names: ReadonlySet<string>
  /** 最近一层聚合工程上下文（顶层或无聚合根时为 `null`）。 */
  readonly aggregator: AggregatorContext | null
  /** 该项目对应的持久化用户设置（可能为空）。 */
  readonly setting?: ProjectSetting
  /** 工作区级默认配置（供向下继承，单项目设置优先）。 */
  readonly workspaceDefaults?: WorkspaceDefaults
  /** 前端包管理器覆盖（便捷字段，优先级：单项目 > 工作区默认）。 */
  readonly manager?: PackageManagerId
  /** 平台适配器（用于跨平台包装器脚本前缀处理）。 */
  readonly platform: PlatformAdapter
}

/** 适配器产出的原始任务草案（尚未经过工具链可用性探测）。 */
export interface TaskDraft {
  readonly id: string
  readonly label: string
  readonly argv: readonly string[]
  /** 显式工作目录；省略时默认为项目自身目录。 */
  readonly cwd?: string
  /** 任务模式：`service`（长驻）或 `oneshot`（一次性）。 */
  readonly mode: TaskMode
  /** 可选特殊执行策略（如 `'maven-direct'` 表示两阶段 IDEA 直起）。 */
  readonly strategy?: 'maven-direct'
  /** 可选自定义展示命令行文案（省略时由扫描器按 `argv` 格式化）。 */
  readonly displayCommand?: string
}

/** 适配器产出的项目草案。 */
export interface ProjectDraft {
  readonly kind: ProjectKind
  readonly toolchainId: string
  readonly toolchain: string
  readonly name: string
  readonly role: ProjectRole
  readonly tasks: readonly TaskDraft[]
  /** 生效的启动目录模式。 */
  readonly launchFrom?: LaunchFrom
  /** 生效的 Maven Spring Boot 运行模式。 */
  readonly mavenRunMode?: MavenRunMode
  /** 若该工程是聚合模块，可声明显式子模块相对路径供扫描器辅助发现。 */
  readonly childModulePaths?: readonly string[]
  /** 供扫描器向子目录传递的聚合元信息（是否存在包装器与 `bootstrap.yaml`）。 */
  readonly aggregatorMeta?: {
    readonly wrapper: string | null
    readonly hasBootstrapYaml: boolean
  }
  readonly meta: Record<string, unknown>
}

/** 工具链适配器接口。 */
export interface ToolchainAdapter {
  /** 工具链稳定标识（如 `maven` / `gradle` / `frontend`）。 */
  readonly id: string
  /** 展示名。 */
  readonly label: string
  /** 归属项目大类。 */
  readonly kind: ProjectKind

  /**
   * 同步判定目录是否包含该工具链的工程标志文件。
   *
   * @param names 目录内文件名集合
   * @returns 命中返回 `true`
   */
  detect(names: ReadonlySet<string>): boolean

  /**
   * 读取工程元数据并产出项目与任务草案。
   *
   * @param context 描述上下文
   * @returns 项目草案，返回 `null` 表示放弃认领该目录
   */
  describe(context: ToolchainDescribeContext): Promise<ProjectDraft | null>
}
