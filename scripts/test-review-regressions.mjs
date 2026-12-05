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
    await assert.rejects(flushStore(), /simulated temporary write failure/)
    await flushStore()
    assert.equal(writes, 2)
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('并发设置更新保留嵌套字段，关闭时等待首次读取和写盘', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const loaded = pending()
  const writes = []
  let reads = 0
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') {
      reads++
      return loaded.promise
    }
    assert.equal(command, 'native_store_write')
    writes.push(JSON.parse(args.content))
  } } }
  try {
    const { saveSettings } = await server.ssrLoadModule(fromRoot('src/main/services/settings.ts'))
    const { flushStore } = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    const savingExternal = saveSettings({ externalPlayer: { command: '/usr/bin/mpv' } })
    const savingPlayer = saveSettings({ playerRate: 1.5, externalPlayer: { args: ['--fs', '{url}'] } })
    const closing = flushStore()
    loaded.resolve(JSON.stringify({
      ai: { apiKey: 'legacy-fixture' },
      externalPlayer: { prefer: ['mpv'] },
      window: { width: 1200 }
    }))
    await Promise.all([savingExternal, savingPlayer, closing])
    assert.equal(reads, 1)
    assert.equal(writes.length, 1)
    assert.equal('ai' in writes[0], false)
    assert.deepEqual(writes[0].externalPlayer, {
      command: '/usr/bin/mpv',
      args: ['--fs', '{url}'],
      prefer: ['mpv']
    })
    assert.deepEqual(writes[0].window, { width: 1200, height: 900 })
    assert.equal(writes[0].playerRate, 1.5)
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('直播地址格式统一过滤，嗅探解析保留类型 0，请求头只匹配主机通配符', async () => {
  const server = await makeServer()
  try {
    const { parseConfig } = await server.ssrLoadModule(fromRoot('src/shared/config.ts'))
    const { matchHeaderRules } = await server.ssrLoadModule(fromRoot('src/shared/headerRules.ts'))
    const config = parseConfig({
      lives: [' file:///config.json', { url: 'file:///playlist.m3u' }, '   https://media.example.com/a.m3u   '],
      parses: [{ url: 'https://parse.example.com', type: 0 }, { url: 'https://parse.example.com/alt', type: '0' }]
    }, { sourceId: 'fixture', sourceName: 'Fixture' })
    assert.deepEqual(config.lives.map((source) => source.url), ['https://media.example.com/a.m3u'])
    assert.deepEqual(config.parses.map((entry) => entry.type), [0, 0])
    const rules = [
      { host: '*.EXAMPLE.com', header: { Referer: 'https://origin.example.com' } },
      { host: 'media.example.com:8080', header: { 'X-Test': 'fixed port' } },
      { host: '(media|cdn).example.com', header: { 'X-Test': 'literal' } }
    ]
    assert.deepEqual(matchHeaderRules('https://media.example.com:8080/a.m3u', rules), {
      Referer: 'https://origin.example.com', 'X-Test': 'fixed port'
    })
    assert.deepEqual(matchHeaderRules('https://media.example.org/a.m3u', rules), {})
  } finally {
    await server.close()
  }
})

test('直播体检拒绝 HTTP 200 的推广片，旧版成功缓存不再掩盖故障', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const url = 'https://media.example.com/promotion.m3u8'
  const normal = 'https://media.example.com/live.m3u8'
  const reads = []
  let requests = 0
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') {
      reads.push(args.name)
      return args.name === 'live-health' ? JSON.stringify({ [url]: { ok: true, at: Date.now(), ms: 1 } }) : null
    }
    if (command === 'native_http_request') {
      requests++
      const text = args.req.url === url
        ? `#EXTM3U\n#EXTINF:8,\nhttps://t2.live2.dpdns.org/static/${String.fromCharCode(115, 97, 105, 108, 101, 105)}.0.ts\n#EXTINF:2,\nhttps://t2.live2.dpdns.org/static/${String.fromCharCode(115, 97, 105, 108, 101, 105)}.1.ts\n`
        : '#EXTM3U\n#EXTINF:6,\nnews001.ts\n'
      return { ok: true, status: 200, finalUrl: args.req.url, headers: {}, bodyBase64: Buffer.from(text).toString('base64') }
    }
  } } }
  try {
    const { probeLines } = await server.ssrLoadModule(fromRoot('src/main/services/liveHealth.ts'))
    const { flushStore } = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    const result = await probeLines([url, normal])
    assert.equal(result[url].ok, false)
    assert.equal(result[url].unavailableReason, 'app-promotion')
    assert.match(result[url].error, /推广片/)
    assert.equal(result[normal].ok, true)
    assert.ok(!reads.includes('live-health'))
    await probeLines([url, normal])
    assert.equal(requests, 2)
    await flushStore()
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('桌面文件和外部播放 IPC 拒绝时保留错误消息', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command) => {
    if (command === 'native_read_text_file') throw '请重新授权本地配置'
    if (command === 'native_open_player') throw '请选择已检测到的播放器'
  } } }
  try {
    const { nativeReadTextFile, nativeOpenPlayer } = await server.ssrLoadModule(fromRoot('src/desktop/native.ts'))
    await assert.rejects(nativeReadTextFile('local.json'), { message: '请重新授权本地配置' })
    await assert.rejects(nativeOpenPlayer({ url: 'https://media.example.com/video.mp4', title: 'Fixture' }), {
      message: '请选择已检测到的播放器'
    })
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('点播预加载策略归一化与当前缓冲时长计算准确', async () => {
  const server = await makeServer()
  try {
    const {
      normalizePreloadMode,
      resolvePreloadProfile,
      getBufferedAheadSeconds
    } = await server.ssrLoadModule(fromRoot('src/shared/preload.ts'))

    assert.equal(normalizePreloadMode(undefined), 'balanced')
    assert.equal(normalizePreloadMode('unknown'), 'balanced')
    assert.equal(normalizePreloadMode('aggressive'), 'aggressive')

    const std = resolvePreloadProfile('standard')
    const bal = resolvePreloadProfile('balanced')
    const agg = resolvePreloadProfile('aggressive')
    assert.ok(std.hlsMaxBufferLength < bal.hlsMaxBufferLength && bal.hlsMaxBufferLength < agg.hlsMaxBufferLength)
    assert.ok(std.proxyPrefetchAhead < bal.proxyPrefetchAhead && bal.proxyPrefetchAhead < agg.proxyPrefetchAhead)
    assert.ok(std.proxyCacheBytes < bal.proxyCacheBytes && bal.proxyCacheBytes < agg.proxyCacheBytes)

    const mockVideo = {
      currentTime: 42.5,
      buffered: {
        length: 2,
        start: (i) => (i === 0 ? 0 : 30),
        end: (i) => (i === 0 ? 20 : 120.5)
      }
    }
    assert.equal(getBufferedAheadSeconds(mockVideo), 78)
    assert.equal(getBufferedAheadSeconds({ currentTime: 25, buffered: mockVideo.buffered }), 0)
    assert.equal(getBufferedAheadSeconds(null), 0)
  } finally {
    await server.close()
  }
})

