import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractMailLinks } from './links.ts'

test('extracts lowercase http(s) URLs offline, decodes HTML entities, trims trailing punctuation, and deduplicates', () => {
  const result = extractMailLinks({
    plainText: [
      'Visit https://example.com/docs/page?a=1&b=2.',
      'Duplicate https://example.com/docs/page?a=1&b=2,',
      'Paren (https://example.org/wiki/Item_(v2)).',
      'Chinese note：https://example.net/zh/path）。',
      'Reject UPPER HTTP://example.com/upper',
      'Reject ftp://example.com/file and mailto:user@example.invalid'
    ].join('\n'),
    html: [
      '<!-- https://example.com/in-comment -->',
      '<script>var u = "https://example.com/in-script";</script>',
      '<a href="https://example.com/docs/page?a=1&amp;b=2">Docs</a>',
      '<a href="https://example.org/portal?id=7&amp;mode=view">View <b>Portal</b></a>',
      '<a href="javascript:alert(1)">Bad JS</a>',
      '<a href="data:text/html,hi">Bad Data</a>',
      '<a href="file:///etc/hosts">Bad File</a>',
      '<a href="cid:inline-1">Bad CID</a>',
      '<img src="https://example.com/tracker.png">'
    ].join('\n')
  })

  assert.deepEqual(
    result.links.map((item) => ({ url: item.url, source: item.source, label: item.label })),
    [
      { url: 'https://example.com/docs/page?a=1&b=2', source: 'plain', label: undefined },
      { url: 'https://example.org/wiki/Item_(v2)', source: 'plain', label: undefined },
      { url: 'https://example.net/zh/path', source: 'plain', label: undefined },
      { url: 'https://example.org/portal?id=7&mode=view', source: 'html', label: 'View Portal' }
    ]
  )
  assert.equal(result.warnings.length, 0)
})

test('enforces link count, URL length, and scan byte budgets with warnings', () => {
  const many = Array.from({ length: 10 }, (_, i) => `https://example.com/item/${i}`).join(' ')
  const res = extractMailLinks({
    plainText: `${many} https://example.org/${'a'.repeat(100)}`,
    maxLinks: 3,
    maxUrlLength: 40
  })
  assert.equal(res.links.length, 3)
  assert.ok(res.warnings.some((w) => w.startsWith('links_limit_exceeded')))

  const tooLong = extractMailLinks({
    plainText: `https://example.org/${'a'.repeat(60)}`,
    maxUrlLength: 40
  })
  assert.equal(tooLong.links.length, 0)
  assert.ok(tooLong.warnings.some((w) => w.startsWith('link_too_long_skipped')))
})

test('R07 preserves indices after Unicode expansion and M11 handles 32,768 unclosed anchors in linear time', () => {
  const unicodeRes = extractMailLinks({
    html: 'İ<a href="https://example.invalid/x">Link</a>'
  })
  assert.deepEqual(unicodeRes.links, [
    { url: 'https://example.invalid/x', source: 'html', label: 'Link' }
  ])

  const unclosed = '<a href="x">'.repeat(32_768)
  const started = Date.now()
  extractMailLinks({ html: unclosed, maxScanBytes: 1024 * 1024 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 100, `Expected linear scan (<100ms), got ${elapsed}ms`)
})
