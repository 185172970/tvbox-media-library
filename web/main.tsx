import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { Catalog, MediaCard, MediaGrid } from './Catalog'
import { Player } from './Player'
import { Sources } from './Sources'
import {
  BUNDLED_TEST_SOURCE_ID,
  BUNDLED_TEST_SOURCE_VERSION,
  buildBundledTestSource,
  channelQueue,
  clearWebHomeCache,
  episodeQueue,
  getAverageLatency,
  httpUrl,
  importSource,
  loadChannels,
  loadHomeSectionsWeb,
  mediaDetailsFull,
  mediaUrl,
  readSource,
  siteKey
} from './media'
import type { ActiveMedia, Channel, Media, Source, WebHomeSection } from './media'
import type { LanPushPayload } from './platform'
import { parseScore } from '../src/shared/filterMeta'
import type { HeaderRule, Line, Site } from '../src/shared/types'
import { useRemote } from './remote'
import { useSaved } from './storage'
import './style.css'

type Page = 'home' | 'catalog' | 'live' | 'library' | 'sources'
const native = window.TVBoxNative
const tvDedicated = Boolean(native?.isTvDedicated?.())
const firstPage: Page = 'home'
type Play = (media: ActiveMedia, queue?: ActiveMedia[], index?: number, epgUrls?: string[]) => void

const navigation: Array<{ id: Page; label: string; glyph: string }> = [
  { id: 'home', label: '首页', glyph: '⌂' },
  { id: 'catalog', label: '点播', glyph: '▦' },
  { id: 'live', label: '直播', glyph: '◉' },
  { id: 'library', label: '收藏', glyph: '☆' },
  { id: 'sources', label: tvDedicated ? '扫码配源' : '来源', glyph: '⊕' }
]

function TvClock() {
  const [clock, setClock] = useState(() => {
    const now = new Date()
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  })
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = new Date()
      setClock(`${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`)
    }, 15_000)
    return () => clearInterval(id)
  }, [])
  return <span className="tv-clock" aria-label="当前时间">{clock}</span>
}

function ErrorText({ value }: { value: string }) {
  return value ? <p className="alert" role="status">{value}</p> : null
}

function message(error: unknown) {
  if (error instanceof DOMException && error.name === 'AbortError') return '请求超时。请检查网络后重试。'
  if (error instanceof SyntaxError) return '配置或接口返回的 JSON 格式无效。'
  return error instanceof Error ? error.message : '操作失败。'
}

function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="empty">
      <div className="empty-icon" aria-hidden="true">▷</div>
      <h2>{title}</h2>
      {children}
    </section>
  )
}

