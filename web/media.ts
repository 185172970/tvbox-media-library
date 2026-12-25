import { matchHeaderRules } from '../src/shared/headerRules'
import { asArray, buildCmsBrowseUrl, buildCmsUrl, isCmsOk, normalizeClasses } from '../src/shared/cms'
import type { CmsFilterParams, CmsQuery } from '../src/shared/cms'
import { buildCategoryBuckets, isCommentaryTitle } from '../src/shared/categoryTree'
import { parseConfig } from '../src/shared/config'
import {
  buildEpgRequestUrl,
  lookupXmltv,
  parseJsonEpg,
  parseXmltv,
  todayDateString
} from '../src/shared/epg'
import type { EpgProgram, XmltvIndex } from '../src/shared/epg'
import {
  matchesArea,
  matchesGenre,
  matchesLang,
  matchesYear,
  parseNativeFilters,
  toServerAreaParam
} from '../src/shared/filterMeta'
import { parseLivePlaylist, splitPlaylistUrls } from '../src/shared/livePlaylist'
import { DYNAMIC_LIVE_CATALOG_URL, dynamicChannelId, isDynamicLiveCatalog, matchDynamicLiveChannel, parseDynamicLiveCatalog } from '../src/shared/dynamicLive'
import type { RawChannel } from '../src/shared/livePlaylist'
import { parseLooseJson } from '../src/shared/looseJson'
import { parseLines } from '../src/shared/playLines'
import type {
  CategoryBucket,
  FieldSupportStatus,
  FilterDimension,
  HeaderRule,
  Line,
  Site,
  SiteClass,
  SiteFilterCapability,
  Vod
} from '../src/shared/types'
import bundledTestConfig from '../samples/public-sources.json?raw'
import { BUNDLED_LIVE_PLAYLIST, BUNDLED_LIVE_URL } from '../src/shared/bundledLive'
import { TEST_SOURCE_CONSENT_VERSION, TEST_SOURCE_ID, TEST_SOURCE_NAME } from '../src/shared/testSource'

export interface HomeSectionSpec {
  title: string
  site: string
  typeId?: number | string
}

export interface WebHomeSection {
  key: string
  title: string
  origin: 'config' | 'default'
  siteKey: string
  siteName: string
  items: Media[]
  loading?: boolean
  error?: string
}

export interface Channel {
  name: string
  group: string
  url: string
  logo?: string
  tvgId?: string
  tvgName?: string
}

export interface PlaylistSource {
  name: string
  url: string
  epg?: string
}

export interface Source {
  id: string
  name: string
  sites: Site[]
  playlists: PlaylistSource[]
  channels: Channel[]
  headers?: HeaderRule[]
  homeSections?: HomeSectionSpec[]
  epgUrls?: string[]
  bundledVersion?: string
  origin?: string
  refreshedAt?: number
  enabled?: boolean
}

export interface MediaSourceRef {
  id: string
  site: string
  siteName: string
}

export interface Media {
  id: string
  key: string
  title: string
  poster: string
  note: string
  site: string
  siteName?: string
  year?: string
  area?: string
  lang?: string
  vodClass?: string
  typeName?: string
  score?: string
  time?: string
  actor?: string
  director?: string
  content?: string
  /** 同名影片合并后的全部来源 */
  allSources?: MediaSourceRef[]
  allSiteKeys?: string[]
}

export interface ActiveMedia {
  key: string
  title: string
  url: string
  subtitle?: string
  group?: string
  tvgId?: string
  tvgName?: string
  live?: boolean
  alternatives?: string[]
  headers?: Record<string, string>
}

export function mediaUrl(value: string, base?: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  // 保留 TVBox 常见的 `url|User-Agent=...&Referer=...` 语法
  const pipe = trimmed.indexOf('|')
  const rawAddr = pipe > 0 ? trimmed.slice(0, pipe).trim() : trimmed
  const suffix = pipe > 0 ? trimmed.slice(pipe) : ''
  try {
    const url = new URL(rawAddr, base)
    if (!/^(https?|rtsp|rtmp):$/i.test(url.protocol)) return ''
    return url.href + suffix
  } catch {
    return ''
  }
}

export function httpUrl(value: string, base?: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  try {
    const url = new URL(trimmed, base)
    return /^(https?):$/i.test(url.protocol) ? url.href : ''
  } catch {
    return ''
  }
}

export async function readSource(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 12000
): Promise<{ text: string; url: string }> {
  const endpoint = httpUrl(url)
  if (!endpoint) throw new Error('请输入有效的 HTTP 或 HTTPS 地址。')
  const native = window.TVBoxNative?.usesNativeSourceReader?.() === true
  const request = new AbortController()
  const cancel = () => request.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  const clampedTimeout = Math.max(3000, Math.min(25000, timeoutMs))
  const timeout = window.setTimeout(cancel, clampedTimeout)
  try {
    const address = native
      ? '/api/source?' + new URLSearchParams({ url: endpoint, timeout: String(clampedTimeout) })
      : endpoint
    const response = await fetch(address, { credentials: 'omit', signal: request.signal })
    if (!response.ok) throw new Error('服务器返回 HTTP ' + response.status + '。')
    if (!native) return { text: await response.text(), url: response.url || endpoint }

    const result: { error?: string; text?: string; url?: string } = await response.json()
    if (result.error) throw new Error(result.error)
    if (typeof result.text !== 'string' || typeof result.url !== 'string' || !httpUrl(result.url)) {
      throw new Error('Android 返回的播放源数据无效。')
    }
    return { text: result.text, url: result.url }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError' && !signal?.aborted) {
      throw new Error('读取超时，请检查服务器和网络。')
    }
    if (error instanceof TypeError) {
      throw new Error(
        native
          ? '无法读取 Android 播放源响应。'
          : '无法访问此地址，请检查网络、地址协议或服务器的跨域（CORS）设置。'
      )
    }
    throw error
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', cancel)
  }
}

