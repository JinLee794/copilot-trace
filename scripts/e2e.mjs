// End-to-end check of the built app. It launches the real Electron app (out/main/index.js) through Playwright's Electron
// driver and uses it the way a person would: real clicks and key presses against the real window, nothing mocked.
//
//   npm run e2e                                      build, then run every check
//   npm run e2e -- --screenshot /tmp/trace-demo.png  also save a 1480x920 screenshot of the demo at its recorded question
//   npm run e2e -- --showcase-dir /tmp/trace-shots   also save Architecture, Final changes and dialogue screenshots
//   E2E_VERBOSE=1 npm run e2e                        also print what each step of the edge-case log showed
//
// Nothing here reads a real Copilot log. The checks use the committed synthetic fixture
// (tests/fixtures/edge-cases.events.jsonl), two throw-away Git repositories (one for Final changes, one tiny Node project for
// the Architecture tab) and throw-away session folders, all in the OS temp folder and removed at the end. The app is told
// where they are with three environment variables that only the main process
// reads (TRACE_SESSION_ROOT, TRACE_E2E_FILE, TRACE_E2E_REPO); the renderer never receives a path from the outside.
//
// The exit code is 1 when any check fails.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const argv = process.argv.slice(2)
const shotFlag = argv.indexOf('--screenshot')
const shotPath = shotFlag >= 0 ? (argv[shotFlag + 1] ? resolve(argv[shotFlag + 1]) : null) : null
const showcaseFlag = argv.indexOf('--showcase-dir')
const showcaseDir = showcaseFlag >= 0 ? (argv[showcaseFlag + 1] ? resolve(argv[showcaseFlag + 1]) : null) : null
const verbose = process.env.E2E_VERBOSE === '1'

if (shotFlag >= 0 && !shotPath) {
  console.error('--screenshot needs a file path, for example: npm run e2e -- --screenshot /tmp/trace-demo.png')
  process.exit(2)
}
if (showcaseFlag >= 0 && !showcaseDir) {
  console.error('--showcase-dir needs a directory path, for example: npm run e2e -- --showcase-dir /tmp/trace-shots')
  process.exit(2)
}
if (!existsSync(join(root, 'out', 'main', 'index.js'))) {
  console.error('The app is not built yet. Run "npm run e2e" (it builds first) or "npm run build".')
  process.exit(2)
}

const nodeRequire = createRequire(join(root, 'package.json'))
const { _electron: electron } = nodeRequire('playwright-core')
const executablePath = nodeRequire('electron')

/* ------------------------------------------------------------------ harness */

