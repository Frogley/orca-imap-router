/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/imap.test.ts
 * See the repository LICENSE for the MIT license text.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { PLUGIN_ID, PLUGIN_VERSION } from '../types.ts'
import {
  ImapClient,
  ImapError,
  ImapMessageTooLargeError,
  MAX_COMMAND_FRAMES,
  encodeModifiedUtf7,
  formatImapDate,
  nextCalendarDate
} from './imap.ts'

type MockMailRecord = {
  uid: number
  raw: Buffer
  flags?: string[]
  internalDate?: string
  bodyStructure?: string
}

function startMockImapServer(options: {
  mails: MockMailRecord[]
  rejectId?: boolean
  dropDuringId?: boolean
  capabilities?: readonly string[]
  postLoginCapabilities?: readonly string[]
  triggerIdleAfterMs?: number
  existsBeforeIdleContinue?: number
  readOnlySelect?: boolean
  uidValidity?: number
  uidNextOverride?: number
  rejectStore?: boolean
  silentDropStore?: boolean
  loginErrorLine?: string
  skipUidInFetch?: boolean
  zeroLengthLiteralForUid?: number
  partialBodyOnlyForUid?: number
  delayIdleContinueMs?: number
  oversizedHeaderForUid?: number
  emitFlagUpdateBeforeSummaryUid?: number
  floodUntaggedFramesOnCapability?: number
  delayGreetingMs?: number
}) {
  const receivedCommands: string[] = []
  const sockets = new Set<net.Socket>()
  const greetingCaps = options.capabilities ?? ['IMAP4rev1', 'IDLE', 'ID']
  const authCaps = options.postLoginCapabilities ?? greetingCaps
  const uidValidity = options.uidValidity ?? 777

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let rx = Buffer.alloc(0)
    let inIdle = false
    let idleTag = ''
    let idleTimer: ReturnType<typeof setTimeout> | null = null

    const greetingLine = `* OK [CAPABILITY ${greetingCaps.join(' ')}] Mock IMAP Ready\r\n`
    if (options.delayGreetingMs !== undefined) {
      const gt = setTimeout(() => {
        if (!socket.destroyed) socket.write(greetingLine)
      }, options.delayGreetingMs)
      socket.on('close', () => clearTimeout(gt))
    } else {
      socket.write(greetingLine)
    }

    const handleLine = (line: string) => {
      receivedCommands.push(line)

      if (inIdle && line.toUpperCase() === 'DONE') {
        inIdle = false
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        socket.write(`${idleTag} OK IDLE terminated\r\n`)
        return
      }

      const space = line.indexOf(' ')
      if (space <= 0) return
      const tag = line.slice(0, space)
      const rest = line.slice(space + 1)
      const upper = rest.toUpperCase()

      if (upper.startsWith('LOGIN ')) {
        if (options.loginErrorLine) {
          socket.write(`${tag} ${options.loginErrorLine}\r\n`)
        } else {
          socket.write(`${tag} OK [CAPABILITY ${authCaps.join(' ')}] Logged in\r\n`)
        }
        return
      }
      if (upper === 'CAPABILITY') {
        if (options.floodUntaggedFramesOnCapability) {
          for (let i = 0; i < options.floodUntaggedFramesOnCapability; i++) {
            socket.write(`* OK noise ${i}\r\n`)
          }
        }
        socket.write(`* CAPABILITY ${authCaps.join(' ')}\r\n`)
        socket.write(`${tag} OK CAPABILITY completed\r\n`)
        return
      }
      if (upper.startsWith('ID ')) {
        if (options.dropDuringId) {
          socket.write('* BYE Server shutting down\r\n')
          socket.end()
          return
        }
        if (options.rejectId) {
          socket.write(`${tag} BAD ID unsupported\r\n`)
        } else {
          socket.write('* ID ("name" "mock-imap")\r\n')
          socket.write(`${tag} OK ID completed\r\n`)
        }
        return
      }
      if (upper.startsWith('EXAMINE ')) {
        const highest = options.mails.reduce((m, item) => Math.max(m, item.uid), 0)
        const uidNext = options.uidNextOverride ?? highest + 1
        socket.write(`* ${options.mails.length} EXISTS\r\n`)
        socket.write(`* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`)
        socket.write(`* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n`)
        socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        return
      }
      if (upper.startsWith('SELECT ')) {
        socket.write(`* ${options.mails.length} EXISTS\r\n`)
        socket.write(`* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`)
        socket.write(
          options.readOnlySelect
            ? `${tag} OK [READ-ONLY] SELECT completed\r\n`
            : `${tag} OK [READ-WRITE] SELECT completed\r\n`
        )
        return
      }
      if (upper.startsWith('UID STORE ')) {
        const storeMatch = rest.match(/^UID STORE (\d+) \+FLAGS\.SILENT \(\\Seen\)$/i)
        if (!storeMatch) {
          socket.write(`${tag} BAD Malformed STORE\r\n`)
          return
        }
        if (options.rejectStore) {
          socket.write(`${tag} NO Store denied\r\n`)
          return
        }
        const uid = Number(storeMatch[1])
        if (!options.silentDropStore) {
          const target = options.mails.find((m) => m.uid === uid)
          if (target) {
            target.flags = Array.from(new Set([...(target.flags ?? []), '\\Seen']))
          }
        }
        socket.write(`${tag} OK UID STORE completed\r\n`)
        return
      }
      if (upper.startsWith('FETCH ')) {
        const seqMatch = rest.match(/^FETCH (\d+):(\d+) \(UID\)$/i)
        if (!seqMatch) {
          socket.write(`${tag} BAD Malformed sequence FETCH\r\n`)
          return
        }
        const lo = Number(seqMatch[1])
        const hi = Number(seqMatch[2])
        for (let seq = lo; seq <= hi; seq++) {
          const rec = options.mails[seq - 1]
          if (!rec) continue
          socket.write(`* ${seq} FETCH (UID ${rec.uid})\r\n`)
        }
        socket.write(`${tag} OK FETCH completed\r\n`)
        return
      }
      if (upper.startsWith('UID SEARCH ')) {
        const seqRangeMatch = upper.match(/^UID SEARCH (\d+):(\d+) SINCE\b.*$/)
        if (seqRangeMatch) {
          const lo = Number(seqRangeMatch[1])
          const hi = Number(seqRangeMatch[2])
          const uids = options.mails.slice(lo - 1, hi).map((m) => m.uid)
          socket.write(`* SEARCH${uids.length > 0 ? ' ' + uids.join(' ') : ''}\r\n`)
          socket.write(`${tag} OK UID SEARCH completed\r\n`)
          return
        }
        const uidRangeMatch = upper.match(/^UID SEARCH UID (\d+):(\d+|\*)(?:\s+SINCE\b.*)?$/)
        if (uidRangeMatch) {
          const start = parseInt(uidRangeMatch[1], 10)
          const end = uidRangeMatch[2] !== '*' ? parseInt(uidRangeMatch[2], 10) : Infinity
          const matched = options.mails
            .filter((m) => m.uid >= start && m.uid <= end)
            .map((m) => m.uid)
          const quirked =
            matched.length === 0 && end === Infinity && options.mails.length > 0
              ? [options.mails[options.mails.length - 1].uid]
              : matched
          socket.write(`* SEARCH${quirked.length > 0 ? ' ' + quirked.join(' ') : ''}\r\n`)
          socket.write(`${tag} OK UID SEARCH completed\r\n`)
          return
        }
        const uids = options.mails.map((m) => m.uid)
        const out = uids.length > 0 ? [...uids.slice().reverse(), uids[0]] : []
        socket.write(`* SEARCH${out.length > 0 ? ' ' + out.join(' ') : ''}\r\n`)
        socket.write(`${tag} OK UID SEARCH completed\r\n`)
        return
      }
      if (upper.startsWith('UID FETCH ')) {
        const fetchMatch = rest.match(/^UID FETCH ([0-9,]+) \((.+)\)$/i)
        if (!fetchMatch) {
          socket.write(`${tag} BAD Malformed FETCH\r\n`)
          return
        }
        const wantedUids = fetchMatch[1].split(',').map((n) => parseInt(n, 10))
        const attrsText = fetchMatch[2].toUpperCase()

        if (attrsText === 'UID FLAGS') {
          wantedUids.forEach((uid, idx) => {
            const rec = options.mails.find((m) => m.uid === uid)
            if (!rec) return
            const flags = (rec.flags ?? []).join(' ')
            socket.write(`* ${idx + 1} FETCH (UID ${uid} FLAGS (${flags}))\r\n`)
          })
          socket.write(`${tag} OK UID FETCH completed\r\n`)
          return
        }

        const isSummary = attrsText.includes('BODYSTRUCTURE')
        const isHeaderOnly = attrsText.includes('HEADER.FIELDS')

        wantedUids.forEach((uid, idx) => {
          const rec = options.mails.find((m) => m.uid === uid)
          if (!rec) return
          if (isSummary && options.emitFlagUpdateBeforeSummaryUid === uid) {
            socket.write(`* ${idx + 1} FETCH (UID ${uid} FLAGS (\\Recent))\r\n`)
          }
          let payload = rec.raw
          if (isHeaderOnly) {
            if (options.oversizedHeaderForUid === uid) {
              payload = Buffer.alloc(600 * 1024, 'H')
            } else {
              const sep = rec.raw.indexOf('\r\n\r\n')
              payload = sep >= 0 ? rec.raw.subarray(0, sep + 2) : rec.raw
            }
          }
          if (options.zeroLengthLiteralForUid === uid) {
            payload = Buffer.alloc(0)
          }
          const uidToken = options.skipUidInFetch ? '' : `UID ${uid} `
          if (isSummary) {
            const date = rec.internalDate ?? '15-Dec-2026 09:00:00 +0000'
            const structure =
              rec.bodyStructure ??
              '("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 10 1 NIL NIL NIL)'
            socket.write(
              `* ${idx + 1} FETCH (${uidToken}INTERNALDATE "${date}" RFC822.SIZE ${rec.raw.length} BODYSTRUCTURE ${structure} BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)] {${payload.length}}\r\n`
            )
            socket.write(payload)
            socket.write(')\r\n')
            return
          }
          const section = isHeaderOnly
            ? 'BODY[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)]'
            : options.partialBodyOnlyForUid === uid
              ? 'BODY[]<15>'
              : 'BODY[]'
          socket.write(`* ${idx + 1} FETCH (${uidToken}${section} {${payload.length}}\r\n`)
          socket.write(payload)
          socket.write(')\r\n')
        })
        socket.write(`${tag} OK UID FETCH completed\r\n`)
        return
      }
      if (upper === 'IDLE') {
        inIdle = true
        idleTag = tag
        if (options.existsBeforeIdleContinue !== undefined) {
          socket.write(`* ${options.existsBeforeIdleContinue} EXISTS\r\n`)
        }
        if (options.delayIdleContinueMs !== undefined) {
          const t = setTimeout(() => {
            if (!socket.destroyed) socket.write('+ idling\r\n')
          }, options.delayIdleContinueMs)
          socket.on('close', () => clearTimeout(t))
          return
        }
        socket.write('+ idling\r\n')
        if (options.triggerIdleAfterMs !== undefined) {
          idleTimer = setTimeout(() => {
            if (inIdle && !socket.destroyed) {
              socket.write(`* ${options.mails.length + 1} EXISTS\r\n`)
            }
          }, options.triggerIdleAfterMs)
        }
        return
      }
      if (upper === 'LOGOUT') {
        socket.write('* BYE Logging out\r\n')
        socket.write(`${tag} OK LOGOUT completed\r\n`)
        socket.end()
        return
      }
      socket.write(`${tag} BAD Unknown command\r\n`)
    }

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk])
      while (true) {
        const idx = rx.indexOf('\r\n')
        if (idx < 0) break
        const line = rx.subarray(0, idx).toString('utf8')
        rx = rx.subarray(idx + 2)
        handleLine(line)
      }
    })
  })

  return new Promise<{
    port: number
    receivedCommands: string[]
    close: () => Promise<void>
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({
        port: addr.port,
        receivedCommands,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy()
            server.close(() => done())
          })
      })
    })
  })
}

