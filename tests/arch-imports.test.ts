import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createResolver, extractImports, parseJsonc } from '../src/core/arch/imports'
import type { ImportKind, ImportRef, Resolution } from '../src/core/arch/imports'
import type { InputFile } from '../src/core/arch/types'

const file = (path: string, text: string | null = ''): InputFile => ({ path, size: text?.length ?? 0, text })
const show = (refs: ImportRef[]): string[] => refs.map((r) => `${r.kind}:${r.spec}`)
const ref = (spec: string, kind: ImportKind = 'static'): ImportRef => ({ spec, line: 1, kind })
const lines = (...l: string[]): string => l.join('\n')

describe('extractImports: TypeScript and JavaScript', () => {
  it('reads every static, re-export, require and dynamic form', () => {
    const text = lines(
      "import a from './a'",
      'import {',
      '  b,',
      '  c as d',
      '} from "./b"',
      "import * as ns from './ns'",
      "import './side'",
      "import def, { named } from './mixed'",
      "import type { T } from './types'",
      "import { type U, type V } from './all-types'",
      "import { type W, x } from './some-types'",
      "export * from './re1'",
      "export * as star from './re2'",
      "export { y } from './re3'",
      "export type { Z } from './re4'",
      "import legacy = require('./legacy')",
      "const r = require('./req')",
      "const m = await import('./dyn')",
      "const tpl = import(`./tpl`)",
      "const w = new URL('./worker.ts', import.meta.url)"
    )
    expect(show(extractImports('ts', text))).toEqual([
      'static:./a',
      'static:./b',
      'static:./ns',
      'side-effect:./side',
      'static:./mixed',
      'type:./types',
      'type:./all-types',
      'static:./some-types',
      'reexport:./re1',
      'reexport:./re2',
      'reexport:./re3',
      'type:./re4',
      'require:./legacy',
      'require:./req',
      'dynamic:./dyn',
      'dynamic:./tpl',
      'dynamic:./worker.ts'
    ])
  })

  it('reports the line where the statement starts', () => {
    const refs = extractImports('ts', lines('// header', 'import {', '  a,', '  b', "} from './x'", '', "require('./y')"))
    expect(refs.map((r) => [r.spec, r.line])).toEqual([
      ['./x', 2],
      ['./y', 7]
    ])
  })

  it('ignores comments, globs, non-literal specifiers and look-alikes', () => {
    const text = lines(
      "// import a from './line-comment'",
      "/* import b from './block-comment'",
      "   import c from './block-comment-2' */",
      ' * import d from "./jsdoc"',
      "const g = import.meta.glob('./pages/*.ts')",
      'const n = import(name)',
      "const u = new URL('https://example.com/x', import.meta.url)",
      "const v = new URL('./no-meta.ts', base)",
      "const myrequire = (s) => s; myrequire('./not')",
      "obj.import('./method')",
      "import real from './real'"
    )
    expect(show(extractImports('js', text))).toEqual(['static:./real'])
  })

  it('scans .vue and .svelte files as plain text', () => {
    const text = lines('<script setup lang="ts">', "import Foo from './Foo.vue'", '</script>')
    expect(show(extractImports('vue', text))).toEqual(['static:./Foo.vue'])
    expect(show(extractImports('svelte', text))).toEqual(['static:./Foo.vue'])
  })

  it('never throws and returns nothing for other languages', () => {
    expect(extractImports('ts', "import { a\nfrom 'x'")).toEqual([])
    expect(extractImports('ts', 'import')).toEqual([])
    expect(extractImports('ts', "export { a } from '")).toEqual([])
    expect(extractImports('ts', '/* never closed import a from "x"')).toEqual([])
    expect(extractImports('md', "import a from './a'")).toEqual([])
    expect(extractImports('nope', '')).toEqual([])
  })
})

