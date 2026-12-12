import Hls from 'hls.js'
import { hlsConfig } from './playback'
import type { PreloadMode } from './types'

interface StreamOptions {
  video: HTMLVideoElement
  url: string
  live: boolean
  mode?: PreloadMode
  resumeSec?: number
  onFailure: (detail: string) => void
  onManifest?: () => void
}

export function attachHls({ video, url, live, mode, resumeSec, onFailure, onManifest }: StreamOptions) {
  if (!Hls.isSupported()) return null
  const hls = new Hls(hlsConfig(live, mode, resumeSec))
  let recoveries = 0
  let failed = false
  hls.on(Hls.Events.MANIFEST_PARSED, () => onManifest?.())
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal || failed) return
    // 网络错误已用完 hls.js 的请求重试额度。清单失败后 startLoad 无法重新取得清单。
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries < 2) {
      recoveries++
      hls.recoverMediaError()
      return
    }
    failed = true
    hls.stopLoad()
    onFailure(data.details)
  })
  hls.loadSource(url)
  hls.attachMedia(video)
  return hls
}
