/**
 * 电视直播 EPG 节目表解析与查询纯函数。
 * 同时兼容：
 *   1. TVBox / DIYP / 112114 / v1.mk 风格 JSON EPG（含 `{name}` / `{date}` 模板）
 *   2. 标准 XMLTV 节目单（`<channel>` + `<programme>`）
 */

function parseEpgJsonObject(text: string): Record<string, unknown> {
  const cleaned = text.replace(/^\uFEFF/, '').trim()
  try {
    return JSON.parse(cleaned) as Record<string, unknown>
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
    }
    throw new Error('EPG 响应不是合法 JSON')
  }
}

export interface EpgProgram {
  title: string
  start: string
  end: string
  startMs: number
  endMs: number
  desc?: string
}

export interface EpgSchedule {
  channel: string
  date: string
  programs: EpgProgram[]
}

export function todayDateString(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 归一化频道名用于 EPG 匹配（如 CCTV-1 综合高清 -> cctv1） */
export function normalizeChannelName(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, '')
    .replace(/(高清|超清|标清|蓝光|频道|综合|HD|FHD|UHD|4K|8K|HEVC|H265|IPV6|IPV4)/gi, '')
    .replace(/[\s\-_+·•.:：/]+/g, '')
    .toLowerCase()
    .trim()
}

