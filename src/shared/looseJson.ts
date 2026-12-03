/**
 * 带容错的 JSON 解析：兼容 BOM、字符串内裸控制字符以及字符串外的 // 行注释。
 * 供桌面主进程、手机网页端和 Android WebView 共用。
 */

export function sanitizeLooseJson(text: string): string {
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
          ch === '\n'
            ? '\\n'
            : ch === '\r'
              ? '\\r'
              : ch === '\t'
                ? '\\t'
                : '\\u' + code.toString(16).padStart(4, '0')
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

export function parseLooseJson<T = unknown>(text: string): T {
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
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