test('encodes modified UTF-7 names and validates IMAP dates including leap years and max overflow', () => {
  assert.equal(encodeModifiedUtf7('INBOX'), 'INBOX')
  assert.equal(encodeModifiedUtf7('A&B'), 'A&-B')
  assert.equal(encodeModifiedUtf7('告警通知'), '&VEqLZpAad+U-')
  assert.throws(() => encodeModifiedUtf7('BAD\r\nNAME'), ImapError)

  assert.equal(formatImapDate('2026-12-01'), '1-Dec-2026')
  assert.equal(formatImapDate('2024-02-29'), '29-Feb-2024')
  assert.equal(nextCalendarDate('2026-12-31'), '2027-01-01')
  assert.equal(nextCalendarDate('2024-02-28'), '2024-02-29')
  assert.throws(() => nextCalendarDate('9999-12-31'), ImapError)
  assert.throws(() => formatImapDate('2026-02-29'), ImapError)
  assert.throws(() => formatImapDate('2026-13-01'), ImapError)
  assert.throws(() => formatImapDate('1-Dec-2026'), ImapError)
})

test('ImapClient uses sequence FETCH on sparse mailbox, deduplicates summaries, and handles IDLE pre-continuation EXISTS', async () => {
  const mail42 = Buffer.from(
    [
      'Message-ID: <42@example.invalid>',
      'From: "Notifier" <notify@example.com>',
      `Subject: =?UTF-8?B?${Buffer.from('合成通知', 'utf8').toString('base64')}?= REF-77`,
      'Date: Mon, 15 Dec 2026 11:00:00 +0800',
      'Content-Type: text/plain; charset=utf-8',
      '',
      '合成正文内容'
    ].join('\r\n'),
    'utf8'
  )

  const server = await startMockImapServer({
    mails: [
      {
        uid: 42,
        raw: mail42,
        flags: [],
        bodyStructure:
          '("APPLICATION" "PDF" ("NAME" "sample.pdf") NIL NIL "BASE64" 512 NIL ("ATTACHMENT" ("FILENAME" "sample.pdf")) NIL NIL)'
      }
    ],
    uidNextOverride: 1_000_001,
    emitFlagUpdateBeforeSummaryUid: 42,
    existsBeforeIdleContinue: 44
  })

  const client = new ImapClient({ host: '127.0.0.1', port: server.port, tlsMode: 'plain' })

  try {
    await client.connect()
    await client.login('user@example.com', 'p@ss"w\\ord', true)
    assert.equal(client.supportsIdle, true)
    assert.ok(
      server.receivedCommands.some((c) =>
        c.includes(`ID ("name" "${PLUGIN_ID}" "version" "${PLUGIN_VERSION}"`)
      )
    )

    const ex = await client.examine('INBOX')
    assert.equal(ex.exists, 1)
    assert.equal(ex.uidNext, 1_000_001)

    const latest = await client.searchLatestUids(5, ex.exists, ex.uidNext)
    assert.deepEqual(latest, [42])
    assert.ok(server.receivedCommands.some((c) => c.endsWith('FETCH 1:1 (UID)')))

    const ranged = await client.searchUidsSince(
      { since: '2026-12-01', before: '2027-01-01' },
      { exists: ex.exists, maxWindows: 12, budgetMs: 5000 }
    )
    assert.deepEqual(ranged, [42])
    const dateSearchCount = server.receivedCommands.filter((c) => c.includes('UID SEARCH')).length
    assert.equal(dateSearchCount, 1)

    const summaries = await client.fetchSummaries([42])
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].subject, '合成通知 REF-77')
    assert.equal(summaries[0].parts[0].filename, 'sample.pdf')

    const full = await client.fetchFullMessage(42)
    assert.ok(full)
    assert.equal(full.plainText, '合成正文内容')

    const ac = new AbortController()
    assert.equal(await client.idle(ac.signal, 2000), 'new_mail')

    await client.close()
  } finally {
    client.destroy()
    await server.close()
  }
})

