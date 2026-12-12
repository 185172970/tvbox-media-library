import type { RawChannel } from './livePlaylist'
import { LEGACY_PROVIDER_HOST } from './providerWire.ts'

export const DYNAMIC_LIVE_CATALOG_URL = 'https://live-provider.invalid/catalog'
const channelIdPattern = /^(?:[a-zA-Z0-9_-]{1,128}|\/(?:douyu|yy|huya)\/[a-zA-Z0-9_-]{1,64})$/

export function isDynamicLiveCatalog(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password && (
      (u.hostname === 'live-provider.invalid' && u.pathname === '/catalog')
      || (u.hostname === LEGACY_PROVIDER_HOST && /^\/api\/m3u\/?$/.test(u.pathname))
    )
  } catch { return false }
}

/** Accept only the verified provider hosts and channel routes, not arbitrary checkout APIs. */
export function dynamicChannelId(url: string): string | null {
  try {
    const u = new URL(url)
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null
    if (u.protocol === 'https:' && ((u.hostname === 'live-provider.invalid' && u.pathname === '/play')
      || (u.hostname === LEGACY_PROVIDER_HOST && u.pathname === '/play.html'))) {
      const id = u.searchParams.get('channelId') ?? ''
      return channelIdPattern.test(id) ? id : null
    }
    if (u.hostname !== 'cnlive.club' && !u.hostname.endsWith('.cnlive.club')
      && u.hostname !== 'live2.dpdns.org' && !u.hostname.endsWith('.live2.dpdns.org')) return null
    const id = /^\/channel\/([a-zA-Z0-9_-]{1,128})\/index\.m3u8$/i.exec(u.pathname)?.[1]
    return id ?? null
  } catch { return null }
}

export function dynamicPlaybackUrl(id: string, name: string): string {
  const u = new URL('https://live-provider.invalid/play')
  u.searchParams.set('channelId', id)
  u.searchParams.set('channelName', name)
  return u.toString()
}

export function parseDynamicLiveCatalog(value: unknown): RawChannel[] {
  if (!Array.isArray(value)) throw new Error('动态直播频道目录格式无效')
  const channels: RawChannel[] = []
  const seen = new Set<string>()
  for (const entry of value.slice(0, 100)) {
    if (!entry || typeof entry !== 'object') continue
    const group = entry as { title?: unknown; items?: unknown }
    if (typeof group.title !== 'string' || !Array.isArray(group.items)) continue
    for (const item of group.items.slice(0, 2000)) {
      if (!item || typeof item !== 'object') continue
      const ch = item as { name?: unknown; channelId?: unknown; icon_url?: unknown }
      if (typeof ch.name !== 'string' || !ch.name.trim() || typeof ch.channelId !== 'string'
        || !channelIdPattern.test(ch.channelId) || seen.has(ch.channelId)) continue
      seen.add(ch.channelId)
      const name = ch.name.trim().slice(0, 160)
      channels.push({ name, group: `动态直播·${group.title.trim().slice(0, 80) || '其它'}`,
        url: dynamicPlaybackUrl(ch.channelId, name),
        logo: typeof ch.icon_url === 'string' && /^https?:\/\//i.test(ch.icon_url) ? ch.icon_url : undefined })
    }
  }
  if (!channels.length || /请.*更新/.test(channels[0].name)) throw new Error('动态直播服务要求更新客户端协议')
  return channels
}

const traditional = '東聞臺灣鳳資訊緯體電視龍華經綜藝兒無線衛頻馬蓮廣門亞國際財紀奧運愛爾戲劇寵親樂優壹貳參肆陸柒捌玖壯麗華僑學習'
const simplified = '东闻台湾凤资讯纬体电视龙华经综艺儿无线卫频马莲广门亚国际财纪奥运爱尔戏剧宠亲乐优壹贰叁肆陆柒捌玖壮丽华侨学习'
const chars = new Map([...traditional].map((char, index) => [char, [...simplified][index]]))

export function dynamicNameKey(name: string): string {
  return [...name.normalize('NFKC')].map((c) => chars.get(c) ?? c).join('')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '').replace(/高清|超清|频道|頻道|HD|FHD|UHD|4K|8K/gi, '')
    .replace(/[\s·•._+\-]/g, '').replace(/台$/, '').toLowerCase()
}

// 目录在 TTL 内只读。同一份目录跨频道复用索引，保留同名频道的首选顺序。
const indexes = new WeakMap<RawChannel[], { ids: Map<string, RawChannel>; names: Map<string, RawChannel> }>()

export function matchDynamicLiveChannel(url: string, name: string, catalog: RawChannel[]): RawChannel | undefined {
  const id = dynamicChannelId(url)
  if (!id) return undefined
  let index = indexes.get(catalog)
  if (!index) {
    const ids = new Map<string, RawChannel>()
    const names = new Map<string, RawChannel>()
    for (const channel of catalog) {
      const channelId = dynamicChannelId(channel.url)
      const key = dynamicNameKey(channel.name)
      if (channelId && !ids.has(channelId)) ids.set(channelId, channel)
      if (key && !names.has(key)) names.set(key, channel)
    }
    index = { ids, names }
    indexes.set(catalog, index)
  }
  return index.ids.get(id) ?? index.names.get(dynamicNameKey(name))
    ?? (id === 'n5ca63a3a' ? index.ids.get('n88aa83') : undefined)
}
