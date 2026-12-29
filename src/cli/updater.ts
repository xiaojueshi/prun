/**
 * `prun` CLI 自动更新与多镜像源分发引擎（参见 ADR-0004）。
 *
 * 设计要点：
 * 1. **零 GitHub API 限流发现**：优先从 Release 静态产物 `manifest.json` 获取最新版本与各平台
 *    SHA-256（通过镜像源或官方 CDN 分发，完全不消耗 `api.github.com` 每小时 60 次未认证配额）；
 *    次选 `releases/latest` 的 `302 Location` 重定向 + `SHA256SUMS.txt`；仅最后兜底访问
 *    GitHub REST API，且强制携带 `ETag`（304 不计配额）、可选 `GITHUB_TOKEN`/`GH_TOKEN`
 *    并在遭遇 403/429 时依据 `X-RateLimit-Reset` / `Retry-After` 落盘本地冷却时间。
 * 2. **多镜像源自动回退**：内置常用 GitHub Release 加速镜像并自动记忆上次可用镜像；支持
 *    `--mirror` / `PRUN_UPDATE_MIRROR` 自定义或 `--direct` / `PRUN_UPDATE_DIRECT=1` 官方直连。
 * 3. **完整性与原子替换**：所有下载压缩包强制执行 SHA-256 校验，POSIX 采用同目录临时文件
 *    原子 `rename`，Windows 采用 `.old` 交换并在下次启动自动清理残留，失败零破坏。
 * 4. **Daemon 协同**：替换完成后若旧 Daemon 无活跃运行服务则自动重启；若存在运行中的业务
 *    服务则默认保持不断线并提示手动执行 `prun daemon restart`（或由 `--restart-daemon` 覆盖）。
 *
 * @module cli/updater
 */

import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { DaemonClient } from '../daemon/client.ts'
import { ensurePrunDirectories, getPrunPaths } from '../shared/paths.ts'
import { PRUN_REPO, PRUN_VERSION } from '../shared/version.ts'
import { createPlatformAdapter } from '../supervisor/index.ts'

/** 受支持的发布目标平台标识。 */
export type PlatformTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-x64'
  | 'linux-arm64'
  | 'windows-x64'

/** Release 静态清单 `manifest.json` 中的单平台产物描述。 */
export interface ReleaseManifestAsset {
  /** 压缩包文件名（如 `prun-darwin-arm64.tar.gz`）。 */
  readonly filename: string
  /** 压缩包小写十六进制 SHA-256 摘要。 */
  readonly sha256: string
  /** 压缩包字节大小。 */
  readonly size?: number
}

/** GitHub Release 静态清单 `manifest.json` 结构。 */
export interface ReleaseManifest {
  readonly schemaVersion: number
  readonly version: string
  readonly tag: string
  readonly repo?: string
  readonly publishedAt?: string
  readonly assets: Partial<Record<PlatformTarget, ReleaseManifestAsset>>
}

/** 落盘至 `~/.prun/update-state.json` 的更新检查缓存与限流退避状态。 */
export interface UpdateStateCache {
  /** 上次成功或尝试检查更新的毫秒时间戳。 */
  lastCheckedAt?: number
  /** 最近一次发现的最新版本号（不含 `v` 前缀）。 */
  latestVersion?: string
  /** 最近一次发现的最新 tag（如 `v0.2.0`）。 */
  latestTag?: string
  /** 最近一次成功连通的镜像源标识（`'direct'` 或镜像前缀 URL）。 */
  lastWorkingMirror?: string
  /** GitHub API 兜底通道的 ETag，用于 `If-None-Match` 条件请求避免消耗配额。 */
  apiEtag?: string
  /** GitHub API 缓存的最近一次合法清单。 */
  apiCachedManifest?: ReleaseManifest
  /** GitHub API 遭遇限流（403/429）后的冷却截止毫秒时间戳。 */
  rateLimitResetAt?: number
}

/** 检查更新选项。 */
export interface CheckUpdateOptions {
  /** 指定目标仓库（默认 `xiaojueshi/prun`）。 */
  readonly repo?: string
  /** 当前本地版本号（默认 {@link PRUN_VERSION}）。 */
  readonly currentVersion?: string
  /** 可选指定目标版本 tag（如 `v0.2.0` 或 `0.2.0`）；缺省检查最新版。 */
  readonly targetVersion?: string
  /** 可选自定义镜像 URL（逗号分隔支持多个）。 */
  readonly mirror?: string
  /** 是否强制直连 `github.com` 跳过第三方镜像。 */
  readonly direct?: boolean
  /** 显式指定目标平台（默认自动检测当前运行平台）。 */
  readonly platformTarget?: PlatformTarget
  /** 数据根目录覆盖（用于测试隔离）。 */
  readonly prunHome?: string
  /** 单次探测超时时间（毫秒，默认 8000）。 */
  readonly timeoutMs?: number
  /** 可注入的 `fetch` 实现（测试用）。 */
  readonly fetchImpl?: typeof fetch
  /** 可注入的时间戳源（测试用）。 */
  readonly now?: () => number
  /** 可注入的环境变量表（测试用）。 */
  readonly env?: Record<string, string | undefined>
}

