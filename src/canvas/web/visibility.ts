// Whether anyone can see the canvas. A panel can be hidden in three ways the page can observe: the app window is hidden
// (`document.hidden`), the frame is scrolled or collapsed out of view (IntersectionObserver), or it is given no size.
export function watchVisibility(target: Element, onChange: (visible: boolean) => void): () => void {
  let intersecting = true
  let sized = window.innerWidth > 0 && window.innerHeight > 0
  let last: boolean | null = null
  const compute = (): void => {
    const visible = !document.hidden && intersecting && sized
    if (visible === last) return
    last = visible
    onChange(visible)
  }
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) intersecting = entry.isIntersecting
    compute()
  })
  io.observe(target)
  const resize = (): void => {
    sized = window.innerWidth > 0 && window.innerHeight > 0
    compute()
  }
  document.addEventListener('visibilitychange', compute)
  window.addEventListener('resize', resize)
  window.addEventListener('pagehide', compute)
  compute()
  return () => {
    io.disconnect()
    document.removeEventListener('visibilitychange', compute)
    window.removeEventListener('resize', resize)
    window.removeEventListener('pagehide', compute)
  }
}
