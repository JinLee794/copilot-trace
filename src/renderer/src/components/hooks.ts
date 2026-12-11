import { useCallback, useEffect, useRef, useState, type RefObject, type UIEvent } from 'react'

export interface Virtual {
  /** A callback ref: the scroller is measured whenever it mounts, even if it appears after the first render. */
  ref: (element: HTMLDivElement | null) => void
  onScroll: (event: UIEvent<HTMLDivElement>) => void
  /** First and one-past-last row to mount. */
  start: number
  end: number
  total: number
  /** Scrolls just far enough to bring a row into view, or (`center`) puts it in the middle when it is not already visible. */
  reveal: (index: number, center?: boolean) => void
}

/**
 * Fixed-row-height windowing: only the rows near the viewport exist in the DOM, so a 15,000-step session costs the same
 * as a 30-step one. The scroller is a plain div; rows are positioned by the caller at `index * rowHeight`.
 */
export function useVirtual(count: number, rowHeight: number, overscan = 8): Virtual {
  const element = useRef<HTMLDivElement | null>(null)
  const observer = useRef<ResizeObserver | null>(null)
  const [view, setView] = useState({ top: 0, height: 480 })
  const pending = useRef(0)

  const ref = useCallback((el: HTMLDivElement | null): void => {
    observer.current?.disconnect()
    observer.current = null
    element.current = el
    if (!el) return
    const measure = (): void => setView((v) => (v.height === el.clientHeight && v.top === el.scrollTop ? v : { top: el.scrollTop, height: el.clientHeight }))
    measure()
    observer.current = new ResizeObserver(measure)
    observer.current.observe(el)
  }, [])

  useEffect(
    () => () => {
      cancelAnimationFrame(pending.current)
      observer.current?.disconnect()
    },
    []
  )

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    cancelAnimationFrame(pending.current)
    pending.current = requestAnimationFrame(() => setView({ top: el.scrollTop, height: el.clientHeight }))
  }, [])

  const reveal = useCallback(
    (index: number, center = false) => {
      const el = element.current
      if (!el) return
      const top = index * rowHeight
      const hidden = top < el.scrollTop || top + rowHeight > el.scrollTop + el.clientHeight
      if (center) {
        if (hidden) el.scrollTop = Math.max(0, top - (el.clientHeight - rowHeight) / 2)
      } else if (top < el.scrollTop) el.scrollTop = top
      else if (top + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = top + rowHeight - el.clientHeight
    },
    [rowHeight]
  )

  const start = Math.max(0, Math.floor(view.top / rowHeight) - overscan)
  const end = Math.min(count, Math.ceil((view.top + view.height) / rowHeight) + overscan)
  return { ref, onScroll, start, end, total: count * rowHeight, reveal }
}

/** Closes a popover on Escape or a press outside it. */
export function useDismiss(open: boolean, onClose: () => void, ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    const onPress = (e: PointerEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onPress, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onPress, true)
    }
  }, [open, onClose, ref])
}

/** True when the keyboard event came from something that needs the key itself (a text field, a select, a slider). */
export function typingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.tagName) return false
  if (el.isContentEditable) return true
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}