/** 更新检查结果。 */
export interface UpdateCheckResult {
  readonly currentVersion: string
  readonly latestVersion: string
  readonly latestTag: string
  readonly hasUpdate: boolean
  readonly platformTarget: PlatformTarget
  readonly source: 'manifest' | 'redirect' | 'api' | 'api-cache'
  readonly mirrorUsed: string
  readonly asset: ReleaseManifestAsset
  readonly publishedAt?: string
  readonly releaseUrl: string
}

/** 执行原地更新的选项。 */
export interface PerformUpdateOptions extends CheckUpdateOptions {
  /** 即使当前版本已不低于目标版本也强制重新下载安装。 */
  readonly force?: boolean
  /** 若旧版 Daemon 正在运行且存在活跃服务，是否强制立即重启 Daemon。 */
  readonly restartDaemon?: boolean
  /** 显式指定要替换的二进制文件路径（默认 `process.execPath`）。 */
  readonly targetBinaryPath?: string
  /** 可选 Daemon 客户端，用于检测并协同重启本地守护进程。 */
  readonly daemonClient?: DaemonClient
  /** 下载超时时间（毫秒，默认 120000）。 */
  readonly downloadTimeoutMs?: number
  /** 可选进度日志回调（`--json` 模式下可忽略）。 */
  readonly onProgress?: (message: string) => void
}

/** 原地更新结果。 */
export interface PerformUpdateResult {
  readonly updated: boolean
  readonly skippedReason?: 'up-to-date'
  readonly previousVersion: string
  readonly newVersion: string
  readonly tag: string
  readonly binaryPath: string
  readonly mirrorUsed: string
  readonly sha256: string
  readonly daemonAction: 'not-running' | 'restarted' | 'deferred' | 'skipped'
  readonly activeRuns: number
  readonly message: string
}

/** 交互式后台更新提醒结果。 */
export interface PassiveUpdateNotice {
  readonly currentVersion: string
  readonly latestVersion: string
  readonly latestTag: string
}

/** 官方直连镜像标识常量。 */
export const DIRECT_MIRROR = 'direct'

/** 默认下载源顺序（优先 GitHub 官方直连，不可达时自动回退至可用加速镜像）。 */
export const DEFAULT_UPDATE_MIRRORS: readonly string[] = [
  DIRECT_MIRROR,
  'https://gh-proxy.org',
  'https://gh-proxy.com',
  'https://hk.gh-proxy.com',
]

/** 交互式自动检查缓存有效期（24 小时）。 */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 限流默认退避冷却时长（15 分钟）。 */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000
/** 限流最大退避冷却时长（65 分钟）。 */
const MAX_RATE_LIMIT_COOLDOWN_MS = 65 * 60 * 1000

/**
 * 检测当前操作系统与 CPU 架构对应的发布平台标识。
 *
 * @param platform 可选平台名（默认 `process.platform`）
 * @param arch 可选 CPU 架构（默认 `process.arch`）
 * @returns 标准平台标识
 * @throws 当当前系统/架构不在预编译矩阵内时抛出错误
 */
export function detectPlatformTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformTarget {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64'
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64'
  if (platform === 'win32' && arch === 'x64') return 'windows-x64'
  throw new Error(`暂不支持自动更新当前平台：${platform}/${arch}（请前往 ${PRUN_REPO} 手动构建）`)
}

/**
 * 根据目标平台返回标准压缩包文件名。
 *
 * @param target 平台标识
 * @returns 压缩包文件名
 */
export function getAssetFilename(target: PlatformTarget): string {
  return target.startsWith('windows-') ? `prun-${target}.zip` : `prun-${target}.tar.gz`
}

/**
 * 规范化版本号字符串（去掉前导 `v` 与首尾空白）。
 *
 * @param raw 原始版本字符串（如 `v0.2.0` 或 `0.2.0`）
 * @returns 规范化后的版本号
 */
export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

/**
 * 比较两个 SemVer 版本号。
 *
 * 规则：先比较 `major.minor.patch`，主版本相等时正式版高于预发布版（如 `1.0.0 > 1.0.0-rc.1`）。
 *
 * @param a 版本号 A
 * @param b 版本号 B
 * @returns `a > b` 返回 `1`，`a < b` 返回 `-1`，相等返回 `0`
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parse = (input: string) => {
    const clean = normalizeVersion(input).split('+')[0] ?? ''
    const [corePart = '', prePart = ''] = clean.split('-', 2)
    const parts = corePart.split('.').map((n) => {
      const parsed = Number.parseInt(n, 10)
      return Number.isFinite(parsed) ? parsed : 0
    })
    return {
      major: parts[0] ?? 0,
      minor: parts[1] ?? 0,
      patch: parts[2] ?? 0,
      pre: prePart,
    }
  }

  const va = parse(a)
  const vb = parse(b)
  for (const [x, y] of [
    [va.major, vb.major],
    [va.minor, vb.minor],
    [va.patch, vb.patch],
  ] as const) {
    if (x > y) return 1
    if (x < y) return -1
  }

  if (va.pre === vb.pre) return 0
  if (va.pre === '') return 1
  if (vb.pre === '') return -1
  return va.pre > vb.pre ? 1 : -1
}

/**
 * 解析最终生效的镜像源尝试顺序。
 *
 * 优先级：`--direct` / `PRUN_UPDATE_DIRECT=1`（仅直连）> `--mirror` / `PRUN_UPDATE_MIRROR`
 * > 缓存中上次可用镜像提前 > 默认镜像列表。
 *
 * @param options 镜像配置与缓存偏好
 * @returns 去重后的有序镜像源列表
 */
