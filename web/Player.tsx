import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { findCurrentProgram } from '../src/shared/epg'
import type { EpgProgram } from '../src/shared/epg'
import {
  PRELOAD_MODE_LIST,
  normalizePreloadMode,
  resolvePreloadProfile
} from '../src/shared/preload'
import type { PreloadMode } from '../src/shared/types'
import { usePlayback } from './usePlayback'
import { loadChannelEpg } from './media'
import type { ActiveMedia } from './media'

const PRELOAD_STORAGE_KEY = 'tvbox:preloadMode'
const PRELOAD_MODES = PRELOAD_MODE_LIST.map((item) => item.mode)

function readStoredPreloadMode(): PreloadMode {
  try {
    return normalizePreloadMode(localStorage.getItem(PRELOAD_STORAGE_KEY))
  } catch {
    return 'balanced'
  }
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2]
const EMPTY_EPG: string[] = []

export function Player({
  media,
  queue = [media],
  initialIndex = 0,
  epgUrls = EMPTY_EPG,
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
  const [preloadMode, setPreloadMode] = useState<PreloadMode>(() => readStoredPreloadMode())
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [osdVisible, setOsdVisible] = useState(true)
  const [digits, setDigits] = useState('')
  const [epg, setEpg] = useState<EpgProgram[]>([])
  const [epgLoading, setEpgLoading] = useState(false)
  const [drawerGroup, setDrawerGroup] = useState('')
  const [previewChannel, setPreviewChannel] = useState<ActiveMedia | null>(null)
  const [previewEpg, setPreviewEpg] = useState<EpgProgram[]>([])

  const drawerRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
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
      flashOsd()
    },
    [list.length, current.live, flashOsd]
  )

  const switchLine = useCallback(
    (delta: number) => {
      if (allUrls.length <= 1) return
      setLineIndex((prev) => (prev + delta + allUrls.length) % allUrls.length)
      flashOsd()
    },
    [allUrls.length, flashOsd]
  )

  // 加载当前频道 EPG
  useEffect(() => {
    if (!current.live || !epgUrls.length) {
      setEpg([])
      setEpgLoading(false)
      return
    }
    const ctrl = new AbortController()
    setEpg([])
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
    setPreviewEpg([])
    const timer = setTimeout(() => {
      void loadChannelEpg(epgUrls, target, ctrl.signal).then((programs) => {
        if (!ctrl.signal.aborted) setPreviewEpg(programs)
      })
    }, 200)
    return () => { clearTimeout(timer); ctrl.abort() }
  }, [drawerOpen, previewChannel, current, epg, epgUrls])

  const { videoRef, state, error, buffered: bufferedAheadSec, toggle, retry } = usePlayback({
    current, url: activeUrl, lineIndex, lineCount: allUrls.length, speed, mode: preloadMode,
    next: list[index + 1], onRecord,
    onNext: () => switchTo(index + 1),
    onFallback: () => setLineIndex(lineIndex + 1)
  })
  const paused = state === 'paused' || state === 'blocked'
  useEffect(() => {
    flashOsd()
    stageRef.current?.focus()
  }, [index, lineIndex, flashOsd])

  useEffect(() => {
    if (drawerOpen) {
      const drawer = drawerRef.current
      const selected = drawer?.querySelector<HTMLElement>('.drawer-channels .is-active, .drawer-episodes .is-active')
      ;(selected ?? drawer?.querySelector('button'))?.focus()
    } else {
      stageRef.current?.focus()
    }
  }, [drawerOpen])

  function seek(seconds: number) {
    const video = videoRef.current
    if (video && Number.isFinite(video.duration)) {
      video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + seconds))
    }
  }

  // TVBox 风格键盘 / 遥控器快捷键
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (drawerOpen) setDrawerOpen(false)
        else close()
        return
      }
      if (drawerOpen || event.target instanceof HTMLButtonElement || event.target instanceof HTMLInputElement) return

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
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [drawerOpen, current, index, list.length, groups, close, switchTo, switchLine])

  const epgState = findCurrentProgram(epg)
  const previewEpgState = findCurrentProgram(previewEpg)

  return (
    <div className="overlay player-fullscreen">
      <section className="player-shell" role="dialog" aria-modal="true" aria-label="播放器">
        <div className="player-stage" tabIndex={-1} ref={stageRef} onPointerMove={flashOsd} onClick={() => {
          if (drawerOpen) setDrawerOpen(false)
          else flashOsd()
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
          <div inert={drawerOpen} onFocus={flashOsd} className={`player-topbar${osdVisible || paused || error ? '' : ' is-hidden'}`}>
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
                    setPreloadMode(next)
                    try {
                      localStorage.setItem(PRELOAD_STORAGE_KEY, next)
                    } catch {
                      // ignore
                    }
                  }}
                >
                  {resolvePreloadProfile(preloadMode).shortLabel}缓冲
                </button>
              )}
              {!current.live && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]
                    setSpeed(next)
                  }}
                >
                  {speed}×
                </button>
              )}
              <button type="button" onClick={(e) => { e.stopPropagation(); close() }}>关闭</button>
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
              <div className="tvbox-drawer" ref={drawerRef} onClick={(e) => e.stopPropagation()}>
                <button className="drawer-close" type="button" onClick={() => setDrawerOpen(false)}>收起</button>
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
                            onClick={() => { setDrawerGroup(g.name); setPreviewChannel(g.items[0].item) }}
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

          {tv && !current.live && !drawerOpen && (
            <div className="transport player-tv-bar" onClick={(e) => e.stopPropagation()}>
              <button type="button" onClick={() => seek(-10)}>后退 10 秒</button>
              <button type="button" className="primary" onClick={toggle}>{paused ? '播放' : '暂停'}</button>
              <button type="button" onClick={() => seek(10)}>快进 10 秒</button>
              {index > 0 && <button type="button" onClick={() => switchTo(index - 1)}>上一集</button>}
              {index + 1 < list.length && <button type="button" onClick={() => switchTo(index + 1)}>下一集</button>}
            </div>
          )}

          {!drawerOpen && (state === 'loading' || state === 'waiting') && (
            <div className="player-soft-notice loading" role="status">
              <span className="buffer-spinner" />
              {state === 'loading' ? `正在连接线路 ${lineIndex + 1}…` : '正在缓冲…'}
            </div>
          )}
          {!drawerOpen && (error || state === 'blocked' || (current.live && paused)) && (
            <div className="player-soft-notice" role="status" onClick={(event) => event.stopPropagation()}>
              {error && <span>{error}</span>}
              <button type="button" className="primary" onClick={error ? retry : toggle}>
                {error ? '重新播放' : '点击播放'}
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
