// The fictional first-launch session. Every record, file and diff below is invented for this demo; nothing comes from
// a real Copilot session. The log is written in the same schema as real logs and goes through the real importer.
import { buildEvidence } from '../core/evidence'
import { importText } from '../core/importer'
import type { ParsedSession, RawEvidence, RawRef } from '../core/types'

export const DEMO_NAME = 'Session refresh'
export const DEMO_LABEL = 'Fictional demo — synthetic data'
export const DEMO_NOTICE = 'This session was written for the demo. Nothing in it was recorded from a real Copilot session.'
export const DEMO_CWD = '/workspace/acme-portal'

const START = Date.UTC(2026, 0, 14, 14, 20, 0)

type Data = Record<string, unknown>

/** Source text of the fictional repository, before and after the session. Shared by the log and the change set. */
// Two fictional changes the demo log never names, so the review shows changes it cannot associate with the session
// (one of them a deletion). In a real repository these could come from other commits on the branch or edits made
// outside the session. `src/auth/legacyTimeout.ts` and `docs/auth.md` exist only in this list.
export const DEMO_UNRECORDED = [
  {
    path: 'docs/auth.md',
    before: '# Authentication\n\nSessions last 30 minutes.\n',
    after: '# Authentication\n\nSessions last 30 minutes and refresh while the app is in use.\n'
  },
  {
    path: 'src/auth/legacyTimeout.ts',
    before: '// Old idle timer, replaced by session refresh.\nexport const IDLE_LIMIT_MS = 30 * 60 * 1000\n',
    after: ''
  }
]

export const DEMO_SOURCES = {
  session: {
    path: 'src/auth/session.ts',
    before: `import { signToken } from './token'

export const SESSION_MS = 30 * 60 * 1000

export interface Session {
  userId: string
  token: string
  expiresAt: number
}

export function startSession(userId: string, now = Date.now()): Session {
  const expiresAt = now + SESSION_MS
  return { userId, token: signToken(userId, expiresAt), expiresAt }
}

export function isExpired(session: Session, now = Date.now()): boolean {
  return now >= session.expiresAt
}
`,
    after: `import { signToken } from './token'

export const SESSION_MS = 30 * 60 * 1000
export const REFRESH_WINDOW_MS = 5 * 60 * 1000

export interface Session {
  userId: string
  token: string
  expiresAt: number
}

export function startSession(userId: string, now = Date.now()): Session {
  const expiresAt = now + SESSION_MS
  return { userId, token: signToken(userId, expiresAt), expiresAt }
}

export function isExpired(session: Session, now = Date.now()): boolean {
  return now >= session.expiresAt
}

/** Renews a session that is about to expire. A session with time left is returned as it is. */
export function refreshSession(session: Session, now = Date.now()): Session {
  if (isExpired(session, now)) throw new Error('Session already expired')
  if (session.expiresAt - now > REFRESH_WINDOW_MS) return session
  const expiresAt = now + SESSION_MS
  return { ...session, token: signToken(session.userId, expiresAt), expiresAt }
}
`
  },
  routes: {
    path: 'src/api/routes.ts',
    before: `import { Router } from './router'
import { startSession } from '../auth/session'

export const routes = new Router()

routes.post('/login', (req) => {
  const session = startSession(req.body.userId)
  return { status: 200, body: session }
})
`,
    after: `import { Router } from './router'
import { refreshSession, startSession } from '../auth/session'

export const routes = new Router()

routes.post('/login', (req) => {
  const session = startSession(req.body.userId)
  return { status: 200, body: session }
})

routes.post('/session/refresh', (req) => {
  try {
    return { status: 200, body: refreshSession(req.body.session) }
  } catch {
    return { status: 401, body: { error: 'expired' } }
  }
})
`
  },
  client: {
    path: 'src/api/client.ts',
    before: `export async function login(userId: string): Promise<Response> {
  return fetch('/login', { method: 'POST', body: JSON.stringify({ userId }) })
}

export async function currentSession() {
  const res = await fetch('/session')
  return res.ok ? res.json() : null
}
`,
    after: `export async function login(userId: string): Promise<Response> {
  return fetch('/login', { method: 'POST', body: JSON.stringify({ userId }) })
}

export async function currentSession() {
  const res = await fetch('/session')
  return res.ok ? res.json() : null
}

export async function refreshSession() {
  const res = await fetch('/session/refresh', { method: 'POST' })
  return res.ok ? res.json() : null
}
`
  },
  app: {
    path: 'src/ui/App.tsx',
    before: `import { useEffect, useState } from 'react'
import { currentSession } from '../api/client'
import { LoginForm } from './LoginForm'

export function App() {
  const [signedIn, setSignedIn] = useState(false)
  useEffect(() => {
    void currentSession().then((s) => setSignedIn(Boolean(s)))
  }, [])
  return signedIn ? <main>Welcome back</main> : <LoginForm />
}
`,
    after: `import { useEffect, useState } from 'react'
import { currentSession, refreshSession } from '../api/client'
import { LoginForm } from './LoginForm'

export function App() {
  const [signedIn, setSignedIn] = useState(false)
  useEffect(() => {
    void currentSession().then((s) => setSignedIn(Boolean(s)))
  }, [])
  useEffect(() => {
    const renew = () => void refreshSession()
    window.addEventListener('focus', renew)
    return () => window.removeEventListener('focus', renew)
  }, [])
  return signedIn ? <main>Welcome back</main> : <LoginForm />
}
`
  },
  config: {
    path: 'config/session.json',
    before: `{
  "sessionMinutes": 30
}
`,
    after: `{
  "sessionMinutes": 30,
  "refreshWindowMinutes": 5
}
`
  },
  test: {
    path: 'tests/auth/refresh.test.ts',
    before: '',
    after: `import { describe, expect, it } from 'vitest'
import { SESSION_MS, refreshSession, startSession } from '../../src/auth/session'

describe('refreshSession', () => {
  it('keeps a session that still has plenty of time', () => {
    const session = startSession('u1', 0)
    expect(refreshSession(session, 60_000)).toBe(session)
  })

  it('renews a session close to expiring with the normal window', () => {
    const session = startSession('u1', 0)
    const later = SESSION_MS - 60_000
    expect(refreshSession(session, later).expiresAt).toBe(later + SESSION_MS)
  })

  it('refuses a session that already expired', () => {
    expect(() => refreshSession(startSession('u1', 0), SESSION_MS + 1)).toThrow()
  })
})
`
  }
} as const