export function resolveMirrorList(options: {
  readonly mirror?: string
  readonly direct?: boolean
  readonly lastWorkingMirror?: string
  readonly env?: Record<string, string | undefined>
}): string[] {
  const env = options.env ?? process.env
  const directEnabled = options.direct === true || env.PRUN_UPDATE_DIRECT === '1' || env.PRUN_UPDATE_DIRECT === 'true'
  if (directEnabled) {
    return [DIRECT_MIRROR]
  }

  const customRaw = options.mirror ?? env.PRUN_UPDATE_MIRROR
  const list: string[] = []
  const pushUnique = (item: string): void => {
    const trimmed = item.trim().replace(/\/+$/, '')
    if (trimmed.length === 0) return
    if (!list.includes(trimmed)) list.push(trimmed)
  }

  if (typeof customRaw === 'string' && customRaw.trim().length > 0) {
    for (const entry of customRaw.split(',')) {
      pushUnique(entry)
    }
    pushUnique(DIRECT_MIRROR)
    return list
  }

  if (options.lastWorkingMirror && DEFAULT_UPDATE_MIRRORS.includes(options.lastWorkingMirror)) {
    pushUnique(options.lastWorkingMirror)
  }
  for (const item of DEFAULT_UPDATE_MIRRORS) {
    pushUnique(item)
  }
  return list
}

/**
 * 将原始 GitHub 下载 URL 改写为指定镜像源的实际请求 URL。
 *
 * 支持三种形式：
 * - `'direct'`：原样返回；
 * - 模板镜像（包含 `{url}`）：替换 `{url}` 为原始地址；
 * - 前缀镜像（如 `https://ghfast.top`）：拼接为 `https://ghfast.top/<rawUrl>`。
 *
 * @param rawUrl 原始 GitHub 下载地址
 * @param mirror 镜像源标识或 URL
 * @returns 最终请求地址
 */
export function buildMirroredUrl(rawUrl: string, mirror: string): string {
  if (mirror === DIRECT_MIRROR) return rawUrl
  if (mirror.includes('{url}')) {
    return mirror.replaceAll('{url}', rawUrl)
  }
  const base = mirror.replace(/\/+$/, '')
  return `${base}/${rawUrl}`
}

/**
 * 解析标准 `SHA256SUMS.txt` 文本为「文件名 → 小写 SHA-256」映射表。
 *
 * @param text `SHA256SUMS.txt` 文本内容
 * @returns 文件名到 64 位十六进制摘要的映射
 */
export function parseSha256Sums(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (match !== null) {
      const hash = match[1]!.toLowerCase()
      const file = basename(match[2]!.trim())
      result[file] = hash
    }
  }
  return result
}

/**
 * 读取本地更新状态缓存（`~/.prun/update-state.json`）。
 *
 * @param prunHome 可选数据根目录
 * @returns 状态对象（文件不存在或损坏时返回空对象）
 */
export async function readUpdateState(prunHome?: string): Promise<UpdateStateCache> {
  const paths = getPrunPaths(prunHome)
  try {
    const raw = await readFile(paths.updateState, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object') {
      return parsed as UpdateStateCache
    }
    return {}
  } catch {
    return {}
  }
}

/**
 * 原子写入本地更新状态缓存（`~/.prun/update-state.json`）。
 *
 * @param patch 要合并写入的字段
 * @param prunHome 可选数据根目录
 * @returns 合并后的最新状态对象
 */
