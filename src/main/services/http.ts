import { decodeBase64Bytes, nativeHttpRequest } from '@desktop/native'

/**
 * 统一网络层：所有对外请求经 Tauri Rust 后端发出。
 * 不受浏览器 CORS 限制、可自定义 UA/Referer、自动处理 GBK/GB18030 等非 UTF-8 编码。
 */

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export interface RequestOptions {
  /** 站点级 / 全局规则合并后的请求头 */
  header?: Record<string, string>
  timeout?: number
  method?: string
  body?: string | URLSearchParams
  /** 强制指定编码，不传则自动嗅探 */
  encoding?: string
  /** 允许非 2xx 也当成功（部分站点返回 500 但带数据） */
  allowHttpError?: boolean
  /** 限制最大读取字节数（用于流探测） */
  maxBytes?: number
}

export interface RawResponse {
  ok: boolean
  status: number
  finalUrl: string
  headers: Record<string, string>
  buffer: Uint8Array
}

function bytesToLatin1Head(bytes: Uint8Array, limit = 4096): string {
  const len = Math.min(bytes.length, limit)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[i])
  }
  return out
}

function detectEncoding(buffer: Uint8Array, contentType: string, forced?: string): string {
  if (forced) return forced.toLowerCase()
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]
  if (fromHeader) return fromHeader.toLowerCase()
  // 嗅探前 4KB 里的 <meta charset>
  const head = bytesToLatin1Head(buffer, 4096)
  const meta =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
    /<\?xml[^>]+encoding=["']([\w-]+)["']/i.exec(head)?.[1]
  return meta ? meta.toLowerCase() : 'utf-8'
}

const inflightGet = new Map<string, Promise<RawResponse>>()

export async function request(url: string, options: RequestOptions = {}): Promise<RawResponse> {
  const method = (options.method ?? 'GET').toUpperCase()
  const dedupKey =
    method === 'GET' && !options.body && !options.maxBytes
      ? `${url}::${JSON.stringify(options.header ?? {})}::${options.allowHttpError ? 1 : 0}`
      : ''
  if (dedupKey) {
    const existing = inflightGet.get(dedupKey)
    if (existing) return existing
  }
  const task = executeRequest(url, options, method)
  if (dedupKey) {
    inflightGet.set(dedupKey, task)
    const cleanup = () => {
      if (inflightGet.get(dedupKey) === task) inflightGet.delete(dedupKey)
    }
    void task.then(cleanup, cleanup)
  }
  return task
}

async function executeRequest(url: string, options: RequestOptions, method: string): Promise<RawResponse> {
  const timeoutMs = (options.timeout ?? 12) * 1000
  try {
    const headers: Record<string, string> = {
      'User-Agent': DEFAULT_UA,
      Accept: '*/*',
      ...(options.header ?? {})
    }
    const body =
      options.body instanceof URLSearchParams ? options.body.toString() : options.body
    const res = await nativeHttpRequest({
      url,
      method,
      headers,
      body,
      timeoutMs,
      maxBytes: options.maxBytes
    })
    const buffer = decodeBase64Bytes(res.bodyBase64)
    if (!res.ok && !options.allowHttpError) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`.trim())
    }
    return {
      ok: res.ok,
      status: res.status,
      finalUrl: res.finalUrl || url,
      headers: res.headers,
      buffer
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/timed out|timeout|AbortError/i.test(msg)) {
      throw new Error(`请求超时（${timeoutMs / 1000}s）`)
    }
    throw new Error(msg || '网络请求失败')
  }
}

export async function fetchText(url: string, options: RequestOptions = {}): Promise<string> {
  const res = await request(url, options)
  return decodeResponse(res, options.encoding)
}

/** 已经拿到 RawResponse 时的解码版本：按响应头 / 内容嗅探编码再转成文本 */
export function decodeResponse(res: RawResponse, forced?: string): string {
  const contentType = res.headers['content-type'] ?? ''
  const encoding = detectEncoding(res.buffer, contentType, forced)
  const normalized = encoding === 'gb2312' || encoding === 'gbk' ? 'gb18030' : encoding
  try {
    return new TextDecoder(normalized).decode(res.buffer)
  } catch {
    return new TextDecoder('utf-8').decode(res.buffer)
  }
}

/** 带 JSON.parse 容错的文本接口：部分站点返回 BOM 或非标准 JSON */
export async function fetchJson<T = unknown>(url: string, options: RequestOptions = {}): Promise<T> {
  const text = await fetchText(url, options)
  return parseLooseJson<T>(text)
}

export function parseLooseJson<T = unknown>(text: string): T {
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
    // 兜底：截取第一个 { 到最后一个 }，再做宽松清理
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    const body = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned
    try {
      return JSON.parse(sanitizeLooseJson(body)) as T
    } catch {
      throw new Error('返回内容不是合法 JSON')
    }
  }
}

/**
 * 网上流传的 TVBox 配置常见两类不合规：字符串值里有裸换行/制表符、
 * 行间夹带 // 注释。逐字符扫描：字符串内转义控制字符，字符串外剔除注释，
 * 避免误伤 URL 里的 // 和合法转义。
 */
function sanitizeLooseJson(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') {
        out += ch + (text[i + 1] ?? '')
        i++
        continue
      }
      if (ch === '"') inString = false
      const code = ch.charCodeAt(0)
      if (code < 0x20) {
        out +=
          ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : '\\u' + code.toString(16).padStart(4, '0')
        continue
      }
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    } else if (ch === '"') {
      inString = true
    }
    out += ch
  }
  return out
}

/** 按 host 通配规则匹配请求头，支持 *.example.com */
export function matchHeaderRules(
  url: string,
  rules: Array<{ host: string; header: Record<string, string> }>
): Record<string, string> {
  let host = ''
  try {
    host = new URL(url).host
  } catch {
    return {}
  }
  const merged: Record<string, string> = {}
  for (const rule of rules) {
    const pattern = rule.host?.trim()
    if (!pattern) continue
    const re = new RegExp(
      '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
      'i'
    )
    if (re.test(host)) Object.assign(merged, rule.header ?? {})
  }
  return merged
}
