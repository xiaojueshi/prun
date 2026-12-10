/**
 * CLI 自动更新引擎（`src/cli/updater.ts`）单元测试。
 *
 * 覆盖：
 * - SemVer 版本比较与镜像 URL 构造/优先级解析；
 * - 静态 `manifest.json` 多镜像回退（过滤 HTML 错误页并记忆可用镜像）；
 * - `302 Location` + `SHA256SUMS.txt` 零 API 配额回退；
 * - GitHub API 兜底的 `ETag` 304 复用与 `403/429` 限流冷却退避；
 * - 下载 SHA-256 防篡改校验、失败镜像自动切换、POSIX 原子替换与 Daemon 保护。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  buildMirroredUrl,
  checkForUpdate,
  compareSemver,
  DIRECT_MIRROR,
  parseSha256Sums,
  performSelfUpdate,
  readUpdateState,
  resolveMirrorList,
  writeUpdateState,
} from '../../src/cli/updater.ts'
import type { DaemonClient } from '../../src/daemon/client.ts'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('CLI 自动更新工具函数', () => {
  test('compareSemver 正确比较常规版本与预发布版本', () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBe(1)
    expect(compareSemver('v1.0.0', '1.0.0')).toBe(0)
    expect(compareSemver('0.1.0', '0.2.0')).toBe(-1)
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1)
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-beta.1')).toBe(-1)
  })

  test('resolveMirrorList 与 buildMirroredUrl 支持默认、自定义、模板与直连模式', () => {
    expect(resolveMirrorList({ direct: true, env: {} })).toEqual([DIRECT_MIRROR])
    expect(resolveMirrorList({ env: { PRUN_UPDATE_DIRECT: '1' } })).toEqual([DIRECT_MIRROR])
    expect(resolveMirrorList({ mirror: 'https://m1.example.com/, https://m2.example.com', env: {} })).toEqual([
      'https://m1.example.com',
      'https://m2.example.com',
      DIRECT_MIRROR,
    ])

    const defaultList = resolveMirrorList({ env: {} })
    expect(defaultList[0]).toBe(DIRECT_MIRROR)
    expect(defaultList).toContain('https://gh-proxy.org')

    const withPreferred = resolveMirrorList({ lastWorkingMirror: 'https://gh-proxy.com', env: {} })
    expect(withPreferred[0]).toBe('https://gh-proxy.com')
    expect(withPreferred).toContain(DIRECT_MIRROR)

    const raw = 'https://github.com/xiaojueshi/prun/releases/latest/download/manifest.json'
    expect(buildMirroredUrl(raw, DIRECT_MIRROR)).toBe(raw)
    expect(buildMirroredUrl(raw, 'https://gh-proxy.org/')).toBe(`https://gh-proxy.org/${raw}`)
    expect(buildMirroredUrl(raw, 'https://proxy.test/?target={url}')).toBe(`https://proxy.test/?target=${raw}`)
  })

  test('parseSha256Sums 解析标准与带星号格式', () => {
    const hashA = 'a'.repeat(64)
    const hashB = 'B'.repeat(64)
    const parsed = parseSha256Sums(`${hashA}  prun-darwin-arm64.tar.gz\n${hashB} *dist/prun-windows-x64.zip\n`)
    expect(parsed['prun-darwin-arm64.tar.gz']).toBe(hashA)
    expect(parsed['prun-windows-x64.zip']).toBe('b'.repeat(64))
  })
})

describe('checkForUpdate 多镜像与抗限流回退', () => {
  test('首选 manifest.json 过滤非法 HTML 并自动切换至可用镜像且记忆偏好', async () => {
    const home = await createTempDir('prun-upd-home-')
    const requestedUrls: string[] = []
    const expectedSha = '1'.repeat(64)

    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.startsWith('https://bad.mirror/')) {
        return new Response('<html><body>502 Bad Gateway</body></html>', { status: 200 })
      }
      if (url.startsWith('https://good.mirror/')) {
        return Response.json({
          schemaVersion: 1,
          version: '0.2.0',
          tag: 'v0.2.0',
          assets: {
            'darwin-arm64': {
              filename: 'prun-darwin-arm64.tar.gz',
              sha256: expectedSha,
              size: 1024,
            },
          },
        })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    const res = await checkForUpdate({
      currentVersion: '0.1.0',
      platformTarget: 'darwin-arm64',
      mirror: 'https://bad.mirror,https://good.mirror',
      prunHome: home,
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
      env: {},
    })

    expect(res.hasUpdate).toBe(true)
    expect(res.latestVersion).toBe('0.2.0')
    expect(res.source).toBe('manifest')
    expect(res.mirrorUsed).toBe('https://good.mirror')
    expect(res.asset.sha256).toBe(expectedSha)
    expect(requestedUrls.some((u) => u.includes('api.github.com'))).toBe(false)

    const state = await readUpdateState(home)
    expect(state.lastWorkingMirror).toBe('https://good.mirror')
    expect(state.latestVersion).toBe('0.2.0')
  })

  test('manifest 不可用时通过 302 重定向 + SHA256SUMS.txt 零 API 配额完成发现', async () => {
    const home = await createTempDir('prun-upd-redir-')
    const expectedSha = '2'.repeat(64)

    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/manifest.json')) {
        return new Response('Not Found', { status: 404 })
      }
      if (url === 'https://github.com/xiaojueshi/prun/releases/latest') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/xiaojueshi/prun/releases/tag/v0.3.1' },
        })
      }
      if (url.endsWith('/v0.3.1/SHA256SUMS.txt')) {
        return new Response(`${expectedSha}  prun-linux-x64.tar.gz\n`, { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    const res = await checkForUpdate({
      currentVersion: '0.1.0',
      platformTarget: 'linux-x64',
      direct: true,
      prunHome: home,
      fetchImpl: mockFetch,
      env: {},
    })

    expect(res.source).toBe('redirect')
    expect(res.latestTag).toBe('v0.3.1')
    expect(res.asset.sha256).toBe(expectedSha)
  })

  test('API 兜底支持 ETag 304 复用，并在 403 限流后进入冷却期不再重复请求', async () => {
    const home = await createTempDir('prun-upd-api-')
    const sha = '3'.repeat(64)
    const nowMs = 1_700_000_000_000

    await writeUpdateState({
      apiEtag: 'W/"etag-v040"',
      apiCachedManifest: {
        schemaVersion: 1,
        version: '0.4.0',
        tag: 'v0.4.0',
        assets: {
          'darwin-arm64': { filename: 'prun-darwin-arm64.tar.gz', sha256: sha },
        },
      },
    }, home)

    let seenIfNoneMatch: string | null = null
    const fetch304 = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('api.github.com')) {
        seenIfNoneMatch = new Headers(init?.headers).get('if-none-match')
        return new Response(null, { status: 304 })
      }
      return new Response('Not Found', { status: 404 })
    }) as unknown as typeof fetch

    const cachedRes = await checkForUpdate({
      currentVersion: '0.1.0',
      platformTarget: 'darwin-arm64',
      direct: true,
      prunHome: home,
      fetchImpl: fetch304,
      now: () => nowMs,
      env: {},
    })
    expect(seenIfNoneMatch as string | null).toBe('W/"etag-v040"')
    expect(cachedRes.source).toBe('api-cache')
    expect(cachedRes.latestVersion).toBe('0.4.0')

    // 模拟 403 Rate Limit 写入冷却时间戳。
    let apiCalls = 0
    const fetch403: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('api.github.com')) {
        apiCalls += 1
        return new Response('API rate limit exceeded', {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor((nowMs + 120_000) / 1000)),
          },
        })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    await expect(
      checkForUpdate({
        currentVersion: '0.1.0',
        platformTarget: 'darwin-arm64',
        direct: true,
        prunHome: home,
        fetchImpl: fetch403,
        now: () => nowMs,
        env: {},
      }),
    ).rejects.toThrow(/冷却退避/)
    expect(apiCalls).toBe(1)

    // 冷却期内再次调用：不得触发新的 API 请求。
    await expect(
      checkForUpdate({
        currentVersion: '0.1.0',
        platformTarget: 'darwin-arm64',
        direct: true,
        prunHome: home,
        fetchImpl: fetch403,
        now: () => nowMs + 30_000,
        env: {},
      }),
    ).rejects.toThrow(/限流冷却期/)
    expect(apiCalls).toBe(1)
  })
})

describe('performSelfUpdate 校验、原子替换与 Daemon 协同', () => {
  test('SHA-256 校验拦截损坏镜像并自动切换健康镜像完成原子替换，同时保护活跃服务不断线', async () => {
    const work = await createTempDir('prun-upd-e2e-')
    const home = join(work, 'home')
    const binDir = join(work, 'bin')
    const stageDir = join(work, 'stage')
    const targetBin = join(binDir, 'prun')

    await Bun.write(targetBin, '#!/bin/sh\necho "prun v0.1.0"\n')
    await chmod(targetBin, 0o755)

    // 打包一个包含新版模拟可执行文件的真实 .tar.gz。
    const newBinContent = '#!/bin/sh\necho "prun v0.2.0"\n'
    await Bun.write(join(stageDir, 'prun'), newBinContent)
    await chmod(join(stageDir, 'prun'), 0o755)
    const archivePath = join(work, 'prun-darwin-arm64.tar.gz')
    const tarProc = Bun.spawnSync(['tar', '-czf', archivePath, '-C', stageDir, 'prun'])
    expect(tarProc.exitCode).toBe(0)

    const validArchiveBytes = await readFile(archivePath)
    const hasher = new Bun.CryptoHasher('sha256')
    hasher.update(validArchiveBytes)
    const validSha = hasher.digest('hex')

    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/manifest.json')) {
        return Response.json({
          schemaVersion: 1,
          version: '0.2.0',
          tag: 'v0.2.0',
          assets: {
            'darwin-arm64': {
              filename: 'prun-darwin-arm64.tar.gz',
              sha256: validSha,
              size: validArchiveBytes.byteLength,
            },
          },
        })
      }
      if (url.startsWith('https://corrupt.mirror/')) {
        // 第一个镜像返回篡改数据，验证 SHA-256 拦截并切换镜像。
        return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 })
      }
      if (url.startsWith('https://healthy.mirror/')) {
        return new Response(validArchiveBytes, { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    }) as typeof fetch

    let shutdownCalled = false
    const fakeDaemonClient = {
      async probe() {
        return { url: 'http://127.0.0.1:4567', health: { pid: 99999, activeRuns: 2 } }
      },
      async requestJson() {
        shutdownCalled = true
        return {}
      },
    } as unknown as DaemonClient

    const result = await performSelfUpdate({
      currentVersion: '0.1.0',
      platformTarget: 'darwin-arm64',
      mirror: 'https://corrupt.mirror,https://healthy.mirror',
      targetBinaryPath: targetBin,
      prunHome: home,
      daemonClient: fakeDaemonClient,
      fetchImpl: mockFetch,
      env: {},
    })

    expect(result.updated).toBe(true)
    expect(result.newVersion).toBe('0.2.0')
    expect(result.mirrorUsed).toBe('https://healthy.mirror')
    expect(result.sha256).toBe(validSha)
    expect(result.daemonAction).toBe('deferred')
    expect(result.activeRuns).toBe(2)
    expect(shutdownCalled).toBe(false)

    // 验证磁盘二进制已被原子替换为新版本且可直接运行。
    expect(await readFile(targetBin, 'utf8')).toBe(newBinContent)
    const execRes = Bun.spawnSync([targetBin])
    expect(execRes.stdout.toString('utf8').trim()).toBe('prun v0.2.0')
  })

  test('当已是最新版本且未指定 force 时跳过下载', async () => {
    const home = await createTempDir('prun-upd-same-')
    const fakeBin = join(home, 'prun')
    await writeFile(fakeBin, 'existing', 'utf8')

    const mockFetch = (async () =>
      Response.json({
        schemaVersion: 1,
        version: '0.1.0',
        tag: 'v0.1.0',
        assets: {
          'darwin-arm64': { filename: 'prun-darwin-arm64.tar.gz', sha256: '4'.repeat(64) },
        },
      })) as unknown as typeof fetch

    const res = await performSelfUpdate({
      currentVersion: '0.1.0',
      platformTarget: 'darwin-arm64',
      direct: true,
      targetBinaryPath: fakeBin,
      prunHome: home,
      fetchImpl: mockFetch,
      env: {},
    })

    expect(res.updated).toBe(false)
    expect(res.skippedReason).toBe('up-to-date')
    expect(res.daemonAction).toBe('skipped')
  })
})