function HomePage({
  sources,
  enabledSources,
  sites,
  hasLive,
  recent,
  favorites,
  tv,
  play,
  open,
  navigate,
  onQuickSearch
}: {
  sources: Source[]
  enabledSources: Source[]
  sites: Site[]
  hasLive: boolean
  recent: ActiveMedia[]
  favorites: Media[]
  tv: boolean
  play: Play
  open: (item: Media) => void
  navigate: (next: Page) => void
  onQuickSearch: (keyword: string) => void
}) {
  const [quickQuery, setQuickQuery] = useState('')
  const [sections, setSections] = useState<WebHomeSection[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [reloadSeq, setReloadSeq] = useState(0)

  const liveCount = useMemo(
    () => enabledSources.reduce((sum, s) => sum + s.playlists.length + (s.channels.length ? 1 : 0), 0),
    [enabledSources]
  )
  const searchableCount = useMemo(() => sites.filter((s) => s.searchable).length, [sites])
  const latency = getAverageLatency()

  useEffect(() => {
    if (!sites.length) {
      setSections([])
      return
    }
    const ctrl = new AbortController()
    setRefreshing(true)
    void loadHomeSectionsWeb(enabledSources, sites, {
      force: reloadSeq > 0,
      signal: ctrl.signal,
      onUpdate: (next) => {
        if (!ctrl.signal.aborted) setSections(next)
      }
    }).finally(() => {
      if (!ctrl.signal.aborted) setRefreshing(false)
    })
    return () => ctrl.abort()
  }, [enabledSources, sites, reloadSeq])

  function submitSearch(e: FormEvent) {
    e.preventDefault()
    const kw = quickQuery.trim()
    if (!kw) {
      navigate('catalog')
      return
    }
    onQuickSearch(kw)
  }

  return (
    <>
      {tv ? (
        <section className="tv-shortcut-grid" aria-label="电视快捷入口">
          <button className="tv-tile tile-live" onClick={() => navigate('live')}>
            <span className="tile-icon" aria-hidden="true">◉</span>
            <strong>看电视直播</strong>
            <small>{liveCount} 个订阅 · 上下切台 / 节目表</small>
          </button>
          <button className="tv-tile tile-vod" onClick={() => navigate('catalog')}>
            <span className="tile-icon" aria-hidden="true">▦</span>
            <strong>点播与搜片</strong>
            <small>{sites.length} 个可用源 · 多维筛选</small>
          </button>
          <button className="tv-tile tile-qr" onClick={() => navigate('sources')}>
            <span className="tile-icon" aria-hidden="true">⊞</span>
            <strong>手机扫码配源</strong>
            <small>扫码推送 JSON / 链接 / 搜片</small>
          </button>
          <button className="tv-tile" onClick={() => navigate('library')}>
            <span className="tile-icon" aria-hidden="true">☆</span>
            <strong>收藏与历史</strong>
            <small>{favorites.length} 收藏 · {recent.length} 记录</small>
          </button>
          <button
            className="tv-tile"
            disabled={refreshing}
            onClick={() => {
              clearWebHomeCache()
              setReloadSeq((n) => n + 1)
            }}
          >
            <span className="tile-icon" aria-hidden="true">↻</span>
            <strong>{refreshing ? '正在刷新…' : '刷新推荐'}</strong>
            <small>{latency.avg ? `平均响应 ${latency.avg}ms` : '获取最新片单'}</small>
          </button>
        </section>
      ) : (
        <section className="hero-panel">
          <form className="search-bar home-search" onSubmit={submitSearch}>
            <label className="sr-only" htmlFor="home-search">搜索影片</label>
            <input
              id="home-search"
              type="search"
              value={quickQuery}
              placeholder="快速搜片（聚合并发搜索全部启用源）…"
              onChange={(e) => setQuickQuery(e.target.value)}
            />
            <button type="submit" className="primary">搜片</button>
          </form>

          <div className="home-actions" aria-label="常用操作">
            <button className="primary" onClick={() => navigate(sites.length ? 'catalog' : 'sources')}>
              {sites.length ? '分类浏览' : '添加媒体源'}
            </button>
            {hasLive && <button onClick={() => navigate('live')}>看电视直播</button>}
            <button onClick={() => navigate('sources')}>管理来源 / 扫码</button>
            {sites.length > 0 && (
              <button
                disabled={refreshing}
                onClick={() => {
                  clearWebHomeCache()
                  setReloadSeq((n) => n + 1)
                }}
              >
                {refreshing ? '刷新中…' : '刷新推荐'}
              </button>
            )}
            {native?.playDemo && <button onClick={() => native.playDemo?.()}>试播测试片</button>}
          </div>

          <div className="stat-grid">
            <div className="stat-card">
              <small>配置源</small>
              <strong>{sources.length} <span>启用 {enabledSources.length}</span></strong>
            </div>
            <div className="stat-card">
              <small>可用点播源</small>
              <strong>{sites.length} <span>可搜 {searchableCount}</span></strong>
            </div>
            <div className="stat-card">
              <small>直播订阅</small>
              <strong>{liveCount} <span>支持 EPG</span></strong>
            </div>
            <div className="stat-card">
              <small>平均响应</small>
              <strong>{latency.avg ? `${latency.avg}ms` : '—'} <span>收藏 {favorites.length}</span></strong>
            </div>
          </div>
        </section>
      )}

      {recent.length > 0 && <ContinueWatching items={recent.slice(0, 6)} play={play} />}

      {favorites.length > 0 && (
        <section className="collection">
          <div className="section-head">
            <h2>最近收藏</h2>
            <button type="button" className="link-btn" onClick={() => navigate('library')}>全部收藏 →</button>
          </div>
          <div className="home-rail">
            {favorites.slice(-8).reverse().map((item) => (
              <MediaCard key={item.key} item={item} open={open} />
            ))}
          </div>
        </section>
      )}

      {sections.map((section) => (
        <section className="collection" key={section.key}>
          <div className="section-head">
            <div className="section-title-wrap">
              <h2>{section.title}</h2>
              <small>{section.siteName}</small>
            </div>
            {section.error ? (
              <small className="muted">{section.error}</small>
            ) : (
              <button type="button" className="link-btn" onClick={() => navigate('catalog')}>
                去分类浏览 →
              </button>
            )}
          </div>
          {section.loading && !section.items.length ? (
            <div className="home-rail">
              {Array.from({ length: 6 }, (_, idx) => (
                <div className="media-skeleton" key={idx}>
                  <div className="sk-cover" />
                  <div className="sk-line" />
                  <div className="sk-line short" />
                </div>
              ))}
            </div>
          ) : section.items.length > 0 ? (
            <div className="home-rail">
              {section.items.map((item) => (
                <MediaCard key={item.key} item={item} open={open} />
              ))}
            </div>
          ) : null}
        </section>
      ))}

      {!sources.length && (
        <Empty title="还没有添加媒体源">
          <p>导入 TVBox 配置或一键加载内置公开测试源，即可浏览推荐、点播和直播。</p>
          <button className="primary" onClick={() => navigate('sources')}>前往添加来源</button>
        </Empty>
      )}
    </>
  )
}

function Live({
  sources,
  customEpg,
  saveCustomEpg,
  play
}: {
  sources: Source[]
  customEpg: string
  saveCustomEpg: (val: string) => void
  play: Play
}) {
  const [channels, setChannels] = useState<Channel[]>([])
  const [epgUrls, setEpgUrls] = useState<string[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [group, setGroup] = useState('')
  const [filter, setFilter] = useState('')
  const [epgDraft, setEpgDraft] = useState(customEpg)
  const [showEpgInput, setShowEpgInput] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    void loadChannels(sources, request.signal).then((result) => {
      if (request.signal.aborted) return
      setChannels(result.channels)
      setEpgUrls(result.epgUrls)
      setErrors(result.errors)
      setLoading(false)
    })
    return () => request.abort()
  }, [sources, reload])

  const allEpgUrls = useMemo(() => {
    const list = [...epgUrls]
    const custom = customEpg.trim()
    if (custom && httpUrl(custom.replace(/\{name\}|\{ch\}|\{date\}/gi, 'x')) && !list.includes(custom)) {
      list.unshift(custom)
    }
    return list
  }, [epgUrls, customEpg])

  const queue = useMemo(() => channelQueue(channels), [channels])
  const groups = useMemo(() => {
    const counts = new Map<string, number>()
    for (const ch of queue) counts.set(ch.group, (counts.get(ch.group) ?? 0) + 1)
    return [...counts.entries()].map(([name, count]) => ({ name, count }))
  }, [queue])

  const activeGroup = groups.some((g) => g.name === group) ? group : ''
  const found = useMemo(
    () =>
      queue.filter(
        (channel) =>
          (!activeGroup || channel.group === activeGroup) &&
          channel.title.toLowerCase().includes(filter.trim().toLowerCase())
      ),
    [queue, activeGroup, filter]
  )

  function launchChannel(channel: ActiveMedia) {
    const globalIndex = queue.findIndex((c) => c.key === channel.key)
    play(channel, queue, globalIndex >= 0 ? globalIndex : 0, allEpgUrls)
  }

  return (
    <>
      <div className="search-bar">
        <label className="sr-only" htmlFor="channel-search">搜索频道</label>
        <input
          id="channel-search"
          type="search"
          placeholder="搜索频道名…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        {queue.length > 0 && (
          <button className="primary" onClick={() => launchChannel(found[0] ?? queue[0])}>
            进入全屏直播
          </button>
        )}
        <button onClick={() => setShowEpgInput((v) => !v)}>
          节目表 EPG{allEpgUrls.length ? ` (${allEpgUrls.length})` : ''}
        </button>
        <button onClick={() => setReload(reload + 1)} disabled={loading}>刷新</button>
      </div>

      {showEpgInput && (
        <section className="panel epg-config">
          <strong>自定义节目表（EPG）地址</strong>
          <p className="muted">
            支持 TVBox / DIYP JSON 模板（含 <code>{'{name}'}</code> 和 <code>{'{date}'}</code>）或 XMLTV 地址。
            {epgUrls.length > 0 ? ` 当前订阅已自动解析 ${epgUrls.length} 个 EPG 来源。` : ''}
          </p>
          <div className="search-bar">
            <input
              type="url"
              placeholder="例如 https://epg.112114.xyz/?ch={name}&date={date}"
              value={epgDraft}
              onChange={(e) => setEpgDraft(e.target.value)}
            />
            <button
              className="primary"
              onClick={() => {
                saveCustomEpg(epgDraft.trim())
                setShowEpgInput(false)
              }}
            >
              保存
            </button>
            {customEpg && (
              <button
                onClick={() => {
                  setEpgDraft('')
                  saveCustomEpg('')
                }}
              >
                清除
              </button>
            )}
          </div>
        </section>
      )}

      {groups.length > 0 && (
        <div className="chip-row live-group-bar" aria-label="直播分组">
          <div className="chip-group">
            <button
              type="button"
              className={`chip${!activeGroup ? ' active' : ''}`}
              aria-pressed={!activeGroup}
              onClick={() => setGroup('')}
            >
              全部 <small className="chip-num">{queue.length}</small>
            </button>
            {groups.map((g) => (
              <button
                key={g.name}
                type="button"
                className={`chip${activeGroup === g.name ? ' active' : ''}`}
                aria-pressed={activeGroup === g.name}
                onClick={() => setGroup(activeGroup === g.name ? '' : g.name)}
              >
                {g.name} <small className="chip-num">{g.count}</small>
              </button>
            ))}
          </div>
        </div>
      )}

      {errors.length > 0 && (
        <details className="alert" open={!channels.length}>
          <summary>{errors.length} 个直播列表读取失败</summary>
          <ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>
        </details>
      )}

      {loading && <p className="muted" role="status">正在读取直播列表…</p>}
      {!loading && !found.length && <p className="muted">没有找到频道。</p>}

      <p className="muted live-hint">
        播放时支持：遥控器上下键切台、左右键换线路、确认键打开三栏分组/频道/节目表抽屉、数字键直接选台。
      </p>

      <div className="channel-grid">
        {found.map((channel) => {
          const globalNum = queue.findIndex((c) => c.key === channel.key) + 1
          const count = 1 + (channel.alternatives?.length ?? 0)
          return (
            <button className="channel" key={channel.key} onClick={() => launchChannel(channel)}>
              <span aria-hidden="true">{String(globalNum).padStart(2, '0')}</span>
              <span>
                <strong>{channel.title}</strong>
                <small>
                  {channel.group}
                  {count > 1 ? ` · ${count} 条线路` : ''}
                </small>
              </span>
            </button>
          )
        })}
      </div>
    </>
  )
}

