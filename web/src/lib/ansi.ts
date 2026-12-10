/**
 * 轻量高性能 ANSI SGR 终端着色解析器与日志行构建工具。
 *
 * 支持标准 16 色、高亮色、256 色（`38;5;n` / `48;5;n`）、TrueColor（`38;2;r;g;b`）、
 * 粗体、弱化、斜体、下划线、删除线，且支持一键纯文本模式。
 */

import type { LogChunk } from '../types'

export interface AnsiStyle {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
}

export interface AnsiSpan {
  text: string
  style: AnsiStyle
}

export interface ParsedLogLine {
  readonly index: number
  readonly timestamp: number
  readonly stream: 'o' | 'e'
  readonly raw: string
  readonly plain: string
  readonly level: 'error' | 'warn' | 'info'
}

const ANSI_SGR_REGEX = /\u001b\[([0-9;]*)m/g
const ANSI_OTHER_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const STANDARD_COLORS = [
  '#18181b', '#ef4444', '#22c55e', '#eab308',
  '#3b82f6', '#a855f7', '#06b6d4', '#e4e4e7',
]

const BRIGHT_COLORS = [
  '#71717a', '#f87171', '#4ade80', '#facc15',
  '#60a5fa', '#c084fc', '#22d3ee', '#fafafa',
]

function ansi256ToCss(code: number): string {
  if (code < 0 || code > 255) return '#e4e4e7'
  if (code < 8) return STANDARD_COLORS[code]!
  if (code < 16) return BRIGHT_COLORS[code - 8]!
  if (code >= 232) {
    const level = 8 + (code - 232) * 10
    return `rgb(${level}, ${level}, ${level})`
  }
  const idx = code - 16
  const r = Math.floor(idx / 36)
  const g = Math.floor((idx % 36) / 6)
  const b = idx % 6
  const toChannel = (v: number) => (v === 0 ? 0 : 55 + v * 40)
  return `rgb(${toChannel(r)}, ${toChannel(g)}, ${toChannel(b)})`
}

export function stripAnsiText(text: string): string {
  return text.replace(ANSI_OTHER_REGEX, '')
}

/**
 * 将单行含 ANSI 控制序列的日志解析为带样式的渲染片段数组。
 */
export function parseAnsiLine(raw: string): AnsiSpan[] {
  const cleaned = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-ln-~]/g, '')
  const spans: AnsiSpan[] = []
  let style: AnsiStyle = {}
  let lastIdx = 0
  let match: RegExpExecArray | null

  ANSI_SGR_REGEX.lastIndex = 0
  while ((match = ANSI_SGR_REGEX.exec(cleaned)) !== null) {
    if (match.index > lastIdx) {
      spans.push({ text: cleaned.slice(lastIdx, match.index), style: { ...style } })
    }
    const codes = (match[1] ?? '')
      .split(';')
      .map((s) => (s === '' ? 0 : Number(s)))
      .filter((n) => Number.isFinite(n))

    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i]!
      if (code === 0) {
        style = {}
      } else if (code === 1) {
        style.bold = true
      } else if (code === 2) {
        style.dim = true
      } else if (code === 3) {
        style.italic = true
      } else if (code === 4) {
        style.underline = true
      } else if (code === 9) {
        style.strike = true
      } else if (code === 22) {
        style.bold = false
        style.dim = false
      } else if (code === 23) {
        style.italic = false
      } else if (code === 24) {
        style.underline = false
      } else if (code === 29) {
        style.strike = false
      } else if (code >= 30 && code <= 37) {
        style.fg = STANDARD_COLORS[code - 30]
      } else if (code === 39) {
        style.fg = undefined
      } else if (code >= 40 && code <= 47) {
        style.bg = STANDARD_COLORS[code - 40]
      } else if (code === 49) {
        style.bg = undefined
      } else if (code >= 90 && code <= 97) {
        style.fg = BRIGHT_COLORS[code - 90]
      } else if (code >= 100 && code <= 107) {
        style.bg = BRIGHT_COLORS[code - 100]
      } else if (code === 38 || code === 48) {
        const mode = codes[i + 1]
        let color: string | undefined
        if (mode === 5 && codes[i + 2] !== undefined) {
          color = ansi256ToCss(codes[i + 2]!)
          i += 2
        } else if (mode === 2 && codes[i + 4] !== undefined) {
          color = `rgb(${codes[i + 2]}, ${codes[i + 3]}, ${codes[i + 4]})`
          i += 4
        }
        if (color !== undefined) {
          if (code === 38) style.fg = color
          else style.bg = color
        }
      }
    }
    lastIdx = match.index + match[0].length
  }

  if (lastIdx < cleaned.length) {
    spans.push({ text: cleaned.slice(lastIdx), style: { ...style } })
  }
  return spans.length === 0 ? [{ text: '', style: {} }] : spans
}

/** 根据内容与流类型推断日志级别（供 `WARN & ERROR` 过滤器使用）。 */
function detectLevel(stream: 'o' | 'e', plain: string): 'error' | 'warn' | 'info' {
  if (
    /\b(?:ERROR|FATAL|SEVERE|Exception|Caused by:|APPLICATION FAILED TO START|BUILD FAILURE|EADDRINUSE)\b/.test(plain)
  ) {
    return 'error'
  }
  if (/\b(?:WARN|WARNING)\b/i.test(plain)) {
    return 'warn'
  }
  if (stream === 'e' && plain.trim().length > 0 && !/^(?:SLF4J|WARNING:)/.test(plain.trim())) {
    return 'error'
  }
  return 'info'
}

/**
 * 将流式 `LogChunk[]` 拆分为逐行结构化数组（保留不完整尾部行拼接能力）。
 */
export function chunksToLines(chunks: readonly LogChunk[]): ParsedLogLine[] {
  const lines: ParsedLogLine[] = []
  let pending: { t: number; s: 'o' | 'e'; raw: string } | null = null

  const pushLine = (t: number, s: 'o' | 'e', raw: string) => {
    const cleanRaw = raw.replace(/\r$/, '')
    const plain = stripAnsiText(cleanRaw)
    lines.push({
      index: lines.length,
      timestamp: t,
      stream: s,
      raw: cleanRaw,
      plain,
      level: detectLevel(s, plain),
    })
  }

  for (const chunk of chunks) {
    const parts = chunk.d.split('\n')
    for (let i = 0; i < parts.length; i += 1) {
      const segment = parts[i]!
      const isLast = i === parts.length - 1
      if (pending !== null) {
        if (pending.s === chunk.s) {
          pending.raw += segment
        } else {
          pushLine(pending.t, pending.s, pending.raw)
          pending = { t: chunk.t, s: chunk.s, raw: segment }
        }
        if (!isLast) {
          pushLine(pending.t, pending.s, pending.raw)
          pending = null
        }
      } else if (!isLast) {
        pushLine(chunk.t, chunk.s, segment)
      } else if (segment.length > 0) {
        pending = { t: chunk.t, s: chunk.s, raw: segment }
      }
    }
  }

  if (pending !== null && pending.raw.length > 0) {
    pushLine(pending.t, pending.s, pending.raw)
  }

  return lines
}

export function formatTimestamp(ms: number): string {
  if (!ms) return '--:--:--.---'
  const d = new Date(ms)
  const p2 = (n: number) => String(n).padStart(2, '0')
  const p3 = (n: number) => String(n).padStart(3, '0')
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`
}