describe('extractImports: template literals', () => {
  const at = (refs: ImportRef[]): Array<[string, number]> => refs.map((r) => [r.spec, r.line])

  it('does not read import-like text inside a template literal', () => {
    const text = lines(
      'export const SOURCES = {',
      "  session: `import { signToken } from './token'",
      '',
      'export const SESSION_MS = 1',
      '`,',
      '  other: `',
      "import x from './other'",
      "const y = require('./fake')",
      '`',
      '}',
      "import real from './real'"
    )
    expect(at(extractImports('ts', text))).toEqual([['./real', 11]])
  })

  it('keeps code inside ${} visible, nested templates and braces included', () => {
    const text = lines(
      'const html = `',
      '  import hidden from "./nope"',
      "  ${ await import('./x') }",
      "  ${ `nested ${ require('./y') } import z from './nested'` }",
      "  ${ fn({ a: { b: 1 } }, `deep ${ import('./z') }`) } import after from './after-brace'",
      '`',
      "import tail from './tail'"
    )
    expect(extractImports('ts', text).map((r) => [r.kind, r.spec, r.line])).toEqual([
      ['dynamic', './x', 3],
      ['require', './y', 4],
      ['dynamic', './z', 5],
      ['static', './tail', 7]
    ])
  })

  it('still reports import() and require() whose argument is a template literal', () => {
    const text = lines('const m = await import(`./pages/${name}`)', 'const r = require(`./x`)', 'const n = import( `./p/${n}` )')
    expect(show(extractImports('ts', text))).toEqual(['dynamic:./pages/${name}', 'require:./x', 'dynamic:./p/${n}'])
  })

  it('is not fooled by backticks in comments, strings and regexes, or by quotes inside a template', () => {
    const text = lines(
      '// a stray ` in a line comment',
      '/* and one ` in a block comment */',
      "const a = 'it`s'",
      'const b = "say `hi`"',
      'const c = /`/g.test(s)',
      "import real from './real'",
      'const d = `it\'s "quoted" and \\` escaped and \\${ not code } import e from \'./e\'`',
      "import after from './after'"
    )
    expect(at(extractImports('ts', text))).toEqual([
      ['./real', 6],
      ['./after', 8]
    ])
  })

  it('keeps line numbers exact after multi-line templates', () => {
    const text = lines('const a = `', 'one', 'two', '`', 'const b = `${', "  await import('./y')", '}`', "import x from './x'", "require('./z')")
    expect(at(extractImports('ts', text))).toEqual([
      ['./y', 6],
      ['./x', 8],
      ['./z', 9]
    ])
  })

  it('blanks an unterminated template to the end of the file, but an unterminated ${ leaves the rest as code', () => {
    expect(at(extractImports('ts', lines("import a from './a'", 'const t = `oops', "import b from './b'")))).toEqual([['./a', 1]])
    expect(at(extractImports('ts', lines("import a from './a'", 'const t = `${ x', "import b from './b'")))).toEqual([['./a', 1], ['./b', 3]])
  })

  it('ignores an import keyword that opens a quoted string', () => {
    const text = lines('write(p, "import { retry } from \'./retry\'\\n")', "const s = 'import a from \"./a\"'", "import real from './real'")
    expect(at(extractImports('js', text))).toEqual([['./real', 3]])
  })

  it('masks template literals only inside <script> blocks of .vue and .svelte', () => {
    const text = lines(
      '<template><p>Use `ticks` carefully, one ` is stray</p></template>',
      '<script setup lang="ts">',
      "import Foo from './Foo.vue'",
      'const demo = `',
      "import fake from './fake'",
      '`',
      "const lazy = () => import('./Lazy.vue')",
      '</script>'
    )
    for (const lang of ['vue', 'svelte']) expect(at(extractImports(lang, text)), lang).toEqual([['./Foo.vue', 3], ['./Lazy.vue', 7]])
  })
})

describe('extractImports: code inside quoted strings', () => {
  const fixtures = [
    "import legacy = require('./legacy')",
    "const m = await import('./dyn')",
    'const tpl = import(`./tpl`)',
    "const w = new URL('./worker.ts', import.meta.url)",
    "export * from './z'",
    "const r = require('./r')"
  ]

  it('ignores source code that is itself a string on the same line', () => {
    for (const code of fixtures) {
      const entry = `  ${JSON.stringify(code)},`
      expect(extractImports('ts', entry), entry).toEqual([])
      expect(extractImports('ts', `lines.push('${code.replace(/'/g, '"')}')`), code).toEqual([])
    }
  })

  it('still reads real code, including code that follows a string that already closed', () => {
    const text = lines(
      "import x from './y'",
      "export * from './z'",
      "const m = await import('./dyn')",
      "require('./a')",
      "const s = 'a'; require('./b')",
      'const t = `it\'s`; require("./c")',
      "/* it's */ require('./d')",
      'const q = "a\\"b"; require(\'./e\')'
    )
    expect(show(extractImports('ts', text))).toEqual([
      'static:./y',
      'reexport:./z',
      'dynamic:./dyn',
      'require:./a',
      'require:./b',
      'require:./c',
      'require:./d',
      'require:./e'
    ])
  })

  it('applies to .vue and .svelte scripts too', () => {
    const text = lines('<script>', 'const code = "const m = await import(\'./dyn\')"', "const real = () => import('./Real.vue')", '</script>')
    for (const lang of ['vue', 'svelte']) expect(show(extractImports(lang, text)), lang).toEqual(['dynamic:./Real.vue'])
  })

  it('ignores a PHP include inside a string, keeps the real one', () => {
    const text = lines('<?php', "$s = \"require 'quoted.php'\"; require 'real.php';", "$t = 'include \"also.php\"';")
    expect(show(extractImports('php', text))).toEqual(['include:real.php'])
  })

  it('needs no guard for Python: strings are already blanked', () => {
    expect(extractImports('py', 'x = "import os"')).toEqual([])
    expect(show(extractImports('py', 'import os'))).toEqual(['static:os'])
  })
})

describe('extractImports: Python', () => {
  it('reads plain, aliased, relative and parenthesised imports', () => {
    const text = lines(
      'from __future__ import annotations',
      'import os, sys as system',
      'import a.b.c as abc',
      'from . import sibling, other',
      'from .. import up',
      'from ..pkg.mod import y',
      'from a.b import (c,',
      '    d)',
      '"""',
      'import in_docstring',
      '"""',
      '# import commented',
      'x = "import in_string"'
    )
    expect(show(extractImports('py', text))).toEqual([
      'static:os',
      'static:sys',
      'static:a.b.c',
      'module:.',
      'module:.sibling',
      'module:.other',
      'module:..',
      'module:..up',
      'static:..pkg.mod',
      'module:..pkg.mod.y',
      'static:a.b',
      'module:a.b.c',
      'module:a.b.d'
    ])
  })
})

