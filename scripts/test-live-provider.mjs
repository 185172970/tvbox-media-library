import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { PROVIDER_STEM } from '../src/shared/providerWire.ts'

const fromRoot = (name) => fileURLToPath(new URL('../' + name, import.meta.url))
const makeServer = () => createServer({ configFile: fromRoot('vite.config.ts'),
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false }, appType: 'custom' })
const catalog = [{ title: '台湾', items: [
  { name: '东森新闻台', channelId: 'n88aa83' },
  { name: '东森电影台', channelId: 'n5502f4' }
] }, { title: '台灣2', items: [{ name: '東森新聞台', channelId: 'backup' }] },
{ title: '斗鱼影视', items: [{ name: '粤语电影', channelId: '/douyu/1226741' }] },
{ title: '歪歪影视', items: [{ name: '频道', channelId: '/yy/1382741638' }] },
{ title: '虎牙影视', items: [{ name: '电影', channelId: '/huya/10383963' }] }]

test('动态直播目录覆盖全部分组并将繁体旧链接映射到当前频道', async () => {
  const server = await makeServer()
  try {
    const { parseDynamicLiveCatalog, matchDynamicLiveChannel, dynamicChannelId, isDynamicLiveCatalog } =
      await server.ssrLoadModule(fromRoot('src/shared/dynamicLive.ts'))
    const channels = parseDynamicLiveCatalog(catalog)
    assert.equal(channels.length, 6)
    assert.equal(channels[2].group, '动态直播·台灣2')
    assert.equal(dynamicChannelId(channels[3].url), '/douyu/1226741')
    assert.equal(dynamicChannelId(channels[4].url), '/yy/1382741638')
    assert.equal(dynamicChannelId(channels[5].url), '/huya/10383963')
    const matched = matchDynamicLiveChannel('http://4gtv.cnlive.club/channel/old/index.m3u8?q=1', '東森新聞', channels)
    assert.equal(dynamicChannelId(matched.url), 'n88aa83')
    assert.equal(dynamicChannelId(matchDynamicLiveChannel('http://4gtv.cnlive.club/channel/n5ca63a3a/index.m3u8', '', channels).url), 'n88aa83')
    for (const url of ['https://evilcnlive.club/channel/x/index.m3u8', 'https://cnlive.club.evil.com/channel/x/index.m3u8',
      'https://u:p@cnlive.club/channel/x/index.m3u8', 'https://live-provider.invalid/play?channelId=x%26other=y']) {
      assert.equal(dynamicChannelId(url), null)
    }
    assert.ok(isDynamicLiveCatalog('https://live-provider.invalid/catalog'))
    assert.equal(isDynamicLiveCatalog('https://live-provider.invalid.evil.com/catalog'), false)
    assert.throws(() => parseDynamicLiveCatalog([{ title: '更新', items: [{ name: '请立即更新', channelId: 'update' }] }]), /更新/)
  } finally { await server.close() }
})

