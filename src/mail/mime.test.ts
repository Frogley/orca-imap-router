/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/mime.test.ts
 * See the repository LICENSE for the MIT license text.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_ATTACHMENT_COUNT,
  decodeBodyPartBytes,
  decodeBytesWithCharsetResult,
  decodeMimeWords,
  deduplicateFilename,
  parseAddressHeader,
  parseEmail,
  parseEmailHeader,
  sanitizeFilename
} from './mime.ts'

test('decodes RFC 2047 UTF-8 and split GBK/GB2312 encoded words', () => {
  const utf8Subj = `=?UTF-8?B?${Buffer.from('测试通知标题', 'utf8').toString('base64')}?= [REF-402]`
  assert.equal(decodeMimeWords(utf8Subj), '测试通知标题 [REF-402]')

  // GBK bytes for "中文邮件" split across two encoded-words.
  const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd3, 0xca, 0xbc, 0xfe])
  const part1 = gbkBytes.subarray(0, 3).toString('base64')
  const part2 = gbkBytes.subarray(3).toString('base64')
  const foldedGbk = `=?GBK?B?${part1}?=\r\n =?GB2312?B?${part2}?=`
  assert.equal(decodeMimeWords(foldedGbk), '中文邮件')

  const qpSubj = '=?UTF-8?Q?Sample_Note:_=E6=B5=8B=E8=AF=95?='
  assert.equal(decodeMimeWords(qpSubj), 'Sample Note: 测试')
})

test('uses strict charset probing before falling back', () => {
  const gbkHello = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]) // "你好" in GBK
  const probed = decodeBytesWithCharsetResult(gbkHello, 'utf-8')
  assert.equal(probed.text, '你好')
  assert.equal(probed.usedCharset, 'gb18030')
  assert.equal(probed.lossyFallback, false)

  const big5Bytes = Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]) // "中文" in Big5
  const big5Result = decodeBytesWithCharsetResult(big5Bytes, 'big5')
  assert.equal(big5Result.text, '中文')
  assert.equal(big5Result.usedCharset, 'big5')
  assert.equal(big5Result.lossyFallback, false)
})

test('parses From address with RFC 2047 display name and bare address', () => {
  const from1 = parseAddressHeader(
    `=?UTF-8?B?${Buffer.from('系统通知', 'utf8').toString('base64')}?= <Notify@Example.COM>`
  )
  assert.equal(from1.address, 'notify@example.com')
  assert.equal(from1.name, '系统通知')

  const from2 = parseAddressHeader('plain-sender@example.org')
  assert.equal(from2.address, 'plain-sender@example.org')
  assert.equal(from2.name, '')

  const spoofedQuoted = parseAddressHeader('"<alias@example.invalid>" <sender@example.invalid>')
  assert.equal(spoofedQuoted.address, 'sender@example.invalid')
  assert.equal(spoofedQuoted.name, '<alias@example.invalid>')

  const quotedOnly = parseAddressHeader('"alias@example.invalid"')
  assert.equal(quotedOnly.address, '')

  const encodedSpoof = parseAddressHeader(
    `=?UTF-8?Q?=3Cfake@example.invalid=3E?= <real@example.invalid>`
  )
  assert.equal(encodedSpoof.address, 'real@example.invalid')

  const trailingCommentSpoof = parseAddressHeader(
    'Sender <sender@example.invalid> (ref <alias@example.invalid>)'
  )
  assert.equal(trailingCommentSpoof.address, 'sender@example.invalid')
  assert.equal(trailingCommentSpoof.name, 'Sender')

  const bareWithComment = parseAddressHeader('sender@example.invalid (Sender Name)')
  assert.equal(bareWithComment.address, 'sender@example.invalid')
  assert.equal(bareWithComment.name, 'Sender Name')

  const nestedComment = parseAddressHeader(
    'Sender (outer (nested <bad@example.invalid>)) <real@example.invalid>'
  )
  assert.equal(nestedComment.address, 'real@example.invalid')

  const ambiguous = parseAddressHeader('<a@example.invalid>, <b@example.invalid>')
  assert.equal(ambiguous.address, '')
})