test('ImapClient verifies UIDVALIDITY and final \\Seen state in markAsSeen', async () => {
  const mail = Buffer.from('Subject: Test\r\n\r\nHello', 'utf8')
  const writableServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }],
    uidValidity: 777
  })
  const roServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }],
    readOnlySelect: true
  })
  const noStoreServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }],
    rejectStore: true
  })
  const silentDropServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }],
    silentDropStore: true
  })

  const c1 = new ImapClient({ host: '127.0.0.1', port: writableServer.port, tlsMode: 'plain' })
  const c2 = new ImapClient({ host: '127.0.0.1', port: roServer.port, tlsMode: 'plain' })
  const c3 = new ImapClient({ host: '127.0.0.1', port: noStoreServer.port, tlsMode: 'plain' })
  const c4 = new ImapClient({ host: '127.0.0.1', port: silentDropServer.port, tlsMode: 'plain' })

  try {
    await c1.connect()
    await c1.login('user@example.com', 'pass', false)
    assert.equal((await c1.markAsSeen('INBOX', 5, 999)).marked, false)
    assert.deepEqual(await c1.markAsSeen('INBOX', 5, 777), { marked: true })

    await c2.connect()
    await c2.login('user@example.com', 'pass', false)
    assert.equal((await c2.markAsSeen('INBOX', 5, 777)).marked, false)

    await c3.connect()
    await c3.login('user@example.com', 'pass', false)
    assert.equal((await c3.markAsSeen('INBOX', 5, 777)).marked, false)

    await c4.connect()
    await c4.login('user@example.com', 'pass', false)
    assert.equal((await c4.markAsSeen('INBOX', 5, 777)).marked, false)
  } finally {
    c1.destroy()
    c2.destroy()
    c3.destroy()
    c4.destroy()
    await writableServer.close()
    await roServer.close()
    await noStoreServer.close()
    await silentDropServer.close()
  }
})

