import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_BODYSTRUCTURE_DEPTH,
  MAX_BODYSTRUCTURE_PARTS,
  parseBodyStructure,
  parseFetchFrame,
  type ImapFrameSegment
} from './bodystructure.ts'

test('parses single text BODYSTRUCTURE with line count and extensions', () => {
  const res = parseBodyStructure(
    '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 128 5 NIL ("INLINE" NIL) ("en") NIL)'
  )
  assert.equal(res.structureStatus, 'available')
  assert.equal(res.parts.length, 1)
  assert.equal(res.parts[0].partId, '1')
  assert.equal(res.parts[0].contentType, 'text/plain')
  assert.equal(res.parts[0].disposition, 'inline')
  assert.equal(res.parts[0].sizeBytes, 128)
})

test('parses nested multipart BODYSTRUCTURE with RFC 2231 filename and quoted escapes', () => {
  const structure =
    '((("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 20 1 NIL NIL NIL) ' +
    '("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" 40 2 NIL NIL NIL) "ALTERNATIVE" ("BOUNDARY" "alt") NIL NIL) ' +
    '("APPLICATION" "PDF" ("NAME" "fallback.pdf") NIL NIL "BASE64" 4096 NIL ' +
    '("ATTACHMENT" ("FILENAME*0*" "utf-8\'\'%E6%B5" "FILENAME*1*" "%8B%E8%AF%95.pdf")) NIL NIL) ' +
    '("IMAGE" "PNG" ("NAME" "quote\\"test\\\\1.png") "<img-1>" NIL "BASE64" 512 NIL ' +
    '("INLINE" ("FILENAME" "quote\\"test\\\\1.png")) NIL NIL) ' +
    '"MIXED" ("BOUNDARY" "mix") NIL NIL)'

  const res = parseBodyStructure(structure)
  assert.equal(res.structureStatus, 'available')
  assert.equal(res.parts.length, 4)
  assert.equal(res.parts[0].partId, '1.1')
  assert.equal(res.parts[1].partId, '1.2')
  assert.equal(res.parts[2].partId, '2')
  assert.equal(res.parts[2].disposition, 'attachment')
  assert.equal(res.parts[2].filename, '测试.pdf')
  assert.equal(res.parts[2].sizeBytes, 4096)
  assert.equal(res.parts[3].partId, '3')
  assert.equal(res.parts[3].disposition, 'inline')
  assert.equal(res.parts[3].contentId, 'img-1')
  assert.equal(res.parts[3].filename, 'quote"test\\1.png')
})

test('binds BODYSTRUCTURE literal separately from HEADER.FIELDS literal in parseFetchFrame', () => {
  const nameBytes = Buffer.from('literal-file.txt', 'utf8')
  const headerBytes = Buffer.from('Subject: Hello\r\nFrom: sender@example.com\r\n\r\n', 'utf8')
  const segments: ImapFrameSegment[] = [
    { kind: 'text', text: '* 1 FETCH (UID 101 INTERNALDATE "15-Dec-2026 09:00:00 +0000" RFC822.SIZE 999 BODYSTRUCTURE ("APPLICATION" "OCTET-STREAM" ("NAME" ' },
    { kind: 'literal', declaredLength: nameBytes.length, bytes: nameBytes },
    { kind: 'text', text: ') NIL NIL "BASE64" 10 NIL ("ATTACHMENT" ("FILENAME" ' },
    { kind: 'literal', declaredLength: nameBytes.length, bytes: nameBytes },
    { kind: 'text', text: ')) NIL NIL) BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)] ' },
    { kind: 'literal', declaredLength: headerBytes.length, bytes: headerBytes },
    { kind: 'text', text: ')' }
  ]

  const attrs = parseFetchFrame(segments)
  assert.ok(attrs)
  assert.equal(attrs.uid, 101)
  assert.equal(attrs.sizeBytes, 999)
  assert.equal(attrs.internalDate, '15-Dec-2026 09:00:00 +0000')
  assert.equal(attrs.bodyStructure.structureStatus, 'available')
  assert.equal(attrs.bodyStructure.parts[0].filename, 'literal-file.txt')
  assert.equal(Buffer.from(attrs.headerBytes ?? []).toString('utf8'), headerBytes.toString('utf8'))
  assert.equal(attrs.bodyBytes, null)
})

