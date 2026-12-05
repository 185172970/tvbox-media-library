import type { PreloadMode } from './types'

export interface PreloadProfile {
  mode: PreloadMode
  label: string
  shortLabel: string
  description: string
  /** hls.js 点播前向目标缓冲（秒） */
  hlsMaxBufferLength: number
  /** hls.js 点播允许扩展的最大前向缓冲（秒） */
  hlsMaxMaxBufferLength: number
  /** hls.js 点播缓冲体积上限（字节） */
  hlsMaxBufferSize: number
  /** hls.js 点播保留的后向缓冲（秒），回拖不重新下载 */
  hlsBackBufferLength: number
  /** 桌面端本机 Rust 代理向后并发预取的分片数量 */
  proxyPrefetchAhead: number
  /** 桌面端本机 Rust 代理预取并发数 */
  proxyPrefetchConcurrency: number
  /** 桌面端本机 Rust 代理分片 LRU 缓存上限（字节） */
  proxyCacheBytes: number
  /** 距本集结束还剩多少秒时开始预热下一集 */
  nextEpisodeWarmupSec: number
}

export const PRELOAD_PROFILES: Record<PreloadMode, PreloadProfile> = {
  standard: {
    mode: 'standard',
    label: '标准（省流量）',
    shortLabel: '标准',
    description: '缓冲 45 秒，后台预取 2 个分片，适合带宽充足或按流量计费环境',
    hlsMaxBufferLength: 45,
    hlsMaxMaxBufferLength: 120,
    hlsMaxBufferSize: 80 * 1024 * 1024,
    hlsBackBufferLength: 30,
    proxyPrefetchAhead: 2,
    proxyPrefetchConcurrency: 2,
    proxyCacheBytes: 64 * 1024 * 1024,
    nextEpisodeWarmupSec: 45
  },
  balanced: {
    mode: 'balanced',
    label: '均衡预加载（推荐）',
    shortLabel: '均衡',
    description: '缓冲 90 秒，并发预取后续 4 个分片并自动预热下一集，兼顾流畅度与内存占用',
    hlsMaxBufferLength: 90,
    hlsMaxMaxBufferLength: 300,
    hlsMaxBufferSize: 160 * 1024 * 1024,
    hlsBackBufferLength: 60,
    proxyPrefetchAhead: 4,
    proxyPrefetchConcurrency: 3,
    proxyCacheBytes: 128 * 1024 * 1024,
    nextEpisodeWarmupSec: 75
  },
  aggressive: {
    mode: 'aggressive',
    label: '强力预加载（弱网 / 限速源）',
    shortLabel: '强力',
    description: '缓冲 180 秒，4 路并发预取后续 8 个分片，突破单连接限速，暂停时继续攒缓冲',
    hlsMaxBufferLength: 180,
    hlsMaxMaxBufferLength: 600,
    hlsMaxBufferSize: 280 * 1024 * 1024,
    hlsBackBufferLength: 90,
    proxyPrefetchAhead: 8,
    proxyPrefetchConcurrency: 4,
    proxyCacheBytes: 256 * 1024 * 1024,
    nextEpisodeWarmupSec: 120
  }
}

export const PRELOAD_MODE_LIST: PreloadProfile[] = [
  PRELOAD_PROFILES.standard,
  PRELOAD_PROFILES.balanced,
  PRELOAD_PROFILES.aggressive
]

export function normalizePreloadMode(mode?: string | null): PreloadMode {
  if (mode === 'standard' || mode === 'balanced' || mode === 'aggressive') return mode
  return 'balanced'
}

export function resolvePreloadProfile(mode?: string | null): PreloadProfile {
  return PRELOAD_PROFILES[normalizePreloadMode(mode)]
}

/** 计算 HTMLVideoElement 当前播放位置前方已缓冲的秒数 */
export function getBufferedAheadSeconds(video: HTMLVideoElement | null | undefined): number {
  if (!video || !video.buffered || video.buffered.length === 0) return 0
  const now = Number.isFinite(video.currentTime) ? video.currentTime : 0
  for (let i = 0; i < video.buffered.length; i++) {
    const start = video.buffered.start(i)
    const end = video.buffered.end(i)
    if (now >= start - 0.5 && now <= end + 0.5) {
      return Math.max(0, end - now)
    }
  }
  return 0
}