export async function writeUpdateState(
  patch: Partial<UpdateStateCache>,
  prunHome?: string,
): Promise<UpdateStateCache> {
  const paths = getPrunPaths(prunHome)
  await ensurePrunDirectories(paths)
  const current = await readUpdateState(prunHome)
  const next: UpdateStateCache = { ...current, ...patch }
  const tmpFile = `${paths.updateState}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmpFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(tmpFile, paths.updateState)
  return next
}

/**
 * 检查 `prun` 是否有可用更新（零 API 限流优先，支持多镜像自动回退）。
 *
 * @param options 检查选项
 * @returns 检查结果（包含最新版本、匹配平台产物与 SHA-256）
 * @throws 当所有镜像源与兜底通道均不可用，或目标版本不含当前平台产物时抛出错误
 */
export async function checkForUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const repo = options.repo ?? PRUN_REPO
  const currentVersion = normalizeVersion(options.currentVersion ?? PRUN_VERSION)
  const platformTarget = options.platformTarget ?? detectPlatformTarget()
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 8_000
  const now = options.now ?? (() => Date.now())
  const env = options.env ?? process.env

  const cachedState = await readUpdateState(options.prunHome)
  const mirrors = resolveMirrorList({
    mirror: options.mirror,
    direct: options.direct,
    lastWorkingMirror: cachedState.lastWorkingMirror,
    env,
  })

  const requestedTag = options.targetVersion !== undefined
    ? (options.targetVersion.startsWith('v') ? options.targetVersion : `v${normalizeVersion(options.targetVersion)}`)
    : undefined

  const manifestRawUrl = requestedTag !== undefined
    ? `https://github.com/${repo}/releases/download/${encodeURIComponent(requestedTag)}/manifest.json`
    : `https://github.com/${repo}/releases/latest/download/manifest.json`

  const errors: string[] = []

  // 1. 首选通道：通过镜像源拉取静态 manifest.json（完全不计入 GitHub API 限流配额）。
  for (const mirror of mirrors) {
    const url = buildMirroredUrl(manifestRawUrl, mirror)
    try {
      const res = await fetchWithTimeout(fetchImpl, url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': `prun/${currentVersion}`,
        },
        redirect: 'follow',
      }, timeoutMs)

      if (!res.ok) {
        errors.push(`[manifest ${mirror}] HTTP ${res.status}`)
        continue
      }
      const text = await res.text()
      const manifest = parseValidManifest(text)
      if (manifest === null) {
        errors.push(`[manifest ${mirror}] 返回内容不是合法的 manifest.json`)
        continue
      }

      const asset = manifest.assets[platformTarget]
      if (asset === undefined) {
        throw new Error(`版本 ${manifest.tag} 的 manifest.json 中缺少平台 ${platformTarget} 的产物`)
      }

      const latestVersion = normalizeVersion(manifest.version)
      await writeUpdateState({
        lastCheckedAt: now(),
        latestVersion,
        latestTag: manifest.tag,
        lastWorkingMirror: mirror,
      }, options.prunHome).catch(() => undefined)

      return {
        currentVersion,
        latestVersion,
        latestTag: manifest.tag,
        hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
        platformTarget,
        source: 'manifest',
        mirrorUsed: mirror,
        asset,
        publishedAt: manifest.publishedAt,
        releaseUrl: `https://github.com/${repo}/releases/tag/${manifest.tag}`,
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('manifest.json 中缺少平台')) {
        throw error
      }
      errors.push(`[manifest ${mirror}] ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 2. 次选通道：通过 github.com/releases/latest 的 302 Location 重定向探测 tag（同样不消耗 REST API 配额）。
  const resolvedTag = requestedTag ?? (await discoverTagViaRedirect(repo, currentVersion, fetchImpl, timeoutMs, errors))
  if (resolvedTag !== null) {
    const shaInfo = await fetchChecksumFromSums(repo, resolvedTag, platformTarget, mirrors, currentVersion, fetchImpl, timeoutMs, errors)
    if (shaInfo !== null) {
      const latestVersion = normalizeVersion(resolvedTag)
      await writeUpdateState({
        lastCheckedAt: now(),
        latestVersion,
        latestTag: resolvedTag,
        lastWorkingMirror: shaInfo.mirrorUsed,
      }, options.prunHome).catch(() => undefined)

      return {
        currentVersion,
        latestVersion,
        latestTag: resolvedTag,
        hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
        platformTarget,
        source: 'redirect',
        mirrorUsed: shaInfo.mirrorUsed,
        asset: shaInfo.asset,
        releaseUrl: `https://github.com/${repo}/releases/tag/${resolvedTag}`,
      }
    }
  }

  // 3. 最后兜底：GitHub REST API（严格遵守 ETag 304 复用与 403/429 冷却退避）。
  const apiFallback = await checkViaGitHubApiFallback({
    repo,
    currentVersion,
    requestedTag,
    platformTarget,
    mirrors,
    cachedState,
    prunHome: options.prunHome,
    fetchImpl,
    timeoutMs,
    now,
    env,
    errors,
  })
  if (apiFallback !== null) {
    return apiFallback
  }

  throw new Error(`检查更新失败，所有通道均不可用：${errors.slice(0, 6).join('；')}`)
}

/**
 * 执行 `prun` CLI 原地自更新（下载压缩包 → SHA-256 校验 → 解压 → 原子替换 → Daemon 协同）。
 *
 * @param options 更新选项
 * @returns 更新执行结果
 * @throws 当校验失败、处于源码模式且未显式指定目标路径，或文件替换失败时抛出错误
 */
