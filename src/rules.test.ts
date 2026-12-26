import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MailSummary } from './mail/imap.ts'
import type { ParsedMail } from './mail/mime.ts'
import {
  compileRules,
  evaluateSummary,
  hasEmptyConditions,
  matchFirstRule
} from './rules.ts'
import { createMatchBudget } from './safe-regex.ts'
import { STORAGE_SCHEMA_VERSION, type RoutingRule } from './types.ts'

function makeRule(overrides: Partial<RoutingRule> = {}): RoutingRule {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: overrides.id ?? 'rule-1',
    name: overrides.name ?? 'Rule',
    enabled: overrides.enabled ?? true,
    priority: overrides.priority ?? 10,
    accountId: overrides.accountId ?? 'acc-1',
    folderIds: overrides.folderIds ?? [],
    allowedSenders: overrides.allowedSenders ?? [],
    blockedSenders: overrides.blockedSenders ?? [],
    matchMode: overrides.matchMode ?? 'all',
    conditions: overrides.conditions ?? [],
    archiveProfileId: overrides.archiveProfileId ?? 'prof-1',
    markAsRead: overrides.markAsRead ?? false,
    target: overrides.target ?? { id: 't-local', kind: 'local', notify: true }
  }
}

function makeSummary(overrides: Partial<MailSummary> = {}): MailSummary {
  return {
    uid: overrides.uid ?? 1,
    messageId: overrides.messageId ?? '<m1@example.invalid>',
    subject: overrides.subject ?? 'Weekly Summary',
    fromName: overrides.fromName ?? 'Alice',
    fromAddress: overrides.fromAddress ?? 'alice@example.invalid',
    headerDate: overrides.headerDate ?? '2026-12-26T00:00:00Z',
    internalDate: overrides.internalDate ?? '2026-12-26T00:00:00Z',
    sizeBytes: overrides.sizeBytes ?? 1024,
    structureStatus: overrides.structureStatus ?? 'available',
    parts: overrides.parts ?? []
  }
}

function makeParsed(searchableText: string, overrides: Partial<ParsedMail> = {}): ParsedMail {
  return {
    header: {
      uid: 1,
      messageId: '<m1@example.invalid>',
      subject: 'Weekly Summary',
      fromName: 'Alice',
      fromAddress: 'alice@example.invalid',
      date: '2026-12-26T00:00:00Z',
      rawHeaders: {}
    },
    plainText: searchableText,
    html: null,
    searchableText,
    inlineParts: [],
    attachments: overrides.attachments ?? [],
    warnings: overrides.warnings ?? [],
    complete: overrides.complete ?? true
  }
}

test('enforces O1 priority direction, tie-breaking order, sender blacklist priority, and mandatory whitelist', async () => {
  const high = makeRule({
    id: 'rule-high',
    priority: 10,
    allowedSenders: ['vip@example.invalid'],
    blockedSenders: ['spam@example.invalid'],
    matchMode: 'any',
    conditions: [{ field: 'subject', operator: 'contains', value: 'weekly' }]
  })
  const tieA = makeRule({
    id: 'rule-tie-a',
    priority: 20,
    conditions: [{ field: 'subject', operator: 'contains', value: 'weekly' }]
  })
  const tieB = makeRule({
    id: 'rule-tie-b',
    priority: 20,
    conditions: [{ field: 'subject', operator: 'contains', value: 'summary' }]
  })

  assert.equal(hasEmptyConditions(makeRule()), true)
  const compiled = compileRules([tieA, high, tieB])

  // Blacklist beats OR condition and whitelist.
  const blocked = await matchFirstRule({
    compiled,
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary({ fromAddress: 'spam@example.invalid' })
  })
  assert.equal(blocked.outcome, 'matched')
  if (blocked.outcome === 'matched') {
    assert.equal(blocked.rule.id, 'rule-tie-a')
  }

  // Non-empty whitelist blocks non-listed sender even with matchMode='any'.
  const notVip = await matchFirstRule({
    compiled,
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary({ fromAddress: 'other@example.invalid' })
  })
  assert.equal(notVip.outcome, 'matched')
  if (notVip.outcome === 'matched') {
    assert.equal(notVip.rule.id, 'rule-tie-a')
  }

  const vip = await matchFirstRule({
    compiled,
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary({ fromAddress: 'VIP@example.invalid' })
  })
  assert.equal(vip.outcome, 'matched')
  if (vip.outcome === 'matched') {
    assert.equal(vip.rule.id, 'rule-high')
  }
})