test('separates plainText, html, searchableText, inlineParts, and attachments', () => {
  const boundary = '----=_Part_Synthetic_999'
  const attachmentText = 'Sample attachment line 1\r\nLine 2\r\n'
  const inlinePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff])

  const raw = Buffer.concat([
    Buffer.from(
      [
        'Message-ID: <msg-123@example.invalid>',
        'From: "Notifier" <sender@example.com>',
        `Subject: =?UTF-8?B?${Buffer.from('混合邮件', 'utf8').toString('base64')}?=`,
        'Date: Mon, 15 Dec 2026 10:00:00 +0800',
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: multipart/alternative; boundary="alt_part_1"',
        '',
        '--alt_part_1',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        '=E6=B5=8B=E8=AF=95=E6=AD=A3=E6=96=87',
        '--alt_part_1',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML Body <img src="cid:logo-1"></p>',
        '--alt_part_1--',
        `--${boundary}`,
        'Content-Type: image/png',
        'Content-ID: <logo-1>',
        'Content-Disposition: inline; filename="logo.png"',
        'Content-Transfer-Encoding: binary',
        '',
        ''
      ].join('\r\n'),
      'binary'
    ),
    inlinePng,
    Buffer.from(
      [
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=utf-8',
        "Content-Disposition: attachment; filename*=utf-8''%E8%AF%B4%E6%98%8E.txt",
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(attachmentText, 'utf8').toString('base64'),
        `--${boundary}--`,
        ''
      ].join('\r\n'),
      'binary'
    )
  ])

  const header = parseEmailHeader(raw, 42)
  assert.equal(header.uid, 42)
  assert.equal(header.messageId, '<msg-123@example.invalid>')
  assert.equal(header.fromAddress, 'sender@example.com')
  assert.equal(header.subject, '混合邮件')

  const parsed = parseEmail(raw, 42)
  assert.equal(parsed.complete, true)
  assert.deepEqual(parsed.warnings, [])
  assert.equal(parsed.plainText, '测试正文')
  assert.equal(parsed.html, '<p>HTML Body <img src="cid:logo-1"></p>')
  assert.equal(parsed.searchableText, '测试正文')

  assert.equal(parsed.inlineParts.length, 1)
  assert.equal(parsed.inlineParts[0].contentId, 'logo-1')
  assert.equal(parsed.inlineParts[0].safeFilename, 'logo.png')
  assert.deepEqual(Buffer.from(parsed.inlineParts[0].content), inlinePng)

  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].safeFilename, '说明.txt')
  assert.equal(Buffer.from(parsed.attachments[0].content).toString('utf8'), attachmentText)
})

test('keeps raw CRLF bytes intact in binary unencoded multipart attachments', () => {
  const boundary = 'bnd_bin_crlf'
  const binaryPayload = Buffer.from([0x00, 0x0d, 0x0a, 0x01, 0x0d, 0x0a, 0x0d, 0x0a, 0xfe, 0xff])
  const raw = Buffer.concat([
    Buffer.from(
      [
        'From: sender@example.org',
        'Subject: Binary Check',
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: application/octet-stream; name="sample.bin"',
        'Content-Disposition: attachment; filename="sample.bin"',
        'Content-Transfer-Encoding: binary',
        '',
        ''
      ].join('\r\n'),
      'binary'
    ),
    binaryPayload,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'binary')
  ])

  const parsed = parseEmail(raw, 55)
  assert.equal(parsed.complete, true)
  assert.equal(parsed.plainText, null)
  assert.equal(parsed.html, null)
  assert.equal(parsed.attachments.length, 1)
  assert.deepEqual(Buffer.from(parsed.attachments[0].content), binaryPayload)
})

test('derives searchableText from HTML only when plainText is absent', () => {
  const htmlOnly = [
    'From: support@example.net',
    'Subject: Service Notice',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><head><style>.x{color:red}</style></head><body><script>alert(1)</script><div>Hello &amp; Welcome</div><p>Line &lt;2&gt;</p></body></html>'
  ].join('\r\n')

  const email = parseEmail(htmlOnly, 88)
  assert.equal(email.plainText, null)
  assert.ok(email.html?.includes('Hello &amp; Welcome'))
  assert.equal(email.searchableText, 'Hello & Welcome\nLine <2>')
})

test('sanitizes traversal, trailing dots/spaces, Windows reserved names, and collisions', () => {
  assert.equal(sanitizeFilename('../../../../etc/passwd'), 'passwd')
  assert.equal(sanitizeFilename('..\\..\\dir\\item?.dat'), 'item_.dat')
  assert.equal(sanitizeFilename('CON.txt'), '_CON.txt')
  assert.equal(sanitizeFilename('CON.backup.txt'), '_CON.backup.txt')
  assert.equal(sanitizeFilename('nul'), '_nul')
  assert.equal(sanitizeFilename('report.pdf. . '), 'report.pdf')
  assert.equal(sanitizeFilename('...'), 'attachment.bin')

  const longCjk = `${'中'.repeat(100)}.pdf`
  const shortenedCjk = sanitizeFilename(longCjk)
  assert.ok(shortenedCjk.endsWith('.pdf'))
  assert.ok(Buffer.byteLength(shortenedCjk, 'utf8') <= 240)

  const longName = `${'a'.repeat(180)}.pdf`
  const shortened = sanitizeFilename(longName)
  assert.ok(shortened.endsWith('.pdf'))
  assert.ok(shortened.length <= 120)

  const used = new Set<string>()
  assert.equal(deduplicateFilename('Report.pdf', used), 'Report.pdf')
  assert.equal(deduplicateFilename('report.pdf', used), 'report-2.pdf')
  assert.equal(deduplicateFilename('REPORT.PDF', used), 'REPORT-3.PDF')
})

