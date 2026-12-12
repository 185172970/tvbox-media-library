import type { LiveHealth } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { isAppPromotionPlaylist, isLiveHealthFresh as isFresh, LIVE_APP_PROMOTION_ERROR } from '@shared/livePlaylist'
import { dynamicChannelId } from '@shared/dynamicLive'
import { DEFAULT_UA, matchHeaderRules } from './http'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { readStore, updateStore, writeStore } from './store'

/**
 * 直播线路体检。
 *
 * 同一频道可能有多条线路，检查列表内容供播放时选择备用线路。
 * 动态源在用户点播时取流，不批量申请短期签名，也不把目录页面误报为死链。
 *
 * 体检刻意做得很轻：只读响应体的前几 KB，够看到 #EXTM3U 就够。
 * 绝不能把整条流拉下来 —— 那是几百 MB 的事，而且直播流根本不会结束。
 */

// 旧版把 FLV 和 MP4 误判为无效线路，新规则不复用旧体检结果。
const STORE = 'live-health-v3'
/** 只读这么多字节就够判断了：master/media 播放列表都在最前面 */
const MAX_BYTES = 4096
const DEFAULT_TIMEOUT = 6
const MAX_CONCURRENCY = 8
/** 一次 IPC 最多探这么多条，防止界面手滑传进来 800 条把网络打满 */
const MAX_URLS = 60
const pending = new Map<string, Promise<ProbeOutcome>>()
let generation = 0

export type HealthMap = Record<string, LiveHealth>

export { isFresh }

interface ProbeOutcome {
  ok: boolean
  mediaType?: LiveHealth['mediaType']
  unavailableReason?: LiveHealth['unavailableReason']
  ms: number
  height?: number
  bandwidth?: number
  error?: string
}

import { decodeBase64Bytes, nativeHttpRequest } from '@desktop/native'

async function probeOne(url: string, timeout: number, header: Record<string, string>): Promise<ProbeOutcome> {
  const started = Date.now()
  try {
    const res = await nativeHttpRequest({
      route: 'direct',
      background: true,
      url,
      method: 'GET',
      timeoutMs: timeout * 1000,
      maxBytes: MAX_BYTES,
      headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*', ...header }
    })
    if (!res.ok) {
      return { ok: false, ms: Date.now() - started, error: `HTTP ${res.status}` }
    }

    const bytes = decodeBase64Bytes(res.bodyBase64)
    const ms = Date.now() - started
    // 只凭扩展名或 Content-Type 无法区分媒体和源站返回的错误网页。
    if (bytes.length >= 9 && bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x56 && bytes[3] === 1) {
      return { ok: true, ms, mediaType: 'flv' }
    }
    if (bytes.length >= 16 && String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp') {
      return { ok: true, ms, mediaType: 'mp4' }
    }
    const text = new TextDecoder('utf-8').decode(bytes)
    if (!/^\s*#EXTM3U\b/i.test(text)) {
      const type = res.headers['content-type'] ?? ''
      return { ok: false, ms, error: type ? `无法识别媒体（${type.split(';')[0]}）` : '无法识别媒体格式' }
    }

    if (isAppPromotionPlaylist(text, res.finalUrl || url)) {
      return { ok: false, ms, unavailableReason: 'app-promotion', error: LIVE_APP_PROMOTION_ERROR }
    }

    // master 播放列表：顺手记下最高一档，挑线路时能偏向高画质的那条
    const bands = [...text.matchAll(/BANDWIDTH=(\d+)/gi)].map((m) => Number(m[1]))
    const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map((m) => Number(m[1]))
    return {
      ok: true,
      mediaType: 'hls',
      ms,
      bandwidth: bands.length ? Math.max(...bands) : undefined,
      height: heights.length ? Math.max(...heights) : undefined
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const why = /timed out|timeout|AbortError/i.test(msg) ? `超时（${timeout}s）` : msg || '网络错误'
    return { ok: false, ms: Date.now() - started, error: why }
  }
}

// 用户点台与后台体检可能命中同一条线路，同一请求只读取一次。
function probeShared(url: string, timeout: number, headers: Record<string, string>) {
  const key = JSON.stringify([url, timeout, headers])
  const existing = pending.get(key)
  if (existing) return existing
  const task = probeOne(url, timeout, headers).finally(() => {
    if (pending.get(key) === task) pending.delete(key)
  })
  pending.set(key, task)
  return task
}

/** 并发池：直播源同一台 CDN 上可能挂着几十条线路，一次性并发会被限速 */
async function pool<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = cursor++
        if (i >= items.length) return
        out[i] = await run(items[i])
      }
    })
  )
  return out
}

export async function getHealth(): Promise<HealthMap> {
  return readStore<HealthMap>(STORE, {})
}

export async function clearHealth(): Promise<HealthMap> {
  generation++
  pending.clear()
  writeStore<HealthMap>(STORE, {})
  return {}
}

/**
 * 体检一批地址，结果并进缓存后返回**整张表**。
 * 优先使用有效缓存，主动刷新或过期时重新探测。
 */
export async function probeLines(
  urls: string[],
  options: { timeout?: number; force?: boolean } = {}
): Promise<HealthMap> {
  const run = generation
  const settings = await getSettings()
  const store = await getHealth()
  const now = Date.now()

  const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))]
  const targets = unique.filter((url) => isHttpUrl(url) && !dynamicChannelId(url))
  const todo = options.force
    ? targets.slice(0, MAX_URLS)
    : targets.filter((u) => !isFresh(store[u], now)).slice(0, MAX_URLS)

  if (todo.length) {
    const timeout = options.timeout ?? Math.min(settings.timeout, DEFAULT_TIMEOUT * 2)
    // 和站点请求一样走「全局 headers 规则」：不少直播网关校验 Referer / UA，
    // 不带就一律 403，会把好线路误判成死的
    const rules = (await listSources())
      .filter((s) => s.enabled)
      .flatMap((s) => getParsed(s.id)?.headers ?? [])
    if (run !== generation) return getHealth()
    const outcomes = await pool(todo, MAX_CONCURRENCY, (url) =>
      probeShared(url, timeout, { 'User-Agent': settings.userAgent, ...matchHeaderRules(url, rules) })
    )
    const changes: HealthMap = {}
    for (let i = 0; i < todo.length; i++) {
      const o = outcomes[i]
      changes[todo[i]] = {
        ok: o.ok,
        mediaType: o.mediaType,
        ms: o.ms,
        at: Date.now(),
        ...(o.unavailableReason ? { unavailableReason: o.unavailableReason } : {}),
        ...(o.height ? { height: o.height } : {}),
        ...(o.bandwidth ? { bandwidth: o.bandwidth } : {}),
        ...(o.error ? { error: o.error } : {})
      }
    }
    return updateStore<HealthMap>(STORE, {}, (current) =>
      run === generation ? { ...current, ...changes } : current
    )
  }

  return store
}
