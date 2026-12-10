import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectInfra } from '@core/arch/infra'
import type { InfraAsset } from '@core/arch/infra'
import { parseYaml, parseYamlWithLines } from '@core/arch/lightYaml'
import { fake } from './helpers'

/** Parsed maps have a null prototype; compare them as plain JSON. */
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v))

const detect = (files: Record<string, string>) => detectInfra(Object.entries(files).map(([path, text]) => ({ path, size: text.length, text })))

const asset = (r: ReturnType<typeof detect>, id: string): InfraAsset => {
  const a = r.assets.find((x) => x.id === id)
  if (!a) throw new Error(`no asset ${id}; have ${r.assets.map((x) => x.id).join(', ')}`)
  return a
}

const refs = (a: InfraAsset, kind: string): string[] => a.refs.filter((r) => r.kind === kind).map((r) => r.path)

describe('parseYaml', () => {
  it('reads nested maps, sequences, sequences of maps and flow forms', () => {
    const doc = parseYaml(
      'a:\n  b: 1\n  c: [x, "y z", {k: v}]\nd:\n- 1\n- two\n- name: n\n  image: i\n  ports:\n    - 80\n    - "443"\ne:\n  - - p\n    - q\nempty:\nflow: {a: 1, b: [2, 3]}\n'
    )
    expect(plain(doc)).toEqual([
      {
        a: { b: 1, c: ['x', 'y z', { k: 'v' }] },
        d: [1, 'two', { name: 'n', image: 'i', ports: [80, '443'] }],
        e: [['p', 'q']],
        empty: null,
        flow: { a: 1, b: [2, 3] }
      }
    ])
  })

  it('reads block scalars, comments, quotes and typed scalars', () => {
    const [doc] = plain(parseYaml('run: |\n  echo hi\n  echo there\n\nfold: >-\n  one\n  two\nq: \'it\'\'s # not\' # c\nd: "x\\ty"\nc: echo "hi" # c\nn: 12\nv: 1.10\no: 0755\nt: true\nz: ~\nk: yes\n')) as Array<Record<string, unknown>>
    expect(doc).toEqual({ run: 'echo hi\necho there\n', fold: 'one two', q: "it's # not", d: 'x\ty', c: 'echo "hi"', n: 12, v: '1.10', o: '0755', t: true, z: null, k: 'yes' })
  })

  it('splits documents, ignores anchors and tags, and survives CRLF', () => {
    expect(plain(parseYaml('---\na: 1\n---\nb: &x [1, 2]\nc: *x\nd: !!str 5\n<<: *x\n...\n'))).toEqual([{ a: 1 }, { b: [1, 2], c: '*x', d: 5, '<<': '*x' }])
    expect(plain(parseYaml('a: 1\r\nb:\r\n  - x\r\n  - y\r\n'))).toEqual([{ a: 1, b: ['x', 'y'] }])
    expect(plain(parseYaml('k:\n- a\n- b\nz: 1\n'))).toEqual([{ k: ['a', 'b'], z: 1 }])
  })

  it('keeps hostile keys harmless and never throws on malformed input', () => {
    const [doc] = parseYaml('__proto__: 1\nconstructor: {a: 2}\n') as Array<Record<string, unknown>>
    expect(Object.getPrototypeOf(doc)).toBeNull()
    for (const bad of ['a: [1, 2\nb: {', '\t- x\n\t  y: z', ': : :\n- - -\n  ?', '"unterminated\nfoo: bar', 'a: |\n', '- \n-\n- :', '{{{{', '\u0000\u0001', '%YAML 1.2\n---\n']) {
      expect(() => parseYaml(bad)).not.toThrow()
    }
    expect(parseYaml('')).toEqual([])
  })

  it('stays linear on 300 KB pathological input', () => {
    const inputs = [
      '['.repeat(300_000),
      'a: ' + '{a: '.repeat(75_000),
      '- '.repeat(150_000),
      ' '.repeat(100) + 'a:\n' + '  '.repeat(50) + 'b: 1\n'.repeat(20_000),
      'k: "' + 'x\n  '.repeat(75_000),
      Array.from({ length: 30_000 }, (_, i) => `${' '.repeat(i % 60)}k${i}: [${i}`).join('\n')
    ]
    for (const text of inputs) {
      const t0 = performance.now()
      parseYaml(text)
      expect(performance.now() - t0).toBeLessThan(500)
    }
  })
})

