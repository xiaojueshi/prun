/**
 * `prun` 一键发版脚本：同步版本号 → 生成 `CHANGELOG.md` → 提交并打 `v<version>` tag。
 *
 * 用法：
 * `bun run release 0.2.0 [--dry-run] [--no-tag] [--allow-dirty]`
 *
 * @module scripts/release
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  findLatestTag,
  readGitCommits,
  renderVersionSection,
  upsertChangelogSection,
} from './changelog.ts'

const ROOT_DIR = resolve(import.meta.dirname, '..')

function runGit(args: string[]): string {
  const res = Bun.spawnSync(['git', ...args], {
    cwd: ROOT_DIR,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${res.stderr.toString('utf8').trim()}`)
  }
  return res.stdout.toString('utf8').trim()
}

async function bumpPackageVersion(filePath: string, version: string): Promise<void> {
  const text = await readFile(filePath, 'utf8')
  const updated = text.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`)
  if (updated === text && !text.includes(`"version": "${version}"`)) {
    throw new Error(`无法更新版本号：${filePath}`)
  }
  await writeFile(filePath, updated, 'utf8')
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const rawVersion = args.find((a) => !a.startsWith('--')) ?? ''
  const version = rawVersion.trim().replace(/^v/i, '')
  const dryRun = args.includes('--dry-run')
  const noTag = args.includes('--no-tag')
  const allowDirty = args.includes('--allow-dirty')

  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('请提供合法的 SemVer 版本号，例如：`bun run release 0.2.0`')
  }

  const tag = `v${version}`
  if (!allowDirty && !dryRun) {
    const dirty = runGit(['status', '--porcelain'])
    if (dirty.length > 0) {
      throw new Error(`当前工作区存在未提交改动，请先提交或暂存后再发版：\n${dirty}`)
    }
  }

  const fromTag = findLatestTag(ROOT_DIR)
  const range = fromTag ? `${fromTag}..HEAD` : 'HEAD'
  const commits = readGitCommits(range, ROOT_DIR)
  const today = new Date().toISOString().slice(0, 10)
  const section = renderVersionSection(version, today, commits)

  if (dryRun) {
    console.log(`[release dry-run] 将发布 ${tag}（提交范围 ${range}，共 ${commits.length} 条提交）：\n`)
    console.log(section)
    return
  }

  const rootPkgPath = join(ROOT_DIR, 'package.json')
  const webPkgPath = join(ROOT_DIR, 'web', 'package.json')
  const changelogPath = join(ROOT_DIR, 'CHANGELOG.md')

  await bumpPackageVersion(rootPkgPath, version)
  await bumpPackageVersion(webPkgPath, version)

  const existingChangelog = await readFile(changelogPath, 'utf8').catch(() => '')
  const nextChangelog = upsertChangelogSection(existingChangelog, version, section)
  await writeFile(changelogPath, nextChangelog, 'utf8')

  runGit(['add', 'package.json', 'web/package.json', 'CHANGELOG.md'])
  runGit(['commit', '-m', `chore(release): 发布 ${tag}`])

  if (!noTag) {
    runGit(['tag', '-a', tag, '-m', `发布 prun ${tag}`])
  }

  console.log(`[release] 已完成 ${tag} 发版提交与 CHANGELOG.md 更新（共归类 ${commits.length} 条提交）。`)
  console.log(`下一步推送触发 GitHub Actions 自动打包与发布：\n  git push origin master && git push origin ${tag}`)
}

await main()