test('ImapClient prioritizes structured auth codes, enforces command frame limit, and rejects invalid inputs', async () => {
  const staleIdleServer = await startMockImapServer({
    mails: [],
    capabilities: ['IMAP4rev1', 'IDLE'],
    postLoginCapabilities: ['IMAP4rev1']
  })
  const authWithRetryTextServer = await startMockImapServer({
    mails: [],
    loginErrorLine: 'NO [AUTHENTICATIONFAILED] Invalid credentials. Try again.'
  })
  const tempLoginServer = await startMockImapServer({
    mails: [],
    loginErrorLine: 'NO [UNAVAILABLE] Temporary mailbox maintenance'
  })
  const partialServer = await startMockImapServer({
    mails: [{ uid: 12, raw: Buffer.from('Subject: Partial\r\n\r\nBody', 'utf8') }],
    partialBodyOnlyForUid: 12
  })
  const hugeHeaderServer = await startMockImapServer({
    mails: [{ uid: 13, raw: Buffer.from('Subject: Huge\r\n\r\nBody', 'utf8') }],
    oversizedHeaderForUid: 13
  })
  const floodServer = await startMockImapServer({
    mails: [],
    floodUntaggedFramesOnCapability: MAX_COMMAND_FRAMES + 10
  })

  const c1 = new ImapClient({ host: '127.0.0.1', port: staleIdleServer.port, tlsMode: 'plain' })
  const c2 = new ImapClient({ host: '127.0.0.1', port: authWithRetryTextServer.port, tlsMode: 'plain' })
  const c3 = new ImapClient({ host: '127.0.0.1', port: tempLoginServer.port, tlsMode: 'plain' })
  const c4 = new ImapClient({ host: '127.0.0.1', port: partialServer.port, tlsMode: 'plain' })
  const c5 = new ImapClient({ host: '127.0.0.1', port: hugeHeaderServer.port, tlsMode: 'plain' })
  const c6 = new ImapClient({ host: '127.0.0.1', port: floodServer.port, tlsMode: 'plain' })

  try {
    await c1.connect()
    assert.equal(c1.supportsIdle, true)
    await c1.login('user@example.com', 'pass', false)
    assert.equal(c1.supportsIdle, false)

    await assert.rejects(
      () => c1.searchUidsSince({ since: '2026-12-10', before: '2026-12-10' }),
      ImapError
    )
    await assert.rejects(() => c1.fetchFullMessage(0), ImapError)
    await assert.rejects(() => c1.markAsSeen('INBOX', -1, 777), ImapError)

    await c2.connect()
    await assert.rejects(
      () => c2.login('user@example.com', 'wrong-secret-pwd', false),
      (err: unknown) => {
        assert.ok(err instanceof ImapError)
        assert.equal(err.code, 'auth_failed')
        assert.equal(err.message.includes('wrong-secret-pwd'), false)
        return true
      }
    )

    await c3.connect()
    await assert.rejects(
      () => c3.login('user@example.com', 'pass', false),
      (err: unknown) => err instanceof ImapError && err.code === 'command_rejected'
    )

    await c4.connect()
    await c4.login('user@example.com', 'pass', false)
    assert.equal(await c4.fetchFullMessage(12), null)

    await c5.connect()
    await c5.login('user@example.com', 'pass', false)
    await assert.rejects(
      () => c5.fetchHeaders([13]),
      (err: unknown) => err instanceof ImapError && err.code === 'protocol_limit'
    )

    await c6.connect()
    await assert.rejects(
      () => c6.login('user@example.com', 'pass', false),
      (err: unknown) => err instanceof ImapError && err.code === 'protocol_limit'
    )
  } finally {
    c1.destroy()
    c2.destroy()
    c3.destroy()
    c4.destroy()
    c5.destroy()
    c6.destroy()
    await staleIdleServer.close()
    await authWithRetryTextServer.close()
    await tempLoginServer.close()
    await partialServer.close()
    await hugeHeaderServer.close()
    await floodServer.close()
  }
})