function Detail({
  item,
  sites,
  headerRules,
  close,
  starred,
  star,
  play
}: {
  item: Media
  sites: ReturnType<typeof normalizedSites>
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
        if (!request.signal.aborted) setError(message(err))
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false)
      })
    return () => request.abort()
  }, [item, activeRef, currentSite])

  const score = parseScore(detailInfo.score)

  return (
    <div className="overlay">
      <section className="modal" role="dialog" aria-modal="true" aria-label={item.title}>
        <div className="player-head">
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
          <button ref={closeButton} onClick={close}>返回</button>
        </div>

        <div className="detail-actions">
          <button className="star" onClick={star} aria-pressed={starred}>
            {starred ? '取消收藏' : '收藏'}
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

        <ErrorText value={error} />
        {loading && <p className="muted" role="status">正在读取播放线路…</p>}
        {!loading && !error && !lines.length && <p className="muted">没有可用的媒体播放直链，可尝试切换上方其它片源。</p>}
        {lines.map((line, index) => {
          const queue = episodeQueue(detailInfo, lines, line, currentSite?.header, headerRules)
          return (
            <section className="episodes" key={`${index}-${line.name}`}>
              <h3>{line.name}</h3>
              <div>
                {queue.map((episode, episodeIndex) => (
                  <button key={episodeIndex} onClick={() => play(episode, queue, episodeIndex)}>
                    {episode.subtitle}
                  </button>
                ))}
              </div>
            </section>
          )
        })}
      </section>
    </div>
  )
}

