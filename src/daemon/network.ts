/**
 * 局域网访问网络地址探测、私网白名单校验与持久化访问令牌管理（参见 ADR-0005）。
 *
 * @module daemon/network
 */

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { dirname } from 'node:path'

/**
 * 判断绑定主机地址是否为全网卡通配地址（`0.0.0.0` / `::`）。
 *
 * @param host 绑定主机地址
 * @returns 通配地址返回 `true`
 */
export function isWildcardBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === '0.0.0.0' || normalized === '::' || normalized === '[::]'
}

/**
 * 判断主机地址是否为回环地址。
 *
 * @param host 主机名或 IP
 * @returns 回环地址返回 `true`
 */
export function isLoopbackHostname(host: string): boolean {
  const normalized = normalizeHostname(host)
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

/**
 * 枚举本机所有活跃的非回环 IPv4 局域网地址（优先排列 RFC1918 私网地址）。
 *
 * @returns 去重且排序后的 IPv4 地址数组
 */
export function listLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces()
  const privateIps: string[] = []
  const otherIps: string[] = []

  for (const entries of Object.values(nets)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (entry.internal) continue
      const isV4 = entry.family === 'IPv4' || (entry.family as unknown) === 4
      if (!isV4 || !entry.address) continue
      if (isPrivateIpv4(entry.address)) {
        if (!privateIps.includes(entry.address)) privateIps.push(entry.address)
      } else if (!otherIps.includes(entry.address)) {
        otherIps.push(entry.address)
      }
    }
  }

  return [...privateIps, ...otherIps]
}

/**
 * 判断 IPv4 字符串是否属于私有局域网或本机链路地址段。
 *
 * 涵盖：RFC1918（`10/8`、`172.16/12`、`192.168/16`）、Link-Local（`169.254/16`）与 CGNAT/Tailscale（`100.64/10`）。
 *
 * @param ip IPv4 字符串
 * @returns 属于私网段返回 `true`
 */
export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false
  }
  const [a, b] = parts as [number, number, number, number]
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/**
 * 校验 HTTP `Host` 请求头是否在允许范围内（防 DNS Rebinding）。
 *
 * @param hostHeader HTTP `Host` 请求头原文
 * @param configuredHost Daemon 监听的主机配置
 * @param lanEnabled 是否开启局域网模式
 * @param localIps 当前本机局域网 IP 列表
 * @returns 允许访问返回 `true`
 */
export function isAllowedHostHeader(
  hostHeader: string,
  configuredHost: string,
  lanEnabled: boolean,
  localIps: readonly string[] = [],
): boolean {
  const hostname = extractHostnameFromHostHeader(hostHeader)
  if (hostname.length === 0) return false
  if (isLoopbackHostname(hostname)) return true
  if (!isWildcardBindHost(configuredHost) && hostname === normalizeHostname(configuredHost)) {
    return true
  }
  if (!lanEnabled) return false

  if (localIps.includes(hostname)) return true
  if (isPrivateIpv4(hostname)) return true
  if (hostname.endsWith('.local') && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/.test(hostname)) {
    return true
  }
  const machineHost = os.hostname().toLowerCase()
  if (machineHost.length > 0 && hostname === machineHost) return true
  return false
}

/**
 * 校验 HTTP `Origin` 请求头是否与当前 Daemon 同源或命中白名单（防跨站 CSRF）。
 *
 * @param originHeader HTTP `Origin` 请求头原文
 * @param actualPort Daemon 实际监听端口
 * @param configuredHost Daemon 监听的主机配置
 * @param lanEnabled 是否开启局域网模式
 * @param devOrigin 可选开发联调 Origin（如 Vite dev server）
 * @param localIps 当前本机局域网 IP 列表
 * @returns 允许返回 `true`
 */
export function isAllowedOriginHeader(
  originHeader: string,
  actualPort: number,
  configuredHost: string,
  lanEnabled: boolean,
  devOrigin = '',
  localIps: readonly string[] = [],
): boolean {
  if (devOrigin.length > 0 && originHeader === devOrigin) {
    return true
  }
  try {
    const parsed = new URL(originHeader)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const originPort = parsed.port.length > 0
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80
    if (originPort !== actualPort) return false
    return isAllowedHostHeader(parsed.hostname, configuredHost, lanEnabled, localIps)
  } catch {
    return false
  }
}

/**
 * 读取已持久化的局域网访问令牌（文件不存在或为空时返回 `null`）。
 *
 * @param tokenFile 令牌文件路径（通常为 `~/.prun/lan-token`）
 * @returns 访问令牌字符串或 `null`
 */
export async function readSavedLanToken(tokenFile: string): Promise<string | null> {
  try {
    const raw = (await readFile(tokenFile, 'utf8')).trim()
    return raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

/**
 * 读取或首次自动生成高强度随机局域网访问令牌，并以 `0o600` 权限原子落盘。
 *
 * @param tokenFile 令牌文件路径（通常为 `~/.prun/lan-token`）
 * @returns 生效的访问令牌
 */
export async function loadOrCreateLanToken(tokenFile: string): Promise<string> {
  const existing = await readSavedLanToken(tokenFile)
  if (existing !== null) return existing

  const token = randomBytes(24).toString('base64url')
  await mkdir(dirname(tokenFile), { recursive: true })
  const tempPath = `${tokenFile}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(tempPath, `${token}\n`, 'utf8')
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600).catch(() => undefined)
    }
    await rename(tempPath, tokenFile)
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
  return token
}

function extractHostnameFromHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase()
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    return end === -1 ? '' : trimmed.slice(1, end)
  }
  return (trimmed.split(':')[0] ?? '').trim()
}

function normalizeHostname(host: string): string {
  const trimmed = host.trim().toLowerCase()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}
