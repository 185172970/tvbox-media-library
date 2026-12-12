import { PROVIDER_STEM } from './providerWire.ts'
import type { LiveHealth } from './types'

/** 成功记录保留半小时，失败线路 5 分钟后允许重新尝试。 */
export function isLiveHealthFresh(health: LiveHealth | undefined, now = Date.now()): boolean {
  return Boolean(health?.at && now - health.at < (health.ok ? 30 : 5) * 60_000)
}

export interface RawChannel {
  name: string
  url: string
  group: string
  logo?: string
  tvgId?: string
  tvgName?: string
}

export interface ParsedLivePlaylist {
  channels: RawChannel[]
  epgUrls: string[]
}

export const LIVE_APP_PROMOTION_ERROR = '源站返回“下载 App”推广片，未提供直播节目'

/** 只识别已核实的整份推广片清单，不把正常直播中的单个广告分片当作故障。 */
export function isAppPromotionPlaylist(text: string, baseUrl: string): boolean {
  if (!/^\s*#EXTM3U\b/i.test(text)) return false
  const entries = text.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  return entries.length > 0 && entries.every((entry) => {
    try {
      const url = new URL(entry, baseUrl)
      return /^https?:$/.test(url.protocol)
        && (url.hostname === 'live2.dpdns.org' || url.hostname.endsWith('.live2.dpdns.org'))
        && new RegExp(`^/static/${PROVIDER_STEM}\\.\\d+\\.ts$`, 'i').test(url.pathname)
    } catch {
      return false
    }
  })
}

export function splitPlaylistUrls(value: string): string[] {
  return value
    .split(/#\s*(?=(?:https?|rtmp|rtsp|rtp|udp|file|huya|douyin):\/\/)/i)
    .map((url) => url.trim())
    .filter(Boolean)
}

/**
 * 分组名归一。
 *
 * 公开源里的分组名带装修符，同一类内容在不同源里写法不一样：
 * 「•游戏「赛事」」去掉符号后归并为「游戏赛事」。
 */
function stripDecorator(raw: string): string {
  return raw
    .replace(/^[\s•·・*\-—]+/, '')
    .replace(/[「」【】《》[\]（）()]/g, '')
    .trim()
}

const GROUP_ALIAS: Array<{ re: RegExp; name: string }> = [
  { re: /^游戏/, name: '游戏赛事' },
  { re: /^影视/, name: '影视轮播' },
  { re: /^咪咕/, name: '咪咕移动' }
]

function normalizeGroup(raw: string): string {
  const name = stripDecorator(raw)
  if (!name) return '其它'
  if (/^(未分组|其他|其它|默认|default|undefined|null)$/i.test(name)) return '其它'
  for (const alias of GROUP_ALIAS) if (alias.re.test(name)) return alias.name
  return name
}

function extractM3uEpgUrls(headerLine: string): string[] {
  const urls: string[] = []
  const re = /(?:x-tvg-url|url-tvg|tvg-url)\s*=\s*"([^"]+)"/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(headerLine)) !== null) {
    for (const part of match[1].split(/[,;\s]+/)) {
      const cleaned = part.trim()
      if (cleaned && !urls.includes(cleaned)) urls.push(cleaned)
    }
  }
  return urls
}

export function parseM3uWithMeta(text: string): ParsedLivePlaylist {
  const out: RawChannel[] = []
  const epgUrls: string[] = []
  let pending: { name: string; group: string; logo?: string; tvgId?: string; tvgName?: string } | null = null

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('#EXTM3U')) {
      for (const u of extractM3uEpgUrls(line)) {
        if (!epgUrls.includes(u)) epgUrls.push(u)
      }
      continue
    }

    if (line.startsWith('#EXTINF')) {
      // 属性段在冒号之后、最后一个逗号之前；逗号之后的才是显示名
      const body = line.slice(line.indexOf(':') + 1)
      const comma = body.lastIndexOf(',')
      const attrs = comma >= 0 ? body.slice(0, comma) : body
      const label = comma >= 0 ? body.slice(comma + 1).trim() : ''
      const pick = (key: string): string => {
        const m = attrs.match(new RegExp(`${key}="([^"]*)"`, 'i'))
        return m ? m[1].trim() : ''
      }
      const tvgName = pick('tvg-name')
      const tvgId = pick('tvg-id')
      const name = label || tvgName
      pending = {
        name,
        group: pick('group-title'),
        logo: pick('tvg-logo') || undefined,
        tvgId: tvgId || undefined,
        tvgName: tvgName || undefined
      }
      continue
    }

    if (line.startsWith('#')) continue

    if (pending) {
      for (const url of splitPlaylistUrls(line)) {
        out.push({
          name: pending.name || url,
          url,
          group: normalizeGroup(pending.group),
          logo: pending.logo,
          tvgId: pending.tvgId,
          tvgName: pending.tvgName
        })
      }
      pending = null
    }
  }
  return {
    channels: out.filter((c) => c.url && c.name),
    epgUrls
  }
}

export function parseM3u(text: string): RawChannel[] {
  return parseM3uWithMeta(text).channels
}

export function parseTxt(text: string): RawChannel[] {
  const out: RawChannel[] = []
  let group = '其它'

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//')) continue

    // 「央视频道,#genre#」——#genre# 也可能写成 #genre 或 #类型#
    if (/#genre#?/i.test(line)) {
      group = normalizeGroup(line.split(',')[0])
      continue
    }
    if (line.startsWith('#')) continue

    const idx = line.indexOf(',')
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim()
    for (const url of splitPlaylistUrls(line.slice(idx + 1))) out.push({ name, url, group })
  }
  return out
}

export function parseLivePlaylist(text: string): ParsedLivePlaylist {
  if (/#EXTM3U|#EXTINF/i.test(text)) {
    const parsed = parseM3uWithMeta(text)
    return {
      channels: parsed.channels.filter(({ url }) => !/^(huya|douyin):\/\//i.test(url)),
      epgUrls: parsed.epgUrls
    }
  }
  return {
    channels: parseTxt(text).filter(({ url }) => !/^(huya|douyin):\/\//i.test(url)),
    epgUrls: []
  }
}

/** 按内容判断格式：有 #EXTM3U / #EXTINF 就是 m3u，其余当 txt */
export function parseLiveContent(text: string): RawChannel[] {
  return parseLivePlaylist(text).channels
}
