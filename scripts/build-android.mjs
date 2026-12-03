import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const android = fileURLToPath(new URL('../android', import.meta.url))
const windows = process.platform === 'win32'
const command = windows ? 'gradlew.bat' : './gradlew'
const target = process.argv[2]
const tasks =
  target === 'mobile'
    ? [':app:assembleMobileDebug']
    : target === 'tv'
      ? [':app:assembleTvDebug']
      : target === 'tv-legacy'
        ? [':app:assembleTvLegacyDebug']
        : [':app:assembleMobileDebug', ':app:assembleTvDebug', ':app:assembleTvLegacyDebug']

const result = spawnSync(command, ['--no-daemon', ...tasks], {
  cwd: android,
  shell: windows,
  stdio: 'inherit'
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
