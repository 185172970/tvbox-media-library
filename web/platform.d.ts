export interface LanPushInfo {
  running: boolean
  port: number
  url: string
  urls?: string[]
  qr: string
}

export interface LanPushPayload {
  action: 'url' | 'text' | 'epg' | 'search'
  name?: string
  url?: string
  content?: string
  keyword?: string
}

export interface CrossNative {
  isTelevision(): boolean
  isTvDedicated?(): boolean
  usesNativeSourceReader?(): boolean
  supportsDynamicLive?(): boolean
  supportsHttpSources?(): boolean
  getLanPushInfo?(): string
  play(key: string, url: string, title: string, live: boolean): void
  playQueue?(json: string, index: number): void
  playQueueWithEpg?(json: string, index: number, epgJson: string): void
  playDemo?(): void
  saveFile?(name: string, mime: string, text: string): void
}

declare global {
  interface Window {
    TVBoxNative?: CrossNative
    onTVBoxBack?: () => boolean
    onTVBoxPlayback?: (media: import('./media').ActiveMedia) => void
    onTVBoxLanPush?: (payload: LanPushPayload) => void
  }
}