describe('extractImports: Go', () => {
  it('reads single imports and blocks with aliases', () => {
    const text = lines(
      'package main',
      '',
      'import "fmt"',
      'import (',
      '\t"net/http"',
      '\t_ "embed"',
      '\tstr "strings"',
      '\t. "github.com/x/y"',
      '\t// "commented/out"',
      ')',
      'var s = `import "raw/string"`'
    )
    expect(show(extractImports('go', text))).toEqual([
      'static:fmt',
      'static:net/http',
      'side-effect:embed',
      'static:strings',
      'static:github.com/x/y'
    ])
  })
})

describe('extractImports: C#', () => {
  it('reads namespace imports but not disposable using statements', () => {
    const text = lines(
      'using System;',
      'global using Acme.Core;',
      'using static Acme.Util.Helpers;',
      'using Json = Newtonsoft.Json.JsonConvert;',
      'using var stream = new MemoryStream();',
      'using (var x = Foo()) { }',
      'using Stream s = Open();',
      '// using Commented.Out;',
      'namespace Acme.App;'
    )
    expect(show(extractImports('cs', text))).toEqual([
      'static:System',
      'static:Acme.Core',
      'static:Acme.Util.Helpers',
      'static:Newtonsoft.Json.JsonConvert'
    ])
  })
})

describe('extractImports: Java and Kotlin', () => {
  it('reads classes, statics and wildcards', () => {
    const text = lines(
      'package com.acme;',
      'import java.util.List;',
      'import static org.junit.Assert.assertEquals;',
      'import com.acme.util.*;',
      '// import commented.Out;'
    )
    expect(show(extractImports('java', text))).toEqual(['static:java.util.List', 'static:org.junit.Assert.assertEquals', 'static:com.acme.util.*'])
  })

  it('reads Kotlin imports without semicolons and drops the alias', () => {
    expect(show(extractImports('kt', lines('import com.acme.Foo as Bar', 'import kotlinx.coroutines.flow.Flow')))).toEqual([
      'static:com.acme.Foo',
      'static:kotlinx.coroutines.flow.Flow'
    ])
  })
})

describe('extractImports: Rust', () => {
  it('reads mod declarations and use trees', () => {
    const text = lines(
      'mod util;',
      'pub mod api;',
      'mod inline { fn x() {} }',
      'use crate::a::b::{c, d};',
      'pub use self::x::Y;',
      'pub(crate) use super::z;',
      'use serde::{Deserialize, Serialize};',
      'use crate::{foo, bar::Baz};',
      'extern crate rand;',
      "const C: char = 'x'; // use commented::out;"
    )
    expect(show(extractImports('rs', text))).toEqual([
      'module:util',
      'module:api',
      'static:crate::a::b',
      'static:self::x::Y',
      'static:super::z',
      'static:serde',
      'static:crate::foo',
      'static:crate::bar::Baz',
      'static:rand'
    ])
  })
})

describe('extractImports: Ruby, PHP, C', () => {
  it('reads Ruby requires and skips =begin blocks', () => {
    const text = lines("require 'json'", "require_relative 'lib/helper'", 'load "tasks/x.rb"', "# require 'commented'", '=begin', "require 'blocked'", '=end')
    expect(show(extractImports('rb', text))).toEqual(['require:json', 'include:./lib/helper', 'include:tasks/x.rb'])
  })

  it('reads PHP use statements and includes', () => {
    const text = lines(
      '<?php',
      'use App\\Models\\User;',
      'use App\\Http\\{Request, Response};',
      "require_once __DIR__ . '/boot.php';",
      "include 'inc/x.php';",
      '// use Not\\Imported;',
      "$x->include('nope');"
    )
    expect(show(extractImports('php', text))).toEqual(['static:App\\Models\\User', 'static:App\\Http', 'include:./boot.php', 'include:inc/x.php'])
  })

  it('reads C includes and keeps the angle brackets', () => {
    const text = lines('#include "util.h"', '#include <stdio.h>', '#  include "spaced.h"', '// #include "commented.h"', '/* #include "block.h" */')
    expect(show(extractImports('c', text))).toEqual(['include:util.h', 'include:<stdio.h>', 'include:spaced.h'])
    expect(show(extractImports('cpp', '#include <vector>'))).toEqual(['include:<vector>'])
  })
})

describe('parseJsonc', () => {
  it('accepts comments, trailing commas and a BOM', () => {
    const text = '\ufeff{\n  // line\n  "a": 1, /* block */\n  "url": "http://x//y",\n  "list": [1, 2,],\n}'
    expect(parseJsonc(text)).toEqual({ a: 1, url: 'http://x//y', list: [1, 2] })
  })

  it('returns undefined instead of throwing', () => {
    expect(parseJsonc('{ nope')).toBeUndefined()
    expect(parseJsonc('')).toBeUndefined()
  })
})

const resolveOf = (files: InputFile[], from: string, spec: string, kind: ImportKind = 'static'): Resolution => {
  const lang = from.slice(from.lastIndexOf('.') + 1)
  const norm = { ts: 'ts', tsx: 'ts', js: 'js', vue: 'vue', py: 'py', go: 'go', cs: 'cs', java: 'java', kt: 'kt', rs: 'rs', rb: 'rb', php: 'php', c: 'c', h: 'c' }[lang] ?? lang
  return createResolver(files).resolve(from, norm, ref(spec, kind))
}

