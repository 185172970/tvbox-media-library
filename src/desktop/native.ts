import { invoke } from '@tauri-apps/api/core'
import type { AppInfo, HeaderRule, PlayerInfo } from '@shared/types'
import { version } from '../../package.json'

/**
 * Tauri 2 原生能力桥接层。
 * 统一封装 Rust 后端提供的无 CORS 网络请求、便携数据目录读写、本地流式媒体代理与外部播放器探测。
 */

export interface NativeHttpRequest {
  url: string
  /** 片源接口跟随系统代理；播放页和媒体探测绕过 HTTP 代理，与视频流使用相同出口。 */
  route?: 'system' | 'direct'
  /** 后台批量探测请求走独立并发槽位，避免阻塞前台片源浏览与播放解析。 */
  background?: boolean
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
  /** 仅读取前 N 字节即主动截断流，用于画质探测与直播体检 */
  maxBytes?: number
}

export interface NativeHttpResponse {
  ok: boolean
  status: number
  statusText: string
  finalUrl: string
  headers: Record<string, string>
  bodyBase64: string
}

export interface ProxyInfo {
  port: number
  baseUrl: string
}

let proxyBaseUrl = ''

const closeTasks = new Set<() => void | Promise<void>>()

export function onDesktopClose(task: () => void | Promise<void>): () => void {
  closeTasks.add(task)
  return () => { closeTasks.delete(task) }
}

export async function prepareDesktopClose(): Promise<void> {
  await Promise.all([...closeTasks].map((task) => task()))
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
}

export function decodeBase64Bytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export async function initNativeProxy(): Promise<string> {
  if (proxyBaseUrl) return proxyBaseUrl
  if (!isTauriRuntime()) return ''
  try {
    const info = await invoke<ProxyInfo>('native_proxy_info')
    proxyBaseUrl = info.baseUrl || (info.port ? `http://127.0.0.1:${info.port}` : '')
  } catch {
    proxyBaseUrl = ''
  }
  return proxyBaseUrl
}

export function getProxyBaseUrl(): string {
  return proxyBaseUrl
}

/**
 * 把第三方 http(s) 媒体/海报地址改写为经本机 127.0.0.1 流式代理转发的地址，
 * 自动注入 Referer / User-Agent / 站点自定义请求头并附带 CORS 放行头。
 */
export async function toProxyUrl(url: string, referer?: string): Promise<string> {
  const raw = (url ?? '').trim()
  if (!isTauriRuntime() || !/^https?:\/\//i.test(raw)) return raw
  const signed = await invoke<string | null>('native_proxy_link', { url: raw, referer })
  if (!signed) throw new Error('媒体代理仅接受可用的公网 HTTP/HTTPS 地址')
  return signed
}

export async function nativeHttpRequest(req: NativeHttpRequest): Promise<NativeHttpResponse> {
  if (isTauriRuntime()) {
    return invoke<NativeHttpResponse>('native_http_request', { req })
  }
  // 纯浏览器预览兜底（无 Rust 壳时）
  const controller = new AbortController()
  const timeoutMs = req.timeoutMs ?? 12_000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(req.url, {
      method: req.method ?? 'GET',
      headers: req.headers,
      body: req.body,
      redirect: 'follow',
      signal: controller.signal
    })
    const limit = Math.max(0, Math.min(req.maxBytes ?? 16 * 1024 * 1024, 16 * 1024 * 1024))
    const reader = res.body?.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    if (reader) {
      try {
        while (limit > 0) {
          const { done, value } = await reader.read()
          if (done) break
          const remaining = limit - size
          if (value.length > remaining && req.maxBytes === undefined) {
            throw new Error(`响应超过 ${limit} 字节上限`)
          }
          const chunk = value.subarray(0, remaining)
          chunks.push(chunk)
          size += chunk.length
          if (req.maxBytes !== undefined && size === limit) break
        }
      } finally {
        await reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    }
    let bin = ''
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += 8192) {
        bin += String.fromCharCode(...chunk.subarray(i, i + 8192))
      }
    }
    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v
    })
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      finalUrl: res.url || req.url,
      headers,
      bodyBase64: btoa(bin)
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function nativeLiveRequest(req: {
  operation: 'catalog' | 'resolve'; channelId?: string; userId: string
}): Promise<unknown> {
  if (!isTauriRuntime()) throw new Error('动态直播源需要桌面版取流组件')
  return invokeWithError<unknown>('native_live_request', { req })
}

export async function nativeStoreRead(name: string): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>('native_store_read', { name })
  }
  return localStorage.getItem(`tvbox_store_${name}`)
}

export async function nativeStoreWrite(name: string, content: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke<void>('native_store_write', { name, content })
    return
  }
  localStorage.setItem(`tvbox_store_${name}`, content)
}

async function invokeWithError<T>(command: string, input?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, input)
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err))
  }
}

export async function nativeReadTextFile(path: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('当前非桌面客户端环境，无法读取本机文件')
  }
  return invokeWithError<string>('native_read_text_file', { path })
}

export async function nativeSetHeaderRules(rules: HeaderRule[]): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('native_set_header_rules', { rules }).catch(() => undefined)
}

export interface NativePrefetchConfig {
  ahead: number
  concurrency: number
  maxCacheBytes: number
}

export async function nativeSetPrefetchConfig(config: NativePrefetchConfig): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('native_set_prefetch_config', { config }).catch(() => undefined)
}

export async function nativeProxyPrefetch(url: string, referer?: string): Promise<void> {
  const raw = (url ?? '').trim()
  if (!isTauriRuntime() || !/^https?:\/\//i.test(raw)) return
  await invoke<void>('native_proxy_prefetch', { url: raw, referer }).catch(() => undefined)
}

export async function nativeProxyCancelPrefetch(): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke<void>('native_proxy_cancel_prefetch').catch(() => undefined)
}

export async function nativeAppInfo(): Promise<AppInfo> {
  if (isTauriRuntime()) {
    return invoke<AppInfo>('native_app_info')
  }
  return {
    version,
    electron: 'Tauri 2 (WebView2)',
    chrome: navigator.userAgent,
    node: 'Rust',
    platform: navigator.platform || 'web',
    userData: 'localStorage'
  }
}

export async function nativeOpenExternal(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) throw new Error('仅支持打开 http/https 链接')
  if (isTauriRuntime()) {
    await invoke<void>('native_open_external', { url })
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

export async function nativeWindowGetTop(): Promise<boolean> {
  if (!isTauriRuntime()) return false
  return invoke<boolean>('native_window_get_top')
}

export async function nativeWindowSetTop(onTop: boolean): Promise<boolean> {
  if (!isTauriRuntime()) return false
  return invoke<boolean>('native_window_set_top', { onTop })
}

export async function nativePickFile(): Promise<string | null> {
  if (!isTauriRuntime()) return null
  return invokeWithError<string | null>('native_pick_file')
}

export async function nativeDetectPlayers(): Promise<PlayerInfo[]> {
  if (!isTauriRuntime()) return []
  return invoke<PlayerInfo[]>('native_detect_players')
}

export async function nativeOpenPlayer(input: {
  url: string
  title: string
  command?: string
  args?: string[]
  prefer?: string[]
}): Promise<{ player: string; args: string[] }> {
  if (!isTauriRuntime()) {
    throw new Error('仅桌面客户端支持唤起本机外部播放器')
  }
  return invokeWithError<{ player: string; args: string[] }>('native_open_player', { req: input })
}
