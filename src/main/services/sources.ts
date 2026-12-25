import type { ConfigSource, HeaderRule, ParsedConfig } from '@shared/types'
import { TEST_SOURCE_ID, TEST_SOURCE_NAME } from '@shared/testSource'
import { BUNDLED_LIVE_URL } from '@shared/bundledLive'
import { nativeSetHeaderRules } from '@desktop/native'
import { BUNDLED_CONFIG_VERSION, parseConfig, loadConfigSource } from './config'
import { getSettings } from './settings'
import { readStore, updateStore, writeStore } from './store'

const NAME = 'sources'

/** 已解析配置的内存缓存：sourceId -> ParsedConfig */
const parsedCache = new Map<string, ParsedConfig>()
let hydrated = false
const syncing = new Map<string, symbol>()

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function syncProxyRules(): void {
  void nativeSetHeaderRules(getCachedHeaderRules())
}

export async function listSources(): Promise<ConfigSource[]> {
  const list = await readStore<ConfigSource[]>(NAME, [])
  return Array.isArray(list) ? list : []
}

function updateSources(update: (sources: ConfigSource[]) => ConfigSource[]): Promise<ConfigSource[]> {
  return updateStore<ConfigSource[]>(NAME, [], (sources) => update(Array.isArray(sources) ? sources : []))
}

/** 启动时用上次成功的原始配置回填缓存，做到「首屏不等网络」 */
export async function hydrate(): Promise<void> {
  if (hydrated) return
  hydrated = true
  const list = await listSources()
  const userSources = list.filter((source) => {
    if (source.kind !== 'file') return true
    return !(
      /[\\/]presets[\\/]public-cms\.json$/i.test(source.url) &&
      source.name === '公开可用源（苹果CMS 采集站）'
    )
  })
  if (userSources.length !== list.length) writeStore(NAME, userSources)
  for (const source of userSources) {
    try {
      const bundled = source.kind === 'bundled' && source.id === TEST_SOURCE_ID
      if (!bundled && !source.enabled) continue
      const cached = source.raw ? parseConfig(source.raw, { sourceId: source.id, sourceName: source.name }) : undefined
      const cachedVersion = (cached?.raw as { version?: string } | undefined)?.version
      if (
        bundled &&
        (cached?.lives.length !== 1 ||
          cached.lives[0].url !== BUNDLED_LIVE_URL ||
          cachedVersion !== BUNDLED_CONFIG_VERSION)
      ) {
        // 更新旧安装包缓存的内置目录，不改变启用状态或用户修改过的配置源。
        await syncSource(source.id)
      } else if (source.enabled && cached) {
        parsedCache.set(source.id, cached)
      }
    } catch (err) {
      console.warn(`[sources] 回填 ${source.name} 失败`, err)
    }
  }
  syncProxyRules()
}

export function getParsed(sourceId: string): ParsedConfig | undefined {
  return parsedCache.get(sourceId)
}

/** 同步获取当前所有已启用配置源的全局 headers 规则（同步给本机 Rust 流式媒体代理） */
export function getCachedHeaderRules(): HeaderRule[] {
  const out: HeaderRule[] = []
  for (const parsed of parsedCache.values()) {
    if (parsed.headers?.length) out.push(...parsed.headers)
  }
  return out
}