describe('resolver: TypeScript and JavaScript', () => {
  const files = [
    file('tsconfig.base.json', '{\n // shared\n "compilerOptions": { "baseUrl": ".", "paths": { "@core/*": ["src/core/*"], "@lib": ["src/lib/index.ts"], }, },\n}'),
    file('tsconfig.json', '{ "extends": "./tsconfig.base.json", "include": ["src"] }'),
    file('src/core/api.ts'),
    file('src/lib/index.ts'),
    file('src/app/main.ts'),
    file('src/app/util.ts'),
    file('src/app/Button.vue'),
    file('src/app/style.css'),
    file('src/app/logo.svg'),
    file('src/app/worker.ts'),
    file('src/app/sub/index.tsx'),
    file('src/app/types.d.ts')
  ]
  const resolver = createResolver(files)
  const from = 'src/app/main.ts'
  const go = (spec: string): Resolution => resolver.resolve(from, 'ts', ref(spec))

  it('resolves relative specifiers with extension, index and ESM probing', () => {
    expect(go('./util')).toEqual({ kind: 'internal', paths: ['src/app/util.ts'] })
    expect(go('./util.js')).toEqual({ kind: 'internal', paths: ['src/app/util.ts'] })
    expect(go('./sub')).toEqual({ kind: 'internal', paths: ['src/app/sub/index.tsx'] })
    expect(go('./Button.vue')).toEqual({ kind: 'internal', paths: ['src/app/Button.vue'] })
    expect(go('../core/api')).toEqual({ kind: 'internal', paths: ['src/core/api.ts'] })
    expect(go('./types')).toEqual({ kind: 'internal', paths: ['src/app/types.d.ts'] })
  })

  it('leaves template specifiers unresolved instead of guessing a package', () => {
    expect(go('./pages/${name}')).toEqual({ kind: 'unresolved' })
    expect(go('${base}/x')).toEqual({ kind: 'unresolved' })
  })

  it('drops queries and finds assets', () => {
    expect(go('./style.css?inline')).toEqual({ kind: 'internal', paths: ['src/app/style.css'] })
    expect(go('./logo.svg?url')).toEqual({ kind: 'internal', paths: ['src/app/logo.svg'] })
    expect(go('./worker.ts?worker')).toEqual({ kind: 'internal', paths: ['src/app/worker.ts'] })
  })

  it('applies tsconfig paths and baseUrl through extends', () => {
    expect(go('@core/api')).toEqual({ kind: 'internal', paths: ['src/core/api.ts'] })
    expect(go('@lib')).toEqual({ kind: 'internal', paths: ['src/lib/index.ts'] })
    expect(go('src/core/api')).toEqual({ kind: 'internal', paths: ['src/core/api.ts'] })
    expect(go('@core/missing')).toEqual({ kind: 'unresolved' })
  })

  it('classifies everything else', () => {
    expect(go('./missing')).toEqual({ kind: 'unresolved' })
    expect(go('../../outside/x')).toEqual({ kind: 'unresolved' })
    expect(go('react')).toEqual({ kind: 'external', pkg: 'react' })
    expect(go('react-dom/client')).toEqual({ kind: 'external', pkg: 'react-dom' })
    expect(go('@scope/pkg/deep/file')).toEqual({ kind: 'external', pkg: '@scope/pkg' })
    expect(go('electron')).toEqual({ kind: 'external', pkg: 'electron' })
    expect(go('node:fs')).toEqual({ kind: 'builtin', name: 'node:fs' })
    expect(go('fs/promises')).toEqual({ kind: 'builtin', name: 'fs/promises' })
    expect(go('path')).toEqual({ kind: 'builtin', name: 'path' })
  })

  it('uses the nearest tsconfig, so a nested project does not see the root paths', () => {
    const nested = [
      ...files,
      file('apps/web/tsconfig.json', '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }'),
      file('apps/web/src/main.ts'),
      file('apps/web/src/x.ts')
    ]
    const r = createResolver(nested)
    expect(r.resolve('apps/web/src/main.ts', 'ts', ref('~/x'))).toEqual({ kind: 'internal', paths: ['apps/web/src/x.ts'] })
    expect(r.resolve('apps/web/src/main.ts', 'ts', ref('@core/api'))).toEqual({ kind: 'external', pkg: '@core/api' })
  })

  it('picks the project config whose include matches when only tsconfig.<name>.json files exist', () => {
    const split = [
      file('tsconfig.node.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "@core/*": ["src/core/*"] } }, "include": ["src/main/**/*"] }'),
      file('tsconfig.web.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "@ui/*": ["src/ui/*"] } }, "include": ["src/ui/**/*"] }'),
      file('src/main/index.ts'),
      file('src/ui/app.ts'),
      file('src/ui/button.ts'),
      file('src/core/api.ts')
    ]
    const r = createResolver(split)
    expect(r.resolve('src/ui/app.ts', 'ts', ref('@ui/button'))).toEqual({ kind: 'internal', paths: ['src/ui/button.ts'] })
    expect(r.resolve('src/main/index.ts', 'ts', ref('@core/api'))).toEqual({ kind: 'internal', paths: ['src/core/api.ts'] })
  })

  it('reads literal vite aliases', () => {
    const vite = [
      file(
        'vite.config.ts',
        lines(
          'export default {',
          '  resolve: {',
          '    alias: {',
          "      '@': path.resolve(__dirname, 'src'),",
          "      '@core': resolve('src/core'),",
          "      '@assets': '/src/assets'",
          '    }',
          '  }',
          '}'
        )
      ),
      file('src/x.ts'),
      file('src/core/api.ts'),
      file('src/assets/logo.ts'),
      file('src/main.ts')
    ]
    const r = createResolver(vite)
    expect(r.resolve('src/main.ts', 'ts', ref('@/x'))).toEqual({ kind: 'internal', paths: ['src/x.ts'] })
    expect(r.resolve('src/main.ts', 'ts', ref('@core/api'))).toEqual({ kind: 'internal', paths: ['src/core/api.ts'] })
    expect(r.resolve('src/main.ts', 'ts', ref('@assets/logo'))).toEqual({ kind: 'internal', paths: ['src/assets/logo.ts'] })
  })

  it('resolves workspace packages by exports, main and subpath', () => {
    const ws = [
      file('package.json', '{ "name": "root", "private": true }'),
      file('packages/ui/package.json', '{ "name": "@acme/ui", "main": "dist/index.js" }'),
      file('packages/ui/src/index.ts'),
      file('packages/ui/src/button.ts'),
      file('packages/core/package.json', '{ "name": "core-lib", "exports": { ".": { "types": "./types/index.d.ts", "import": "./src/main.ts" } } }'),
      file('packages/core/src/main.ts'),
      file('packages/bare/package.json', '{ "name": "bare" }'),
      file('packages/bare/lib/thing.ts'),
      file('apps/web/src/main.ts')
    ]
    const r = createResolver(ws)
    const from = 'apps/web/src/main.ts'
    expect(r.resolve(from, 'ts', ref('@acme/ui'))).toEqual({ kind: 'internal', paths: ['packages/ui/src/index.ts'] })
    expect(r.resolve(from, 'ts', ref('@acme/ui/button'))).toEqual({ kind: 'internal', paths: ['packages/ui/src/button.ts'] })
    expect(r.resolve(from, 'ts', ref('core-lib'))).toEqual({ kind: 'internal', paths: ['packages/core/src/main.ts'] })
    expect(r.resolve(from, 'ts', ref('bare'))).toEqual({ kind: 'internal', paths: ['packages/bare/lib/thing.ts'] })
    expect(r.resolve(from, 'ts', ref('@acme/ui/nope'))).toEqual({ kind: 'unresolved' })
    expect(r.resolve(from, 'ts', ref('@acme/other'))).toEqual({ kind: 'external', pkg: '@acme/other' })
  })
})

