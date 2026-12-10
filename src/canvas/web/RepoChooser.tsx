// The canvas's stand-in for the native folder dialog: a list of repositories the server knows about, by name and
// home-relative location. Choosing one sends only its id; the server holds the path.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react'
import type { RepoChoice } from '../protocol'
import { Glyph } from '../../renderer/src/components/glyphs'
import { canvasApi } from './install'
import { currentRepoChoice, settleRepoChoice, subscribeRepoChoice, type RepoChoiceRequest } from './repoChoice'

const ORIGIN_LABEL: Record<RepoChoice['origin'], string> = {
  session: 'Where this session worked',
  copilot: 'Named by Copilot',
  workspace: 'This Copilot session’s folder',
  recent: 'Used by a recent session'
}

function ChooserDialog({ request }: { request: RepoChoiceRequest }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)
  const [choices, setChoices] = useState<RepoChoice[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    const el = ref.current
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (el && !el.open) el.showModal()
    return () => {
      if (el?.open) el.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  useEffect(() => {
    let live = true
    void canvasApi.listRepositories(request.handle).then((result) => {
      if (!live) return
      if (result.ok) setChoices(result.value)
      else setError(result.error.message)
    })
    return () => {
      live = false
    }
  }, [request])

  const choose = async (choice: RepoChoice): Promise<void> => {
    setBusy(choice.id)
    setError(null)
    const opened = await canvasApi.openRepository(choice.id, request.handle)
    setBusy(null)
    if (opened.ok) settleRepoChoice({ ok: true, value: opened.value })
    else setError(opened.error.message)
  }
  const cancel = (): void => {
    // The dialog's close event can arrive after a newer request replaced this one; that one is not ours to cancel.
    if (currentRepoChoice() === request) settleRepoChoice({ ok: true, value: null })
  }

  return (
    <dialog
      ref={ref}
      className="modal"
      aria-labelledby="repo-chooser-title"
      onClose={cancel}
      onClick={(e) => {
        if (e.target === e.currentTarget) cancel()
      }}
    >
      <div className="modal-card">
        <div className="modal-head">
          <h2 id="repo-chooser-title">Choose a repository</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={cancel}>
            <Glyph name="close" size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="note">Repositories are read in place and never changed. To use another folder, ask Copilot to choose it for this panel.</p>
          {error && (
            <p className="error-note" role="alert">
              {error}
            </p>
          )}
          {choices === null && !error ? (
            <p className="empty-note" role="status">
              Looking for repositories…
            </p>
          ) : choices && choices.length === 0 ? (
            <p className="empty-note">No repository is known yet. Open a session that worked in one, or ask Copilot to choose one.</p>
          ) : (
            <ul className="repo-list" aria-label="Known repositories">
              {(choices ?? []).map((c) => (
                <li key={c.id}>
                  <button type="button" className="repo-row" disabled={busy !== null} aria-busy={busy === c.id} onClick={() => void choose(c)}>
                    <span className="session-title">{c.name}</span>
                    <span className="session-sub">
                      {c.label} · {ORIGIN_LABEL[c.origin]}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </dialog>
  )
}

export function RepoChooser(): ReactElement | null {
  const request = useSyncExternalStore(subscribeRepoChoice, currentRepoChoice)
  return request ? <ChooserDialog key={String(request.handle)} request={request} /> : null
}
