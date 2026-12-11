// The pull request entry flow. It reads one GitHub pull request, pinned to its current base and head commits, through the
// desktop app or the Copilot canvas. Nothing here can write to GitHub.
import { useMemo, useState, type FormEvent, type ReactElement } from 'react'
import { parsePrReference, prKey, shortSha } from '@core/pr'
import type { RepoInfo } from '@core/gitTypes'
import { cancelOpen, canReadPullRequests, openPullRequest, setDraft } from '../prActions'
import { native } from '../bridge'
import { ModalShell } from '../components/Modal'
import { Glyph } from '../components/glyphs'
import { getState, useTrace } from '../store'

export function PrDialog(): ReactElement {
  const work = useTrace((s) => s.pr.work)
  const opened = useTrace((s) => s.pr.opened)
  const draft = useTrace((s) => s.pr.draft)
  const [text, setText] = useState(draft.reference)
  const [clone, setClone] = useState<RepoInfo | null>(draft.clone)
  const [picking, setPicking] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)
  const readable = canReadPullRequests()
  const busy = work.status !== 'idle'
  const parsed = useMemo(() => (text.trim() ? parsePrReference(text) : null), [text])
  const typed = text.trim().length > 0

  const chooseClone = async (): Promise<void> => {
    if (!native) return
    setPicking(true)
    setPickError(null)
    try {
      const result = await native.pickRepo(getState().handle)
      if (!result.ok) setPickError(result.error.message)
      else if (result.value) {
        setClone(result.value)
        setDraft(text, result.value)
      }
    } finally {
      setPicking(false)
    }
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy || !readable || !parsed) return
    void openPullRequest(text, clone)
  }

  return (
    <ModalShell title="Open a pull request" wide>
      <form className="pr-form" onSubmit={submit} noValidate>
        <p className="note pr-lede">
          TRACE pins one base and head revision of a GitHub pull request and shows its changed files, review threads and discussion next to its architecture. It only reads from GitHub, through the GitHub CLI you are already signed in with. It never posts, replies, resolves or approves.
        </p>

        {!readable && (
          <div className="callout callout-amber" role="status">
            <Glyph name="alert" size={16} />
            <div>
              <p className="callout-title">This page cannot read GitHub</p>
              <p>Pull requests are read by the TRACE desktop app or the Copilot canvas. Open one of those to continue.</p>
            </div>
          </div>
        )}

        <label className="pr-field">
          <span className="pr-label">Pull request</span>
          <input
            type="text"
            className="pr-input"
            data-autofocus
            value={text}
            placeholder="https://github.com/owner/repo/pull/123 or owner/repo#123"
            spellCheck={false}
            autoComplete="off"
            disabled={busy || !readable}
            aria-describedby="pr-parse"
            aria-invalid={typed && !parsed ? true : undefined}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <p id="pr-parse" className="pr-parse" data-state={!typed ? 'idle' : parsed ? 'ok' : 'bad'} aria-live="polite">
          {!typed ? 'A pull request address, or owner/repo#number.' : parsed ? `Reads ${prKey(parsed)}` : 'That is not a pull request address. Use https://github.com/owner/repo/pull/123 or owner/repo#123.'}
        </p>

        <div className="pr-field">
          <span className="pr-label">Local clone (optional)</span>
          <p className="note">
            The architecture map needs a clone that already holds the pull request&apos;s commits, and a clone also answers file reads without asking GitHub. TRACE never fetches into it or changes it.
          </p>
          <div className="pr-clone">
            <button type="button" className="button" onClick={() => void chooseClone()} disabled={busy || picking || !readable}>
              <Glyph name="folder" size={14} />
              {clone ? 'Choose a different clone…' : 'Choose a local clone…'}
            </button>
            {clone && (
              <>
                <span className="pr-clone-name" title={clone.name}>
                  {clone.name}
                </span>
                <button
                  type="button"
                  className="link-button"
                  disabled={busy}
                  onClick={() => {
                    setClone(null)
                    setDraft(text, null)
                  }}
                >
                  Don&apos;t use it
                </button>
              </>
            )}
          </div>
          {pickError && <p className="error-note">{pickError}</p>}
        </div>

        {work.error && (
          <div className="callout callout-amber" role="alert">
            <Glyph name="alert" size={16} />
            <div>
              <p className="callout-title">The pull request was not opened</p>
              <p>{work.error.message}</p>
            </div>
          </div>
        )}

        {opened && (
          <p className="note">
            {opened.snapshot.key} at {shortSha(opened.snapshot.headSha)} is open now. Opening another pull request closes it.
          </p>
        )}

        <div className="session-actions">
          {busy ? (
            <>
              <span className="pr-working" role="status">
                <Glyph name="clock" size={14} />
                Reading the pull request from GitHub…
              </span>
              <button type="button" className="button" onClick={cancelOpen}>
                Cancel
              </button>
            </>
          ) : (
            <button type="submit" className="button" disabled={!readable || !parsed}>
              <Glyph name="repo" size={14} />
              Open pull request
            </button>
          )}
        </div>
      </form>
    </ModalShell>
  )
}
