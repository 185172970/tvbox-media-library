import type { AppSettings } from '@shared/types'
import { DEFAULT_UA } from './http'
import { readStore, updateStore } from './store'

const NAME = 'settings'

export type SettingsPatch = Omit<Partial<AppSettings>, 'externalPlayer' | 'window'> & {
  externalPlayer?: Partial<AppSettings['externalPlayer']>
  window?: Partial<AppSettings['window']>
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
  theme: 'dark',
  autoSwitchSource: true,
  skipIntro: 0,
  skipOutro: 0,
  playerVolume: 0.8,
  playerRate: 1,
  preloadMode: 'balanced',
  searchHistory: []
}

function mergeSettings(current: AppSettings, patch: SettingsPatch): AppSettings {
  const { ai: _legacyAi, ...rest } = patch as SettingsPatch & { ai?: unknown }
  return {
    ...current,
    ...rest,
    externalPlayer: { ...current.externalPlayer, ...rest.externalPlayer },
    window: { ...current.window, ...rest.window }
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
