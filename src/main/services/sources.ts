import type { ConfigSource, HeaderRule, ParsedConfig } from '@shared/types'
import { TEST_SOURCE_ID, TEST_SOURCE_NAME } from '@shared/testSource'
import { nativeSetHeaderRules } from '@desktop/native'
import { parseConfig, loadConfigSource } from './config'
import { getSettings } from './settings'
import { readStore, writeStore } from './store'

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

async function saveSources(list: ConfigSource[]): Promise<void> {
  writeStore(NAME, list)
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
  if (userSources.length !== list.length) await saveSources(userSources)
  for (const source of userSources) {
    if (!source.enabled || !source.raw) continue
    try {
      parsedCache.set(
        source.id,
        parseConfig(source.raw, { sourceId: source.id, sourceName: source.name })
      )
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
  const list = await listSources()
  if (list.some((s) => s.url === url)) throw new Error('该配置源已存在')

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
  list.push(source)
  await saveSources(list)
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
  const list = await listSources()
  const idx = list.findIndex((entry) => entry.id === source.id)
  const ready: ConfigSource = {
    ...source,
    lastSync: Date.now(),
    siteCount: parsed.sites.length,
    liveCount: parsed.lives.length,
    parseCount: parsed.parses.length,
    notice: parsed.notice,
    raw: parsed.raw
  }
  if (idx >= 0) list[idx] = ready
  else list.push(ready)
  parsedCache.set(source.id, parsed)
  await saveSources([...list])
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
  const list = await listSources()
  const idx = list.findIndex((s) => s.id === id)
  if (idx < 0) throw new Error('配置源不存在')
  const next: ConfigSource = { ...list[idx], ...patch }
  if (patch.url) next.kind = /^https?:\/\//i.test(patch.url) ? 'url' : 'file'
  const locationChanged = next.url !== list[idx].url || next.kind !== list[idx].kind
  if (locationChanged) {
    syncing.delete(id)
    Object.assign(next, { raw: undefined, error: undefined, notice: undefined, lastSync: 0, siteCount: 0, liveCount: 0, parseCount: 0 })
  }
  list[idx] = next
  await saveSources(list)
  if (locationChanged || patch.enabled === false) {
    parsedCache.delete(id)
  } else if (patch.enabled === true && next.raw) {
    try {
      parsedCache.set(id, parseConfig(next.raw, { sourceId: next.id, sourceName: next.name }))
    } catch {
      /* 忽略回填失败，等用户手动同步 */
    }
  }
  syncProxyRules()
  return next
}

export async function removeSource(id: string): Promise<void> {
  const list = await listSources()
  await saveSources(list.filter((s) => s.id !== id))
  parsedCache.delete(id)
  syncProxyRules()
}

export async function syncSource(id: string): Promise<ConfigSource> {
  const list = await listSources()
  const idx = list.findIndex((s) => s.id === id)
  if (idx < 0) throw new Error('配置源不存在')
  const source = list[idx]
  const settings = await getSettings()

  const token = Symbol(id)
  syncing.set(id, token)
  try {
    let parsed: ParsedConfig | undefined
    let error: string | undefined
    try {
      parsed = await loadConfigSource(source, settings.timeout)
    } catch (err) {
      error = (err as Error).message
    }
    const latest = await listSources()
    const current = latest.find((item) => item.id === id)
    if (!current) throw new Error('配置源已删除')
    if (syncing.get(id) !== token || current.url !== source.url || current.kind !== source.kind) return current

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
    await saveSources(latest.map((entry) => (entry.id === id ? next : entry)))
    syncProxyRules()
    return next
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
