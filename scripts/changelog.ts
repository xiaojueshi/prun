/**
 * `CHANGELOG.md` 自动生成、增量更新与 Release Notes 提取脚本（Keep a Changelog + Conventional Commits）。
 *
 * 子命令：
 * - `generate`：扫描指定 Git 范围的提交并生成/更新 `CHANGELOG.md`：
 *   `bun run scripts/changelog.ts generate [--version 0.2.0] [--from v0.1.0] [--to HEAD] [--dry-run]`
 * - `extract`：从 `CHANGELOG.md` 提取指定版本的变更段落（供 GitHub Release 自动引用）：
 *   `bun run scripts/changelog.ts extract --version v0.2.0 [--out release-notes.md]`
 *
 * @module scripts/changelog
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PRUN_GITHUB_URL } from '../src/shared/version.ts'

/** 规范化后的单条 Git 提交记录。 */
export interface ParsedCommit {
  readonly hash: string
  readonly shortHash: string
  readonly type: string
  readonly scope: string | null
  readonly breaking: boolean
  readonly description: string
}

/** Changelog 分组名称定义（按展示顺序排列）。 */
const SECTION_ORDER: ReadonlyArray<{ readonly key: string; readonly title: string }> = [
  { key: 'breaking', title: '破坏性变更 (Breaking Changes)' },
  { key: 'added', title: '新增 (Added)' },
  { key: 'fixed', title: '修复 (Fixed)' },
  { key: 'changed', title: '优化与变更 (Changed)' },
  { key: 'maintenance', title: '文档与工程 (Maintenance)' },
]

const CHANGELOG_HEADER = `# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本 (SemVer)](https://semver.org/lang/zh-CN/) 规范。
提交记录通过 \`bun run changelog\` / \`bun run release <version>\` 自动归类生成，并在发布时同步至 GitHub Release Notes。
`

const ROOT_DIR = resolve(import.meta.dirname, '..')
const DEFAULT_CHANGELOG_PATH = join(ROOT_DIR, 'CHANGELOG.md')

/**
 * 解析单行 Conventional Commit 标题（例如 `feat(lan): 新增局域网访问模式`）。
 *
 * @param hash 完整提交哈希
 * @param subject 提交标题首行
 * @returns 解析结果；若属于自动发版提交或空行返回 `null`
 */