describe('resolver: Python', () => {
  const files = [
    file('src/pkg/__init__.py'),
    file('src/pkg/mod.py'),
    file('src/pkg/sub/__init__.py'),
    file('src/pkg/sub/leaf.py'),
    file('tests/test_mod.py'),
    file('scripts/run.py')
  ]
  const r = createResolver(files)
  const go = (from: string, spec: string, kind: ImportKind = 'static'): Resolution => r.resolve(from, 'py', ref(spec, kind))

  it('resolves absolute imports through a src layout', () => {
    expect(go('tests/test_mod.py', 'pkg.mod')).toEqual({ kind: 'internal', paths: ['src/pkg/mod.py'] })
    expect(go('tests/test_mod.py', 'pkg')).toEqual({ kind: 'internal', paths: ['src/pkg/__init__.py'] })
    expect(go('tests/test_mod.py', 'pkg.sub.leaf')).toEqual({ kind: 'internal', paths: ['src/pkg/sub/leaf.py'] })
    expect(go('tests/test_mod.py', 'pkg.sub')).toEqual({ kind: 'internal', paths: ['src/pkg/sub/__init__.py'] })
  })

  it('resolves relative imports from the importer directory', () => {
    expect(go('src/pkg/sub/leaf.py', '..mod')).toEqual({ kind: 'internal', paths: ['src/pkg/mod.py'] })
    expect(go('src/pkg/sub/leaf.py', '.')).toEqual({ kind: 'internal', paths: ['src/pkg/sub/__init__.py'] })
    expect(go('src/pkg/sub/leaf.py', '..', 'module')).toEqual({ kind: 'internal', paths: ['src/pkg/__init__.py'] })
    expect(go('src/pkg/mod.py', '.sub.leaf', 'module')).toEqual({ kind: 'internal', paths: ['src/pkg/sub/leaf.py'] })
    expect(go('src/pkg/mod.py', '.nothing', 'module')).toEqual({ kind: 'unresolved' })
  })

  it('separates stdlib, third-party and missing project modules', () => {
    expect(go('tests/test_mod.py', 'os.path')).toEqual({ kind: 'builtin', name: 'os' })
    expect(go('tests/test_mod.py', 'numpy.linalg')).toEqual({ kind: 'external', pkg: 'numpy' })
    expect(go('tests/test_mod.py', 'pkg.missing')).toEqual({ kind: 'unresolved' })
    expect(go('tests/test_mod.py', 'pkg.mod.thing', 'module')).toEqual({ kind: 'unresolved' })
    expect(go('tests/test_mod.py', 'mod')).toEqual({ kind: 'external', pkg: 'mod' })
  })

  it('finds modules next to the importer and through an __init__ chain', () => {
    const flat = [file('app/__init__.py'), file('app/models.py'), file('app/views.py'), file('tool.py'), file('main.py')]
    const fr = createResolver(flat)
    expect(fr.resolve('main.py', 'py', ref('app.models'))).toEqual({ kind: 'internal', paths: ['app/models.py'] })
    expect(fr.resolve('main.py', 'py', ref('tool'))).toEqual({ kind: 'internal', paths: ['tool.py'] })
    expect(fr.resolve('app/views.py', 'py', ref('app.models'))).toEqual({ kind: 'internal', paths: ['app/models.py'] })
  })
})

