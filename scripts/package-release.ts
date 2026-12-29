/**
 * `prun` 多平台单文件二进制打包与 Release 清单生成脚本。
 *
 * 子命令：
 * 1. `build`：编译指定平台单文件二进制并打包为 `.tar.gz` / `.zip`：
 *    `bun run scripts/package-release.ts build --target darwin-arm64 --version 0.1.0 --out-dir dist/release [--verify-native]`
 * 2. `manifest`：聚合目录下全部平台压缩包，生成 `SHA256SUMS.txt` 与 `manifest.json`：
 *    `bun run scripts/package-release.ts manifest --version 0.1.0 --tag v0.1.0 --dir dist/release`
 *
 * @module scripts/package-release
 */

import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join, resolve } from 'node:path'
import { PRUN_REPO } from '../src/shared/version.ts'

/** 受支持的发布目标平台配置。 */
interface TargetConfig {
  readonly bunTarget: string
  readonly binaryName: string
  readonly archiveName: string
  readonly archiveType: 'tar.gz' | 'zip'
}

const TARGETS: Readonly<Record<string, TargetConfig>> = {
  'darwin-arm64': {
    bunTarget: 'bun-darwin-arm64',
    binaryName: 'prun',
    archiveName: 'prun-darwin-arm64.tar.gz',
    archiveType: 'tar.gz',
  },
  'darwin-x64': {
    bunTarget: 'bun-darwin-x64',
    binaryName: 'prun',
    archiveName: 'prun-darwin-x64.tar.gz',
    archiveType: 'tar.gz',
  },
  'linux-x64': {
    bunTarget: 'bun-linux-x64',
    binaryName: 'prun',
    archiveName: 'prun-linux-x64.tar.gz',
    archiveType: 'tar.gz',
  },
  'linux-arm64': {
    bunTarget: 'bun-linux-arm64',
    binaryName: 'prun',
    archiveName: 'prun-linux-arm64.tar.gz',
    archiveType: 'tar.gz',
  },
  'windows-x64': {
    bunTarget: 'bun-windows-x64',
    binaryName: 'prun.exe',
    archiveName: 'prun-windows-x64.zip',
    archiveType: 'zip',
  },
}

const ROOT_DIR = resolve(import.meta.dirname, '..')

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

