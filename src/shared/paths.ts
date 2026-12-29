/**
 * `prun` 本地数据目录与核心文件路径管理。
 *
 * 默认落在 `~/.prun`，可通过 `PRUN_HOME` 环境变量或显式入参覆盖，
 * 以便自动化测试与多环境隔离运行。
 *
 * @module shared/paths
 */

import { mkdir } from 'node:fs/promises'
import * as os from 'node:os'
import { join, resolve } from 'node:path'

/** `prun` 运行态与持久化文件路径集合。 */
export interface PrunPaths {
  /** 数据根目录（默认 `~/.prun`）。 */
  readonly home: string
  /** 单实例守护进程锁文件路径。 */
  readonly daemonLock: string
  /** 守护进程运行态元数据文件路径（含 PID、端口、启动时间）。 */
  readonly daemonMeta: string
  /** 活跃托管进程账本文件路径。 */
  readonly activeRuns: string
  /** 已登记工作区列表文件路径。 */
  readonly workspaces: string
  /** 工作区项目设置目录。 */
  readonly settingsDir: string
  /** 工作区编排配置目录。 */
  readonly orchestrationsDir: string
  /** 运行日志与 `history.jsonl` 目录。 */
  readonly logsDir: string
  /** 运行历史索引文件（NDJSON）。 */
  readonly historyFile: string
  /** 启动自愈与清扫审计日志文件（NDJSON）。 */
  readonly auditLogFile: string
  /** CLI 自动更新检查缓存与限流冷却状态文件。 */
  readonly updateState: string
  /** 局域网模式自动生成的持久化访问令牌文件（权限 `0o600`）。 */
  readonly lanToken: string
  /** 用户自定义运行环境路径与 `prun` 全局默认版本配置文件。 */
  readonly runtimes: string
  /** 守护进程全局配置文件（例如当前运行模式 `standard` / `unattended`）。 */
  readonly config: string
  /** 临时运行产物目录（存放 `@argfile` 与 Java 8 Manifest-only `classpath.jar`）。 */
  readonly tmpDir: string
}

/**
 * 解析 `prun` 的数据根目录。
 *
 * 优先级：显式 `overrideHome` > 环境变量 `PRUN_HOME` > `~/.prun`。
 *
 * @param overrideHome 可选显式数据根目录路径
 * @returns 规范化后的绝对路径
 */
export function resolvePrunHome(overrideHome?: string): string {
  if (typeof overrideHome === 'string' && overrideHome.trim().length > 0) {
    return resolve(overrideHome.trim())
  }
  const envHome = process.env.PRUN_HOME
  if (typeof envHome === 'string' && envHome.trim().length > 0) {
    return resolve(envHome.trim())
  }
  return join(os.homedir(), '.prun')
}

/**
 * 构造 `prun` 的全部标准数据路径。
 *
 * @param overrideHome 可选显式数据根目录路径
 * @returns 路径集合对象
 */
export function getPrunPaths(overrideHome?: string): PrunPaths {
  const home = resolvePrunHome(overrideHome)
  const logsDir = join(home, 'logs')
  return {
    home,
    daemonLock: join(home, 'daemon.lock'),
    daemonMeta: join(home, 'daemon.json'),
    activeRuns: join(home, 'active-runs.json'),
    workspaces: join(home, 'workspaces.json'),
    settingsDir: join(home, 'settings'),
    orchestrationsDir: join(home, 'orchestrations'),
    logsDir,
    historyFile: join(logsDir, 'history.jsonl'),
    auditLogFile: join(logsDir, 'audit.jsonl'),
    updateState: join(home, 'update-state.json'),
    lanToken: join(home, 'lan-token'),
    runtimes: join(home, 'runtimes.json'),
    config: join(home, 'config.json'),
    tmpDir: join(home, 'tmp'),
  }
}

/**
 * 确保 `prun` 所需的所有基础数据目录已创建。
 *
 * @param paths 路径集合对象
 * @returns 无返回值
 * @throws 当文件系统权限不足导致建目录失败时抛出错误
 */
export async function ensurePrunDirectories(paths: PrunPaths): Promise<void> {
  await Promise.all([
    mkdir(paths.home, { recursive: true }),
    mkdir(paths.settingsDir, { recursive: true }),
    mkdir(paths.orchestrationsDir, { recursive: true }),
    mkdir(paths.logsDir, { recursive: true }),
    mkdir(paths.tmpDir, { recursive: true }),
  ])
}