describe('resolver: Go', () => {
  const files = [
    file('go.mod', 'module github.com/acme/app\n\ngo 1.22\n'),
    file('cmd/app/main.go'),
    file('internal/db/db.go'),
    file('internal/db/db_test.go'),
    file('internal/db/query.go'),
    file('tools/go.mod', 'module example.com/tools\n'),
    file('tools/gen/gen.go')
  ]
  const r = createResolver(files)
  const go = (spec: string): Resolution => r.resolve('cmd/app/main.go', 'go', ref(spec))

  it('maps module-rooted imports to the package files', () => {
    expect(go('github.com/acme/app/internal/db')).toEqual({ kind: 'internal', paths: ['internal/db/db.go', 'internal/db/query.go'] })
    expect(go('example.com/tools/gen')).toEqual({ kind: 'internal', paths: ['tools/gen/gen.go'] })
    expect(go('github.com/acme/app/missing')).toEqual({ kind: 'unresolved' })
  })

  it('separates stdlib from third-party', () => {
    expect(go('fmt')).toEqual({ kind: 'builtin', name: 'fmt' })
    expect(go('net/http')).toEqual({ kind: 'builtin', name: 'net/http' })
    expect(go('github.com/gin-gonic/gin/binding')).toEqual({ kind: 'external', pkg: 'github.com/gin-gonic/gin' })
  })
})

describe('resolver: C#', () => {
  const files = [
    file('src/Models/User.cs', 'namespace Acme.Core.Models;\npublic class User {}'),
    file('src/Models/Order.cs', 'namespace Acme.Core.Models;\npublic class Order {}'),
    file('src/Services/UserService.cs', 'using Acme.Core.Models;\nnamespace Acme.Core.Services\n{\n}'),
    file('src/Program.cs', 'namespace Acme.App { }')
  ]
  const r = createResolver(files)
  const go = (spec: string): Resolution => r.resolve('src/Program.cs', 'cs', ref(spec))

  it('maps namespaces and types to their declaring files', () => {
    expect(go('Acme.Core.Models')).toEqual({ kind: 'internal', paths: ['src/Models/User.cs', 'src/Models/Order.cs'] })
    expect(go('Acme.Core.Models.User')).toEqual({ kind: 'internal', paths: ['src/Models/User.cs', 'src/Models/Order.cs'] })
    expect(go('Acme.Core.Services')).toEqual({ kind: 'internal', paths: ['src/Services/UserService.cs'] })
    expect(go('Acme.Core')).toEqual({ kind: 'unresolved' })
  })

  it('classifies framework and third-party namespaces', () => {
    expect(go('System.Linq')).toEqual({ kind: 'builtin', name: 'System.Linq' })
    expect(go('Microsoft.EntityFrameworkCore')).toEqual({ kind: 'external', pkg: 'Microsoft.EntityFrameworkCore' })
    expect(go('Newtonsoft.Json.Linq')).toEqual({ kind: 'external', pkg: 'Newtonsoft.Json' })
  })
})

describe('resolver: Java and Kotlin', () => {
  const files = [
    file('src/main/java/com/acme/app/Main.java', 'package com.acme.app;\nclass Main {}'),
    file('src/main/java/com/acme/util/Strings.java', 'package com.acme.util;\nclass Strings {}'),
    file('src/main/java/com/acme/util/Dates.java', 'package com.acme.util;\nclass Dates {}'),
    file('src/main/kotlin/com/acme/ext/Ext.kt', 'package com.acme.ext\n\nfun String.shout() = this\nclass Helper')
  ]
  const r = createResolver(files)
  const go = (spec: string, lang = 'java'): Resolution => r.resolve('src/main/java/com/acme/app/Main.java', lang, ref(spec))

  it('resolves classes, static members and wildcards', () => {
    expect(go('com.acme.util.Strings')).toEqual({ kind: 'internal', paths: ['src/main/java/com/acme/util/Strings.java'] })
    expect(go('com.acme.util.Strings.join')).toEqual({ kind: 'internal', paths: ['src/main/java/com/acme/util/Strings.java'] })
    expect(go('com.acme.util.*')).toEqual({
      kind: 'internal',
      paths: ['src/main/java/com/acme/util/Strings.java', 'src/main/java/com/acme/util/Dates.java']
    })
    expect(go('com.acme.ext.Helper', 'kt')).toEqual({ kind: 'internal', paths: ['src/main/kotlin/com/acme/ext/Ext.kt'] })
    expect(go('com.acme.ext.shout', 'kt')).toEqual({ kind: 'internal', paths: ['src/main/kotlin/com/acme/ext/Ext.kt'] })
  })

  it('classifies platform and third-party packages', () => {
    expect(go('java.util.List')).toEqual({ kind: 'builtin', name: 'java.util' })
    expect(go('kotlinx.coroutines.flow.Flow', 'kt')).toEqual({ kind: 'builtin', name: 'kotlinx.coroutines' })
    expect(go('org.springframework.boot.SpringApplication')).toEqual({ kind: 'external', pkg: 'org.springframework.boot' })
    expect(go('lombok.Data')).toEqual({ kind: 'external', pkg: 'lombok' })
    expect(go('com.acme.util.Missing')).toEqual({ kind: 'unresolved' })
  })
})

