import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const labels = [[115, 97, 105, 108, 101, 105], [36187, 38647]]
  .map((codes) => String.fromCharCode(...codes))
const patterns = labels.flatMap((label) => [Buffer.from(label), Buffer.from(label, 'utf16le')])
const lower = (data) => data.map((byte) => byte >= 65 && byte <= 90 ? byte + 32 : byte)
const hasLabel = (data) => patterns.some((pattern) => lower(data).includes(pattern))
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString().split('\0').filter(Boolean)
let checked = 0
function check(path) {
  if (!existsSync(path)) return
  if (hasLabel(Buffer.from(relative(root, path))) || hasLabel(readFileSync(path))) {
    throw new Error(`发布名称检查失败：${relative(root, path)}`)
  }
  checked++
}
for (const name of tracked) check(join(root, name))
function walk(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) walk(child)
    else if (entry.isFile()) check(child)
  }
}
for (const directory of process.argv.slice(2)) walk(join(root, directory))
if (hasLabel(execFileSync('git', ['log', '-1', '--format=%B'], { cwd: root }))) {
  throw new Error('提交说明包含未清理的来源标识')
}
console.log(`发布名称检查通过：${checked} 个文件及当前提交说明`)
