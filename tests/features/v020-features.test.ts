/**
 * v0.2.0 新特性综合测试：
 * 1. 局域网访问模式（私网 Host/Origin 白名单、自动持久化 Token、本机 CLI 零配置复用、防 CSRF/DNS Rebinding）；
 * 2. 项目级自定义环境变量（`.env` 解析、覆盖优先级 `系统 < envFile < 显式键值`、真实进程注入）；
 * 3. 编排按就绪顺序串联启动（`waitReady` 成功串联 + 前置崩溃立即中止跳过后续项）；
 * 4. `CHANGELOG.md` 自动归类生成、幂等更新与 Release Notes 提取。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  extractChangelogSection,
  parseConventionalCommit,
  renderVersionSection,
  upsertChangelogSection,
} from '../../scripts/changelog.ts'
import { isSensitiveEnvKey, parseDotEnvText, PrunCore } from '../../src/core/index.ts'
import { DaemonClient } from '../../src/daemon/client.ts'
import { isAllowedHostHeader, isAllowedOriginHeader } from '../../src/daemon/network.ts'
import { startDaemon, type RunningDaemon } from '../../src/daemon/server.ts'

const tempDirs: string[] = []
const activeDaemons: RunningDaemon[] = []
const activeCores: PrunCore[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()!.shutdown().catch(() => undefined)
  }
  while (activeCores.length > 0) {
    await activeCores.pop()!.runner.shutdownAll().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('局域网访问与安全边界（ADR-0005）', () => {
  test('Host 与 Origin 白名单准确放行局域网私网地址并拦截公网/跨站请求', () => {
    expect(isAllowedHostHeader('192.168.1.50:4567', '127.0.0.1', false)).toBe(false)
    expect(isAllowedHostHeader('192.168.1.50:4567', '0.0.0.0', true)).toBe(true)
    expect(isAllowedHostHeader('10.20.30.40:4567', '0.0.0.0', true)).toBe(true)
    expect(isAllowedHostHeader('macbook.local:4567', '0.0.0.0', true)).toBe(true)
    expect(isAllowedHostHeader('evil.example.com:4567', '0.0.0.0', true)).toBe(false)

    expect(isAllowedOriginHeader('http://192.168.1.50:4567', 4567, '0.0.0.0', true)).toBe(true)
    expect(isAllowedOriginHeader('http://macbook.local:4567', 4567, '0.0.0.0', true)).toBe(true)
    expect(isAllowedOriginHeader('http://192.168.1.50:3000', 4567, '0.0.0.0', true)).toBe(false)
    expect(isAllowedOriginHeader('https://evil.example.com:4567', 4567, '0.0.0.0', true)).toBe(false)
  })

  test('开启 --lan 自动生成持久化 Token，拦截未授权与跨站请求，且本机 DaemonClient 零配置直连', async () => {
    const home = await createTempDir('prun-lan-home-')
    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      lan: true,
      installSignalHandlers: false,
    })
    activeDaemons.push(daemon)

    expect(daemon.meta.lanEnabled).toBe(true)
    expect(daemon.meta.tokenRequired).toBe(true)
    expect(daemon.meta.url.startsWith('http://127.0.0.1:')).toBe(true)
    expect(daemon.token.length).toBeGreaterThanOrEqual(24)

    // 校验 lan-token 已持久化。
    const savedToken = (await readFile(join(home, 'lan-token'), 'utf8')).trim()
    expect(savedToken).toBe(daemon.token)

    // 免鉴权状态端点返回元数据且绝不泄露 Token。
    const authRes = await fetch(`${daemon.meta.url}/api/auth/status`)
    expect(authRes.status).toBe(200)
    const authText = await authRes.text()
    expect(authText).not.toContain(daemon.token)
    const authJson = JSON.parse(authText) as { tokenRequired: boolean; lanEnabled: boolean }
    expect(authJson.tokenRequired).toBe(true)
    expect(authJson.lanEnabled).toBe(true)

    // 未携带令牌访问受保护接口返回 401。
    const unauth = await fetch(`${daemon.meta.url}/api/health`)
    expect(unauth.status).toBe(401)

    // 模拟局域网同源浏览器带正确令牌访问成功。
    const lanOk = await fetch(`${daemon.meta.url}/api/health`, {
      headers: {
        host: `192.168.10.20:${daemon.meta.port}`,
        origin: `http://192.168.10.20:${daemon.meta.port}`,
        authorization: `Bearer ${daemon.token}`,
      },
    })
    expect(lanOk.status).toBe(200)

    // 跨站恶意 Origin 即使带令牌也被 403 拒绝。
    const badOrigin = await fetch(`${daemon.meta.url}/api/health`, {
      headers: {
        origin: 'https://evil.example',
        authorization: `Bearer ${daemon.token}`,
      },
    })
    expect(badOrigin.status).toBe(403)

    // 本机 DaemonClient 不显式传 token 时自动复用 ~/.prun/lan-token。
    const client = new DaemonClient({ prunHome: home })
    const probed = await client.probe()
    expect(probed).not.toBeNull()
    expect(probed?.health.lanEnabled).toBe(true)
  })
})

describe('项目级环境变量（env & envFile）', () => {
  test('parseDotEnvText 与敏感键检测准确工作', () => {
    const parsed = parseDotEnvText(`
      # 注释行
      export SPRING_PROFILES_ACTIVE=dev
      DOUBLE_QUOTED="hello\\nworld"
      SINGLE_QUOTED='raw $value'
      WITH_COMMENT=8081 # 行尾注释
    `)
    expect(parsed).toEqual({
      SPRING_PROFILES_ACTIVE: 'dev',
      DOUBLE_QUOTED: 'hello\nworld',
      SINGLE_QUOTED: 'raw $value',
      WITH_COMMENT: '8081',
    })
    expect(isSensitiveEnvKey('DB_PASSWORD')).toBe(true)
    expect(isSensitiveEnvKey('OPENAI_API_KEY')).toBe(true)
    expect(isSensitiveEnvKey('SERVER_PORT')).toBe(false)
  })

  test('按 系统 < envFile < 显式 env 优先级注入真实子进程环境', async () => {
    const home = await createTempDir('prun-env-home-')
    const ws = await createTempDir('prun-env-ws-')
    const appDir = join(ws, 'env-app')
    await mkdir(appDir, { recursive: true })
    await writeFile(join(appDir, 'bun.lock'), '', 'utf8')
    await writeFile(
      join(appDir, '.env.dev'),
      'FROM_FILE=file-val\nSHARED_VAR=from-file\n',
      'utf8',
    )
    await writeFile(
      join(appDir, 'package.json'),
      JSON.stringify({
        name: 'env-app',
        scripts: {
          printenv: 'bun -e "console.log(JSON.stringify({ f: process.env.FROM_FILE, s: process.env.SHARED_VAR, i: process.env.INLINE_ONLY }))"',
        },
      }),
      'utf8',
    )

    const core = new PrunCore({ prunHome: home })
    activeCores.push(core)
    await core.initAndReconcile()
    await core.store.registerWorkspace(ws)
    await core.store.saveProjectSetting(ws, 'frontend:env-app', {
      envFile: '.env.dev',
      env: {
        SHARED_VAR: 'from-inline',
        INLINE_ONLY: 'inline-val',
      },
    })

    const run = await core.runner.startProject({
      root: ws,
      projectId: 'frontend:env-app',
      taskId: 'script:printenv',
      waitReady: true,
    })

    // 等待一次性脚本完成输出落盘。
    await Bun.sleep(400)
    const logs = await core.runner.readRunLogChunks(run.id, { fromFile: true })
    const text = core.logs.formatChunksAsText(logs.chunks, { stripColors: true })
    expect(text).toContain('"f":"file-val"')
    expect(text).toContain('"s":"from-inline"')
    expect(text).toContain('"i":"inline-val"')
  })
})

describe('编排按序等待就绪（waitReady）与失败中止', () => {
  test('成功场景按前序就绪顺序串联启动；前置崩溃时立即中止并记录 skipped', async () => {
    const home = await createTempDir('prun-orch-home-')
    const ws = await createTempDir('prun-orch-ws-')

    // 服务 A：监听真实端口并就绪。
    const svcA = join(ws, 'svc-a')
    await mkdir(svcA, { recursive: true })
    await writeFile(join(svcA, 'bun.lock'), '', 'utf8')
    await writeFile(
      join(svcA, 'server.ts'),
      `const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('A') }); console.log('Local: http://127.0.0.1:' + s.port); setInterval(() => {}, 1000)`,
      'utf8',
    )
    await writeFile(join(svcA, 'package.json'), JSON.stringify({ name: 'svc-a', scripts: { dev: 'bun run server.ts' } }), 'utf8')

    // 服务 B：监听真实端口。
    const svcB = join(ws, 'svc-b')
    await mkdir(svcB, { recursive: true })
    await writeFile(join(svcB, 'bun.lock'), '', 'utf8')
    await writeFile(
      join(svcB, 'server.ts'),
      `const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('B') }); console.log('Local: http://127.0.0.1:' + s.port); setInterval(() => {}, 1000)`,
      'utf8',
    )
    await writeFile(join(svcB, 'package.json'), JSON.stringify({ name: 'svc-b', scripts: { dev: 'bun run server.ts' } }), 'utf8')

    // 必崩溃服务 Bad。
    const svcBad = join(ws, 'svc-bad')
    await mkdir(svcBad, { recursive: true })
    await writeFile(join(svcBad, 'bun.lock'), '', 'utf8')
    await writeFile(
      join(svcBad, 'package.json'),
      JSON.stringify({ name: 'svc-bad', scripts: { dev: 'bun -e "console.error(\'boom\'); process.exit(1)"' } }),
      'utf8',
    )

    const core = new PrunCore({ prunHome: home })
    activeCores.push(core)
    await core.initAndReconcile()
    await core.store.registerWorkspace(ws)

    // 1. 串联成功：A(waitReady=true) -> B
    const savedOk = await core.orchestrator.save(ws, {
      name: '顺序串联',
      items: [
        { projectId: 'frontend:svc-a', waitReady: true },
        { projectId: 'frontend:svc-b', waitReady: false },
      ],
      readyTimeoutSec: 20,
    })
    const resOk = await core.orchestrator.start(ws, savedOk.record.id)
    expect(resOk.failed).toHaveLength(0)
    expect(resOk.skipped).toHaveLength(0)
    expect(resOk.started).toHaveLength(2)
    expect(resOk.started[0]!.status).toBe('running')
    expect(resOk.started[0]!.readyAt).not.toBeNull()
    expect(resOk.started[1]!.startedAt).toBeGreaterThanOrEqual(resOk.started[0]!.readyAt!)

    await core.orchestrator.stop(ws, savedOk.record.id)

    // 2. 前置失败中止：Bad(waitReady=true) -> B
    const savedFail = await core.orchestrator.save(ws, {
      name: '失败止损',
      items: [
        { projectId: 'frontend:svc-bad', waitReady: true },
        { projectId: 'frontend:svc-b', waitReady: false },
      ],
      readyTimeoutSec: 15,
    })
    const resFail = await core.orchestrator.start(ws, savedFail.record.id)
    expect(resFail.failed).toHaveLength(1)
    expect(resFail.failed[0]!.projectId).toBe('frontend:svc-bad')
    expect(resFail.skipped).toHaveLength(1)
    expect(resFail.skipped[0]!.projectId).toBe('frontend:svc-b')
    expect(core.runner.findActiveRun(ws, 'frontend:svc-b', 'service')).toBeNull()
  })
})

describe('CHANGELOG.md 自动生成与提取', () => {
  test('正确解析提交、幂等更新版本段落并提取指定版本 Release Notes', () => {
    expect(parseConventionalCommit('abcdef1234', 'chore(release): 发布 v0.2.0')).toBeNull()
    const c1 = parseConventionalCommit('11111112222', 'feat(lan): 新增局域网访问模式')!
    const c2 = parseConventionalCommit('33333334444', 'fix: 修复路径校验问题')!
    expect(c1.type).toBe('feat')
    expect(c1.scope).toBe('lan')

    const sec020 = renderVersionSection('0.2.0', '2026-12-10', [c1, c2])
    const base = `# Changelog\n\n## [0.1.0] - 2026-12-09\n\n### 新增 (Added)\n\n- 首个版本\n`
    const updated = upsertChangelogSection(base, '0.2.0', sec020)
    expect(updated.indexOf('## [0.2.0]')).toBeLessThan(updated.indexOf('## [0.1.0]'))
    expect(updated).toContain('首个版本')

    // 重复更新同版本保持幂等，不产生重复标题。
    const updatedTwice = upsertChangelogSection(updated, '0.2.0', sec020)
    expect(updatedTwice.match(/## \[0\.2\.0\]/g)?.length).toBe(1)

    const extracted = extractChangelogSection(updatedTwice, 'v0.2.0')
    expect(extracted).not.toBeNull()
    expect(extracted).toContain('**lan**: 新增局域网访问模式')
    expect(extracted).toContain('修复路径校验问题')
    expect(extracted).not.toContain('首个版本')
  })
})
