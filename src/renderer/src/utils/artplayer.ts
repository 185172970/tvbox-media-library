import Artplayer from 'artplayer'
import Hls from 'hls.js'
import mpegts from 'mpegts.js'
import type { HlsConfig } from 'hls.js'
import { toProxyUrl } from '@desktop/native'
import { resolvePreloadProfile } from '@shared/preload'
import type { PreloadMode } from '@shared/types'
import { isHls } from '@/utils/media'

/**
 * Artplayer 构造器（点播播放页与电视直播页共用）。
 * 在 Tauri 2 WebView2 / WKWebView 下统一通过本机 Rust 流式代理转发 HTTP(S) 音视频流，
 * 自动注入 Referer / User-Agent / 站点自定义 Header 与 CORS 放行头，
 * 并为点播开启更大前向缓冲、Worker 解封装与自适应降档。
 */

type ArtWithHls = Artplayer & { hls?: Hls }

function buildHlsConfig(live: boolean, preloadMode?: PreloadMode): Partial<HlsConfig> {
  if (live) {
    return {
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
      levelLoadingTimeOut: 15000,
      levelLoadingMaxRetry: 4,
      fragLoadingTimeOut: 15000,
      fragLoadingMaxRetry: 4
    }
  }
  const profile = resolvePreloadProfile(preloadMode)
  return {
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
}

/** 运行中动态更新当前点播播放器的缓冲上限，无需中断正在播的流 */
export function applyArtPreloadMode(art: Artplayer | null | undefined, preloadMode?: PreloadMode): void {
  const host = art as ArtWithHls | null | undefined
  if (!host?.hls) return
  const profile = resolvePreloadProfile(preloadMode)
  host.hls.config.maxBufferLength = profile.hlsMaxBufferLength
  host.hls.config.maxMaxBufferLength = profile.hlsMaxMaxBufferLength
  host.hls.config.maxBufferSize = profile.hlsMaxBufferSize
  host.hls.config.backBufferLength = profile.hlsBackBufferLength
}

function makeM3u8Loader(live: boolean, preloadMode?: PreloadMode) {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as ArtWithHls
    if (host.hls) {
      host.hls.destroy()
      host.hls = undefined
    }
    if (Hls.isSupported()) {
      const hls = new Hls(buildHlsConfig(live, preloadMode))
      hls.loadSource(url)
      hls.attachMedia(video)
      host.hls = hls

      let recovered = 0
      let recoverTimer: number | undefined
      hls.on(Hls.Events.FRAG_LOADED, () => {
        recovered = 0
      })
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return
        if (live && (data.response?.code === 401 || data.response?.code === 403)) {
          hls.stopLoad()
          art.emit('live:stream-error', data.details)
          return
        }
        if (recovered < 3) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            recovered++
            window.clearTimeout(recoverTimer)
            recoverTimer = window.setTimeout(() => hls.startLoad(), 400 * recovered)
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered++
            hls.recoverMediaError()
            return
          }
        }
        art.notice.show = `播放出错：${data.details}`
        if (live) art.emit('live:stream-error', data.details)
      })
      art.on('destroy', () => {
        window.clearTimeout(recoverTimer)
        hls.destroy()
      })
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      art.notice.show = '当前环境不支持 HLS 播放'
    }
  }
}

function playFlv(video: HTMLVideoElement, url: string, art: Artplayer): void {
  if (!mpegts.getFeatureList().mseLivePlayback) {
    art.notice.show = '当前环境不支持 FLV 播放，请使用外部播放器'
    art.emit('live:stream-error', 'flv-unsupported')
    return
  }
  const player = mpegts.createPlayer({ type: 'flv', isLive: true, url }, {
    enableWorker: false, enableStashBuffer: true, stashInitialSize: 128,
    autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 30,
    autoCleanupMinBackwardDuration: 10, liveBufferLatencyChasing: false
  })
  mpegts.LoggingControl.enableAll = false
  player.on(mpegts.Events.ERROR, () => art.emit('live:stream-error', 'flv-error'))
  player.attachMediaElement(video)
  player.load()
  art.on('destroy', () => { player.unload(); player.detachMediaElement(); player.destroy() })
}

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常没有时长/倍速的意义 */
  live?: boolean
  mediaType?: 'hls' | 'flv'
  /** 点播预加载档位 */
  preloadMode?: PreloadMode
}

export async function prepareArtOptions(opts: ArtOptions): Promise<ArtOptions & { streamUrl: string }> {
  const [streamUrl, poster] = await Promise.all([
    toProxyUrl(opts.url, opts.referer),
    opts.poster ? toProxyUrl(opts.poster, opts.referer) : undefined
  ])
  return { ...opts, streamUrl, poster }
}

export function createArt(el: HTMLDivElement, opts: ArtOptions & { streamUrl: string }): Artplayer {
  const hls = opts.mediaType === 'hls' || (!opts.mediaType && isHls(opts.url))
  const flv = opts.mediaType === 'flv' || (!opts.mediaType && /\.flv(?:[?#]|$)/i.test(opts.url))
  const live = Boolean(opts.live)
  return new Artplayer({
    container: el,
    url: opts.streamUrl,
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls ? { type: 'm3u8' as const, customType: { m3u8: makeM3u8Loader(live, opts.preloadMode) } } : {}),
    ...(flv ? { type: 'flv', customType: { flv: playFlv } } : {}),
    autoplay: true,
    volume: 0.8,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    hotkey: live,
    playbackRate: !live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#E59A2B',
    lang: 'zh-CN',
    moreVideoAttr: {
      crossOrigin: 'anonymous',
      preload: live ? 'metadata' : 'auto'
    }
  })
}
