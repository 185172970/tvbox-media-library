import { lazy, StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { MediaCard, MediaGrid } from './MediaGrid'
import { DeferredView } from '../src/shared/DeferredView'
import { Welcome } from '../src/shared/Welcome'
import { Icon, type IconName } from '../src/shared/Icon'
import { formatClock } from '../src/shared/mediaMeta'
import { position, useSaved } from './storage'
import {
  clearWebHomeCache, getAverageLatency, httpUrl, importSource, loadHomeSectionsWeb, mediaUrl, readSource, recentSeries
} from './media'
import type { ActiveMedia, Media, Source, WebHomeSection } from './media'
import type { LanPushPayload } from './platform'
import { TEST_SOURCE_CONSENT_VERSION, TEST_SOURCE_ID } from '../src/shared/testSource'
import type { Site } from '../src/shared/types'
import { useRemote } from './remote'
import './style.css'

const Catalog = lazy(() => import('./Catalog').then((m) => ({ default: m.Catalog })))
const Live = lazy(() => import('./Live'))
const Detail = lazy(() => import('./Detail'))
const Player = lazy(() => import('./Player').then((m) => ({ default: m.Player })))
const Sources = lazy(() => import('./Sources').then((m) => ({ default: m.Sources })))

type Page = 'home' | 'catalog' | 'live' | 'library' | 'sources'
const native = window.TVBoxNative
const tvDedicated = Boolean(native?.isTvDedicated?.())
const firstPage: Page = 'home'
export type Play = (media: ActiveMedia, queue?: ActiveMedia[], index?: number, epgUrls?: string[]) => void

const navigation: Array<{ id: Page; label: string; glyph: IconName }> = [
  { id: 'home', label: '首页', glyph: 'home' },
  { id: 'catalog', label: '点播', glyph: 'grid' },
  { id: 'live', label: '直播', glyph: 'live' },
  { id: 'library', label: '收藏', glyph: 'star' },
  { id: 'sources', label: tvDedicated ? '扫码配源' : '来源', glyph: 'layers' }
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
      <div className="empty-icon" aria-hidden="true"><Icon name="play" size={29} /></div>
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
  const latest = useMemo(() => recentSeries(recent).slice(0, 6), [recent])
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
      {!sources.length ? (
        <Welcome
          playDemo={native?.playDemo ? () => native.playDemo?.() : undefined}
          addSource={
            <button className="primary" onClick={() => navigate('sources')}>
              <Icon name="plus" /> {tv && native?.getLanPushInfo ? '手机扫码配源' : '添加媒体源'}
            </button>
          }
        />
      ) : tv ? (
        <section className="tv-shortcut-grid" aria-label="电视快捷入口">
          <button className="tv-tile tile-live" onClick={() => navigate('live')}>
            <span className="tile-icon" aria-hidden="true"><Icon name="live" size={28} /></span>
            <strong>看电视直播</strong>
            <small>{liveCount} 个订阅 · 上下切台 / 节目表</small>
          </button>
          <button className="tv-tile tile-vod" onClick={() => navigate('catalog')}>
            <span className="tile-icon" aria-hidden="true"><Icon name="grid" size={28} /></span>
            <strong>点播与搜片</strong>
            <small>{sites.length} 个可用源 · 多维筛选</small>
          </button>
          <button className="tv-tile tile-qr" onClick={() => navigate('sources')}>
            <span className="tile-icon" aria-hidden="true"><Icon name="layers" size={28} /></span>
            <strong>{native?.getLanPushInfo ? '手机扫码配源' : '管理来源'}</strong>
            <small>{native?.getLanPushInfo ? '手机推送订阅或搜索词' : '导入 JSON / M3U / TXT'}</small>
          </button>
          <button className="tv-tile" onClick={() => navigate('library')}>
            <span className="tile-icon" aria-hidden="true"><Icon name="star" size={28} /></span>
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
            <span className="tile-icon" aria-hidden="true"><Icon name="refresh" size={28} /></span>
            <strong>{refreshing ? '正在刷新…' : '刷新推荐'}</strong>
            <small>{latency.avg ? `平均响应 ${latency.avg}ms` : '获取最新片单'}</small>
          </button>
        </section>
      ) : (
        <section className="hero-panel">
          <div className="home-heading">
            <h1>{sites.length ? '今天想看什么？' : hasLive ? '电视直播' : '我的媒体库'}</h1>
            <small>{enabledSources.length} 个配置已启用 · {searchableCount} 个可搜站点 · {liveCount} 个直播订阅</small>
          </div>
          {sites.length > 0 && (
            <form className="search-bar home-search" onSubmit={submitSearch}>
              <label className="sr-only" htmlFor="home-search">搜索影片</label>
              <input
                id="home-search" type="search" value={quickQuery} placeholder="搜索片名、演员或关键词"
                onChange={(e) => setQuickQuery(e.target.value)}
              />
              <button type="submit" className="primary"><Icon name="search" /> 搜片</button>
            </form>
          )}
          <div className="home-actions" aria-label="常用操作">
            {sites.length > 0 && <button onClick={() => navigate('catalog')}><Icon name="grid" /> 分类浏览</button>}
            {hasLive && <button onClick={() => navigate('live')}><Icon name="live" /> 看直播</button>}
            <button onClick={() => navigate('sources')}><Icon name="layers" /> 管理来源</button>
            {sites.length > 0 && (
              <button disabled={refreshing} onClick={() => {
                clearWebHomeCache()
                setReloadSeq((n) => n + 1)
              }}>
                <Icon name="refresh" /> {refreshing ? '刷新中…' : '刷新推荐'}
              </button>
            )}
            {native?.playDemo && <button onClick={() => native.playDemo?.()}>试播短片</button>}
          </div>
        </section>
      )}

      {latest.length > 0 && <ContinueWatching items={latest} play={play} more={() => navigate('library')} />}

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

    </>
  )
}

