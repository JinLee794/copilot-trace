// A stand-in for the GitHub CLI, used by tests/github.test.ts. It never touches the network or any account: it records the
// arguments it was started with and prints whatever the test asked for in FAKE_GH_SCENARIO (JSON).
import { appendFileSync } from 'node:fs'

const scenario = JSON.parse(process.env.FAKE_GH_SCENARIO ?? '{}')
const log = (entry) => {
  if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...entry })}\n`)
}

process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

const SEEN_ENV = ['GH_PROMPT_DISABLED', 'GH_NO_UPDATE_NOTIFIER', 'NO_COLOR', 'GH_PAGER', 'GH_REPO', 'DEBUG', 'GH_HOST']
log({ event: 'start', args: process.argv.slice(2), env: Object.fromEntries(SEEN_ENV.map((key) => [key, process.env[key] ?? null])) })

if (scenario.sleepMs) await new Promise((resolve) => setTimeout(resolve, scenario.sleepMs))

if (scenario.files) {
  const lines = []
  for (let i = 0; i < scenario.files; i++) {
    lines.push(JSON.stringify({ filename: `src/synthetic/file${i}.ts`, status: 'modified', additions: 1, deletions: 0, previous_filename: null, patched: true }))
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}
if (scenario.megabytes) {
  const chunk = Buffer.alloc(1024 * 1024, 120)
  for (let i = 0; i < scenario.megabytes; i++) process.stdout.write(chunk)
}
if (scenario.stdout !== undefined) process.stdout.write(scenario.stdout)
if (scenario.stderr) process.stderr.write(scenario.stderr)

log({ event: 'end' })
process.exitCode = scenario.code ?? 0