export async function performSelfUpdate(options: PerformUpdateOptions = {}): Promise<PerformUpdateResult> {
  const repo = options.repo ?? PRUN_REPO
  const log = options.onProgress ?? (() => undefined)
  const fetchImpl = options.fetchImpl ?? fetch
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 120_000
  const env = options.env ?? process.env

  log('正在检查最新版本…')
  const check = await checkForUpdate(options)

  const targetBinaryPath = resolveTargetBinaryPath(options.targetBinaryPath)

  if (!check.hasUpdate && options.force !== true) {
    return {
      updated: false,
      skippedReason: 'up-to-date',
      previousVersion: check.currentVersion,
      newVersion: check.latestVersion,
      tag: check.latestTag,
      binaryPath: targetBinaryPath,
      mirrorUsed: check.mirrorUsed,
      sha256: check.asset.sha256,
      daemonAction: 'skipped',
      activeRuns: 0,
      message: `当前已是最新版本 v${check.currentVersion}（目标 ${check.latestTag}）`,
    }
  }

  // 防止开发态 `bun run src/index.ts update` 误覆写用户本机的 bun 解释器。
  const targetBase = basename(targetBinaryPath).toLowerCase()
  if ((targetBase === 'bun' || targetBase === 'bun.exe') && options.targetBinaryPath === undefined) {
    throw new Error(
      `当前正通过 Bun 源码模式运行（${targetBinaryPath}），为安全起见拒绝覆写 bun 自身。请使用已编译的 prun 单文件二进制执行更新，或传入 --target-path <路径> 指定目标文件。`,
    )
  }

  const cachedState = await readUpdateState(options.prunHome)
  const mirrors = resolveMirrorList({
    mirror: options.mirror,
    direct: options.direct,
    lastWorkingMirror: check.mirrorUsed !== DIRECT_MIRROR ? check.mirrorUsed : cachedState.lastWorkingMirror,
    env,
  })

  const rawAssetUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(check.latestTag)}/${encodeURIComponent(check.asset.filename)}`
  const workDir = await mkdtemp(join(os.tmpdir(), 'prun-update-'))

  try {
    const archivePath = join(workDir, check.asset.filename)
    let downloadedMirror: string | null = null
    let computedHash = ''
    const downloadErrors: string[] = []

    for (const mirror of mirrors) {
      const url = buildMirroredUrl(rawAssetUrl, mirror)
      log(`正在通过 ${mirror === DIRECT_MIRROR ? 'GitHub 官方直连' : mirror} 下载 ${check.asset.filename}…`)
      try {
        const res = await fetchWithTimeout(fetchImpl, url, {
          headers: { 'User-Agent': `prun/${check.currentVersion}` },
          redirect: 'follow',
        }, downloadTimeoutMs)
        if (!res.ok) {
          downloadErrors.push(`[${mirror}] HTTP ${res.status}`)
          continue
        }
        const bytes = new Uint8Array(await res.arrayBuffer())
        if (bytes.byteLength === 0) {
          downloadErrors.push(`[${mirror}] 下载文件为空`)
          continue
        }

        const hasher = new Bun.CryptoHasher('sha256')
        hasher.update(bytes)
        computedHash = hasher.digest('hex').toLowerCase()

        if (computedHash !== check.asset.sha256.toLowerCase()) {
          downloadErrors.push(
            `[${mirror}] SHA-256 校验不匹配（期望 ${check.asset.sha256.slice(0, 12)}…，实际 ${computedHash.slice(0, 12)}…）`,
          )
          continue
        }

        await writeFile(archivePath, bytes)
        downloadedMirror = mirror
        break
      } catch (error) {
        downloadErrors.push(`[${mirror}] ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (downloadedMirror === null) {
      throw new Error(`下载或校验 ${check.asset.filename} 失败：${downloadErrors.join('；')}`)
    }

    log(`SHA-256 校验通过（${computedHash.slice(0, 12)}…），正在解压并替换二进制…`)
    const extractDir = join(workDir, 'extract')
    await mkdir(extractDir, { recursive: true })
    await extractArchive(archivePath, extractDir, check.platformTarget)

    const binaryFilename = check.platformTarget.startsWith('windows-') ? 'prun.exe' : 'prun'
    const extractedBinary = join(extractDir, binaryFilename)
    const info = await stat(extractedBinary).catch(() => null)
    if (info === null || !info.isFile() || info.size === 0) {
      throw new Error(`压缩包中未找到有效可执行文件 ${binaryFilename}`)
    }

    await replaceBinaryAtomically(extractedBinary, targetBinaryPath, check.platformTarget.startsWith('windows-'))

    await writeUpdateState({
      lastWorkingMirror: downloadedMirror,
      latestVersion: check.latestVersion,
      latestTag: check.latestTag,
    }, options.prunHome).catch(() => undefined)

    // 协同处理可能正在运行的旧版 Daemon。
    const daemonResult = await coordinateDaemonAfterUpdate({
      daemonClient: options.daemonClient,
      newBinaryPath: targetBinaryPath,
      prunHome: options.prunHome,
      restartDaemon: options.restartDaemon === true,
      log,
    })

    const baseMsg = `已成功更新 prun：v${check.currentVersion} -> v${check.latestVersion}（来源：${downloadedMirror}）`
    const finalMessage = daemonResult.action === 'restarted'
      ? `${baseMsg}；已自动重启后台 Daemon 至新版本`
      : daemonResult.action === 'deferred'
        ? `${baseMsg}；检测到 ${daemonResult.activeRuns} 个运行中的服务，已保持它们不中断，请在合适时机执行 \`prun daemon restart\` 切换 Daemon 版本`
        : baseMsg

    return {
      updated: true,
      previousVersion: check.currentVersion,
      newVersion: check.latestVersion,
      tag: check.latestTag,
      binaryPath: targetBinaryPath,
      mirrorUsed: downloadedMirror,
      sha256: computedHash,
      daemonAction: daemonResult.action,
      activeRuns: daemonResult.activeRuns,
      message: finalMessage,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * 清理 Windows 原地更新遗留的 `prun.exe.old` 临时文件（静默执行，绝不抛出错误）。
 *
 * @param execPath 可选当前可执行文件路径（默认 `process.execPath`）
 */
export async function cleanupStaleWindowsBackup(execPath: string = process.execPath): Promise<void> {
  if (process.platform !== 'win32') return
  const oldPath = `${execPath}.old`
  await unlink(oldPath).catch(() => undefined)
}

/**
 * 启动一次低打扰的交互式更新检查句柄（24 小时缓存节流，静默忽略全部错误，绝不阻塞主命令）。
 *
 * 仅在以下条件全部满足时运行：
 * - 非 `--json` 模式、非 `mcp`/`update`/`daemon` 命令；
 * - 未设置 `PRUN_NO_UPDATE_CHECK=1` 且不在 CI 环境；
 * - 标准输出与标准错误均为交互式 TTY。
 *
 * @param options 节流检查上下文
 * @returns 返回一个收尾读取函数，在主命令结束后最多等待 180ms 取回升级提示（无新版本时返回 `null`）
 */
export function startPassiveUpdateCheck(options: {
  readonly cmd: string | undefined
  readonly asJson: boolean
  readonly prunHome?: string
  readonly env?: Record<string, string | undefined>
  readonly isTty?: boolean
}): () => Promise<PassiveUpdateNotice | null> {
  const env = options.env ?? process.env
  const isTty = options.isTty ?? (process.stdout.isTTY === true && process.stderr.isTTY === true)
  const skipCmds = new Set(['update', 'mcp', 'daemon', 'version', 'help'])

  if (
    options.asJson
    || !isTty
    || options.cmd === undefined
    || skipCmds.has(options.cmd)
    || env.PRUN_NO_UPDATE_CHECK === '1'
    || env.PRUN_NO_UPDATE_CHECK === 'true'
    || env.CI === 'true'
    || env.CI === '1'
  ) {
    return async () => null
  }

  const currentVersion = normalizeVersion(PRUN_VERSION)
  const task: Promise<PassiveUpdateNotice | null> = (async () => {
    try {
      const state = await readUpdateState(options.prunHome)
      const now = Date.now()

      // 若 24 小时缓存内已记录最新版本号，零网络开销直接返回提示判断。
      if (typeof state.lastCheckedAt === 'number' && now - state.lastCheckedAt < UPDATE_CHECK_INTERVAL_MS) {
        if (state.latestVersion && compareSemver(state.latestVersion, currentVersion) > 0) {
          return {
            currentVersion,
            latestVersion: state.latestVersion,
            latestTag: state.latestTag ?? `v${state.latestVersion}`,
          }
        }
        return null
      }

      // 超过 24 小时后发起短超时静默探测（仅走静态清单，不消耗 GitHub API 配额）。
      const res = await checkForUpdate({
        prunHome: options.prunHome,
        timeoutMs: 1_500,
        env,
      })
      if (res.hasUpdate) {
        return {
          currentVersion,
          latestVersion: res.latestVersion,
          latestTag: res.latestTag,
        }
      }
      return null
    } catch {
      return null
    }
  })()

  return async () => {
    try {
      return await Promise.race([
        task,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 180)),
      ])
    } catch {
      return null
    }
  }
}