test('动态取流合并并发请求、缓存短期结果、强制重取并拒绝推广片', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  let catalogs = 0, checkouts = 0, promo = false
  const writes = []
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') return null
    if (command === 'native_store_write') { writes.push(args.content); return }
    if (command === 'native_live_request') {
      assert.match(args.req.userId, /^[a-f0-9-]{36}$/i)
      if (args.req.operation === 'catalog') { catalogs++; return catalog }
      checkouts++
      assert.equal(args.req.channelId, 'n88aa83')
      return { success: true, streamUrl: `https://media.example.com/live.m3u8?sign=fixture${checkouts}` }
    }
    if (command === 'native_http_request') {
      assert.equal(args.req.route, 'direct')
      const body = promo ? `#EXTM3U\n#EXTINF:8,\nhttps://t2.live2.dpdns.org/static/${PROVIDER_STEM}.0.ts\n` : '#EXTM3U\n#EXTINF:6,\nvideo.jpeg\n'
      return { ok: true, status: 200, finalUrl: args.req.url, headers: {}, bodyBase64: Buffer.from(body).toString('base64') }
    }
    throw new Error(`Unexpected invocation ${command}`)
  } } }
  try {
    const { resolveLiveUrl } = await server.ssrLoadModule(fromRoot('src/main/services/liveProvider.ts'))
    const { flushStore } = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    const old = 'http://4gtv.cnlive.club/channel/n5ca63a3a/index.m3u8?q=expired'
    const [first, second] = await Promise.all([resolveLiveUrl(old, '東森新聞'), resolveLiveUrl(old, '東森新聞')])
    assert.equal(first.url, second.url)
    assert.equal(first.provider, 'dynamic')
    assert.equal(catalogs, 1)
    assert.equal(checkouts, 1)
    assert.equal((await resolveLiveUrl(old)).url, first.url)
    const fresh = await resolveLiveUrl(old, '', true)
    assert.notEqual(fresh.url, first.url)
    assert.equal(checkouts, 2)
    promo = true
    await assert.rejects(resolveLiveUrl(old, '', true), /推广片/)
    promo = false
    await resolveLiveUrl(old)
    assert.equal(checkouts, 4, 'failed renewal must not resurrect the old cached signature')
    const direct = await resolveLiveUrl('https://other.example/live.m3u8')
    assert.deepEqual(direct, { url: 'https://other.example/live.m3u8' })
    await flushStore()
    assert.ok(writes.length)
    assert.ok(writes.every((text) => !text.includes('fixture') && !text.includes('streamUrl')))
  } finally { globalThis.window = previous; await server.close() }
})

test('后台体检不申请动态签名或将频道页面误判为死链', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  let httpCalls = 0, bridgeCalls = 0
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command) => {
    if (command === 'native_store_read') return null
    if (command === 'native_http_request') httpCalls++
    if (command === 'native_live_request') bridgeCalls++
  } } }
  try {
    const { probeLines } = await server.ssrLoadModule(fromRoot('src/main/services/liveHealth.ts'))
    const health = await probeLines(['https://live-provider.invalid/play?channelId=n88aa83',
      'http://4gtv.cnlive.club/channel/n5ca63a3a/index.m3u8?q=1'])
    assert.deepEqual(health, {})
    assert.equal(httpCalls, 0)
    assert.equal(bridgeCalls, 0)
  } finally { globalThis.window = previous; await server.close() }
})

test('无扩展名的直播地址按响应字节识别 HLS 和 FLV，拒绝 HTML 页面', async () => {
  const server = await makeServer()
  const previous = globalThis.window
  let format = 'hls'
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => {
    if (command === 'native_store_read') return null
    if (command === 'native_store_write') return
    if (command === 'native_live_request') return args.req.operation === 'catalog' ? catalog
      : { success: true, streamUrl: 'https://media.example.com/stream' }
    if (command === 'native_http_request') {
      const body = format === 'hls' ? Buffer.from('#EXTM3U\n#EXTINF:6,\nvideo.jpeg\n')
        : format === 'flv' ? Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9]) : Buffer.from('<html>Offline</html>')
      return { ok: true, status: 200, finalUrl: args.req.url, headers: {}, bodyBase64: body.toString('base64') }
    }
  } } }
  try {
    const { resolveLiveUrl } = await server.ssrLoadModule(fromRoot('src/main/services/liveProvider.ts'))
    const { flushStore } = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    const url = 'https://live-provider.invalid/play?channelId=n88aa83'
    assert.equal((await resolveLiveUrl(url, '', true)).mediaType, 'hls')
    format = 'flv'
    assert.equal((await resolveLiveUrl(url, '', true)).mediaType, 'flv')
    format = 'html'
    await assert.rejects(resolveLiveUrl(url, '', true), /有效的 HLS 或 FLV/)
    await flushStore()
  } finally { globalThis.window = previous; await server.close() }
})

