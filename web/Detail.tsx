import { useEffect, useMemo, useRef, useState } from 'react'
import type { HeaderRule, Line, Site } from '../src/shared/types'
import { parseScore } from '../src/shared/filterMeta'
import { Icon } from '../src/shared/Icon'
import { episodeQueue, mediaDetailsFull, siteKey } from './media'
import type { Media } from './media'
import type { Play } from './main'
import { warmHls } from './usePlayback'

export default function Detail({
  item,
  sites,
  headerRules,
  close,
  starred,
  star,
  play
}: {
  item: Media
  sites: Site[]
  headerRules: HeaderRule[]
  close: () => void
  starred: boolean
  star: () => void
  play: Play
}) {
  const sourceRefs = useMemo(
    () =>
      item.allSources?.length
        ? item.allSources
        : [{ id: item.id, site: item.site, siteName: item.siteName ?? '当前片源' }],
    [item]
  )
  const [activeRefIndex, setActiveRefIndex] = useState(0)
  const activeRef = sourceRefs[activeRefIndex] ?? sourceRefs[0]

  const [lines, setLines] = useState<Line[]>([])
  const [detailInfo, setDetailInfo] = useState<Media>(item)
  const [lineIndex, setLineIndex] = useState(0)
  const [query, setQuery] = useState('')
  const [reversed, setReversed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const closeButton = useRef<HTMLButtonElement>(null)

  const currentSite = useMemo(
    () => sites.find((source) => siteKey(source) === activeRef.site),
    [sites, activeRef.site]
  )

  useEffect(() => {
    closeButton.current?.focus()
    const request = new AbortController()
    setLoading(true)
    setError('')
    setLines([])
    setLineIndex(0)
    setQuery('')
    setDetailInfo(item)
    if (!currentSite) {
      setError('此媒体源已移除。')
      setLoading(false)
      return
    }
    void mediaDetailsFull(currentSite, { ...item, id: activeRef.id, site: activeRef.site }, request.signal)
      .then((value) => {
        if (request.signal.aborted) return
        setLines(value.lines)
        if (value.info) setDetailInfo((prev) => ({ ...prev, ...value.info, allSources: prev.allSources }))
      })
      .catch((err: unknown) => {
        if (!request.signal.aborted) setError(err instanceof Error ? err.message : '读取播放线路失败。')
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false)
      })
    return () => request.abort()
  }, [item, activeRef, currentSite, retry])

  const queue = useMemo(() => lines[lineIndex]
    ? episodeQueue(detailInfo, lines, lines[lineIndex], currentSite?.header, headerRules) : [],
    [detailInfo, lines, lineIndex, currentSite, headerRules])
  const term = query.trim().toLowerCase()
  const shown = queue.map((episode, index) => ({ episode, index }))
    .filter(({ episode }) => !term || episode.subtitle?.toLowerCase().includes(term))
  if (reversed) shown.reverse()
  const score = parseScore(detailInfo.score)

  return (
    <div className="overlay" onClick={(e) => { if (e.currentTarget === e.target) close() }}>
      <section className="modal" role="dialog" aria-modal="true" aria-label={item.title}>
        <div className="player-head">
          {detailInfo.poster && <img key={detailInfo.poster} className="detail-poster" src={detailInfo.poster} alt="" referrerPolicy="no-referrer" onError={(event) => { event.currentTarget.hidden = true }} />}
          <div>
            <h2>{detailInfo.title}</h2>
            <p>
              {[
                score !== null ? `★ ${score.toFixed(1)}` : '',
                detailInfo.year,
                detailInfo.area,
                detailInfo.lang,
                detailInfo.vodClass || detailInfo.typeName,
                detailInfo.note
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
          <button type="button" ref={closeButton} onClick={close}>返回</button>
        </div>

        <div className="detail-actions">
          <button className="star" onClick={star} aria-pressed={starred}>
            <Icon name="star" size={16} /> {starred ? '取消收藏' : '收藏'}
          </button>
          {sourceRefs.length > 1 && (
            <div className="chip-group" aria-label="切换片源">
              {sourceRefs.map((ref, idx) => (
                <button
                  key={`${ref.site}-${ref.id}`}
                  type="button"
                  className={`chip${idx === activeRefIndex ? ' active' : ''}`}
                  onClick={() => setActiveRefIndex(idx)}
                >
                  {ref.siteName || `片源 ${idx + 1}`}
                </button>
              ))}
            </div>
          )}
        </div>

        {(detailInfo.director || detailInfo.actor || detailInfo.content) && (
          <div className="detail-meta">
            {detailInfo.director && <p><small>导演：</small>{detailInfo.director}</p>}
            {detailInfo.actor && <p><small>主演：</small>{detailInfo.actor}</p>}
            {detailInfo.content && <p className="muted">{detailInfo.content}</p>}
          </div>
        )}

        {error && <div className="alert" role="alert">{error} <button onClick={() => setRetry(retry + 1)}>重试</button></div>}
        {loading && <p className="muted" role="status">正在读取播放线路…</p>}
        {!loading && !error && !lines.length && <p className="muted">没有可用的媒体播放直链，可尝试切换上方其它片源。</p>}
        {queue.length > 0 && (
          <section className="episodes">
            <header className="episode-head">
              <h3>选集 · {queue.length} 集</h3>
              {queue.length > 1 && (
                <button className="link-btn" aria-pressed={reversed} onClick={() => setReversed(!reversed)}>
                  {reversed ? '切换正序' : '切换倒序'}
                </button>
              )}
            </header>
            {lines.length > 1 && (
              <div className="chip-group" aria-label="播放线路">
                {lines.map((line, index) => (
                  <button key={index} className="chip" aria-pressed={lineIndex === index}
                    onClick={() => { setLineIndex(index); setQuery('') }}>
                    {line.name} · {line.episodes.length}
                  </button>
                ))}
              </div>
            )}
            {queue.length > 12 && (
              <input type="search" placeholder="输入集数或名称" aria-label="查找剧集" value={query} onChange={(event) => setQuery(event.target.value)} />
            )}
            <div className="episode-buttons">
              {shown.map(({ episode, index }) => (
                <button key={episode.key} onPointerEnter={() => warmHls(episode.url)} onFocus={() => warmHls(episode.url)}
                  onClick={() => play(episode, queue, index)}>
                  {episode.subtitle}
                </button>
              ))}
              {!shown.length && <p className="muted">没有匹配的剧集。</p>}
            </div>
          </section>
        )}
      </section>
    </div>
  )
}
