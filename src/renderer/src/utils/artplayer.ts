import Artplayer from 'artplayer'
import Hls from 'hls.js'
import { toProxyUrl } from '@desktop/native'
import { isHls } from '@/utils/media'

/**
 * Artplayer 构造器（点播播放页与电视直播页共用）。
 * 在 Tauri 2 WebView2 下统一通过本机 Rust 流式代理转发 HTTP(S) 音视频流，
 * 自动注入 Referer / User-Agent / 站点自定义 Header 与 CORS 放行头。
 */

function makeM3u8Loader() {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as Artplayer & { hls?: Hls }
    if (host.hls) {
      host.hls.destroy()
      host.hls = undefined
    }
    if (Hls.isSupported()) {
      const hls = new Hls({
        maxBufferLength: 30,
        manifestLoadingTimeOut: 15000,
        abrEwmaDefaultEstimate: 4_000_000,
        manifestLoadingMaxRetry: 3,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 4
      })
      hls.loadSource(url)
      hls.attachMedia(video)
      host.hls = hls

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (data.levels.length < 2) return
        let best = 0
        let bestScore = (data.levels[0].height ?? 0) * 1e6 + (data.levels[0].bitrate ?? 0)
        for (let i = 1; i < data.levels.length; i++) {
          const score = (data.levels[i].height ?? 0) * 1e6 + (data.levels[i].bitrate ?? 0)
          if (score > bestScore) {
            best = i
            bestScore = score
          }
        }
        if (best > 0) hls.nextLevel = best
      })

      let recovered = 0
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return
        if (recovered < 2) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            recovered++
            hls.startLoad()
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered++
            hls.recoverMediaError()
            return
          }
        }
        art.notice.show = `播放出错：${data.details}`
      })
      art.on('destroy', () => hls.destroy())
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      art.notice.show = '当前环境不支持 HLS 播放'
    }
  }
}

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常没有时长/倍速的意义 */
  live?: boolean
}

export async function prepareArtOptions(opts: ArtOptions): Promise<ArtOptions & { streamUrl: string }> {
  const [streamUrl, poster] = await Promise.all([
    toProxyUrl(opts.url, opts.referer),
    opts.poster ? toProxyUrl(opts.poster, opts.referer) : undefined
  ])
  return { ...opts, streamUrl, poster }
}

export function createArt(el: HTMLDivElement, opts: ArtOptions & { streamUrl: string }): Artplayer {
  const hls = isHls(opts.url)
  return new Artplayer({
    container: el,
    url: opts.streamUrl,
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls ? { type: 'm3u8' as const, customType: { m3u8: makeM3u8Loader() } } : {}),
    autoplay: true,
    volume: 0.8,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    hotkey: Boolean(opts.live),
    playbackRate: !opts.live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#E59A2B',
    lang: 'zh-CN',
    moreVideoAttr: { crossOrigin: 'anonymous' }
  })
}
