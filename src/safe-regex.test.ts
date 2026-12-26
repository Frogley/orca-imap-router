import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_REGEX_LENGTH,
  compileSafeRegex,
  createMatchBudget,
  matchSafeRegex,
  matchSafeRegexChunks
} from './safe-regex.ts'

test('rejects all forbidden ReDoS, backreference, lookaround, flag, and syntax patterns', () => {
  const rejected: Array<{ pattern: string; flags?: string }> = [
    { pattern: 'a'.repeat(MAX_REGEX_LENGTH + 1) },
    { pattern: '[abc' },
    { pattern: '(a)\\1' },
    { pattern: '(?<x>a)\\k<x>' },
    { pattern: '(?=a)b' },
    { pattern: '(?!a)b' },
    { pattern: '(?<=a)b' },
    { pattern: '(a+)+' },
    { pattern: '(a*)*' },
    { pattern: '(a?)*' },
    { pattern: '(a|aa)+' },
    { pattern: '(aa?)+' },
    { pattern: '(aa?|b)+' },
    { pattern: '(ab?b?c)+' },
    { pattern: '(x|(a|aa))+' },
    { pattern: '(é|É)+', flags: 'i' },
    { pattern: '(\\u212A|k)+', flags: 'iu' },
    { pattern: '(\\w+\\s*)+' },
    { pattern: 'a*a*a*b' },
    { pattern: 'a{1,1000000}' },
    { pattern: 'abc', flags: 'g' },
    { pattern: 'abc', flags: 'y' },
    { pattern: 'abc', flags: 'd' },
    { pattern: 'abc', flags: 'ii' }
  ]

  for (const item of rejected) {
    const res = compileSafeRegex(item.pattern, item.flags)
    assert.equal(
      res.ok,
      false,
      `Expected pattern ${JSON.stringify(item.pattern)} flags=${JSON.stringify(item.flags)} to be rejected`
    )
  }
})

test('compiles and matches safe patterns with character classes, anchors, unicode, and flags', () => {
  const p1 = compileSafeRegex('^order[-_ ]\\d{2,6}$', 'i')
  assert.equal(p1.ok, true)
  if (p1.ok) {
    assert.equal(matchSafeRegex(p1.plan, 'ORDER-1234', createMatchBudget()), 'matched')
    assert.equal(matchSafeRegex(p1.plan, 'prefix ORDER-1234', createMatchBudget()), 'not_matched')
  }

  const p2 = compileSafeRegex('通知[:：]\\s*\\w+', 'iu')
  assert.equal(p2.ok, true)
  if (p2.ok) {
    assert.equal(matchSafeRegex(p2.plan, '系统通知：Alert_42', createMatchBudget()), 'matched')
    assert.equal(matchSafeRegex(p2.plan, '普通消息', createMatchBudget()), 'not_matched')
  }

  const p3 = compileSafeRegex('alpha|beta|gamma')
  assert.equal(p3.ok, true)
  if (p3.ok) {
    assert.equal(matchSafeRegex(p3.plan, 'value=BETA', createMatchBudget()), 'not_matched')
    assert.equal(matchSafeRegex(p3.plan, 'value=beta', createMatchBudget()), 'matched')
  }

  const p4 = compileSafeRegex('a+b+')
  assert.equal(p4.ok, true)
  if (p4.ok) {
    assert.equal(matchSafeRegex(p4.plan, 'xxaaabbbyy', createMatchBudget()), 'matched')
  }

  // N01: combine UTF-16 surrogate pair escapes in unicode mode.
  const emojiEsc = compileSafeRegex('^\\uD83D\\uDE80$', 'u')
  assert.equal(emojiEsc.ok, true)
  if (emojiEsc.ok) {
    assert.equal(matchSafeRegex(emojiEsc.plan, '🚀', createMatchBudget()), 'matched')
    assert.equal(matchSafeRegex(emojiEsc.plan, '🚀!', createMatchBudget()), 'not_matched')
  }

  // M01: bidirectional Kelvin sign <-> ASCII k folding under iu flags.
  const kelvin = compileSafeRegex('^\\u212A$', 'iu')
  assert.equal(kelvin.ok, true)
  if (kelvin.ok) {
    assert.equal(matchSafeRegex(kelvin.plan, 'k', createMatchBudget()), 'matched')
    assert.equal(matchSafeRegex(kelvin.plan, 'K', createMatchBudget()), 'matched')
  }
  const asciiK = compileSafeRegex('^k$', 'iu')
  assert.equal(asciiK.ok, true)
  if (asciiK.ok) {
    assert.equal(matchSafeRegex(asciiK.plan, '\u212A', createMatchBudget()), 'matched')
  }
})

test('preserves NFA matching state across chunk boundaries including surrogate pairs', () => {
  const compiled = compileSafeRegex('monthly-report-🚀-\\d{4}', 'iu')
  assert.equal(compiled.ok, true)
  if (!compiled.ok) return

  const full = 'header text monthly-report-🚀-2026 footer text'
  const emojiIndex = full.indexOf('🚀')
  // Intentionally split both mid-keyword and directly between UTF-16 surrogate code units.
  const chunks = [
    full.slice(0, 18),
    full.slice(18, emojiIndex + 1),
    full.slice(emojiIndex + 1, emojiIndex + 4),
    full.slice(emojiIndex + 4)
  ]
  const res = matchSafeRegexChunks(compiled.plan, chunks, createMatchBudget())
  assert.equal(res, 'matched')

  const anchorEnd = compileSafeRegex('done$', 'i')
  assert.equal(anchorEnd.ok, true)
  if (anchorEnd.ok) {
    assert.equal(
      matchSafeRegexChunks(anchorEnd.plan, ['task is do', 'ne'], createMatchBudget()),
      'matched'
    )
    assert.equal(
      matchSafeRegexChunks(anchorEnd.plan, ['task is do', 'ne!'], createMatchBudget()),
      'not_matched'
    )
  }
})

test('interrupts matching and returns budget_exceeded when step or time budget is exhausted', () => {
  const compiled = compileSafeRegex('needle', 'i')
  assert.equal(compiled.ok, true)
  if (!compiled.ok) return

  const stepLimited = matchSafeRegex(
    compiled.plan,
    'x'.repeat(200),
    createMatchBudget({ maxSteps: 20 })
  )
  assert.equal(stepLimited, 'budget_exceeded')

  let tick = 0
  const timeLimited = matchSafeRegex(
    compiled.plan,
    'x'.repeat(2000),
    createMatchBudget({
      maxSteps: 100_000,
      deadlineMs: 5,
      now: () => {
        tick += 3
        return tick
      }
    })
  )
  assert.equal(timeLimited, 'budget_exceeded')
})
