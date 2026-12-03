import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const output = join(root, 'dist-web')
const licenseDir = join(output, 'licenses')
await mkdir(licenseDir, { recursive: true })
await copyFile(join(root, 'LICENSE'), join(licenseDir, 'TVBox-Media-Library.txt'))

for (const name of ['hls.js', 'react', 'react-dom', 'scheduler', 'vite']) {
  const packageDir = join(root, 'node_modules', name)
  const notices = (await readdir(packageDir)).filter((entry) => /^(licen[cs]e|notice)([_.-]|$)/i.test(entry))
  if (!notices.some((entry) => /^licen[cs]e/i.test(entry))) throw new Error(`缺少 ${name} 许可证`)
  for (const notice of notices) await copyFile(join(packageDir, notice), join(licenseDir, `${name}-${notice}.txt`))
}

const files = (await readdir(output, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name !== 'sw.js' && !entry.name.startsWith('.'))
  .map((entry) => join(entry.parentPath, entry.name).slice(output.length + 1).replaceAll('\\', '/'))
  .sort()
const hash = createHash('sha256')
for (const file of files) hash.update(await readFile(join(output, file)))
const version = hash.digest('hex').slice(0, 16)
const sw = `const prefix = 'tvbox-shell:' + self.registration.scope + ':'
const cacheName = prefix + '${version}'
const assets = ${JSON.stringify(files)}.map(file => new URL(file, self.registration.scope).href)
const start = new URL('index.html', self.registration.scope).href

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)))
})

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(prefix) && key !== cacheName)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()))
})

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return
  const url = new URL(event.request.url)
  if (event.request.mode === 'navigate' &&
      (url.pathname === new URL(start).pathname || url.pathname === new URL(self.registration.scope).pathname) &&
      url.origin === self.location.origin) {
    event.respondWith(caches.open(cacheName).then(cache => cache.match(start)).then(hit => hit || fetch(event.request)))
    return
  }
  if (assets.includes(url.href)) {
    event.respondWith(caches.open(cacheName).then(cache => cache.match(event.request)).then(hit => hit || fetch(event.request)))
  }
})
`
await writeFile(join(output, 'sw.js'), sw)
