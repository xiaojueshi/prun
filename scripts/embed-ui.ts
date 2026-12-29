/**
 * 将 `web/dist` 中的全部前端静态产物内嵌为 TypeScript 模块（`src/generated/ui-assets.ts`），
 * 使 `bun build --compile`（AOT 或 JIT 模式）生成的单一可执行二进制 `prun` 零外部静态文件依赖。
 *
 * @module scripts/embed-ui
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dirname, '..')
const WEB_DIST_DIR = join(ROOT_DIR, 'web', 'dist')
const OUTPUT_FILE = join(ROOT_DIR, 'src', 'generated', 'ui-assets.ts')

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

async function walkFiles(dir: string): Promise<string[]> {
  const results: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(full)))
    } else if (entry.isFile()) {
      results.push(full)
    }
  }
  return results.sort()
}

async function main(): Promise<void> {
  const files = await walkFiles(WEB_DIST_DIR)
  if (files.length === 0) {
    throw new Error(`未在 ${WEB_DIST_DIR} 中找到构建产物，请先运行 \`bun run build:ui\``)
  }

  const lines: string[] = [
    '/**',
    ' * 自动生成的内嵌 Web UI 静态资源表，请勿手工修改。',
    ' * 由 `scripts/embed-ui.ts` 从 `web/dist` 生成。',
    ' *',
    ' * @module generated/ui-assets',
    ' */',
    '',
    '/** 内嵌静态资源条目。 */',
    'export interface EmbeddedAsset {',
    '  readonly contentType: string',
    '  readonly base64: string',
    '}',
    '',
    '/** 路径（以 `/` 开头）到静态资源条目的映射表。 */',
    'export const EMBEDDED_UI_ASSETS: Readonly<Record<string, EmbeddedAsset>> = {',
  ]

  let totalBytes = 0
  for (const file of files) {
    const rel = `/${relative(WEB_DIST_DIR, file).replace(/\\/g, '/')}`
    const ext = extname(file).toLowerCase()
    const contentType = MIME_MAP[ext] ?? 'application/octet-stream'
    const buf = await readFile(file)
    totalBytes += buf.byteLength
    lines.push(
      `  ${JSON.stringify(rel)}: { contentType: ${JSON.stringify(contentType)}, base64: ${JSON.stringify(buf.toString('base64'))} },`,
    )
  }

  lines.push('}', '')
  await mkdir(join(ROOT_DIR, 'src', 'generated'), { recursive: true })
  await writeFile(OUTPUT_FILE, lines.join('\n'), 'utf8')
  console.log(
    `[embed-ui] 已内嵌 ${files.length} 个前端产物（共 ${(totalBytes / 1024).toFixed(1)} KiB）-> ${relative(ROOT_DIR, OUTPUT_FILE)}`,
  )
}

await main()
