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
      const scope = document.querySelector('[aria-modal="true"]') ?? document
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
      const candidates = items.flatMap((item) => {
        if (item === current) return []
        const rect = item.getBoundingClientRect()
        const dx = rect.left + rect.width / 2 - origin.left - origin.width / 2
        const dy = rect.top + rect.height / 2 - origin.top - origin.height / 2
        const ahead = dx * horizontal + dy * vertical
        if (ahead < 1) return []
        const sideways = Math.abs(dx * vertical + dy * horizontal)
        return [{ item, score: ahead + 3 * sideways }]
      })
      const next = candidates.sort((a, b) => a.score - b.score)[0]
      if (!next) return
      event.preventDefault()
      next.item.focus({ preventScroll: true })
      next.item.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    document.addEventListener('keydown', move)
    return () => document.removeEventListener('keydown', move)
  }, [enabled])
}
