import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon, type IconName } from './icons'

interface NavDef {
  to: string
  label: string
  icon: IconName
  count?: number
}

interface NavGroup {
  title: string
  items: NavDef[]
}

export function Sidebar(): JSX.Element {
  const collapsed = useApp((s) => s.settings?.sidebarCollapsed ?? false)
  const sites = useApp((s) => s.sites)
  const sources = useApp((s) => s.sources)
  const activePlay = useApp((s) => s.activePlay)
  const clearActivePlay = useApp((s) => s.clearActivePlay)
  const updateSettings = useApp((s) => s.updateSettings)
  const location = useLocation()
  const navigate = useNavigate()

  const enabledSites = sites.filter((s) => s.enabled && !s.unsupported).length
  const onPlayPage = location.pathname.startsWith('/play/')

  const groups: NavGroup[] = [
    {
      title: '浏览',
      items: [
        { to: '/', label: '首页', icon: 'home' },
        { to: '/search', label: '分类浏览', icon: 'grid' },
        { to: '/live', label: '电视直播', icon: 'live' }
      ]
    },
    {
      title: '媒体库',
      items: [{ to: '/library', label: '收藏与历史', icon: 'star' }]
    },
    {
      title: '管理',
      items: [
        { to: '/sites', label: '影视源', icon: 'layers', count: enabledSites || undefined },
        { to: '/settings', label: '设置', icon: 'settings', count: sources.length || undefined }
      ]
    }
  ]

  function closeNowPlaying(): void {
    clearActivePlay()
    if (onPlayPage) navigate(-1)
  }

  return (
    <aside className={`sidebar${collapsed ? ' collapsed' : ''}`}>
      <div className="sidebar-brand">
        <div className="sidebar-logo" aria-hidden="true">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none">
            <rect x="2.5" y="4.5" width="19" height="14" rx="3.5" stroke="currentColor" strokeWidth="2.1" />
            <path d="M10 9.2L15 11.5L10 13.8V9.2Z" fill="currentColor" />
            <path d="M8.5 21H15.5" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
          </svg>
        </div>
        <div className="sidebar-brand-text">
          <div className="sidebar-name">TVBox</div>
          <div className="sidebar-tagline">Media Library</div>
        </div>
      </div>

      <nav className="sidebar-nav">
        {groups.map((group) => (
          <div className="nav-group" key={group.title}>
            <div className="nav-group-title">{group.title}</div>
            {group.items.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/'}
                className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
                title={item.label}
              >
                <span className="nav-icon">
                  <Icon name={item.icon} size={17} />
                </span>
                <span className="nav-label">{item.label}</span>
                {item.count ? <span className="nav-count">{item.count}</span> : null}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>

      {activePlay ? (
        <div className="sidebar-playing-wrap">
          {/* 关闭按钮不能嵌在 NavLink(<a>) 里，改为同级绝对定位 */}
          <div style={{ position: 'relative' }}>
            <NavLink
              to={activePlay.path}
              className={`sidebar-playing${onPlayPage ? ' active' : ''}`}
              style={!collapsed ? { paddingRight: 36 } : undefined}
              title={`回到正在播放：${activePlay.title ?? '视频'}${activePlay.epName ? ` · ${activePlay.epName}` : ''}`}
            >
              <span className="sidebar-playing-icon">
                <Icon name="play" size={13} />
              </span>
              {!collapsed ? (
                <div className="sidebar-playing-body">
                  <div className="sidebar-playing-label">
                    <span className="sidebar-playing-pulse" />
                    正在播放
                  </div>
                  <div className="sidebar-playing-title truncate">
                    {activePlay.title ?? '返回播放器'}
                  </div>
                  {activePlay.epName ? (
                    <div className="sidebar-playing-sub truncate">{activePlay.epName}</div>
                  ) : null}
                </div>
              ) : null}
            </NavLink>
            {!collapsed ? (
              <button
                type="button"
                className="sidebar-playing-close"
                style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)' }}
                title="关闭并释放后台播放器"
                aria-label="关闭正在播放"
                onClick={closeNowPlaying}
              >
                ×
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="sidebar-foot">
        <button
          type="button"
          className="nav-item"
          title={collapsed ? '展开侧栏' : '收起侧栏'}
          onClick={() => void updateSettings({ sidebarCollapsed: !collapsed })}
        >
          <span className="nav-icon">
            <Icon name={collapsed ? 'chevron-right' : 'chevron-left'} size={16} />
          </span>
          <span className="nav-label">收起侧栏</span>
        </button>
      </div>
    </aside>
  )
}