describe('resolver: Rust', () => {
  const files = [
    file('Cargo.toml', '[package]\nname = "my-app"\nversion = "0.1.0"\n'),
    file('src/main.rs'),
    file('src/util.rs'),
    file('src/net/mod.rs'),
    file('src/net/client.rs'),
    file('src/model.rs'),
    file('src/model/user.rs')
  ]
  const r = createResolver(files)
  const go = (from: string, spec: string, kind: ImportKind = 'static'): Resolution => r.resolve(from, 'rs', ref(spec, kind))

  it('resolves mod declarations relative to the importing module', () => {
    expect(go('src/main.rs', 'util', 'module')).toEqual({ kind: 'internal', paths: ['src/util.rs'] })
    expect(go('src/main.rs', 'net', 'module')).toEqual({ kind: 'internal', paths: ['src/net/mod.rs'] })
    expect(go('src/model.rs', 'user', 'module')).toEqual({ kind: 'internal', paths: ['src/model/user.rs'] })
    expect(go('src/main.rs', 'ghost', 'module')).toEqual({ kind: 'unresolved' })
  })

  it('resolves crate, self and super paths to the longest existing module', () => {
    expect(go('src/main.rs', 'crate::net::client::Client')).toEqual({ kind: 'internal', paths: ['src/net/client.rs'] })
    expect(go('src/net/client.rs', 'crate::util::helper')).toEqual({ kind: 'internal', paths: ['src/util.rs'] })
    expect(go('src/model/user.rs', 'super::Thing')).toEqual({ kind: 'internal', paths: ['src/model.rs'] })
    expect(go('src/main.rs', 'self::net')).toEqual({ kind: 'internal', paths: ['src/net/mod.rs'] })
  })

  it('classifies std and crates', () => {
    expect(go('src/main.rs', 'std::collections::HashMap')).toEqual({ kind: 'builtin', name: 'std' })
    expect(go('src/main.rs', 'serde')).toEqual({ kind: 'external', pkg: 'serde' })
    expect(go('src/main.rs', 'my_app::util')).toEqual({ kind: 'internal', paths: ['src/util.rs'] })
  })
})

describe('resolver: Ruby, PHP, C', () => {
  it('resolves Ruby relative requires and lib paths', () => {
    const files = [file('lib/foo.rb'), file('lib/foo/bar.rb'), file('app/main.rb')]
    const r = createResolver(files)
    expect(r.resolve('app/main.rb', 'rb', ref('../lib/foo', 'include'))).toEqual({ kind: 'internal', paths: ['lib/foo.rb'] })
    expect(r.resolve('app/main.rb', 'rb', ref('foo/bar', 'require'))).toEqual({ kind: 'internal', paths: ['lib/foo/bar.rb'] })
    expect(r.resolve('app/main.rb', 'rb', ref('json', 'require'))).toEqual({ kind: 'external', pkg: 'json' })
    expect(r.resolve('app/main.rb', 'rb', ref('./nope', 'include'))).toEqual({ kind: 'unresolved' })
  })

  it('resolves PHP namespaces by path suffix and includes relative to the file', () => {
    const files = [file('src/Models/User.php'), file('src/boot.php'), file('src/index.php')]
    const r = createResolver(files)
    expect(r.resolve('src/index.php', 'php', ref('App\\Models\\User'))).toEqual({ kind: 'internal', paths: ['src/Models/User.php'] })
    expect(r.resolve('src/index.php', 'php', ref('./boot.php', 'include'))).toEqual({ kind: 'internal', paths: ['src/boot.php'] })
    expect(r.resolve('src/index.php', 'php', ref('Illuminate\\Support\\Str'))).toEqual({ kind: 'external', pkg: 'Illuminate\\Support' })
  })

  it('resolves C includes and classifies system headers', () => {
    const files = [file('src/util.h'), file('src/util.c'), file('include/net/proto.h')]
    const r = createResolver(files)
    const go = (spec: string): Resolution => r.resolve('src/util.c', 'c', ref(spec, 'include'))
    expect(go('util.h')).toEqual({ kind: 'internal', paths: ['src/util.h'] })
    expect(go('net/proto.h')).toEqual({ kind: 'internal', paths: ['include/net/proto.h'] })
    expect(go('missing.h')).toEqual({ kind: 'unresolved' })
    expect(go('<stdio.h>')).toEqual({ kind: 'builtin', name: 'stdio.h' })
    expect(go('<sys/socket.h>')).toEqual({ kind: 'builtin', name: 'sys/socket.h' })
    expect(go('<curl/curl.h>')).toEqual({ kind: 'external', pkg: 'curl' })
  })

  it('answers unresolved for languages it has no rules for', () => {
    expect(resolveOf([file('a.zig')], 'a.zig', 'x')).toEqual({ kind: 'unresolved' })
  })
})

