import { describe, expect, it } from 'vitest'
import { insideQuotes } from '../src/core/arch/strings'

const at = (line: string, needle: string, options = {}): boolean => insideQuotes(line, line.indexOf(needle), options)

describe('insideQuotes', () => {
  it('is false for code outside any string', () => {
    expect(at("const r = require('./x')", 'require')).toBe(false)
    expect(at("fetch('/api')", 'fetch')).toBe(false)
  })

  it('is true for text inside a quoted string', () => {
    expect(at("\"const r = require('./x')\",", 'require')).toBe(true)
    expect(at("'  const res = await fetch(\"/api\")',", 'fetch')).toBe(true)
    expect(at('`import x from "./y"`', 'import')).toBe(true)
  })

  it('knows when a string has closed', () => {
    expect(at("const a = 'x'; fetch('/api')", 'fetch')).toBe(false)
    expect(at('const a = "it\'s"; fetch("/api")', 'fetch')).toBe(false)
  })

  it('honours escapes', () => {
    expect(at("const a = 'it\\'s'; fetch('/api')", 'fetch')).toBe(false)
    expect(at("const a = 'it\\'s fetch('", 'fetch')).toBe(true)
  })

  it('stops at a line comment instead of guessing', () => {
    expect(at("// don't fetch('/x')", 'fetch')).toBe(false)
    expect(at("x = 1 # it's fetch('/x')", 'fetch', { hash: true })).toBe(false)
  })

  it('does not run past the line, and is linear', () => {
    expect(insideQuotes('abc', 99)).toBe(false)
    const hostile = "'".repeat(200_000) + 'x'
    const start = Date.now()
    insideQuotes(hostile, hostile.length - 1)
    expect(Date.now() - start).toBeLessThan(200)
  })
})