describe('parseYamlWithLines', () => {
  it('reports the line of a key by dotted path, falling back to the nearest ancestor', () => {
    const { docs, lineOf } = parseYamlWithLines('a:\n  b:\n    - x: 1\n      y: 2\n---\nz:\n  - q\n')
    expect(docs).toHaveLength(2)
    expect(lineOf(0, ['a'])).toBe(1)
    expect(lineOf(0, ['a', 'b'])).toBe(2)
    expect(lineOf(0, ['a', 'b', 0])).toBe(3)
    expect(lineOf(0, ['a', 'b', 0, 'y'])).toBe(4)
    expect(lineOf(1, ['z', 0])).toBe(7)
    expect(lineOf(0, ['a', 'nope'])).toBe(1)
    expect(lineOf(5, ['a'])).toBe(0)
  })
})

describe('detectInfra: containers', () => {
  it('reads a multi-stage Dockerfile', () => {
    const r = detect({
      'web/Dockerfile': [
        'ARG NODE=20',
        'FROM node:${NODE} AS build',
        'WORKDIR /app',
        'COPY package.json src ./',
        'RUN npm ci \\',
        '  && npm run build',
        'FROM build AS test',
        'FROM nginx:1.27-alpine',
        'COPY --from=build /app/dist /usr/share/nginx/html',
        'COPY nginx.conf https://example.com/x.conf /etc/nginx/',
        'EXPOSE 80 8443/tcp',
        'CMD ["nginx", "-g", "daemon off;"]'
      ].join('\n'),
      'web/package.json': '{}',
      'web/src/index.ts': '',
      'web/nginx.conf': ''
    })
    const a = asset(r, 'docker:web/Dockerfile')
    expect(a).toMatchObject({ kind: 'dockerfile', name: 'web', provenance: 'derived', images: ['node:20', 'nginx:1.27-alpine'], ports: ['80', '8443'] })
    expect(a.entries).toEqual([{ label: 'nginx -g daemon off;', line: 12, why: 'Dockerfile CMD' }])
    expect(refs(a, 'builds').sort()).toEqual(['web/nginx.conf', 'web/package.json', 'web/src'])
    expect(a.refs[0].why).toContain('assumed build context')
    expect(a.detail).toContain('multi-stage build: 3 stages')
  })

  it('links Compose services, resolves build contexts and reports missing ones', () => {
    const token = fake('fake', 'tok')
    const r = detect({
      'docker-compose.yml': [
        'services:',
        '  api:',
        '    build:',
        '      context: ./api',
        '      dockerfile: Dockerfile.dev',
        '    ports: ["8080:80"]',
        '    depends_on:',
        '      db:',
        '        condition: service_healthy',
        '    volumes:',
        '      - ./api/src:/app/src',
        '      - data:/var/data',
        '    environment:',
        `      TOKEN: ${token}`,
        '      MODE: dev',
        '    command: npm start',
        '  db:',
        '    image: postgres:16',
        '  web:',
        '    build: ./missing'
      ].join('\n'),
      'api/Dockerfile.dev': 'FROM python:3.12\nCOPY src ./src\n',
      'api/src/main.py': ''
    })
    const api = asset(r, 'compose:docker-compose.yml#api')
    expect(api.kind).toBe('compose')
    expect(api.needs.map((n) => n.id).sort()).toEqual(['compose:docker-compose.yml#db', 'docker:api/Dockerfile.dev'])
    expect(refs(api, 'builds')).toEqual(['api', 'api/Dockerfile.dev'])
    expect(refs(api, 'mounts')).toEqual(['api/src'])
    expect(api.ports).toEqual(['8080:80'])
    expect(api.entries[0]).toMatchObject({ label: 'npm start', line: 16 })
    expect(api.detail).toContain('2 env vars')
    expect(api.images).toEqual([])
    expect(asset(r, 'compose:docker-compose.yml#db').images).toEqual(['postgres:16'])
    expect(r.findings).toEqual([{ message: expect.stringContaining('"./missing"'), path: 'docker-compose.yml', line: 20 }])
    expect(JSON.stringify(r)).not.toContain(token)

    // COPY sources resolve against the context the compose file declared
    const df = asset(r, 'docker:api/Dockerfile.dev')
    expect(df.refs).toMatchObject([{ kind: 'builds', path: 'api/src' }])
    expect(df.refs[0].why).toContain('compose service api')
  })

  it('reads Kubernetes workloads, wires Service and Ingress to them and flags dangling ones', () => {
    const password = fake('fake', 'pw7')
    const r = detect({
      'deploy/api.yaml': [
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: api',
        'spec:',
        '  replicas: 3',
        '  selector:',
        '    matchLabels: {app: api}',
        '  template:',
        '    metadata:',
        '      labels:',
        '        app: api',
        '        tier: web',
        '    spec:',
        '      containers:',
        '        - name: api',
        '          image: ghcr.io/acme/api:1.2',
        '          ports:',
        '            - containerPort: 8080',
        '          command: ["node", "server.js"]',
        '---',
        'apiVersion: v1',
        'kind: Service',
        'metadata: {name: api}',
        'spec:',
        '  selector: {app: api}',
        '  ports:',
        '    - port: 80',
        '      targetPort: 8080',
        '---',
        'apiVersion: v1',
        'kind: Service',
        'metadata: {name: orphan}',
        'spec:',
        '  selector: {app: nothing}',
        '  ports: [{port: 80}]',
        '---',
        'apiVersion: networking.k8s.io/v1',
        'kind: Ingress',
        'metadata: {name: web}',
        'spec:',
        '  rules:',
        '    - host: example.com',
        '      http:',
        '        paths:',
        '          - path: /',
        '            backend:',
        '              service: {name: api, port: {number: 80}}',
        '          - path: /ghost',
        '            backend:',
        '              service: {name: ghost, port: {number: 80}}'
      ].join('\n'),
      'deploy/secret.yaml': `apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\nstringData:\n  password: ${password}\n`,
      'package.json': '{"name":"x","version":"1.0.0"}'
    })
    const dep = asset(r, 'k8s:deploy/api.yaml#Deployment/api')
    expect(dep).toMatchObject({ kind: 'kubernetes', images: ['ghcr.io/acme/api:1.2'], ports: ['8080'], line: 1 })
    expect(dep.detail).toContain('replicas: 3')
    expect(dep.entries[0]).toMatchObject({ label: 'api: node server.js', line: 20 })
    expect(asset(r, 'k8s:deploy/api.yaml#Service/api').needs.map((n) => n.id)).toEqual([dep.id])
    expect(asset(r, 'k8s:deploy/api.yaml#Service/orphan').needs).toEqual([])
    expect(asset(r, 'k8s:deploy/api.yaml#Ingress/web').needs.map((n) => n.id)).toEqual(['k8s:deploy/api.yaml#Service/api'])
    expect(r.findings).toHaveLength(2)
    expect(r.findings[0]).toMatchObject({ path: 'deploy/api.yaml', line: 35 })
    expect(r.findings[0].message).toContain('"orphan"')
    expect(r.findings[1]).toMatchObject({ path: 'deploy/api.yaml' })
    expect(r.findings[1].message).toContain('"ghost"')

    const cfg = asset(r, 'k8s:deploy/secret.yaml#config')
    expect(cfg.name).toBe('config & storage')
    expect(JSON.stringify(r)).not.toContain(password)
  })

  it('reads a Helm chart without parsing templates', () => {
    const r = detect({
      'charts/shop/Chart.yaml': 'apiVersion: v2\nname: shop\nversion: 1.4.0\nappVersion: "2.0"\ndependencies:\n  - name: redis\n    version: 17.x\n    repository: https://charts.bitnami.com/bitnami\n',
      'charts/shop/templates/deployment.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n'
    })
    expect(r.assets).toHaveLength(1)
    expect(r.assets[0]).toMatchObject({ id: 'helm:charts/shop/Chart.yaml', kind: 'helm', name: 'shop' })
    expect(r.assets[0].detail).toEqual(['version 1.4.0', 'appVersion 2.0', 'dependencies: redis'])
  })
})