test('Android 原生能力启用动态目录，普通浏览器跳过，并保留原订阅地址', async () => {
  const server = await createServer({ configFile: fromRoot('vite.web.config.ts'),
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false }, appType: 'custom' })
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch
  let requests = 0
  globalThis.window = { TVBoxNative: { usesNativeSourceReader: () => true, supportsDynamicLive: () => true }, setTimeout, clearTimeout }
  globalThis.fetch = async (address) => {
    requests++
    assert.match(address, /^\/api\/source\?/)
    return new Response(JSON.stringify({ text: JSON.stringify(catalog), url: 'https://live-provider.invalid/catalog' }),
      { headers: { 'Content-Type': 'application/json' } })
  }
  const original = 'http://4gtv.cnlive.club/channel/n5ca63a3a/index.m3u8?q=old'
  const source = { playlists: [{ name: '动态直播', url: 'https://live-provider.invalid/catalog' }],
    channels: [{ name: '東森新聞', group: '原订阅', url: original }] }
  try {
    const { loadChannels } = await server.ssrLoadModule(fromRoot('web/media.ts'))
    const result = await loadChannels([source])
    assert.equal(result.errors.length, 0)
    assert.equal(result.channels.length, 7)
    assert.ok(result.channels.every((channel) => channel.url.startsWith('https://live-provider.invalid/play?')))
    assert.equal(source.channels[0].url, original)
    assert.equal(requests, 1)
    globalThis.window.TVBoxNative = undefined
    const browser = await loadChannels([{ ...source, channels: [] }])
    assert.equal(browser.channels.length, 0)
    assert.equal(requests, 1)
  } finally {
    globalThis.window = previousWindow; globalThis.fetch = previousFetch; await server.close()
  }
})

test('同名剧集按线路索引备用地址，重复集名不串集或覆盖历史', async () => {
  const server = await createServer({ configFile: fromRoot('vite.web.config.ts'),
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false }, appType: 'custom' })
  try {
    const { episodeQueue, recentSeries } = await server.ssrLoadModule(fromRoot('web/media.ts'))
    const line = (name, names) => ({ name, episodes: names.map((label, index) =>
      ({ name: label, index, url: 'https://media.example/' + name + '/' + index + '.mp4' })) })
    const preferred = line('one', ['第１集', '花絮', '花絮', '预告'])
    const other = line('two', ['花絮', ' 第1集 ', '预告', '预告'])
    const queue = episodeQueue({ key: 'series', title: '测试' }, [preferred, other, other], preferred)
    assert.deepEqual(queue[0].alternatives, ['https://media.example/two/1.mp4'])
    assert.deepEqual(queue.slice(1).map((e) => e.alternatives), [[], [], []])
    assert.notEqual(queue[1].key, queue[2].key)
    assert.equal(queue[0].key, JSON.stringify(['series', 'one', '第１集']))
    const copy = episodeQueue({ key: 'series', title: '测试' }, [preferred, other], { ...preferred })
    assert.deepEqual(copy, queue)
    const legacy = { key: 'old-key', title: '测试' }
    const history = [queue[2], queue[1], legacy, queue[0]]
    assert.deepEqual(recentSeries(history), [queue[2], legacy])
    assert.equal(history.length, 4)
  } finally {
    await server.close()
  }
})

test('直播列表先展示快源，合并后保留原订阅顺序并去除重复请求', async () => {
  const server = await createServer({ configFile: fromRoot('vite.web.config.ts'),
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false }, appType: 'custom' })
  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  globalThis.window = { setTimeout, clearTimeout }
  const requests = []
  let release
  const slow = new Promise((resolve) => { release = resolve })
  globalThis.fetch = async (address) => {
    requests.push(address)
    if (address.endsWith('slow')) await slow
    return new Response('频道,' + address + '.m3u8')
  }
  try {
    const { loadChannels, channelQueue } = await server.ssrLoadModule(fromRoot('web/media.ts'))
    const playlists = ['slow', 'fast', 'fast'].map((id) => ({ name: '测试', url: 'https://media.example/' + id }))
    const updates = []
    const result = await loadChannels([{ playlists, channels: [] }], undefined, (part) => {
      updates.push(part.channels.map((c) => c.url))
      release()
    })
    assert.equal(requests.length, 2)
    assert.deepEqual(updates[0], ['https://media.example/fast.m3u8'])
    const queue = channelQueue(result.channels)
    assert.equal(queue.length, 1)
    assert.equal(queue[0].url, 'https://media.example/slow.m3u8')
    assert.deepEqual(queue[0].alternatives, ['https://media.example/fast.m3u8'])
  } finally {
    release()
    globalThis.window = previousWindow
    globalThis.fetch = previousFetch
    await server.close()
  }
})

