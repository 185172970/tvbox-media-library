import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import projectLicense from '../LICENSE?raw'
import type { LanPushInfo } from './platform'
import {
  BUNDLED_TEST_SOURCE_ID,
  buildBundledTestSource,
  exportSource,
  importSource,
  mediaUrl,
  readSource
} from './media'
import type { Source } from './media'

const errorMessage = (error: unknown) => {
  if (error instanceof SyntaxError) return '配置 JSON 格式无效。'
  if (error instanceof DOMException && error.name === 'AbortError') return '读取超时，请检查网络。'
  return error instanceof Error ? error.message : '读取失败。'
}

export function Sources({
  sources,
  save,
  tv,
  lanNotice
}: {
  sources: Source[]
  save: (sources: Source[]) => void
  tv?: boolean
  lanNotice?: string
}) {
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [remove, setRemove] = useState<Source | null>(null)
  const [lanInfo, setLanInfo] = useState<LanPushInfo | null>(null)
  const file = useRef<HTMLInputElement>(null)
  const pending = useRef<AbortController | null>(null)

  const refreshLanInfo = useCallback(() => {
    const raw = window.TVBoxNative?.getLanPushInfo?.()
    if (!raw) return
    try {
      setLanInfo(JSON.parse(raw) as LanPushInfo)
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    refreshLanInfo()
  }, [refreshLanInfo])

  useEffect(() => () => pending.current?.abort(), [])

  async function fetchSource(url: string, previous?: Source) {
    setError('')
    setNotice('')
    if (!previous && sources.some((source) => source.origin === url)) {
      setError('此配置地址已经添加，可在下方刷新。')
      return
    }
    setBusy(true)
    const request = new AbortController()
    pending.current = request
    try {
      const document = await readSource(url, request.signal)
      const result = importSource(document.text, previous?.name ?? new URL(url).hostname, url, previous, document.url)
      if (request.signal.aborted) return
      save(previous ? sources.map((source) => source.id === previous.id ? result : source) : [...sources, result])
      if (!previous) setAddress('')
      setNotice(`已${previous ? '刷新' : '添加'}「${result.name}」。`)
    } catch (error) {
      if (!request.signal.aborted) setError(errorMessage(error))
    } finally {
      if (!request.signal.aborted) setBusy(false)
    }
  }

  function fromAddress(event: FormEvent) {
    event.preventDefault()
    const url = mediaUrl(address.trim())
    if (url) void fetchSource(url)
    else setError('请输入有效的 HTTP(S) 配置或直播列表地址。')
  }

  async function fromFile(selected?: File) {
    if (!selected) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = importSource(await selected.text(), selected.name)
      save([...sources, result])
      setNotice(`已添加「${result.name}」。`)
    } catch (error) {
      setError(errorMessage(error))
    } finally {
      if (file.current) file.current.value = ''
      setBusy(false)
    }
  }

  function saveFile(source: Source) {
    const exported = exportSource(source)
    if (window.TVBoxNative?.saveFile) {
      window.TVBoxNative.saveFile(exported.name, exported.mime, exported.text)
      return
    }
    const href = URL.createObjectURL(new Blob([exported.text], { type: exported.mime }))
    const link = document.createElement('a')
    link.href = href
    link.download = exported.name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(href), 0)
  }

  function updateSources(next: Source[], status: string) {
    setError('')
    try {
      save(next)
      setNotice(status)
    } catch (error) {
      setError(errorMessage(error))
    }
  }

  function loadBundledTestSource() {
    setError('')
    setNotice('')
    try {
      const bundled = buildBundledTestSource()
      const exists = sources.some((item) => item.id === BUNDLED_TEST_SOURCE_ID)
      const next = exists
        ? sources.map((item) => (item.id === BUNDLED_TEST_SOURCE_ID ? bundled : item))
        : [bundled, ...sources]
      save(next)
      setNotice(
        exists
          ? `已重置并启用内置测试源「${bundled.name}」（${bundled.sites.length} 个点播源 · ${bundled.playlists.length} 个直播列表）。`
          : `已添加内置测试源「${bundled.name}」（${bundled.sites.length} 个点播源 · ${bundled.playlists.length} 个直播列表）。`
      )
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const hasNativePush = Boolean(window.TVBoxNative?.getLanPushInfo)

  return (
    <>
      {hasNativePush && (
        <section className={`panel qr-push-card${tv ? ' is-tv' : ''}`} aria-label="手机扫码推送配置">
          <div className="qr-push-layout">
            <div className="qr-box">
              {lanInfo?.qr ? (
                <img src={lanInfo.qr} alt="手机扫码推送二维码" />
              ) : (
                <div className="qr-placeholder">未检测到局域网 IP<br />请连接 Wi-Fi 或网线</div>
              )}
            </div>
            <div className="qr-info">
              <div className="qr-head">
                <h2>手机扫码添加 / 维护配置源</h2>
                <span className={`scope-tag ${lanInfo?.running && lanInfo?.url ? 'scope-server' : 'scope-local'}`}>
                  {lanInfo?.running && lanInfo?.url ? '局域网服务已就绪' : '等待网络连接'}
                </span>
              </div>
              <p className="muted">
                无需在电视上输入复杂网址或编辑 JSON：手机与本设备连同一 Wi-Fi 后，扫一扫左侧二维码即可直接推送订阅链接、粘贴 JSON/M3U、上传手机文件、推送 EPG 或远程搜片。
              </p>
              {lanInfo?.url && (
                <div className="qr-url-box">
                  <small>手机浏览器也可直接访问：</small>
                  <code>{lanInfo.url}</code>
                </div>
              )}
              {lanInfo?.urls && lanInfo.urls.length > 1 && (
                <p className="muted" style={{ fontSize: '.84rem' }}>
                  备用地址：{lanInfo.urls.slice(1).join('  /  ')}
                </p>
              )}
              <div className="home-actions">
                <button type="button" onClick={refreshLanInfo}>刷新二维码 / IP</button>
                <button type="button" disabled={busy} onClick={loadBundledTestSource}>
                  {sources.some((item) => item.id === BUNDLED_TEST_SOURCE_ID) ? '重置国内内置测试源' : '一键添加国内内置测试源'}
                </button>
              </div>
              {lanNotice && <p className="success" role="status">{lanNotice}</p>}
            </div>
          </div>
        </section>
      )}

      <section className="panel">
        <h2>{tv ? '手动添加配置（备用）' : '添加配置'}</h2>
        <p className="muted">选择包含自有或已获授权媒体的 TVBox JSON、M3U 或 TXT 文件，或一键加载内置公开测试源。</p>
        <form className="source-form" onSubmit={fromAddress}>
          <label htmlFor="source-url">配置或直播列表地址（支持 HTTP / HTTPS）</label>
          <div className="search-bar">
            <input
              id="source-url"
              type="url"
              autoCapitalize="off"
              spellCheck={false}
              value={address}
              placeholder="http:// 或 https:// 配置、M3U、TXT 地址"
              onChange={(event) => setAddress(event.target.value)}
            />
            <button type="submit" className="primary" disabled={busy || !address.trim()}>从地址添加</button>
          </div>
        </form>
        <input
          ref={file}
          type="file"
          accept=".json,.m3u,.m3u8,.txt,application/json,audio/x-mpegurl,text/plain"
          hidden
          onChange={(event) => void fromFile(event.target.files?.[0])}
        />
        <div className="home-actions">
          <button disabled={busy} onClick={() => file.current?.click()}>选择本地文件</button>
          {!hasNativePush && (
            <button disabled={busy} onClick={loadBundledTestSource}>
              {sources.some((item) => item.id === BUNDLED_TEST_SOURCE_ID) ? '重置内置测试源' : '一键添加内置测试源'}
            </button>
          )}
        </div>
        {error && <p className="alert" role="alert">{error}</p>}
        {notice && <p className="success" role="status">{notice}</p>}
      </section>

      {sources.length > 0 && (
        <section className="panel">
          <h2>已添加的配置</h2>
          <ul className="source-list">
            {sources.map((source) => {
              const { origin } = source
              const enabled = source.enabled !== false
              return (
                <li key={source.id}>
                  <div>
                    <strong>{source.name}</strong>
                    <small>{source.sites.length} 个媒体源 · {source.playlists.length} 个列表 · {source.channels.length} 个频道</small>
                    {source.refreshedAt && <small>更新于 {new Date(source.refreshedAt).toLocaleString()}</small>}
                  </div>
                  <div className="source-actions">
                    <button
                      disabled={busy}
                      onClick={() =>
                        updateSources(
                          sources.map((item) => (item.id === source.id ? { ...item, enabled: !enabled } : item)),
                          `已${enabled ? '停用' : '启用'}「${source.name}」。`
                        )
                      }
                    >
                      {enabled ? '停用' : '启用'}
                    </button>
                    {origin && <button disabled={busy} onClick={() => void fetchSource(origin, source)}>刷新</button>}
                    <button disabled={busy} onClick={() => saveFile(source)}>导出</button>
                    <button disabled={busy} onClick={() => setRemove(source)}>移除</button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {remove && (
        <section className="panel" role="region" aria-label="确认移除配置">
          <p>移除「{remove.name}」？</p>
          <div className="source-actions">
            <button autoFocus onClick={() => setRemove(null)}>取消</button>
            <button
              onClick={() => {
                updateSources(sources.filter((item) => item.id !== remove.id), '已移除配置。')
                setRemove(null)
              }}
            >
              确认移除
            </button>
          </div>
        </section>
      )}

      <details className="license">
        <summary>免责声明与开源许可证</summary>
        <p className="muted" style={{ margin: '.6rem 0' }}>
          免责声明：本应用仅为本地媒体播放与配置管理工具，不托管、不存储、不分发任何音视频内容。内置示例测试源仅用于技术调试与功能演示，请严格遵守所在地法律法规，仅使用自有或已获合法授权的媒体源，禁止用于商业或侵权用途。
        </p>
        <pre>{projectLicense}</pre>
      </details>
    </>
  )
}
