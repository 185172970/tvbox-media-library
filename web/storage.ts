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