test('parses message/rfc822 nested body structures and skips unknown extensions', () => {
  const input =
    '("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 300 ' +
    '("Mon, 1 Dec 2026 00:00:00 +0000" "Sub" NIL NIL NIL NIL NIL NIL NIL NIL) ' +
    '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 100 3 NIL NIL NIL) ' +
    '10 NIL ("ATTACHMENT" ("FILENAME" "nested.eml")) NIL NIL "EXT-TOKEN" ("EXT-LIST"))'

  const res = parseBodyStructure(input)
  assert.equal(res.structureStatus, 'available')
  assert.equal(res.parts.length, 2)
  assert.equal(res.parts[0].partId, '1')
  assert.equal(res.parts[0].contentType, 'message/rfc822')
  assert.equal(res.parts[0].filename, 'nested.eml')
  assert.equal(res.parts[1].partId, '1.1')
  assert.equal(res.parts[1].contentType, 'text/plain')
})

test('numbers multipart children inside message/rfc822 without an extra .1 level', () => {
  const input =
    '("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 600 ' +
    '("Mon, 1 Dec 2026 00:00:00 +0000" "Sub" NIL NIL NIL NIL NIL NIL NIL NIL) ' +
    '(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 100 3 NIL NIL NIL) ' +
    '("APPLICATION" "PDF" ("NAME" "inner.pdf") NIL NIL "BASE64" 200 NIL NIL NIL NIL) "MIXED" ("BOUNDARY" "b") NIL NIL) ' +
    '10 NIL NIL NIL NIL)'

  const res = parseBodyStructure(input)
  assert.equal(res.structureStatus, 'available')
  assert.deepEqual(
    res.parts.map((p) => p.partId),
    ['1', '1.1', '1.2']
  )
})

test('degrades cleanly to unknown on malformed, too-deep, or too-many-parts structures', () => {
  assert.equal(parseBodyStructure('(BROKEN').structureStatus, 'unknown')
  assert.equal(parseBodyStructure('').structureStatus, 'unknown')

  const tooDeep =
    '('.repeat(MAX_BODYSTRUCTURE_DEPTH + 4) +
    '"TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1' +
    ')'.repeat(MAX_BODYSTRUCTURE_DEPTH + 4)
  assert.equal(parseBodyStructure(tooDeep).structureStatus, 'unknown')

  const manyParts =
    '(' +
    Array.from(
      { length: MAX_BODYSTRUCTURE_PARTS + 2 },
      () => '("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1)'
    ).join(' ') +
    ' "MIXED")'
  assert.equal(parseBodyStructure(manyParts).structureStatus, 'unknown')
})

test('parses zero-length literal and FLAGS list cleanly in parseFetchFrame', () => {
  const segments: ImapFrameSegment[] = [
    { kind: 'text', text: '* 2 FETCH (UID 202 FLAGS (\\Seen \\Flagged) BODY[] ' },
    { kind: 'literal', declaredLength: 0, bytes: new Uint8Array(0) },
    { kind: 'text', text: ')' }
  ]
  const attrs = parseFetchFrame(segments)
  assert.ok(attrs)
  assert.equal(attrs.uid, 202)
  assert.deepEqual(attrs.flags, ['\\Seen', '\\Flagged'])
  assert.equal(attrs.bodyBytes?.length, 0)
})