test('prevents lower-priority rule preemption when higher-priority rule needs body content and fetches once', async () => {
  const highBody = makeRule({
    id: 'rule-body',
    priority: 10,
    conditions: [{ field: 'body', operator: 'contains', value: 'urgent-token' }]
  })
  const lowSubject = makeRule({
    id: 'rule-subject',
    priority: 20,
    conditions: [{ field: 'subject', operator: 'contains', value: 'weekly' }]
  })
  const compiled = compileRules([lowSubject, highBody])

  let loadCalls = 0
  const hitHigh = await matchFirstRule({
    compiled,
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary(),
    loadFullContent: async () => {
      loadCalls += 1
      return { parsedMail: makeParsed('contains urgent-token inside') }
    }
  })
  assert.equal(loadCalls, 1)
  assert.equal(hitHigh.outcome, 'matched')
  if (hitHigh.outcome === 'matched') {
    assert.equal(hitHigh.rule.id, 'rule-body')
    assert.equal(hitHigh.usedFullContent, true)
    assert.ok(hitHigh.loadedContent)
  }

  // If higher-priority rule returns incomplete (content missing/budget exceeded), do NOT fall through.
  const incomplete = await matchFirstRule({
    compiled,
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary(),
    loadFullContent: async () => null
  })
  assert.equal(incomplete.outcome, 'incomplete')
  if (incomplete.outcome === 'incomplete') {
    assert.equal(incomplete.rule.id, 'rule-body')
  }
})

test('treats unknown BODYSTRUCTURE as needs_content instead of no attachments and ignores CID inline images', async () => {
  const attRule = makeRule({
    id: 'rule-att',
    priority: 10,
    conditions: [{ field: 'hasAttachment', operator: 'equals', value: true }]
  })
  const compiled = compileRules([attRule])

  const unknownRes = evaluateSummary(
    compiled.rules[0],
    makeSummary({ structureStatus: 'unknown', parts: [] })
  )
  assert.equal(unknownRes.decision, 'needs_content')

  const inlineOnlyRes = evaluateSummary(
    compiled.rules[0],
    makeSummary({
      structureStatus: 'available',
      parts: [
        {
          partId: '2',
          contentType: 'image/png',
          disposition: 'inline',
          filename: 'logo.png',
          sizeBytes: 120,
          contentId: 'logo-1'
        }
      ]
    })
  )
  assert.equal(inlineOnlyRes.decision, 'rejected')
})

