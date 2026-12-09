import { decodeBase64Bytes, nativeHttpRequest } from '@desktop/native'

/**
 * 统一网络层：所有对外请求经 Tauri Rust 后端发出。
 * 不受浏览器 CORS 限制、可自定义 UA/Referer、自动处理 GBK/GB18030 等非 UTF-8 编码。
 */

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export interface RequestOptions {
  /** 默认跟随系统代理；播放请求显式直连，避免解析与视频流的出口不同。 */
  route?: 'system' | 'direct'
  /** 后台批量探测走独立并发槽位，避免阻塞前台请求 */
  background?: boolean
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

const REGION_BLOCK_RE =
  /请使用中国大陆网络访问|海外无法访问|仅限中国大陆(?:地区)?(?:用户|网络)?(?:访问|观看|播放)|仅支持中国大陆(?:地区)?|仅限国内(?:用户|网络)?(?:访问|观看|播放)|不支持海外(?:用户|网络)?(?:访问|观看|IP)|境外\s*IP|当前地区(?:暂)?不支持|无法在您所在地区(?:访问|观看|播放)|China\s+Mainland\s+Only|not\s+available\s+in\s+your\s+(?:region|country)/i

function safeHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl
  } catch {
    return rawUrl
  }
}

function formatTimeoutSeconds(timeoutMs: number): string {
  const sec = timeoutMs / 1000
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1).replace(/\.0$/, '')
}

function serializeHeaders(header?: Record<string, string>): string {
  if (!header) return '{}'
  const sorted: Record<string, string> = {}
  for (const key of Object.keys(header).sort()) {
    sorted[key] = header[key]
  }
  return JSON.stringify(sorted)
}

/**
 * 部分站点以 200/403/404/451 返回地区拦截页，不能仅凭状态码判定地址失效。
 * 对 2xx 合法 JSON / 媒体清单 / 大体积正文做放行，避免影片简介含相关字样时误判。
 */
export function mainlandNetworkError(
  res: RawResponse,
  encoding?: string,
  decodedText?: string
): string | undefined {
  const contentType = (res.headers['content-type'] ?? '').toLowerCase()
  if (
    res.ok &&
    (/application\/json|mpegurl|^(?:video|audio|image)\/|octet-stream/.test(contentType) ||
      res.buffer.byteLength > 128 * 1024)
  ) {
    return undefined
  }
  const text =
    decodedText !== undefined
      ? decodedText.slice(0, 64 * 1024)
      : decodeResponse({ ...res, buffer: res.buffer.subarray(0, 64 * 1024) }, encoding)
  if (res.ok) {
    const trimmed = text.replace(/^\uFEFF/, '').trimStart()
    if (/^#EXTM3U\b/i.test(trimmed)) return undefined
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed)
        return undefined
      } catch {
        // 不是完整合法 JSON，继续检查是否为拦截页
      }
    }
  }
  if (!REGION_BLOCK_RE.test(text)) return undefined
  const host = safeHostname(res.finalUrl)
  return `站点要求中国大陆网络（${host}）。若已开启 Clash TUN，请将该域名设为 DIRECT 并加入 fake-ip-filter，或关闭 TUN 仅开系统代理后重试。`
}

export async function request(url: string, options: RequestOptions = {}): Promise<RawResponse> {
  const method = (options.method ?? 'GET').toUpperCase()
  const dedupKey =
    method === 'GET' && !options.body && options.maxBytes === undefined
      ? `${url}::${options.route ?? 'system'}::${options.background ? 1 : 0}::${serializeHeaders(options.header)}::${options.allowHttpError ? 1 : 0}`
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
  const timeoutMs = Math.round((options.timeout ?? 12) * 1000)
  const started = Date.now()
  const headers: Record<string, string> = {
    'User-Agent': DEFAULT_UA,
    Accept: '*/*',
    ...(options.header ?? {})
  }
  const body =
    options.body instanceof URLSearchParams ? options.body.toString() : options.body
  let res: Awaited<ReturnType<typeof nativeHttpRequest>>
  try {
    res = await nativeHttpRequest({
      url,
      route: options.route,
      background: options.background,
      method,
      headers,
      body,
      timeoutMs,
      maxBytes: options.maxBytes
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/timed out|timeout|AbortError/i.test(msg)) {
      throw new Error(`请求超时（${formatTimeoutSeconds(timeoutMs)}s）`)
    }
    throw new Error(msg || '网络请求失败')
  }
  const response: RawResponse = {
    ok: res.ok,
    status: res.status,
    finalUrl: res.finalUrl || url,
    headers: res.headers,
    buffer: decodeBase64Bytes(res.bodyBase64)
  }
  const regionError = mainlandNetworkError(response, options.encoding)
  // 片源详情也可能单独限制地区；只对明确拦截页的无请求体 GET 直连重试一次。
  // 不对普通 404、连接失败或有副作用的请求切换出口，也不超过原请求时限。
  if (regionError && options.route !== 'direct' && method === 'GET' && !body) {
    const remainingMs = timeoutMs - (Date.now() - started)
    if (remainingMs >= 500) {
      try {
        return await executeRequest(
          url,
          { ...options, route: 'direct', timeout: remainingMs / 1000 },
          method
        )
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
        if (retryMsg.includes('中国大陆网络')) throw new Error(retryMsg)
        throw new Error(`${regionError}（直连重试失败：${retryMsg}）`)
      }
    }
  }
  if (!options.allowHttpError) {
    if (regionError) throw new Error(regionError)
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim())
  }
  return response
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

export { matchHeaderRules } from '@shared/headerRules'
