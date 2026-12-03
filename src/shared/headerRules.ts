import type { HeaderRule } from './types'

function matchesHost(host: string, pattern: string): boolean {
  const parts = pattern.split('*')
  if (parts.length === 1) return host === pattern
  const prefix = parts[0]
  const suffix = parts[parts.length - 1]
  if (!host.startsWith(prefix) || !host.endsWith(suffix)) return false
  let offset = prefix.length
  const end = host.length - suffix.length
  for (const literal of parts.slice(1, -1)) {
    if (!literal) continue
    const index = host.indexOf(literal, offset)
    if (index < 0 || index + literal.length > end) return false
    offset = index + literal.length
  }
  return offset <= end
}

/** 匹配完整主机名，只有 * 具有通配意义。显式端口规则也可匹配。 */
export function matchHeaderRules(url: string, rules: HeaderRule[] = []): Record<string, string> {
  if (!rules.length) return {}
  let target: URL
  try {
    target = new URL(url.split('|', 1)[0])
  } catch {
    return {}
  }
  const entries = new Map<string, string>()
  for (const rule of rules) {
    const pattern = typeof rule.host === 'string' ? rule.host.trim().toLowerCase() : ''
    if (!pattern || pattern.length > 1024) continue
    const host = pattern.includes(':') ? target.host : target.hostname
    if (matchesHost(host.toLowerCase(), pattern)) {
      for (const [name, value] of Object.entries(rule.header ?? {})) {
        if (typeof value === 'string') entries.set(name, value)
      }
    }
  }
  return Object.fromEntries(entries)
}
