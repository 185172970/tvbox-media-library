import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const triples = {
  'win32-x64': ['x86_64-pc-windows-msvc', 'windows', 'amd64', '.exe'],
  'darwin-arm64': ['aarch64-apple-darwin', 'darwin', 'arm64', ''],
  'darwin-x64': ['x86_64-apple-darwin', 'darwin', 'amd64', ''],
  'linux-x64': ['x86_64-unknown-linux-gnu', 'linux', 'amd64', '']
}
const requested = process.env.TAURI_ENV_TARGET_TRIPLE || process.env.RUST_TARGET
const spec = requested
  ? Object.values(triples).find(([triple]) => triple === requested)
  : triples[`${process.platform}-${process.arch}`]
if (!spec) throw new Error(`不支持的直播桥接构建平台：${requested || `${process.platform}-${process.arch}`}`)
const [triple, GOOS, GOARCH, ext] = spec
mkdirSync(`${root}/src-tauri/binaries`, { recursive: true })
const output = `${root}/src-tauri/binaries/live-bridge-${triple}${ext}`
const built = spawnSync(process.env.GO_BINARY || 'go', ['build', '-trimpath', '-ldflags=-s -w', '-o', output, '.'], {
  cwd: `${root}/bridge`, env: { ...process.env, CGO_ENABLED: '0', GOOS, GOARCH }, stdio: 'inherit'
})
if (built.error) throw built.error
if (built.status) process.exit(built.status)