/**
 * 在同目录通过临时文件原子替换目标二进制（Windows 自动执行 `.old` 交换与失败回滚）。
 *
 * @param newBinaryPath 解压得到的新版可执行文件路径
 * @param targetBinaryPath 待替换的现有可执行文件路径
 * @param isWindows 是否按 Windows 文件锁策略替换
 */
export async function replaceBinaryAtomically(
  newBinaryPath: string,
  targetBinaryPath: string,
  isWindows: boolean = process.platform === 'win32',
): Promise<void> {
  const targetDir = dirname(targetBinaryPath)
  await mkdir(targetDir, { recursive: true })
  const stagedPath = join(targetDir, `.${basename(targetBinaryPath)}.update.${process.pid}.${Date.now()}.tmp`)

  try {
    await copyFile(newBinaryPath, stagedPath)
    if (!isWindows) {
      await chmod(stagedPath, 0o755)
      await rename(stagedPath, targetBinaryPath)
      return
    }

    // Windows 无法直接覆盖正在运行中的 .exe，先将旧文件移到 .old，再将新文件移入原位。
    const backupPath = `${targetBinaryPath}.old`
    await unlink(backupPath).catch(() => undefined)
    const targetExists = (await stat(targetBinaryPath).catch(() => null)) !== null
    if (targetExists) {
      await rename(targetBinaryPath, backupPath)
    }
    try {
      await rename(stagedPath, targetBinaryPath)
    } catch (error) {
      // 替换失败时尽力回滚，避免留下残缺状态。
      if (targetExists) {
        await rename(backupPath, targetBinaryPath).catch(() => undefined)
      }
      throw error
    }
    // 若旧进程未锁住备份文件则顺手清理，锁住时留待下次启动由 cleanupStaleWindowsBackup 清理。
    await unlink(backupPath).catch(() => undefined)
  } catch (error) {
    await unlink(stagedPath).catch(() => undefined)
    throw error
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function parseValidManifest(rawText: string): ReleaseManifest | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<ReleaseManifest>
    if (
      parsed === null
      || typeof parsed !== 'object'
      || typeof parsed.version !== 'string'
      || typeof parsed.tag !== 'string'
      || parsed.assets === null
      || typeof parsed.assets !== 'object'
    ) {
      return null
    }
    return parsed as ReleaseManifest
  } catch {
    return null
  }
}

