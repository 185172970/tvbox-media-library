import { useEffect, useMemo, useState } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { SITE_TYPE_LABEL } from '@shared/siteLabels'
import { parseScore } from '@shared/filterMeta'
import { Poster } from '@/components/Poster'
import { VodCard } from '@/components/VodCard'
import { useApp } from '@/store/useApp'
import { relativeTime, watchPercent } from '@/utils/format'
import { Icon } from '@/components/icons'

interface SpotlightPick {
  key: string
  title: string
  subtitle?: string
  pic?: string
  score?: number | null
  remarks?: string
  siteName?: string
  actionLabel: string
  actionTo: string
  detailTo?: string
}

export function Home(): JSX.Element {
  const sources = useApp((s) => s.sources)
  const sites = useApp((s) => s.sites)
  const history = useApp((s) => s.history)
  const home = useApp((s) => s.home)
  const homeLoading = useApp((s) => s.homeLoading)
  const homeLoaded = useApp((s) => s.homeLoaded)
  const loadHome = useApp((s) => s.loadHome)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)
  const [spotlightIdx, setSpotlightIdx] = useState(0)

  // 内容位要等站点列表就绪，所以不放进 init() 跟首屏一起等：
  // 先把首屏和「继续观看」画出来，内容位在后台拉，回来了再补上。
  useEffect(() => {
    if (!homeLoaded && !homeLoading) void loadHome()
  }, [homeLoaded, homeLoading, loadHome])

  const stats = useMemo(() => {
    const usable = sites.filter((s) => s.enabled && !s.unsupported)
    const searchable = usable.filter((s) => s.searchable)
    const tested = sites.filter((s) => typeof s.health === 'number' && s.health >= 0)
    const avg = tested.length
      ? Math.round(tested.reduce((sum, s) => sum + (s.health ?? 0), 0) / tested.length)
      : 0
    return { usable: usable.length, searchable: searchable.length, avg, tested: tested.length }
  }, [sites])

  const lastSync = sources.reduce((max, s) => Math.max(max, s.lastSync), 0)
  const busy = Object.keys(syncing).length > 0

  /** 焦点幕布精选：优先从最近更新里挑带封面的高评分/最新影片，其次兜底最近观看 */
  const spotlights = useMemo<SpotlightPick[]>(() => {
    const picks: SpotlightPick[] = []
    const seen = new Set<string>()
    for (const section of home) {
      for (const vod of section.items) {
        if (!vod.vod_pic || seen.has(vod.vod_name)) continue
        seen.add(vod.vod_name)
        const to = `/detail/${encodeURIComponent(vod.siteKey)}/${encodeURIComponent(vod.vod_id)}`
        picks.push({
          key: `${vod.siteKey}-${vod.vod_id}`,
          title: vod.vod_name,
          subtitle: [vod.vod_year, vod.vod_area, vod.type_name].filter(Boolean).join(' · ') || section.title,
          pic: vod.vod_pic,
          score: parseScore(vod.vod_score),
          remarks: vod.vod_remarks,
          siteName: vod.siteName,
          actionLabel: '查看详情',
          actionTo: to
        })
        if (picks.length >= 4) return picks
      }
    }
    if (!picks.length && history.length) {
      for (const group of history.slice(0, 3)) {
        const item = group.items[0]
        picks.push({
          key: group.key,
          title: group.name,
          subtitle: `继续观看 · ${item.epName || `第 ${item.epIndex + 1} 集`}`,
          pic: item.pic ?? group.pic,
          siteName: item.siteName,
          actionLabel: '继续播放',
          actionTo: `/play/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}/${item.lineIndex}/${item.epIndex}`,
          detailTo: `/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`
        })
      }
    }
    return picks
  }, [home, history])

  useEffect(() => {
    if (spotlightIdx >= spotlights.length) setSpotlightIdx(0)
  }, [spotlightIdx, spotlights.length])

  const currentSpotlight = spotlights[spotlightIdx] ?? null

  return (
    <div className="page">
      {currentSpotlight ? (
        <section className="spotlight">
          {currentSpotlight.pic ? (
            <img
              className="spotlight-bg"
              src={currentSpotlight.pic}
              alt=""
              referrerPolicy="no-referrer"
              aria-hidden="true"
              draggable={false}
            />
          ) : null}
          <div className="spotlight-scrim" aria-hidden="true" />
          <div className="spotlight-inner">
            <div className="spotlight-copy">
              <div className="spotlight-kicker">
                <span className="spotlight-badge">{currentSpotlight.detailTo ? '继续观看' : '精选推荐'}</span>
                {currentSpotlight.subtitle ? (
                  <span className="spotlight-submeta">{currentSpotlight.subtitle}</span>
                ) : null}
              </div>
              <h1 className="spotlight-title">{currentSpotlight.title}</h1>
              <div className="spotlight-pills">
                {currentSpotlight.score ? (
                  <span className="spotlight-pill is-gold">★ {currentSpotlight.score.toFixed(1)}</span>
                ) : null}
                {currentSpotlight.remarks ? (
                  <span className="spotlight-pill">{currentSpotlight.remarks}</span>
                ) : null}
                {currentSpotlight.siteName ? (
                  <span className="spotlight-pill">{currentSpotlight.siteName}</span>
                ) : null}
              </div>
              <div className="spotlight-actions">
                <Link to={currentSpotlight.actionTo} className="btn btn-primary btn-pill">
                  <Icon name="play" size={14} /> {currentSpotlight.actionLabel}
                </Link>
                {currentSpotlight.detailTo ? (
                  <Link to={currentSpotlight.detailTo} className="btn btn-pill spotlight-btn-glass">
                    详情选集
                  </Link>
                ) : (
                  <NavLink to="/search" className="btn btn-pill spotlight-btn-glass">
                    探索片库
                  </NavLink>
                )}
                <NavLink
                  to="/sites"
                  className="spotlight-status"
                  title="查看与测试影视源"
                >
                  <span className={`dot ${stats.usable ? 'ok' : ''}`} />
                  <span>已启用 {stats.usable} 个源</span>
                  {stats.avg ? <span className="mono">· {stats.avg}ms</span> : null}
                </NavLink>
                <button
                  type="button"
                  className="btn btn-sm btn-pill spotlight-btn-glass"
                  disabled={homeLoading}
                  onClick={() => void loadHome(true)}
                  title="刷新首页推荐内容"
                >
                  {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={13} />} 换一批
                </button>
              </div>
            </div>

            {currentSpotlight.pic ? (
              <Link to={currentSpotlight.actionTo} className="spotlight-poster-link">
                <Poster
                  src={currentSpotlight.pic}
                  name={currentSpotlight.title}
                  className="spotlight-poster"
                />
              </Link>
            ) : null}
          </div>

          {spotlights.length > 1 ? (
            <div className="spotlight-dots" role="tablist" aria-label="切换精选影片">
              {spotlights.map((item, idx) => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={idx === spotlightIdx}
                  className={`spotlight-dot${idx === spotlightIdx ? ' active' : ''}`}
                  title={item.title}
                  aria-label={item.title}
                  onClick={() => setSpotlightIdx(idx)}
                />
              ))}
            </div>
          ) : null}
        </section>
      ) : (
        <section className="hero">
          <div className="hero-top">
            <div>
              <h1 className="hero-title">TVBox Media Library</h1>
              <p className="hero-sub">
                多站点聚合搜索、多维片库筛选、多线路选集续播与电视直播。顶部搜索框按 Ctrl+K 即可全站检索。
              </p>
            </div>
            <NavLink to="/sites" className="spotlight-status is-inline">
              <span className={`dot ${stats.usable ? 'ok' : ''}`} />
              <span>已启用 {stats.usable} 个源</span>
              {stats.avg ? <span className="mono">· {stats.avg}ms</span> : null}
            </NavLink>
          </div>
          <div className="hero-actions">
            <NavLink to="/search" className="btn btn-primary btn-pill">
              探索片库
            </NavLink>
            <NavLink to="/settings" className="btn btn-pill">
              管理配置源
            </NavLink>
            <button type="button" className="btn btn-pill" disabled={busy} onClick={() => void syncAll()}>
              {busy ? <span className="spin" /> : <Icon name="refresh" size={14} />} 同步配置
            </button>
            <button type="button" className="btn btn-pill" disabled={homeLoading} onClick={() => void loadHome(true)}>
              {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={14} />} 刷新内容
            </button>
          </div>
        </section>
      )}

      {history.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">继续观看</div>
            <div className="section-more">
              <NavLink to="/library?tab=history">全部记录 →</NavLink>
            </div>
          </div>
          <div className="continue-row">
            {history.slice(0, 6).map((group) => {
              const item = group.items[0]
              const pct = watchPercent(item)
              const to = `/play/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}/${item.lineIndex}/${item.epIndex}`
              return (
                <Link className="continue-card" key={group.key} to={to}>
                  <div className="continue-poster">
                    <Poster src={item.pic ?? group.pic} name={group.name} />
                    <span className="continue-play">
                      <Icon name="play" size={16} />
                    </span>
                  </div>
                  <div className="continue-body">
                    <div className="continue-title truncate" title={group.name}>
                      {group.name}
                    </div>
                    <div className="continue-sub truncate">
                      {item.epName || `第 ${item.epIndex + 1} 集`} · {relativeTime(item.updatedAt)}
                      {group.items.length > 1 ? ` · ${group.items.length} 源` : ''}
                    </div>
                    {pct !== null ? (
                      <div className="continue-bar" title={`已看 ${pct}%`}>
                        <span style={{ width: `${pct}%` }} />
                      </div>
                    ) : null}
                  </div>
                </Link>
              )
            })}
          </div>
        </div>
      ) : null}

      {home.length
        ? home.map((section) => (
            <div className="section" key={section.key}>
              <div className="section-head">
                <div className="section-title">
                  {section.title}
                  {section.origin === 'default' ? (
                    <span className="tag tag-outline" style={{ marginLeft: 8 }}>
                      自动
                    </span>
                  ) : null}
                </div>
                <div className="section-more">
                  {section.error ? (
                    <span className="text-3" title={section.error}>
                      {section.error}
                    </span>
                  ) : (
                    <>
                      <span className="text-3">{section.items.length} 部</span>
                      <NavLink to="/search" style={{ marginLeft: 8 }}>
                        去分类浏览 →
                      </NavLink>
                    </>
                  )}
                </div>
              </div>
              {section.items.length ? (
                <div className="home-row">
                  {section.items.map((vod) => (
                    <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
                  ))}
                </div>
              ) : null}
            </div>
          ))
        : null}

      {homeLoading && !home.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">正在读取最近更新…</div>
            <div className="section-more">
              <span className="text-3">首次加载稍候片刻</span>
            </div>
          </div>
          <div className="home-row">
            {Array.from({ length: 7 }, (_, i) => (
              <div className="vod-card" key={i}>
                <span className="skeleton sk-poster" />
                <div className="vod-card-body">
                  <span className="skeleton sk-line" />
                  <span className="skeleton sk-line-short" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <details className="home-diagnostics section">
        <summary className="home-diagnostics-summary">
          <div className="hstack">
            <span className={`dot ${stats.usable ? 'ok' : ''}`} />
            <span className="home-diagnostics-title">源站与订阅概览</span>
            <span className="text-3 fs-12">
              {sources.length} 配置源 · {stats.usable}/{sites.length} 可用站
              {stats.avg ? ` · 平均 ${stats.avg}ms` : ''} · 最近同步 {relativeTime(lastSync)}
            </span>
          </div>
          <span className="home-diagnostics-toggle text-3 fs-12">展开详情</span>
        </summary>

        <div className="home-diagnostics-body">
          <div className="stat-grid">
            <div className="stat">
              <div className="stat-label">配置源</div>
              <div className="stat-value">
                {sources.length}
                <small>启用 {sources.filter((s) => s.enabled).length}</small>
              </div>
            </div>
            <div className="stat">
              <div className="stat-label">影视源总数</div>
              <div className="stat-value">
                {sites.length}
                <small>可用 {stats.usable}</small>
              </div>
            </div>
            <div className="stat">
              <div className="stat-label">支持聚合搜索</div>
              <div className="stat-value">
                {stats.searchable}
                <small>个站点</small>
              </div>
            </div>
            <div className="stat">
              <div className="stat-label">平均响应</div>
              <div className="stat-value" style={{ color: stats.avg ? 'var(--success)' : undefined }}>
                {stats.avg || '—'}
                <small>{stats.avg ? 'ms' : `已测 ${stats.tested} 个`}</small>
              </div>
            </div>
          </div>

          <div className="panel" style={{ marginTop: 14 }}>
            <div className="panel-head">
              <div className="panel-title">配置源状态</div>
              <div className="grow" />
              <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void syncAll()}>
                {busy ? <span className="spin" /> : <Icon name="refresh" size={13} />} 同步全部
              </button>
              <NavLink to="/settings" className="btn btn-sm btn-ghost">
                管理配置 →
              </NavLink>
            </div>
            <div className="list">
              {sources.map((source) => (
                <div className="list-row" key={source.id}>
                  <span className={`dot ${source.error ? 'bad' : source.lastSync ? 'ok' : ''}`} />
                  <div className="list-row-main">
                    <div className="list-row-title">{source.name}</div>
                    <div className="list-row-sub">
                      {source.kind === 'url' ? source.url : `本地文件 · ${source.url}`}
                    </div>
                  </div>
                  {source.error ? (
                    <span className="tag tag-danger" title={source.error}>
                      同步失败
                    </span>
                  ) : null}
                  <span className="tag tag-outline">{source.siteCount} 站</span>
                  <span className="tag tag-outline">{source.liveCount} 直播</span>
                  <span className="tag tag-outline">{source.parseCount} 解析</span>
                  <span className="fs-12 text-3 nowrap">{relativeTime(source.lastSync)}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="stat-grid" style={{ marginTop: 14 }}>
            {([3, 1, 4, 0, 2] as const).map((type) => {
              const group = sites.filter((s) => s.type === type)
              if (!group.length) return null
              return (
                <div className="stat" key={type}>
                  <div className="stat-label">{SITE_TYPE_LABEL[type]}</div>
                  <div className="stat-value">
                    {group.length}
                    <small>启用 {group.filter((s) => s.enabled).length}</small>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </details>
    </div>
  )
}
