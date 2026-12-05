import { getCurrentWindow } from '@tauri-apps/api/window'
import type {
  AppInfo,
  AppSettings,
  CategoryBucket,
  CategoryFilter,
  CategoryPage,
  ConfigSource,
  FavoriteItem,
  HistoryGroup,
  HistoryItem,
  HomeSection,
  LibrarySnapshot,
  LiveHealth,
  LiveResult,
  MediaProbeInfo,
  ParseInfo,
  ParseResult,
  ParseTestResult,
  PlayerInfo,
  SearchOptions,
  SearchProgress,
  SearchResponse,
  Site,
  SiteFilterCapability,
  TestResult,
  VodDetail
} from '@shared/types'
import {
  browseCategory,
  cancelBrowse,
  clearCategoryCache,
  getFilterCapabilities,
  listCategories,
  probeFilterCapabilities
} from '@services/category'
import { getVodDetail } from '@services/detail'
import { clearHomeCache, listHomeSections } from '@services/home'
import {
  clearFavorites,
  clearHistory,
  getLibrary,
  recordHistory,
  removeFavorite,
  removeHistoryGroup,
  toggleFavorite
} from '@services/library'
import { clearLiveCache, loadLive } from '@services/live'
import { clearHealth, getHealth, probeLines } from '@services/liveHealth'
import { resolveLiveUrl } from '@services/liveProvider'
import { probeMedia, probeMediaBatch, type MediaProbeOptions } from '@services/mediaProbe'
import {
  addParse,
  listParses,
  removeParse,
  resetParseStats,
  resolvePlayUrl,
  testParse,
  type ResolveOptions
} from '@services/parse'
import { detectPlayers, openInPlayer } from '@services/player'
import { cancelSearch, searchAll } from '@services/search'
import { getSettings, saveSettings, type SettingsPatch } from '@services/settings'
import { getSites, setSiteEnabled, setSitesEnabled, testSite } from '@services/sites'
import {
  addSource,
  enableTestSource,
  hydrate,
  listSources,
  removeSource,
  syncAll,
  syncSource,
  updateSource
} from '@services/sources'
import { flushStore } from '@services/store'
import { resolvePreloadProfile } from '@shared/preload'
import {
  initNativeProxy,
  isTauriRuntime,
  nativeAppInfo,
  nativeOpenExternal,
  nativePickFile,
  nativeSetPrefetchConfig,
  nativeWindowGetTop,
  nativeWindowSetTop,
  prepareDesktopClose
} from './native'

const searchListeners = new Set<(progress: SearchProgress) => void>()

function emitSearchProgress(progress: SearchProgress): void {
  for (const listener of searchListeners) {
    try {
      listener(progress)
    } catch {
      // 单个监听器异常不影响其它订阅方
    }
  }
}

async function syncPrefetchConfig(mode?: AppSettings['preloadMode']): Promise<void> {
  const profile = resolvePreloadProfile(mode)
  await nativeSetPrefetchConfig({
    ahead: profile.proxyPrefetchAhead,
    concurrency: profile.proxyPrefetchConcurrency,
    maxCacheBytes: profile.proxyCacheBytes
  })
}

let bootPromise: Promise<void> | null = null

function ensureBooted(): Promise<void> {
  if (!bootPromise) {
    bootPromise = (async () => {
      await initNativeProxy()
      await hydrate()
      const settings = await getSettings()
      await syncPrefetchConfig(settings.preloadMode)
    })()
  }
  return bootPromise
}

function invalidateDerivedCaches(): void {
  clearLiveCache()
  clearCategoryCache()
  clearHomeCache()
}

