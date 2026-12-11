// Captures the README screenshots and the tour video from the real Electron app, on the fictional demo only.
//
//   npm run screenshots              -> docs/screenshots/*.png
//   npm run record:tour              -> docs/media/trace-tour.mp4 and docs/media/trace-tour-preview.gif
//
// Both build the app first. Nothing is read from this computer: the session folder points at an empty temporary
// directory, and before every capture the window text is checked for the home directory, the user name and that folder.
// The tour needs ffmpeg with libx264 (set FFMPEG to its path if it is not on PATH).
//
// Add `--theme light` (the default) or `--theme dark` to capture one appearance; the run emulates the system
// appearance (prefers-color-scheme), so the app's own Theme setting stays on System, as it is on first launch, and the
// result does not depend on this computer's appearance. `--out <dir>` picks another folder.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const nodeRequire = createRequire(join(root, 'package.json'))
const { _electron: electron } = nodeRequire('playwright-core')
const executablePath = nodeRequire('electron')

const [command, ...args] = process.argv.slice(2)
if (command !== 'screenshots' && command !== 'tour') {
  console.error('usage: node scripts/media.mjs screenshots|tour [--theme light|dark] [--out <dir>]')
  process.exit(2)
}
const outFlag = args.indexOf('--out')
const out = resolve(root, outFlag >= 0 && args[outFlag + 1] ? args[outFlag + 1] : command === 'tour' ? 'docs/media' : 'docs/screenshots')
const themeFlag = args.indexOf('--theme')
const theme = themeFlag >= 0 ? args[themeFlag + 1] : 'light'
if (theme !== 'light' && theme !== 'dark') {
  console.error('--theme takes light or dark')
  process.exit(2)
}
const SIZE = { width: 1480, height: 920 }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

const scratch = mkdtempSync(join(tmpdir(), 'trace-media-'))
const sessions = join(scratch, 'sessions')
mkdirSync(sessions)
const env = { ...process.env, TRACE_SESSION_ROOT: sessions }
for (const key of ['ELECTRON_RUN_AS_NODE', 'TRACE_E2E_FILE', 'TRACE_E2E_REPO']) delete env[key]

const forbidden = [homedir(), scratch, tmpdir(), userInfo().username].filter((s) => s && s.length >= 3)

let app
let page

async function launch(videoDir) {
  app = await electron.launch({ executablePath, args: [root], cwd: root, env, ...(videoDir ? { recordVideo: { dir: videoDir, size: SIZE } } : {}) })
  page = await app.firstWindow()
  page.setDefaultTimeout(15000)
  await page.emulateMedia({ colorScheme: theme })
  await app.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height)
  }, SIZE)
  await page.waitForSelector('.stage canvas')
  await until(() => page.evaluate(() => document.documentElement.dataset.scheme), (scheme) => scheme === theme, `the ${theme} theme`)
  await until(() => page.evaluate(() => [innerWidth, innerHeight]), ([w, h]) => w === SIZE.width && h === SIZE.height, 'the window size')
  await settled()
}