test('preserves UID and headers when BODYSTRUCTURE exceeds nesting depth inside FETCH frame', () => {
  const headerBytes = Buffer.from('Subject: Deep Mail\r\nFrom: sender@example.invalid\r\n\r\n', 'utf8')
  const deepStructure =
    '('.repeat(MAX_BODYSTRUCTURE_DEPTH + 6) +
    '"TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1' +
    ')'.repeat(MAX_BODYSTRUCTURE_DEPTH + 6)
  const segments: ImapFrameSegment[] = [
    {
      kind: 'text',
      text: `* 1 FETCH (UID 303 INTERNALDATE "15-Dec-2026 09:00:00 +0000" RFC822.SIZE 100 BODYSTRUCTURE ${deepStructure} BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)] `
    },
    { kind: 'literal', declaredLength: headerBytes.length, bytes: headerBytes },
    { kind: 'text', text: ')' }
  ]
  const attrs = parseFetchFrame(segments)
  assert.ok(attrs)
  assert.equal(attrs.uid, 303)
  assert.equal(attrs.bodyStructure.structureStatus, 'unknown')
  assert.equal(Buffer.from(attrs.headerBytes ?? []).toString('utf8'), headerBytes.toString('utf8'))
})

test('ignores partial BODY[]<offset> and rejects conflicting UID or duplicate BODY[]', () => {
  const chunk = Buffer.from('partial', 'utf8')
  const partial = parseFetchFrame([
    { kind: 'text', text: '* 1 FETCH (UID 11 BODY[]<15> ' },
    { kind: 'literal', declaredLength: chunk.length, bytes: chunk },
    { kind: 'text', text: ')' }
  ])
  assert.ok(partial)
  assert.equal(partial.bodyBytes, null)

  assert.equal(
    parseFetchFrame([{ kind: 'text', text: '* 1 FETCH (UID 11 UID 12 FLAGS ())' }]),
    null
  )
  assert.equal(
    parseFetchFrame([
      { kind: 'text', text: '* 1 FETCH (UID 11 BODY[] ' },
      { kind: 'literal', declaredLength: chunk.length, bytes: chunk },
      { kind: 'text', text: ' BODY[] ' },
      { kind: 'literal', declaredLength: chunk.length, bytes: chunk },
      { kind: 'text', text: ')' }
    ]),
    null
  )
})

test('extracts charset/encoding from BODYSTRUCTURE and keeps specific bodySections separate from full bodyBytes', () => {
  const res = parseBodyStructure(
    '("TEXT" "PLAIN" ("CHARSET" "GBK") NIL NIL "QUOTED-PRINTABLE" 64 2 NIL NIL NIL)'
  )
  assert.equal(res.structureStatus, 'available')
  assert.equal(res.parts[0].charset, 'GBK')
  assert.equal(res.parts[0].encoding, 'quoted-printable')

  const partBytes = Buffer.from('hello part', 'utf8')
  const frame = parseFetchFrame([
    { kind: 'text', text: '* 1 FETCH (UID 9 BODY[1.2]<0> ' },
    { kind: 'literal', declaredLength: partBytes.length, bytes: partBytes },
    { kind: 'text', text: ')' }
  ])
  assert.ok(frame)
  assert.equal(frame.bodyBytes, null)
  assert.equal(frame.bodySections?.length, 1)
  assert.equal(frame.bodySections?.[0].section, '1.2')
  assert.equal(frame.bodySections?.[0].origin, 0)
  assert.equal(Buffer.from(frame.bodySections?.[0].bytes ?? []).toString('utf8'), 'hello part')

  // M07: reject overflowing/malformed partial origin instead of coercing to null.
  assert.equal(
    parseFetchFrame([
      { kind: 'text', text: '* 1 FETCH (UID 9 BODY[1.2]<99999999999999999999> ' },
      { kind: 'literal', declaredLength: partBytes.length, bytes: partBytes },
      { kind: 'text', text: ')' }
    ]),
    null
  )
  assert.equal(
    parseFetchFrame([
      { kind: 'text', text: '* 1 FETCH (UID 9 BODY[]<abc> ' },
      { kind: 'literal', declaredLength: partBytes.length, bytes: partBytes },
      { kind: 'text', text: ')' }
    ]),
    null
  )
})