function runOrThrow(cmd: string[], cwd: string): string {
  const res = Bun.spawnSync(cmd, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = res.stdout.toString('utf8').trim()
  const stderr = res.stderr.toString('utf8').trim()
  if (res.exitCode !== 0) {
    throw new Error(`命令执行失败（exit=${res.exitCode}）：${cmd.join(' ')}\n${stderr || stdout}`)
  }
  return stdout
}

async function computeSha256(filePath: string): Promise<{ sha256: string; size: number }> {
  const buf = await readFile(filePath)
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(buf)
  return {
    sha256: hasher.digest('hex').toLowerCase(),
    size: buf.byteLength,
  }
}

/** 判断目标平台是否为当前构建宿主平台（Bun AOT 不支持交叉编译）。 */
function canUseAot(target: string): boolean {
  return target === `${process.platform}-${process.arch}`
}

async function handleBuild(flags: Record<string, string | boolean>): Promise<void> {
  const target = String(flags.target ?? '')
  const cfg = TARGETS[target]
  if (cfg === undefined) {
    throw new Error(`不支持的打包目标：${target}（可选：${Object.keys(TARGETS).join(', ')}）`)
  }

  const pkg = JSON.parse(await readFile(join(ROOT_DIR, 'package.json'), 'utf8')) as { version: string }
  const version = String(flags.version ?? pkg.version).replace(/^v/i, '')
  const outDir = resolve(String(flags['out-dir'] ?? join(ROOT_DIR, 'dist', 'release')))
  const verifyNative = flags['verify-native'] === true

  await mkdir(outDir, { recursive: true })
  const stageDir = await mkdtemp(join(os.tmpdir(), `prun-pkg-${target}-`))

  try {
    const binPath = join(stageDir, cfg.binaryName)
    console.log(`[package-release] 正在编译 ${target} (v${version}) -> ${binPath}`)

    runOrThrow(
      [
        'bun',
        'build',
        join(ROOT_DIR, 'src', 'index.ts'),
        '--compile',
        // Bun 1.5 AOT 编译仅支持当前宿主平台；交叉编译目标继续保留 JIT 路径。
        ...(canUseAot(target) ? ['--aot'] : []),
        '--minify',
        `--target=${cfg.bunTarget}`,
        '--define',
        `__PRUN_BUILD_VERSION__=${JSON.stringify(version)}`,
        '--outfile',
        binPath,
      ],
      ROOT_DIR,
    )

    if (cfg.archiveType === 'tar.gz') {
      await chmod(binPath, 0o755)
    }

    if (verifyNative) {
      const output = runOrThrow([binPath, '--version'], stageDir)
      if (!output.includes(`prun v${version}`)) {
        throw new Error(`原生二进制自检失败：期望包含 "prun v${version}"，实际输出 "${output}"`)
      }
      console.log(`[package-release] 原生二进制自检通过：${output}`)
    }

    const archivePath = join(outDir, cfg.archiveName)
    await rm(archivePath, { force: true })

    if (cfg.archiveType === 'tar.gz') {
      runOrThrow(['tar', '-czf', archivePath, '-C', stageDir, cfg.binaryName], ROOT_DIR)
    } else if (process.platform === 'win32') {
      const psCmd = `Compress-Archive -LiteralPath '${binPath.replaceAll("'", "''")}' -DestinationPath '${archivePath.replaceAll("'", "''")}' -Force`
      runOrThrow(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', psCmd], ROOT_DIR)
    } else {
      runOrThrow(['zip', '-j', archivePath, binPath], ROOT_DIR)
    }

    const { sha256, size } = await computeSha256(archivePath)
    console.log(
      `[package-release] 打包完成：${cfg.archiveName}（${(size / 1024 / 1024).toFixed(2)} MiB，sha256=${sha256}）`,
    )
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function handleManifest(flags: Record<string, string | boolean>): Promise<void> {
  const pkg = JSON.parse(await readFile(join(ROOT_DIR, 'package.json'), 'utf8')) as { version: string }
  const version = String(flags.version ?? pkg.version).replace(/^v/i, '')
  const tag = String(flags.tag ?? `v${version}`)
  const dir = resolve(String(flags.dir ?? join(ROOT_DIR, 'dist', 'release')))
  const allowPartial = flags['allow-partial'] === true

  const assets: Record<string, { filename: string; sha256: string; size: number }> = {}
  const sumLines: string[] = []
  const missing: string[] = []

  for (const [target, cfg] of Object.entries(TARGETS)) {
    const filePath = join(dir, cfg.archiveName)
    const info = await stat(filePath).catch(() => null)
    if (info === null || !info.isFile()) {
      missing.push(cfg.archiveName)
      continue
    }
    const { sha256, size } = await computeSha256(filePath)
    assets[target] = {
      filename: cfg.archiveName,
      sha256,
      size,
    }
    sumLines.push(`${sha256}  ${cfg.archiveName}`)
  }

  if (missing.length > 0 && !allowPartial) {
    throw new Error(`缺少以下平台产物，中止生成 Release 清单：${missing.join(', ')}`)
  }
  if (Object.keys(assets).length === 0) {
    throw new Error(`目录 ${dir} 中未找到任何 prun 平台产物`)
  }

  const manifest = {
    schemaVersion: 1,
    version,
    tag,
    repo: PRUN_REPO,
    publishedAt: new Date().toISOString(),
    assets,
  }

  const sumsPath = join(dir, 'SHA256SUMS.txt')
  const manifestPath = join(dir, 'manifest.json')
  await writeFile(sumsPath, `${sumLines.join('\n')}\n`, 'utf8')
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  console.log(`[package-release] 已生成 ${sumsPath} 与 ${manifestPath}（共 ${Object.keys(assets).length} 个平台）`)
}

async function main(): Promise<void> {
  const sub = process.argv[2]
  const flags = parseFlags(process.argv.slice(3))
  if (sub === 'build') {
    await handleBuild(flags)
    return
  }
  if (sub === 'manifest') {
    await handleManifest(flags)
    return
  }
  throw new Error('用法：bun run scripts/package-release.ts <build|manifest> [options]')
}

await main()
