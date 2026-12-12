import { parseLiveContent } from './livePlaylist'
import playlist from '../../samples/verified-live.m3u?raw'

// 内置配置从安装包读清单。用户自行订阅同一地址时仍按普通网络源刷新。
export const BUNDLED_LIVE_URL = 'https://raw.githubusercontent.com/185172970/tvbox-media-library/main/samples/verified-live.m3u'
export const BUNDLED_LIVE_PLAYLIST = playlist
export const BUNDLED_CHANNEL_COUNT = parseLiveContent(playlist).length