describe('detectInfra: cloud infrastructure', () => {
  it('aggregates Terraform per directory and links local modules', () => {
    const r = detect({
      'infra/main.tf': [
        '# resource "fake" "commented" {',
        'provider "aws" { region = "us-east-1" }',
        'resource "aws_s3_bucket" "a" {}',
        'resource "aws_s3_bucket" "b" {',
        '  tags = { Name = "${var.x}-{" }',
        '}',
        'data "aws_caller_identity" "me" {}',
        'module "net" {',
        '  source = "./modules/net"',
        '}'
      ].join('\n'),
      'infra/outputs.tf': 'resource "aws_iam_role" "r" {\n  assume_role_policy = <<EOT\n  { "x": "resource \\"y\\" \\"z\\" {" }\nEOT\n}\n',
      'infra/modules/net/main.tf': 'resource "aws_vpc" "v" {}\n'
    })
    expect(r.assets.map((a) => a.id)).toEqual(['tf:infra', 'tf:infra/modules/net'])
    const root = asset(r, 'tf:infra')
    expect(root).toMatchObject({ kind: 'terraform', name: 'infra', subtitle: 'Terraform module · 3 resources', path: 'infra/main.tf', line: 3 })
    expect(root.detail[0]).toBe('3 resources: aws_s3_bucket ×2, aws_iam_role')
    expect(refs(root, 'deploys')).toEqual(['infra/modules/net'])
    expect(root.needs).toEqual([{ id: 'tf:infra/modules/net', why: expect.stringContaining('./modules/net') }])
    expect(root.images).toEqual([])
  })

  it('reads Bicep resources and module needs', () => {
    const r = detect({
      'infra/main.bicep': [
        "targetScope = 'resourceGroup'",
        '@secure()',
        'param secret string',
        'param location string',
        "module api './api.bicep' = {",
        "  name: 'api'",
        '  params: { location: location }',
        '}',
        "resource plan 'Microsoft.Web/serverfarms@2022-03-01' = {",
        '  name: plan',
        '}',
        "// resource ignored 'Microsoft.Ignored/x@1' = {"
      ].join('\n'),
      'infra/api.bicep': "resource site 'Microsoft.Web/sites@2022-03-01' = {\n}\n",
      'infra/main.bicepparam': "using './main.bicep'\n"
    })
    expect(r.assets.map((a) => a.id)).toEqual(['bicep:infra/api.bicep', 'bicep:infra/main.bicep'])
    const main = asset(r, 'bicep:infra/main.bicep')
    expect(main.needs).toEqual([{ id: 'bicep:infra/api.bicep', why: 'module api' }])
    expect(main.detail).toEqual(expect.arrayContaining(['1 resources: Microsoft.Web/serverfarms', '2 params', 'targetScope resourceGroup']))
    expect(main.refs).toMatchObject([{ kind: 'deploys', path: 'infra/api.bicep', line: 5 }])
  })
})

