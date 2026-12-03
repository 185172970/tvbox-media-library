import type { PlayerInfo } from '@shared/types'
import { nativeDetectPlayers, nativeOpenPlayer } from '@desktop/native'
import { getSettings } from './settings'

/**
 * 外部播放器接入（经 Tauri Rust 后端扫描常见安装路径、系统文件关联并拉起进程）。
 */

export const DEFAULT_PREFER = [
  'PotPlayer',
  'mpv',
  'VLC',
  'IINA',
  'MPC-HC',
  'MPC-BE',
  'KMPlayer',
  'SMPlayer'
]

export async function detectPlayers(): Promise<PlayerInfo[]> {
  return nativeDetectPlayers()
}

export async function openInPlayer(
  url: string,
  title: string
): Promise<{ player: string; args: string[] }> {
  const cleanUrl = (url ?? '').trim()
  if (!cleanUrl) throw new Error('播放地址为空')
  const settings = await getSettings()
  const cfg = settings.externalPlayer ?? {}
  return nativeOpenPlayer({
    url: cleanUrl,
    title: title || 'TVBox',
    command: cfg.command?.trim() || undefined,
    args: cfg.args?.length ? cfg.args : ['{url}'],
    prefer: cfg.prefer?.length ? cfg.prefer : DEFAULT_PREFER
  })
}
