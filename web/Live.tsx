import { useEffect, useMemo, useState } from 'react'
import { channelQueue, httpUrl, loadChannels } from './media'
import type { ActiveMedia, Channel, ChannelResult, Source } from './media'
import type { Play } from './main'
import { warmHls } from './usePlayback'

const PAGE_SIZE = 120

export default function Live({
  sources,
  customEpg,
  saveCustomEpg,
  play
}: {
  sources: Source[]
  customEpg: string
  saveCustomEpg: (val: string) => void
  play: Play
}) {
  const [channels, setChannels] = useState<Channel[]>([])
  const [epgUrls, setEpgUrls] = useState<string[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [group, setGroup] = useState('')
  const [filter, setFilter] = useState('')
  const [epgDraft, setEpgDraft] = useState(customEpg)
  const [showEpgInput, setShowEpgInput] = useState(false)
  const [pageSize, setPageSize] = useState(PAGE_SIZE)
  const [epgError, setEpgError] = useState('')
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setChannels([])
    setErrors([])
    setEpgUrls([])
    const update = (result: ChannelResult) => {
      if (request.signal.aborted) return
      setChannels(result.channels)
      setEpgUrls(result.epgUrls)
      setErrors(result.errors)
    }
    void loadChannels(sources, request.signal, update).then(update).catch((error: unknown) => {
      if (!request.signal.aborted) setErrors([error instanceof Error ? error.message : '直播列表读取失败。'])
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false)
    })
    return () => request.abort()
  }, [sources, reload])

  const allEpgUrls = useMemo(() => {
    const list = [...epgUrls]
    const custom = customEpg.trim()
    if (custom && httpUrl(custom.replace(/\{name\}|\{ch\}|\{date\}/gi, 'x')) && !list.includes(custom)) {
      list.unshift(custom)
    }
    return list
  }, [epgUrls, customEpg])

  const queue = useMemo(() => channelQueue(channels), [channels])
  const groups = useMemo(() => {
    const counts = new Map<string, number>()
    for (const ch of queue) counts.set(ch.group, (counts.get(ch.group) ?? 0) + 1)
    return [...counts.entries()].map(([name, count]) => ({ name, count }))
  }, [queue])

  const activeGroup = groups.some((g) => g.name === group) ? group : ''
  const found = useMemo(() => {
    const term = filter.trim().toLowerCase()
    const number = /^\d+$/.test(term) ? Number(term) : 0
    const matches: Array<{ channel: ActiveMedia; index: number }> = []
    queue.forEach((channel, index) => {
      if (activeGroup && channel.group !== activeGroup) return
      if (index + 1 === number) matches.unshift({ channel, index })
      else if (!term || channel.title.toLowerCase().includes(term)) matches.push({ channel, index })
    })
    return matches
  }, [queue, activeGroup, filter])

  useEffect(() => setPageSize(PAGE_SIZE), [activeGroup, filter, reload])

  function launchChannel({ channel, index }: { channel: ActiveMedia; index: number }) {
    play(channel, queue, index, allEpgUrls)
  }

  function updateEpg(address: string) {
    if (address && !httpUrl(address.replace(/\{name\}|\{ch\}|\{date\}/gi, 'x'))) {
      setEpgError('请输入有效的 HTTP 或 HTTPS 节目表地址。')
      return
    }
    try {
      saveCustomEpg(address)
      setEpgDraft(address)
      setEpgError('')
      setShowEpgInput(false)
    } catch {
      setEpgError('设备存储不可用，节目表设置未保存。')
    }
  }

  return (
    <>
      <div className="search-bar">
        <label className="sr-only" htmlFor="channel-search">搜索频道</label>
        <input
          id="channel-search"
          type="search"
          placeholder="搜索频道名或编号"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && found[0]) launchChannel(found[0])
          }}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        {queue.length > 0 && (
          <button className="primary" disabled={!found.length} onClick={() => launchChannel(found[0])}>
            进入全屏直播
          </button>
        )}
        <button aria-expanded={showEpgInput} onClick={() => setShowEpgInput((v) => !v)}>
          节目表 EPG{allEpgUrls.length ? ` (${allEpgUrls.length})` : ''}
        </button>
        <button onClick={() => setReload(reload + 1)} disabled={loading}>刷新</button>
      </div>

      {showEpgInput && (
        <section className="panel epg-config">
          {epgError && <p className="alert" role="alert">{epgError}</p>}
          <strong>自定义节目表（EPG）地址</strong>
          <p className="muted">
            支持 TVBox / DIYP JSON 模板（含 <code>{'{name}'}</code> 和 <code>{'{date}'}</code>）或 XMLTV 地址。
            {epgUrls.length > 0 ? ` 当前订阅已自动解析 ${epgUrls.length} 个 EPG 来源。` : ''}
          </p>
          <div className="search-bar">
            <input
              type="url"
              aria-label="节目表地址"
              placeholder="https://example.org/epg?ch={name}&date={date}"
              value={epgDraft}
              onChange={(e) => setEpgDraft(e.target.value)}
            />
            <button className="primary" onClick={() => updateEpg(epgDraft.trim())}>保存</button>
            {customEpg && <button onClick={() => updateEpg('')}>清除</button>}
          </div>
        </section>
      )}

      {groups.length > 0 && (
        <div className="chip-row live-group-bar" aria-label="直播分组">
          <div className="chip-group">
            <button
              type="button"
              className={`chip${!activeGroup ? ' active' : ''}`}
              aria-pressed={!activeGroup}
              onClick={() => setGroup('')}
            >
              全部 <small className="chip-num">{queue.length}</small>
            </button>
            {groups.map((g) => (
              <button
                key={g.name}
                type="button"
                className={`chip${activeGroup === g.name ? ' active' : ''}`}
                aria-pressed={activeGroup === g.name}
                onClick={() => setGroup(activeGroup === g.name ? '' : g.name)}
              >
                {g.name} <small className="chip-num">{g.count}</small>
              </button>
            ))}
          </div>
        </div>
      )}

      {errors.length > 0 && (
        <details className="alert" open={!channels.length}>
          <summary>{errors.length} 个直播列表读取失败</summary>
          <ul>{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>
        </details>
      )}

      {loading && <p className="muted" role="status">正在读取直播列表…</p>}
      {!loading && !found.length && (
        <div className="empty">
          <p>没有找到频道。</p>
          {queue.length > 0 && <button onClick={() => { setGroup(''); setFilter('') }}>显示全部频道</button>}
        </div>
      )}

      <p className="muted live-hint">
        共 {found.length} 个频道 · ↑↓ 切台 · ←→ 换线 · 确认键打开节目表 · 数字选台
      </p>

      <div className="channel-grid">
        {found.slice(0, pageSize).map(({ channel, index }) => {
          const globalNum = index + 1
          const count = 1 + (channel.alternatives?.length ?? 0)
          return (
            <button className="channel" key={channel.key} onPointerEnter={() => warmHls(channel.url)} onClick={() => launchChannel({ channel, index })}>
              <span aria-hidden="true">{String(globalNum).padStart(2, '0')}</span>
              <span>
                <strong>{channel.title}</strong>
                <small>
                  {channel.group}
                  {count > 1 ? ` · ${count} 条线路` : ''}
                </small>
              </span>
            </button>
          )
        })}
      </div>
      {pageSize < found.length && (
        <div className="pager"><button onClick={() => setPageSize(pageSize + PAGE_SIZE)}>加载更多 · 还有 {found.length - pageSize} 个频道</button></div>
      )}
    </>
  )
}
