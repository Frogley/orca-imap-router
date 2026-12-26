import assert from 'node:assert/strict'
import { Duplex } from 'node:stream'
import { test } from 'node:test'
import { ImapClient } from './imap.ts'

function createScriptedDuplex(
  onCommand: (tag: string, line: string, writeServer: (data: string | Buffer) => void) => void,
  greeting = '* OK [CAPABILITY IMAP4rev1 IDLE ID] Ready\r\n'
): { stream: Duplex; sent: string[] } {
  const sent: string[] = []
  let buffer = ''

  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const text = chunk.toString('latin1')
      buffer += text
      while (true) {
        const idx = buffer.indexOf('\r\n')
        if (idx < 0) break
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        sent.push(line)
        const space = line.indexOf(' ')
        const tag = space > 0 ? line.slice(0, space) : ''
        onCommand(tag, line, (data) => {
          stream.push(typeof data === 'string' ? Buffer.from(data, 'latin1') : data)
        })
      }
      callback()
    }
  })

  queueMicrotask(() => {
    stream.push(Buffer.from(greeting, 'latin1'))
  })

  return { stream, sent }
}

test('runs full IMAP protocol over in-memory Duplex stream including literals, IDLE/DONE, and read-only EXAMINE', async () => {
  const headerBytes = Buffer.from(
    'Subject: Stream Hello\r\nFrom: Alice <alice@example.invalid>\r\nMessage-ID: <s1@example.invalid>\r\n\r\n',
    'utf8'
  )
  const sentLog: string[] = []
  let idleTag = ''

  const client = new ImapClient({
    host: '127.0.0.1',
    port: 143,
    tlsMode: 'plain',
    allowInsecurePlain: true,
    transportFactory: async () => {
      const { stream } = createScriptedDuplex((tag, line, reply) => {
        sentLog.push(line)
        if (line.includes(' LOGIN ')) {
          reply(`${tag} OK LOGIN completed\r\n`)
        } else if (line.endsWith(' CAPABILITY')) {
          reply(`* CAPABILITY IMAP4rev1 IDLE ID\r\n${tag} OK CAPABILITY completed\r\n`)
        } else if (line.includes(' ID (')) {
          reply(`* ID ("name" "mock")\r\n${tag} OK ID completed\r\n`)
        } else if (line.includes(' EXAMINE ')) {
          reply(
            `* 2 EXISTS\r\n* OK [UIDVALIDITY 77] ok\r\n* OK [UIDNEXT 10] ok\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`
          )
        } else if (line.includes('UID SEARCH UID')) {
          reply(`* SEARCH 8 9\r\n${tag} OK SEARCH completed\r\n`)
        } else if (line.includes('UID SEARCH SINCE')) {
          reply(`* SEARCH 8\r\n${tag} OK SEARCH completed\r\n`)
        } else if (line.includes('RFC822.SIZE')) {
          const prefix =
            '* 1 FETCH (UID 8 INTERNALDATE "26-Dec-2026 08:00:00 +0000" RFC822.SIZE 40960000 ' +
            'BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" 120 2 NIL NIL NIL) ' +
            '("APPLICATION" "PDF" ("NAME" "huge.pdf") NIL NIL "BASE64" 40000000 NIL ("ATTACHMENT" ("FILENAME" "huge.pdf")) NIL NIL) "MIXED") ' +
            `BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)] {${headerBytes.length}}\r\n`
          reply(prefix)
          reply(headerBytes)
          reply(`)\r\n${tag} OK FETCH completed\r\n`)
        } else if (line.endsWith(' IDLE')) {
          idleTag = tag
          reply('+ idling\r\n')
          setTimeout(() => reply('* 3 EXISTS\r\n'), 10)
        } else if (line === 'DONE') {
          reply(`${idleTag} OK IDLE terminated\r\n`)
        } else if (line.endsWith(' LOGOUT')) {
          reply(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`)
        }
      })
      return stream
    }
  })

  await client.connect()
  await client.login('user@example.invalid', 'pw', true)
  assert.equal(client.supportsIdle, true)
  assert.equal(client.lastIdResult.status, 'ok')

  const ex = await client.examine('收件箱')
  assert.equal(ex.uidValidity, 77)
  assert.ok(sentLog.some((line) => line.includes('&ZTZO9nux-')))

  const after = await client.searchUidsAfter(7, { upperBoundUid: 9 })
  assert.deepEqual(after, [8, 9])

  const dated = await client.searchUidsSince({ since: '2026-12-20', before: '2026-12-27' })
  assert.deepEqual(dated, [8])

  const summaries = await client.fetchSummaries([8])
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].subject, 'Stream Hello')
  assert.equal(summaries[0].parts[0].encoding, 'base64')
  assert.equal(summaries[0].parts[0].charset, 'UTF-8')

  const idleRes = await client.idle(new AbortController().signal, 2000)
  assert.equal(idleRes, 'new_mail')
  assert.equal(sentLog.some((l) => l.includes(' SELECT ') || l.includes('UID STORE')), false)
  await client.close()
})

test('fetches bounded text body parts for oversized messages and falls back to truncated prefix when structure is unknown', async () => {
  const b64Body = Buffer.from(Buffer.from('oversized body ok', 'utf8').toString('base64'), 'latin1')
  const rawPrefix = Buffer.from('Subject: Prefix\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPartial prefix text', 'utf8')
  const commands: string[] = []

  const client = new ImapClient({
    host: '127.0.0.1',
    port: 143,
    tlsMode: 'plain',
    allowInsecurePlain: true,
    transportFactory: async () => {
      const { stream } = createScriptedDuplex((tag, line, reply) => {
        commands.push(line)
        if (line.includes(' LOGIN ')) {
          reply(`${tag} OK LOGIN\r\n`)
        } else if (line.endsWith(' CAPABILITY')) {
          reply(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAP\r\n`)
        } else if (line.includes('BODY.PEEK[1.1]<0.')) {
          reply(`* 1 FETCH (UID 42 BODY[1.1]<0> {${b64Body.length}}\r\n`)
          reply(b64Body)
          reply(`)\r\n${tag} OK FETCH\r\n`)
        } else if (line.includes('BODY.PEEK[9.9]<0.')) {
          reply(`${tag} OK FETCH\r\n`)
        } else if (line.includes('BODY.PEEK[]<0.')) {
          reply(`* 1 FETCH (UID 43 BODY[]<0> {${rawPrefix.length}}\r\n`)
          reply(rawPrefix)
          reply(`)\r\n${tag} OK FETCH\r\n`)
        } else if (line.includes(' SELECT ')) {
          reply(`* OK [UIDVALIDITY 88] ok\r\n${tag} OK [READ-WRITE] SELECT\r\n`)
        } else if (line.includes('UID STORE')) {
          reply(`${tag} OK STORE\r\n`)
        } else if (line.includes('UID FETCH 42 (UID FLAGS)')) {
          reply(`* 1 FETCH (UID 42 FLAGS (\\Seen))\r\n${tag} OK FETCH\r\n`)
        } else if (line.endsWith(' LOGOUT')) {
          reply(`${tag} OK LOGOUT\r\n`)
        }
      })
      return stream
    }
  })

  await client.connect()
  await client.login('u@example.invalid', 'pw', false)

  const partRes = await client.fetchMessageBodyParts(
    42,
    [
      {
        partId: '1.1',
        contentType: 'text/plain',
        disposition: null,
        filename: null,
        sizeBytes: b64Body.length,
        contentId: null,
        charset: 'UTF-8',
        encoding: 'base64'
      },
      {
        partId: '2',
        contentType: 'application/pdf',
        disposition: 'attachment',
        filename: 'huge.pdf',
        sizeBytes: 50_000_000,
        contentId: null,
        encoding: 'base64'
      }
    ],
    { maxBytes: 4096 }
  )
  assert.equal(partRes.plainText, 'oversized body ok')
  assert.equal(partRes.bodyTruncated, false)
  assert.equal(commands.some((c) => c.includes('BODY.PEEK[2]')), false)

  const unknownRes = await client.fetchMessageBodyParts(43, [], { maxBytes: 4096 })
  assert.equal(unknownRes.bodyTruncated, true)
  assert.ok(unknownRes.plainText?.includes('Partial prefix text'))
  assert.ok(unknownRes.warnings.includes('oversized_structure_unknown_prefix_only'))

  // UIDVALIDITY mismatch refuses to call UID STORE; matching UIDVALIDITY verifies \Seen.
  const mismatch = await client.markAsSeen('INBOX', 42, 999)
  assert.equal(mismatch.marked, false)
  const okMark = await client.markAsSeen('INBOX', 42, 88)
  assert.equal(okMark.marked, true)

  // M07: missing body part must mark bodyTruncated=true with explicit warning.
  const missingPartRes = await client.fetchMessageBodyParts(
    42,
    [
      {
        partId: '1.1',
        contentType: 'text/plain',
        disposition: null,
        filename: null,
        sizeBytes: 999,
        contentId: null,
        charset: 'UTF-8',
        encoding: 'base64'
      },
      {
        partId: '9.9',
        contentType: 'text/html',
        disposition: null,
        filename: null,
        sizeBytes: 50,
        contentId: null,
        charset: 'UTF-8',
        encoding: '7bit'
      }
    ],
    { maxBytes: 4096 }
  )
  assert.equal(missingPartRes.bodyTruncated, true)
  assert.ok(missingPartRes.warnings.some((w) => w.startsWith('body_part_short_read_1.1')))
  assert.ok(missingPartRes.warnings.some((w) => w.startsWith('body_part_missing_9.9')))

  await client.close()
})

