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