function normalizedSites(sources: Source[]) {
  return sources.flatMap((source) => source.sites)
}

function ContinueWatching({ items, play }: { items: ActiveMedia[]; play: Play }) {
  return (
    <section className="collection">
      <h2>继续观看</h2>
      <div className="channel-grid">
        {items.map((item) => (
          <button className="channel" key={item.key} onClick={() => play(item)}>
            <span aria-hidden="true">▶</span>
            <span>
              <strong>{item.title}</strong>
              {item.subtitle && <small>{item.subtitle}</small>}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

function App() {
  const [page, setPage] = useState<Page>(firstPage)
  const [catalogVisited, setCatalogVisited] = useState(false)
  const [quickSearch, setQuickSearch] = useState<{ keyword: string; seq: number }>({ keyword: '', seq: 0 })
  const [sources, saveSources] = useSaved<Source[]>('tvbox:sources', [])
  const [favorites, saveFavorites] = useSaved<Media[]>('tvbox:favorites', [])
  const [recent, saveRecent] = useSaved<ActiveMedia[]>('tvbox:recent', [])
  const [customEpg, saveCustomEpg] = useSaved<string>('tvbox:customEpg', '')
  const [tvSaved, setTv] = useSaved(
    'tvbox:tv',
    tvDedicated || window.TVBoxNative?.isTelevision() || new URLSearchParams(location.search).get('tv') === '1'
  )
  const tv = tvDedicated || tvSaved
  const [lanNotice, setLanNotice] = useState('')
  const sourcesRef = useRef(sources)
  sourcesRef.current = sources

  // 首次启动自动装入中国大陆优化测试源；如果已有旧版内置测试源，则自动平滑升级为中国大陆优化版（不动用户的自定义源）。
  useEffect(() => {
    try {
      const flagKey = 'tvbox:bundled-seeded-v2'
      const existingBundled = sources.find((s) => s.id === BUNDLED_TEST_SOURCE_ID)
      if (existingBundled && existingBundled.bundledVersion !== BUNDLED_TEST_SOURCE_VERSION) {
        const upgraded = { ...buildBundledTestSource(), enabled: existingBundled.enabled ?? true }
        localStorage.setItem(flagKey, '1')
        saveSources(sources.map((s) => (s.id === BUNDLED_TEST_SOURCE_ID ? upgraded : s)))
      } else if (sources.length === 0 && !localStorage.getItem(flagKey)) {
        const bundled = buildBundledTestSource()
        localStorage.setItem(flagKey, '1')
        saveSources([bundled])
      } else if (sources.length > 0 && !localStorage.getItem(flagKey)) {
        localStorage.setItem(flagKey, '1')
      }
    } catch {
      // ignore storage errors
    }
  }, [sources, saveSources])

  const enabledSources = useMemo(() => sources.filter((source) => source.enabled !== false), [sources])
  const sites = useMemo(() => normalizedSites(enabledSources), [enabledSources])
  const headerRules = useMemo(() => enabledSources.flatMap((source) => source.headers ?? []), [enabledSources])
  const [detail, setDetail] = useState<Media | null>(null)
  const [playing, setPlaying] = useState<{
    media: ActiveMedia
    queue: ActiveMedia[]
    index: number
    epgUrls: string[]
  } | null>(null)
  const [storageNotice, setStorageNotice] = useState('')
  const opener = useRef<HTMLElement | null>(null)
  useRemote(tv)

  function navigate(next: Page) {
    if (next === 'catalog') setCatalogVisited(true)
    setPage(next)
    setStorageNotice('')
  }

  function handleQuickSearch(keyword: string) {
    setQuickSearch((prev) => ({ keyword, seq: prev.seq + 1 }))
    setCatalogVisited(true)
    setPage('catalog')
  }

  const closeDetail = useCallback(() => {
    setDetail(null)
    requestAnimationFrame(() => opener.current?.focus())
  }, [])
  const closePlayer = useCallback(() => {
    setPlaying(null)
    requestAnimationFrame(() => opener.current?.focus())
  }, [])

  useEffect(() => {
    const close = () => {
      if (playing) {
        closePlayer()
        return true
      }
      if (detail) {
        closeDetail()
        return true
      }
      if (page !== firstPage) {
        setPage(firstPage)
        return true
      }
      return false
    }
    window.onTVBoxBack = close
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !playing && close()) event.preventDefault()
    }
    document.addEventListener('keydown', key)
    return () => {
      delete window.onTVBoxBack
      document.removeEventListener('keydown', key)
    }
  }, [playing, detail, page, closeDetail, closePlayer])

  useEffect(() => {
    if (tv && document.activeElement === document.body) {
      document.querySelector<HTMLElement>('nav [aria-current]')?.focus()
    }
  }, [tv])

  function open(item: Media) {
    opener.current = document.activeElement as HTMLElement
    setDetail(item)
  }

  const record = useCallback(
    (media: ActiveMedia) => {
      if (media.live) return
      try {
        saveRecent((history) => [media, ...history.filter((entry) => entry.key !== media.key)].slice(0, 30))
      } catch {
        setStorageNotice('设备存储不可用，播放记录无法保存。')
      }
    },
    [saveRecent]
  )

  useEffect(() => {
    window.onTVBoxPlayback = record
    return () => {
      delete window.onTVBoxPlayback
    }
  }, [record])

  // 接收手机扫码局域网推送（配置 URL / 粘贴 JSON / 本地文件 / EPG / 远程搜片）
  useEffect(() => {
    window.onTVBoxLanPush = (payload: LanPushPayload) => {
      void (async () => {
        try {
          if (payload.action === 'search' && payload.keyword?.trim()) {
            const kw = payload.keyword.trim()
            setLanNotice(`收到手机推送搜片：「${kw}」`)
            setQuickSearch((prev) => ({ keyword: kw, seq: prev.seq + 1 }))
            setCatalogVisited(true)
            setPage('catalog')
            return
          }
          if (payload.action === 'epg' && payload.url?.trim()) {
            saveCustomEpg(payload.url.trim())
            setLanNotice(`已接收手机推送的 EPG 节目表地址：${payload.url.trim()}`)
            return
          }
          if (payload.action === 'url' && payload.url?.trim()) {
            const url = mediaUrl(payload.url.trim())
            if (!url) throw new Error('推送的地址无效')
            setLanNotice(`正在拉取手机推送的订阅：${url}…`)
            const doc = await readSource(url)
            const cur = sourcesRef.current
            const existing = cur.find((s) => s.origin === url)
            const label = payload.name?.trim() || existing?.name || new URL(url).hostname
            const nextSource = importSource(doc.text, label, url, existing, doc.url)
            saveSources(existing ? cur.map((s) => (s.id === existing.id ? nextSource : s)) : [nextSource, ...cur])
            clearWebHomeCache()
            setLanNotice(`手机扫码添加成功：「${nextSource.name}」（${nextSource.sites.length} 个点播源 · ${nextSource.playlists.length} 个直播源）`)
            return
          }
          if (payload.action === 'text' && payload.content?.trim()) {
            const label = payload.name?.trim() || '手机扫码推送配置'
            const cur = sourcesRef.current
            const existing = cur.find((s) => !s.origin && s.name === label)
            const nextSource = importSource(payload.content, label, undefined, existing)
            saveSources(existing ? cur.map((s) => (s.id === existing.id ? nextSource : s)) : [nextSource, ...cur])
            clearWebHomeCache()
            setLanNotice(`手机推送配置已导入：「${nextSource.name}」（${nextSource.sites.length} 个点播源 · ${nextSource.playlists.length + (nextSource.channels.length ? 1 : 0)} 个直播源）`)
          }
        } catch (err) {
          setStorageNotice(`手机推送处理失败：${message(err)}`)
        }
      })()
    }
    return () => {
      delete window.onTVBoxLanPush
    }
  }, [saveSources, saveCustomEpg])

  function play(media: ActiveMedia, queue = [media], index = 0, epgUrls: string[] = []) {
    if (!mediaUrl(media.url)) return
    if (native?.playQueueWithEpg) {
      native.playQueueWithEpg(JSON.stringify(queue), index, JSON.stringify(epgUrls))
      return
    }
    if (native?.playQueue) {
      native.playQueue(JSON.stringify(queue), index)
      return
    }
    record(media)
    if (native) {
      native.play(media.key, media.url, [media.title, media.subtitle].filter(Boolean).join(' · '), Boolean(media.live))
      return
    }
    if (!detail) opener.current = document.activeElement as HTMLElement
    setDetail(null)
    setPlaying({ media, queue, index, epgUrls })
  }

  const hasLive = enabledSources.some((source) => source.playlists.length > 0 || source.channels.length > 0)

  return (
    <div className={tv ? 'app television' : 'app'}>
      <div inert={Boolean(detail || playing)}>
        <header className="top">
          <div className="top-inner">
            <div className="brand">
              <img src="./icon-192.png" alt="" />
              <strong>{tvDedicated ? '我的媒体库 TV' : '我的媒体库'}</strong>
            </div>
            <nav aria-label="主导航">
              {navigation.map(({ id, label, glyph }) => (
                <button
                  key={id}
                  aria-current={page === id ? 'page' : undefined}
                  onClick={() => navigate(id)}
                >
                  <span aria-hidden="true">{glyph}</span>
                  {label}
                </button>
              ))}
            </nav>
            {tv && <TvClock />}
            {!tvDedicated && (
              <button
                className="mode"
                onClick={() => {
                  try {
                    setTv(!tvSaved)
                  } catch {
                    setStorageNotice('设备存储不可用。无法保存显示模式。')
                  }
                }}
              >
                {tv ? '退出电视模式' : '电视模式'}
              </button>
            )}
          </div>
        </header>
        <main>
          <div className="page-head">
            <h1>{navigation.find((tab) => tab.id === page)?.label}</h1>
          </div>
          <ErrorText value={storageNotice} />
          {lanNotice && page !== 'sources' && (
            <p className="success" role="status">{lanNotice}</p>
          )}
          {page === 'home' && (
            <HomePage
              sources={sources}
              enabledSources={enabledSources}
              sites={sites}
              hasLive={hasLive}
              recent={recent}
              favorites={favorites}
              tv={tv}
              play={play}
              open={open}
              navigate={navigate}
              onQuickSearch={handleQuickSearch}
            />
          )}
          {catalogVisited && (
            <section hidden={page !== 'catalog'} aria-label="媒体目录">
              {sites.length ? (
                <Catalog
                  sites={sites}
                  open={open}
                  television={tv}
                  initialSearch={quickSearch.keyword}
                  initialSearchSeq={quickSearch.seq}
                />
              ) : (
                <Empty title="添加媒体源开始浏览">
                  <p>导入你的 TVBox 配置后，可以浏览分类、筛选、搜索并播放媒体。</p>
                  <button className="primary" onClick={() => navigate('sources')}>前往添加来源</button>
                </Empty>
              )}
            </section>
          )}
          {page === 'live' &&
            (hasLive ? (
              <Live
                sources={enabledSources}
                customEpg={customEpg}
                saveCustomEpg={saveCustomEpg}
                play={play}
              />
            ) : (
              <Empty title="还没有直播列表">
                <button className="primary" onClick={() => navigate('sources')}>添加播放列表</button>
              </Empty>
            ))}
          {page === 'library' && (
            <>
              {recent.length > 0 && <ContinueWatching items={recent} play={play} />}
              {favorites.length > 0 && (
                <section className="collection">
                  <h2>已收藏</h2>
                  <MediaGrid items={favorites} open={open} />
                </section>
              )}
              {!recent.length && !favorites.length && <Empty title="暂无收藏或观看记录" />}
            </>
          )}
          {page === 'sources' && <Sources sources={sources} save={saveSources} tv={tv} lanNotice={lanNotice} />}
        </main>
      </div>
      {detail && (
        <Detail
          key={detail.key}
          item={detail}
          sites={sites}
          headerRules={headerRules}
          close={closeDetail}
          play={play}
          starred={favorites.some((item) => item.key === detail.key)}
          star={() => {
            try {
              const found = favorites.some((item) => item.key === detail.key)
              saveFavorites(found ? favorites.filter((item) => item.key !== detail.key) : [...favorites, detail])
            } catch {
              setStorageNotice('设备存储不可用。无法保存收藏。')
            }
          }}
        />
      )}
      {playing && (
        <Player
          key={playing.media.key}
          media={playing.media}
          queue={playing.queue}
          initialIndex={playing.index}
          epgUrls={playing.epgUrls}
          tv={tv}
          close={closePlayer}
          onRecord={record}
        />
      )}
    </div>
  )
}

if ('serviceWorker' in navigator && import.meta.env.PROD && !window.TVBoxNative) {
  void navigator.serviceWorker.register('./sw.js').catch(() => {})
}

const element = document.getElementById('root')
if (element) createRoot(element).render(<StrictMode><App /></StrictMode>)