describe('detectInfra: delivery', () => {
  it('reads a GitHub Actions workflow: triggers, path filters, working directories, deploys', () => {
    const r = detect({
      '.github/workflows/ci.yml': [
        'name: CI',
        'on:',
        '  push:',
        '    branches: [main]',
        '    paths:',
        "      - 'api/**'",
        "      - '!api/docs/**'",
        '  pull_request:',
        '  schedule:',
        "    - cron: '0 3 * * 1'",
        'jobs:',
        '  test:',
        '    runs-on: ubuntu-latest',
        '    defaults:',
        '      run:',
        '        working-directory: api',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm ci',
        '      - run: cd ../web && npm test',
        '      - run: pytest ../tests/unit -q',
        '  deploy:',
        '    runs-on: ubuntu-latest',
        '    environment: production',
        '    steps:',
        '      - uses: azure/webapps-deploy@v3',
        '        with:',
        '          package: api/dist',
        '      - uses: docker/build-push-action@v5',
        '        with:',
        '          context: api',
        '          file: api/Dockerfile',
        '      - run: azd deploy --no-prompt'
      ].join('\n'),
      'api/package.json': '{}',
      'api/dist/app.js': '',
      'api/Dockerfile': 'FROM node:20\nCOPY dist ./dist\n',
      'web/package.json': '{}',
      'tests/unit/test_a.py': ''
    })
    const wf = asset(r, 'workflow:.github/workflows/ci.yml')
    expect(wf).toMatchObject({ kind: 'workflow', name: 'CI', subtitle: 'GitHub Actions · on push, pull_request, schedule' })
    expect(wf.entries.map((e) => [e.label, e.line])).toEqual([['push', 3], ['pull_request', 8], ['schedule', 10]])
    expect(wf.entries[2].why).toBe('cron 0 3 * * 1')
    expect(refs(wf, 'triggers-on')).toEqual(['api'])
    expect(refs(wf, 'builds')).toEqual(expect.arrayContaining(['api', 'web', 'tests/unit', 'api/Dockerfile']))
    expect(wf.refs.find((x) => x.path === 'web')).toMatchObject({ line: 20 })
    expect(refs(wf, 'deploys')).toEqual(['api/dist'])
    expect(wf.detail).toEqual(expect.arrayContaining(['deploys with azure/webapps-deploy', 'deploys with azd deploy', 'builds with docker/build-push-action', 'environments: production']))
    expect(wf.needs).toEqual([{ id: 'docker:api/Dockerfile', why: 'builds Dockerfile' }])
    // the workflow tells the Dockerfile where its build context is
    expect(asset(r, 'docker:api/Dockerfile').refs[0]).toMatchObject({ path: 'api/dist', kind: 'builds' })
  })

  it('reads azd services', () => {
    const r = detect({
      'azure.yaml': 'name: shop\nservices:\n  api:\n    project: ./src/api\n    host: containerapp\n    language: python\n  web:\n    project: ./src/missing\n    host: staticwebapp\n',
      'src/api/app.py': ''
    })
    expect(r.assets.map((a) => a.id)).toEqual(['platform:azure.yaml#api', 'platform:azure.yaml#web'])
    const api = asset(r, 'platform:azure.yaml#api')
    expect(api).toMatchObject({ kind: 'platform', name: 'api', subtitle: 'Azure Developer CLI service · host containerapp · python', line: 3 })
    expect(api.refs).toEqual([{ kind: 'deploys', path: 'src/api', why: 'azure.yaml services.api.project', line: 4 }])
    expect(r.findings).toEqual([{ message: expect.stringContaining('"./src/missing"'), path: 'azure.yaml', line: 8 }])
  })

  it('reads a Procfile as process entries', () => {
    const r = detect({ Procfile: 'web: gunicorn app:app\nworker: python worker.py\n', 'worker.py': '' })
    const a = asset(r, 'platform:Procfile')
    expect(a.kind).toBe('platform')
    expect(a.entries.map((e) => e.label)).toEqual(['web', 'worker'])
    expect(a.entries[1]).toMatchObject({ line: 2, why: 'Procfile process: python worker.py' })
    expect(refs(a, 'runs')).toEqual(['worker.py'])
  })
})