const abs = (path: string): string => `${DEMO_CWD}/${path}`

class DemoLog {
  private t = START
  private seq = 0
  private readonly out: string[] = []

  /** Moves the clock to `seconds` after the session started. */
  at(seconds: number): this {
    this.t = START + Math.round(seconds * 1000)
    return this
  }

  event(type: string, data: Data = {}): this {
    this.out.push(JSON.stringify({ type, data, id: `demo-${String(++this.seq).padStart(4, '0')}`, timestamp: new Date(this.t).toISOString(), parentId: null }))
    return this
  }

  tool(id: string, name: string, args: Data, from: number, to: number, outcome: { text?: string; error?: string; exitCode?: number } = {}): this {
    this.at(from).event('tool.execution_start', { toolCallId: id, toolName: name, arguments: args, turnId: '0' })
    this.at(to)
    const failed = Boolean(outcome.error)
    return this.event('tool.execution_complete', {
      toolCallId: id,
      success: !failed,
      ...(outcome.text !== undefined ? { result: { content: outcome.text, detailedContent: outcome.text } } : {}),
      ...(outcome.error ? { error: { message: outcome.error, code: 'failed' } } : {}),
      ...(outcome.exitCode !== undefined ? { shellExecution: { exitCode: outcome.exitCode } } : {})
    })
  }

  say(seconds: number, content: string, phase: 'commentary' | 'final_answer' = 'commentary'): this {
    return this.at(seconds).event('assistant.message', { content, toolRequests: [], phase })
  }

  toString(): string {
    return this.out.join('\n')
  }
}

const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    length: {
      type: 'string',
      title: 'Session length',
      oneOf: [
        { const: 'keep', title: 'Keep 30 minutes' },
        { const: 'change', title: 'Change the length' }
      ]
    }
  }
}

const QUESTION = 'Keep the 30-minute session length, or change it as part of this work?'

