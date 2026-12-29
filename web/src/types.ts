/** 前端视图共享类型定义（与后端 Core/Daemon API 保持严格一致）。 */

export type DaemonMode = 'standard' | 'unattended'
export type ProjectRole = 'service' | 'library' | 'aggregator' | 'monorepo' | 'broken'
export type TaskMode = 'service' | 'oneshot'
export type RunStatus = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'exited' | 'failed'
export type LaunchFrom = 'project' | 'aggregator'
export type WorkspaceLaunchStrategy = 'auto' | LaunchFrom
export type MavenRunMode = 'direct' | 'spring-boot'
export type PackageManagerId = 'bun' | 'pnpm' | 'npm' | 'yarn'
export type RuntimeToolId = 'java' | 'node' | 'bun' | 'pnpm' | 'maven' | 'gradle'
export type RuntimeSource =
  | 'custom'
  | 'system'
  | 'sdkman'
  | 'nvm'
  | 'fnm'
  | 'volta'
  | 'jenv'
  | 'asdf'
  | 'mise'

export interface WorkspaceDefaults {
  launchFrom?: WorkspaceLaunchStrategy
  mavenRunMode?: MavenRunMode
  jvmArgs?: string
  includeProvidedScope?: boolean
  manager?: PackageManagerId
  envFile?: string
  env?: Record<string, string>
  toolVersions?: Record<string, string>
}

export interface CustomRuntimeRecord {
  id: string
  tool: RuntimeToolId
  label: string
  version: string
  homePath: string
  binDir: string
  addedAt: number
}

export interface RuntimeEntry {
  id: string
  tool: RuntimeToolId
  label: string
  version: string
  homePath: string
  binDir: string
  executablePath: string
  source: RuntimeSource
  active?: boolean
}

export interface RuntimeOverview {
  supportedTools: RuntimeToolId[]
  tools: Record<RuntimeToolId, RuntimeEntry[]>
  custom: CustomRuntimeRecord[]
  defaults: Record<string, string>
  miseAvailable: boolean
  miseVersion: string | null
}

export interface PortOwnerInfo {
  port: number
  pid: number
  command: string
  address: string
  runId?: string | null
}

export interface WorkspaceRecord {
  root: string
  name: string
  pinned: boolean
  addedAt: number
  lastAccessedAt: number
  scanDepth?: number
  defaults?: WorkspaceDefaults
}

export interface ProjectTask {
  id: string
  label: string
  argv: string[]
  cwd: string
  command: string
  mode: TaskMode
  service: boolean
  available: boolean
  hint: string | null
  strategy?: 'maven-direct'
}

export interface PersistedAdHocSpec {
  command?: string
  argv?: string[]
  envFile?: string
  toolVersions?: Record<string, string>
  envKeys?: string[]
}

export interface RunSnapshot {
  id: string
  root: string
  rootName: string
  projectId: string
  projectName: string
  kind: string
  group: string
  taskId: string
  taskLabel: string
  taskMode: TaskMode
  command: string
  cwd: string
  status: RunStatus
  pid: number | null
  pgid: number | null
  ports: number[]
  url: string | null
  startedAt: number
  readyAt: number | null
  endedAt: number | null
  exitCode: number | null
  signal: string | null
  stopping: boolean
  error: string | null
  errorSummary: string | null
  errorKind: 'port' | 'error' | 'spawn' | 'reaped' | null
  portConflict: PortOwnerInfo | null
  leftover: boolean
  logFile: string | null
  persisted: boolean
  adHoc?: boolean
  launchSpec?: PersistedAdHocSpec
}

export interface ProjectDescriptor {
  id: string
  kind: string
  toolchain: string
  toolchainId: string
  name: string
  role: ProjectRole
  path: string
  relPath: string
  group: string
  groupName: string | null
  tasks: ProjectTask[]
  primaryTask: string | null
  defaultTaskId: string | null
  customCommand: string | null
  manager: PackageManagerId | null
  workingDirectory: string | null
  launchFrom: LaunchFrom
  launchFromOverride: LaunchFrom | null
  mavenRunMode?: MavenRunMode
  mavenRunModeOverride?: MavenRunMode | null
  mainClass?: string | null
  jvmArgs?: string | null
  includeProvidedScope?: boolean | null
  launchCwd: string
  envFile: string | null
  env: Record<string, string>
  toolVersions: Record<string, string>
  effectiveToolVersions: Record<string, string>
  serviceTaskCount: number
  ready: boolean
  missingCommand: string | null
  reason: string | null
  meta: Record<string, unknown>
  lastRun: RunSnapshot | null
  activeOneshotRun?: RunSnapshot | null
}

export interface OrchestrationView {
  id: string
  name: string
  autoStart: boolean
  readyTimeoutSec: number
  createdAt: number
  items: Array<{
    projectId: string
    taskId: string | null
    waitReady: boolean
    name: string
    taskLabel: string | null
    missing: boolean
    running: boolean
  }>
}

export interface AuthStatus {
  ok: boolean
  tokenRequired: boolean
  lanEnabled: boolean
  lanUrls: string[]
  version: string
  mode?: DaemonMode
}

export interface GlobalOverview {
  totals: {
    running: number
    starting: number
    java: number
    frontend: number
    other: number
    roots: number
  }
  roots: Array<{
    root: string
    name: string
    running: number
    java: number
    frontend: number
    total: number
  }>
  running: RunSnapshot[]
  finished: RunSnapshot[]
}

export interface FullStateSnapshot {
  now: number
  mode: DaemonMode
  workspaces: WorkspaceRecord[]
  workspace: {
    root: string
    name: string
    pinned: boolean
    scannedAt: number
    depth: number
    defaults: WorkspaceDefaults
    projects: ProjectDescriptor[]
    orchestrations: OrchestrationView[]
  } | null
  overview: GlobalOverview
  toolchains: Record<string, { ok: boolean; status: string; hint: string | null; version: string | null }>
}

export interface LogChunk {
  t: number
  s: 'o' | 'e'
  d: string
}

export interface MiseToolEntry {
  name: string
  command: string
  effective: string | null
  effectiveScope: 'global' | 'project' | null
  global: { active: string | null; source: string | null; versions: string[] }
  project: { active: string | null; source: string | null; versions: string[] }
  versions: Array<{
    version: string
    installed: boolean
    active: boolean
    requested: string | null
    source: string | null
    scope: 'global' | 'project' | null
  }>
}

export interface MiseOverview {
  available: boolean
  version: string | null
  dir: string
  tools: MiseToolEntry[]
  error: string | null
}

export type PrunEvent =
  | { type: 'run:updated'; run: RunSnapshot }
  | { type: 'run:log'; runId: string; chunks: LogChunk[] }
  | { type: 'workspace:changed'; root: string }
  | { type: 'workspaces:updated'; workspaces: WorkspaceRecord[] }
  | { type: 'orchestrations:updated'; root: string }
  | { type: 'tools:updated'; dir: string }
  | { type: 'mode:updated'; mode: DaemonMode }
  | { type: 'heartbeat'; now: number }
