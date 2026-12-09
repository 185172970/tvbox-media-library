import { isTauriRuntime, nativeLiveRequest } from '@desktop/native'
import { matchDynamicLiveChannel, parseDynamicLiveCatalog, dynamicChannelId } from '@shared/dynamicLive'
import type { RawChannel } from '@shared/livePlaylist'
import type { LivePlayback } from '@shared/types'
import { readStore, writeStore } from './store'
import { decodeResponse, request } from './http'
import { isAppPromotionPlaylist, LIVE_APP_PROMOTION_ERROR } from '@shared/livePlaylist'

const CATALOG_TTL = 10 * 60_000
const STREAM_TTL = 60_000
let catalog: { at: number; channels: RawChannel[] } | undefined
let catalogTask: Promise<RawChannel[]> | undefined
const streams = new Map<string, { at: number; result: LivePlayback }>()
const resolving = new Map<string, Promise<LivePlayback>>()
let userTask: Promise<string> | undefined

function userId(): Promise<string> {
  return userTask ??= (async () => {
    const stored = await readStore<{ userId?: string }>('live-provider', {})
    if (stored.userId && /^[a-f0-9-]{36}$/i.test(stored.userId)) return stored.userId
    const userId = crypto.randomUUID()
    writeStore('live-provider', { userId })
    return userId
  })()
}

export async function loadDynamicLiveCatalog(force = false): Promise<RawChannel[]> {
  if (!isTauriRuntime()) throw new Error('动态直播源需要 Windows 或 macOS 桌面版')
  if (!force && catalog && Date.now() - catalog.at < CATALOG_TTL) return catalog.channels
  if (catalogTask) return catalogTask
  const task = (async () => {
    const data = await nativeLiveRequest({ operation: 'catalog', userId: await userId() })
    const channels = parseDynamicLiveCatalog(data)
    catalog = { at: Date.now(), channels }
    return channels
  })()
  catalogTask = task
  try { return await task } finally { if (catalogTask === task) catalogTask = undefined }
}

export async function resolveLiveUrl(url: string, name = '', force = false): Promise<LivePlayback> {
  const originalId = dynamicChannelId(url)
  if (!originalId) return { url }
  const channels = await loadDynamicLiveCatalog()
  const mapped = matchDynamicLiveChannel(url, name, channels)
  const id = mapped ? dynamicChannelId(mapped.url)! : originalId
  // Use the ID, not an old timestamp in the imported URL, as the cache key.
  if (force) streams.delete(id)
  const cached = streams.get(id)
  if (!force && cached && Date.now() - cached.at < STREAM_TTL) return cached.result
  const existing = resolving.get(id)
  if (existing) return existing
  const task = (async (): Promise<LivePlayback> => {
    const data = await nativeLiveRequest({ operation: 'resolve', channelId: id, userId: await userId() })
    const result = data as { success?: unknown; streamUrl?: unknown }
    if (!result || result.success !== true || typeof result.streamUrl !== 'string') {
      throw new Error('动态直播服务未提供此频道的直播地址，请换一条线路')
    }
    let parsed: URL
    try { parsed = new URL(result.streamUrl) } catch { throw new Error('动态直播返回的直播地址无效') }
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error('动态直播返回的直播协议不受支持')
    const response = await request(parsed.toString(), { route: 'direct', timeout: 12, maxBytes: 4096 })
    const text = decodeResponse(response)
    if (isAppPromotionPlaylist(text, response.finalUrl)) throw new Error(LIVE_APP_PROMOTION_ERROR)
    const isHls = /^\s*#EXTM3U\b/i.test(text)
    const isFlv = response.buffer[0] === 0x46 && response.buffer[1] === 0x4c && response.buffer[2] === 0x56
    if (!isHls && !isFlv) throw new Error('动态直播未返回有效的 HLS 或 FLV 媒体，请换一条线路')
    const playback: LivePlayback = { url: response.finalUrl || parsed.toString(), provider: 'dynamic', mediaType: isHls ? 'hls' : 'flv' }
    streams.set(id, { at: Date.now(), result: playback })
    // Signed playback addresses are deliberately kept in memory only.
    if (streams.size > 100) streams.delete(streams.keys().next().value!)
    return playback
  })()
  resolving.set(id, task)
  try { return await task } finally { if (resolving.get(id) === task) resolving.delete(id) }
}