export function parseConventionalCommit(hash: string, subject: string): ParsedCommit | null {
  const trimmed = subject.trim()
  if (trimmed.length === 0) return null
  // 过滤自动发版自身 commit，避免 Changelog 中出现无意义的循环条目。
  if (/^chore\(release\):/i.test(trimmed) || /^Merge /i.test(trimmed)) {
    return null
  }

  const shortHash = hash.slice(0, 7)
  const match = /^([a-zA-Z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/.exec(trimmed)
  if (match === null) {
    return {
      hash,
      shortHash,
      type: 'other',
      scope: null,
      breaking: false,
      description: trimmed,
    }
  }

  return {
    hash,
    shortHash,
    type: match[1]!.toLowerCase(),
    scope: match[2]?.trim() || null,
    breaking: match[3] === '!',
    description: match[4]!.trim(),
  }
}

/**
 * 将解析后的提交列表渲染为单个版本的 Keep a Changelog Markdown 段落。
 *
 * @param version 版本号（不含 `v` 前缀，或 `'Unreleased'`）
 * @param date 发布日期（`YYYY-MM-DD`，`Unreleased` 时忽略）
 * @param commits 提交列表
 * @param repoUrl 仓库地址（用于生成 commit 链接）
 * @returns 渲染好的版本 Markdown 段落
 */
export function renderVersionSection(
  version: string,
  date: string,
  commits: readonly ParsedCommit[],
  repoUrl: string = PRUN_GITHUB_URL,
): string {
  const cleanVer = version.trim().replace(/^v/i, '')
  const heading = cleanVer.toLowerCase() === 'unreleased'
    ? '## [Unreleased]'
    : `## [${cleanVer}] - ${date}`

  const buckets = new Map<string, ParsedCommit[]>()
  for (const commit of commits) {
    const group = classifyCommit(commit)
    const list = buckets.get(group) ?? []
    list.push(commit)
    buckets.set(group, list)
  }

  const lines: string[] = [heading]
  let anyItem = false

  for (const section of SECTION_ORDER) {
    const entries = buckets.get(section.key)
    if (entries === undefined || entries.length === 0) continue
    anyItem = true
    lines.push('', `### ${section.title}`, '')
    for (const entry of entries) {
      const scopePrefix = entry.scope ? `**${entry.scope}**: ` : ''
      const commitLink = entry.hash.length >= 7
        ? ` ([${entry.shortHash}](${repoUrl}/commit/${entry.hash}))`
        : ''
      lines.push(`- ${scopePrefix}${entry.description}${commitLink}`)
    }
  }

  if (!anyItem) {
    lines.push('', '### 文档与工程 (Maintenance)', '', '- 例行维护与版本发布。')
  }

  return `${lines.join('\n')}\n`
}

/**
 * 将指定版本段落插入或原地更新至 `CHANGELOG.md` 文本中（完整保留其余历史版本与人工编辑内容）。
 *
 * @param existingContent 现有 `CHANGELOG.md` 原文（文件不存在时可传空字符串）
 * @param version 目标版本号（如 `0.2.0` 或 `Unreleased`）
 * @param sectionMarkdown 由 {@link renderVersionSection} 渲染出的新段落
 * @returns 更新后的完整 `CHANGELOG.md` 内容
 */
export function upsertChangelogSection(
  existingContent: string,
  version: string,
  sectionMarkdown: string,
): string {
  const cleanVer = version.trim().replace(/^v/i, '')
  const normalizedSection = sectionMarkdown.trimEnd()
  const base = existingContent.trim().length === 0 ? `${CHANGELOG_HEADER}\n` : existingContent

  const escaped = escapeRegExp(cleanVer)
  const existingRe = new RegExp(
    `^## \\[${escaped}\\][^\\n]*\\n[\\s\\S]*?(?=^## \\[|\\Z)`,
    'm',
  )
  // JS 正则不支持 \Z，改用显式查找起止行号，更直观可靠。
  void existingRe

  const lines = base.replace(/\r\n/g, '\n').split('\n')
  const headingRe = new RegExp(`^## \\[${escaped}\\](?:\\s+-\\s+.*)?$`, 'i')
  const startIdx = lines.findIndex((line) => headingRe.test(line.trim()))

  if (startIdx !== -1) {
    let endIdx = lines.length
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      if (/^## \[/.test(lines[i]!)) {
        endIdx = i
        break
      }
    }
    const before = lines.slice(0, startIdx).join('\n').trimEnd()
    const after = lines.slice(endIdx).join('\n').trimStart()
    return [before, normalizedSection, after].filter((part) => part.length > 0).join('\n\n') + '\n'
  }

  // 若目标版本尚不存在，插在第一个 `## [` 版本标题之前（若有 `[Unreleased]` 且当前发布正式版，则插在其后）。
  const firstHeadingIdx = lines.findIndex((line) => /^## \[/.test(line.trim()))
  if (firstHeadingIdx === -1) {
    return `${base.trimEnd()}\n\n${normalizedSection}\n`
  }

  let insertIdx = firstHeadingIdx
  if (cleanVer.toLowerCase() !== 'unreleased' && /^## \[Unreleased\]/i.test(lines[firstHeadingIdx]!.trim())) {
    insertIdx = lines.length
    for (let i = firstHeadingIdx + 1; i < lines.length; i += 1) {
      if (/^## \[/.test(lines[i]!)) {
        insertIdx = i
        break
      }
    }
  }

  const before = lines.slice(0, insertIdx).join('\n').trimEnd()
  const after = lines.slice(insertIdx).join('\n').trimStart()
  return [before, normalizedSection, after].filter((part) => part.length > 0).join('\n\n') + '\n'
}

/**
 * 从 `CHANGELOG.md` 文本中提取指定版本的变更说明正文（不含 `## [x.y.z]` 标题行），
 * 供 GitHub Release workflow 直接作为 Release Notes。
 *
 * @param content `CHANGELOG.md` 完整内容
 * @param versionOrTag 版本号或 tag（如 `v0.2.0` 或 `0.2.0`）
 * @returns 变更说明正文；未找到对应版本时返回 `null`
 */
export function extractChangelogSection(content: string, versionOrTag: string): string | null {
  const cleanVer = versionOrTag.trim().replace(/^v/i, '')
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const headingRe = new RegExp(`^## \\[${escapeRegExp(cleanVer)}\\](?:\\s+-\\s+.*)?$`, 'i')
  const startIdx = lines.findIndex((line) => headingRe.test(line.trim()))
  if (startIdx === -1) return null

  let endIdx = lines.length
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^## \[/.test(lines[i]!)) {
      endIdx = i
      break
    }
  }

  const body = lines.slice(startIdx + 1, endIdx).join('\n').trim()
  return body.length > 0 ? `${body}\n` : null
}

