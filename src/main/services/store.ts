import { nativeStoreRead, nativeStoreWrite } from '@desktop/native'

/**
 * 极简 JSON 文件存储：内存缓存 + 防抖落盘至 Tauri 便携 data/ 目录。
 */

const memory = new Map<string, unknown>()
const dirty = new Set<string>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const inFlight = new Map<string, Promise<void>>()
const DEBOUNCE_MS = 200

export async function readStore<T>(name: string, fallback: T): Promise<T> {
  if (memory.has(name)) return memory.get(name) as T
  try {
    const text = await nativeStoreRead(name)
    if (memory.has(name)) return memory.get(name) as T
    if (!text) {
      memory.set(name, fallback)
      return fallback
    }
    const data = JSON.parse(text) as T
    memory.set(name, data)
    return data
  } catch {
    if (memory.has(name)) return memory.get(name) as T
    memory.set(name, fallback)
    return fallback
  }
}

export function writeStore<T>(name: string, data: T): void {
  memory.set(name, data)
  dirty.add(name)
  const old = timers.get(name)
  if (old) clearTimeout(old)
  timers.set(
    name,
    setTimeout(() => {
      void flushStore(name)
    }, DEBOUNCE_MS)
  )
}

export async function flushStore(name?: string): Promise<void> {
  const names = name ? [name] : [...new Set([...dirty, ...inFlight.keys()])]
  await Promise.all(names.map(async (n) => {
    const active = inFlight.get(n)
    if (active) await active
    // Another waiter may have claimed the write while this one was awaiting.
    if (inFlight.has(n)) return flushStore(n)
    if (!dirty.delete(n)) return
    const t = timers.get(n)
    if (t) {
      clearTimeout(t)
      timers.delete(n)
    }
    const write = Promise.resolve().then(async () => {
      try {
        await nativeStoreWrite(n, JSON.stringify(memory.get(n), null, 2))
      } catch (err) {
        // Retry at the next explicit flush or change, without spinning on a persistent error.
        dirty.add(n)
        console.error(`[store] 写入 ${n}.json 失败`, err)
      } finally {
        inFlight.delete(n)
      }
    })
    inFlight.set(n, write)
    await write
  }))
}