describe('detectInfra: limits and robustness', () => {
  it('caps assets, ignores unread or oversized files and never throws on junk', () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 320; i++) files[`svc${i}/Dockerfile`] = `FROM node:${i}\n`
    const r = detect(files)
    expect(r.assets).toHaveLength(300)
    expect(r.findings.some((f) => f.message.includes('20 more'))).toBe(true)
    expect(new Set(r.assets.map((a) => a.id)).size).toBe(300)

    const big = detectInfra([
      { path: 'Dockerfile', size: 600 * 1024, text: 'FROM node\n' },
      { path: 'docker-compose.yml', size: 10, text: null }
    ])
    expect(big.assets).toEqual([])

    const t0 = performance.now()
    const junk = detect({
      'a.tf': 'resource "a" "b" {\n'.repeat(15_000),
      'b.tf': 'x "${"'.repeat(40_000),
      'c.bicep': "resource x '".repeat(20_000),
      'Dockerfile': 'FROM a\nCOPY <<EOF /x\n'.repeat(10_000),
      'docker-compose.yml': 'services:\n' + '  s: {build: [\n'.repeat(20_000),
      '.github/workflows/x.yml': 'on: [push\njobs: {'.repeat(20_000),
      'k.yaml': 'apiVersion: v1\nkind: Service\n' + 'spec: {selector: {'.repeat(20_000)
    })
    expect(Array.isArray(junk.assets) && Array.isArray(junk.findings)).toBe(true)
    expect(performance.now() - t0).toBeLessThan(5000)
  })

  it('runs over this repository without throwing', () => {
    const root = process.cwd()
    const files: Array<{ path: string; size: number; text: string | null }> = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (files.length >= 4000 || ['node_modules', '.git', 'out', 'dist', 'coverage'].includes(name)) continue
        const full = join(dir, name)
        const st = statSync(full)
        if (st.isDirectory()) walk(full)
        else files.push({ path: relative(root, full).split('\\').join('/'), size: st.size, text: st.size <= 512 * 1024 ? readFileSync(full, 'utf8') : null })
      }
    }
    walk(root)
    const result = detectInfra(files)
    expect(Array.isArray(result.assets)).toBe(true)
    expect(Array.isArray(result.findings)).toBe(true)
    expect(new Set(result.assets.map((a) => a.id)).size).toBe(result.assets.length)
  })
})
