/**
 * 工具链适配器注册表与统一探测入口。
 *
 * 同一目录命中多个适配器时全部保留（例如同时含 `pom.xml` 与 `package.json`）。
 *
 * @module core/toolchains
 */

import { frontendToolchain } from './frontend.ts'
import { gradleToolchain } from './gradle.ts'
import { mavenToolchain } from './maven.ts'
import type { ProjectDraft, ToolchainAdapter, ToolchainDescribeContext } from './types.ts'

export * from './frontend.ts'
export * from './gradle.ts'
export * from './maven-direct.ts'
export * from './maven.ts'
export * from './types.ts'

/** 全部已注册工具链适配器，按识别顺序排列。 */
export const TOOLCHAINS: readonly ToolchainAdapter[] = [
  mavenToolchain,
  gradleToolchain,
  frontendToolchain,
]

/**
 * 在指定目录运行所有命中的工具链适配器并产出项目草案列表。
 *
 * @param context 目录、文件集合、聚合上下文、项目设置与平台适配器
 * @param adapters 可选自定义适配器列表，默认使用 {@link TOOLCHAINS}
 * @returns 命中的项目草案数组
 */
export async function detectProjectsInDirectory(
  context: ToolchainDescribeContext,
  adapters: readonly ToolchainAdapter[] = TOOLCHAINS,
): Promise<ProjectDraft[]> {
  const drafts: ProjectDraft[] = []
  for (const toolchain of adapters) {
    if (!toolchain.detect(context.names)) continue
    try {
      const draft = await toolchain.describe(context)
      if (draft !== null) drafts.push(draft)
    } catch {
      // 单个工程文件损坏不影响其他适配器。
    }
  }
  return drafts
}