test('wakeSignal arriving before +idling continuation waits for continuation, sends DONE, and keeps connection alive', async () => {
  let idleTag = ''
  let sawDone = false
  let destroyed = false
  const client = new ImapClient({
    host: '127.0.0.1',
    port: 143,
    tlsMode: 'plain',
    allowInsecurePlain: true,
    transportFactory: async () => {
      const { stream } = createScriptedDuplex((tag, line, reply) => {
        if (line.includes(' LOGIN ')) reply(`${tag} OK LOGIN\r\n`)
        else if (line.endsWith(' CAPABILITY')) reply(`* CAPABILITY IMAP4rev1 IDLE\r\n${tag} OK CAP\r\n`)
        else if (line.endsWith(' IDLE')) {
          idleTag = tag
          setTimeout(() => reply('+ idling\r\n'), 30)
        } else if (line === 'DONE') {
          sawDone = true
          reply(`${idleTag} OK IDLE done\r\n`)
        } else if (line.endsWith(' NOOP') || line.includes(' EXAMINE ')) {
          reply(`* 0 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 1] ok\r\n${tag} OK EXAMINE\r\n`)
        } else if (line.endsWith(' LOGOUT')) {
          reply(`${tag} OK LOGOUT\r\n`)
        }
      })
      stream.on('close', () => {
        destroyed = true
      })
      return stream
    }
  })

  await client.connect()
  await client.login('u@example.invalid', 'pw', false)
  const shutdown = new AbortController()
  const wake = new AbortController()
  setTimeout(() => wake.abort(), 5)
  const res = await client.idle(shutdown.signal, 2000, wake.signal)
  assert.equal(res, 'aborted')
  assert.equal(sawDone, true)
  assert.equal(destroyed, false)
  const ex = await client.examine('INBOX')
  assert.equal(ex.uidValidity, 1)
  await client.close()
})