/** 根据频道名与日期构造 JSON EPG 查询 URL */
export function buildEpgRequestUrl(template: string, channelName: string, date = todayDateString()): string {
  const trimmed = template.trim()
  if (!trimmed) return ''
  if (/\{name\}|\{ch\}|\{date\}/i.test(trimmed)) {
    return trimmed
      .replace(/\{name\}|\{ch\}/gi, encodeURIComponent(channelName))
      .replace(/\{date\}/gi, encodeURIComponent(date))
  }
  if (/\.xml(?:\.gz)?(?:[?#]|$)/i.test(trimmed)) return trimmed
  const sep = trimmed.includes('?') ? (trimmed.endsWith('?') || trimmed.endsWith('&') ? '' : '&') : '?'
  return `${trimmed}${sep}ch=${encodeURIComponent(channelName)}&date=${encodeURIComponent(date)}`
}

function parseClockMs(dateStr: string, hhmm: string): number {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) return 0
  const [y, mon, d] = dateStr.split('-').map(Number)
  if (!y || !mon || !d) return 0
  return new Date(y, mon - 1, d, Number(m[1]), Number(m[2]), Number(m[3] ?? 0)).getTime()
}

function formatClock(ms: number): string {
  const dt = new Date(ms)
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`
}

/** 解析 DIYP / 112114 / v1.mk / 常见 JSON EPG 响应 */
export function parseJsonEpg(text: string, fallbackChannel: string, fallbackDate = todayDateString()): EpgProgram[] {
  const data = parseEpgJsonObject(text)
  const date = typeof data?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.date) ? data.date : fallbackDate
  const rawList = Array.isArray(data?.epg_data)
    ? data.epg_data
    : Array.isArray(data?.programs)
      ? data.programs
      : Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.list)
          ? data.list
          : []

  const programs: EpgProgram[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const title = String(o.title ?? o.name ?? o.program ?? '').trim()
    const start = String(o.start ?? o.start_time ?? o.starttime ?? '').trim()
    const end = String(o.end ?? o.end_time ?? o.endtime ?? '').trim()
    if (!title || !start) continue
    const startMs = parseClockMs(date, start)
    let endMs = end ? parseClockMs(date, end) : 0
    if (startMs && endMs && endMs <= startMs) endMs += 24 * 60 * 60 * 1000
    programs.push({
      title,
      start: start.slice(0, 5),
      end: end ? end.slice(0, 5) : '',
      startMs,
      endMs,
      desc: typeof o.desc === 'string' ? o.desc.trim() : undefined
    })
  }
  // 补齐缺失的 endMs（用下一条节目的开始时间）
  for (let i = 0; i < programs.length; i++) {
    if (!programs[i].endMs && programs[i + 1]?.startMs) {
      programs[i].endMs = programs[i + 1].startMs
      if (!programs[i].end) programs[i].end = programs[i + 1].start
    }
  }
  void fallbackChannel
  return programs
}

function parseXmltvTime(raw: string): number {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\s*([+-]\d{2})(\d{2}))?/)
  if (!m) return 0
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])
  const s = Number(m[6] ?? 0)
  if (m[7]) {
    const sign = m[7].startsWith('-') ? -1 : 1
    const offsetMin = sign * (Math.abs(Number(m[7])) * 60 + Number(m[8] ?? 0))
    return Date.UTC(y, mo, d, h, mi, s) - offsetMin * 60 * 1000
  }
  return new Date(y, mo, d, h, mi, s).getTime()
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

export interface XmltvIndex {
  /** normalized channel key -> channel id */
  nameToId: Map<string, string>
  /** channel id -> sorted today programs */
  byChannelId: Map<string, EpgProgram[]>
}

/** 轻量解析 XMLTV 文件，提取当天节目单索引 */
export function parseXmltv(xml: string, date = todayDateString()): XmltvIndex {
  const nameToId = new Map<string, string>()
  const byChannelId = new Map<string, EpgProgram[]>()

  const channelRe = /<channel\s+[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/gi
  let cm: RegExpExecArray | null
  while ((cm = channelRe.exec(xml)) !== null) {
    const id = decodeXmlEntities(cm[1]).trim()
    const body = cm[2]
    nameToId.set(normalizeChannelName(id), id)
    const dnRe = /<display-name[^>]*>([\s\S]*?)<\/display-name>/gi
    let dm: RegExpExecArray | null
    while ((dm = dnRe.exec(body)) !== null) {
      const norm = normalizeChannelName(decodeXmlEntities(dm[1]))
      if (norm) nameToId.set(norm, id)
    }
  }

  const dayStart = parseClockMs(date, '00:00')
  const dayEnd = dayStart + 24 * 60 * 60 * 1000
  const progRe = /<programme\s+([^>]+)>([\s\S]*?)<\/programme>/gi
  let pm: RegExpExecArray | null
  while ((pm = progRe.exec(xml)) !== null) {
    const attrs = pm[1]
    const body = pm[2]
    const startRaw = /start="([^"]+)"/i.exec(attrs)?.[1] ?? ''
    const stopRaw = /stop="([^"]+)"/i.exec(attrs)?.[1] ?? ''
    const chId = decodeXmlEntities(/channel="([^"]+)"/i.exec(attrs)?.[1] ?? '').trim()
    if (!startRaw || !chId) continue
    const startMs = parseXmltvTime(startRaw)
    const endMs = stopRaw ? parseXmltvTime(stopRaw) : startMs + 30 * 60 * 1000
    if (!startMs || endMs <= dayStart || startMs >= dayEnd) continue
    const titleRaw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] ?? ''
    const title = decodeXmlEntities(titleRaw).trim()
    if (!title) continue
    const descRaw = /<desc[^>]*>([\s\S]*?)<\/desc>/i.exec(body)?.[1] ?? ''
    const list = byChannelId.get(chId) ?? []
    list.push({
      title,
      start: formatClock(startMs),
      end: formatClock(endMs),
      startMs,
      endMs,
      desc: descRaw ? decodeXmlEntities(descRaw).trim() : undefined
    })
    byChannelId.set(chId, list)
  }

  for (const list of byChannelId.values()) {
    list.sort((a, b) => a.startMs - b.startMs)
  }
  return { nameToId, byChannelId }
}

export function lookupXmltv(index: XmltvIndex, channelName: string, tvgId?: string, tvgName?: string): EpgProgram[] {
  const candidates = [tvgId, tvgName, channelName].filter((s): s is string => Boolean(s?.trim()))
  for (const c of candidates) {
    if (index.byChannelId.has(c)) return index.byChannelId.get(c)!
    const norm = normalizeChannelName(c)
    const id = index.nameToId.get(norm)
    if (id && index.byChannelId.has(id)) return index.byChannelId.get(id)!
  }
  return []
}

export function findCurrentProgram(
  programs: EpgProgram[],
  nowMs = Date.now()
): { current?: EpgProgram; next?: EpgProgram; index: number; progress: number } {
  for (let i = 0; i < programs.length; i++) {
    const p = programs[i]
    if (p.startMs && p.endMs && nowMs >= p.startMs && nowMs < p.endMs) {
      const span = Math.max(1, p.endMs - p.startMs)
      const progress = Math.max(0, Math.min(1, (nowMs - p.startMs) / span))
      return { current: p, next: programs[i + 1], index: i, progress }
    }
  }
  const upcoming = programs.findIndex((p) => p.startMs > nowMs)
  if (upcoming >= 0) return { next: programs[upcoming], index: upcoming, progress: 0 }
  return { index: -1, progress: 0 }
}
