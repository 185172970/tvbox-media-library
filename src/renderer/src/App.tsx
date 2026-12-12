import { lazy, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { NavLink, Route, Routes, useLocation, useMatch } from 'react-router-dom'
import { Sidebar } from '@/components/Sidebar'
import { TopBar } from '@/components/TopBar'
import { Toasts } from '@/components/Toasts'
import { useApp } from '@/store/useApp'
import { Home } from '@/pages/Home'
import { Welcome } from '@shared/Welcome'
import { Icon } from '@shared/Icon'
import { DeferredView } from '@shared/DeferredView'
import '@/styles/pages.css'

const Search = lazy(() => import('@/pages/Search').then((m) => ({ default: m.Search })))
const Detail = lazy(() => import('@/pages/Detail').then((m) => ({ default: m.Detail })))
const Player = lazy(() => import('@/pages/Player').then((m) => ({ default: m.Player })))
const Live = lazy(() => import('@/pages/Live').then((m) => ({ default: m.Live })))
const Library = lazy(() => import('@/pages/Library').then((m) => ({ default: m.Library })))
const Sites = lazy(() => import('@/pages/Sites').then((m) => ({ default: m.Sites })))
const Settings = lazy(() => import('@/pages/Settings').then((m) => ({ default: m.Settings })))

export default function App(): JSX.Element {
  const ready = useApp((s) => s.ready)
  const [bootFailed, setBootFailed] = useState(false)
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
    void init().catch(() => setBootFailed(true))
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
        {bootFailed ? (
          <div className="view-status" role="alert">
            读取本地配置失败，请检查数据目录。
            <button className="btn" onClick={() => window.location.reload()}>重新加载</button>
          </div>
        ) : <div className="boot-text">正在加载本地配置…</div>}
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
              <DeferredView label="播放器" resetKey={activePlay.path}>
                <Player session={activePlay} active={isPlayingRoute} />
              </DeferredView>
            </div>
          ) : null}
          <DeferredView label="页面" resetKey={location.pathname}>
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
          </DeferredView>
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
      <Welcome desktop addSource={
        <NavLink to="/settings" className="btn btn-primary">
          <Icon name="plus" /> 添加配置源
        </NavLink>
      } />
    </div>
  )
}