export const desktopApi = {
  info: async (): Promise<AppInfo> => {
    await ensureBooted()
    return nativeAppInfo()
  },
  openExternal: (url: string): Promise<void> => nativeOpenExternal(url),
  window: {
    getAlwaysOnTop: (): Promise<boolean> => nativeWindowGetTop(),
    setAlwaysOnTop: (onTop: boolean): Promise<boolean> => nativeWindowSetTop(onTop)
  },

  settings: {
    get: async (): Promise<AppSettings> => {
      await ensureBooted()
      return getSettings()
    },
    set: async (patch: SettingsPatch): Promise<AppSettings> => {
      await ensureBooted()
      const next = await saveSettings(patch)
      if (patch.preloadMode !== undefined) {
        await syncPrefetchConfig(next.preloadMode)
      }
      return next
    }
  },

  sources: {
    list: async (): Promise<ConfigSource[]> => {
      await ensureBooted()
      return listSources()
    },
    add: async (input: { name?: string; url: string; kind?: 'url' | 'file' }): Promise<ConfigSource> => {
      await ensureBooted()
      const result = await addSource(input)
      invalidateDerivedCaches()
      return result
    },
    enableTest: async (): Promise<void> => {
      await ensureBooted()
      await enableTestSource()
      invalidateDerivedCaches()
    },
    update: async (
      id: string,
      patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled'>>
    ): Promise<ConfigSource> => {
      await ensureBooted()
      const result = await updateSource(id, patch)
      invalidateDerivedCaches()
      return result
    },
    remove: async (id: string): Promise<void> => {
      await ensureBooted()
      await removeSource(id)
      invalidateDerivedCaches()
    },
    sync: async (id: string): Promise<ConfigSource> => {
      await ensureBooted()
      const result = await syncSource(id)
      invalidateDerivedCaches()
      return result
    },
    syncAll: async (): Promise<ConfigSource[]> => {
      await ensureBooted()
      const result = await syncAll()
      invalidateDerivedCaches()
      return result
    },
    pickFile: (): Promise<string | null> => nativePickFile()
  },

  sites: {
    list: async (): Promise<Site[]> => {
      await ensureBooted()
      return getSites()
    },
    setEnabled: async (key: string, enabled: boolean): Promise<void> => {
      await ensureBooted()
      await setSiteEnabled(key, enabled)
    },
    setAllEnabled: async (keys: string[], enabled: boolean): Promise<void> => {
      await ensureBooted()
      await setSitesEnabled(keys, enabled)
    },
    test: async (key: string): Promise<TestResult> => {
      await ensureBooted()
      return testSite(key)
    }
  },

  search: {
    run: async (wd: string, options?: SearchOptions): Promise<SearchResponse> => {
      await ensureBooted()
      return searchAll(wd, options ?? {}, (result, done, total) => {
        emitSearchProgress({ wd, done, total, result })
      })
    },
    cancel: async (): Promise<void> => {
      cancelSearch()
    },
    onProgress: (cb: (progress: SearchProgress) => void): (() => void) => {
      searchListeners.add(cb)
      return () => {
        searchListeners.delete(cb)
      }
    }
  },

  detail: {
    get: async (siteKey: string, vodId: string): Promise<VodDetail> => {
      await ensureBooted()
      return getVodDetail(siteKey, vodId)
    }
  },

  category: {
    list: async (): Promise<CategoryBucket[]> => {
      await ensureBooted()
      return listCategories()
    },
    browse: async (
      bucket: string,
      sub = '',
      page = 1,
      filter?: CategoryFilter
    ): Promise<CategoryPage> => {
      await ensureBooted()
      return browseCategory(bucket, sub, page, filter)
    },
    cancel: async (): Promise<void> => {
      cancelBrowse()
    },
    capabilities: async (): Promise<Record<string, SiteFilterCapability>> => {
      await ensureBooted()
      return getFilterCapabilities()
    },
    probeCapabilities: async (
      siteKeys?: string[],
      force = false
    ): Promise<Record<string, SiteFilterCapability>> => {
      await ensureBooted()
      return probeFilterCapabilities(siteKeys, Boolean(force))
    }
  },

  home: {
    sections: async (force = false): Promise<HomeSection[]> => {
      await ensureBooted()
      return listHomeSections(force === true)
    }
  },

  live: {
    resolve: async (url: string, name = '', force = false) => {
      await ensureBooted()
      return resolveLiveUrl(url, name, force)
    },
    load: async (force = false): Promise<LiveResult> => {
      await ensureBooted()
      return loadLive(Boolean(force))
    },
    health: async (): Promise<Record<string, LiveHealth>> => {
      await ensureBooted()
      return getHealth()
    },
    probe: async (
      urls: string[],
      options?: { timeout?: number; force?: boolean }
    ): Promise<Record<string, LiveHealth>> => {
      await ensureBooted()
      return probeLines(Array.isArray(urls) ? urls : [], options ?? {})
    },
    clearHealth: async (): Promise<Record<string, LiveHealth>> => {
      await ensureBooted()
      return clearHealth()
    }
  },

  library: {
    get: async (): Promise<LibrarySnapshot> => {
      await ensureBooted()
      return getLibrary()
    },
    toggleFavorite: async (input: Omit<FavoriteItem, 'addedAt'>): Promise<{ favorited: boolean }> => {
      await ensureBooted()
      return toggleFavorite(input)
    },
    removeFavorite: async (key: string): Promise<void> => {
      await ensureBooted()
      await removeFavorite(key)
    },
    clearFavorites: async (): Promise<void> => {
      await ensureBooted()
      await clearFavorites()
    },
    record: async (input: Omit<HistoryItem, 'updatedAt'>): Promise<HistoryGroup[]> => {
      await ensureBooted()
      return recordHistory(input)
    },
    removeHistory: async (key: string): Promise<void> => {
      await ensureBooted()
      await removeHistoryGroup(key)
    },
    clearHistory: async (): Promise<void> => {
      await ensureBooted()
      await clearHistory()
    }
  },

  player: {
    detect: (): Promise<PlayerInfo[]> => detectPlayers(),
    open: (url: string, title: string): Promise<{ player: string; args: string[] }> =>
      openInPlayer(url, title),
    probe: async (url: string, options?: MediaProbeOptions): Promise<MediaProbeInfo> => {
      await ensureBooted()
      return probeMedia(url, options ?? {})
    },
    probeBatch: async (
      urls: string[],
      options?: MediaProbeOptions
    ): Promise<Record<string, MediaProbeInfo>> => {
      await ensureBooted()
      return probeMediaBatch(Array.isArray(urls) ? urls : [], options ?? {})
    }
  },

  parse: {
    list: async (): Promise<ParseInfo[]> => {
      await ensureBooted()
      return listParses()
    },
    resolve: async (url: string, options?: ResolveOptions): Promise<ParseResult> => {
      await ensureBooted()
      return resolvePlayUrl(url, options ?? {})
    },
    test: async (url: string, target: string): Promise<ParseTestResult> => {
      await ensureBooted()
      return testParse(url, target)
    },
    add: async (input: {
      name?: string
      type?: number
      url: string
      flags?: string[]
    }): Promise<ParseInfo[]> => {
      await ensureBooted()
      return addParse(input)
    },
    remove: async (url: string): Promise<ParseInfo[]> => {
      await ensureBooted()
      return removeParse(url)
    },
    resetStats: async (): Promise<ParseInfo[]> => {
      await ensureBooted()
      return resetParseStats()
    }
  }
}

export type DesktopApi = typeof desktopApi

export function installDesktopApi(): void {
  if (typeof window === 'undefined') return
  ;(window as unknown as { api: DesktopApi }).api = desktopApi
  if (isTauriRuntime()) {
    const desktop = getCurrentWindow()
    let closing = false
    void desktop.onCloseRequested(async (event) => {
      event.preventDefault()
      if (closing) return
      closing = true
      try {
        await prepareDesktopClose()
        await flushStore()
        await desktop.destroy()
      } catch (err) {
        closing = false
        console.error('[store] 关闭前保存失败', err)
        window.alert('保存应用数据失败，请检查磁盘空间或写入权限后重试关闭。')
      }
    }).catch((err) => console.error('[store] 无法监听窗口关闭', err))
  }
  void ensureBooted()
}