describe('performance', () => {
  const time = (fn: () => void): number => {
    const t0 = performance.now()
    fn()
    return performance.now() - t0
  }

  it('handles a 400 KB file of mixed lines quickly', () => {
    const chunk = lines(
      "import { a, b } from './mod'",
      'const value = compute(a, b) // import hidden from "./comment"',
      '/* block',
      '   comment */',
      "const s = 'text with // slash'",
      'export function f() { return `tpl ${value}` }',
      ''
    )
    const text = chunk.repeat(Math.ceil(400_000 / chunk.length))
    let refs: ImportRef[] = []
    const ms = time(() => {
      refs = extractImports('ts', text)
    })
    expect(refs.length).toBeGreaterThan(1000)
    expect(ms).toBeLessThan(500)
  })

  it('does not backtrack on hostile lines', () => {
    const cases: Array<[string, string]> = [
      ['ts', 'import {'.repeat(100_000)],
      ['ts', 'import type * as '.repeat(30_000)],
      ['ts', 'export {'.repeat(60_000)],
      ['ts', "require('".repeat(60_000)],
      ['ts', '/*'.repeat(100_000)],
      ['ts', '`'.repeat(100_001)],
      ['ts', '`${'.repeat(40_000)],
      ['ts', '`${{'.repeat(40_000)],
      ['ts', '`\\'.repeat(100_000)],
      ['ts', '= /['.repeat(60_000)],
      ['ts', 'x = `a ${ ' + '} ${ '.repeat(40_000)],
      ['vue', '<script '.repeat(60_000)],
      ['vue', '<script>`'.repeat(30_000)],
      ['js', '"\\'.repeat(100_000)],
      ['py', 'from x import ('.repeat(50_000)],
      ['py', "'''".repeat(100_000)],
      ['go', 'import ('.repeat(60_000)],
      ['cs', 'using ' + 'a.'.repeat(100_000)],
      ['java', 'import ' + 'a.'.repeat(100_000)],
      ['rs', 'use a::{'.repeat(60_000)],
      ['rs', 'mod '.repeat(100_000)],
      ['rb', 'require '.repeat(60_000)],
      ['php', 'use A\\'.repeat(60_000)],
      ['c', '#include <'.repeat(60_000)],
      ['ts', "'".repeat(200_000)],
      ['ts', '"'.repeat(200_001)],
      ['ts', "'a'; require('./a') ".repeat(20_000)],
      ['ts', "\"require('./a') ".repeat(25_000)],
      ['ts', ("x = '\"`" + ' import a from "./a";').repeat(20_000)],
      ['vue', "<script>'a'; import('./a') ".repeat(20_000)],
      ['php', "\"require 'a'; ".repeat(30_000)]
    ]
    for (const [lang, text] of cases) {
      expect(time(() => extractImports(lang, text)), lang).toBeLessThan(1000)
    }
  })

  it('caps the number of refs per file', () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `import a${i} from './m${i}'`).join('\n')
    expect(extractImports('ts', text).length).toBeLessThanOrEqual(5000)
  })
})

describe('this repository', () => {
  const root = process.cwd()
  const collected: InputFile[] = []
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel))) {
      const path = `${rel}/${name}`
      if (statSync(join(root, path)).isDirectory()) walk(path)
      else if (/\.tsx?$/.test(name)) collected.push(file(path, readFileSync(join(root, path), 'utf8')))
    }
  }
  walk('src')
  for (const name of ['tsconfig.web.json', 'tsconfig.node.json', 'package.json']) collected.push(file(name, readFileSync(join(root, name), 'utf8')))
  const resolver = createResolver(collected)
  const importsOf = (path: string): ImportRef[] => extractImports('ts', collected.find((f) => f.path === path)?.text ?? '')

  it('resolves relative imports', () => {
    const rel = importsOf('src/preload/index.ts').find((r) => r.spec === '../core/api')
    expect(rel).toBeDefined()
    const res = resolver.resolve('src/preload/index.ts', 'ts', rel as ImportRef)
    expect(res.kind).toBe('internal')
    expect(res.kind === 'internal' && res.paths[0]).toMatch(/^src\/core\/api\.tsx?$/)
  })

  it('resolves @core aliases through the tsconfig paths', () => {
    const alias = importsOf('src/renderer/src/store.ts').find((r) => r.spec.startsWith('@core/'))
    expect(alias).toBeDefined()
    const res = resolver.resolve('src/renderer/src/store.ts', 'ts', alias as ImportRef)
    expect(res.kind).toBe('internal')
    expect(res.kind === 'internal' && res.paths[0].startsWith('src/core/')).toBe(true)
  })

  it('treats react as external', () => {
    expect(resolver.resolve('src/renderer/src/store.ts', 'ts', ref('react'))).toEqual({ kind: 'external', pkg: 'react' })
  })

  it('finds only the real imports in files that embed source code as strings', () => {
    for (const path of ['tests/arch-imports.test.ts', 'src/demo/demoCodebase.ts']) {
      const text = readFileSync(join(root, path), 'utf8')
      const written = [...text.matchAll(/^import [^\n]*from '(\.[^']*)'/gm)].map((m) => m[1])
      const found = extractImports('ts', text).filter((r) => r.spec.startsWith('.'))
      expect(found.map((r) => r.spec), path).toEqual(written)
    }
  })

  it('does not mistake the demo sources inside template literals for imports', () => {
    const own = importsOf('src/demo/buildDemo.ts').filter((r) => r.spec.startsWith('.'))
    const dangling = own.filter((r) => resolver.resolve('src/demo/buildDemo.ts', 'ts', r).kind === 'unresolved')
    expect(dangling.map((r) => `${r.line}:${r.spec}`)).toEqual([])
  })
})
