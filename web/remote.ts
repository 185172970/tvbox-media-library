import { useEffect } from 'react'

const vectors: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]
}

export function useRemote(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return
    function move(event: KeyboardEvent) {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      const vector = vectors[event.key]
      if (!vector) return
      const current = document.activeElement
      if ((current instanceof HTMLInputElement && vector[0] !== 0) ||
          current instanceof HTMLTextAreaElement || current?.tagName === 'VIDEO') return
      const scope = document.querySelector('.tvbox-drawer, dialog[open]') ??
        document.querySelector('.player-shell') ?? document.querySelector('[aria-modal="true"]') ?? document
      const items = [...scope.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), summary, [tabindex="0"]'
      )].filter((item) => item.getClientRects().length && !item.closest('[inert]'))
      if (!(current instanceof HTMLElement) || !items.includes(current)) {
        if (items[0]) {
          event.preventDefault()
          items[0].focus()
        }
        return
      }
      const origin = current.getBoundingClientRect()
      const [horizontal, vertical] = vector
      let next: HTMLElement | undefined
      let best = Infinity
      for (const item of items) {
        if (item === current) continue
        const rect = item.getBoundingClientRect()
        const dx = rect.left + rect.width / 2 - origin.left - origin.width / 2
        const dy = rect.top + rect.height / 2 - origin.top - origin.height / 2
        const ahead = dx * horizontal + dy * vertical
        if (ahead < 1) continue
        const score = ahead + 3 * Math.abs(dx * vertical + dy * horizontal)
        if (score < best) {
          best = score
          next = item
        }
      }
      if (!next) return
      event.preventDefault()
      next.focus({ preventScroll: true })
      next.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    document.addEventListener('keydown', move)
    return () => document.removeEventListener('keydown', move)
  }, [enabled])
}
