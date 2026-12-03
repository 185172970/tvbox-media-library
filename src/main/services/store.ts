import { nativeStoreRead, nativeStoreWrite } from '@desktop/native'

/** JSON 文件存储：共享首次读取，更新内存后按名称串行落盘。 */
const memory = new Map<string, unknown>()
const reads = new Map<string, Promise<unknown>>()
const dirty = new Set<string>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const writes = new Map<string, Promise<void>>()
const updates = new Set<Promise<unknown>>()
const DEBOUNCE_MS = 200

export async function readStore<T>(name: string, fallback: T): Promise<T> {
  if (memory.has(name)) return memory.get(name) as T
  let reading = reads.get(name)
  if (!reading) {
    reading = nativeStoreRead(name).then((text) => {
      if (memory.has(name)) return memory.get(name)
      let value = fallback
      if (text) {
        try {
          value = JSON.parse(text) as T
        } catch {
          console.error(`[store] ${name}.json 格式无效`)
        }
      }
      memory.set(name, value)
      return value
    }).finally(() => reads.delete(name))
    reads.set(name, reading)
  }
  const value = await reading
  return (memory.has(name) ? memory.get(name) : value) as T
}

export function writeStore<T>(name: string, data: T): void {
  memory.set(name, data)
  dirty.add(name)
  clearTimeout(timers.get(name))
  timers.set(name, setTimeout(() => {
    void flushStore(name).catch((err) => console.error(`[store] 写入 ${name}.json 失败`, err))
  }, DEBOUNCE_MS))
}

export function updateStore<T>(name: string, fallback: T, update: (current: T) => T): Promise<T> {
  const updating = readStore(name, fallback).then((value) => {
    const current = memory.has(name) ? memory.get(name) as T : value
    const next = update(current)
    if (next !== current) writeStore(name, next)
    return next
  }).finally(() => updates.delete(updating))
  updates.add(updating)
  return updating
}

function flushFile(name: string): Promise<void> {
  const writing = writes.get(name)
  if (writing) return writing
  if (!dirty.has(name)) return Promise.resolve()
  const task = Promise.resolve().then(async () => {
    while (dirty.delete(name)) {
      clearTimeout(timers.get(name))
      timers.delete(name)
      try {
        await nativeStoreWrite(name, JSON.stringify(memory.get(name), null, 2))
      } catch (err) {
        dirty.add(name)
        throw err
      }
    }
  }).finally(() => writes.delete(name))
  writes.set(name, task)
  return task
}

export async function flushStore(name?: string): Promise<void> {
  if (name) return flushFile(name)
  do {
    await Promise.all([...updates])
    await Promise.all([...new Set([...dirty, ...writes.keys()])].map(flushFile))
  } while (updates.size || dirty.size || writes.size)
}