/** The demo log as JSONL text, in the schema real Copilot CLI logs use. */
export function buildDemoLog(): string {
  const s = DEMO_SOURCES
  const log = new DemoLog()

  log.at(0).event('session.start', {
    sessionId: 'demo-session',
    version: 1,
    producer: 'copilot-agent',
    copilotVersion: 'demo',
    startTime: new Date(START).toISOString(),
    selectedModel: 'demo-model',
    context: { cwd: DEMO_CWD }
  })
  log.at(3.2).event('user.message', {
    content: [
      'People keep getting signed out in the middle of a task. Can you make the session refresh itself before it expires?',
      '',
      'Support says it mostly happens to people filling in long forms: the session runs out after 30 minutes and the next save fails. Keep the 30-minute length unless there is a good reason to change it, add tests for the refresh, and please leave the login flow alone.',
      '',
      'This is what the client logs when it happens:',
      '```',
      'POST /api/forms/draft 401 Unauthorized',
      '{"error":"expired","expiresAt":1767225600000}',
      '```'
    ].join('\n'),
    source: 'user'
  })
  log.at(4).event('assistant.turn_start', { turnId: '0' })
  log.say(6.1, "I'll start by finding where sessions get their expiry.")
  log.tool('c01', 'report_intent', { intent: 'Exploring session code' }, 6.4, 6.5, { text: 'Intent logged' })
  log.tool('c02', 'grep', { pattern: 'expiresAt', path: 'src', output_mode: 'content' }, 7.2, 7.9, {
    text: [
      'src/auth/session.ts:6:  expiresAt: number',
      'src/auth/session.ts:12:  const expiresAt = now + SESSION_MS',
      'src/auth/session.ts:16:  return now >= session.expiresAt',
      'src/auth/token.ts:9:export function signToken(userId: string, expiresAt: number): string {'
    ].join('\n')
  })
  log.tool('c03', 'view', { path: abs(s.session.path) }, 8.6, 8.9, { text: s.session.before })
  log.tool('c04', 'view', { path: abs('src/auth/token.ts') }, 9.4, 9.7, {
    text: "export function signToken(userId: string, expiresAt: number): string {\n  return `${userId}.${expiresAt}.demo-signature`\n}\n"
  })
  log.tool('c05', 'view', { path: abs(s.client.path) }, 10.1, 10.4, { text: s.client.before })
  log.tool('c06', 'view', { path: abs(s.config.path) }, 10.9, 11.1, { text: s.config.before })
  log.say(14, 'Sessions expire after a fixed window and nothing renews them. I will write the test first, then the refresh step.')

  log.tool('c07', 'skill', { skill: 'test-first' }, 15, 15.6, { text: 'Skill "test-first" loaded.' })
  log.at(15.7).event('skill.invoked', { name: 'test-first', path: abs('.agents/skills/test-first/SKILL.md'), source: 'project' })
  log.tool('c08', 'create', { path: abs(s.test.path), file_text: s.test.after }, 17, 17.5, { text: `Created ${s.test.path}` })

  const refreshFn = `
/** Renews a session that is about to expire. A session with time left is returned as it is. */
export function refreshSession(session: Session, now = Date.now()): Session {
  if (isExpired(session, now)) throw new Error('Session already expired')
  if (session.expiresAt - now > REFRESH_WINDOW_MS) return session
  const expiresAt = now + SESSION_MS * 2
  return { ...session, token: signToken(session.userId, expiresAt), expiresAt }
}`
  const isExpiredFn = `export function isExpired(session: Session, now = Date.now()): boolean {
  return now >= session.expiresAt
}`
  log.tool('c09', 'edit', { path: abs(s.session.path), old_str: isExpiredFn, new_str: `${isExpiredFn}\n${refreshFn}` }, 19.8, 20.2, { text: `Edited ${s.session.path}` })

  const loginRoute = `  const session = startSession(req.body.userId)
  return { status: 200, body: session }
})`
  const refreshRoute = `

routes.post('/session/refresh', (req) => {
  try {
    return { status: 200, body: refreshSession(req.body.session) }
  } catch {
    return { status: 401, body: { error: 'expired' } }
  }
})`
  log.tool('c10', 'edit', { path: abs(s.routes.path), old_str: `routes.post('/login', (req) => {\n  const session = startSession(req.body.userId);\n}`, new_str: `${loginRoute}${refreshRoute}` }, 22, 22.3, {
    error: 'No match found for the text to replace. The file may have changed or the text may differ in whitespace.'
  })
  log.tool('c11', 'view', { path: abs(s.routes.path) }, 23.5, 23.8, { text: s.routes.before })
  log.tool(
    'c12',
    'edit',
    {
      path: abs(s.routes.path),
      old_str: `import { startSession } from '../auth/session'`,
      new_str: `import { refreshSession, startSession } from '../auth/session'`
    },
    24.4,
    24.7,
    { text: `Edited ${s.routes.path}` }
  )
  log.tool('c13', 'edit', { path: abs(s.routes.path), old_str: `  return { status: 200, body: session }\n})`, new_str: `  return { status: 200, body: session }\n})${refreshRoute}` }, 25.2, 25.5, {
    text: `Edited ${s.routes.path}`
  })
  log.tool(
    'c14',
    'edit',
    { path: abs(s.client.path), old_str: `  return res.ok ? res.json() : null\n}\n`, new_str: `  return res.ok ? res.json() : null\n}\n\nexport async function refreshSession() {\n  const res = await fetch('/session/refresh', { method: 'POST' })\n  return res.ok ? res.json() : null\n}\n` },
    27,
    27.3,
    { text: `Edited ${s.client.path}` }
  )

  log.tool('c15', 'bash', { command: 'npm test -- refresh', description: 'Run the refresh tests' }, 28.6, 33.9, {
    text: [
      ' FAIL  tests/auth/refresh.test.ts > refreshSession > renews a session close to expiring with the normal window',
      'AssertionError: expected 5340000 to be 3540000 // Object.is equality',
      '',
      ' Test Files  1 failed (1)',
      '      Tests  1 failed | 2 passed (3)'
    ].join('\n'),
    exitCode: 1
  })

  // No record for 80 seconds: the importer reports this as a quiet gap, not as thinking.
  log.say(114, 'The refreshed session got two windows instead of one. Fixing the arithmetic.')
  log.tool('c16', 'edit', { path: abs(s.session.path), old_str: 'const expiresAt = now + SESSION_MS * 2', new_str: 'const expiresAt = now + SESSION_MS' }, 115.5, 115.9, {
    text: `Edited ${s.session.path}`
  })
  log.tool('c17', 'bash', { command: 'npm test -- refresh', description: 'Run the refresh tests' }, 117.2, 120.9, {
    text: [' ✓ tests/auth/refresh.test.ts (3 tests) 4ms', '', ' Test Files  1 passed (1)', '      Tests  3 passed (3)'].join('\n'),
    exitCode: 0
  })

  log.at(122).event('tool.execution_start', {
    toolCallId: 'c18',
    toolName: 'ask_user',
    arguments: { message: QUESTION, requestedSchema: QUESTION_SCHEMA },
    turnId: '0'
  })
  log.at(122.1).event('external_tool.requested', { requestId: 'r1', toolCallId: 'c18', toolName: 'ask_user' })
  log.at(217.3).event('human_response.recorded', {
    toolCallId: 'c18',
    response: { message: QUESTION, requestedSchema: QUESTION_SCHEMA, content: { length: 'keep' }, responseKind: 'accept' }
  })
  log.at(217.4).event('external_tool.completed', { requestId: 'r1' })
  log.at(217.5).event('tool.execution_complete', { toolCallId: 'c18', success: true, result: { content: 'User selected: Keep 30 minutes' } })

  log.say(219, 'Keeping 30 minutes. Next I will add a banner that asks people to stay signed in.')
  log.at(221).event('tool.execution_start', {
    toolCallId: 'c19',
    toolName: 'create',
    arguments: { path: abs('src/ui/SessionBanner.tsx'), file_text: "import { refreshSession } from '../api/client'\n" },
    turnId: '0'
  })
  log.at(224.5).event('abort', { reason: 'user_initiated' })
  log.at(231).event('user.message', { content: 'Actually, skip the banner. Just refresh quietly when the window regains focus.', source: 'user' })
  log.at(231.6).event('assistant.turn_start', { turnId: '1' })
  log.say(233, 'Understood. No banner; I will renew the session when the window gets focus.')
  log.tool('c20', 'view', { path: abs(s.app.path) }, 234, 234.3, { text: s.app.before })
  log.tool(
    'c21',
    'edit',
    {
      path: abs(s.app.path),
      old_str: `  return signedIn ? <main>Welcome back</main> : <LoginForm />`,
      new_str: `  useEffect(() => {\n    const renew = () => void refreshSession()\n    window.addEventListener('focus', renew)\n    return () => window.removeEventListener('focus', renew)\n  }, [])\n  return signedIn ? <main>Welcome back</main> : <LoginForm />`
    },
    236,
    236.4,
    { text: `Edited ${s.app.path}` }
  )
  log.tool('c22', 'bash', { command: 'npm test', description: 'Run the full test suite' }, 237.5, 242, {
    text: [' Test Files  5 passed (5)', '      Tests  24 passed (24)'].join('\n'),
    exitCode: 0
  })
  log.tool('c23', 'edit', { path: abs(s.config.path), old_str: `  "sessionMinutes": 30\n`, new_str: `  "sessionMinutes": 30,\n  "refreshWindowMinutes": 5\n` }, 244, 244.3, {
    text: `Edited ${s.config.path}`
  })
  log.say(246, 'Done. Sessions renew when the window regains focus and have under five minutes left. I changed the config after the last test run and did not run the tests again.', 'final_answer')
  log.at(246.5).event('assistant.turn_end', { turnId: '1' })
  return log.toString()
}

let cached: { text: string; bytes: Uint8Array } | undefined

function demoBytes(): { text: string; bytes: Uint8Array } {
  if (!cached) {
    const text = buildDemoLog()
    cached = { text, bytes: new TextEncoder().encode(text) }
  }
  return cached
}

/** The demo log run through the real importer. */
export function buildDemoSession(): ParsedSession {
  const { text, bytes } = demoBytes()
  return importText(text, { cwd: DEMO_CWD, source: { kind: 'demo', label: `${DEMO_NAME} (demo)`, size: bytes.length } })
}

/** Evidence for demo records, produced by the same pipeline the privileged reader uses for real files. */
export function demoEvidence(refs: RawRef[]): RawEvidence[] {
  const { bytes } = demoBytes()
  return refs.slice(0, 16).map((ref) => buildEvidence({ ref, bytes: bytes.slice(ref.offset, ref.offset + ref.length) }))
}
