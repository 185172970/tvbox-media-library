import type { HlsConfig } from 'hls.js'
import { resolvePreloadProfile } from './preload'
import type { PreloadMode } from './types'

/** 兼容无文件后缀的 HLS 路由，同时避开 /hls/ 目录下的普通媒体文件。 */
export function isHls(url: string): boolean {
  const [address] = url.split('|', 1)
  const [path] = address.split(/[?#]/, 1)
  return /\.m3u8$/i.test(path) || /[?&]type=m3u8(?:[&#]|$)/i.test(address) ||
    (/\/hls\//i.test(path) && !/\.(mp4|flv|ts|mkv|webm|mov|m4v|mp3|m4a)$/i.test(path))
}

export function hlsBufferLimits(mode?: PreloadMode) {
  const profile = resolvePreloadProfile(mode)
  return {
    maxBufferLength: profile.hlsMaxBufferLength,
    maxMaxBufferLength: profile.hlsMaxMaxBufferLength,
    maxBufferSize: profile.hlsMaxBufferSize,
    backBufferLength: profile.hlsBackBufferLength
  }
}

export function hlsConfig(live: boolean, mode?: PreloadMode, resumeSec = 0): Partial<HlsConfig> {
  const manifestTimeout = live ? 6000 : 9000
  const base = {
    enableWorker: true,
    lowLatencyMode: false,
    maxBufferHole: 0.8,
    nudgeOffset: 0.2,
    nudgeMaxRetry: 5,
    // 首个清单失败应尽早换线。分片仍独立重试，避免短暂的网络波动导致跳台。
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: manifestTimeout,
        maxLoadTimeMs: manifestTimeout + 2000,
        timeoutRetry: null,
        errorRetry: { maxNumRetry: 1, retryDelayMs: 350, maxRetryDelayMs: 350 }
      }
    }
  }
  if (live) {
    return {
      ...base,
      maxBufferLength: 20,
      maxMaxBufferLength: 40,
      backBufferLength: 10,
      liveSyncDurationCount: 4,
      liveMaxLatencyDurationCount: 10
    }
  }
  return {
    ...base,
    ...hlsBufferLimits(mode),
    startFragPrefetch: true,
    // 从续播点所在的分片开始下载，不先缓冲片头再 seek。
    startPosition: Number.isFinite(resumeSec) && resumeSec > 0 ? resumeSec : -1,
    abrEwmaDefaultEstimate: 5_000_000
  }
}

/** 等待首帧期间处理无响应的直链和清单。用户暂停、自动播放被拒绝都不代表线路失效。 */
export function watchFirstFrame(video: HTMLVideoElement, live: boolean, onTimeout: () => void) {
  const done = () => {
    clearTimeout(timer)
    video.removeEventListener('loadeddata', done)
    video.removeEventListener('playing', done)
  }
  const timer = setTimeout(() => {
    done()
    if (video.readyState < 2) onTimeout()
  }, live ? 14_000 : 22_000)
  video.addEventListener('loadeddata', done)
  video.addEventListener('playing', done)
  return done
}
