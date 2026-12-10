// Which slab of the scene a component stands on. This is a heuristic and says so: it adds up small, explainable
// signals (folder names, frameworks a component imports, what it exposes, how the rest of the code depends on it) and
// keeps the reasons so the interface can show them. A tier with thin evidence is marked low-confidence, and
// low-confidence tiers are never used to call something a violation.
import type { Runtime, Tier } from './types'

const TIE_ORDER: readonly Tier[] = ['interface', 'bridge', 'services', 'shared', 'data', 'infra', 'quality']

export interface TierFacts {
  name: string
  dir: string
  files: number
  /** Packages imported from outside the repository, with the number of files importing each. */
  packages: ReadonlyArray<{ name: string; files: number }>
  uiFiles: number
  routeFiles: number
  handlerFiles: number
  exposeFiles: number
  clientFiles: number
  runtime?: Runtime
  hasHtmlEntry: boolean
  hasCliEntry: boolean
  hasServerEntry: boolean
  fanIn: number
  fanOut: number
  /** Components in the repository (excluding tests), to judge whether a fan-in is large. */
  siblings: number
  /** Most lines of code belong to files in these languages. */
  langs: readonly string[]
}

export interface TierGuess {
  tier: Tier
  confidence: 'high' | 'medium' | 'low'
  why: string[]
}

type Score = Record<Tier, number>
const emptyScore = (): Score => ({ quality: 0, interface: 0, bridge: 0, services: 0, shared: 0, data: 0, infra: 0 })

const WORDS: Array<[Tier, string[]]> = [
  ['interface', ['ui', 'components', 'component', 'pages', 'page', 'views', 'view', 'screens', 'web', 'webapp', 'frontend', 'front-end', 'client', 'clients', 'renderer', 'public', 'static', 'templates', 'site', 'www', 'cli', 'tui', 'extension', 'widgets', 'layouts', 'styles', 'assets', 'mobile', 'desktop', 'ios', 'android', 'portal', 'dashboard']],
  ['bridge', ['api', 'apis', 'routes', 'router', 'routers', 'controllers', 'controller', 'handlers', 'handler', 'endpoints', 'rpc', 'graphql', 'ipc', 'preload', 'bridge', 'gateway', 'middleware', 'resolvers', 'grpc', 'proto', 'bff', 'adapters', 'interop', 'webhooks', 'facade', 'sdk']],
  ['services', ['services', 'service', 'server', 'backend', 'domain', 'usecases', 'use-cases', 'workers', 'worker', 'jobs', 'job', 'tasks', 'queue', 'queues', 'main', 'engine', 'logic', 'business', 'processors', 'agents', 'application', 'runtime', 'daemon', 'functions']],
  ['shared', ['shared', 'common', 'lib', 'libs', 'library', 'utils', 'util', 'helpers', 'helper', 'types', 'typings', 'models', 'model', 'schemas', 'schema', 'constants', 'config', 'configs', 'core', 'kernel', 'contracts', 'primitives', 'foundation', 'base']],
  ['data', ['db', 'database', 'data', 'repositories', 'repository', 'repos', 'dao', 'storage', 'persistence', 'migrations', 'prisma', 'entities', 'orm', 'cache']],
  ['infra', ['infra', 'infrastructure', 'deploy', 'deployment', 'terraform', 'k8s', 'kubernetes', 'helm', 'docker', 'ci', 'pipelines', 'bicep', 'ansible', 'ops', 'devops']],
  ['quality', ['test', 'tests', '__tests__', 'spec', 'e2e', 'fixtures', 'mocks', 'scripts', 'tools', 'tooling', 'docs', 'doc', 'examples', 'example', 'samples', 'benchmark', 'benchmarks', 'bench', 'demo', 'demos']]
]
const WORD_TIER = new Map<string, Tier>()
for (const [tier, words] of WORDS) for (const word of words) WORD_TIER.set(word, tier)

/** Weak words describe a folder only loosely, so they count for less. */
const WEAK = new Set(['main', 'app', 'data', 'config', 'configs', 'model', 'models', 'assets', 'static', 'public', 'base', 'common', 'demo', 'demos', 'runtime', 'application', 'ci'])

