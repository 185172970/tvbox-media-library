import type { ActiveMedia } from './media'
import { useCallback, useRef, useState } from 'react'

export function useSaved<T>(key: string, empty: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(key)
      return stored === null ? empty : JSON.parse(stored) as T
    } catch {
      return empty
    }
  })
  const current = useRef(value)

  const save = useCallback((update: T | ((previous: T) => T)) => {
    const next = typeof update === 'function' ? (update as (previous: T) => T)(current.current) : update
    localStorage.setItem(key, JSON.stringify(next))
    current.current = next
    setValue(next)
  }, [key])

  return [value, save] as const
}

function playbackKey(media: ActiveMedia) {
  return `tvbox:position:${media.key}`
}

export function position(media: ActiveMedia): number {
  if (media.live) return 0
  try {
    const seconds = Number(localStorage.getItem(playbackKey(media)))
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  } catch {
    return 0
  }
}

export function savePosition(media: ActiveMedia, seconds: number) {
  try {
    localStorage.setItem(playbackKey(media), String(seconds))
  } catch {
    // 私密模式或空间用尽时仍允许播放。
  }
}