test('keeps filename* priority, joins RFC 2231 continuations, and preserves text attachments', () => {
  const boundary = 'bnd_rfc2231'
  const raw = [
    'From: sender@example.com',
    'Subject: Attachments',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'body text',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Disposition: attachment; filename="=?UTF-8?B?${Buffer.from('合成附件-e2e.txt', 'utf8').toString('base64')}?="; filename*=utf-8''%E5%90%88%E6%88%90%E9%99%84%E4%BB%B6-e2e.txt`,
    '',
    'ok',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    "Content-Disposition: attachment; filename*0*=utf-8''%E6%B5; filename*1*=%8B%E8%AF%95.txt",
    '',
    'ok2',
    `--${boundary}--`
  ].join('\r\n')

  const parsed = parseEmail(raw, 91)
  assert.equal(parsed.complete, true)
  assert.equal(parsed.attachments.length, 2)
  assert.equal(parsed.attachments[0].safeFilename, '合成附件-e2e.txt')
  assert.equal(parsed.attachments[1].safeFilename, '测试.txt')
})

test('marks complete=false with explicit warning when attachment limit is exceeded or multipart is truncated', () => {
  const boundary = 'bnd_many'
  const parts: string[] = [
    'From: sender@example.invalid',
    'Subject: Many Attachments',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ''
  ]
  for (let i = 0; i < MAX_ATTACHMENT_COUNT + 2; i++) {
    parts.push(
      `--${boundary}`,
      'Content-Type: application/octet-stream',
      `Content-Disposition: attachment; filename="f-${i}.bin"`,
      '',
      'x'
    )
  }
  // Intentionally omit closing boundary to verify truncation reporting too.
  const parsed = parseEmail(parts.join('\r\n'), 100)
  assert.equal(parsed.complete, false)
  assert.equal(parsed.attachments.length, MAX_ATTACHMENT_COUNT)
  assert.ok(parsed.warnings.some((w) => w.startsWith('attachment_limit_exceeded:')))
  assert.ok(parsed.warnings.some((w) => w.startsWith('missing_closing_boundary:')))
})

test('preserves unnamed binary part fallback and flags missing multipart boundary', () => {
  const missingBoundary = [
    'From: sender@example.invalid',
    'Subject: Broken Multipart',
    'Content-Type: multipart/mixed',
    '',
    'unstructured body'
  ].join('\r\n')
  const broken = parseEmail(missingBoundary, 200)
  assert.equal(broken.complete, false)
  assert.ok(broken.warnings.some((w) => w.startsWith('missing_multipart_boundary:')))

  const unnamedBinary = [
    'From: sender@example.invalid',
    'Subject: Unnamed Binary',
    'Content-Type: application/pdf',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4', 'utf8').toString('base64')
  ].join('\r\n')
  const pdf = parseEmail(unnamedBinary, 201)
  assert.equal(pdf.complete, true)
  assert.equal(pdf.attachments.length, 1)
  assert.equal(pdf.attachments[0].safeFilename, 'attachment-1.pdf')
  assert.equal(pdf.attachments[0].originalFilename, null)
})

test('handles inline HTML cid part without Content-Disposition and raw UTF-8 header bytes', () => {
  const boundary = 'bnd_cid_only'
  const raw = Buffer.from(
    [
      'From: sender@example.invalid',
      'Subject: 原始UTF8主题',
      `Content-Type: multipart/related; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      '',
      '<img src="cid:banner-1">',
      `--${boundary}`,
      'Content-Type: image/jpeg',
      'Content-ID: <banner-1>',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'),
      `--${boundary}--`
    ].join('\r\n'),
    'utf8'
  )
  const parsed = parseEmail(raw, 202)
  assert.equal(parsed.header.subject, '原始UTF8主题')
  assert.equal(parsed.inlineParts.length, 1)
  assert.equal(parsed.inlineParts[0].contentId, 'banner-1')
  assert.equal(parsed.inlineParts[0].safeFilename, 'inline-1.jpg')
  assert.equal(parsed.attachments.length, 0)
})

test('preserves body text of headerless multipart subparts starting with a blank line', () => {
  const boundary = 'bnd_headerless'
  const raw = [
    'From: sender@example.invalid',
    'Subject: Headerless Subpart',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    '',
    'Plain text without subpart headers',
    `--${boundary}--`
  ].join('\r\n')

  const parsed = parseEmail(raw, 203)
  assert.equal(parsed.complete, true)
  assert.equal(parsed.plainText, 'Plain text without subpart headers')
})

test('decodeBodyPartBytes decodes base64 and quoted-printable text parts with charset probing', () => {
  const b64 = Buffer.from(Buffer.from('测试正文', 'utf8').toString('base64'), 'latin1')
  assert.equal(decodeBodyPartBytes(b64, 'base64', 'utf-8').text, '测试正文')
  const qp = Buffer.from('hello=20world', 'latin1')
  assert.equal(decodeBodyPartBytes(qp, 'quoted-printable', 'utf-8').text, 'hello world')
})