const PACKAGE_TIERS: Array<[RegExp, Tier, string]> = [
  [/^(?:react|react-dom|preact|vue|svelte|solid-js|lit|@angular\/core|three|@react-three\/[a-z-]+|d3|framer-motion|zustand|redux|@reduxjs\/toolkit|tailwindcss|@mui\/[a-z-]+|antd|@chakra-ui\/[a-z-]+|ink|blessed|commander|yargs|clap|click|typer|cobra|inquirer)$/, 'interface', 'a UI or command-line library'],
  [/^(?:express|fastify|koa|hono|@nestjs\/[a-z-]+|flask|fastapi|django|starlette|gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|Microsoft\.AspNetCore|Microsoft\.AspNetCore\.[A-Za-z.]+|org\.springframework|grpc|@grpc\/grpc-js|@trpc\/server|graphql|apollo-server|socket\.io|ws)$/, 'bridge', 'a web or RPC server framework'],
  [/^(?:electron|bullmq|bull|celery|kafkajs|amqplib|node-cron|agenda|rq|dramatiq|MassTransit|Hangfire)$/, 'services', 'a runtime or background-work library'],
  [/^(?:prisma|@prisma\/client|typeorm|sequelize|mongoose|knex|drizzle-orm|pg|mysql2|sqlalchemy|gorm|Microsoft\.EntityFrameworkCore|Dapper)$/, 'data', 'a database library']
]

const sumFiles = (n: number, total: number): number => (total === 0 ? 0 : n / total)

export function classifyTier(f: TierFacts): TierGuess {
  const score = emptyScore()
  const reasons: Array<{ tier: Tier; points: number; text: string }> = []
  const add = (tier: Tier, points: number, text: string): void => {
    score[tier] += points
    reasons.push({ tier, points, text })
  }

  // Folder names: the last meaningful segment counts most.
  const segments = f.dir.split('/').filter(Boolean)
  const named = [...segments]
  if (named.length === 0) named.push(f.name)
  named.slice(-3).forEach((segment, i, all) => {
    const word = segment.toLowerCase()
    const tier = WORD_TIER.get(word)
    if (!tier) return
    const last = i === all.length - 1
    // A folder that is itself called tests, scripts or demo holds tests and tooling whatever its contents look like.
    const points = tier === 'quality' && last ? 8 : (last ? 3 : 1.5) * (WEAK.has(word) ? 0.5 : 1)
    add(tier, points, `folder name “${segment}” suggests ${tier === 'quality' ? 'tests and tooling' : tier === 'shared' ? 'shared code' : tier === 'infra' ? 'infrastructure' : tier}`)
  })

  for (const pkg of f.packages.slice(0, 12)) {
    for (const [pattern, tier, what] of PACKAGE_TIERS) {
      if (pattern.test(pkg.name)) {
        add(tier, tier === 'data' ? 1 : 2, `imports ${pkg.name}, ${what}`)
        break
      }
    }
  }

  if (f.exposeFiles > 0) add('bridge', 3, 'exposes an API to another process')
  if (f.routeFiles > 0) add('bridge', sumFiles(f.routeFiles, f.files) >= 0.3 || f.routeFiles >= 3 ? 3 : 1, 'declares HTTP routes')
  if (f.handlerFiles > 0) add('bridge', sumFiles(f.handlerFiles, f.files) >= 0.3 ? 3 : 1, 'receives IPC messages')
  if (sumFiles(f.uiFiles, f.files) >= 0.4) add('interface', 3, 'most files are UI code')
  else if (f.uiFiles > 0) add('interface', 1, 'contains some UI code')
  if (f.clientFiles > 0 && f.uiFiles > 0) add('interface', 1, 'calls other parts from UI code')
  if (f.hasHtmlEntry) add('interface', 2, 'holds an HTML page that starts the app')
  if (f.hasCliEntry) add('interface', 1, 'holds a command-line entry point')
  if (f.hasServerEntry) add('services', 2, 'holds a server entry point')
  if (f.runtime === 'browser') add('interface', 1, 'runs in the browser')
  if (f.runtime === 'node' && score.interface === 0) add('services', 1, 'runs in Node')

  // Structure: what depends on it, and what it depends on.
  if (f.siblings >= 3) {
    if (f.fanOut === 0 && f.fanIn >= 2) add('shared', 2, `${f.fanIn} parts import it and it imports none of them`)
    else if (f.fanIn >= 3 && f.fanIn >= 2 * Math.max(1, f.fanOut)) add('shared', 1, `${f.fanIn} parts import it, more than it imports`)
  }

  let best: Tier = 'services'
  let top = 0
  // On a tie the earlier tier wins, and `quality` is last: it has to beat everything else to claim a component.
  for (const tier of TIE_ORDER) {
    if (score[tier] > top) {
      best = tier
      top = score[tier]
    }
  }
  const runnerUp = Math.max(0, ...TIE_ORDER.filter((t) => t !== best).map((t) => score[t]))
  const why = reasons
    .filter((r) => r.tier === best)
    .sort((a, b) => b.points - a.points)
    .slice(0, 3)
    .map((r) => r.text)

  if (top === 0) return { tier: 'services', confidence: 'low', why: ['nothing in its folder name, imports or structure points to a tier; placed with Services by default'] }
  const margin = top - runnerUp
  return { tier: best, confidence: top >= 4 && margin >= 2 ? 'high' : top >= 2 && margin >= 1 ? 'medium' : 'low', why }
}
