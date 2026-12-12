import { Component, Suspense, type ReactNode } from 'react'

interface ViewProps {
  children: ReactNode
  label: string
  resetKey?: string
  onClose?: () => void
}

/** 分包失败时保留导航，允许用户在网络恢复后重新加载。 */
export class DeferredView extends Component<ViewProps> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidUpdate(previous: ViewProps) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false })
    }
  }

  render() {
    const { children, label, onClose } = this.props
    const status = (
      <div role={this.state.failed ? 'alert' : 'status'} className={onClose ? 'view-status view-overlay' : 'view-status'}>
        <span>{this.state.failed ? `${label}加载失败，请检查连接后重试。` : `正在加载${label}…`}</span>
        {this.state.failed && <button type="button" className="btn" onClick={() => location.reload()}>重新加载</button>}
        {onClose && <button type="button" className="btn" onClick={onClose}>返回</button>}
      </div>
    )
    return this.state.failed ? status : <Suspense fallback={status}>{children}</Suspense>
  }
}
