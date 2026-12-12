import Artplayer from 'artplayer'
import type Hls from 'hls.js'
import { hlsBufferLimits, isHls } from '@shared/playback'
import { toProxyUrl } from '@desktop/native'
import type { LiveHealth, PreloadMode } from '@shared/types'

/**
 * Artplayer 构造器（点播播放页与电视直播页共用）。
 * 在 Tauri 2 WebView2 / WKWebView 下统一通过本机 Rust 流式代理转发 HTTP(S) 音视频流，
 * 自动注入 Referer / User-Agent / 站点自定义 Header 与 CORS 放行头，
 * 并为点播开启更大前向缓冲、Worker 解封装与自适应降档。
 */

type ArtWithHls = Artplayer & { hls?: Hls }
type AttachHls = typeof import('@shared/hlsEngine').attachHls

/** 运行中动态更新当前点播播放器的缓冲上限，无需中断正在播的流 */
export function applyArtPreloadMode(art: Artplayer | null | undefined, preloadMode?: PreloadMode): void {
  const host = art as ArtWithHls | null | undefined
  if (!host?.hls) return
  Object.assign(host.hls.config, hlsBufferLimits(preloadMode))
}

function makeM3u8Loader(attachHls: AttachHls, live: boolean, mode?: PreloadMode, resumeSec?: number) {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as ArtWithHls
    host.hls?.destroy()
    const onFailure = (detail: string) => art.emit(live ? 'live:stream-error' : 'vod:stream-error', detail)
    const hls = attachHls({ video, url, live, mode, resumeSec, onFailure })
    if (hls) {
      host.hls = hls
      art.on('destroy', () => {
        if (host.hls === hls) hls.destroy()
      })
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      queueMicrotask(() => onFailure('不支持 HLS 播放'))
    }
  }
}

function playFlv(video: HTMLVideoElement, url: string, art: Artplayer): void {
  let disposed = false
  art.on('destroy', () => { disposed = true })
  void import('mpegts.js').then(({ default: mpegts }) => {
    if (disposed) return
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
  }).catch(() => {
    if (!disposed) art.emit('live:stream-error', 'flv-load-error')
  })
}

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常没有时长/倍速的意义 */
  live?: boolean
  mediaType?: LiveHealth['mediaType']
  /** 点播预加载档位 */
  preloadMode?: PreloadMode
  resumeSec?: number
}

export async function prepareArtOptions(opts: ArtOptions) {
  const hls = opts.mediaType === 'hls' || (!opts.mediaType && isHls(opts.url))
  const [streamUrl, poster, engine] = await Promise.all([
    toProxyUrl(opts.url, opts.referer),
    opts.poster ? toProxyUrl(opts.poster, opts.referer) : undefined,
    hls ? import('@shared/hlsEngine') : undefined
  ])
  return { ...opts, streamUrl, poster, attachHls: engine?.attachHls }
}

export function createArt(el: HTMLDivElement, opts: Awaited<ReturnType<typeof prepareArtOptions>>): Artplayer {
  const flv = opts.mediaType === 'flv' || (!opts.attachHls && !opts.mediaType && /\.flv(?:[?#]|$)/i.test(opts.url))
  const live = Boolean(opts.live)
  return new Artplayer({
    container: el,
    url: opts.streamUrl,
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(opts.attachHls ? {
      type: 'm3u8',
      customType: { m3u8: makeM3u8Loader(opts.attachHls, live, opts.preloadMode, opts.resumeSec) }
    } : {}),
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
