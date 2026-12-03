import { useEffect, useState } from 'react'
import { toProxyUrl } from '@desktop/native'

interface PosterProps {
  src?: string
  name: string
  className?: string
}

/**
 * 海报图。先直连加载，防盗链或跨域失败时自动切一次本机 Rust 代理重试，
 * 仍失败则展示首字优雅兜底。
 */
export function Poster({ src, name, className = '' }: PosterProps): JSX.Element {
  const [stage, setStage] = useState<'direct' | 'proxy' | 'failed'>('direct')

  useEffect(() => {
    setStage('direct')
  }, [src])

  const resolvedSrc =
    stage === 'proxy' && src ? toProxyUrl(src) : (src ?? '')
  const usable = Boolean(resolvedSrc) && stage !== 'failed'

  return (
    <div className={`poster ${className}`}>
      {usable ? (
        <img
          src={resolvedSrc}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => {
            if (stage === 'direct' && src && toProxyUrl(src) !== src) {
              setStage('proxy')
            } else {
              setStage('failed')
            }
          }}
        />
      ) : (
        <span className="poster-fallback">{(name || '?').trim().slice(0, 1)}</span>
      )}
    </div>
  )
}