function ContinueWatching({ items, play, more }: { items: ActiveMedia[]; play: Play; more?: () => void }) {
  return (
    <section className="collection">
      <div className="section-head">
        <h2>{more ? '继续观看' : '观看记录'}</h2>
        {more && <button type="button" className="link-btn" onClick={more}>全部记录 →</button>}
      </div>
      <div className="channel-grid">
        {items.map((item) => {
          const saved = position(item)
          return (
            <button className="channel" key={item.key} onClick={() => play(item)}>
              <span><Icon name="play" /></span>
              <span>
                <strong>{item.title}</strong>
                <small>{[item.subtitle, saved > 0 ? `已看 ${formatClock(saved)}` : '继续播放'].filter(Boolean).join(' · ')}</small>
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

function normalizedSites(sources: Source[]) {
  return sources.flatMap((source) => source.sites)
}

function App() {
  const [page, setPage] = useState<Page>(firstPage)
  const [catalogVisited, setCatalogVisited] = useState(false)
  const [quickSearch, setQuickSearch] = useState<{ keyword: string; seq: number }>({ keyword: '', seq: 0 })
  const [storedSources, saveSources] = useSaved<Source[]>('tvbox:sources', [])
  const sources = useMemo(() => storedSources.map((source) => (
    source.id === TEST_SOURCE_ID && source.bundledVersion !== TEST_SOURCE_CONSENT_VERSION && source.enabled !== false
      ? { ...source, enabled: false }
      : source
  )), [storedSources])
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

  // 暂停旧版本自动启用的测试源，待用户确认后才访问其地址。
  useEffect(() => {
    if (sources.every((source, index) => source === storedSources[index])) return
    try {
      saveSources(sources)
    } catch {
      // ignore storage errors
    }
  }, [sources, storedSources, saveSources])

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
  const playOpener = useRef<HTMLElement | null>(null)
  // 只保留本次打开的最后一份选集列表，继续观看时可直接连播，避免重复请求或持久化大量地址。
  const lastQueue = useRef<ActiveMedia[]>([])
  useRemote(tv)

  useEffect(() => { lastQueue.current = [] }, [enabledSources])

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [page])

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
    requestAnimationFrame(() => playOpener.current?.focus())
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
      if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return
      if (event.key === 'Escape' && !playing && close()) event.preventDefault()
      if (playing || detail || event.altKey || event.target instanceof HTMLTextAreaElement) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k'
        || event.key === '/' && !(event.target instanceof HTMLInputElement)) {
        const field = document.getElementById(page === 'live' ? 'channel-search' : page === 'catalog' ? 'search' : 'home-search')
        if (field instanceof HTMLInputElement && field.getClientRects().length) {
          event.preventDefault()
          field.focus()
          field.select()
        }
      }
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
            const url = httpUrl(payload.url.trim())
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
            const existing = cur.find((s) => s.id !== TEST_SOURCE_ID && !s.origin && s.name === label)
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

  function play(media: ActiveMedia, supplied?: ActiveMedia[], index = 0, epgUrls: string[] = []) {
    if (!mediaUrl(media.url)) return
    let queue = supplied ?? [media]
    if (!media.live && !supplied) {
      const match = lastQueue.current.findIndex((item) => item.key === media.key && item.url === media.url)
      if (match >= 0) {
        queue = lastQueue.current
        index = match
      }
    } else if (!media.live) {
      lastQueue.current = queue
    }
    if (native?.playQueueWithEpg) {
      native.playQueueWithEpg(JSON.stringify(queue), index, JSON.stringify(epgUrls))
      return
    }
    if (native?.playQueue) {
      native.playQueue(JSON.stringify(queue), index)
      return
    }
    if (native) {
      record(media)
      native.play(media.key, media.url, [media.title, media.subtitle].filter(Boolean).join(' · '), Boolean(media.live))
      return
    }
    playOpener.current = document.activeElement as HTMLElement
    setPlaying({ media, queue, index, epgUrls })
  }

  const hasLive = enabledSources.some((source) => source.playlists.length > 0 || source.channels.length > 0)

  return (
    <div className={tv ? 'app television' : 'app'}>
      <div inert={Boolean(detail || playing)}>
        <header className="top">
          <div className="top-inner">
            <div className="brand">
              <span className="brand-mark"><Icon name="monitor" size={22} strokeWidth={2} /></span>
              <strong>TVBox <span>{tvDedicated ? 'TV' : '媒体库'}</span></strong>
            </div>
            <nav aria-label="主导航">
              {navigation.map(({ id, label, glyph }) => (
                <button
                  key={id}
                  aria-current={page === id ? 'page' : undefined}
                  onClick={() => navigate(id)}
                >
                  <Icon name={glyph} size={19} />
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
                <Icon name={tv ? 'close' : 'live'} size={16} /> {tv ? '退出电视模式' : '电视模式'}
              </button>
            )}
          </div>
        </header>
        <main>
          {(page !== 'home' || (tv && sources.length > 0)) && (
            <div className="page-head"><h1>{navigation.find((tab) => tab.id === page)?.label}</h1></div>
          )}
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
          <DeferredView label="媒体库" resetKey={page}>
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
                {!recent.length && !favorites.length && (
                  <Empty title="还没有收藏或观看记录">
                    <p>在影片详情页点收藏，观看后可从这里继续播放。</p>
                    <button className="primary" onClick={() => navigate(sites.length ? 'catalog' : 'sources')}>
                      {sites.length ? '浏览片库' : '添加媒体源'}
                    </button>
                  </Empty>
                )}
              </>
            )}
            {page === 'sources' && <Sources sources={sources} save={saveSources} tv={tv} lanNotice={lanNotice} />}
          </DeferredView>
        </main>
      </div>
      {detail && (
        <div inert={Boolean(playing)} hidden={Boolean(playing)}>
          <DeferredView label="影片详情" onClose={closeDetail}>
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
          </DeferredView>
        </div>
      )}
      {playing && (
        <DeferredView label="播放器" onClose={closePlayer}>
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
        </DeferredView>
      )}
    </div>
  )
}

if ('serviceWorker' in navigator && import.meta.env.PROD && !window.TVBoxNative) {
  void navigator.serviceWorker.register('./sw.js').catch(() => {})
}

const element = document.getElementById('root')
if (element) createRoot(element).render(<StrictMode><App /></StrictMode>)