test('returns incomplete instead of falling through when regex budget is exceeded or body is truncated', async () => {
  const regexRule = makeRule({
    id: 'rule-re',
    priority: 5,
    conditions: [{ field: 'subject', operator: 'regex', value: 'target' }]
  })
  const fallback = makeRule({
    id: 'rule-fallback',
    priority: 50,
    conditions: []
  })
  const compiled = compileRules([regexRule, fallback])

  const budgetRes = await matchFirstRule({
    compiled,
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary({ subject: 'a'.repeat(100) }),
    budget: createMatchBudget({ maxSteps: 5 })
  })
  assert.equal(budgetRes.outcome, 'incomplete')
  if (budgetRes.outcome === 'incomplete') {
    assert.equal(budgetRes.rule.id, 'rule-re')
    assert.equal(budgetRes.errorCode, 'regex_budget_exceeded')
  }

  const bodyRule = makeRule({
    id: 'rule-body',
    priority: 5,
    conditions: [{ field: 'body', operator: 'contains', value: 'later-marker' }]
  })
  const truncRes = await matchFirstRule({
    compiled: compileRules([bodyRule, fallback]),
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary(),
    loadFullContent: async () => ({
      parsedMail: makeParsed('partial body text'),
      bodyTruncated: true,
      attachmentsComplete: false
    })
  })
  assert.equal(truncRes.outcome, 'incomplete')
  if (truncRes.outcome === 'incomplete') {
    assert.equal(truncRes.rule.id, 'rule-body')
  }

  // M02: truncated subject ending in `END` must NOT falsely match `END$`.
  const endRule = makeRule({
    id: 'rule-end',
    priority: 1,
    conditions: [{ field: 'subject', operator: 'regex', value: 'END$' }]
  })
  const truncatedEnd = await matchFirstRule({
    compiled: compileRules([endRule, fallback]),
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary({ subject: `${'x'.repeat(4093)}END-more` })
  })
  assert.equal(truncatedEnd.outcome, 'incomplete')

  // M03: async IMAP fetch delay >100ms must NOT consume the regex matching time budget.
  let fakeNow = 1000
  const slowFetchRes = await matchFirstRule({
    compiled: compileRules([
      makeRule({
        id: 'rule-slow-ok',
        priority: 1,
        conditions: [{ field: 'body', operator: 'regex', value: 'ok' }]
      })
    ]),
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary(),
    now: () => fakeNow,
    loadFullContent: async () => {
      fakeNow += 250
      return { parsedMail: makeParsed('all ok') }
    }
  })
  assert.equal(slowFetchRes.outcome, 'matched')

  // M04: unnamed application/octet-stream without disposition counts as an attachment in summary too.
  const octRes = evaluateSummary(
    compileRules([
      makeRule({
        id: 'rule-has-att',
        priority: 1,
        conditions: [{ field: 'hasAttachment', operator: 'equals', value: true }]
      })
    ]).rules[0],
    makeSummary({
      structureStatus: 'available',
      parts: [
        {
          partId: '2',
          contentType: 'application/octet-stream',
          disposition: null,
          filename: null,
          sizeBytes: 12,
          contentId: null
        }
      ]
    })
  )
  assert.equal(octRes.decision, 'matched')

  // R01: missing summary headers (`headersPresent: false`) must NOT bypass sender blacklist.
  const blacklistRule = makeRule({
    id: 'rule-bl',
    priority: 1,
    blockedSenders: ['blocked@example.invalid'],
    conditions: [{ field: 'body', operator: 'contains', value: 'yes' }]
  })
  const r01Summary = makeSummary({ fromAddress: '', headersPresent: false })
  assert.equal(evaluateSummary(compileRules([blacklistRule]).rules[0], r01Summary).decision, 'needs_content')
  const r01Res = await matchFirstRule({
    compiled: compileRules([blacklistRule]),
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: r01Summary,
    loadFullContent: async () => ({
      parsedMail: {
        ...makeParsed('yes'),
        header: { ...makeParsed('yes').header, fromAddress: 'blocked@example.invalid' }
      }
    })
  })
  assert.equal(r01Res.outcome, 'no_match')

  // R02: 500 body contains conditions on 256 KiB body share one lowercased slice and respect time budget.
  const manyConds = Array.from({ length: 500 }, (_, i) => ({
    field: 'body' as const,
    operator: 'contains' as const,
    value: `never-found-${i}`
  }))
  const manyRule = makeRule({
    id: 'rule-many',
    priority: 1,
    matchMode: 'any',
    conditions: manyConds
  })
  const started = Date.now()
  const manyRes = await matchFirstRule({
    compiled: compileRules([manyRule, fallback]),
    accountId: 'acc-1',
    folderId: 'inbox',
    summary: makeSummary(),
    loadFullContent: async () => ({ parsedMail: makeParsed('A'.repeat(256 * 1024)) })
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 100, `Expected shared lowercase body scan (<100ms), got ${elapsed}ms`)
  assert.equal(manyRes.outcome, 'matched')
})
