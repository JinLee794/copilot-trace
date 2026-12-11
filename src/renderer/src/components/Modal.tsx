// The shell every modal dialog shares. It uses the platform <dialog> element, so focus is trapped, Escape closes it and
// focus returns to whatever opened it.
import { useEffect, useRef, type ReactElement, type ReactNode } from 'react'
import { setState } from '../store'
import { Glyph } from './glyphs'

export function ModalShell({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!el.open) el.showModal()
    el.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    return () => {
      if (el.open) el.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  const close = (): void => setState({ dialog: null })
  return (
    <dialog
      ref={ref}
      className="modal"
      data-wide={wide ? '' : undefined}
      aria-labelledby="modal-title"
      onClose={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="modal-card">
        <div className="modal-head">
          <h2 id="modal-title">{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={close}>
            <Glyph name="close" size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </dialog>
  )
}
