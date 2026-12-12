import type { LiveGroupEntry, LiveResult, LiveSourceStat, ParsedConfig } from '@shared/types'
import { parseLiveContent } from '@shared/livePlaylist'
import { BUNDLED_LIVE_PLAYLIST, BUNDLED_LIVE_URL } from '@shared/bundledLive'
import { TEST_SOURCE_ID } from '@shared/testSource'
import type { RawChannel } from '@shared/livePlaylist'
import { isHttpUrl } from '@shared/liveUrl'
import { getSettings } from './settings'
import { fetchText } from './http'
import { getParsed, listSources } from './sources'
import { isDynamicLiveCatalog, matchDynamicLiveChannel, dynamicChannelId } from '@shared/dynamicLive'
import { loadDynamicLiveCatalog } from './liveProvider'

/**
 * 电视直播源的解析。
 *
 * 内置清单在本地解析，其余订阅按配置地址读取。
 * 两种格式都要吃：
 *   · m3u —— 标准的 #EXTM3U / #EXTINF:-1 tvg-name="..." group-title="...",显示名
 *   · txt —— 国内常见的「分组名,#genre#」开头，随后每行「频道名,地址」
 * type 字段只能当提示，实际以内容判断（配置写错了也能用）。
 */

/** 合并同一频道的多条线路：同名频道收成一张卡，卡上列出来自哪些源 */
function mergeChannels(raw: Array<RawChannel & { source: string }>): LiveGroupEntry[] {
  const byName = new Map<string, LiveGroupEntry['channels'][number]>()

  for (const ch of raw) {
    const key = ch.name
    const hit = byName.get(key)
    if (hit) {
      if (!hit.urls.some((u) => u.url === ch.url)) hit.urls.push({ url: ch.url, source: ch.source })
      if (!hit.logo && ch.logo) hit.logo = ch.logo
      continue
    }
    byName.set(key, {
      name: ch.name,
      group: ch.group,
      logo: ch.logo,
      urls: [{ url: ch.url, source: ch.source }]
    })
  }

  const groups = new Map<string, LiveGroupEntry>()
  for (const ch of byName.values()) {
    let g = groups.get(ch.group)
    if (!g) {
      g = { name: ch.group, channels: [] }
      groups.set(ch.group, g)
    }
    g.channels.push(ch)
  }
  for (const g of groups.values()) g.channels.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))

  // 「其它」永远排最后，其余按频道数从多到少
  return [...groups.values()].sort((a, b) => {
    if (a.name === '其它') return 1
    if (b.name === '其它') return -1
    return b.channels.length - a.channels.length || a.name.localeCompare(b.name, 'zh-CN')
  })
}

/** 从所有启用配置源里收集 lives，并去重 */
export function collectLiveSources(parsed: ParsedConfig[]): Array<{ name: string; url: string }> {
  const seen = new Set<string>()
  const out: Array<{ name: string; url: string }> = []
  for (const config of parsed) {
    for (const live of config.lives) {
      const url = (live.url ?? '').trim()
      if (!isHttpUrl(url) || seen.has(url)) continue
      seen.add(url)
      out.push({ name: live.name || url, url })
    }
  }
  return out
}

let cache: { at: number; result: LiveResult } | null = null
const TTL = 10 * 60 * 1000
/** 换一次配置源就 +1，用来认出「还在飞的那次加载」属于上一套源 */
let generation = 0

export function clearLiveCache(): void {
  cache = null
  // 光清 cache 不够：很可能正好有一次 loadLive 还在飞，它跑完会把**上一个源**
  // 的结果写回 cache。表现成「同步完新订阅再进电视直播，看到的还是旧分组」，
  // 而且只在换源和首次加载撞上时才复现（自检第一次跑必挂就是这么来的）。
  generation++
}

export async function loadLive(force = false): Promise<LiveResult> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.result

  const gen = generation

  const list = await listSources()
  const bundled = list.some((s) => s.enabled && s.kind === 'bundled' && s.id === TEST_SOURCE_ID)
  const parsed = list
    .filter((s) => s.enabled)
    .map((s) => getParsed(s.id))
    .filter((p): p is ParsedConfig => Boolean(p))
  const sources = collectLiveSources(parsed)

  const settings = await getSettings()
  const stats: LiveSourceStat[] = []
  const all: Array<RawChannel & { source: string }> = []

  await Promise.all(
    sources.map(async (source) => {
      try {
        const channels = isDynamicLiveCatalog(source.url)
          ? await loadDynamicLiveCatalog(force)
          : parseLiveContent(bundled && source.url === BUNDLED_LIVE_URL
            ? BUNDLED_LIVE_PLAYLIST
            : await fetchText(source.url, { timeout: settings.timeout }))
        if (!channels.length) {
          stats.push({ ...source, channels: 0, error: '没有解析出任何频道，格式可能不兼容' })
          return
        }
        for (const ch of channels) all.push({ ...ch, source: source.name })
        stats.push({ ...source, channels: channels.length })
      } catch (err) {
        stats.push({ ...source, channels: 0, error: (err as Error).message })
      }
    })
  )

  if (all.some((ch) => dynamicChannelId(ch.url))) {
    try {
      const current = await loadDynamicLiveCatalog()
      for (const channel of all) {
        const matched = matchDynamicLiveChannel(channel.url, channel.name, current)
        if (matched) channel.url = matched.url
      }
    } catch { /* Keep other subscriptions usable when this provider is offline. */ }
  }

  const groups = mergeChannels(all)
  const result: LiveResult = { groups, total: all.length, sources: stats }
  // 期间换过配置源就说明这份结果已经过期了，别写回缓存 —— 照旧把本次结果
  // 返回给调用方（它要的就是当下这一次），但不让它污染下一次。
  if (gen === generation) cache = { at: Date.now(), result }
  return result
}
