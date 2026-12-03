import { useEffect, useLayoutEffect, useRef } from 'react'
import { NavLink, Route, Routes, useLocation, useMatch } from 'react-router-dom'
import { Sidebar } from '@/components/Sidebar'
import { TopBar } from '@/components/TopBar'
import { Toasts } from '@/components/Toasts'
import { useApp } from '@/store/useApp'
import { Home } from '@/pages/Home'
import { Search } from '@/pages/Search'
import { Detail } from '@/pages/Detail'
import { Player } from '@/pages/Player'
import { Live } from '@/pages/Live'
import { Library } from '@/pages/Library'
import { Sites } from '@/pages/Sites'
import { Settings } from '@/pages/Settings'
import '@/styles/pages.css'

export default function App(): JSX.Element {
  const ready = useApp((s) => s.ready)
  const init = useApp((s) => s.init)
  const sources = useApp((s) => s.sources)
  const activePlay = useApp((s) => s.activePlay)
  const setActivePlay = useApp((s) => s.setActivePlay)

  const location = useLocation()
  const playMatch = useMatch('/play/:siteKey/:vodId/:lineIndex/:epIndex')

  // 滚动容器（.app-content）按路由 pathname 记录/恢复滚动位置。
  // 播放器是保活的（显隐由 isPlayingRoute 控制），播放路由不参与保存与恢复。
  const contentRef = useRef<HTMLElement | null>(null)
  const scrollPositions = useRef(new Map<string, number>())
  const scrollKeyRef = useRef(location.pathname)

  useLayoutEffect(() => {
    scrollKeyRef.current = location.pathname
    if (playMatch) return
    const el = contentRef.current
    if (!el) return
    const top = scrollPositions.current.get(location.pathname) ?? 0
    el.scrollTop = top
    // 内容渲染/布局可能晚于本次 effect，下一帧再补一次，避免恢复被钳回 0
    const raf = requestAnimationFrame(() => {
      el.scrollTop = top
    })
    return () => cancelAnimationFrame(raf)
  }, [location.pathname, playMatch])

  useEffect(() => {
    void init()
  }, [init])

  // 进入任意播放路由时同步到全局保活会话；离开到设置/其它页时保持播放器常驻不销毁
  useEffect(() => {
    if (!playMatch?.params) return
    const p = playMatch.params
    const siteKey = p.siteKey ?? ''
    const vodId = p.vodId ?? ''
    if (!siteKey || !vodId) return
    const lineIndex = Number(p.lineIndex ?? 0) || 0
    const epIndex = Number(p.epIndex ?? 0) || 0
    const resumeSec = Number(new URLSearchParams(location.search).get('t') ?? 0) || 0
    setActivePlay({
      siteKey,
      vodId,
      lineIndex,
      epIndex,
      resumeSec,
      path: `${location.pathname}${location.search}`
    })
  }, [playMatch, location.pathname, location.search, setActivePlay])

  if (!ready) {
    return (
      <div className="boot">
        <div className="boot-logo">T</div>
        <div className="boot-text">正在加载本地配置…</div>
      </div>
    )
  }

  const noSources = sources.length === 0
  const isPlayingRoute = Boolean(playMatch)

  return (
    <div className="app-shell">
      <Sidebar />
      <div className="app-main">
        <TopBar />
        <main
          className="app-content"
          ref={contentRef}
          onScroll={(e) => {
            const key = scrollKeyRef.current
            if (key.startsWith('/play/')) return
            scrollPositions.current.set(key, e.currentTarget.scrollTop)
          }}
        >
          {activePlay ? (
            <div style={{ display: isPlayingRoute ? 'block' : 'none' }}>
              <Player session={activePlay} active={isPlayingRoute} />
            </div>
          ) : null}
          <Routes>
            <Route path="/" element={noSources ? <FirstRun /> : <Home />} />
            <Route path="/search" element={<Search />} />
            <Route path="/detail/:siteKey/:vodId" element={<Detail />} />
            <Route path="/play/:siteKey/:vodId/:lineIndex/:epIndex" element={null} />
            <Route path="/live" element={<Live />} />
            <Route path="/library" element={<Library />} />
            <Route path="/sites" element={<Sites />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={noSources ? <FirstRun /> : <Home />} />
          </Routes>
        </main>
      </div>
      <Toasts />
    </div>
  )
}

/** 首次启动：还没有任何配置源，直接引导到配置页而不是给一个空壳 */
function FirstRun(): JSX.Element {
  return (
    <div className="page">
      <div className="first-run">
        <div className="first-run-logo">T</div>
        <h1 className="first-run-title">欢迎使用 TVBox Media Library</h1>
        <p className="first-run-desc">
          添加包含自有或已获授权媒体的 JSON 配置源，即可搜索、浏览和播放。
        </p>
        <div className="first-run-actions">
          <NavLink to="/settings" className="btn btn-primary">
            前往添加配置源
          </NavLink>
          <NavLink to="/sites" className="btn">
            查看影视源
          </NavLink>
        </div>

        <div className="first-run-steps">
          <div className="first-run-step">
            <span className="first-run-num">1</span>
            <div>
              <b>添加配置源</b>
              <div className="text-3 fs-12">填入订阅 URL，或选择一个本地 .json 配置文件</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">2</span>
            <div>
              <b>启用影视源</b>
              <div className="text-3 fs-12">在「影视源」页测试连通性，关掉速度慢或失效的站点</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">3</span>
            <div>
              <b>搜索并播放</b>
              <div className="text-3 fs-12">顶部搜索框回车即可同时查询全部站点</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
