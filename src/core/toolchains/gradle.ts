/**
 * Gradle 工具链适配器（`build.gradle` / `build.gradle.kts`）。
 *
 * 存在 `gradlew` / `gradlew.bat` 时优先使用包装器；识别 Spring Boot 插件提供 `bootRun`。
 *
 * @module core/toolchains/gradle
 */

import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { ProjectDraft, TaskDraft, ToolchainAdapter } from './types.ts'

/**
 * Gradle 适配器实例。
 */
export const gradleToolchain: ToolchainAdapter = {
  id: 'gradle',
  label: 'Gradle',
  kind: 'java',

  detect(names: ReadonlySet<string>): boolean {
    return names.has('build.gradle') || names.has('build.gradle.kts')
  },

  async describe({ dir, names, setting, platform }): Promise<ProjectDraft | null> {
    const file = names.has('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle'
    let text = ''
    try {
      text = await readFile(join(dir, file), 'utf8')
    } catch {
      return null
    }

    const boot = /org\.springframework\.boot|spring-boot/.test(text)
    const isWindows = platform.platform === 'win32'
    const wrapper = isWindows
      ? (names.has('gradlew.bat') ? join(dir, 'gradlew.bat') : names.has('gradlew') ? join(dir, 'gradlew') : null)
      : (names.has('gradlew') ? join(dir, 'gradlew') : null)
    const gradle = wrapper !== null ? platform.prepareWrapperCommand(wrapper) : ['gradle']
    const runCwd = typeof setting?.workingDirectory === 'string' && setting.workingDirectory.trim().length > 0
      ? resolve(dir, setting.workingDirectory.trim())
      : dir

    const tasks: TaskDraft[] = []
    if (boot) {
      tasks.push({ id: 'bootRun', label: 'bootRun', argv: [...gradle, 'bootRun'], cwd: runCwd, mode: 'service' })
    }
    tasks.push({ id: 'build', label: 'build', argv: [...gradle, 'build'], cwd: runCwd, mode: 'oneshot' })
    tasks.push({ id: 'clean', label: 'clean', argv: [...gradle, 'clean'], cwd: runCwd, mode: 'oneshot' })

    return {
      kind: 'java',
      toolchainId: 'gradle',
      toolchain: 'Gradle',
      name: basename(dir),
      role: boot ? 'service' : 'library',
      tasks,
      launchFrom: 'project',
      meta: {
        buildFile: file,
        springBoot: boot,
        wrapper: wrapper !== null,
        directory: basename(dir),
      },
    }
  },
}
