import { parseScore } from '../src/shared/filterMeta'
import type { Media } from './media'

export function MediaCard({ item, open }: { item: Media; open: (item: Media) => void }) {
  const score = parseScore(item.score)
  const sourceCount = item.allSources?.length ?? 1
  const metaLine = [item.year, item.area, item.note].filter(Boolean).slice(0, 2).join(' · ')
  return (
    <button className="media-card" onClick={() => open(item)}>
      <span className="cover">
        {item.poster ? (
          <img
            src={item.poster}
            alt=""
            key={item.poster}
            decoding="async"
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(event) => {
              event.currentTarget.hidden = true
            }}
          />
        ) : null}
        <span aria-hidden="true">▶</span>
        {score !== null && <span className="badge badge-score">{score.toFixed(1)}</span>}
        {sourceCount > 1 && <span className="badge badge-sources">{sourceCount} 源</span>}
      </span>
      <strong>{item.title}</strong>
      {(metaLine || item.note) && <small>{metaLine || item.note}</small>}
    </button>
  )
}

export function MediaGrid({ items, open }: { items: Media[]; open: (item: Media) => void }) {
  return (
    <div className="media-grid">
      {items.map((item) => (
        <MediaCard key={item.key} item={item} open={open} />
      ))}
    </div>
  )
}
