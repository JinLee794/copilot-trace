import { describe, expect, it } from 'vitest'
import { classifyRead, planReads, SETTINGS_MAX_BYTES } from '../src/core/arch/readPlan'

describe('classifyRead', () => {
  it('reads source, tests, manifests and infrastructure, and nothing else', () => {
    expect(classifyRead('src/app.ts')?.kind).toBe('source')
    expect(classifyRead('tests/app.test.ts')?.kind).toBe('source')
    expect(classifyRead('src/styles/main.css')?.kind).toBe('source')
    expect(classifyRead('package.json')?.kind).toBe('manifest')
    expect(classifyRead('web/tsconfig.app.json')?.kind).toBe('manifest')
    expect(classifyRead('svc/Api.csproj')?.kind).toBe('manifest')
    expect(classifyRead('Dockerfile')?.kind).toBe('infra')
    expect(classifyRead('.github/workflows/ci.yml')?.kind).toBe('infra')
    expect(classifyRead('deploy/k8s/web.yaml')?.kind).toBe('infra')
    expect(classifyRead('infra/main.bicep')?.kind).toBe('infra')
    expect(classifyRead('README.md')).toBeNull()
    expect(classifyRead('logo.png')).toBeNull()
    expect(classifyRead('config/settings.yaml')).toBeNull()
    expect(classifyRead('vite.config.ts')).toBeNull()
  })

  it('never reads dependencies, build output or generated files', () => {
    for (const path of ['node_modules/x/index.js', 'dist/app.js', 'src/gen.pb.go', 'package-lock.json', 'web/node_modules/a/package.json']) {
      expect(classifyRead(path)).toBeNull()
    }
  })

  it('gives settings files a small limit and source a larger one', () => {
    expect(classifyRead('package.json')?.limit).toBe(SETTINGS_MAX_BYTES)
    expect(classifyRead('src/a.ts')?.limit).toBeGreaterThan(SETTINGS_MAX_BYTES)
  })
})

describe('planReads', () => {
  const entry = (path: string, size: number | null = 100): { path: string; size: number | null } => ({ path, size })

  it('puts settings first and source from the top of the tree down', () => {
    const plan = planReads([entry('src/deep/er/z.ts'), entry('src/b.ts'), entry('a.ts'), entry('package.json'), entry('Dockerfile')])
    expect(plan.read.map((r) => r.path)).toEqual(['Dockerfile', 'package.json', 'a.ts', 'src/b.ts', 'src/deep/er/z.ts'])
    expect(plan.candidates).toBe(5)
  })

  it('leaves out source that is too large and counts it', () => {
    const plan = planReads([entry('big.ts', 5_000_000), entry('ok.ts'), entry('package.json', 999_999)])
    expect(plan.read.map((r) => r.path)).toEqual(['ok.ts'])
    expect(plan.tooLarge).toBe(1)
  })

  it('stops at the file count and at the byte budget, keeping the shallow files', () => {
    const files = Array.from({ length: 10 }, (_, i) => entry(`a/b/f${i}.ts`, 100))
    const counted = planReads([...files, entry('top.ts')], { maxFiles: 3, maxBytes: 1_000_000 })
    expect(counted.read.map((r) => r.path)).toEqual(['top.ts', 'a/b/f0.ts', 'a/b/f1.ts'])
    expect(counted.overLimit).toBe(8)

    const sized = planReads([entry('x.ts', 600), entry('y.ts', 600), entry('z.ts', 100)], { maxFiles: 100, maxBytes: 700 })
    expect(sized.read.map((r) => r.path)).toEqual(['x.ts', 'z.ts'])
    expect(sized.overLimit).toBe(1)
  })

  it('does not guess sizes when the listing has none', () => {
    const plan = planReads([entry('a.ts', null), entry('b.ts', null)], { maxFiles: 100, maxBytes: 1 })
    expect(plan.read).toHaveLength(2)
  })

  it('caps loose YAML files', () => {
    const yaml = Array.from({ length: 260 }, (_, i) => entry(`deploy/svc${i}.yaml`))
    const plan = planReads(yaml)
    expect(plan.read.length).toBe(200)
    expect(plan.overLimit).toBe(60)
  })
})