/**
 * 读取指定 Git 范围内的提交列表。
 *
 * @param range Git 提交范围（如 `v0.1.0..HEAD` 或 `HEAD`）
 * @param cwd 仓库目录
 * @returns 解析后的提交数组
 */
export function readGitCommits(range: string, cwd: string = ROOT_DIR): ParsedCommit[] {
  const proc = Bun.spawnSync(['git', 'log', range, '--pretty=format:%H%x1f%s'], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.exitCode !== 0) {
    throw new Error(`读取 git log 失败（${range}）：${proc.stderr.toString('utf8').trim()}`)
  }
  const commits: ParsedCommit[] = []
  for (const line of proc.stdout.toString('utf8').split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    const [hash = '', subject = ''] = line.split('\x1f')
    const parsed = parseConventionalCommit(hash.trim(), subject)
    if (parsed !== null) commits.push(parsed)
  }
  return commits
}

/** 查找距离 `HEAD` 最近的 `v*` tag（不存在时返回 `null`）。 */
export function findLatestTag(cwd: string = ROOT_DIR): string | null {
  const proc = Bun.spawnSync(['git', 'describe', '--tags', '--abbrev=0', '--match', 'v*'], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.exitCode !== 0) return null
  const tag = proc.stdout.toString('utf8').trim()
  return tag.length > 0 ? tag : null
}

function classifyCommit(commit: ParsedCommit): string {
  if (commit.breaking) return 'breaking'
  switch (commit.type) {
    case 'feat':
      return 'added'
    case 'fix':
      return 'fixed'
    case 'perf':
    case 'refactor':
      return 'changed'
    default:
      return 'maintenance'
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseFlags(argv: readonly string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!token.startsWith('--')) continue
    const eq = token.indexOf('=')
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1)
    } else {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    }
  }
  return flags
}

async function runCliMain(): Promise<void> {
  const sub = process.argv[2] ?? 'generate'
  const flags = parseFlags(process.argv.slice(sub.startsWith('--') ? 2 : 3))
  const action = sub.startsWith('--') ? 'generate' : sub
  const changelogFile = typeof flags.file === 'string' ? resolve(flags.file) : DEFAULT_CHANGELOG_PATH

  if (action === 'extract') {
    const version = String(flags.version ?? '').trim()
    if (version.length === 0) {
      throw new Error('extract 子命令缺少 --version <tag|semver>')
    }
    const content = await readFile(changelogFile, 'utf8').catch(() => '')
    const section = extractChangelogSection(content, version)
    if (section === null) {
      console.error(`[changelog] 未在 ${changelogFile} 中找到版本 ${version} 的变更记录`)
      process.exit(1)
    }
    if (typeof flags.out === 'string' && flags.out.trim().length > 0) {
      await writeFile(resolve(flags.out), section, 'utf8')
      console.log(`[changelog] 已提取 ${version} 变更日志 -> ${flags.out}`)
    } else {
      process.stdout.write(section)
    }
    return
  }

  if (action === 'generate') {
    const fromTag = typeof flags.from === 'string' ? flags.from : findLatestTag()
    const toRef = typeof flags.to === 'string' ? flags.to : 'HEAD'
    const range = fromTag ? `${fromTag}..${toRef}` : toRef
    const version = typeof flags.version === 'string' ? flags.version : 'Unreleased'
    const date = typeof flags.date === 'string' ? flags.date : new Date().toISOString().slice(0, 10)

    const commits = readGitCommits(range)
    const section = renderVersionSection(version, date, commits)
    if (flags['dry-run'] === true) {
      process.stdout.write(section)
      return
    }

    const existing = await readFile(changelogFile, 'utf8').catch(() => '')
    const nextContent = upsertChangelogSection(existing, version, section)
    await writeFile(changelogFile, nextContent, 'utf8')
    console.log(`[changelog] 已更新 ${changelogFile}（范围 ${range}，共归类 ${commits.length} 条提交 -> [${version}]）`)
    return
  }

  throw new Error(`未知子命令：${action}（支持 generate / extract）`)
}

if (import.meta.main) {
  await runCliMain()
}