test('M04 skips CID inline text parts via classifyMimePart and flags unsafe body section IDs as bodyTruncated', async () => {
  const mainBody = Buffer.from('primary body text', 'utf8')
  const requestedSections: string[] = []
  const client = new ImapClient({
    host: '127.0.0.1',
    port: 143,
    tlsMode: 'plain',
    allowInsecurePlain: true,
    transportFactory: async () => {
      const { stream } = createScriptedDuplex((tag, line, reply) => {
        if (line.includes(' LOGIN ')) reply(`${tag} OK LOGIN\r\n`)
        else if (line.endsWith(' CAPABILITY')) reply(`* CAPABILITY IMAP4rev1\r\n${tag} OK CAP\r\n`)
        else if (line.includes('BODY.PEEK[')) {
          requestedSections.push(line)
          reply(`* 1 FETCH (UID 55 BODY[1]<0> {${mainBody.length}}\r\n`)
          reply(mainBody)
          reply(`)\r\n${tag} OK FETCH\r\n`)
        } else if (line.endsWith(' LOGOUT')) reply(`${tag} OK LOGOUT\r\n`)
      })
      return stream
    }
  })

  await client.connect()
  await client.login('u@example.invalid', 'pw', false)

  // Inline text/plain with disposition inline + Content-ID is classified as inline (not body) -> no truncation.
  const inlineRes = await client.fetchMessageBodyParts(
    55,
    [
      {
        partId: '1',
        contentType: 'text/plain',
        disposition: null,
        filename: null,
        sizeBytes: mainBody.length,
        contentId: null,
        charset: 'UTF-8',
        encoding: '7bit'
      },
      {
        partId: '2',
        contentType: 'text/plain',
        disposition: 'inline',
        filename: null,
        sizeBytes: 20,
        contentId: '<inline-note@example.invalid>',
        charset: 'UTF-8',
        encoding: '7bit'
      }
    ],
    { maxBytes: 4096 }
  )
  assert.equal(inlineRes.plainText, 'primary body text')
  assert.equal(inlineRes.bodyTruncated, false)
  assert.equal(requestedSections.length, 1)

  // An unsafe section id on a body part MUST flag bodyTruncated=true with explicit warning.
  const unsafeRes = await client.fetchMessageBodyParts(
    55,
    [
      {
        partId: '1',
        contentType: 'text/plain',
        disposition: null,
        filename: null,
        sizeBytes: mainBody.length,
        contentId: null,
        charset: 'UTF-8',
        encoding: '7bit'
      },
      {
        partId: 'bad..section',
        contentType: 'text/html',
        disposition: null,
        filename: null,
        sizeBytes: 20,
        contentId: null,
        charset: 'UTF-8',
        encoding: '7bit'
      }
    ],
    { maxBytes: 4096 }
  )
  assert.equal(unsafeRes.bodyTruncated, true)
  assert.ok(unsafeRes.warnings.includes('body_part_skipped_unsafe_section'))

  await client.close()
})
