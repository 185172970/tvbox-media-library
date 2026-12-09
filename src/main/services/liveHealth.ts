import type { LiveHealth } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { isAppPromotionPlaylist, LIVE_APP_PROMOTION_ERROR } from '@shared/livePlaylist'
import { dynamicChannelId } from '@shared/dynamicLive'
import { DEFAULT_UA, matchHeaderRules } from './http'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { readStore, writeStore } from './store'

/**
 * 直播线路体检。
 *
 * 同一频道可能有多条线路，检查列表内容供播放时选择备用线路。
 * 动态源在用户点播时取流，不批量申请短期签名，也不把目录页面误报为死链。
 *
 * 体检刻意做得很轻：只读响应体的前几 KB，够看到 #EXTM3U 就够。
 * 绝不能把整条流拉下来 —— 那是几百 MB 的事，而且直播流根本不会结束。
 */

// 旧版把合法 M3U 格式的推广片也标成正常，新规则不复用旧的成功缓存。
const STORE = 'live-health-v2'
/** 只读这么多字节就够判断了：master/media 播放列表都在最前面 */
const MAX_BYTES = 4096
/** 探测通的线路 30 分钟内不重复探；不通的 5 分钟后重试（公开源恢复得很快） */
const OK_TTL = 30 * 60 * 1000
const FAIL_TTL = 5 * 60 * 1000
const DEFAULT_TIMEOUT = 6
const MAX_CONCURRENCY = 8
/** 一次 IPC 最多探这么多条，防止界面手滑传进来 800 条把网络打满 */
const MAX_URLS = 60

export type HealthMap = Record<string, LiveHealth>

export function isFresh(h: LiveHealth | undefined, now = Date.now()): boolean {
  if (!h?.at) return false
  return now - h.at < (h.ok ? OK_TTL : FAIL_TTL)
}

interface ProbeOutcome {
  ok: boolean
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

    const text = new TextDecoder('utf-8').decode(decodeBase64Bytes(res.bodyBase64))
    const ms = Date.now() - started

    if (!/#EXTM3U/i.test(text)) {
      const type = res.headers['content-type'] ?? ''
      return { ok: false, ms, error: type ? `不是 m3u8（${type.split(';')[0]}）` : '返回的不是 m3u8' }
    }

    if (isAppPromotionPlaylist(text, res.finalUrl || url)) {
      return { ok: false, ms, unavailableReason: 'app-promotion', error: LIVE_APP_PROMOTION_ERROR }
    }

    // master 播放列表：顺手记下最高一档，挑线路时能偏向高画质的那条
    const bands = [...text.matchAll(/BANDWIDTH=(\d+)/gi)].map((m) => Number(m[1]))
    const heights = [...text.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map((m) => Number(m[1]))
    return {
      ok: true,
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
  writeStore<HealthMap>(STORE, {})
  return {}
}

/**
 * 体检一批地址，结果并进缓存后返回**整张表**。
 * 传进来的地址无论新旧都会被重探（调用方只在「需要知道当下结果」时才调）。
 */
export async function probeLines(
  urls: string[],
  options: { timeout?: number; force?: boolean } = {}
): Promise<HealthMap> {
  const settings = await getSettings()
  const store = await getHealth()
  const now = Date.now()

  const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))]
  const targets = unique.filter((url) => isHttpUrl(url) && !dynamicChannelId(url))
  const todo = options.force
    ? targets
    : targets.filter((u) => !isFresh(store[u], now)).slice(0, MAX_URLS)

  if (todo.length) {
    const timeout = options.timeout ?? Math.min(settings.timeout, DEFAULT_TIMEOUT * 2)
    // 和站点请求一样走「全局 headers 规则」：不少直播网关校验 Referer / UA，
    // 不带就一律 403，会把好线路误判成死的
    const rules = (await listSources())
      .filter((s) => s.enabled)
      .flatMap((s) => getParsed(s.id)?.headers ?? [])
    const outcomes = await pool(todo, MAX_CONCURRENCY, (url) =>
      probeOne(url, timeout, { 'User-Agent': settings.userAgent, ...matchHeaderRules(url, rules) })
    )
    for (let i = 0; i < todo.length; i++) {
      const o = outcomes[i]
      store[todo[i]] = {
        ok: o.ok,
        ms: o.ms,
        at: Date.now(),
        ...(o.unavailableReason ? { unavailableReason: o.unavailableReason } : {}),
        ...(o.height ? { height: o.height } : {}),
        ...(o.bandwidth ? { bandwidth: o.bandwidth } : {}),
        ...(o.error ? { error: o.error } : {})
      }
    }
    writeStore(STORE, store)
  }

  return store
}