export function parseChannelsWithEpg(
  text: string,
  base?: string,
  name = 'HLS 直播'
): { channels: Channel[]; epgUrls: string[] } {
  if (/^#EXT-X-(?:STREAM-INF|TARGETDURATION|MEDIA-SEQUENCE):/mi.test(text)) {
    return { channels: base ? [{ name, group: '直播', url: base }] : [], epgUrls: [] }
  }
  const parsed = parseLivePlaylist(text)
  const channels = parsed.channels.flatMap(({ name: chName, group, url, logo, tvgId, tvgName }) => {
    const address = mediaUrl(url, base)
    if (!address) return []
    return [{
      name: chName,
      group,
      url: address,
      ...(logo ? { logo: httpUrl(logo, base) || undefined } : {}),
      ...(tvgId ? { tvgId } : {}),
      ...(tvgName ? { tvgName } : {})
    }]
  })
  const epgUrls = parsed.epgUrls.map((u) => httpUrl(u, base)).filter(Boolean)
  return { channels, epgUrls }
}

export function parseChannels(text: string, base?: string, name = 'HLS 直播'): Channel[] {
  return parseChannelsWithEpg(text, base, name).channels
}

export function importSource(
  text: string,
  name: string,
  url?: string,
  previous?: Source,
  resolvedUrl = url
): Source {
  const id =
    previous?.id ?? (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const input = text.replace(/^\uFEFF/, '').trim()
  const source: Source = {
    id,
    name,
    sites: [],
    playlists: [],
    channels: [],
    headers: [],
    epgUrls: [],
    ...(url ? { origin: url, refreshedAt: Date.now() } : {}),
    enabled: previous?.enabled ?? true
  }
  if (input.startsWith('{') || input.startsWith('//')) {
    const config = parseConfig(parseLooseJson(input), { sourceId: id, sourceName: name })
    source.name = config.name
    source.sites = config.sites.filter(
      (site) => site.enabled && !site.unsupported && (site.type === 3 || site.type === 4) && httpUrl(site.api)
    )
    source.headers = config.headers
    source.homeSections = config.home?.sections
    source.playlists = config.lives.flatMap((live) => {
      const address = httpUrl(live.url, resolvedUrl)
      if (!address) return []
      const epg = live.epg ? httpUrl(live.epg, resolvedUrl) || live.epg.trim() : undefined
      return [{ name: live.name, url: address, ...(epg ? { epg } : {}) }]
    })
    source.epgUrls = [...new Set(source.playlists.map((p) => p.epg).filter((v): v is string => Boolean(v)))]
    if (!source.sites.length && !source.playlists.length) {
      throw new Error('这份配置未包含可用的 CMS 接口或直播列表。')
    }
  } else {
    const parsed = parseChannelsWithEpg(input, resolvedUrl, name)
    source.channels = parsed.channels
    source.epgUrls = parsed.epgUrls
    if (!source.channels.length) throw new Error('这份文件没有可用的 HTTP(S) 播放线路。')
  }
  return source
}

export function exportSource(source: Source): { name: string; mime: string; text: string } {
  const filename = source.name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'tvbox-source'
  if (source.channels.length) {
    const field = (value: string) => value.replace(/["\r\n]/g, ' ').trim()
    const head = source.epgUrls?.length ? `#EXTM3U x-tvg-url="${source.epgUrls.join(',')}"` : '#EXTM3U'
    const entries = source.channels.flatMap(({ name, group, url, tvgId, tvgName, logo }) => {
      const attrs = [
        tvgId ? `tvg-id="${field(tvgId)}"` : '',
        tvgName ? `tvg-name="${field(tvgName)}"` : '',
        logo ? `tvg-logo="${field(logo)}"` : '',
        `group-title="${field(group)}"`
      ]
        .filter(Boolean)
        .join(' ')
      return [`#EXTINF:-1 ${attrs},${field(name)}`, url]
    })
    return { name: `${filename}.m3u`, mime: 'audio/x-mpegurl', text: [head, ...entries, ''].join('\n') }
  }
  const sites = source.sites.map(({ key, name, api, type, searchable, categories, header, timeout, filters }) => ({
    key,
    name,
    api,
    type,
    searchable,
    categories,
    header,
    timeout,
    filters
  }))
  const config = {
    format: 'media-library/1',
    name: source.name,
    sites,
    ...(source.headers?.length ? { headers: source.headers } : {}),
    lives: source.playlists
  }
  return { name: `${filename}.json`, mime: 'application/json', text: JSON.stringify(config, null, 2) + '\n' }
}

export function buildBundledTestSource(): Source {
  const source = importSource(bundledTestConfig, TEST_SOURCE_NAME, undefined, {
    id: TEST_SOURCE_ID,
    name: TEST_SOURCE_NAME,
    sites: [],
    playlists: [],
    channels: []
  })
  return { ...source, bundledVersion: TEST_SOURCE_CONSENT_VERSION }
}

export function restoreTestSource(source: Source): Source {
  if (source.id !== TEST_SOURCE_ID) return source
  if (source.bundledVersion !== TEST_SOURCE_CONSENT_VERSION) return { ...source, enabled: false }
  const { playlists, epgUrls } = buildBundledTestSource()
  const samePlaylists =
    source.playlists.length === playlists.length &&
    source.playlists.every((p, i) => p.url === playlists[i].url && p.name === playlists[i].name)
  if (samePlaylists) return source
  return { ...source, playlists, epgUrls }
}

export function episodeQueue(
  media: Media,
  lines: Line[],
  preferred: Line,
  headers?: Record<string, string>,
  headerRules: HeaderRule[] = []
): ActiveMedia[] {
  const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase()
  // 只有同一线路内名字唯一的剧集才能跨线匹配，重复名用 null 标出。
  const indexEpisodes = (line: Line) => {
    const entries = new Map<string, string | null>()
    for (const episode of line.episodes) {
      const name = normalize(episode.name)
      entries.set(name, entries.has(name) ? null : episode.url)
    }
    return entries
  }
  const byLine = lines.map(indexEpisodes)
  const selected = byLine[lines.indexOf(preferred)] ?? indexEpisodes(preferred)
  return preferred.episodes.map((episode) => {
    const name = normalize(episode.name)
    const urls = new Set<string>()
    const duplicate = selected.get(name) === null
    if (!duplicate) {
      for (const entries of byLine) {
        const url = entries.get(name)
        if (url && url !== episode.url) urls.add(url)
      }
    }
    const key = duplicate
      ? [media.key, preferred.name, episode.name, episode.index]
      : [media.key, preferred.name, episode.name]
    const mergedHeaders = {
      ...(headers ?? {}),
      ...matchHeaderRules(episode.url, headerRules)
    }
    return {
      key: JSON.stringify(key),
      title: media.title,
      subtitle: episode.name,
      url: episode.url,
      alternatives: [...urls],
      ...(Object.keys(mergedHeaders).length ? { headers: mergedHeaders } : {})
    }
  })
}

/** 按 episodeQueue 的剧集键取出原始影片标识，兼容历史版本的独立记录。 */
export function recentSeries(history: ActiveMedia[]): ActiveMedia[] {
  const seen = new Set<string>()
  return history.filter((item) => {
    let id = item.key
    try {
      const parts: unknown = JSON.parse(item.key)
      if (Array.isArray(parts) && parts.length >= 3 && typeof parts[0] === 'string') id = parts[0]
    } catch {
      // 旧版或原生记录的 key 可能是普通字符串。
    }
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

export function channelQueue(channels: Channel[]): Array<ActiveMedia & { group: string }> {
  const grouped = new Map<
    string,
    { title: string; group: string; tvgId?: string; tvgName?: string; urls: Set<string> }
  >()
  for (const channel of channels) {
    const key = JSON.stringify([channel.group, channel.name])
    const current = grouped.get(key) ?? {
      title: channel.name,
      group: channel.group,
      tvgId: channel.tvgId,
      tvgName: channel.tvgName,
      urls: new Set<string>()
    }
    if (!current.tvgId && channel.tvgId) current.tvgId = channel.tvgId
    if (!current.tvgName && channel.tvgName) current.tvgName = channel.tvgName
    for (const address of splitPlaylistUrls(channel.url)) {
      const url = mediaUrl(address)
      if (url) current.urls.add(url)
    }
    if (current.urls.size) grouped.set(key, current)
  }
  return [...grouped].map(([key, { title, group, tvgId, tvgName, urls }]) => {
    const [url, ...alternatives] = urls
    return {
      key,
      title,
      group,
      ...(tvgId ? { tvgId } : {}),
      ...(tvgName ? { tvgName } : {}),
      url,
      alternatives,
      live: true
    }
  })
}

export function siteKey(site: Site): string {
  return JSON.stringify([site.sourceId, site.key])
}

export type CmsResponse = {
  list?: unknown
  class?: unknown
  filters?: unknown
  pagecount?: number | string
  total?: number | string
}

// ---------- 站点延迟排序器（快站优先、死站垫底，让搜索/首页/分类秒出结果） ----------

const siteLatencyMap = new Map<string, { ms: number; ok: boolean; at: number }>()

export function recordSiteLatency(sk: string, ms: number, ok: boolean): void {
  siteLatencyMap.set(sk, { ms, ok, at: Date.now() })
}

export function sortSitesByLatency(sites: Site[]): Site[] {
  const now = Date.now()
  const rank = (site: Site): number => {
    const rec = siteLatencyMap.get(siteKey(site))
    if (!rec || now - rec.at > 15 * 60 * 1000) return 10_000
    return rec.ok ? rec.ms : 100_000 + rec.ms
  }
  return [...sites].sort((a, b) => rank(a) - rank(b))
}

export function getAverageLatency(): { avg: number; tested: number } {
  const okTimes = [...siteLatencyMap.values()].filter((v) => v.ok).map((v) => v.ms)
  if (!okTimes.length) return { avg: 0, tested: siteLatencyMap.size }
  return {
    avg: Math.round(okTimes.reduce((sum, n) => sum + n, 0) / okTimes.length),
    tested: siteLatencyMap.size
  }
}

export async function cmsRequest(
  site: Site,
  query: CmsQuery,
  signal?: AbortSignal,
  timeoutMs = 9000
): Promise<CmsResponse> {
  const started = Date.now()
  const sk = siteKey(site)
  try {
    const document = await readSource(buildCmsUrl(site, query), signal, timeoutMs)
    const response = parseLooseJson<CmsResponse>(document.text)
    if (!isCmsOk(response)) throw new Error(`${site.name} 的接口返回异常。`)
    recordSiteLatency(sk, Date.now() - started, true)
    return response
  } catch (err) {
    if (!signal?.aborted) recordSiteLatency(sk, Date.now() - started, false)
    throw err
  }
}

export async function cmsBrowseRequest(
  site: Site,
  typeIds: string[],
  page: number,
  extra?: CmsFilterParams,
  signal?: AbortSignal,
  timeoutMs = 9000
): Promise<CmsResponse> {
  const started = Date.now()
  const sk = siteKey(site)
  try {
    const url = buildCmsBrowseUrl(site, 'detail', typeIds, page, extra)
    const document = await readSource(url, signal, timeoutMs)
    const response = parseLooseJson<CmsResponse>(document.text)
    if (!isCmsOk(response)) throw new Error(`${site.name} 的接口返回异常。`)
    recordSiteLatency(sk, Date.now() - started, true)
    return response
  } catch (err) {
    if (!signal?.aborted) recordSiteLatency(sk, Date.now() - started, false)
    throw err
  }
}

export function catalog(site: Site, value: unknown): Media[] {
  const source = siteKey(site)
  return asArray<Record<string, unknown>>(value).flatMap((entry) => {
    const id = String(entry?.vod_id ?? '').trim()
    const title = String(entry?.vod_name ?? '').trim()
    if (!id || !title) return []
    const s = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim())
    const ref: MediaSourceRef = { id, site: source, siteName: site.name }
    return [{
      id,
      key: JSON.stringify([source, id]),
      title,
      poster: httpUrl(s(entry.vod_pic), site.api),
      note: s(entry.vod_remarks),
      site: source,
      siteName: site.name,
      year: s(entry.vod_year),
      area: s(entry.vod_area),
      lang: s(entry.vod_lang),
      vodClass: s(entry.vod_class),
      typeName: s(entry.type_name),
      score: s(entry.vod_score || entry.vod_douban_score),
      time: s(entry.vod_time),
      actor: s(entry.vod_actor),
      director: s(entry.vod_director),
      content: s(entry.vod_content || entry.vod_blurb).replace(/<[^>]+>/g, '').trim(),
      allSources: [ref],
      allSiteKeys: [source]
    }]
  })
}

export function mediaToVod(item: Media): Vod & { allSiteKeys: string[] } {
  return {
    vod_id: item.id,
    vod_name: item.title,
    vod_pic: item.poster,
    vod_remarks: item.note,
    vod_year: item.year ?? '',
    vod_area: item.area ?? '',
    vod_lang: item.lang || undefined,
    vod_class: item.vodClass || undefined,
    vod_time: item.time || undefined,
    vod_actor: item.actor ?? '',
    vod_director: item.director ?? '',
    type_name: item.typeName ?? '',
    vod_score: item.score ?? '',
    siteKey: item.site,
    siteName: item.siteName ?? '',
    sourceId: '',
    allSiteKeys: item.allSiteKeys ?? [item.site]
  }
}

function normalizeVodName(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•\-_:：.,，。!！?？'"“”‘’()（）[\]【】《》<>\/\\]+/g, '')
}

/** 同名影片跨站合并 + 解说过滤（对齐 PC 端 mergeResults） */
export function mergeMediaItems(
  items: Media[],
  options: { filterCommentary?: boolean; mergeByName?: boolean } = {}
): { merged: Media[]; hidden: number } {
  const { filterCommentary = true, mergeByName = true } = options
  let hidden = 0
  const byKey = new Map<string, Media>()

  for (const item of items) {
    if (filterCommentary && isCommentaryTitle(item.title, item.typeName)) {
      hidden++
      continue
    }
    const groupKey = mergeByName ? normalizeVodName(item.title) || item.key : item.key
    const existing = byKey.get(groupKey)
    if (!existing) {
      byKey.set(groupKey, {
        ...item,
        allSources: item.allSources ? [...item.allSources] : [{ id: item.id, site: item.site, siteName: item.siteName ?? '' }],
        allSiteKeys: item.allSiteKeys ? [...item.allSiteKeys] : [item.site]
      })
      continue
    }
    const sources = existing.allSources ?? []
    for (const ref of item.allSources ?? [{ id: item.id, site: item.site, siteName: item.siteName ?? '' }]) {
      if (!sources.some((s) => s.site === ref.site && s.id === ref.id)) sources.push(ref)
    }
    existing.allSources = sources
    existing.allSiteKeys = [...new Set(sources.map((s) => s.site))]
    if (!existing.poster && item.poster) existing.poster = item.poster
    if (!existing.year && item.year) existing.year = item.year
    if (!existing.area && item.area) existing.area = item.area
    if (!existing.lang && item.lang) existing.lang = item.lang
    if (!existing.vodClass && item.vodClass) existing.vodClass = item.vodClass
    if (!existing.score && item.score) existing.score = item.score
    if (!existing.note && item.note) existing.note = item.note
  }

  return { merged: [...byKey.values()], hidden }
}

const DIRECT_MEDIA_EXT = /\.(m3u8|m3u|mp4|webm|mov|mpd|mp3|m4a|aac|mkv|ts|flv)(?:$|[?#|])/i
const WEB_PAGE_EXT = /\.(html?|shtml|jsp|aspx?)(?:$|[?#])/i

export interface MediaDetailResult {
  lines: Line[]
  info?: Media
}

export async function mediaDetailsFull(site: Site, item: Media, signal?: AbortSignal): Promise<MediaDetailResult> {
  const response = await cmsRequest(site, { ac: 'detail', ids: item.id }, signal)
  const raw = asArray<Record<string, unknown>>(response.list)[0]
  if (!raw) throw new Error('这部影片的详情暂无数据。')
  const info = catalog(site, [raw])[0] ?? item
  const rawLines = parseLines(
    String(raw.vod_play_from ?? ''),
    String(raw.vod_play_url ?? ''),
    String(raw.vod_play_note ?? '')
  )

  const lines = rawLines
    .map((line) => ({
      name: line.name,
      episodes: line.episodes.flatMap((episode) => {
        const url = mediaUrl(episode.url)
        if (!url) return []
        const cleanPath = url.split('|')[0]
        if (DIRECT_MEDIA_EXT.test(cleanPath)) return [{ ...episode, url }]
        // 非显式网页后缀（如无扩展名直链或参数型 m3u8 路由）也放行给 ExoPlayer 探测
        if (!WEB_PAGE_EXT.test(cleanPath)) return [{ ...episode, url }]
        return []
      })
    }))
    .filter((line) => line.episodes.length > 0)

  return { lines, info }
}

export async function mediaDetails(site: Site, item: Media, signal?: AbortSignal): Promise<Line[]> {
  return (await mediaDetailsFull(site, item, signal)).lines
}

export interface ChannelResult {
  channels: Channel[]
  epgUrls: string[]
  errors: string[]
}

export async function loadChannels(
  sources: Source[],
  signal?: AbortSignal,
  onUpdate?: (result: ChannelResult) => void
): Promise<ChannelResult> {
  const dynamicSupported = typeof window !== 'undefined' && window.TVBoxNative?.supportsDynamicLive?.() === true
  const bundled = sources.some((s) => s.id === TEST_SOURCE_ID && s.bundledVersion === TEST_SOURCE_CONSENT_VERSION)
  const feeds = [...new Map(sources.flatMap((source) => source.playlists)
    .filter((feed) => dynamicSupported || !isDynamicLiveCatalog(feed.url))
    .map((feed) => [feed.url, feed])).values()]
  let dynamicCatalog: RawChannel[] | undefined
  const epgSet = new Set<string>()
  for (const source of sources) {
    for (const u of source.epgUrls ?? []) if (u.trim()) epgSet.add(u.trim())
    for (const p of source.playlists) if (p.epg?.trim()) epgSet.add(p.epg.trim())
  }
  const local = sources.flatMap((source) => source.channels.map((channel) => ({ ...channel })))
  const parts = new Array<Channel[]>(feeds.length)
  const errors: string[] = []
  // 快源可先进入播放，最终按订阅顺序合并，避免让最慢的请求决定首屏时间。
  const publish = () => {
    if (!onUpdate || signal?.aborted) return
    const available = local.concat(parts.flat())
    if (available.length) onUpdate({ channels: available, epgUrls: [...epgSet], errors: [...errors] })
  }
  if (feeds.length && local.length) publish()
  await Promise.all(feeds.map(async ({ name, url }, index) => {
    try {
      const dynamic = isDynamicLiveCatalog(url)
      const document = bundled && url === BUNDLED_LIVE_URL
        ? { text: BUNDLED_LIVE_PLAYLIST, url }
        : await readSource(url, signal, dynamic ? 25000 : 12000)
      if (signal?.aborted) return
      const parsed = dynamic ? { channels: parseDynamicLiveCatalog(JSON.parse(document.text)), epgUrls: [] as string[] }
        : parseChannelsWithEpg(document.text, document.url, name)
      if (dynamic) dynamicCatalog = parsed.channels
      if (!parsed.channels.length) throw new Error('没有可用线路。')
      parts[index] = parsed.channels
      for (const u of parsed.epgUrls) epgSet.add(u)
      if (feeds.length > 1) publish()
    } catch (error) {
      if (!signal?.aborted) errors.push(`${name}：${error instanceof Error ? error.message : '读取失败。'}`)
    }
  }))
  const channels = local.concat(parts.flat())
  if (!signal?.aborted && dynamicSupported && channels.some((channel) => dynamicChannelId(channel.url))) {
    try {
      if (!dynamicCatalog) {
        const document = await readSource(DYNAMIC_LIVE_CATALOG_URL, signal, 25000)
        dynamicCatalog = parseDynamicLiveCatalog(JSON.parse(document.text))
      }
      for (const [index, channel] of channels.entries()) {
        const matched = matchDynamicLiveChannel(channel.url, channel.name, dynamicCatalog)
        if (matched) channels[index] = { ...channel, url: matched.url }
      }
    } catch (error) {
      if (signal?.aborted) throw error
      // Keep ordinary subscriptions available while a dynamic directory is offline.
    }
  }
  return {
    channels: [
      ...new Map(channels.map((channel) => [JSON.stringify([channel.group, channel.name, channel.url]), channel])).values()
    ],
    epgUrls: [...epgSet],
    errors
  }
}

// ---------- 跨站分类树与服务端筛选能力实证（参考 PC 端 category.ts） ----------

export interface SiteClassInfo {
  siteKey: string
  classes: SiteClass[]
  nativeFilters?: Record<string, FilterDimension[]>
}

const classTreeCache = new Map<string, { at: number; info: SiteClassInfo }>()
const CLASS_TTL = 10 * 60 * 1000

export async function loadAllCategories(
  sites: Site[],
  signal?: AbortSignal
): Promise<{
  buckets: CategoryBucket[]
  bySite: Map<string, SiteClassInfo>
}> {
  const bySite = new Map<string, SiteClassInfo>()
  const tasks = sites.map(async (site) => {
    const sk = siteKey(site)
    const cached = classTreeCache.get(sk)
    if (cached && Date.now() - cached.at < CLASS_TTL) {
      bySite.set(sk, cached.info)
      return { siteKey: sk, siteName: site.name, classes: cached.info.classes }
    }
    try {
      const response = await cmsRequest(site, { ac: 'list' }, signal, 6500)
      const classes = normalizeClasses(response.class)
      const nativeFilters = parseNativeFilters(response.filters)
      const info: SiteClassInfo = { siteKey: sk, classes, nativeFilters }
      classTreeCache.set(sk, { at: Date.now(), info })
      bySite.set(sk, info)
      return { siteKey: sk, siteName: site.name, classes }
    } catch {
      const empty: SiteClassInfo = { siteKey: sk, classes: [] }
      bySite.set(sk, empty)
      return { siteKey: sk, siteName: site.name, classes: [] }
    }
  })
  const trees = await Promise.all(tasks)
  return { buckets: buildCategoryBuckets(trees), bySite }
}

const CAP_STORAGE_KEY = 'tvbox:web:filter-caps'
const CAP_TTL = 24 * 60 * 60 * 1000

const capMemory = new Map<string, { api: string; cap: SiteFilterCapability }>()
const baselineMemory = new Map<string, { at: number; total: number; ids: string[] }>()

function loadCapStorage(): void {
  if (capMemory.size > 0) return
  try {
    const raw = localStorage.getItem(CAP_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, { api: string; cap: SiteFilterCapability }>
    const now = Date.now()
    for (const [k, rec] of Object.entries(parsed)) {
      if (rec?.cap && now - (rec.cap.probedAt ?? 0) < CAP_TTL) capMemory.set(k, rec)
    }
  } catch {
    // ignore storage errors
  }
}

function saveCapStorage(): void {
  try {
    const out: Record<string, { api: string; cap: SiteFilterCapability }> = {}
    for (const [k, v] of capMemory) out[k] = v
    localStorage.setItem(CAP_STORAGE_KEY, JSON.stringify(out))
  } catch {
    // ignore storage errors
  }
}

export function getSiteCapability(
  site: Site,
  nativeFilters?: Record<string, FilterDimension[]>
): SiteFilterCapability {
  loadCapStorage()
  const sk = siteKey(site)
  const stored = capMemory.get(sk)
  const mergedFilters =
    site.filters || nativeFilters ? { ...(site.filters ?? {}), ...(nativeFilters ?? {}) } : undefined
  if (stored && stored.api === site.api && Date.now() - stored.cap.probedAt < CAP_TTL) {
    return { ...stored.cap, siteName: site.name, nativeFilters: mergedFilters ?? stored.cap.nativeFilters }
  }
  const canFilter = Boolean(site.filterable) && (site.type === 3 || site.type === 4) && !site.unsupported
  return {
    siteKey: sk,
    siteName: site.name,
    siteType: site.type,
    configFilterable: canFilter,
    probed: !canFilter,
    probedAt: canFilter ? 0 : Date.now(),
    fields: {
      area: canFilter ? 'unknown' : 'unsupported',
      year: canFilter ? 'unknown' : 'unsupported',
      class: canFilter ? 'unknown' : 'unsupported',
      lang: canFilter ? 'unknown' : 'unsupported',
      byScore: canFilter ? 'unknown' : 'unsupported',
      hours: canFilter ? 'unknown' : 'unsupported'
    },
    nativeFilters: mergedFilters
  }
}

function verifyProbe(
  base: { total: number; ids: string[] },
  items: Media[],
  total: number,
  field: 'area' | 'year' | 'class' | 'lang' | 'byScore',
  value: string
): FieldSupportStatus {
  const ids = items.slice(0, 8).map((v) => v.id)
  if (total === base.total && ids.length === base.ids.length && ids.every((id, i) => id === base.ids[i])) {
    return 'unsupported'
  }
  if (field === 'byScore') return 'supported'
  if (!items.length) return base.total > 0 || base.ids.length > 0 ? 'supported' : 'unknown'

  let checked = 0
  let matched = 0
  for (const item of items.slice(0, 6)) {
    const vod = mediaToVod(item)
    if (field === 'area') {
      if (!vod.vod_area) continue
      checked++
      if (matchesArea(vod, value)) matched++
    } else if (field === 'year') {
      if (!vod.vod_year) continue
      checked++
      if (matchesYear(vod, value)) matched++
    } else if (field === 'lang') {
      if (!vod.vod_lang) continue
      checked++
      if (matchesLang(vod, value)) matched++
    } else if (field === 'class') {
      if (!vod.vod_class && !vod.type_name) continue
      checked++
      if (matchesGenre(vod, value)) matched++
    }
  }
  if (checked === 0) return 'supported'
  return matched / checked >= 0.5 ? 'supported' : 'unsupported'
}

export async function probeSiteFieldsWeb(
  site: Site,
  typeId: string,
  targets: Array<'area' | 'year' | 'class' | 'lang' | 'byScore'>,
  values?: Partial<Record<'area' | 'year' | 'class' | 'lang', string>>,
  nativeFilters?: Record<string, FilterDimension[]>,
  signal?: AbortSignal
): Promise<SiteFilterCapability> {
  const current = getSiteCapability(site, nativeFilters)
  if (!current.configFilterable || !typeId || !targets.length) return current

  const sk = siteKey(site)
  const baseKey = `${sk}::${typeId}`
  let base = baselineMemory.get(baseKey)
  if (!base || Date.now() - base.at > 15 * 60 * 1000) {
    try {
      const resp = await cmsBrowseRequest(site, [typeId], 1, undefined, signal)
      const list = catalog(site, resp.list)
      base = { at: Date.now(), total: Number(resp.total) || list.length, ids: list.slice(0, 8).map((v) => v.id) }
      baselineMemory.set(baseKey, base)
    } catch {
      return current
    }
  }

  const nextFields = { ...current.fields }
  const probeVals = {
    area: toServerAreaParam(values?.area || '香港'),
    year: /^\d{4}$/.test(values?.year || '') ? (values?.year as string) : '2024',
    class: values?.class || '剧情',
    lang: values?.lang || '粤语'
  }

  await Promise.all(
    targets.map(async (field) => {
      const extra: CmsFilterParams =
        field === 'area'
          ? { area: probeVals.area }
          : field === 'year'
            ? { year: probeVals.year }
            : field === 'class'
              ? { vodClass: probeVals.class }
              : field === 'lang'
                ? { lang: probeVals.lang }
                : { by: 'score' }
      const val = field === 'byScore' ? 'score' : probeVals[field]
      try {
        const resp = await cmsBrowseRequest(site, [typeId], 1, extra, signal)
        const list = catalog(site, resp.list)
        nextFields[field] = verifyProbe(base!, list, Number(resp.total) || list.length, field, val)
      } catch {
        nextFields[field] = 'unsupported'
      }
    })
  )

  const updated: SiteFilterCapability = {
    ...current,
    probed: true,
    probedAt: Date.now(),
    fields: nextFields
  }
  capMemory.set(sk, { api: site.api, cap: updated })
  saveCapStorage()
  return updated
}

export function rememberBaseline(site: Site, typeId: string, items: Media[], total?: number): void {
  if (!typeId) return
  baselineMemory.set(`${siteKey(site)}::${typeId}`, {
    at: Date.now(),
    total: total ?? items.length,
    ids: items.slice(0, 8).map((v) => v.id)
  })
}

// ---------- Web 端 EPG 查询与缓存 ----------

let cacheDay = ''
const epgCache = new Map<string, EpgProgram[]>()
const xmltvCache = new Map<string, XmltvIndex>()

export async function loadChannelEpg(
  epgUrls: string[],
  channel: { title: string; tvgId?: string; tvgName?: string },
  signal?: AbortSignal
): Promise<EpgProgram[]> {
  if (!epgUrls.length || signal?.aborted) return []
  const date = todayDateString()
  if (date !== cacheDay) {
    epgCache.clear()
    xmltvCache.clear()
    cacheDay = date
  }
  const normKey = JSON.stringify([date, epgUrls, channel.tvgId, channel.tvgName, channel.title])
  const hit = epgCache.get(normKey)
  if (hit) return hit

  const candidates = [
    ...new Set([
      channel.tvgName,
      channel.title,
      channel.title.replace(/(高清|超清|标清|HD|FHD|4K|综合|频道)/gi, '').trim()
    ].filter((s): s is string => Boolean(s?.trim())))
  ]

  for (const template of epgUrls) {
    if (signal?.aborted) return []
    const trimmed = template.trim()
    if (!trimmed) continue
    const isXml = /\.xml(?:\.gz)?(?:[?#]|$)/i.test(trimmed) && !/\{name\}|\{ch\}/i.test(trimmed)
    if (isXml) {
      try {
        const xKey = `${date}::${trimmed}`
        let index = xmltvCache.get(xKey)
        if (!index) {
          const doc = await readSource(trimmed, signal)
          if (signal?.aborted) return []
          index = parseXmltv(doc.text, date)
          xmltvCache.set(xKey, index)
        }
        const list = lookupXmltv(index, channel.title, channel.tvgId, channel.tvgName)
        if (list.length) {
          epgCache.set(normKey, list)
          return list
        }
      } catch {
        // try next source
      }
    } else {
      for (const name of candidates) {
        if (signal?.aborted) return []
        try {
          const url = buildEpgRequestUrl(trimmed, name, date)
          const doc = await readSource(url, signal)
          if (signal?.aborted) return []
          const list = parseJsonEpg(doc.text, name, date)
          if (list.length) {
            epgCache.set(normKey, list)
            return list
          }
        } catch {
          // try next candidate
        }
      }
    }
  }

  return []
}

// ---------- 手机 / TV 端首页推荐内容位（对齐 PC 端 home.ts，带 10 分钟缓存 + 流式回调） ----------

const HOME_CACHE_TTL = 10 * 60 * 1000
const HOME_ERROR_TTL = 60 * 1000
let webHomeCache: { sig: string; at: number; sections: WebHomeSection[] } | null = null

function matchHomeSite(sites: Site[], ref: string): Site | undefined {
  const want = ref.trim()
  if (!want) return undefined
  const lower = want.toLowerCase()
  return (
    sites.find((s) => s.key === want) ??
    sites.find((s) => s.name === want) ??
    sites.find((s) => s.key.toLowerCase() === lower || s.name.toLowerCase() === lower) ??
    sites.find((s) => s.name.includes(want) || want.includes(s.name))
  )
}

export function clearWebHomeCache(): void {
  webHomeCache = null
}

export async function loadHomeSectionsWeb(
  sources: Source[],
  sites: Site[],
  options: {
    force?: boolean
    signal?: AbortSignal
    onUpdate?: (sections: WebHomeSection[]) => void
  } = {}
): Promise<WebHomeSection[]> {
  const { force = false, signal, onUpdate } = options
  const cmsSites = sites.filter((s) => s.enabled && !s.unsupported && (s.type === 3 || s.type === 4) && s.api)
  if (!cmsSites.length) {
    onUpdate?.([])
    return []
  }

  interface Plan {
    key: string
    title: string
    origin: 'config' | 'default'
    site: Site
    typeId?: string
  }

  const plans: Plan[] = []
  const seen = new Set<string>()
  for (const source of sources) {
    if (source.enabled === false) continue
    for (const raw of source.homeSections ?? []) {
      const ref = String(raw?.site ?? '').trim()
      const title = String(raw?.title ?? '').trim()
      if (!ref && !title) continue
      const site = matchHomeSite(cmsSites, ref)
      if (!site) continue
      const typeId = raw?.typeId === undefined || raw?.typeId === '' ? undefined : String(raw.typeId)
      const key = `${siteKey(site)}::${typeId ?? 'latest'}`
      if (seen.has(key)) continue
      seen.add(key)
      plans.push({
        key,
        title: title || (typeId ? `${site.name} · 推荐` : `${site.name} · 最近更新`),
        origin: 'config',
        site,
        typeId
      })
    }
  }

  if (!plans.length) {
    for (const site of sortSitesByLatency(cmsSites).slice(0, 4)) {
      plans.push({
        key: `${siteKey(site)}::latest`,
        title: `${site.name} · 最近更新`,
        origin: 'default',
        site
      })
    }
  }

  const sig = JSON.stringify(plans.map((p) => [p.key, p.title, p.site.api, p.site.name]))
  if (!force && webHomeCache && webHomeCache.sig === sig) {
    const limit = webHomeCache.sections.some((s) => s.error) ? HOME_ERROR_TTL : HOME_CACHE_TTL
    if (Date.now() - webHomeCache.at < limit) {
      onUpdate?.(webHomeCache.sections)
      return webHomeCache.sections
    }
  }

  const current: WebHomeSection[] = plans.map((plan) => ({
    key: plan.key,
    title: plan.title,
    origin: plan.origin,
    siteKey: siteKey(plan.site),
    siteName: plan.site.name,
    items: [],
    loading: true
  }))
  onUpdate?.([...current])

  await Promise.all(
    plans.map(async (plan, idx) => {
      try {
        const resp = plan.typeId
          ? await cmsBrowseRequest(plan.site, [plan.typeId], 1, undefined, signal, 7500)
          : await cmsRequest(plan.site, { ac: 'detail', pg: 1 }, signal, 7500)
        if (signal?.aborted) return
        const items = catalog(plan.site, resp.list).slice(0, 18)
        current[idx] = {
          ...current[idx],
          loading: false,
          items,
          error: items.length ? undefined : '暂无更新内容'
        }
      } catch (err) {
        if (signal?.aborted) return
        current[idx] = {
          ...current[idx],
          loading: false,
          items: [],
          error: err instanceof Error ? err.message : '加载失败'
        }
      }
      onUpdate?.([...current])
    })
  )

  if (!signal?.aborted) {
    webHomeCache = { sig, at: Date.now(), sections: [...current] }
  }
  return [...current]
}
