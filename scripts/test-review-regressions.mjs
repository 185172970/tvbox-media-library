import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const fromRoot = (name) => fileURLToPath(new URL('../' + name, import.meta.url))
const makeServer = () => createServer({
  configFile: fromRoot('vite.config.ts'),
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, ws: false },
  appType: 'custom'
})
const pending = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('切换配置后，旧首页响应不覆盖新首页', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const stale = pending()
  globalThis.window = {
    api: {
      home: { sections: async () => stale.promise },
      category: { cancel: async () => {} },
      sites: { setEnabled: async () => {} }
    }
  }
  try {
    const { useApp } = await server.ssrLoadModule(fromRoot('src/renderer/src/store/useApp.ts'))
    useApp.setState({ sites: [{ key: 'old', enabled: true }] })
    const loading = useApp.getState().loadHome()
    await useApp.getState().setSiteEnabled('old', false)
    stale.resolve([{ key: 'old-source' }])
    await loading
    assert.deepEqual(useApp.getState().home, [])
    assert.equal(useApp.getState().homeLoaded, false)
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('临时写盘失败后下一次 flush 会保留并重试数据', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  let writes = 0
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => {
    if (++writes === 1) throw new Error('simulated temporary write failure')
  } } }
  try {
    const { writeStore, flushStore } = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    writeStore('recovery-test', { value: 42 })
    await flushStore()
    await flushStore()
    assert.equal(writes, 2)
  } finally {
    globalThis.window = previous
    await server.close()
  }
})
