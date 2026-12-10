/**
 * 项目级自定义环境变量与 `.env` 文件解析工具。
 *
 * 覆盖优先级（由低到高）：
 * `系统/mise 运行时环境` < `ProjectSetting.envFile（显式指定）` < `ProjectSetting.env（显式键值）`。
 *
 * @module core/env
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

/** 单项目允许配置的环境变量条数上限。 */
const MAX_ENV_ENTRIES = 200
/** 单条环境变量值最大长度。 */
const MAX_ENV_VALUE_LENGTH = 8_192
/** 合法环境变量键名正则（POSIX/Windows 通用）。 */
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/
/** 识别敏感环境变量键名的关键字模式（用于 UI 默认掩码展示）。 */
const SENSITIVE_KEY_PATTERN = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH)/i

/**
 * 判断某个环境变量键名是否属于敏感字段（供 UI 默认掩码展示）。
 *
 * @param key 环境变量名
 * @returns 若命中敏感关键字返回 `true`
 */
export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key)
}

/**
 * 清洗并验证环境变量映射表，过滤空键、非法字符与超长条目。
 *
 * @param raw 原始输入对象
 * @returns 规范化后的字符串键值对映射
 */
export function sanitizeEnvMap(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const out: Record<string, string> = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_ENV_ENTRIES) break
    const key = rawKey.trim()
    if (!ENV_KEY_PATTERN.test(key)) continue
    if (typeof rawVal !== 'string' && typeof rawVal !== 'number' && typeof rawVal !== 'boolean') {
      continue
    }
    const val = String(rawVal)
    if (val.includes('\0') || val.length > MAX_ENV_VALUE_LENGTH) continue
    out[key] = val
    count += 1
  }
  return out
}

/**
 * 解析标准 `.env` 文本内容为环境变量键值对。
 *
 * 支持特性：
 * - 空行与 `#` 注释行；
 * - 可选 `export ` 前缀；
 * - 单引号（原样字面值）、双引号（支持 `\n`、`\r`、`\t`、`\"`、`\\` 转义）及无引号值（自动剥离行尾 ` # comment`）。
 *
 * @param text `.env` 文件或粘贴文本内容
 * @returns 解析出的键值对映射
 */
export function parseDotEnvText(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue

    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue

    const key = line.slice(0, eqIndex).trim()
    if (!ENV_KEY_PATTERN.test(key)) continue

    let rawValue = line.slice(eqIndex + 1).trim()
    let value: string

    if (rawValue.startsWith('"')) {
      const endQuote = findClosingDoubleQuote(rawValue)
      const inner = endQuote !== -1 ? rawValue.slice(1, endQuote) : rawValue.slice(1)
      value = unescapeDoubleQuoted(inner)
    } else if (rawValue.startsWith("'")) {
      const endQuote = rawValue.indexOf("'", 1)
      value = endQuote !== -1 ? rawValue.slice(1, endQuote) : rawValue.slice(1)
    } else {
      // 无引号值支持行内空格后跟 `#` 注释。
      const commentIdx = rawValue.search(/\s+#/)
      if (commentIdx !== -1) {
        rawValue = rawValue.slice(0, commentIdx)
      }
      value = rawValue.trim()
    }

    if (!value.includes('\0') && value.length <= MAX_ENV_VALUE_LENGTH) {
      result[key] = value
    }
  }

  return result
}

/**
 * 加载单个项目的有效环境变量覆盖表（`envFile` < 显式 `env`）。
 *
 * @param options 项目目录、启动目录及项目设置中的 `envFile` 与 `env`
 * @returns 合并后的环境变量键值对
 * @throws 当显式配置的 `envFile` 不存在或不可读时抛出错误
 */
export async function loadProjectEnvOverrides(options: {
  readonly projectDir: string
  readonly launchCwd: string
  readonly envFile?: string | null
  readonly env?: Readonly<Record<string, string>> | null
}): Promise<Record<string, string>> {
  const merged: Record<string, string> = {}

  const envFile = typeof options.envFile === 'string' ? options.envFile.trim() : ''
  if (envFile.length > 0) {
    const candidates = isAbsolute(envFile)
      ? [envFile]
      : [resolve(options.projectDir, envFile), resolve(options.launchCwd, envFile)]

    let resolvedFile: string | null = null
    for (const candidate of candidates) {
      const info = await stat(candidate).catch(() => null)
      if (info !== null && info.isFile()) {
        resolvedFile = candidate
        break
      }
    }
    if (resolvedFile === null) {
      throw new Error(`找不到项目配置的环境变量文件：${envFile}`)
    }
    const content = await readFile(resolvedFile, 'utf8')
    Object.assign(merged, parseDotEnvText(content))
  }

  if (options.env !== null && options.env !== undefined) {
    Object.assign(merged, sanitizeEnvMap(options.env))
  }

  return merged
}

function findClosingDoubleQuote(rawValue: string): number {
  let escaped = false
  for (let i = 1; i < rawValue.length; i += 1) {
    const ch = rawValue[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"') return i
  }
  return -1
}

function unescapeDoubleQuoted(value: string): string {
  return value.replace(/\\([nrt"\\])/g, (_match, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n'
      case 'r':
        return '\r'
      case 't':
        return '\t'
      case '"':
        return '"'
      case '\\':
        return '\\'
      default:
        return ch
    }
  })
}
