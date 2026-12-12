import { useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'
import { getBufferedAheadSeconds, resolvePreloadProfile } from '../src/shared/preload'
import { hlsBufferLimits, isHls, watchFirstFrame } from '../src/shared/playback'
import type { PreloadMode } from '../src/shared/types'
import type { ActiveMedia } from './media'
import { position, savePosition } from './storage'

type PlaybackState = 'loading' | 'playing' | 'paused' | 'waiting' | 'blocked' | 'error'

interface Options {
  current: ActiveMedia
  next?: ActiveMedia
  url: string
  lineIndex: number
  lineCount: number
  speed: number
  mode: PreloadMode
  onRecord?: (item: ActiveMedia) => void
  onNext: () => void
  onFallback: () => void
}

export function warmHls(url: string) {
  if (!window.TVBoxNative && isHls(url) && !document.createElement('video').canPlayType('application/vnd.apple.mpegurl')) {
    void import('../src/shared/hlsEngine').catch(() => undefined)
  }
}

/** 只有切集、换线或明确重试才创建新会话。控制栏与节目表更新不会触发媒体重载。 */
export function usePlayback(options: Options) {
  const { current, url, lineIndex, lineCount, mode, speed } = options
  const latest = useRef(options)
  latest.current = options
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const [retrySeq, setRetrySeq] = useState(0)
  const [state, setState] = useState<PlaybackState>('loading')
  const [error, setError] = useState('')
  const [buffered, setBuffered] = useState(0)

  useEffect(() => {
    if (videoRef.current && !current.live) videoRef.current.playbackRate = speed
  }, [speed, current.live])

  useEffect(() => {
    if (hlsRef.current && !current.live) Object.assign(hlsRef.current.config, hlsBufferLimits(mode))
  }, [mode, current.live])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const abort = new AbortController()
    const { signal } = abort
    const live = Boolean(current.live)
    const saved = position(current)
    let lastSave = saved
    let ready = false
    let primed = false
    let failed = false
    let lastBuffer = -1
    setError('')
    setBuffered(0)
    setState('loading')

    const cancelWatch = watchFirstFrame(video, live, () => fail('连接超时，请重试或切换线路。'))
    function fail(reason: string) {
      if (signal.aborted || failed) return
      failed = true
      cancelWatch()
      if (lineIndex + 1 < lineCount) {
        latest.current.onFallback()
      } else {
        setState('error')
        setError(reason)
      }
    }
    const onError = () => fail(live ? '当前频道暂时无法播放，可切换频道。' : '视频加载失败，请重试或切换线路。')
    const play = () => {
      void video.play().catch((err: unknown) => {
        if (signal.aborted || failed) return
        if (err instanceof DOMException && err.name === 'NotAllowedError') {
          cancelWatch()
          setState('blocked')
        } else if (!(err instanceof DOMException && err.name === 'AbortError')) onError()
      })
    }
    const save = (force = false) => {
      if (!ready || live || !Number.isFinite(video.duration) || !Number.isFinite(video.currentTime)) return
      if (!force && Math.abs(lastSave - video.currentTime) < 5) return
      lastSave = video.ended ? 0 : video.currentTime
      savePosition(current, lastSave)
    }
    const refreshBuffer = () => {
      if (live) return
      const seconds = Math.floor(getBufferedAheadSeconds(video))
      if (seconds !== lastBuffer) {
        lastBuffer = seconds
        setBuffered(seconds)
      }
    }

    video.addEventListener('loadedmetadata', () => {
      if (live) return
      if (saved && Number.isFinite(video.duration)) {
        video.currentTime = saved < video.duration - 5 ? saved : 0
      }
      video.playbackRate = latest.current.speed
    }, { signal, once: true })
    video.addEventListener('loadeddata', () => {
      ready = true
      if (!live) latest.current.onRecord?.(current)
      if (video.paused) setState((prev) => prev === 'loading' ? 'paused' : prev)
    }, { signal, once: true })
    video.addEventListener('playing', () => {
      failed = false
      setError('')
      setState('playing')
    }, { signal })
    video.addEventListener('waiting', () => {
      if (ready && !video.paused && !failed) setState('waiting')
    }, { signal })
    video.addEventListener('pause', () => {
      if (!failed && ready) setState('paused')
      save(true)
    }, { signal })
    video.addEventListener('ended', () => {
      save(true)
      if (!live && latest.current.next) latest.current.onNext()
      else setState('paused')
    }, { signal })
    video.addEventListener('error', onError, { signal })
    video.addEventListener('progress', refreshBuffer, { signal })
    video.addEventListener('timeupdate', () => {
      save()
      refreshBuffer()
      const { next, mode } = latest.current
      if (live || primed || !next || !ready || video.paused || !Number.isFinite(video.duration) || video.duration <= 60) return
      const remaining = video.duration - video.currentTime
      if (remaining > resolvePreloadProfile(mode).nextEpisodeWarmupSec || lastBuffer < Math.min(8, remaining)) return
      primed = true
      const nextUrl = next.url.split('|')[0]
      if (/^https?:\/\//i.test(nextUrl) && isHls(nextUrl)) {
        void fetch(nextUrl, { credentials: 'omit', signal }).catch(() => undefined)
      }
    }, { signal })
    window.addEventListener('pagehide', () => save(true), { signal })

    if (isHls(url) && !video.canPlayType('application/vnd.apple.mpegurl')) {
      void import('../src/shared/hlsEngine').then(({ attachHls }) => {
        if (signal.aborted || failed) return
        hlsRef.current = attachHls({
          video, url, live, mode: latest.current.mode, resumeSec: saved, onManifest: play, onFailure: onError
        })
        if (!hlsRef.current) fail('浏览器不支持 HLS 播放。')
      }).catch(() => fail('无法加载 HLS 播放组件。'))
    } else {
      video.src = url
      play()
    }
    return () => {
      cancelWatch()
      abort.abort()
      save(true)
      hlsRef.current?.destroy()
      hlsRef.current = null
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
  }, [current, url, lineIndex, lineCount, retrySeq])

  function toggle() {
    const video = videoRef.current
    if (!video) return
    if (!video.paused) video.pause()
    else void video.play().catch(() => {
      if (videoRef.current === video && video.paused && video.readyState > 0) setState('blocked')
    })
  }

  return { videoRef, state, error, buffered, toggle, retry: () => setRetrySeq((n) => n + 1) }
}
