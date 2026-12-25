import type { ConfigSource, ParsedConfig } from '@shared/types'
import { parseConfig } from '@shared/config'
import bundledTestConfig from '../../../samples/public-sources.json?raw'
import { nativeReadTextFile } from '@desktop/native'
import { fetchJson } from './http'

export { parseConfig } from '@shared/config'

/** 内置测试源清单版本，用于升级后刷新已缓存的旧点播地址 */
export const BUNDLED_CONFIG_VERSION = (JSON.parse(bundledTestConfig) as { version?: string }).version

/** 拉取（或读取本地）一份配置源，返回归一化结果 */
export async function loadConfigSource(
  source: Pick<ConfigSource, 'id' | 'name' | 'url' | 'kind'>,
  timeout = 20
): Promise<ParsedConfig> {
  let json: unknown
  if (source.kind === 'bundled') {
    json = JSON.parse(bundledTestConfig)
  } else if (source.kind === 'file') {
    const text = await nativeReadTextFile(source.url)
    json = JSON.parse(text.replace(/^\uFEFF/, ''))
  } else {
    json = await fetchJson(source.url, { timeout })
  }
  return parseConfig(json, { sourceId: source.id, sourceName: source.name, defaults: { timeout } })
}