export async function addSource(input: {
  name?: string
  url: string
  kind?: 'url' | 'file'
}): Promise<ConfigSource> {
  const url = input.url.trim()
  if (!url) throw new Error('地址不能为空')
  const kind = input.kind ?? (/^https?:\/\//i.test(url) ? 'url' : 'file')
  const source: ConfigSource = {
    id: makeId(),
    name: (input.name || '').trim() || guessName(url, kind),
    url,
    kind,
    enabled: true,
    lastSync: 0,
    siteCount: 0,
    liveCount: 0,
    parseCount: 0
  }
  await updateSources((list) => {
    if (list.some((s) => s.url === url)) throw new Error('该配置源已存在')
    return [...list, source]
  })
  return source
}

export async function enableTestSource(): Promise<void> {
  const source: ConfigSource = {
    id: TEST_SOURCE_ID,
    name: TEST_SOURCE_NAME,
    url: TEST_SOURCE_ID,
    kind: 'bundled',
    enabled: true,
    lastSync: 0,
    siteCount: 0,
    liveCount: 0,
    parseCount: 0
  }
  const parsed = await loadConfigSource(source)
  const ready: ConfigSource = {
    ...source,
    lastSync: Date.now(),
    siteCount: parsed.sites.length,
    liveCount: parsed.lives.length,
    parseCount: parsed.parses.length,
    notice: parsed.notice,
    raw: parsed.raw
  }
  await updateSources((list) => {
    parsedCache.set(source.id, parsed)
    return list.some((entry) => entry.id === source.id)
      ? list.map((entry) => entry.id === source.id ? ready : entry)
      : [...list, ready]
  })
  syncProxyRules()
}

function guessName(url: string, kind: 'url' | 'file'): string {
  if (kind === 'file') {
    const base = url.split(/[\\/]/).pop() ?? '本地配置'
    return base.replace(/\.json$/i, '')
  }
  try {
    return new URL(url).hostname
  } catch {
    return '远程配置'
  }
}

export async function updateSource(
  id: string,
  patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled'>>
): Promise<ConfigSource> {
  const list = await updateSources((sources) => {
    const current = sources.find((s) => s.id === id)
    if (!current) throw new Error('配置源不存在')
    const next = { ...current, ...patch }
    if (patch.url) next.kind = /^https?:\/\//i.test(patch.url) ? 'url' : 'file'
    const locationChanged = next.url !== current.url || next.kind !== current.kind
    if (locationChanged) {
      syncing.delete(id)
      Object.assign(next, { raw: undefined, error: undefined, notice: undefined, lastSync: 0, siteCount: 0, liveCount: 0, parseCount: 0 })
    }
    if (locationChanged || patch.enabled === false) {
      parsedCache.delete(id)
    } else if (patch.enabled === true && next.raw) {
      try {
        parsedCache.set(id, parseConfig(next.raw, { sourceId: next.id, sourceName: next.name }))
      } catch {
        /* 忽略回填失败，等用户手动同步 */
      }
    }
    return sources.map((source) => source.id === id ? next : source)
  })
  syncProxyRules()
  return list.find((source) => source.id === id)!
}

export async function removeSource(id: string): Promise<void> {
  await updateSources((sources) => {
    parsedCache.delete(id)
    syncing.delete(id)
    return sources.filter((source) => source.id !== id)
  })
  syncProxyRules()
}

export async function syncSource(id: string): Promise<ConfigSource> {
  const list = await listSources()
  const idx = list.findIndex((s) => s.id === id)
  if (idx < 0) throw new Error('配置源不存在')
  const source = list[idx]
  const token = Symbol(id)
  syncing.set(id, token)
  try {
    const settings = await getSettings()
    let parsed: ParsedConfig | undefined
    let error: string | undefined
    try {
      parsed = await loadConfigSource(source, settings.timeout)
    } catch (err) {
      error = (err as Error).message
    }
    const latest = await updateSources((sources) => {
      const current = sources.find((item) => item.id === id)
      if (!current) throw new Error('配置源已删除')
      if (syncing.get(id) !== token || current.url !== source.url || current.kind !== source.kind) return sources

      const next: ConfigSource = parsed
        ? {
            ...current,
            raw: parsed.raw,
            lastSync: Date.now(),
            error: undefined,
            name: current.name || parsed.name,
            notice: parsed.notice,
            siteCount: parsed.sites.length,
            liveCount: parsed.lives.length,
            parseCount: parsed.parses.length
          }
        : { ...current, error }
      if (parsed && next.enabled) parsedCache.set(id, parsed)
      return sources.map((entry) => entry.id === id ? next : entry)
    })
    syncProxyRules()
    return latest.find((source) => source.id === id)!
  } finally {
    if (syncing.get(id) === token) syncing.delete(id)
  }
}

export async function syncAll(onlyEnabled = true): Promise<ConfigSource[]> {
  const list = await listSources()
  const targets = list.filter((s) => (onlyEnabled ? s.enabled : true))
  const results: ConfigSource[] = []
  // 顺序同步即可：站点数量有限，避免同时打太多源触发风控
  for (const source of targets) {
    results.push(await syncSource(source.id))
  }
  return results
}