test('ImapClient guards host/tlsMode, aborts greeting and active/pre-continuation IDLE, and enforces size limit', async () => {
  const urlHost = new ImapClient({
    host: 'imaps://u:secret@imap.example.invalid',
    port: 993,
    tlsMode: 'tls'
  })
  const unknownTls = new ImapClient({
    host: 'imap.example.invalid',
    port: 993,
    tlsMode: ['tls'] as unknown as 'tls'
  })
  const plainRemote = new ImapClient({ host: 'imap.example.invalid', port: 143, tlsMode: 'plain' })
  const slowGreetingServer = await startMockImapServer({ mails: [], delayGreetingMs: 2_000 })
  const largeServer = await startMockImapServer({
    mails: [{ uid: 7, raw: Buffer.alloc(4096, 'A') }]
  })
  const delayedIdleServer = await startMockImapServer({
    mails: [],
    delayIdleContinueMs: 2_000
  })
  const normalIdleServer = await startMockImapServer({ mails: [] })

  const cGreeting = new ImapClient({
    host: '127.0.0.1',
    port: slowGreetingServer.port,
    tlsMode: 'plain'
  })
  const cLarge = new ImapClient({
    host: '127.0.0.1',
    port: largeServer.port,
    tlsMode: 'plain',
    maxMessageBytes: 1024
  })
  const cPreIdle = new ImapClient({
    host: '127.0.0.1',
    port: delayedIdleServer.port,
    tlsMode: 'plain'
  })
  const cActiveIdle = new ImapClient({
    host: '127.0.0.1',
    port: normalIdleServer.port,
    tlsMode: 'plain'
  })

  try {
    await assert.rejects(() => urlHost.connect(), /Invalid IMAP host/)
    await assert.rejects(() => unknownTls.connect(), /Unsupported IMAP TLS mode/)
    await assert.rejects(() => plainRemote.connect(), /Plaintext IMAP is prohibited/)

    const gAbort = new AbortController()
    setTimeout(() => gAbort.abort(), 30)
    await assert.rejects(() => cGreeting.connect(gAbort.signal), /aborted/)

    await cLarge.connect()
    await cLarge.login('user@example.com', 'pass', false)
    await assert.rejects(() => cLarge.fetchFullMessage(7), ImapMessageTooLargeError)

    await cPreIdle.connect()
    await cPreIdle.login('user@example.com', 'pass', false)
    const preAbort = new AbortController()
    setTimeout(() => preAbort.abort(), 30)
    assert.equal(await cPreIdle.idle(preAbort.signal, 5000), 'aborted')

    await cActiveIdle.connect()
    await cActiveIdle.login('user@example.com', 'pass', false)
    const activeAbort = new AbortController()
    setTimeout(() => activeAbort.abort(), 30)
    assert.equal(await cActiveIdle.idle(activeAbort.signal, 5000), 'aborted')
  } finally {
    urlHost.destroy()
    unknownTls.destroy()
    plainRemote.destroy()
    cGreeting.destroy()
    cLarge.destroy()
    cPreIdle.destroy()
    cActiveIdle.destroy()
    await slowGreetingServer.close()
    await largeServer.close()
    await delayedIdleServer.close()
    await normalIdleServer.close()
  }
})