async function until(read, ok, what, timeout = 15000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    last = await read()
    if (ok(last)) return last
    await sleep(80)
  }
  throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)})`)
}

/** Waits until the three.js scene has stopped drawing, so a capture does not catch the camera mid-glide. */
async function settled(quietMs = 700) {
  const frames = () => page.evaluate(() => window.__trace?.perf?.frames ?? 0)
  let last = await frames()
  let since = Date.now()
  const end = Date.now() + 10000
  while (Date.now() < end) {
    await sleep(100)
    const now = await frames()
    if (now !== last) {
      last = now
      since = Date.now()
    } else if (Date.now() - since >= quietMs) return
  }
}

async function press(key) {
  await page.evaluate(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body) active.blur()
  })
  await page.keyboard.press(key)
}

async function assertClean(where) {
  const text = await page.evaluate(() => document.body.innerText)
  if (!/Fictional demo/.test(text)) throw new Error(`${where}: the window does not say it is the fictional demo.`)
  for (const s of forbidden) if (text.includes(s)) throw new Error(`${where}: local text is visible in the window, so it must not be captured.`)
}

const tab = (name) => page.locator('nav[aria-label="Views"] button', { hasText: name })
const centre = (name) => page.locator('[role="group"][aria-label="Centre view"] button', { hasText: name })
const filterToggle = (name) => page.locator('[role="toolbar"][aria-label="Filters"] .filter-toggle', { hasText: name })
const dialogue = () =>
  page.evaluate(() => {
    const el = document.querySelector('.dlg')
    return el ? { speaker: el.dataset.speaker, typing: el.hasAttribute('data-typing'), why: el.querySelector('.dlg-why')?.textContent ?? '' } : null
  })
const asking = () => page.evaluate(() => document.querySelector('.transport-caption')?.hasAttribute('data-asking') ?? false)
const inspectorTitle = () => page.evaluate(() => document.querySelector('aside[aria-label="Selected event"] .insp-title')?.textContent?.trim() ?? '')
const evidenceOpen = () => page.evaluate(() => document.querySelector('aside[aria-label="Selected event"] details.evidence')?.open ?? false)

/** Shows a typed-out line whole, the same as a click on it. */
async function finishLine(scope = '') {
  if ((await dialogue())?.typing) await page.click(`${scope} .dlg-text`.trim())
  await until(dialogue, (d) => d && !d.typing, 'the whole dialogue line')
}

async function toLine(match, what) {
  for (let i = 0; i < 30 && !match(await dialogue()); i++) await press('ArrowRight')
  return until(dialogue, match, what, 3000)
}

async function toBoard() {
  await tab('Final changes').click()
  await page.waitForSelector('.cf-row')
  if (await page.$('button.review-back')) await page.click('button.review-back')
  await page.waitForSelector('svg.review-svg [id^="ri-"]')
}

/* ------------------------------------------------------------------ screenshots */

async function screenshots() {
  mkdirSync(out, { recursive: true })
  const shots = []
  const shot = async (name, what) => {
    await assertClean(name)
    const path = join(out, name)
    await page.screenshot({ path, scale: 'css' })
    shots.push(`${relative(root, path)}  ${what}`)
  }

  await launch()
  await press('Home')
  await until(dialogue, (d) => d?.speaker === 'user', 'the kickoff line')
  await finishLine()
  await settled()
  await shot('kickoff.png', 'the request that started the session, in Overview')

  await toBoard()
  await press('Home')
  await until(dialogue, (d) => d?.speaker === 'user', 'the opening line on the board')
  await finishLine('.review-canvas')
  await sleep(700)
  await shot('review-board.png', 'Final changes opens on the review board')

  const noted = page.locator('.beat-chip[data-kind="edit"][data-note]')
  const beat = (await noted.count()) > 0 ? noted.first() : page.locator('.beat-chip[data-kind="edit"]').first()
  await beat.click()
  await page.waitForSelector('.beat-chip[aria-pressed="true"]')
  if ((await noted.count()) > 0) {
    await until(dialogue, (d) => d?.speaker === 'copilot', 'the note of the picked beat')
    await finishLine('.review-canvas')
  }
  await sleep(700)
  await shot('review-beat.png', 'a beat picked: its numbered route and recorded steps')
  await beat.click()

  await page.click('.cf-row[aria-label*="config/session.json"]')
  await page.waitForSelector('section[aria-label="File review"]')
  await sleep(500)
  await shot('final-changes.png', 'one changed file: its diff and the recorded steps that name it')
  await page.click('button.review-back')
  await tab('Process').click()
  await page.waitForSelector('.stage canvas')
  await press('Home')

  for (let i = 0; i < 14 && !(await asking()); i++) await press('k')
  await until(asking, (v) => v, 'the recorded question')
  await settled()
  await sleep(300)
  await shot('process.png', 'paused at the recorded question, with the recorded answer')

  await press('2')
  await press('Home')
  await toLine((d) => d?.speaker === 'copilot' && /failed step/.test(d.why), 'the Copilot line after the failed test run')
  await finishLine()
  await settled()
  await sleep(300)
  await shot('copilot-line.png', 'a Copilot line in Follow, right after the failed test run')
  await press('1')

  await centre('List').click()
  await filterToggle('Failed only').click()
  await page.locator('.stage-list [role="option"]', { hasText: 'Run the refresh tests' }).first().click()
  await until(inspectorTitle, (t) => /refresh tests/i.test(t), 'the failed test run in the inspector')
  if (!(await evidenceOpen())) await press('e')
  await sleep(300)
  await shot('failed-test.png', 'the failed test run: exit code, output and its source line')
  await filterToggle('Failed only').click()
  await centre('Scene').click()
  await page.waitForSelector('.stage canvas')

  await tab('Architecture').click()
  await page.waitForSelector('.map-svg .map-block')
  await sleep(900)
  await shot('architecture.png', 'the Architecture map of the fictional repository')

  await app.close()
  console.log(shots.join('\n'))
}

/* ------------------------------------------------------------------ tour */

function ffmpegPath() {
  const candidates = [process.env.FFMPEG, 'ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].filter(Boolean)
  for (const c of candidates) {
    try {
      execFileSync(c, ['-hide_banner', '-version'], { stdio: 'ignore' })
      return c
    } catch {
      // try the next one
    }
  }
  throw new Error('ffmpeg was not found. Install it or set FFMPEG to its path.')
}

/** A pointer and a caption drawn over the window while recording, so a silent video shows where each click lands. */
async function addTourOverlay() {
  await page.evaluate(() => {
    const pointer = document.createElement('div')
    pointer.id = 'tour-pointer'
    pointer.style.cssText =
      'position:fixed;left:0;top:0;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(196,98,58,.6);border:2px solid #fff;box-shadow:0 2px 8px rgba(43,34,26,.45);pointer-events:none;z-index:2147483647;transform:translate(740px,460px);transition:transform .55s cubic-bezier(.3,.7,.3,1),background .2s'
    const caption = document.createElement('div')
    caption.id = 'tour-caption'
    caption.style.cssText =
      'position:fixed;left:12px;bottom:4px;padding:3px 12px;border-radius:999px;background:#f8f0db;color:#2b221a;font:600 13px/18px system-ui,sans-serif;box-shadow:0 1px 6px rgba(43,34,26,.4);pointer-events:none;z-index:2147483646;opacity:0;transition:opacity .3s'
    document.body.append(pointer, caption)
  })
}

async function caption(text) {
  await page.evaluate((t) => {
    const el = document.getElementById('tour-caption')
    el.textContent = t
    el.style.opacity = t ? '1' : '0'
  }, text)
}

async function pointAt(target) {
  let x
  let y
  if (typeof target === 'object' && 'x' in target) ({ x, y } = target)
  else {
    const box = typeof target === 'string' ? await page.locator(target).first().boundingBox() : await target.boundingBox()
    if (!box) throw new Error(`Nothing to point at: ${target}`)
    x = box.x + box.width / 2
    y = box.y + box.height / 2
  }
  await page.evaluate(([px, py]) => {
    document.getElementById('tour-pointer').style.transform = `translate(${px}px,${py}px)`
  }, [x, y])
  await sleep(650)
  return { x, y }
}

async function clickAt(target) {
  const { x, y } = await pointAt(target)
  await page.evaluate(() => {
    document.getElementById('tour-pointer').style.background = 'rgba(169,70,32,.95)'
  })
  await page.mouse.click(x, y)
  await sleep(160)
  await page.evaluate(() => {
    document.getElementById('tour-pointer').style.background = 'rgba(196,98,58,.6)'
  })
}

/** A point on the front face of a map block where a click lands on that block, not on a connection drawn over it. */
const blockPoint = () =>
  page.evaluate(() => {
    for (const el of document.querySelectorAll('.map-svg .map-block')) {
      const r = el.querySelector('.face-front')?.getBoundingClientRect()
      if (!r || r.width < 30) continue
      for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.5], [0.7, 0.5], [0.5, 0.3]]) {
        const x = r.x + r.width * fx
        const y = r.y + r.height * fy
        if (document.elementFromPoint(x, y)?.closest('.map-block') === el) return { x, y }
      }
    }
    return null
  })

/** Plays until playback stops by itself (a dialogue line in Follow, or a recorded question). */
async function playToStop(timeout = 30000) {
  await clickAt('button[aria-label="Play"]')
  await page.waitForSelector('button[aria-label="Pause"]')
  await page.waitForSelector('button[aria-label="Play"]', { timeout })
}

async function tour() {
  const ffmpeg = ffmpegPath()
  const videoDir = join(scratch, 'video')
  await launch(videoDir)
  const t0 = Date.now()
  const marks = []
  const mark = (name) => marks.push({ name, at: (Date.now() - t0) / 1000 })
  await addTourOverlay()

  mark('start')
  await press('Home')
  await caption('The request that started the session, as recorded')
  await until(dialogue, (d) => d?.speaker === 'user', 'the kickoff line')
  await until(dialogue, (d) => d && !d.typing, 'the kickoff line to finish typing', 8000)
  await assertClean('kickoff')
  await sleep(2200)

  mark('follow')
  await caption('Follow replays the recorded steps; the avatar is the playhead')
  await clickAt('[role="group"][aria-label="Camera"] button:text-is("Follow")')
  await page.selectOption('select[aria-label="Playback speed"]', '2')
  await sleep(600)
  await playToStop()
  await caption('Copilot’s own words, at a moment picked by a labelled heuristic')
  await sleep(3200)
  for (let stop = 0; stop < 4 && !/failed step/.test((await dialogue())?.why ?? ''); stop++) {
    await caption('Follow pauses where a recorded line begins; Play carries on')
    await playToStop()
    await sleep(2400)
  }
  await caption('Right after a failed test run, Copilot says what it will change')
  await assertClean('copilot line')
  await sleep(2600)
  mark('question')
  await caption('Playback stops at a recorded question and shows the recorded answer')
  await playToStop()
  if (!(await asking())) await playToStop()
  await sleep(3400)

  mark('failure')
  await caption('A failed test: what the log says, and the record behind it')
  for (let i = 0; i < 8 && !/refresh tests/i.test(await inspectorTitle()); i++) {
    await press('j')
    await sleep(500)
  }
  await pointAt('aside[aria-label="Selected event"] .insp-title')
  await assertClean('failed test')
  await sleep(3600)
  await press('1')

  mark('board')
  await caption('Final changes opens on the review board: what changed, and how')
  await clickAt(tab('Final changes'))
  await page.waitForSelector('.cf-row')
  await page.waitForSelector('svg.review-svg [id^="ri-"]')
  await assertClean('review board')
  await sleep(4200)

  mark('beat')
  await caption('A beat: its numbered route over the islands and its recorded steps')
  await clickAt(page.locator('.beat-chip[data-kind="edit"]').first())
  await sleep(4200)
  await clickAt(page.locator('.beat-chip[data-kind="edit"]').first())

  mark('diff')
  await caption('A changed file: the Git diff and the recorded steps that name it')
  await clickAt('.cf-row[aria-label*="config/session.json"]')
  await page.waitForSelector('section[aria-label="File review"]')
  await assertClean('diff')
  await sleep(4400)

  mark('architecture')
  await caption('Architecture: the shape of the repository the session worked in')
  await clickAt(tab('Architecture'))
  await page.waitForSelector('.map-svg .map-block')
  await sleep(2600)
  const point = await blockPoint()
  if (!point) throw new Error('No map block is free to click.')
  await clickAt(point)
  await caption('Each part opens with the lines of code behind every claim')
  await assertClean('architecture')
  await sleep(3800)
  await caption('')
  mark('end')
  await sleep(600)

  const video = page.video()
  await app.close()
  const raw = await video.path()
  mkdirSync(out, { recursive: true })
  const start = Math.max(0, marks[0].at - 0.2)
  const length = marks.at(-1).at - start + 0.4
  const mp4 = join(out, 'trace-tour.mp4')
  const gif = join(out, 'trace-tour-preview.gif')
  const run = (argv) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...argv], { stdio: 'inherit' })
  run(['-ss', start.toFixed(2), '-t', length.toFixed(2), '-i', raw, '-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-pix_fmt', 'yuv420p', '-vf', 'scale=1480:-2:flags=lanczos', '-movflags', '+faststart', mp4])

  // The preview loops the opening: the kickoff line, Follow and the first Copilot lines, sped up a little.
  const from = marks.find((m) => m.name === 'start').at
  const to = marks.find((m) => m.name === 'question').at
  run([
    '-ss', from.toFixed(2), '-t', (to - from).toFixed(2), '-i', raw,
    '-vf', 'setpts=PTS/1.5,fps=8,scale=760:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
    '-loop', '0', gif
  ])

  const probe = (file) =>
    Number(execFileSync(ffmpeg.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim())
  const describe = (file) => `${relative(root, file)}  ${(statSync(file).size / 1048576).toFixed(2)} MiB  ${probe(file).toFixed(1)} s`
  console.log(describe(mp4))
  console.log(describe(gif))
  console.log(`chapters: ${marks.map((m) => `${m.name}@${(m.at - start).toFixed(1)}s`).join(' ')}`)
}

try {
  if (command === 'screenshots') await screenshots()
  else await tour()
} catch (error) {
  console.error(error)
  process.exitCode = 1
  if (app) await app.close().catch(() => {})
} finally {
  if (existsSync(scratch)) rmSync(scratch, { recursive: true, force: true })
}