async function discoverTagViaRedirect(
  repo: string,
  currentVersion: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  errors: string[],
): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(fetchImpl, `https://github.com/${repo}/releases/latest`, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': `prun/${currentVersion}` },
    }, timeoutMs)
    const location = res.headers.get('location')
    if (location !== null) {
      const match = /\/releases\/tag\/([^/?#]+)/.exec(location)
      if (match !== null) {
        return decodeURIComponent(match[1]!)
      }
    }
    errors.push(`[redirect] HTTP ${res.status} 未包含 tag 重定向`)
    return null
  } catch (error) {
    errors.push(`[redirect] ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

async function fetchChecksumFromSums(
  repo: string,
  tag: string,
  platformTarget: PlatformTarget,
  mirrors: readonly string[],
  currentVersion: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  errors: string[],
): Promise<{ mirrorUsed: string; asset: ReleaseManifestAsset } | null> {
  const filename = getAssetFilename(platformTarget)
  const sumsRawUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/SHA256SUMS.txt`

  for (const mirror of mirrors) {
    const url = buildMirroredUrl(sumsRawUrl, mirror)
    try {
      const res = await fetchWithTimeout(fetchImpl, url, {
        headers: { 'User-Agent': `prun/${currentVersion}` },
        redirect: 'follow',
      }, timeoutMs)
      if (!res.ok) {
        errors.push(`[sums ${mirror}] HTTP ${res.status}`)
        continue
      }
      const text = await res.text()
      const map = parseSha256Sums(text)
      const sha256 = map[filename]
      if (sha256 !== undefined) {
        return {
          mirrorUsed: mirror,
          asset: { filename, sha256 },
        }
      }
      errors.push(`[sums ${mirror}] SHA256SUMS.txt 中未找到 ${filename}`)
    } catch (error) {
      errors.push(`[sums ${mirror}] ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return null
}

async function checkViaGitHubApiFallback(params: {
  readonly repo: string
  readonly currentVersion: string
  readonly requestedTag?: string
  readonly platformTarget: PlatformTarget
  readonly mirrors: readonly string[]
  readonly cachedState: UpdateStateCache
  readonly prunHome?: string
  readonly fetchImpl: typeof fetch
  readonly timeoutMs: number
  readonly now: () => number
  readonly env: Record<string, string | undefined>
  readonly errors: string[]
}): Promise<UpdateCheckResult | null> {
  const currentTime = params.now()

  // 若 GitHub API 处于限流冷却期，直接跳过请求并汇报剩余冷却时间。
  if (typeof params.cachedState.rateLimitResetAt === 'number' && currentTime < params.cachedState.rateLimitResetAt) {
    const waitSec = Math.max(1, Math.ceil((params.cachedState.rateLimitResetAt - currentTime) / 1000))
    params.errors.push(`[api] 处于 GitHub 限流冷却期（约 ${waitSec}s 后恢复），已跳过请求`)
    return null
  }

  const endpoint = params.requestedTag !== undefined
    ? `https://api.github.com/repos/${params.repo}/releases/tags/${encodeURIComponent(params.requestedTag)}`
    : `https://api.github.com/repos/${params.repo}/releases/latest`

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `prun/${params.currentVersion}`,
  }
  const token = params.env.GITHUB_TOKEN || params.env.GH_TOKEN
  if (typeof token === 'string' && token.trim().length > 0) {
    headers.Authorization = `Bearer ${token.trim()}`
  }
  if (params.requestedTag === undefined && params.cachedState.apiEtag) {
    headers['If-None-Match'] = params.cachedState.apiEtag
  }

  try {
    const res = await fetchWithTimeout(params.fetchImpl, endpoint, { headers }, params.timeoutMs)

    // HTTP 304 Not Modified：不计入 GitHub API 限流配额，直接复用本地缓存清单。
    if (res.status === 304 && params.cachedState.apiCachedManifest !== undefined) {
      const cached = params.cachedState.apiCachedManifest
      const asset = cached.assets[params.platformTarget]
      if (asset !== undefined) {
        const latestVersion = normalizeVersion(cached.version)
        await writeUpdateState({ lastCheckedAt: currentTime }, params.prunHome).catch(() => undefined)
        return {
          currentVersion: params.currentVersion,
          latestVersion,
          latestTag: cached.tag,
          hasUpdate: compareSemver(latestVersion, params.currentVersion) > 0,
          platformTarget: params.platformTarget,
          source: 'api-cache',
          mirrorUsed: params.cachedState.lastWorkingMirror ?? DIRECT_MIRROR,
          asset,
          publishedAt: cached.publishedAt,
          releaseUrl: `https://github.com/${params.repo}/releases/tag/${cached.tag}`,
        }
      }
    }

    // 处理 403 / 429 限流并持久化冷却截止时间，避免持续重试触发封禁。
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining')
      const retryAfter = res.headers.get('retry-after')
      const resetHeader = res.headers.get('x-ratelimit-reset')
      if (res.status === 429 || remaining === '0' || retryAfter !== null || resetHeader !== null) {
        const resetAt = computeRateLimitResetAt(currentTime, resetHeader, retryAfter)
        await writeUpdateState({ rateLimitResetAt: resetAt }, params.prunHome).catch(() => undefined)
        const waitSec = Math.max(1, Math.ceil((resetAt - currentTime) / 1000))
        params.errors.push(`[api] 触发 GitHub API 限流（HTTP ${res.status}），已进入 ${waitSec}s 冷却退避`)
        return null
      }
    }

    if (!res.ok) {
      params.errors.push(`[api] HTTP ${res.status}`)
      return null
    }

    const payload = (await res.json()) as {
      tag_name?: string
      published_at?: string
    }
    if (typeof payload.tag_name !== 'string' || payload.tag_name.trim().length === 0) {
      params.errors.push('[api] 响应缺少 tag_name')
      return null
    }

    const tag = payload.tag_name.trim()
    const shaInfo = await fetchChecksumFromSums(
      params.repo,
      tag,
      params.platformTarget,
      params.mirrors,
      params.currentVersion,
      params.fetchImpl,
      params.timeoutMs,
      params.errors,
    )
    if (shaInfo === null) return null

    const latestVersion = normalizeVersion(tag)
    const manifest: ReleaseManifest = {
      schemaVersion: 1,
      version: latestVersion,
      tag,
      repo: params.repo,
      publishedAt: payload.published_at,
      assets: { [params.platformTarget]: shaInfo.asset },
    }

    const etag = res.headers.get('etag') ?? undefined
    await writeUpdateState({
      lastCheckedAt: currentTime,
      latestVersion,
      latestTag: tag,
      lastWorkingMirror: shaInfo.mirrorUsed,
      ...(params.requestedTag === undefined ? { apiEtag: etag, apiCachedManifest: manifest } : {}),
      rateLimitResetAt: undefined,
    }, params.prunHome).catch(() => undefined)

    return {
      currentVersion: params.currentVersion,
      latestVersion,
      latestTag: tag,
      hasUpdate: compareSemver(latestVersion, params.currentVersion) > 0,
      platformTarget: params.platformTarget,
      source: 'api',
      mirrorUsed: shaInfo.mirrorUsed,
      asset: shaInfo.asset,
      publishedAt: payload.published_at,
      releaseUrl: `https://github.com/${params.repo}/releases/tag/${tag}`,
    }
  } catch (error) {
    params.errors.push(`[api] ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

function computeRateLimitResetAt(
  nowMs: number,
  resetHeader: string | null,
  retryAfterHeader: string | null,
): number {
  if (retryAfterHeader !== null) {
    const seconds = Number.parseInt(retryAfterHeader, 10)
    if (Number.isFinite(seconds) && seconds > 0) {
      return nowMs + Math.min(seconds * 1000, MAX_RATE_LIMIT_COOLDOWN_MS)
    }
  }
  if (resetHeader !== null) {
    const epochSec = Number.parseInt(resetHeader, 10)
    if (Number.isFinite(epochSec) && epochSec > 0) {
      const target = epochSec * 1000 + 2_000
      if (target > nowMs) {
        return Math.min(target, nowMs + MAX_RATE_LIMIT_COOLDOWN_MS)
      }
    }
  }
  return nowMs + DEFAULT_RATE_LIMIT_COOLDOWN_MS
}

function resolveTargetBinaryPath(overridePath?: string): string {
  if (typeof overridePath === 'string' && overridePath.trim().length > 0) {
    return resolve(overridePath.trim())
  }
  return resolve(process.execPath)
}

async function extractArchive(
  archivePath: string,
  destDir: string,
  platformTarget: PlatformTarget,
): Promise<void> {
  if (!platformTarget.startsWith('windows-')) {
    const proc = Bun.spawnSync(['tar', '-xzf', archivePath, '-C', destDir], {
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    })
    if (proc.exitCode !== 0) {
      throw new Error(`解压 tar.gz 失败：${proc.stderr.toString('utf8').trim() || `exit=${proc.exitCode}`}`)
    }
    return
  }

  // Windows 10+ 内置 bsdtar 支持解压 zip；不可用时回退至 PowerShell Expand-Archive。
  const tarTry = Bun.spawnSync(['tar', '-xf', archivePath, '-C', destDir], {
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  if (tarTry.exitCode === 0) return

  const psCmd = `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${destDir.replaceAll("'", "''")}' -Force`
  const psTry = Bun.spawnSync(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', psCmd], {
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  if (psTry.exitCode !== 0) {
    throw new Error(`解压 zip 失败：${psTry.stderr.toString('utf8').trim() || `exit=${psTry.exitCode}`}`)
  }
}

async function coordinateDaemonAfterUpdate(params: {
  readonly daemonClient?: DaemonClient
  readonly newBinaryPath: string
  readonly prunHome?: string
  readonly restartDaemon: boolean
  readonly log: (msg: string) => void
}): Promise<{ action: 'not-running' | 'restarted' | 'deferred'; activeRuns: number }> {
  if (params.daemonClient === undefined) {
    return { action: 'not-running', activeRuns: 0 }
  }
  const alive = await params.daemonClient.probe()
  if (alive === null) {
    return { action: 'not-running', activeRuns: 0 }
  }

  const activeRuns = Number(alive.health.activeRuns ?? 0)
  if (activeRuns > 0 && !params.restartDaemon) {
    return { action: 'deferred', activeRuns }
  }

  params.log('正在重启后台 Daemon 以切换到新版本…')
  const targetPid = Number(alive.health.pid ?? 0)
  await params.daemonClient.requestJson('POST', '/api/daemon/shutdown', {}, { autoStart: false })
  const adapter = createPlatformAdapter()
  for (let i = 0; i < 60; i += 1) {
    const httpDown = (await params.daemonClient.probe()) === null
    const pidDown = targetPid <= 0 || !(await adapter.isPidAlive(targetPid))
    if (httpDown && pidDown) break
    await Bun.sleep(150)
  }

  // 使用刚替换完成的新二进制重新拉起后台 Daemon。
  const restartArgs = ['daemon', 'start']
  if (params.prunHome) {
    restartArgs.push('--home', params.prunHome)
  }
  Bun.spawnSync([params.newBinaryPath, ...restartArgs], {
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
  })
  return { action: 'restarted', activeRuns }
}