test('中英文 README 的配置和直播列表示例能直接导入', async () => {
  const server = await createServer({ configFile: fromRoot('vite.web.config.ts'),
    optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, ws: false }, appType: 'custom' })
  try {
    const { importSource } = await server.ssrLoadModule(fromRoot('web/media.ts'))
    for (const name of ['README.md', 'README.en.md']) {
      const text = await readFile(fromRoot(name), 'utf8')
      const examples = [...text.matchAll(/^`{3}(json|m3u|text)\r?\n([\s\S]*?)^`{3}/gm)]
      assert.ok(examples.some(([, format]) => format === 'json'))
      for (const [, format, config] of examples) {
        const source = importSource(config, name)
        if (format === 'json') {
          assert.equal(source.sites.length, 1)
          assert.equal(source.playlists.length, 1)
          assert.equal(source.epgUrls.length, 1)
        } else {
          assert.equal(source.channels.length, 1)
          assert.equal(source.channels[0].url, 'https://example.org/live/index.m3u8')
          if (format === 'm3u') assert.equal(source.epgUrls.length, 1)
        }
      }
    }
  } finally {
    await server.close()
  }
})

test('内置直播清单恢复为 v0.1.13 的 7 个入口，升级保留用户配置与授权状态', async () => {
  const server = await makeServer()
  const previousWindow = globalThis.window
  globalThis.window = { setTimeout, clearTimeout, __TAURI_INTERNALS__: { invoke: async () => null } }
  try {
    const { buildBundledTestSource, restoreTestSource } = await server.ssrLoadModule(fromRoot('web/media.ts'))
    const current = buildBundledTestSource()
    assert.equal(current.playlists.length, 7)
    assert.equal(current.playlists[0].url, 'https://live-provider.invalid/catalog')
    assert.ok(current.playlists.some(p => p.url === 'https://live.hacks.tools/tv/ipv4/categories/hong_kong.m3u'))
    assert.ok(current.playlists.some(p => p.url === 'https://live.hacks.tools/tv/ipv4/categories/macau.m3u'))
    assert.ok(current.playlists.some(p => p.url === 'https://live.hacks.tools/tv/ipv4/categories/taiwan.m3u'))
    assert.ok(current.playlists.some(p => p.url === 'https://raw.githubusercontent.com/rivergod520/iptv2/main/from-the-web/from-the-web.m3u'))
    assert.ok(current.playlists.some(p => p.url === 'https://live.zbds.top/tv/iptv4.m3u'))
    assert.ok(current.playlists.some(p => p.url === 'https://live.hacks.tools/tv/iptv4.txt'))

    const oldPlaylists = [{ name: '港澳台与大陆精选', url: 'https://raw.githubusercontent.com/185172970/tvbox-media-library/main/samples/verified-live.m3u' }]
    const old = { ...current, playlists: oldPlaylists, epgUrls: ['https://old.example/epg'] }
    const custom = { ...old, id: 'user' }
    assert.equal(restoreTestSource(custom), custom)
    assert.equal(restoreTestSource({ ...old, enabled: false }).enabled, false)
    assert.equal(restoreTestSource({ ...old, bundledVersion: undefined }).enabled, false)
    const restored = restoreTestSource(old)
    assert.deepEqual(restored.epgUrls, current.epgUrls)
    assert.deepEqual(restored.playlists, current.playlists)
    assert.equal(restoreTestSource(restored), restored)

    const store = await server.ssrLoadModule(fromRoot('src/main/services/store.ts'))
    const sources = await server.ssrLoadModule(fromRoot('src/main/services/sources.ts'))
    const bundled = { id: current.id, name: '测试', kind: 'bundled', url: current.id, enabled: true, raw: { version: '2026-12-25', lives: oldPlaylists } }
    const user = { ...bundled, id: 'user', kind: 'url', enabled: false }
    store.writeStore('sources', [bundled, user])
    await sources.hydrate()
    const list = await sources.listSources()
    assert.deepEqual(list[1], user)
    assert.equal(list[0].liveCount, 7)
    assert.equal(list[0].raw.version, '2026-12-25-2')
    await store.flushStore()
  } finally {
    globalThis.window = previousWindow
    await server.close()
  }
})
