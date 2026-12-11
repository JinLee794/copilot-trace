// Installs the TRACE canvas as a user extension, so that it is available in Copilot conversations in every repository,
// not only in this one. `npm run install:canvas` builds the canvas, then runs this script, which copies the extension
// (extension.json, extension.mjs, provider.mjs) and the built canvas (out/canvas, as ./canvas) to
// $COPILOT_HOME/extensions/copilot-trace (~/.copilot by default). The installed copy needs nothing from this repository.
// Running it again updates the copy. The folder's artifacts/, where conversations coordinate their shared limits, is
// left alone.
import { access, cp, mkdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EXTENSION_FILES = ['extension.json', 'extension.mjs', 'provider.mjs']

/** `$COPILOT_HOME/extensions/copilot-trace`, where Copilot discovers user extensions. */
export function defaultTarget(env = process.env) {
  const home = env.COPILOT_HOME && env.COPILOT_HOME.trim() !== '' ? env.COPILOT_HOME : join(homedir(), '.copilot')
  return join(home, 'extensions', 'copilot-trace')
}

/**
 * Copies the extension and its built canvas to `target`. The new canvas is copied beside the old one and swapped in,
 * and the entry files are written last, so a failed copy never leaves an entry point without its server.
 */
export async function installCanvas({
  extension = join(REPOSITORY, '.github', 'extensions', 'copilot-trace'),
  built = join(REPOSITORY, 'out', 'canvas'),
  target = defaultTarget()
} = {}) {
  for (const required of [join(built, 'server', 'index.mjs'), join(built, 'web', 'index.html')]) {
    try {
      await access(required)
    } catch {
      throw new Error(`The canvas is not built (${required} is missing). Run \`npm run build:canvas\` first.`)
    }
  }
  await mkdir(target, { recursive: true })
  const staging = join(target, `.canvas-new-${process.pid}`)
  const previous = join(target, `.canvas-old-${process.pid}`)
  await rm(staging, { recursive: true, force: true })
  await cp(join(built, 'server'), join(staging, 'server'), { recursive: true })
  await cp(join(built, 'web'), join(staging, 'web'), { recursive: true })
  try {
    await rename(join(target, 'canvas'), previous)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  await rename(staging, join(target, 'canvas'))
  await rm(previous, { recursive: true, force: true })
  for (const file of EXTENSION_FILES) await cp(join(extension, file), join(target, file))
  return target
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const target = await installCanvas()
    console.log(`Installed the TRACE canvas in ${target}`)
    console.log('Reload extensions in Copilot (or start a new conversation), then ask Copilot to open the TRACE canvas.')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
