import { useRef, useState, type ReactNode } from 'react'
import demoUrl from '../../android/app/src/main/res/raw/playback_demo.mp4?url'
import { Icon } from './Icon'
import './welcome.css'

interface WelcomeProps {
  desktop?: boolean
  addSource: ReactNode
  playDemo?: () => void
}

export function Welcome({ desktop, addSource, playDemo }: WelcomeProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState(false)
  const [failed, setFailed] = useState(false)
  function showDemo() {
    if (playDemo) return playDemo()
    setFailed(false)
    setPreview(true)
    dialog.current?.showModal()
  }
  return (
    <section className="welcome" aria-label="开始使用">
      <div className="welcome-scene">
        <div className="welcome-copy">
          <span className="welcome-brand">TVBOX <b>MEDIA LIBRARY</b></span>
          <h1>你的私人放映厅</h1>
          <p>把点播、直播和收藏放在一起。<br />导入自己的媒体源，或先试播本地短片。</p>
          <div className="welcome-actions">
            {addSource}
            <button type="button" className="btn welcome-demo" onClick={showDemo}>
              <Icon name="play" size={16} /> 试播短片
            </button>
          </div>
        </div>
      </div>
      <div className="welcome-features">
        <div>
          <Icon name="layers" size={25} />
          <h2>导入媒体源</h2>
          <p>{desktop ? '在设置里填写订阅地址，或选择本地 TVBox JSON 配置。' : '粘贴订阅地址或选择文件，支持 TVBox JSON、M3U 和 TXT。'}</p>
        </div>
        <div>
          <Icon name="search" size={25} />
          <h2>跨站搜片</h2>
          <p>输入片名，同时搜索多个站点。按年份、地区和类型筛选结果。</p>
        </div>
        <div>
          <Icon name="clock" size={25} />
          <h2>接着上次看</h2>
          <p>观看进度保存在这台设备上。回到首页，继续播放上次看的剧集。</p>
        </div>
      </div>
      <p className="welcome-tip">仅使用自有或已获授权的内容。试播短片随应用提供，无需添加媒体源。</p>
      <dialog ref={dialog} className="welcome-preview" aria-label="本地播放测试" onClose={() => setPreview(false)}>
        <div>
          <strong>本地播放测试</strong>
          <button type="button" className="btn" onClick={() => dialog.current?.close()}>关闭</button>
        </div>
        {preview && <video src={demoUrl} autoPlay playsInline controls onError={() => setFailed(true)} />}
        {failed && <p role="alert">试播失败，请检查当前设备是否支持 MP4 播放。</p>}
      </dialog>
    </section>
  )
}
