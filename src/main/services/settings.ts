import type { AppSettings } from '@shared/types'
import { DEFAULT_UA } from './http'
import { readStore, updateStore } from './store'

const NAME = 'settings'

export type SettingsPatch = Omit<Partial<AppSettings>, 'externalPlayer' | 'window' | 'ai'> & {
  externalPlayer?: Partial<AppSettings['externalPlayer']>
  window?: Partial<AppSettings['window']>
  ai?: Partial<AppSettings['ai']>
}

export const DEFAULT_SETTINGS: AppSettings = {
  concurrency: 12,
  timeout: 12,
  userAgent: DEFAULT_UA,
  accent: '#E59A2B',
  density: 'compact',
  sidebarCollapsed: false,
  // 采集站里「XX解说 / 一口气看完」这类二创短片和正片同名同封面，默认挡掉
  filterCommentary: true,
  externalPlayer: { command: '', args: ['{url}'], prefer: ['PotPlayer', 'mpv', 'VLC', 'IINA'] },
  window: { width: 1440, height: 900 },
  // API Key 默认留空：没填之前「AI 总结本集」按钮会提示去设置页填
  ai: { apiKey: '', model: 'deepseek-flash', baseUrl: '' },
  theme: 'dark',
  autoSwitchSource: true,
  skipIntro: 0,
  skipOutro: 0,
  playerVolume: 0.8,
  playerRate: 1,
  searchHistory: []
}

function mergeSettings(current: AppSettings, patch: SettingsPatch): AppSettings {
  return {
    ...current,
    ...patch,
    externalPlayer: { ...current.externalPlayer, ...patch.externalPlayer },
    window: { ...current.window, ...patch.window },
    ai: { ...current.ai, ...patch.ai }
  }
}

export async function getSettings(): Promise<AppSettings> {
  return mergeSettings(DEFAULT_SETTINGS, await readStore<SettingsPatch>(NAME, {}))
}

export async function saveSettings(patch: SettingsPatch): Promise<AppSettings> {
  return updateStore<AppSettings>(NAME, DEFAULT_SETTINGS, (stored) =>
    mergeSettings(mergeSettings(DEFAULT_SETTINGS, stored), patch)
  )
}