class Failure extends Error {}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const assert = (ok, message) => {
  if (!ok) throw new Failure(message)
}
const equal = (actual, expected, what) => {
  if (actual !== expected) throw new Failure(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
/** Several expectations at once, so one run shows everything that is wrong instead of only the first problem. */
const expectAll = (items) => {
  const bad = items.filter(([, ok]) => !ok).map(([what]) => what)
  if (bad.length > 0) throw new Failure(bad.join('\n'))
}

async function until(read, ok, what, timeout = 8000) {
  const end = Date.now() + timeout
  let last
  for (;;) {
    try {
      last = await read()
      if (ok(last)) return last
    } catch (error) {
      last = `threw: ${error.message}`
    }
    if (Date.now() > end) throw new Failure(`Timed out waiting for ${what}. Last value: ${JSON.stringify(last)}`)
    await sleep(60)
  }
}

const outcomes = []
async function check(name, fn) {
  const started = Date.now()
  try {
    await fn()
    outcomes.push({ name, ok: true })
    console.log(`  ok    ${name} (${Date.now() - started} ms)`)
  } catch (error) {
    outcomes.push({ name, ok: false, message: error.message })
    console.log(`  FAIL  ${name}\n${String(error.message).split('\n').map((line) => `          ${line}`).join('\n')}`)
  }
}

/* ------------------------------------------------------------------ fixtures */

const HERMETIC_GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=TRACE e2e', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...HERMETIC_GIT }
  })
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.error}`)
  return result.stdout
}

/** main + a feature branch that changes src/http.ts and adds src/retry.ts, plus uncommitted work that no recorded step names. */
function makeRepo(dir) {
  mkdirSync(join(dir, 'src'), { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'src', 'http.ts'), 'export async function get(url: string): Promise<string> {\n  const res = await fetch(url)\n  return res.text()\n}\n')
  writeFileSync(join(dir, 'src', 'util.ts'), 'export const noop = (): void => {}\n')
  writeFileSync(join(dir, 'README.md'), '# Fixture app\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'Base')
  git(dir, 'checkout', '-q', '-b', 'feature/retry')
  writeFileSync(
    join(dir, 'src', 'retry.ts'),
    'export async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {\n  let last: unknown\n  for (let i = 0; i < attempts; i++) {\n    try {\n      return await fn()\n    } catch (error) {\n      last = error\n    }\n  }\n  throw last\n}\n'
  )
  writeFileSync(join(dir, 'src', 'http.ts'), "import { retry } from './retry'\n\nexport async function get(url: string): Promise<string> {\n  const res = await retry(() => fetch(url))\n  return res.text()\n}\n")
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'Retry failed requests')
  writeFileSync(join(dir, 'README.md'), '# Fixture app\n\nNot touched by any recorded step.\n')
  writeFileSync(join(dir, 'notes.txt'), 'scratch\n')
}

const fingerprint = (path) => {
  const stat = statSync(path)
  return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), size: stat.size, mtimeMs: stat.mtimeMs }
}

/** A tiny Node project for the Architecture tab: one route, a client that calls it, a database pool, a Dockerfile and one broken import. */
function makeArchRepo(dir) {
  const files = {
    'package.json': `${JSON.stringify({ name: 'arch-fixture', version: '1.0.0', private: true, scripts: { start: 'node dist/server.js' }, dependencies: { express: '^4.19.0', pg: '^8.11.0' } }, null, 2)}\n`,
    'src/server.ts': "import express from 'express'\nimport { query } from './db/pool'\n\nconst app = express()\n\napp.get('/api/items', async (_req, res) => {\n  res.json(await query('select * from items'))\n})\n\napp.listen(3000)\n",
    'src/ui/client.ts': "import { label } from './broken'\n\nexport async function loadItems(): Promise<string[]> {\n  const res = await fetch('/api/items')\n  return (await res.json()).map(label)\n}\n",
    'src/ui/broken.ts': "import { x } from './missing'\n\nexport const label = (item: string): string => item + x\n",
    'src/db/pool.ts': "import { Pool } from 'pg'\n\nconst pool = new Pool()\n\nexport const query = (text: string) => pool.query(text)\n",
    Dockerfile: 'FROM node\nCOPY src ./src\nCMD ["node","dist/server.js"]\n'
  }
  git(dir, 'init', '-q', '-b', 'main')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'Tiny project')
}

/** Every file and folder under `dir` (the .git folder included) with its size, and the index by content: the app must leave all of it alone. */
function treeOf(dir) {
  const listing = []
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        listing.push(`${path.slice(dir.length)}/`)
        walk(path)
      } else listing.push(`${path.slice(dir.length)} ${statSync(path).size}`)
    }
  }
  walk(dir)
  const index = join(dir, '.git', 'index')
  return {
    listing: listing.sort(),
    index: existsSync(index) ? createHash('sha256').update(readFileSync(index)).digest('hex') : null,
    head: git(dir, 'rev-parse', 'HEAD').trim(),
    refs: git(dir, 'for-each-ref'),
    // --no-optional-locks keeps this script's own look from refreshing the index it is checking
    status: git(dir, '--no-optional-locks', 'status', '--porcelain')
  }
}

/* ------------------------------------------------------------------ the run */

const work = mkdtempSync(join(tmpdir(), 'trace-e2e-'))
const repoDir = join(work, 'repo')
const sessionRoot = join(work, 'sessions')
const SESSION_ID = '11111111-2222-4333-8444-555555555555'
const sessionDir = join(sessionRoot, SESSION_ID)
const fixture = join(root, 'tests', 'fixtures', 'edge-cases.events.jsonl')

makeRepo(repoDir)
mkdirSync(sessionDir, { recursive: true })
copyFileSync(fixture, join(sessionDir, 'events.jsonl'))
writeFileSync(
  join(sessionDir, 'workspace.yaml'),
  [
    `id: ${SESSION_ID}`,
    'name: Retry fixture',
    `cwd: ${repoDir}`,
    `git_root: ${repoDir}`,
    'repository: example/fixture-app',
    'branch: feature/retry',
    'created_at: 2026-03-03T10:00:00.000Z',
    'updated_at: 2026-03-03T10:02:28.000Z',
    ''
  ].join('\n')
)

const sourceFiles = [fixture, join(sessionDir, 'events.jsonl'), join(sessionDir, 'workspace.yaml')]
const filesBefore = sourceFiles.map(fingerprint)
const listingBefore = [readdirSync(dirname(fixture)).sort().join(','), readdirSync(sessionDir).sort().join(',')]
const repoSnapshot = () => ({
  head: git(repoDir, 'rev-parse', 'HEAD').trim(),
  refs: git(repoDir, 'for-each-ref'),
  status: git(repoDir, 'status', '--porcelain'),
  indexLock: existsSync(join(repoDir, '.git', 'index.lock'))
})
const repoBefore = repoSnapshot()

// A second throw-away repository for the Architecture tab, and the session that was "run" in it (written once the first session has been listed).
const archRepoDir = join(work, 'arch-repo')
const ARCH_SESSION_ID = '66666666-7777-4888-8999-000000000000'
const archSessionDir = join(sessionRoot, ARCH_SESSION_ID)
mkdirSync(archRepoDir, { recursive: true })
makeArchRepo(archRepoDir)
const archBefore = treeOf(archRepoDir)

const launchEnv = { ...process.env, TRACE_SESSION_ROOT: sessionRoot, TRACE_E2E_FILE: fixture, TRACE_E2E_REPO: repoDir, ...HERMETIC_GIT }
delete launchEnv.ELECTRON_RUN_AS_NODE

let app
let page
const problems = []
let expectBlocked = false
const perfRows = []

/* ---- page helpers */

const slider = () =>
  page.evaluate(() => {
    const el = document.querySelector('.timeline[role="slider"]')
    if (!el) return null
    return { now: Number(el.getAttribute('aria-valuenow')), max: Number(el.getAttribute('aria-valuemax')), text: el.getAttribute('aria-valuetext') ?? '' }
  })
const perf = () => page.evaluate(() => (window.__trace?.perf ? { ...window.__trace.perf } : null))
const asking = () => page.evaluate(() => document.querySelector('.transport-caption')?.hasAttribute('data-asking') ?? false)
const tabNow = () => page.evaluate(() => document.querySelector('nav[aria-label="Views"] button[aria-current="page"]')?.textContent?.trim() ?? null)
const dialogOpen = () => page.evaluate(() => Boolean(document.querySelector('dialog[open]')))
const evidenceIsOpen = () => page.evaluate(() => document.querySelector('aside[aria-label="Selected event"] details.evidence')?.open ?? false)

async function press(key) {
  await page.evaluate(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body) active.blur()
  })
  await page.keyboard.press(key)
}

/** The evidence section starts open and E toggles it, so only press when it is not already in the wanted state. */
async function showEvidence(open) {
  if ((await evidenceIsOpen()) !== open) await press('e')
  await until(evidenceIsOpen, (now) => now === open, `the evidence to be ${open ? 'open' : 'closed'}`)
}

/** Waits until the scene has stopped drawing, which is how an idle, demand-driven renderer should behave. */
async function settled(quietMs = 700, timeout = 9000) {
  const end = Date.now() + timeout
  let last = (await perf())?.frames ?? 0
  let since = Date.now()
  while (Date.now() < end) {
    await sleep(100)
    const now = (await perf())?.frames ?? 0
    if (now !== last) {
      last = now
      since = Date.now()
    } else if (Date.now() - since >= quietMs) return last
  }
  throw new Failure('The scene kept drawing frames and never went idle.')
}

async function sizeTo(width, height) {
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size.width, size.height), { width, height })
  await until(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), ([w, h]) => w === width && h === height, `the window to become ${width}x${height}`)
  await settled()
}

const inspector = () =>
  page.evaluate(() => {
    const root = document.querySelector('aside[aria-label="Selected event"]')
    if (!root) return null
    const text = (selector) => root.querySelector(selector)?.textContent?.trim() ?? ''
    return {
      title: text('.insp-title'),
      sub: text('.insp-sub'),
      text: root.innerText,
      pills: [...root.querySelectorAll('.pill')].map((e) => e.textContent.trim()),
      facts: Object.fromEntries([...root.querySelectorAll('dl.facts dt')].map((dt) => [dt.textContent.trim(), dt.nextElementSibling?.textContent?.trim() ?? ''])),
      flags: [...root.querySelectorAll('ul.flags li.flag')].map((f) => ({ prov: f.querySelector('.prov')?.textContent?.trim() ?? '', label: f.querySelector('.flag-label')?.textContent?.trim() ?? '', text: f.textContent.trim() })),
      question: root.querySelector('section[aria-label="Recorded question"]')?.textContent?.trim() ?? null,
      chosen: [...root.querySelectorAll('.option.chosen')].map((e) => e.textContent.trim()),
      evidenceOpen: root.querySelector('details.evidence')?.open ?? false,
      evidenceSummary: root.querySelector('details.evidence summary')?.textContent?.trim() ?? '',
      evidence: [...root.querySelectorAll('.ev-record')].map((r) => ({
        where: r.querySelector('.ev-where')?.textContent?.trim() ?? '',
        type: r.querySelector('.ev-type')?.textContent?.trim() ?? '',
        note: r.querySelector('.ev-note')?.textContent?.trim() ?? '',
        json: r.querySelector('pre.ev-json')?.textContent ?? ''
      }))
    }
  })

/** The dialogue box in a region (the replay stage or the review board), or null when no line is up. */
const dialogue = (scope = 'section.stage') =>
  page.evaluate((where) => {
    const region = document.querySelector(where)
    const el = region?.querySelector('.dlg')
    if (!el) return null
    const text = (selector) => el.querySelector(selector)?.textContent?.trim() ?? ''
    const rect = (node) => {
      const r = node.getBoundingClientRect()
      return { x: r.x, y: r.y, r: r.right, b: r.bottom }
    }
    const body = el.querySelector('.dlg-text')
    const all = body?.textContent ?? ''
    const ghost = body?.querySelector('.dlg-ghost')?.textContent ?? ''
    return {
      speaker: el.dataset.speaker,
      typing: el.hasAttribute('data-typing'),
      open: el.hasAttribute('data-open'),
      tag: text('.dlg-tag').replace(/\s+/g, ' '),
      text: all.trim(),
      typed: all.trim().length - ghost.length,
      // Layout height, not the bounding box: the box is tilted, and a rotated box has a taller bounding rectangle.
      lines: body ? Math.round(body.offsetHeight / parseFloat(getComputedStyle(body).lineHeight)) : 0,
      prov: text('.dlg-prov'),
      why: text('.dlg-why'),
      more: text('.dlg-more'),
      full: el.querySelector('.dlg-full')?.textContent ?? '',
      announced: region.querySelector('p[aria-live="polite"]')?.textContent?.trim() ?? '',
      box: rect(el.querySelector('.dlg-box')),
      stage: rect(region)
    }
  }, scope)
const inside = (a, b) => a.x >= b.x - 1 && a.y >= b.y - 1 && a.r <= b.r + 1 && a.b <= b.b + 1

async function setting(group, name) {
  await page.click('button[aria-label="Display settings"]')
  await page.click(`[role="group"][aria-label="${group}"] button:text-is("${name}")`)
  await page.keyboard.press('Escape')
}
const setMotion = (name) => setting('Motion', name)

const chip = (name) => page.locator('[role="toolbar"][aria-label="Filters"] .chip', { hasText: name })
const toggle = (name) => page.locator('[role="toolbar"][aria-label="Filters"] .filter-toggle', { hasText: name })
const tabButton = (name) => page.locator('nav[aria-label="Views"] button', { hasText: name })
const cameraButton = (name) => page.locator('[role="group"][aria-label="Camera"] button', { hasText: name })
const centreButton = (name) => page.locator('[role="group"][aria-label="Centre view"] button', { hasText: name })
const stageData = (key) => page.$eval('section.stage', (el, k) => el.dataset[k], key)

/* ---- Architecture tab helpers */

const lensButton = (name) => page.locator('.map-toolbar [role="group"][aria-label="Lens"] button', { hasText: name })
const tiltButton = (name) => page.locator('.map-toolbar [role="group"][aria-label="Tilt"] button', { hasText: name })
const listButton = (name) => page.locator('section.map-left [role="group"][aria-label="List"] button', { hasText: name })
const testsButton = () => page.locator('.map-toolbar button.chip-toggle', { hasText: 'Tests' })

/** What the map shows right now: counts, the pressed toolbar buttons, and enough of the drawing to tell two scenes apart. */
const mapNow = () =>
  page.evaluate(() => {
    const pressed = (label) => [...document.querySelectorAll(`.map-toolbar [role="group"][aria-label="${label}"] button[aria-pressed="true"]`)].map((b) => b.textContent.trim())
    const blocks = [...document.querySelectorAll('.map-svg .map-block')]
    const tests = document.querySelector('.map-toolbar button.chip-toggle')
    return {
      blocks: blocks.length,
      slabs: document.querySelectorAll('.map-svg .map-slab').length,
      edges: document.querySelectorAll('.map-svg g.map-edge').length,
      changed: [...document.querySelectorAll('.map-svg .map-pin[data-kind="change"]')].map((p) => p.textContent.trim()),
      lens: pressed('Lens'),
      tilt: pressed('Tilt'),
      tests: tests ? tests.getAttribute('aria-pressed') === 'true' : null,
      viewBox: document.querySelector('.map-svg')?.getAttribute('viewBox') ?? '',
      shape: blocks.map((b) => b.querySelector('.face-top')?.getAttribute('points') ?? '').join('|'),
      focus: document.activeElement?.id ?? '',
      stop: document.querySelector('.map-svg .map-block[tabindex="0"]')?.id ?? '',
      parts: Number(document.querySelector('section.map-left .panel-meta')?.textContent?.replace(/\D/g, '')) || 0,
      title: document.querySelector('section.map-right h2')?.textContent?.trim() ?? ''
    }
  })
const mapRows = () =>
  page.$$eval('section.map-left .map-row', (rows) =>
    rows.map((r) => ({ title: r.querySelector('.map-row-title')?.textContent?.trim() ?? '', sub: r.querySelector('.map-row-sub')?.textContent?.trim() ?? '', badge: r.querySelector('.map-badge')?.textContent?.trim() ?? '' }))
  )
const mapCounts = () => page.$$eval('section.map-left .map-lists .map-count', (c) => c.map((x) => Number(x.textContent)))

/** A point on the front face of a block where a click really lands on that block and not on a connection drawn over it. */
const blockPoint = (id) =>
  page.evaluate((blockId) => {
    const el = document.getElementById(blockId)
    const r = el?.querySelector('.face-front')?.getBoundingClientRect()
    if (!el || !r) return null
    for (const fy of [0.5, 0.3, 0.7, 0.85]) {
      for (const fx of [0.5, 0.25, 0.75, 0.15, 0.85]) {
        const x = r.x + r.width * fx
        const y = r.y + r.height * fy
        if (document.elementFromPoint(x, y)?.closest('.map-block') === el) return { x, y }
      }
    }
    return null
  }, id)

/** Opens the Architecture tab and puts its controls back to their defaults, so every check starts from the same picture. */
async function openArchitecture() {
  if (await dialogOpen()) await page.keyboard.press('Escape')
  if ((await tabNow()) !== 'Architecture') await tabButton('Architecture').click()
  await page.waitForSelector('.map-svg .map-block')
  const now = await mapNow()
  if (now.title !== 'Inspector') await page.click('section.map-right .map-back')
  if (await page.$('.map-trace')) await page.click('.map-trace .link-button')
  if (now.lens[0] !== 'Overview') await lensButton('Overview').click()
  if (now.tilt[0] !== 'Tall') await tiltButton('Tall').click()
  if (now.tests) await testsButton().click()
  if ((await page.$eval('#trace-search', (el) => el.value)) !== '') await page.fill('#trace-search', '')
  await listButton('Parts').click()
  await until(mapNow, (m) => m.lens[0] === 'Overview' && m.tilt[0] === 'Tall' && m.tests !== true && m.title === 'Inspector', 'the map to be back at its defaults')
}

/** Brings the demo back to a known state: Process tab, scene view, default filters, overview camera, replay at the start. */
async function resetDemoView() {
  if (await dialogOpen()) await page.keyboard.press('Escape')
  if (await page.$('button[aria-label="Pause"]')) await page.click('button[aria-label="Pause"]')
  if ((await tabNow()) !== 'Process') await tabButton('Process').click()
  if ((await page.getAttribute('.timeline', 'data-group-mode')) !== 'off') await page.selectOption('select[aria-label="Group the timeline"]', 'off')
  if ((await stageData('view')) !== 'scene') await centreButton('Scene').click()
  if (await page.$('.link-button:has-text("Clear filters")')) await page.click('.link-button:has-text("Clear filters")')
  if ((await page.$eval('#trace-search', (el) => el.value)) !== '') await page.fill('#trace-search', '')
  await press('1')
  await press('Home')
  await until(slider, (s) => s?.now === 1 && s.max === 27, 'the demo to be back at its first step')
}

async function toQuestion() {
  await press('Home')
  for (let i = 0; i < 14 && !(await asking()); i++) {
    await press('k')
    await sleep(90)
  }
  assert(await asking(), 'The Next stop key never reached a recorded question.')
  await settled()
}

async function sample(label, ms = 2000) {
  const a = await perf()
  const t0 = Date.now()
  await sleep(ms)
  const b = await perf()
  const seconds = (Date.now() - t0) / 1000
  perfRows.push({ label, fps: ((b.frames - a.frames) / seconds).toFixed(1), intervalMs: Number(b.intervalMs).toFixed(1), drawCalls: b.drawCalls, triangles: b.triangles, cards: b.cards, driverMs: Number(b.driverMs).toFixed(2) })
  return b
}

const demoCheck = (name, fn) =>
  check(name, async () => {
    await resetDemoView()
    await fn()
  })

/* ------------------------------------------------------------------ main */

async function run() {
  app = await electron.launch({ executablePath, args: [root], cwd: root, env: launchEnv })
  page = await app.firstWindow()
  page.setDefaultTimeout(12000)
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !expectBlocked) problems.push(`console.error: ${message.text()}`)
  })
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size.width, size.height), { width: 1480, height: 920 })
  await page.waitForLoadState('domcontentloaded')
  await page.waitForSelector('.app')
  await page.waitForSelector('.stage canvas')
  await until(perf, (p) => p && p.frames > 0 && p.cards > 0, 'the first frames of the scene', 15000)
  await settled()

  console.log('\nFictional demo (first launch)')

  await check('first launch opens the fictional demo and says so everywhere it matters', async () => {
    const text = await page.evaluate(() => document.body.innerText)
    expectAll([
      ['the top bar does not carry a "Fictional demo" tag', await page.$('.tag-demo') !== null],
      ['the status bar does not say the data is synthetic', /synthetic data, nothing read from this computer/i.test(text)],
      ['the filter bar does not say "27 of 34 steps"', /27 of 34 steps/.test(text)]
    ])
    equal((await slider()).max, 27, 'steps on the timeline')
  })

  await check('the scene is a real WebGL canvas, and an idle scene draws nothing', async () => {
    const p = await perf()
    expectAll([
      [`scene not drawing: ${JSON.stringify(p)}`, p.frames > 0 && p.drawCalls > 0 && p.cards > 0],
      [`implausible draw calls ${p.drawCalls} / triangles ${p.triangles}`, p.drawCalls < 150 && p.triangles < 80000]
    ])
    const box = await page.$eval('.stage canvas', (c) => {
      const r = c.getBoundingClientRect()
      return { w: r.width, h: r.height }
    })
    assert(box.w > 400 && box.h > 250, `The canvas is too small: ${JSON.stringify(box)}`)
    const before = (await perf()).frames
    await sample('overview, idle', 1500)
    equal((await perf()).frames, before, 'frames drawn while nothing moved')
  })

  console.log('\nStory dialogue on the fictional demo')

  await demoCheck('the kickoff prompt opens the replay in a dialogue box, as recorded text cut at a word', async () => {
    const line = await until(() => dialogue(), (d) => d?.speaker === 'user', 'the kickoff dialogue at the start')
    expectAll([
      [`the tag reads "${line.tag}"`, /^You asked\s*00:0\d$/.test(line.tag)],
      [`the provenance reads "${line.prov}"`, line.prov === 'Recorded'],
      [`the footnote reads "${line.why}"`, /started the session/.test(line.why)],
      [`the excerpt reads "${line.text}"`, line.text.startsWith('People keep getting signed out') && line.text.endsWith('…')],
      ['a long prompt has no Show all control', line.more === 'Show all'],
      [`the announcer reads "${line.announced}"`, line.announced.startsWith('You asked: People keep getting signed out')],
      [`the box leaves the stage (${JSON.stringify(line.box)} in ${JSON.stringify(line.stage)})`, inside(line.box, line.stage)]
    ])
    await page.click('section.stage .dlg-more')
    const open = await until(() => dialogue(), (d) => d?.open && d.full.length > 0, 'the whole prompt')
    const shown = line.text.slice(0, -1)
    expectAll([
      ['the whole prompt does not start with the excerpt', open.full.replace(/\s+/g, ' ').startsWith(shown)],
      ['the excerpt was cut inside a word', /\s/.test(open.full.replace(/\s+/g, ' ').charAt(shown.length))],
      ['the pasted error is not kept as plain text', open.full.includes('\n') && open.full.length > line.text.length * 2],
      [`the open box leaves the stage (${JSON.stringify(open.box)})`, inside(open.box, open.stage)]
    ])
    await page.click('section.stage .dlg-more')
    await until(() => dialogue(), (d) => !d?.open, 'Show less')
  })

  await demoCheck('stepping types out a Copilot line from its own message; a click shows it whole; scrubbing back finds the kickoff', async () => {
    await setMotion('Full')
    await page.selectOption('select[aria-label="Playback speed"]', '1')
    await press('ArrowRight')
    await press('ArrowRight')
    const typing = await until(() => dialogue(), (d) => d?.speaker === 'copilot', 'a Copilot line two steps in', 4000)
    expectAll([
      ['the line is not being typed out', typing.typing && typing.typed < typing.text.length],
      [`the tag reads "${typing.tag}"`, /^Copilot said\s*00:0\d$/.test(typing.tag)],
      [`the provenance reads "${typing.prov}"`, typing.prov === 'Heuristic moment'],
      [`the footnote reads "${typing.why}"`, typing.why === 'First message after the request'],
      [`the line reads "${typing.text}"`, typing.text === "I'll start by finding where sessions get their expiry."]
    ])
    await page.click('section.stage .dlg-text')
    await until(() => dialogue(), (d) => d && !d.typing, 'a click to show the whole line', 600)
    await sleep(300)
    const whole = await dialogue()
    equal(whole.typing, false, 'still typing 300 ms after the click')
    equal(whole.typed, whole.text.length, 'characters shown 300 ms after the click')
    await press('Home')
    await until(() => dialogue(), (d) => d?.speaker === 'user', 'Home to bring back the kickoff')
    const box = await page.locator('.timeline[role="slider"]').boundingBox()
    await page.mouse.click(box.x + box.width * 0.62, box.y + box.height / 2)
    const scrubbed = await until(slider, (s) => s.now > 10, 'a click on the timeline to scrub past the middle')
    const there = await dialogue()
    assert(there === null || there.speaker !== 'user', `The kickoff is still up at position ${scrubbed.now}.`)
    await press('Home')
    await until(() => dialogue(), (d) => d?.speaker === 'user', 'scrubbing back to bring back the kickoff')
    await setMotion('System')
  })

  await demoCheck('the dialogue tag opens the recorded message in the inspector, even though replies are filtered out', async () => {
    await press('ArrowRight')
    await press('ArrowRight')
    await until(() => dialogue(), (d) => d?.speaker === 'copilot', 'the first Copilot line')
    await page.click('section.stage .dlg-tag')
    const ins = await until(inspector, (i) => /Opened from the dialogue/.test(i?.text ?? ''), 'the inspector to show the message behind the line')
    assert(/sessions get their expiry/.test(ins.text), `The inspector shows "${ins.title}" instead of the recorded message.`)
    await press('ArrowRight')
    await until(inspector, (i) => !/Opened from the dialogue/.test(i?.text ?? ''), 'moving the playhead to return the inspector to the selected step')
  })

  await demoCheck('with reduced motion a line appears whole at once', async () => {
    await setMotion('Reduced')
    for (let i = 0; i < 27 && !/failed step/.test((await dialogue())?.why ?? ''); i++) await press('ArrowRight')
    const line = await until(() => dialogue(), (d) => d?.speaker === 'copilot' && /failed step/.test(d.why), 'the line after the failed test run, seen for the first time', 1500)
    expectAll([
      ['the line is still being typed', !line.typing],
      [`only ${line.typed} of ${line.text.length} characters show`, line.typed === line.text.length]
    ])
    await setMotion('System')
  })

  await demoCheck('playing in Follow pauses where a Copilot line begins and resumes on Play; the setting turns it off', async () => {
    await page.selectOption('select[aria-label="Playback speed"]', '8')
    await press('2')
    await page.click('button[aria-label="Play"]')
    await page.waitForSelector('button[aria-label="Play"]', { timeout: 20000 })
    const stopped = await slider()
    const line = await dialogue()
    expectAll([
      [`playback stopped at position ${stopped.now} without a Copilot line`, line?.speaker === 'copilot'],
      ['playback ran on to the recorded question instead', !(await asking())],
      [`playback stopped at the end (${stopped.now})`, stopped.now < stopped.max]
    ])
    await page.click('button[aria-label="Play"]')
    await until(slider, (s) => s.now > stopped.now, 'Play to carry on past the dialogue stop')
    await page.click('button[aria-label="Pause"]').catch(() => {})
    await press('Home')
    await setting('Pause at dialogue', 'Never')
    await page.click('button[aria-label="Play"]')
    await until(asking, (v) => v === true, 'playback to run on to the recorded question', 30000)
    await setting('Pause at dialogue', 'In Follow')
    await press('1')
  })

  await demoCheck('the review board opens with the kickoff line and marks the beats that carry a Copilot note', async () => {
    await tabButton('Final changes').click()
    await page.waitForSelector('.cf-row')
    if (await page.$('button.review-back')) await page.click('button.review-back')
    await page.waitForSelector('svg.review-svg [id^="ri-"]')
    await press('Home')
    await until(() => dialogue('.review-canvas'), (d) => d?.speaker === 'user', 'the opening line on the board')
    await page.click('.review-canvas .dlg-text')
    await sleep(500)
    const opening = await dialogue('.review-canvas')
    const islands = await page.$$eval('svg.review-svg [id^="ri-"]', (els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.x, y: r.y, r: r.right, b: r.bottom })))
    const hit = islands.filter((i) => i.x < opening.box.r && i.r > opening.box.x && i.y < opening.box.b && i.b > opening.box.y + 24)
    expectAll([
      [`the opening tag reads "${opening.tag}"`, /^You asked/.test(opening.tag)],
      [`the board line is ${opening.lines} lines tall in a ${Math.round(opening.box.r - opening.box.x)} px box: "${opening.text}"`, opening.lines <= 2],
      [`the opening line covers ${hit.length} islands`, hit.length === 0]
    ])
    const noted = await page.$$('.beat-chip[data-note]')
    assert(noted.length >= 3, `Only ${noted.length} beats carry a Copilot note.`)
    await noted[1].click()
    const note = await until(() => dialogue('.review-canvas'), (d) => d?.speaker === 'copilot', 'the note of the picked beat')
    assert(note.prov === 'Heuristic moment' && note.why.length > 0, `The note has no heuristic label: ${JSON.stringify(note)}`)
    await noted[1].click()
    await until(() => page.$$('.beat-chip[aria-pressed="true"]'), (p) => p.length === 0, 'a second click to let go of the beat')
  })

  console.log('\nReplay on the fictional demo')

  await demoCheck('transport: play, pause, step, jump and scrub', async () => {
    await page.selectOption('select[aria-label="Playback speed"]', '8')
    await page.click('button[aria-label="Play"]')
    await until(slider, (s) => s.now > 1, 'playback to advance')
    await page.click('button[aria-label="Pause"]')
    await page.waitForSelector('button[aria-label="Play"]')
    const held = (await slider()).now
    await sleep(700)
    equal((await slider()).now, held, 'position after pausing')
    await press('ArrowRight')
    equal((await slider()).now, held + 1, 'position after stepping forward')
    await press('ArrowLeft')
    equal((await slider()).now, held, 'position after stepping back')
    await press('Shift+ArrowRight')
    equal((await slider()).now, held + 5, 'position after Shift+Right')
    await press('End')
    const last = await slider()
    equal(last.now, last.max, 'position after End')
    await press('Home')
    equal((await slider()).now, 1, 'position after Home')
    const box = await page.locator('.timeline[role="slider"]').boundingBox()
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2)
    const middle = await until(slider, (s) => s.now > 5 && s.now < s.max - 5, 'a click on the timeline to scrub to the middle')
    await page.focus('.timeline[role="slider"]')
    await page.keyboard.press('ArrowRight')
    equal((await slider()).now, middle.now + 1, 'the focused timeline owns the arrow keys')
    await page.keyboard.press('Home')
    equal((await slider()).now, 1, 'the focused timeline owns Home')
    await page.click('button[aria-label="Next stop"]')
    assert((await slider()).now > 1, 'Next stop did not move')
    await page.click('button[aria-label="Previous stop"]')
    equal((await slider()).now, 1, 'Previous stop should return to the start')
  })

  await demoCheck('speed: the select and the [ and ] keys agree', async () => {
    const speed = () => page.$eval('select[aria-label="Playback speed"]', (s) => s.value)
    await page.selectOption('select[aria-label="Playback speed"]', '1')
    equal(await speed(), '1', 'speed after choosing 1x')
    await press(']')
    equal(await speed(), '2', 'speed after ]')
    await press(']')
    equal(await speed(), '4', 'speed after ] again')
    await press('[')
    equal(await speed(), '2', 'speed after [')
  })

  await demoCheck('timeline: group by prompt, zoom to a group, go back, collapse the others, and cycle groupings by key', async () => {
    const view = () => page.$eval('.timeline[role="slider"]', (el) => ({ ...el.dataset, height: el.clientHeight }))
    const groupSelect = 'select[aria-label="Group the timeline"]'
    const plain = await view()
    equal(plain.groupMode, 'off', 'grouping before anyone asks for it')
    assert((await page.locator('button[role="switch"]:has-text("Focus")').isDisabled()), 'Focus should wait for a grouping')

    await page.selectOption(groupSelect, 'prompts')
    const grouped = await until(view, (v) => v.groupMode === 'prompts' && Number(v.groups) > 1, 'the prompt groups to appear')
    assert(grouped.height > plain.height, `The timeline did not grow to make room for the group band (${plain.height} to ${grouped.height}).`)
    equal(Number(grouped.zoom), 1, 'zoom after grouping')

    // A click on the group band zooms to that group and moves the playhead to its first step.
    const box = await page.locator('.timeline[role="slider"]').boundingBox()
    await page.mouse.click(box.x + box.width * 0.5, box.y + 38)
    const zoomed = await until(view, (v) => Number(v.zoom) > 1.05, 'a click on the group band to zoom in')
    assert(Number(zoomed.viewTo) - Number(zoomed.viewFrom) < Number(grouped.viewTo), 'The zoomed view still spans the whole session.')
    const back = page.locator('button[aria-label="Back to the previous view"]')
    assert(await back.isEnabled(), 'Back should be available after zooming to a group')
    await back.click()
    const restored = await until(view, (v) => Number(v.zoom) <= 1.01, 'Back to return to the whole session')
    equal(restored.viewFrom, '0', 'left edge after Back')
    assert(await back.isDisabled(), 'Back should be disabled with nothing left to undo')

    // A swept range on the band zooms to it, and Escape on the focused timeline undoes it.
    await page.mouse.move(box.x + box.width * 0.3, box.y + 38)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.55, box.y + 38, { steps: 6 })
    await page.mouse.up()
    await until(view, (v) => Number(v.zoom) > 1.05, 'a drag across the band to zoom to the range')
    await page.focus('.timeline[role="slider"]')
    await page.keyboard.press('Escape')
    await until(view, (v) => Number(v.zoom) <= 1.01, 'Escape to undo the zoom')

    // Focus squeezes every group but the one at the playhead.
    await press('Home')
    await page.click('button[role="switch"]:has-text("Focus")')
    const focused = await until(view, (v) => v.focus === 'on' && Number(v.focusGroup) >= 0, 'Focus to collapse the other groups')
    await page.focus('.timeline[role="slider"]')
    await page.keyboard.press('ArrowDown')
    const next = await until(view, (v) => Number(v.focusGroup) > Number(focused.focusGroup), 'Down to move Focus to the next group')
    assert(Number(next.focusGroup) === Number(focused.focusGroup) + 1, 'Down should move to the very next group')
    await page.click('button[role="switch"]:has-text("Focus")')
    await until(view, (v) => v.focus === 'off' && v.focusGroup === '-1', 'Focus to switch off')

    // G cycles the groupings and ends where it started; turning grouping off also turns Focus off.
    const seen = []
    for (let i = 0; i < 4; i++) {
      await press('g')
      seen.push((await until(view, (v) => v.groupMode !== (seen.at(-1) ?? 'prompts'), 'G to change the grouping')).groupMode)
    }
    equal(seen.join(','), 'sessions,agents,days,off', 'groupings after G four times')
    await press('c')
    await until(view, (v) => v.groupMode === 'prompts' && v.focus === 'on', 'C to start grouping by prompt with Focus on')
    await page.selectOption(groupSelect, 'off')
    await until(view, (v) => v.groupMode === 'off' && v.focus === 'off', 'ungrouping to turn Focus off too')
    equal((await view()).height, plain.height, 'timeline height once ungrouped')
  })

  await demoCheck('playing from the start stops by itself at the recorded question', async () => {
    await page.selectOption('select[aria-label="Playback speed"]', '8')
    await page.click('button[aria-label="Play"]')
    await until(asking, (v) => v === true, 'playback to pause at the recorded question', 30000)
    await page.waitForSelector('button[aria-label="Play"]')
    const ins = await until(inspector, (i) => i?.question, 'the inspector to show the recorded question')
    expectAll([
      ['the question text is missing', /\?/.test(ins.question)],
      ['no recorded answer is marked', /Recorded answer/.test(ins.question) && ins.chosen.length > 0],
      ['the replay-only banner is missing', /Replay only/.test(ins.question)],
      ['the "Paused" pill is missing', ins.pills.some((p) => /Paused/i.test(p))],
      ['the wait is not stated', /Waited for the user/.test(JSON.stringify(ins.facts))]
    ])
  })

  await demoCheck('camera: overview, follow and inspect by button and by key, with the follow switch in step', async () => {
    const mode = () => stageData('mode')
    const zoomed = async () => {
      await settled()
      return (await perf()).zoom
    }
    await press('Home')
    await press('1')
    equal(await mode(), 'overview', 'mode after 1')
    const overview = await zoomed()
    await press('2')
    equal(await mode(), 'follow', 'mode after 2')
    const follow = await zoomed()
    assert(follow > overview * 1.3, `Follow should sit closer than Overview (zoom ${overview} vs ${follow})`)
    equal(await page.getAttribute('button[role="switch"]', 'aria-checked'), 'true', 'follow switch while following')
    await press('3')
    equal(await mode(), 'inspect', 'mode after 3')
    await cameraButton('Overview').click()
    equal(await mode(), 'overview', 'mode after clicking Overview')
    await cameraButton('Follow').click()
    equal(await mode(), 'follow', 'mode after clicking Follow')
    await press('f')
    equal(await mode(), 'overview', 'F should leave follow')
    equal(await page.getAttribute('button[role="switch"]', 'aria-checked'), 'false', 'follow switch after F')
    await page.click('button[role="switch"]')
    equal(await mode(), 'follow', 'mode after the Follow Copilot switch')
    // Inspect leaves the camera where it is, so jumping to the end puts the head off screen and "Find Copilot" brings it back.
    await press('Home')
    await press('3')
    await press('End')
    await until(() => stageData('headOff'), (v) => v === 'true', 'the head to leave the view after jumping to the end in inspect mode')
    await page.click('.find-copilot')
    equal(await mode(), 'follow', 'mode after Find Copilot')
    await until(() => stageData('headOff'), (v) => v === 'false', 'the head to be back in view')
    await press('1')
    await settled()
    const box = await page.locator('section.stage').boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    // A plain wheel travels along the time axis and hands the camera to the user (inspect).
    const startX = (await perf()).cameraX
    await page.mouse.wheel(0, 600)
    await until(mode, (m) => m === 'inspect', 'a wheel turn to switch to inspect')
    await settled()
    assert(Math.abs((await perf()).cameraX - startX) > 0.5, `the camera did not travel along the time axis (x ${startX} to ${(await perf()).cameraX})`)
    // Control + wheel is how a trackpad pinch arrives, and it zooms.
    const before = (await perf()).zoom
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -300)
    await page.keyboard.up('Control')
    await settled()
    assert((await perf()).zoom > before, `zoom did not grow after Control + wheel (${before} to ${(await perf()).zoom})`)
    await press('1')
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 90, y + 12, { steps: 6 })
    await page.mouse.up()
    equal(await mode(), 'inspect', 'mode after dragging the scene')
  })

  await demoCheck('clicking a card in the scene selects its step', async () => {
    await settled()
    const target = 3
    const point = await page.evaluate((index) => window.__trace.screenOf(index), target)
    assert(point, `The card for step ${target + 1} is not on screen in the overview.`)
    const top = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, point)
    equal(top, 'CANVAS', 'what sits on top of the card')
    await page.mouse.click(point.x, point.y)
    await until(slider, (s) => s.now === target + 1, 'the click to select that card')
  })

  await demoCheck('filters: kind chips, failed only, file types, clear', async () => {
    const base = (await slider()).max
    const reads = chip('Reads')
    const readCount = Number((await reads.locator('.count').textContent()).replace(/\D/g, ''))
    assert(readCount > 0, 'The Reads chip has nothing to count.')
    await reads.click()
    await until(slider, (s) => s.max === base - readCount, `hiding ${readCount} reads to leave ${base - readCount} steps`)
    equal(await reads.getAttribute('aria-pressed'), 'false', 'the Reads chip after hiding reads')
    await reads.click()
    await until(slider, (s) => s.max === base, 'showing reads again')

    await toggle('Failed only').click()
    const failed = await until(slider, (s) => s.max >= 1 && s.max < base, 'failed-only to narrow the steps')
    const ins = await until(inspector, (i) => i?.pills.some((p) => /Failed/.test(p)), 'the selected step to be a failed one')
    assert(failed.max <= 6, `Failed only should leave a handful of steps, not ${failed.max}`)
    assert(ins.title !== '', 'the inspector is empty')
    await toggle('Failed only').click()
    await until(slider, (s) => s.max === base, 'failed-only to switch off')

    await page.locator('[role="toolbar"][aria-label="Filters"] .filter-toggle[aria-haspopup]', { hasText: 'File types' }).click()
    const options = page.locator('.ext-option')
    assert((await options.count()) >= 2, 'The file types menu lists fewer than two types.')
    await options.last().click()
    await until(slider, (s) => s.max < base, 'a file type to narrow the steps')
    await page.keyboard.press('Escape')
    await page.click('.link-button:has-text("Clear filters")')
    await until(slider, (s) => s.max === base, 'Clear filters to restore every step')
  })

  await demoCheck('search narrows the steps and Escape puts them back', async () => {
    const base = (await slider()).max
    await press('/')
    equal(await page.evaluate(() => document.activeElement?.id), 'trace-search', 'focus after pressing /')
    await page.keyboard.type('refresh')
    const hits = await until(slider, (s) => s.max < base, 'the search to filter the steps')
    assert(hits.max >= 1, 'A search for "refresh" found nothing in the demo.')
    await page.keyboard.press('Escape')
    await until(slider, (s) => s.max === base, 'Escape to clear the search')
    equal(await page.$eval('#trace-search', (el) => el.value), '', 'the search box after Escape')
  })

  await demoCheck('raw evidence is open by default, says where each record lives, and E toggles it', async () => {
    await toQuestion()
    const ins = await until(inspector, (i) => i?.evidenceOpen && i.evidence.length >= 1, 'the raw evidence to load')
    expectAll([
      [`no line number in "${ins.evidence[0].where}"`, /line \d+/i.test(ins.evidence[0].where)],
      ['the record type is missing', ins.evidence[0].type !== ''],
      ['the raw record is empty', ins.evidence[0].json.length > 10],
      [`the summary "${ins.evidenceSummary}" does not match the ${ins.evidence.length} records shown`, Number(ins.evidenceSummary.replace(/\D/g, '')) === ins.evidence.length]
    ])
    await showEvidence(false)
    await showEvidence(true)
  })

  await demoCheck('the flat list is a full alternative to the scene', async () => {
    const before = (await slider()).now
    await centreButton('List').click()
    equal(await until(() => stageData('view'), (v) => v === 'list', 'the list view'), 'list', 'centre view')
    equal(await page.$$eval('section.stage canvas', (c) => c.length), 0, 'canvases in the list view')
    const rows = page.locator('.stage-list [role="option"]')
    assert((await rows.count()) > 5, 'The flat list shows fewer than six steps.')
    equal((await slider()).now, before, 'position after switching to the list')
    await rows.nth(4).click()
    await until(slider, (s) => s.now !== before, 'a click on a list row to select that step')
    await centreButton('Scene').click()
    await page.waitForSelector('section.stage canvas')
    await until(perf, (p) => p && p.frames > 0 && p.cards > 0, 'the scene to draw again')
  })

  await demoCheck('display settings: reduced motion, render statistics and the help sheet', async () => {
    const resolved = () => page.evaluate(() => document.documentElement.dataset.motion ?? null)
    await page.click('button[aria-label="Display settings"]')
    await page.click('[role="group"][aria-label="Motion"] button:text-is("Reduced")')
    equal(await resolved(), 'reduce', 'motion setting after Reduced')
    // The setting itself redraws the scene once, so count from the frame count after it has gone quiet.
    await until(perf, (p) => p && p.frames > 0, 'the scene to be drawn')
    await settled()
    const frames = (await perf()).frames
    const here = (await slider()).now
    await press('ArrowRight')
    equal((await slider()).now, here + 1, 'the replay should still step with reduced motion on')
    await until(perf, (p) => p.frames > frames, 'the scene to draw the new step with reduced motion on')
    await page.click('[role="group"][aria-label="Motion"] button:text-is("Full")')
    equal(await resolved(), 'full', 'motion setting after Full')
    await page.click('[role="group"][aria-label="Motion"] button:text-is("System")')
    const system = await page.evaluate(() => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'full'))
    equal(await resolved(), system, 'motion setting after System (it follows the operating system)')
    await page.click('[role="group"][aria-label="Render statistics"] button:text-is("Shown")')
    await page.waitForSelector('dl.hud[aria-label="Render statistics"]')
    await page.click('[role="group"][aria-label="Render statistics"] button:text-is("Hidden")')
    await page.keyboard.press('Escape')
    await press('?')
    await page.waitForSelector('dialog[open]')
    assert(/Shortcuts and definitions/.test(await page.textContent('dialog[open] h2')), 'The help sheet did not open on ?.')
    await page.keyboard.press('Escape')
    await until(dialogOpen, (open) => !open, 'Escape to close the help sheet')
  })

  await demoCheck('display settings: Light, Dark and System repaint every surface and keep the replay where it is', async () => {
    const scheme = () => page.evaluate(() => document.documentElement.dataset.scheme ?? null)
    const ground = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    const timelineDrawing = () => page.evaluate(() => document.querySelector('.timeline canvas')?.toDataURL() ?? '')
    const stored = () => page.evaluate(() => localStorage.getItem('trace.theme'))
    const pressed = () => page.evaluate(() => [...document.querySelectorAll('[role="group"][aria-label="Theme"] button[aria-pressed="true"]')].map((b) => b.textContent.trim()))
    const inspectorTitle = () => page.evaluate(() => document.querySelector('aside[aria-label="Selected event"] .insp-title')?.textContent?.trim() ?? '')
    const choose = async (name, resolved) => {
      if (!(await page.$('.popover.settings'))) await page.click('button[aria-label="Display settings"]')
      await page.click(`[role="group"][aria-label="Theme"] button:text-is("${name}")`)
      await until(scheme, (s) => s === resolved, `the ${name} setting to resolve to ${resolved}`)
    }
    // The e2e profile is the app's own, so put back whatever the person had chosen.
    const before = await stored()
    const previous = before === 'light' || before === 'dark' ? before : 'system'
    try {
      for (let i = 0; i < 3; i++) await press('ArrowRight')
      await settled()
      const where = { slider: (await slider()).now, title: await inspectorTitle(), tab: await tabNow() }
      await choose('Light', 'light')
      await settled()
      const light = { ground: await ground(), timeline: await timelineDrawing() }
      const lightGpu = await perf()
      equal(await stored(), 'light', 'the saved setting after Light')
      equal(JSON.stringify(await pressed()), JSON.stringify(['Light']), 'pressed theme button after Light')
      await choose('Dark', 'dark')
      const dark = { ground: await ground(), timeline: await timelineDrawing() }
      await until(perf, (p) => p.frames > lightGpu.frames, 'the scene to draw again in the dark theme')
      await settled()
      const darkGpu = await perf()
      expectAll([
        ['the page background did not change with the theme', light.ground !== dark.ground],
        ['the timeline canvas was not redrawn for the dark theme', light.timeline !== '' && light.timeline !== dark.timeline],
        [`textures grew on a theme switch: ${lightGpu.textures} -> ${darkGpu.textures}`, darkGpu.textures <= lightGpu.textures],
        [`card textures grew on a theme switch: ${lightGpu.cardTextures} -> ${darkGpu.cardTextures}`, darkGpu.cardTextures <= lightGpu.cardTextures]
      ])
      equal(await stored(), 'dark', 'the saved setting after Dark')
      equal(JSON.stringify(await pressed()), JSON.stringify(['Dark']), 'pressed theme button after Dark')
      equal((await slider()).now, where.slider, 'playhead after switching theme')
      equal(await inspectorTitle(), where.title, 'selected step after switching theme')
      equal(await tabNow(), where.tab, 'tab after switching theme')
      const systemDark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)
      await choose('System', systemDark ? 'dark' : 'light')
      equal(await stored(), 'system', 'the saved setting after System')
    } finally {
      const again = { system: 'System', light: 'Light', dark: 'Dark' }[previous]
      if (!(await page.$('.popover.settings'))) await page.click('button[aria-label="Display settings"]')
      await page.click(`[role="group"][aria-label="Theme"] button:text-is("${again}")`)
      await page.keyboard.press('Escape')
    }
  })

  await demoCheck('the import report is honest about the demo', async () => {
    await page.click('.statusbar-report')
    await page.waitForSelector('dialog[open]')
    const text = await page.textContent('dialog[open]')
    expectAll([
      ['the report does not say nothing was read from this computer', /Nothing was read from this computer/.test(text)],
      ['the withheld-reasoning section is missing', /Withheld on purpose/.test(text)]
    ])
    await page.keyboard.press('Escape')
  })

  await demoCheck('Final changes works in the demo and labels its heuristics as heuristics', async () => {
    await tabButton('Final changes').click()
    await page.waitForSelector('.cf-row')
    const rows = await page.$$eval('.cf-row', (r) => r.map((x) => x.getAttribute('aria-label')))
    equal(rows.length, 8, 'changed files')
    const meta = await page.$eval('section[aria-label="Changed files"] .panel-meta', (e) => e.textContent)
    assert(/8 files/.test(meta) && /\+51/.test(meta) && /−6/.test(meta), `unexpected totals: ${meta}`)
    await page.click('.cf-row[aria-label*="config/session.json"]')
    const callout = await until(() => page.$eval('section[aria-label="File review"] .callout-amber', (e) => e.textContent).catch(() => null), (t) => t, 'the no-later-validation callout')
    expectAll([
      ['the callout does not say what is missing', /No later validation recorded/.test(callout)],
      ['the callout does not call itself a heuristic', /Heuristic/.test(callout)]
    ])
    await page.click('.segmented[aria-label="Show"] button:text-is("Base")')
    await page.waitForSelector('[aria-label="File text on the base side"], .review-view .diff-note')
    await page.click('.segmented[aria-label="Show"] button:text-is("Head")')
    await page.waitForSelector('[aria-label="File text on the head side"]')
    await page.click('.segmented[aria-label="Show"] button:text-is("Changes")')
    await page.waitForSelector('[aria-label="Changes to config/session.json"]')
    await page.click('button:has-text("Open last recorded edit")')
    equal(await until(tabNow, (t) => t === 'Process', 'the Process tab'), 'Process', 'tab after Open last recorded edit')
    const ins = await until(inspector, (i) => /session\.json/.test(`${i?.title} ${i?.sub} ${i?.text}`), 'the edit of session.json to be selected')
    assert(ins.title !== '', 'the inspector is empty')
  })

  await demoCheck('the review board shows what changed and the recorded beats, and drills down to evidence and the diff', async () => {
    await tabButton('Final changes').click()
    await page.waitForSelector('.cf-row')
    if (await page.$('button.review-back')) await page.click('button.review-back')
    await page.waitForSelector('svg.review-svg [id^="ri-"]')
    const summary = await page.$eval('section[aria-label="Review summary"]', (e) => e.innerText)
    expectAll([
      ['the summary does not say it is fictional', /fictional/i.test(summary)],
      ['the summary does not count the changed files', /8 files/.test(summary)],
      ['the summary does not say a missing check is missing', /No recorded check after the last edit/.test(summary)],
      ['the summary does not separate associations from authorship', /associat|named/i.test(summary)]
    ])
    const islands = await page.$$eval('svg.review-svg [id^="ri-"]', (els) => els.map((e) => ({ id: e.id, label: e.getAttribute('aria-label') ?? '', changed: e.hasAttribute('data-changed') })))
    const changed = islands.find((i) => i.changed)
    assert(changed, `No island says it changed: ${islands.map((i) => i.label).join(' | ')}`)
    await page.click(`#${changed.id}`, { force: true })
    await until(() => page.$eval(`#${changed.id}`, (e) => e.getAttribute('aria-pressed')), (v) => v === 'true', 'the island to be selected')
    const area = await until(() => page.$eval('section[aria-label="Review summary"]', (e) => e.innerText), (t) => /changed file/.test(t), 'the area detail')
    assert(/Files/.test(area), `The area detail reads "${area}".`)
    const before = (await slider()).now
    const chips = await page.$$('.beat-chip[data-beat]')
    assert(chips.length > 3, `Only ${chips.length} beat chips.`)
    await chips[3].click()
    const beat = await until(() => page.$eval('section[aria-label="Review summary"]', (e) => e.innerText), (t) => /Open in Process/.test(t), 'the beat detail')
    assert(/recorded|heuristic/i.test(beat), `The beat detail has no provenance: "${beat}".`)
    await until(slider, (s) => s.now !== before, 'the playhead to move to the beat')
    await page.click('.cf-row[aria-label*="src/auth/session.ts"]')
    await page.waitForSelector('section[aria-label="File review"]')
    await page.click('button.review-back')
    await page.waitForSelector('section[aria-label="Review summary"]')
    await page.click('.map-toolbar button:text-is("Replay")')
    await page.waitForSelector('.stage canvas')
    await page.click('.stage-title-switch button:text-is("Board")')
    await page.waitForSelector('svg.review-svg')
  })

  console.log('\nThe Architecture tab on the fictional demo repository')

  await demoCheck('Architecture draws the fictional repository, still says it is a demo, and never calls analysis recorded', async () => {
    await openArchitecture()
    const now = await mapNow()
    const groups = await page.$$eval('section.map-left section.map-group', (g) => g.map((x) => ({ label: x.getAttribute('aria-label'), rows: x.querySelectorAll('.map-row').length })))
    const quality = groups.find((g) => g.label === 'Tests & tooling')?.rows ?? 0
    const [parts, findings, entries] = await mapCounts()
    assert(now.blocks > 0, 'The map drew no blocks.')
    equal(now.parts, parts, 'the parts count in the header and on the Parts tab')
    equal(now.blocks, now.parts - quality, 'blocks drawn without the Tests tier (the Tests toggle is off)')
    equal(now.slabs, groups.length - (quality > 0 ? 1 : 0), 'tier slabs drawn without the Tests tier')
    assert(findings > 0 && entries > 0, `The left panel counts ${findings} findings and ${entries} entries.`)
    const label = await page.$eval('svg.map-svg', (s) => s.getAttribute('aria-label'))
    assert(label.includes('acme-portal') && label.includes(`${now.parts} parts`), `The map is labelled "${label}".`)
    const stats = await page.$eval('p.map-stats', (e) => e.textContent)
    assert(/acme-portal/.test(stats), `The stats line reads "${stats}".`)
    const marks = await page.evaluate(() => ({
      tag: document.querySelector('.tag-demo')?.textContent?.trim() ?? '',
      source: document.querySelector('.statusbar-source')?.textContent?.trim() ?? '',
      recorded: document.querySelectorAll('section.map-left .prov-recorded, section.map-right .prov-recorded').length,
      derived: document.querySelectorAll('section.map-right .prov-derived').length,
      heuristic: document.querySelectorAll('section.map-right .prov-heuristic').length
    }))
    expectAll([
      [`the top bar reads "${marks.tag}"`, /Fictional demo/.test(marks.tag)],
      [`the status bar reads "${marks.source}"`, /Fictional demo/.test(marks.source)],
      ['an analysis fact is marked Recorded', marks.recorded === 0],
      ['the overview has no Derived or Heuristic pills', marks.derived > 0 && marks.heuristic > 0]
    ])
  })

  await demoCheck('Architecture lists the cycle, the layering breach, the unresolved import and the seams', async () => {
    await openArchitecture()
    await listButton('Findings').click()
    const rows = await until(mapRows, (r) => r.length > 0, 'the findings list')
    const counts = await mapCounts()
    equal(rows.length, counts[1], 'finding rows against the Findings count')
    const text = rows.map((r) => `${r.title} ${r.sub}`).join('\n')
    expectAll([
      ['no cycle finding ("import each other")', /import each other/.test(text)],
      ['no layer finding ("imports ui")', /imports ui/.test(text)],
      ['no unresolved-import finding', /not there/.test(text)]
    ])
    const seams = await page.$$eval('section.map-right ul.map-links', (lists) =>
      lists.flatMap((l) => [...l.querySelectorAll('li')].map((li) => ({ name: li.querySelector('.map-link-main')?.textContent?.trim() ?? '', badge: li.querySelector('.map-badge')?.textContent?.trim() ?? '' })))
    )
    assert(
      seams.some((s) => /GET \/api\/reports/.test(s.name)),
      `The seams read ${JSON.stringify(seams.map((s) => s.name))}.`
    )
    assert(seams.some((s) => /No provider/.test(s.badge)), 'No seam is marked as having no provider.')
    await page.click('section.map-left .map-row:has-text("import each other")')
    await until(mapNow, (m) => m.title === 'Finding', 'the Finding inspector')
    assert(/import each other/.test(await page.textContent('section.map-right')), 'The Finding inspector does not describe the cycle.')
    await page.click('section.map-right .map-back')
    await until(mapNow, (m) => m.title === 'Inspector', 'the overview to return')
  })

  await demoCheck('Architecture lenses switch, and Request flow and Issues draw fewer connections than Overview', async () => {
    await openArchitecture()
    const names = await page.$$eval('.map-toolbar [role="group"][aria-label="Lens"] button', (b) => b.map((x) => x.textContent.trim()))
    equal(names.join(' | '), 'Overview | Request flow | Infrastructure | Issues | This session', 'the lenses')
    const seen = {}
    const notes = new Set()
    for (const name of names) {
      await lensButton(name).click()
      const m = await until(mapNow, (s) => s.lens.length === 1 && s.lens[0] === name, `the ${name} lens to be pressed`)
      seen[name] = m
      notes.add(await page.$eval('p.map-lens-note', (e) => e.textContent.trim()))
    }
    assert(seen['Request flow'].edges > 0, 'The Request flow lens drew no connections.')
    assert(seen['Request flow'].edges < seen.Overview.edges, `Request flow draws ${seen['Request flow'].edges} connections and Overview ${seen.Overview.edges}.`)
    assert(seen.Issues.edges < seen.Overview.edges, `Issues draws ${seen.Issues.edges} connections and Overview ${seen.Overview.edges}.`)
    equal(notes.size, names.length, 'distinct lens notes')
    await lensButton('Overview').click()
    const back = await until(mapNow, (s) => s.lens[0] === 'Overview' && s.edges === seen.Overview.edges, 'Overview to draw all its connections again')
    equal(back.blocks, seen.Overview.blocks, 'blocks after returning to Overview')
  })

  await demoCheck('Architecture: a block opens the Part inspector, tracing follows it, and Back returns to the overview', async () => {
    await openArchitecture()
    const id = (await mapNow()).stop
    assert(id.startsWith('map-block-'), `The map has no focusable block (${id}).`)
    const name = (await page.getAttribute(`#${id}`, 'aria-label')).split('. ')[0]
    const point = await blockPoint(id)
    assert(point, 'No point on the front face of the first block is free to click.')
    await page.mouse.click(point.x, point.y)
    await until(mapNow, (m) => m.title === 'Part', 'the Part inspector')
    equal(await page.getAttribute(`#${id}`, 'aria-pressed'), 'true', 'aria-pressed on the chosen block')
    equal(await page.$eval('section.map-right .insp-title', (e) => e.textContent.trim()), name, 'the inspector title')
    const reach = await page.$$eval('section.map-right [role="group"][aria-label="Trace connections"] button', (b) => b.map((x) => x.textContent.trim()))
    equal(reach.join(' | '), 'What it uses | What uses it | Both', 'the trace buttons')
    const why = await page.$eval('section.map-right section.block:has(h3:has-text("Why this tier")) .prov', (e) => e.textContent.trim())
    equal(why, 'Heuristic', 'the provenance of the tier')
    await page.click('section.map-right [aria-label="Trace connections"] button:text-is("Both")')
    await page.waitForSelector('.map-toolbar .map-trace')
    assert((await page.textContent('.map-toolbar .map-trace')).includes(name), 'The trace tag does not name the part.')
    await page.click('.map-toolbar .map-trace .link-button')
    await until(() => page.$('.map-trace').then(Boolean), (on) => !on, 'the trace to clear')
    await page.click('section.map-right .map-back')
    await until(mapNow, (m) => m.title === 'Inspector', 'the overview to return')
    equal(await page.getAttribute(`#${id}`, 'aria-pressed'), 'false', 'aria-pressed after Back')
  })

  await demoCheck('Architecture: arrow keys walk between blocks, Enter picks one, Escape lets go, + - 0 move the camera', async () => {
    await openArchitecture()
    const ids = await page.$$eval('.map-svg .map-block', (b) => b.map((x) => x.id))
    const walk = async (from, key) => {
      await page.focus(`#${from}`)
      await page.keyboard.press(key)
      return (await mapNow()).focus
    }
    const moved = {}
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowUp']) {
      for (const from of ids) {
        const to = await walk(from, key)
        if (to !== from && to.startsWith('map-block-')) {
          moved[key] = { from, to }
          break
        }
      }
      assert(moved[key], `${key} never moved the focus to another block.`)
    }
    const { from, to } = moved.ArrowRight
    equal(await walk(to, 'ArrowLeft'), from, 'focus after Right then Left')
    await page.keyboard.press('Enter')
    await until(mapNow, (m) => m.title === 'Part', 'Enter to open the Part inspector')
    equal(await page.getAttribute(`#${from}`, 'aria-pressed'), 'true', 'aria-pressed after Enter')
    await page.keyboard.press('Escape')
    await until(mapNow, (m) => m.title === 'Inspector', 'Escape to clear the pick')
    const width = (m) => Number(m.viewBox.split(' ')[2])
    const fitted = await mapNow()
    await page.keyboard.press('+')
    const closer = await until(mapNow, (m) => width(m) < width(fitted), 'the + key to zoom in')
    await page.keyboard.press('-')
    await until(mapNow, (m) => width(m) > width(closer), 'the - key to zoom out')
    await page.keyboard.press('0')
    await until(mapNow, (m) => m.viewBox === fitted.viewBox, 'the 0 key to fit the map again')
    await page.click('.map-toolbar [aria-label="Zoom in"]')
    await until(mapNow, (m) => width(m) < width(fitted), 'Zoom in to shrink the view')
    await page.click('.map-toolbar [aria-label^="Fit"]')
    await until(mapNow, (m) => m.viewBox === fitted.viewBox, 'Fit to restore the view')
  })

  await demoCheck('Architecture: the Tests toggle adds the tests tier and the tilt changes the scene', async () => {
    await openArchitecture()
    const base = await mapNow()
    await testsButton().click()
    const withTests = await until(mapNow, (m) => m.tests === true && m.blocks > base.blocks, 'the Tests tier to appear')
    equal(withTests.blocks, base.blocks + 1, 'blocks after switching Tests on')
    equal(withTests.blocks, withTests.parts, 'blocks against the parts count with Tests on')
    equal(withTests.slabs, base.slabs + 1, 'slabs after switching Tests on')
    await testsButton().click()
    await until(mapNow, (m) => m.tests === false && m.blocks === base.blocks, 'the Tests tier to disappear again')
    const shapes = { Tall: base }
    for (const name of ['Flat', 'Balanced']) {
      await tiltButton(name).click()
      shapes[name] = await until(mapNow, (m) => m.tilt.length === 1 && m.tilt[0] === name && m.shape !== base.shape, `the ${name} tilt to redraw the blocks`)
      equal(shapes[name].blocks, base.blocks, `blocks in the ${name} tilt`)
    }
    equal(new Set(Object.values(shapes).map((m) => m.shape)).size, 3, 'distinct block shapes across the three tilts')
    assert(shapes.Flat.shape !== shapes.Balanced.shape && shapes.Flat.viewBox !== base.viewBox, 'The tilt did not change the view.')
    await tiltButton('Tall').click()
    await until(mapNow, (m) => m.shape === base.shape, 'Tall to restore the default scene')
  })

  await demoCheck('Architecture: the This session lens marks what the demo session changed, from the recorded log', async () => {
    await openArchitecture()
    await lensButton('This session').click()
    const m = await until(mapNow, (s) => s.lens[0] === 'This session' && s.changed.length > 0, 'changed pills on the map')
    assert(m.changed.every((t) => /^\d+ changed$/.test(t)), `The pills read ${JSON.stringify(m.changed)}.`)
    const first = await page.evaluate(() => {
      const tags = [...document.querySelectorAll('.map-svg .map-tags')]
      const blocks = [...document.querySelectorAll('.map-svg .map-block')]
      const i = tags.findIndex((t) => t.querySelector('.map-pin[data-kind="change"]'))
      return blocks[i]?.id ?? ''
    })
    assert(first.startsWith('map-block-'), 'No block carries a changed pill.')
    await page.focus(`#${first}`)
    await page.keyboard.press('Enter')
    await until(mapNow, (s) => s.title === 'Part', 'the Part inspector')
    const section = await page.$eval('section.map-right section.block:has(h3:has-text("In this session"))', (e) => ({ text: e.textContent, recorded: Boolean(e.querySelector('.prov-recorded')) }))
    assert(section.recorded && /edited/.test(section.text), `The "In this session" section reads "${section.text}".`)
    await page.click('section.map-right button:has-text("Open in Final changes")')
    equal(await until(tabNow, (t) => t === 'Final changes', 'the Final changes tab'), 'Final changes', 'tab after Open in Final changes')
    await page.waitForSelector('.cf-row')
    await tabButton('Architecture').click()
    await page.waitForSelector('.map-svg .map-block')
    equal((await mapNow()).lens[0], 'This session', 'the lens after coming back from Final changes')
    await lensButton('Overview').click()
  })

  await demoCheck('Architecture: / searches, ? opens the help with its own section, and typing narrows the lists', async () => {
    await openArchitecture()
    await press('?')
    await page.waitForSelector('dialog[open]')
    const help = await page.textContent('dialog[open]')
    assert(/Architecture tab/.test(help) && /Derived/.test(help), 'The help sheet has no Architecture section.')
    await page.keyboard.press('Escape')
    await until(dialogOpen, (open) => !open, 'Escape to close the help sheet')
    const all = await mapRows()
    assert(all.length > 3, `The Parts list has ${all.length} rows.`)
    await press('/')
    equal(await page.evaluate(() => document.activeElement?.id), 'trace-search', 'the focused element after /')
    assert(/Filter parts, findings and entry points/.test(await page.getAttribute('#trace-search', 'aria-label')), 'The search field is not labelled for the map.')
    const target = all[1].title
    await page.keyboard.type(target)
    const narrowed = await until(mapRows, (r) => r.length < all.length, 'the Parts list to narrow')
    assert(narrowed.some((r) => r.title === target), `The narrowed list lost "${target}".`)
    await page.keyboard.press('Escape')
    await until(mapRows, (r) => r.length === all.length, 'Escape to restore the Parts list')
    equal(await page.$eval('#trace-search', (e) => e.value), '', 'the search text after Escape')
  })

  await demoCheck('going from Process to Architecture and back brings the diorama back, and it still plays', async () => {
    await until(() => page.$$('.stage canvas').then((c) => c.length), (n) => n >= 1, 'the diorama canvas')
    await tabButton('Architecture').click()
    await page.waitForSelector('.map-svg .map-block')
    equal((await page.$$('.stage canvas')).length, 0, 'diorama canvases while the map is open')
    equal(await slider(), null, 'the replay slider while the map is open')
    await tabButton('Process').click()
    await page.waitForSelector('.stage canvas')
    await until(perf, (p) => p && p.frames > 0 && p.cards > 0, 'the diorama to draw again')
    await settled()
    await until(slider, (s) => s?.max === 27, 'the replay slider to come back')
    await press('Home')
    equal((await slider()).now, 1, 'position after Home')
    await press('ArrowRight')
    equal((await slider()).now, 2, 'position after stepping forward')
    await page.selectOption('select[aria-label="Playback speed"]', '8')
    await page.click('button[aria-label="Play"]')
    await until(slider, (s) => s.now > 2, 'playback to advance after the round trip')
    await page.click('button[aria-label="Pause"]')
    await page.waitForSelector('button[aria-label="Play"]')
    await press('Home')
    equal((await slider()).now, 1, 'position after Home')
  })

  if (shotPath) {
    await check(`screenshot of the demo at its recorded question -> ${shotPath}`, async () => {
      await resetDemoView()
      await toQuestion()
      await sleep(400)
      const text = await page.evaluate(() => document.body.innerText)
      assert(!text.includes(work) && !text.includes(homedir()), 'A local path is visible in the window, so it must not be committed.')
      mkdirSync(dirname(shotPath), { recursive: true })
      await page.screenshot({ path: shotPath, scale: 'css' })
    })
  }

  if (showcaseDir) {
    await check(`Architecture and Final changes screenshots -> ${showcaseDir}`, async () => {
      mkdirSync(showcaseDir, { recursive: true })
      await openArchitecture()
      await sleep(400)
      const architectureText = await page.evaluate(() => document.body.innerText)
      assert(!architectureText.includes(work) && !architectureText.includes(homedir()), 'A local path is visible in the Architecture screenshot.')
      await page.screenshot({ path: join(showcaseDir, 'architecture.png'), scale: 'css' })
      await tabButton('Final changes').click()
      await page.waitForSelector('.cf-row')
      await page.click('.cf-row[aria-label*="src/auth/session.ts"]')
      await page.waitForSelector('section[aria-label="File review"]')
      await sleep(300)
      const changesText = await page.evaluate(() => document.body.innerText)
      assert(!changesText.includes(work) && !changesText.includes(homedir()), 'A local path is visible in the Final changes screenshot.')
      await page.screenshot({ path: join(showcaseDir, 'final-changes.png'), scale: 'css' })
      await page.click('button.review-back')
      await page.waitForSelector('section[aria-label="Review summary"]')
    })

    await demoCheck(`dialogue screenshots: the kickoff and a Copilot line mid-session -> ${showcaseDir}`, async () => {
      await until(() => dialogue(), (d) => d?.speaker === 'user', 'the kickoff dialogue')
      await page.click('section.stage .dlg-text')
      await settled()
      await sleep(600)
      await page.screenshot({ path: join(showcaseDir, 'dialogue-kickoff.png'), scale: 'css' })
      await press('2')
      for (let i = 0; i < 27 && !/failed step/.test((await dialogue())?.why ?? ''); i++) await press('ArrowRight')
      const line = await until(() => dialogue(), (d) => d?.speaker === 'copilot' && /failed step/.test(d.why), 'the Copilot line after the failed test run')
      await page.click('section.stage .dlg-text')
      await settled()
      await sleep(600)
      const text = await page.evaluate(() => document.body.innerText)
      assert(!text.includes(work) && !text.includes(homedir()), 'A local path is visible in the dialogue screenshot.')
      await page.screenshot({ path: join(showcaseDir, 'dialogue-copilot.png'), scale: 'css' })
      assert(line.text.length > 0, 'The Copilot line is empty.')
      await press('1')
    })
  }

  await demoCheck('rendering measurements while playing (informational)', async () => {
    await page.selectOption('select[aria-label="Playback speed"]', '1')
    await page.click('button[aria-label="Play"]')
    await sleep(500)
    await sample('overview, playing at 1x', 2200)
    await page.click('button[aria-label="Pause"]')
    await setting('Pause at dialogue', 'Never')
    await press('2')
    await settled()
    await page.click('button[aria-label="Play"]')
    await sleep(500)
    await sample('follow, playing at 1x', 2200)
    await page.click('button[aria-label="Pause"]')
    await setting('Pause at dialogue', 'In Follow')
    await press('1')
    const rows = perfRows.filter((r) => /playing/.test(r.label))
    for (const row of rows) assert(Number(row.drawCalls) < 150 && Number(row.triangles) < 80000, `${row.label}: implausible ${row.drawCalls} draw calls / ${row.triangles} triangles`)
  })

  console.log('\nLayout and hardening')

  for (const [width, height] of [[1100, 700], [960, 620], [1480, 920]]) {
    await demoCheck(`layout holds at ${width}x${height}: no page scroll, every region on screen`, async () => {
      await sizeTo(width, height)
      const l = await page.evaluate(() => {
        const rect = (selector) => {
          const el = document.querySelector(selector)
          if (!el) return null
          const r = el.getBoundingClientRect()
          return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }
        }
        return {
          iw: window.innerWidth,
          ih: window.innerHeight,
          sw: document.documentElement.scrollWidth,
          sh: document.documentElement.scrollHeight,
          regions: {
            'top bar': rect('header.topbar'),
            'left panel': rect('[role="tablist"][aria-label="Left panel"]'),
            stage: rect('section.stage'),
            inspector: rect('aside[aria-label="Selected event"]'),
            timeline: rect('section.transport')
          }
        }
      })
      const items = [
        [`the page scrolls sideways (${l.sw} > ${l.iw})`, l.sw <= l.iw],
        [`the page scrolls vertically (${l.sh} > ${l.ih})`, l.sh <= l.ih]
      ]
      for (const [name, r] of Object.entries(l.regions)) {
        items.push([`the ${name} is missing`, r !== null])
        if (r) {
          items.push([`the ${name} is not fully on screen (${JSON.stringify(r)})`, r.x >= -1 && r.y >= -1 && r.r <= l.iw + 1 && r.b <= l.ih + 1])
          items.push([`the ${name} is too small (${Math.round(r.w)}x${Math.round(r.h)})`, r.w > 60 && r.h > 30])
        }
      }
      if (l.regions.stage) items.push([`the scene is only ${Math.round(l.regions.stage.h)} px tall`, l.regions.stage.h >= 200])
      const line = await dialogue()
      items.push(['the kickoff dialogue is missing', line !== null])
      if (line) items.push([`the dialogue box leaves the stage (${JSON.stringify(line.box)} in ${JSON.stringify(line.stage)})`, inside(line.box, line.stage)])
      expectAll(items)
    })
  }

  console.log('\nA real log, through the native importer (synthetic fixture)')

  await check('discovery lists a session from the session folder and opens it', async () => {
    await page.click('.session-button')
    await page.waitForSelector('dialog[open] .session-row')
    const rows = await page.$$eval('.session-row', (r) => r.map((x) => x.textContent))
    equal(rows.length, 1, 'sessions listed')
    assert(/Retry fixture/.test(rows[0]), `The session row reads "${rows[0]}".`)
    await page.click('.session-row')
    await until(dialogOpen, (open) => !open, 'the dialog to close')
    await until(() => page.$('.tag-demo').then(Boolean), (demo) => !demo, 'the demo marking to go away')
    const report = await until(
      () => page.$eval('.statusbar-report', (e) => ({ text: e.textContent.trim(), tone: e.getAttribute('data-tone') })),
      (r) => /24 records/.test(r.text),
      'the status bar to report the import'
    )
    expectAll([
      [`status bar reads "${report.text}"`, /1 malformed/.test(report.text) && /3 notes?/.test(report.text)],
      [`status bar tone is ${report.tone}`, report.tone === 'warn']
    ])
  })

  await check('the import report names the malformed line, the unknown event type and the withheld reasoning', async () => {
    await page.click('.statusbar-report')
    await page.waitForSelector('dialog[open]')
    const text = await page.textContent('dialog[open]')
    await page.keyboard.press('Escape')
    expectAll([
      ['the malformed line is not named', /line 12/.test(text)],
      ['the unknown event type is not listed', /future\.widget_rendered/.test(text)],
      ['the unfinished tool is not mentioned', /tool calls? has no recorded result/i.test(text)],
      ['the withheld reasoning is not counted', /1 record carried model reasoning fields/.test(text)],
      ['the report says the file was read in place', /read-only/.test(text)]
    ])
  })

  await check('every step is readable, labelled as recorded, derived or heuristic, and never shows withheld reasoning', async () => {
    await chip('Replies').click()
    await until(slider, (s) => s.max === 12, 'twelve steps once replies are shown')
    await press('Home')
    await showEvidence(true)
    const seen = []
    const leaks = []
    for (let i = 1; i <= 12; i++) {
      await until(slider, (s) => s.now === i, `position ${i}`)
      const wanted = Number((await page.$eval('details.evidence summary', (e) => e.textContent).catch(() => '0')).replace(/\D/g, '')) || 0
      const ins = await until(inspector, (v) => v && v.evidenceOpen && v.evidence.length === wanted && v.title !== '', `the inspector for step ${i}`)
      // The values must never reach the page. The key names may: the evidence view shows that a record had reasoning
      // fields and replaces what they held with a marker.
      const leaked = await page.evaluate(() => /SENTINEL/.test(document.documentElement.outerHTML + document.body.innerText))
      if (leaked) leaks.push(i)
      seen.push({ i, ...ins })
      if (verbose) console.log(`        ${i}. ${ins.title} | ${ins.sub} | ${ins.pills.join(',')} | ${ins.flags.map((f) => `${f.prov}:${f.label}`).join(' ; ')} | evidence ${ins.evidence.length}`)
      if (i < 12) await press('ArrowRight')
    }
    const flag = (step, re, prov) => step.flags.some((f) => re.test(f.label) && (prov ? f.prov === prov : true))
    const [start, , reply, , failedEdit, retryEdit, command, quiet, skill, question, unfinished] = seen
    expectAll([
      [`withheld reasoning reached the page on step(s) ${leaks.join(', ')}`, leaks.length === 0],
      ['the first step is not the session start', /start/i.test(`${start.title} ${start.sub}`)],
      ['the reply step does not say that reasoning was withheld', reply.evidence.some((e) => /model reasoning fields? withheld/i.test(e.note))],
      ['the raw record of the reply does not show the withheld marker where the reasoning fields were', reply.evidence.some((e) => e.json.includes('[withheld: model reasoning is never displayed]'))],
      ['the failed edit is not marked Failed', failedEdit.pills.some((p) => /Failed/.test(p))],
      ['the failed edit does not say a similar call follows (heuristic)', flag(failedEdit, /similar call follows/i, 'Heuristic')],
      ['the second edit does not say it looks like a retry (heuristic)', flag(retryEdit, /retry of an earlier failed call/i, 'Heuristic')],
      ['the command does not show its exit code as recorded', flag(command, /Exited with code 1/, 'Recorded')],
      ['the command is not marked as looking like a test (heuristic)', flag(command, /test, build or lint/i, 'Heuristic')],
      ['the quiet interval is not marked as a heuristic', flag(quiet, /Long interval with no records/i, 'Heuristic')],
      ['the quiet interval does not say it is not evidence of hidden thought', /not evidence of hidden thought/i.test(quiet.text)],
      [`the skill step does not name the skill (${JSON.stringify(skill.facts)})`, /fixture-skill/.test(JSON.stringify(skill.facts) + skill.title + skill.sub)],
      ['the question is missing', /Retry three times or five\?/.test(question.question ?? '')],
      ['the recorded answer is missing', question.chosen.some((c) => /Three/i.test(c))],
      ['the unfinished create does not say it was still running at the abort (derived)', flag(unfinished, /Still running when an abort was recorded/i, 'Derived')],
      ['the evidence of some step has no line number', seen.every((s) => s.evidence.every((e) => /line \d+/i.test(e.where)))]
    ])
  })

  await check('Final changes finds the repository the session recorded and marks the files a step names', async () => {
    await tabButton('Final changes').click()
    await page.waitForSelector('.cf-row')
    const rows = await page.$$eval('.cf-row', (r) => r.map((x) => ({ label: x.getAttribute('aria-label'), recorded: x.querySelector('.cf-recorded') !== null })))
    equal(rows.length, 2, `changed files: ${JSON.stringify(rows)}`)
    expectAll([
      [`src/http.ts is not listed as modified: ${JSON.stringify(rows)}`, rows.some((r) => /^Modified: src\/http\.ts/.test(r.label))],
      [`src/retry.ts is not listed as added: ${JSON.stringify(rows)}`, rows.some((r) => /^Added: src\/retry\.ts/.test(r.label))],
      ['a changed file that a step names is not marked as recorded', rows.every((r) => r.recorded)]
    ])
    await page.click('.cf-row[aria-label*="src/retry.ts"]')
    const text = await until(() => page.$eval('section[aria-label="File review"]', (e) => e.innerText), (t) => /export async function retry/.test(t), 'the diff of src/retry.ts')
    assert(/Linked evidence/.test(text), 'The linked evidence section is missing.')
    await page.click('.segmented[aria-label="Show"] button:text-is("Base")')
    await until(() => page.$eval('section[aria-label="File review"]', (e) => e.innerText), (t) => /does not exist on the base side/.test(t), 'the base side of an added file to say so')
    await page.click('.segmented[aria-label="Show"] button:text-is("Head")')
    await until(() => page.$eval('section[aria-label="File review"]', (e) => e.innerText), (t) => /export async function retry/.test(t), 'the head side of src/retry.ts')
  })

  await check('the working-tree comparison adds uncommitted files that no step names, without inventing attribution', async () => {
    await page.selectOption('label.range-field:has-text("Compare") select', { label: 'Working tree (uncommitted)' })
    await until(() => page.$$eval('.cf-row', (r) => r.length), (n) => n === 4, 'four files with the working tree included')
    const rows = await page.$$eval('.cf-row', (r) => r.map((x) => ({ label: x.getAttribute('aria-label'), recorded: x.querySelector('.cf-recorded') !== null })))
    const by = (name) => rows.find((r) => r.label.includes(name))
    expectAll([
      [`README.md should be unrecorded: ${JSON.stringify(by('README.md'))}`, by('README.md') && !by('README.md').recorded],
      [`notes.txt should be untracked and unrecorded: ${JSON.stringify(by('notes.txt'))}`, by('notes.txt') && /^New, not tracked yet/.test(by('notes.txt').label) && !by('notes.txt').recorded],
      ['src/http.ts lost its recorded mark', by('src/http.ts')?.recorded === true]
    ])
    assert(/Includes uncommitted and untracked files/.test(await page.textContent('section[aria-label="Changed files"]')), 'The working-tree note is missing.')
    await page.selectOption('label.range-field:has-text("Compare") select', { label: 'feature/retry' })
    await until(() => page.$$eval('.cf-row', (r) => r.length), (n) => n === 2, 'two files again on the branch')
  })

  await check('Process and Final changes link both ways', async () => {
    await tabButton('Process').click()
    await press('Home')
    for (let i = 0; i < 5; i++) await press('ArrowRight')
    await until(inspector, (i) => i?.flags.some((f) => /retry of an earlier failed call/i.test(f.label)), 'the second edit of src/http.ts')
    await page.click('button:has-text("Open in Final changes")')
    equal(await until(tabNow, (t) => t === 'Final changes', 'the Final changes tab'), 'Final changes', 'tab after Open in Final changes')
    await until(() => page.$eval('.cf-row[aria-selected="true"]', (e) => e.getAttribute('aria-label')), (l) => /src\/http\.ts/.test(l), 'src/http.ts to be selected')
    const text = await until(() => page.$eval('section[aria-label="File review"]', (e) => e.innerText), (t) => /later command that looks like validation/i.test(t), 'the note about a later command')
    assert(/Heuristic|looks like/i.test(text), 'The later-command note does not call itself a guess.')
    await page.click('button:has-text("Show that command")')
    await until(tabNow, (t) => t === 'Process', 'Show that command to return to the Process tab')
    const ins = await until(inspector, (i) => /npm test/.test(`${i?.title} ${i?.sub} ${i?.text}`), 'the npm test step to be selected')
    assert(ins.pills.length > 0 || ins.flags.length > 0, 'The command step shows no outcome.')
    await tabButton('Final changes').click()
    await page.click('.cf-row[aria-label*="src/http.ts"]')
    await page.click('button:has-text("Open last recorded edit")')
    await until(tabNow, (t) => t === 'Process', 'Open last recorded edit to return to the Process tab')
  })

  console.log('\nThe Architecture tab on a real repository (throw-away Node project)')

  await check('Architecture analyzes the repository a session was run in: parts, an unresolved import, an entry point and a seam', async () => {
    mkdirSync(archSessionDir, { recursive: true })
    copyFileSync(fixture, join(archSessionDir, 'events.jsonl'))
    writeFileSync(
      join(archSessionDir, 'workspace.yaml'),
      [
        `id: ${ARCH_SESSION_ID}`,
        'name: Architecture fixture',
        `cwd: ${archRepoDir}`,
        `git_root: ${archRepoDir}`,
        'repository: example/arch-fixture',
        'branch: main',
        'created_at: 2026-03-04T10:00:00.000Z',
        'updated_at: 2026-03-04T10:02:28.000Z',
        ''
      ].join('\n')
    )
    await page.click('.session-button')
    await page.waitForSelector('dialog[open] .session-row:has-text("Architecture fixture")')
    await page.click('dialog[open] .session-row:has-text("Architecture fixture")')
    await until(dialogOpen, (open) => !open, 'the dialog to close')
    await until(() => page.$eval('.statusbar-source', (e) => e.textContent), (t) => t.includes(ARCH_SESSION_ID), 'the second session to open', 15000)
    await openArchitecture()
    const now = await mapNow()
    const [parts, findings, entries] = await mapCounts()
    assert(now.blocks > 0, 'The map drew no blocks.')
    equal(now.blocks, parts, 'blocks against the parts count (this repository has no Tests tier)')
    equal(await testsButton().count(), 0, 'Tests toggles on a repository without tests')
    const stats = await page.$eval('p.map-stats', (e) => e.textContent)
    assert(/files? read/.test(stats), `The stats line reads "${stats}".`)
    const names = (await mapRows()).map((r) => r.title)
    assert(
      names.some((n) => /postgres|^pg$/i.test(n)),
      `The Parts list reads ${JSON.stringify(names)}, with nothing for the pg dependency.`
    )
    await listButton('Findings').click()
    const found = await until(mapRows, (r) => r.length === findings && r.length > 0, 'the findings list')
    assert(
      found.some((r) => /not there/.test(`${r.title} ${r.sub}`)),
      `The findings read ${JSON.stringify(found.map((r) => r.title))}, with no unresolved import.`
    )
    await listButton('Entries').click()
    const entryRows = await until(mapRows, (r) => r.length === entries && r.length > 0, 'the entry points list')
    assert(
      entryRows.some((r) => /Dockerfile/.test(r.sub)),
      `The entry points read ${JSON.stringify(entryRows)}, with no Dockerfile.`
    )
    const seams = await page.$$eval('section.map-right ul.map-links .map-link-main', (l) => l.map((x) => x.textContent.trim()))
    assert(seams.some((s) => /GET \/api\/items/.test(s)), `The seams read ${JSON.stringify(seams)}, without GET /api/items.`)
    await listButton('Parts').click()
    const pg = (await mapRows()).find((r) => /postgres|^pg$/i.test(r.title))
    await page.click(`section.map-left .map-row:has-text("${pg.title}")`)
    await until(mapNow, (m) => m.title === 'Part', 'the Part inspector for the database')
    await page.click('section.map-right .map-back')
  })

  await check('Architecture can analyze again and read the main branch, with no change to the repository', async () => {
    await openArchitecture()
    const before = await mapNow()
    await page.click('section.map-left button:has-text("Analyze again")')
    await sleep(250)
    await until(() => page.$eval('section.map-left .map-body', (e) => e.getAttribute('aria-busy')), (busy) => busy === 'false', 'the analysis to finish')
    equal((await mapNow()).blocks, before.blocks, 'blocks after analyzing again')
    const ref = await page.$$eval('section.map-left .map-source select option', (o) => o.map((x) => ({ value: x.value, text: x.textContent.trim() })).find((x) => /^main\b/.test(x.text)) ?? null)
    assert(ref, 'The Read menu has no entry for the main branch.')
    await page.selectOption('section.map-left .map-source select', ref.value)
    await sleep(250)
    await until(() => page.$eval('section.map-left .map-body', (e) => e.getAttribute('aria-busy')), (busy) => busy === 'false', 'the main branch to be analyzed')
    await until(() => page.$eval('section.map-left .map-source select', (e) => e.value), (v) => v === ref.value, 'the Read menu to show main')
    equal((await mapNow()).blocks, before.blocks, 'blocks when reading the main branch')
    await page.selectOption('section.map-left .map-source select', { index: 0 })
    await sleep(250)
    await until(() => page.$eval('section.map-left .map-body', (e) => e.getAttribute('aria-busy')), (busy) => busy === 'false', 'the working tree to be analyzed again')
    equal((await mapNow()).blocks, before.blocks, 'blocks after reading the working tree again')
  })

  await check('Architecture only read the repository: clean status, same HEAD, same files, same index, no lock', async () => {
    const after = treeOf(archRepoDir)
    expectAll([
      [`git status is not clean: ${JSON.stringify(after.status)}`, after.status === ''],
      ['HEAD moved', after.head === archBefore.head],
      ['a branch or tag changed', after.refs === archBefore.refs],
      ['a file or folder was added, removed or resized (the .git folder included)', JSON.stringify(after.listing) === JSON.stringify(archBefore.listing)],
      ['the Git index changed', after.index === archBefore.index],
      ['a Git lock file is left behind', !existsSync(join(archRepoDir, '.git', 'index.lock'))]
    ])
  })

  await check('opening a file by path works, and a repository that is gone can be chosen by hand', async () => {
    await page.click('.session-button')
    await page.waitForSelector('dialog[open]')
    await page.click('button:has-text("Open an events.jsonl file")')
    await until(dialogOpen, (open) => !open, 'the dialog to close')
    // Both logs record the same working folder, so the session name cannot tell them apart; the source label can.
    await until(() => page.$eval('.statusbar-source', (e) => e.textContent), (t) => /edge-cases\.events\.jsonl/.test(t), 'the chosen file to replace the session', 15000)
    await until(() => page.$eval('.statusbar-report', (e) => e.textContent), (t) => /24 records/.test(t), 'the report for the opened file')
    await tabButton('Final changes').click()
    await page.waitForSelector('text=No repository to compare')
    await page.click('button:has-text("Choose repository")')
    await until(() => page.$$eval('.cf-row', (r) => r.length), (n) => n === 2, 'the two changed files of the chosen repository')
    const rows = await page.$$eval('.cf-row', (r) => r.map((x) => x.querySelector('.cf-recorded') !== null))
    assert(rows.every(Boolean), 'Files named by recorded steps are not marked after choosing the repository by hand.')
    await tabButton('Process').click()
  })

  await check('the source log, the session folder and the repository were only read', async () => {
    const after = sourceFiles.map(fingerprint)
    equal(JSON.stringify(after), JSON.stringify(filesBefore), 'fingerprints of the log files')
    equal(readdirSync(dirname(fixture)).sort().join(','), listingBefore[0], 'files next to the fixture')
    equal(readdirSync(sessionDir).sort().join(','), listingBefore[1], 'files in the session folder')
    const repoAfter = repoSnapshot()
    equal(JSON.stringify(repoAfter), JSON.stringify(repoBefore), 'repository HEAD, refs, status and lock file')
  })

  console.log('\nSecurity boundary of the renderer')

  // Last on purpose. The app cancels the navigation below, but Playwright then waits for a navigation that never
  // commits and would stall every later click, so nothing after this check talks to the page except in-page calls.
  await check('the renderer has no Node, no network, no navigation and only the nineteen bridge calls', async () => {
    expectBlocked = true
    try {
      const r = await page.evaluate(async () => {
        const attempt = async (url) => {
          try {
            await fetch(url)
            return 'allowed'
          } catch {
            return 'blocked'
          }
        }
        const popup = window.open('https://example.com/')
        const https = await attempt('https://example.com/')
        const file = await attempt('file:///etc/hosts')
        const href = location.href
        location.assign('https://example.com/')
        await new Promise((done) => setTimeout(done, 600))
        const stayed = location.href === href && Boolean(document.querySelector('.app'))
        // Still the same, working app: an in-page click on the session button opens the session dialog.
        document.querySelector('.session-button')?.click()
        await new Promise((done) => setTimeout(done, 250))
        const answered = Boolean(document.querySelector('dialog[open] h2#modal-title'))
        return {
          require: typeof require,
          process: typeof process,
          keys: Object.keys(window.trace ?? {}).sort(),
          csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '',
          https,
          file,
          popup: popup === null,
          stayed,
          answered
        }
      })
      // Thirteen for sessions and the repository, six more for reading a pull request. Every one is a read; none can write to GitHub.
      const expected = [
        'analyzeCodebase',
        'checkPullRequest',
        'closePullRequest',
        'compare',
        'fileContent',
        'fileDiff',
        'getEvidence',
        'getPrDetail',
        'listSessions',
        'loadPrFeedback',
        'loadSession',
        'onLoadProgress',
        'openPullRequest',
        'pickEventsFile',
        'pickRepo',
        'platform',
        'releaseSession',
        'repinPullRequest',
        'repoForSession'
      ]
      expectAll([
        [`require is ${r.require}`, r.require === 'undefined'],
        [`process is ${r.process}`, r.process === 'undefined'],
        [`the bridge exposes ${JSON.stringify(r.keys)}`, JSON.stringify(r.keys) === JSON.stringify(expected)],
        ["the content security policy does not forbid connections (connect-src 'none')", /connect-src 'none'/.test(r.csp)],
        ['a request to the internet was allowed', r.https === 'blocked'],
        ['a request for a local file was allowed', r.file === 'blocked'],
        ['window.open opened a window', r.popup],
        ['the page navigated away', r.stayed],
        ['the app stopped answering after the blocked navigation', r.answered]
      ])
    } finally {
      expectBlocked = false
    }
  })

  await check('no script error or unexpected console error occurred during the whole run', async () => {
    assert(problems.length === 0, problems.slice(0, 8).join('\n'))
  })
}

let crashed = null
try {
  await run()
} catch (error) {
  crashed = error
  console.log(`\nThe run stopped early: ${error.stack ?? error.message}`)
} finally {
  await app?.close().catch(() => {})
  rmSync(work, { recursive: true, force: true })
}

if (perfRows.length > 0) {
  console.log('\nRender measurements on this machine (informational, not a promise):')
  for (const r of perfRows) {
    console.log(`  ${r.label.padEnd(26)} frames/s ${String(r.fps).padStart(5)}  interval ${String(r.intervalMs).padStart(5)} ms  frame driver ${String(r.driverMs).padStart(5)} ms  draw calls ${String(r.drawCalls).padStart(3)}  triangles ${String(r.triangles).padStart(5)}  cards ${r.cards}`)
  }
}
const failed = outcomes.filter((o) => !o.ok)
console.log(`\n${outcomes.length - failed.length} of ${outcomes.length} checks passed${failed.length ? `, ${failed.length} failed` : ''}.${shotPath && !failed.length ? `\nScreenshot: ${shotPath}` : ''}`)
process.exit(crashed || failed.length > 0 ? 1 : 0)
