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

test('同一地址的片源代理请求与播放直连请求不会互相复用', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const waiting = pending()
  const routes = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, { req }) => {
    assert.equal(command, 'native_http_request')
    routes.push(req.route ?? 'system')
    await waiting.promise
    return { ok: true, status: 200, finalUrl: req.url, headers: {}, bodyBase64: '' }
  } } }
  try {
    const { request } = await server.ssrLoadModule(fromRoot('src/main/services/http.ts'))
    const url = 'https://source.example.com/shared'
    const source = request(url)
    const duplicate = request(url, { route: 'system' })
    const playback = request(url, { route: 'direct' })
    waiting.resolve()
    await Promise.all([source, duplicate, playback])
    assert.deepEqual(routes, ['system', 'direct'])
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('片源详情明确限制地区时直连重试，普通错误与 POST 不切换出口', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const visited = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, { req }) => {
    assert.equal(command, 'native_http_request')
    visited.push(req)
    const ordinary = req.url.endsWith('/ordinary')
    const success = req.route === 'direct' && req.url.endsWith('/detail')
    return {
      ok: success, status: success ? 200 : 404, statusText: 'Not Found', finalUrl: req.url,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      bodyBase64: Buffer.from(success ? '{"list":[{"vod_id":"1"}]}'
        : ordinary ? 'Page Not Found' : '请使用中国大陆网络访问，海外无法访问').toString('base64')
    }
  } } }
  try {
    const { fetchJson, request } = await server.ssrLoadModule(fromRoot('src/main/services/http.ts'))
    const detail = await fetchJson('https://source.example.com/detail', { header: { Referer: 'https://source.example.com/' } })
    assert.equal(detail.list[0].vod_id, '1')
    assert.deepEqual(visited.map((req) => req.route ?? 'system'), ['system', 'direct'])
    assert.deepEqual(visited[1].headers, visited[0].headers)
    assert.ok(visited[1].timeoutMs <= visited[0].timeoutMs)
    assert.ok(Number.isInteger(visited[1].timeoutMs))
    await assert.rejects(request('https://source.example.com/ordinary'), /HTTP 404/)
    await assert.rejects(request('https://source.example.com/post', { method: 'POST', body: 'query=1' }), /中国大陆网络/)
    await assert.rejects(request('https://source.example.com/blocked'), /中国大陆网络/)
    assert.deepEqual(visited.slice(2).map((req) => [new URL(req.url).pathname, req.route ?? 'system']), [
      ['/ordinary', 'system'], ['/post', 'system'], ['/blocked', 'system'], ['/blocked', 'direct']
    ])
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('播放页与跳板使用直连，海外限制的 404 保留原因与站点域名', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const visited = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') return null
    assert.equal(command, 'native_http_request')
    const { req } = args
    visited.push(req)
    const landing = req.url.endsWith('/landing')
    return {
      ok: !landing, status: landing ? 404 : 200, finalUrl: req.url, headers: {},
      bodyBase64: Buffer.from(landing
        ? '<h1>404</h1><p>请使用中国大陆网络访问，海外无法访问</p>'
        : '<meta http-equiv="refresh" content="0;url=https://play.example.com/landing">').toString('base64')
    }
  } } }
  try {
    const { resolvePlayUrl } = await server.ssrLoadModule(fromRoot('src/main/services/parse.ts'))
    const result = await resolvePlayUrl('https://play.example.com/watch')
    assert.equal(result.ok, false)
    assert.equal(visited.length, 2)
    assert.ok(visited.every((req) => req.route === 'direct'))
    assert.match(result.attempts[0].error, /中国大陆网络.*play\.example\.com.*Clash TUN.*DIRECT/)
    assert.match(result.error, /中国大陆网络.*play\.example\.com/)
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('解析接口与媒体探测的清单、HEAD、Range 和分片采样均使用播放出口', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const visited = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') {
      return args.name === 'parses' ? JSON.stringify([
        { name: 'Fixture', type: 1, url: 'https://parse.example.com/?url=', flags: [] }
      ]) : null
    }
    if (command === 'native_store_write') return
    assert.equal(command, 'native_http_request')
    const { req } = args
    visited.push(req)
    const head = req.method === 'HEAD'
    const text = req.url.includes('parse.example.com')
      ? JSON.stringify({ url: 'https://cdn.example.com/video.m3u8' })
      : req.url.endsWith('.m3u8')
        ? '#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST\n'
        : ''
    return {
      ok: !head, status: head ? 405 : 200, finalUrl: req.url,
      headers: head ? {} : { 'content-range': 'bytes 0-0/1000000' },
      bodyBase64: Buffer.from(text).toString('base64')
    }
  } } }
  try {
    const { resolvePlayUrl } = await server.ssrLoadModule(fromRoot('src/main/services/parse.ts'))
    const { probeMedia } = await server.ssrLoadModule(fromRoot('src/main/services/mediaProbe.ts'))
    const { flushStore } = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    const resolved = await resolvePlayUrl('https://play.example.com/watch')
    assert.equal(resolved.ok, true)
    assert.equal(resolved.url, 'https://cdn.example.com/video.m3u8')
    const result = await probeMedia(resolved.url)
    assert.equal(result.ok, true)
    assert.ok(visited.some((req) => req.url.includes('parse.example.com')))
    assert.ok(visited.some((req) => req.method === 'HEAD'))
    assert.ok(visited.some((req) => req.headers?.Range === 'bytes=0-0'))
    assert.ok(visited.some((req) => req.headers?.Range === 'bytes=0-65535'))
    assert.ok(visited.every((req) => req.route === 'direct'))
    assert.ok(visited.filter((req) => !req.url.includes('parse.example.com') && !req.url.includes('play.example.com')).every((req) => req.background === true))
    await flushStore()
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('200 OK 合法 JSON 含敏感文案不误杀，直连重试失败保留地区提示且 maxBytes=0 不复用全量去重', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const visited = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, { req }) => {
    assert.equal(command, 'native_http_request')
    visited.push(req)
    if (req.url.endsWith('/json-ok')) {
      return {
        ok: true, status: 200, statusText: 'OK', finalUrl: req.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyBase64: Buffer.from(JSON.stringify({
          code: 1,
          list: [{ vod_id: '9', vod_content: '简介：本片仅限中国大陆地区观看，海外无法访问' }]
        })).toString('base64')
      }
    }
    if (req.url.endsWith('/retry-fail')) {
      if (req.route === 'direct') throw new Error('Upstream has no public address')
      return {
        ok: false, status: 403, statusText: 'Forbidden', finalUrl: req.url,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyBase64: Buffer.from('China Mainland Only').toString('base64')
      }
    }
    return {
      ok: true, status: 200, statusText: 'OK', finalUrl: req.url,
      headers: {}, bodyBase64: Buffer.from(req.maxBytes === 0 ? '' : 'full-body').toString('base64')
    }
  } } }
  try {
    const { fetchJson, request } = await server.ssrLoadModule(fromRoot('src/main/services/http.ts'))
    const okData = await fetchJson('https://source.example.com/json-ok')
    assert.equal(okData.list[0].vod_id, '9')
    assert.equal(visited.filter((req) => req.url.endsWith('/json-ok')).length, 1)

    await assert.rejects(
      request('https://source.example.com/retry-fail'),
      /中国大陆网络.*fake-ip-filter.*直连重试失败：Upstream has no public address/
    )

    const [headLike, full] = await Promise.all([
      request('https://source.example.com/dedup', { maxBytes: 0 }),
      request('https://source.example.com/dedup')
    ])
    assert.equal(headLike.buffer.length, 0)
    assert.equal(Buffer.from(full.buffer).toString(), 'full-body')
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

test('200 正常播放页含地区提示词仍可提取直链，海外播放页直连失败可回退系统代理', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  const visited = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') return null
    assert.equal(command, 'native_http_request')
    const { req } = args
    visited.push(req)
    if (req.url.endsWith('/with-notice')) {
      return {
        ok: true, status: 200, finalUrl: req.url, headers: { 'content-type': 'text/html' },
        bodyBase64: Buffer.from('<p>提示：海外无法访问请切换线路</p><script>var main="https://cdn.example.com/ok.m3u8";</script>').toString('base64')
      }
    }
    if (req.url.endsWith('/overseas')) {
      if (req.route === 'direct') throw new Error('Connection reset by peer')
      return {
        ok: true, status: 200, finalUrl: req.url, headers: { 'content-type': 'text/html' },
        bodyBase64: Buffer.from('<script>var main="https://cdn.example.com/overseas.m3u8";</script>').toString('base64')
      }
    }
    return {
      ok: true, status: 200, finalUrl: req.url, headers: { 'content-type': 'text/html' },
      bodyBase64: Buffer.from('<p>仅限中国大陆用户观看</p>').toString('base64')
    }
  } } }
  try {
    const { resolvePlayUrl } = await server.ssrLoadModule(fromRoot('src/main/services/parse.ts'))
    const okRes = await resolvePlayUrl('https://play.example.com/with-notice')
    assert.equal(okRes.ok, true)
    assert.equal(okRes.url, 'https://cdn.example.com/ok.m3u8')

    const overseasRes = await resolvePlayUrl('https://play.example.com/overseas')
    assert.equal(overseasRes.ok, true)
    assert.equal(overseasRes.url, 'https://cdn.example.com/overseas.m3u8')
    assert.deepEqual(
      visited.filter((req) => req.url.endsWith('/overseas')).map((req) => req.route ?? 'system'),
      ['direct', 'system']
    )

    const blocked200 = await resolvePlayUrl('https://play.example.com/blocked-200')
    assert.equal(blocked200.ok, false)
    assert.match(blocked200.error, /中国大陆网络.*fake-ip-filter/)
  } finally {
    globalThis.window = previous
    await server.close()
  }
})

