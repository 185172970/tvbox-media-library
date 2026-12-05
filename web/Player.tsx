import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { findCurrentProgram } from '../src/shared/epg'
import type { EpgProgram } from '../src/shared/epg'
import {
  getBufferedAheadSeconds,
  normalizePreloadMode,
  resolvePreloadProfile
} from '../src/shared/preload'
import type { PreloadMode } from '../src/shared/types'
import { loadChannelEpg } from './media'
import type { ActiveMedia } from './media'

const PRELOAD_STORAGE_KEY = 'tvbox:preloadMode'
const PRELOAD_MODES: PreloadMode[] = ['standard', 'balanced', 'aggressive']

function readStoredPreloadMode(): PreloadMode {
  try {
    return normalizePreloadMode(localStorage.getItem(PRELOAD_STORAGE_KEY))
  } catch {
    return 'balanced'
  }
}

function playbackKey(media: ActiveMedia) {
  return `tvbox:position:${media.key}`
}

export function position(media: ActiveMedia): number {
  if (media.live) return 0
  try {
    const seconds = Number(localStorage.getItem(playbackKey(media)))
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  } catch {
    return 0
  }
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2]

export function Player({
  media,
  queue = [media],
  initialIndex = 0,
  epgUrls = [],
  close,
  tv,
  onRecord
}: {
  media: ActiveMedia
  queue?: ActiveMedia[]
  initialIndex?: number
  epgUrls?: string[]
  close: () => void
  tv: boolean
  onRecord?: (item: ActiveMedia) => void
}) {
  const list = queue.length ? queue : [media]
  const [index, setIndex] = useState(() => Math.max(0, Math.min(list.length - 1, initialIndex)))
  const [lineIndex, setLineIndex] = useState(0)
  const [speed, setSpeed] = useState(1)
  const speedRef = useRef(1)
  const [preloadMode, setPreloadMode] = useState<PreloadMode>(() => readStoredPreloadMode())
  const preloadModeRef = useRef<PreloadMode>(preloadMode)
  const [bufferedAheadSec, setBufferedAheadSec] = useState(0)
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [osdVisible, setOsdVisible] = useState(true)
  const [digits, setDigits] = useState('')
  const [epg, setEpg] = useState<EpgProgram[]>([])
  const [epgLoading, setEpgLoading] = useState(false)
  const [drawerGroup, setDrawerGroup] = useState('')
  const [previewChannel, setPreviewChannel] = useState<ActiveMedia | null>(null)
  const [previewEpg, setPreviewEpg] = useState<EpgProgram[]>([])

  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<import('hls.js').default | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const osdTimerRef = useRef<number | null>(null)
  const digitTimerRef = useRef<number | null>(null)

  const current = list[index] ?? media
  const allUrls = useMemo(
    () => [current.url, ...(current.alternatives ?? [])].filter(Boolean),
    [current]
  )
  const activeUrl = (allUrls[lineIndex] ?? current.url).split('|')[0]

  // 直播分组索引（用于 TVBox 三栏抽屉）
  const groups = useMemo(() => {
    const map = new Map<string, Array<{ item: ActiveMedia; globalIndex: number }>>()
    list.forEach((item, idx) => {
      const g = item.group || '全部频道'
      const arr = map.get(g) ?? []
      arr.push({ item, globalIndex: idx })
      map.set(g, arr)
    })
    return [...map.entries()].map(([name, items]) => ({ name, items }))
  }, [list])

  const activeGroupName = drawerGroup || current.group || groups[0]?.name || ''
  const drawerChannels = useMemo(
    () => groups.find((g) => g.name === activeGroupName)?.items ?? groups[0]?.items ?? [],
    [groups, activeGroupName]
  )

  const flashOsd = useCallback(() => {
    setOsdVisible(true)
    if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current)
    osdTimerRef.current = window.setTimeout(() => setOsdVisible(false), 4000)
  }, [])

  useEffect(() => {
    return () => {
      if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current)
      if (digitTimerRef.current !== null) window.clearTimeout(digitTimerRef.current)
    }
  }, [])

  // 切台 / 切集时重置线路并展示 OSD
  const switchTo = useCallback(
    (nextIndex: number) => {
      if (!list.length) return
      const clamped = current.live
        ? ((nextIndex % list.length) + list.length) % list.length
        : Math.max(0, Math.min(list.length - 1, nextIndex))
      setIndex(clamped)
      setLineIndex(0)
      setError('')
      flashOsd()
    },
    [list.length, current.live, flashOsd]
  )

  const switchLine = useCallback(
    (delta: number) => {
      if (allUrls.length <= 1) return
      setLineIndex((prev) => (prev + delta + allUrls.length) % allUrls.length)
      setError('')
      flashOsd()
    },
    [allUrls.length, flashOsd]
  )

  // 加载当前频道 EPG
  useEffect(() => {
    if (!current.live || !epgUrls.length) {
      setEpg([])
      return
    }
    const ctrl = new AbortController()
    setEpgLoading(true)
    void loadChannelEpg(epgUrls, current, ctrl.signal)
      .then((programs) => {
        if (!ctrl.signal.aborted) setEpg(programs)
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setEpgLoading(false)
      })
    return () => ctrl.abort()
  }, [current, epgUrls])

  // 加载抽屉预览频道 EPG
  useEffect(() => {
    const target = previewChannel ?? current
    if (!drawerOpen || !target.live || !epgUrls.length) return
    if (target.key === current.key) {
      setPreviewEpg(epg)
      return
    }
    const ctrl = new AbortController()
    void loadChannelEpg(epgUrls, target, ctrl.signal).then((programs) => {
      if (!ctrl.signal.aborted) setPreviewEpg(programs)
    })
    return () => ctrl.abort()
  }, [drawerOpen, previewChannel, current, epg, epgUrls])

  // 播放引擎（支持 HLS.js 自动故障恢复 + 自动换备用线路）
  useEffect(() => {
    const video = videoRef.current
    if (!video || !activeUrl) return
    let active = true
    let cleanupHls: (() => void) | undefined
    let networkRetries = 0
    let recoverTimer: number | undefined
    let lastBufferedWhole = -1
    let nextWarmedUp = false
    setError('')
    setBufferedAheadSec(0)
    const saved = position(current)
    const isHls = /\.m3u8(?:$|[?#])|type=m3u8/i.test(activeUrl)

    const fallbackNextLine = (reason: string) => {
      if (!active) return
      if (lineIndex + 1 < allUrls.length) {
        setLineIndex((n) => n + 1)
      } else {
        setError(reason)
      }
    }

    if (isHls && !video.canPlayType('application/vnd.apple.mpegurl')) {
      void import('hls.js')
        .then(({ default: Hls }) => {
          if (!active) return
          if (!Hls.isSupported()) {
            setError('当前设备的浏览器无法播放 HLS。')
            return
          }
          const profile = resolvePreloadProfile(preloadModeRef.current)
          const hls = new Hls(
            current.live
              ? {
                  enableWorker: true,
                  lowLatencyMode: false,
                  maxBufferLength: 20,
                  maxMaxBufferLength: 40,
                  backBufferLength: 10,
                  liveSyncDurationCount: 4,
                  liveMaxLatencyDurationCount: 10,
                  maxBufferHole: 0.8,
                  nudgeOffset: 0.2,
                  nudgeMaxRetry: 5,
                  manifestLoadingTimeOut: 15000,
                  manifestLoadingMaxRetry: 3,
                  fragLoadingTimeOut: 15000,
                  fragLoadingMaxRetry: 4
                }
              : {
                  enableWorker: true,
                  lowLatencyMode: false,
                  startFragPrefetch: true,
                  maxBufferLength: profile.hlsMaxBufferLength,
                  maxMaxBufferLength: profile.hlsMaxMaxBufferLength,
                  maxBufferSize: profile.hlsMaxBufferSize,
                  backBufferLength: profile.hlsBackBufferLength,
                  maxBufferHole: 0.8,
                  nudgeOffset: 0.2,
                  nudgeMaxRetry: 5,
                  abrEwmaDefaultEstimate: 5_000_000,
                  manifestLoadingTimeOut: 15000,
                  manifestLoadingMaxRetry: 4,
                  levelLoadingTimeOut: 15000,
                  levelLoadingMaxRetry: 4,
                  fragLoadingTimeOut: 20000,
                  fragLoadingMaxRetry: 6,
                  fragLoadingRetryDelay: 800
                }
          )
          hlsRef.current = hls
          cleanupHls = () => {
            window.clearTimeout(recoverTimer)
            if (hlsRef.current === hls) hlsRef.current = null
            hls.destroy()
          }
          hls.on(Hls.Events.FRAG_LOADED, () => {
            networkRetries = 0
          })
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
              networkRetries++
              window.clearTimeout(recoverTimer)
              recoverTimer = window.setTimeout(() => hls.startLoad(), 400 * networkRetries)
              return
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && networkRetries < 3) {
              networkRetries++
              hls.recoverMediaError()
              return
            }
            fallbackNextLine(current.live ? '当前频道暂时无法播放，请上下切换频道' : '当前线路暂时无法播放，可切换其他线路')
          })
          hls.loadSource(activeUrl)
          hls.attachMedia(video)
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (active) void video.play().catch(() => {})
          })
        })
        .catch(() => {
          if (active) setError('无法加载 HLS 播放组件。')
        })
    } else {
      video.src = activeUrl
      void video.play().catch(() => {})
    }

    function restore() {
      if (video && saved && Number.isFinite(video.duration) && saved < video.duration - 5) {
        video.currentTime = saved
      }
      if (video) video.playbackRate = current.live ? 1 : speedRef.current
      onRecord?.(current)
    }

    function refreshBuffered() {
      if (!active || !video || current.live) return
      const sec = Math.floor(getBufferedAheadSeconds(video))
      if (sec !== lastBufferedWhole) {
        lastBufferedWhole = sec
        setBufferedAheadSec(sec)
      }
    }

    function maybeWarmupNext() {
      if (nextWarmedUp || current.live || !video || index + 1 >= list.length) return
      if (!Number.isFinite(video.duration) || video.duration <= 60) return
      const remaining = video.duration - video.currentTime
      const warmupLead = resolvePreloadProfile(preloadModeRef.current).nextEpisodeWarmupSec
      if (remaining > warmupLead) return
      nextWarmedUp = true
      const nextItem = list[index + 1]
      const nextUrl = (nextItem?.url ?? '').split('|')[0]
      if (nextUrl && /^https?:\/\//i.test(nextUrl) && /\.m3u8(?:$|[?#])|type=m3u8/i.test(nextUrl)) {
        void fetch(nextUrl, { mode: 'no-cors' }).catch(() => undefined)
      }
    }

    let lastSave = saved
    function record(force = false) {
      if (!video || current.live || !Number.isFinite(video.duration) || !Number.isFinite(video.currentTime)) return
      if (!force && Math.abs(lastSave - video.currentTime) < 5) return
      lastSave = video.currentTime
      try {
        localStorage.setItem(playbackKey(current), String(video.ended ? 0 : lastSave))
      } catch {
        // ignore
      }
    }

    const onTime = () => {
      record()
      refreshBuffered()
      maybeWarmupNext()
    }
    const onProgress = () => refreshBuffered()
    const onPause = () => {
      setPaused(true)
      record(true)
    }
    const onPlay = () => setPaused(false)
    const onEnded = () => {
      setPaused(true)
      record(true)
      if (!current.live && index + 1 < list.length) switchTo(index + 1)
    }
    const onError = () => fallbackNextLine(current.live ? '当前频道暂时无法播放，请上下切换频道' : '当前线路暂时无法播放，可切换其他线路')

    video.addEventListener('loadedmetadata', restore, { once: true })
    video.addEventListener('timeupdate', onTime)
    video.addEventListener('progress', onProgress)
    video.addEventListener('pause', onPause)
    video.addEventListener('ended', onEnded)
    video.addEventListener('play', onPlay)
    video.addEventListener('error', onError)
    return () => {
      active = false
      window.clearTimeout(recoverTimer)
      record(true)
      video.removeEventListener('loadedmetadata', restore)
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('progress', onProgress)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('ended', onEnded)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('error', onError)
      cleanupHls?.()
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
  }, [activeUrl, current, index, lineIndex, allUrls.length, list.length, onRecord, switchTo])

  useEffect(() => {
    flashOsd()
  }, [index, lineIndex, flashOsd])

  function toggle() {
    const video = videoRef.current
    if (!video) return
    if (video.paused) void video.play().catch(() => setError('播放未开始，请重试或切换线路。'))
    else video.pause()
  }

  function seek(seconds: number) {
    const video = videoRef.current
    if (video && Number.isFinite(video.duration)) {
      video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + seconds))
    }
  }

  // TVBox 风格键盘 / 遥控器快捷键
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (drawerOpen) setDrawerOpen(false)
        else close()
        return
      }
      if (drawerOpen) return

      if (current.live && /^[0-9]$/.test(event.key) && list.length > 1) {
        event.preventDefault()
        setDigits((prev) => {
          const next = (prev.length >= 4 ? '' : prev) + event.key
          if (digitTimerRef.current !== null) window.clearTimeout(digitTimerRef.current)
          digitTimerRef.current = window.setTimeout(() => {
            const num = Number(next)
            setDigits('')
            if (num >= 1 && num <= list.length) switchTo(num - 1)
          }, 1200)
          return next
        })
        return
      }

      if (current.live) {
        if (event.key === 'ArrowUp' || event.key === 'PageUp') {
          event.preventDefault()
          switchTo(index - 1)
        } else if (event.key === 'ArrowDown' || event.key === 'PageDown') {
          event.preventDefault()
          switchTo(index + 1)
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault()
          switchLine(-1)
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          switchLine(1)
        } else if (event.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') {
          event.preventDefault()
          setDrawerGroup(current.group || groups[0]?.name || '')
          setPreviewChannel(current)
          setDrawerOpen(true)
        }
      } else {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          seek(-10)
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          seek(10)
        } else if (event.key === ' ') {
          event.preventDefault()
          toggle()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerOpen, current, index, list.length, groups, close, switchTo, switchLine])

  const epgState = useMemo(() => findCurrentProgram(epg), [epg])
  const previewEpgState = useMemo(() => findCurrentProgram(previewEpg), [previewEpg])

  return (
    <div className="overlay player-fullscreen">
      <section className="player-shell" role="dialog" aria-modal="true" aria-label="播放器">
        <div className="player-stage" onClick={() => {
          if (drawerOpen) setDrawerOpen(false)
          else if (current.live) flashOsd()
        }}>
          <video
            ref={videoRef}
            aria-label={current.title}
            controls={!tv && !current.live}
            playsInline
            preload={current.live ? 'metadata' : 'auto'}
          />

          {digits && <div className="digit-badge" aria-live="polite">{digits}</div>}

          {/* 顶部返回与快捷栏 */}
          <div className={`player-topbar${osdVisible || !current.live || error ? '' : ' is-hidden'}`}>
            <div className="player-title-block">
              <strong>
                {current.live ? `${String(index + 1).padStart(2, '0')} · ` : ''}
                {current.title}
              </strong>
              <small>
                {[
                  current.group || current.subtitle,
                  allUrls.length > 1 ? `线路 ${lineIndex + 1}/${allUrls.length}` : '',
                  !current.live && bufferedAheadSec > 0 ? `已缓冲 ${bufferedAheadSec}s` : ''
                ].filter(Boolean).join(' · ')}
              </small>
            </div>
            <div className="player-top-actions">
              {(current.live || list.length > 1) && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setDrawerGroup(current.group || groups[0]?.name || '')
                    setPreviewChannel(current)
                    setDrawerOpen((v) => !v)
                  }}
                >
                  {current.live ? '频道 / 节目表' : '选集'}
                </button>
              )}
              {allUrls.length > 1 && (
                <button type="button" onClick={(e) => { e.stopPropagation(); switchLine(1) }}>
                  切线路 ({lineIndex + 1}/{allUrls.length})
                </button>
              )}
              {!current.live && (
                <button
                  type="button"
                  title={resolvePreloadProfile(preloadMode).description}
                  onClick={(e) => {
                    e.stopPropagation()
                    const next = PRELOAD_MODES[(PRELOAD_MODES.indexOf(preloadMode) + 1) % PRELOAD_MODES.length]
                    preloadModeRef.current = next
                    setPreloadMode(next)
                    try {
                      localStorage.setItem(PRELOAD_STORAGE_KEY, next)
                    } catch {
                      // ignore
                    }
                    const hls = hlsRef.current
                    if (hls) {
                      const profile = resolvePreloadProfile(next)
                      hls.config.maxBufferLength = profile.hlsMaxBufferLength
                      hls.config.maxMaxBufferLength = profile.hlsMaxMaxBufferLength
                      hls.config.maxBufferSize = profile.hlsMaxBufferSize
                      hls.config.backBufferLength = profile.hlsBackBufferLength
                    }
                  }}
                >
                  预加载:{resolvePreloadProfile(preloadMode).shortLabel}
                </button>
              )}
              {!current.live && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]
                    speedRef.current = next
                    setSpeed(next)
                    if (videoRef.current) videoRef.current.playbackRate = next
                  }}
                >
                  {speed}×
                </button>
              )}
              <button type="button" ref={closeRef} onClick={(e) => { e.stopPropagation(); close() }}>关闭</button>
            </div>
          </div>

          {/* TVBox 直播切台 OSD 信息条 */}
          {current.live && osdVisible && !drawerOpen && (
            <div className="live-osd" onClick={(e) => e.stopPropagation()}>
              <div className="live-osd-num">{String(index + 1).padStart(2, '0')}</div>
              <div className="live-osd-body">
                <div className="live-osd-head">
                  <strong>{current.title}</strong>
                  <small>{current.group || '直播'}{allUrls.length > 1 ? ` · 线路 ${lineIndex + 1}/${allUrls.length}` : ''}</small>
                </div>
                {epgState.current ? (
                  <>
                    <div className="live-osd-now">
                      正在播出：{epgState.current.start}-{epgState.current.end} {epgState.current.title}
                    </div>
                    <div className="live-osd-progress">
                      <span style={{ width: `${Math.round(epgState.progress * 100)}%` }} />
                    </div>
                  </>
                ) : (
                  <div className="live-osd-now muted">
                    {epgLoading ? '正在加载今日节目表…' : epgUrls.length ? '暂无当前节目信息' : '未配置 EPG 节目表'}
                  </div>
                )}
                <div className="live-osd-next">
                  {epgState.next
                    ? `即将播出：${epgState.next.start} ${epgState.next.title}`
                    : '↑↓ 切台 · ←→ 换线 · Enter 打开频道与节目表'}
                </div>
              </div>
              <div className="live-osd-controls">
                <button type="button" onClick={() => switchTo(index - 1)}>上一台</button>
                <button type="button" onClick={() => {
                  setDrawerGroup(current.group || groups[0]?.name || '')
                  setPreviewChannel(current)
                  setDrawerOpen(true)
                }}>节目表</button>
                <button type="button" onClick={() => switchTo(index + 1)}>下一台</button>
              </div>
            </div>
          )}

          {/* TVBox 经典三栏直播抽屉 / 点播选集抽屉 */}
          {drawerOpen && (
            <div className="tvbox-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
              <div className="tvbox-drawer" onClick={(e) => e.stopPropagation()}>
                {current.live ? (
                  <>
                    <div className="drawer-col drawer-groups">
                      <h3>分组</h3>
                      <div className="drawer-list">
                        {groups.map((g) => (
                          <button
                            key={g.name}
                            type="button"
                            className={g.name === activeGroupName ? 'is-active' : ''}
                            onClick={() => setDrawerGroup(g.name)}
                          >
                            <span>{g.name}</span>
                            <small>{g.items.length}</small>
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="drawer-col drawer-channels">
                      <h3>频道</h3>
                      <div className="drawer-list">
                        {drawerChannels.map(({ item, globalIndex }) => (
                          <button
                            key={item.key}
                            type="button"
                            className={globalIndex === index ? 'is-active' : ''}
                            onMouseEnter={() => setPreviewChannel(item)}
                            onFocus={() => setPreviewChannel(item)}
                            onClick={() => {
                              switchTo(globalIndex)
                              setDrawerOpen(false)
                            }}
                          >
                            <span>{String(globalIndex + 1).padStart(2, '0')} {item.title}</span>
                            <small>{1 + (item.alternatives?.length ?? 0)} 线</small>
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="drawer-col drawer-epg">
                      <h3>{(previewChannel ?? current).title} · 节目表</h3>
                      <div className="drawer-list">
                        {!epgUrls.length ? (
                          <p className="muted drawer-tip">当前配置未提供 EPG 地址。可在配置 JSON 的 lives[].epg 或 M3U 的 x-tvg-url 中添加。</p>
                        ) : !previewEpg.length ? (
                          <p className="muted drawer-tip">{epgLoading ? '正在加载节目表…' : '暂无该频道今日节目单。'}</p>
                        ) : (
                          previewEpg.map((p, idx) => {
                            const isNow = idx === previewEpgState.index && Boolean(previewEpgState.current)
                            return (
                              <div key={`${p.start}-${idx}`} className={`epg-row${isNow ? ' is-live' : ''}`}>
                                <small>{isNow ? `直播中 · ${p.start}-${p.end}` : `${p.start}${p.end ? `-${p.end}` : ''}`}</small>
                                <strong>{p.title}</strong>
                              </div>
                            )
                          })
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="drawer-col drawer-episodes">
                    <h3>选集（共 {list.length} 集）</h3>
                    <div className="drawer-list">
                      {list.map((ep, idx) => (
                        <button
                          key={ep.key}
                          type="button"
                          className={idx === index ? 'is-active' : ''}
                          onClick={() => {
                            switchTo(idx)
                            setDrawerOpen(false)
                          }}
                        >
                          <span>{ep.subtitle || ep.title}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tv && !current.live && (
            <div className="transport player-tv-bar" onClick={(e) => e.stopPropagation()}>
              <button type="button" onClick={() => seek(-10)}>后退 10 秒</button>
              <button type="button" className="primary" onClick={toggle}>{paused ? '播放' : '暂停'}</button>
              <button type="button" onClick={() => seek(10)}>快进 10 秒</button>
              {index > 0 && <button type="button" onClick={() => switchTo(index - 1)}>上一集</button>}
              {index + 1 < list.length && <button type="button" onClick={() => switchTo(index + 1)}>下一集</button>}
            </div>
          )}

          {error && (
            <div className="player-soft-notice" role="status">
              <span>{error}</span>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
