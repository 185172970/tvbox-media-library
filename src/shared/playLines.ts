import type { Episode, Line } from './types'

/**
 * 把苹果CMS 的 vod_play_from / vod_play_url 拆成线路与剧集。
 * 约定格式：线路之间用 $$$ 分隔，剧集之间用 # 分隔，剧集名与地址用 $ 分隔。
 */
export function parseLines(from: string, url: string, note = ''): Line[] {
  const froms = (from ?? '').split('$$$')
  const groups = (url ?? '').split('$$$')
  const notes = (note ?? '').split('$$$')
  const lines: Line[] = []

  groups.forEach((group, gi) => {
    const name = (froms[gi] || notes[gi] || `线路${gi + 1}`).trim()
    const episodes: Episode[] = []
    for (const segment of group.split('#')) {
      const seg = segment.trim()
      if (!seg) continue
      const split = seg.indexOf('$')
      const epName = split >= 0 ? seg.slice(0, split).trim() : ''
      const epUrl = split >= 0 ? seg.slice(split + 1).trim() : seg
      if (!epUrl) continue
      episodes.push({
        name: epName || `第${episodes.length + 1}集`,
        url: epUrl,
        index: episodes.length
      })
    }
    if (episodes.length) lines.push({ name, episodes })
  })
  return lines
}
