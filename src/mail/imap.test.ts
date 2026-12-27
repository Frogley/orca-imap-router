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
import { Duplex } from 'node:stream'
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

const MONTH_INDEX: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11
}

function parseImapDayKey(rawDate: string | undefined): string | null {
  if (!rawDate) return null
  const match = rawDate.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})/)
  if (!match) return null
  const monthIdx = MONTH_INDEX[match[2].toUpperCase()]
  if (monthIdx === undefined) return null
  const day = Number(match[1])
  const year = Number(match[3])
  return `${String(year).padStart(4, '0')}-${String(monthIdx + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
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
  existsOverride?: number
  uidNextOverride?: number
  rejectStore?: boolean
  silentDropStore?: boolean
  loginErrorLine?: string
  skipUidInFetch?: boolean
  zeroLengthLiteralForUid?: number
  partialBodyOnlyForUid?: number
  delayIdleContinueMs?: number
  delaySearchMs?: number
  oversizedSearchResponse?: boolean
  expungeFirstOnSearch?: boolean
  oversizedHeaderForUid?: number
  emitFlagUpdateBeforeSummaryUid?: number
  floodUntaggedFramesOnCapability?: number
  delayGreetingMs?: number
  bindHost?: string
}) {
  const receivedCommands: string[] = []
  const sockets = new Set<net.Socket>()
  const greetingCaps = options.capabilities ?? ['IMAP4rev1', 'IDLE', 'ID']
  const authCaps = options.postLoginCapabilities ?? greetingCaps
  const uidValidity = options.uidValidity ?? 777
  const bindHost = options.bindHost ?? '127.0.0.1'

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
        const exists = options.existsOverride ?? options.mails.length
        const uidNext = options.uidNextOverride ?? highest + 1
        socket.write(`* ${exists} EXISTS\r\n`)
        socket.write(`* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`)
        socket.write(`* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n`)
        socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        return
      }
      if (upper.startsWith('SELECT ')) {
        const exists = options.existsOverride ?? options.mails.length
        socket.write(`* ${exists} EXISTS\r\n`)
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
      if (upper.startsWith('UID SEARCH UID ')) {
        const rangeMatch = upper.match(/^UID SEARCH UID (\d+):(\d+|\*)$/)
        const start = rangeMatch ? parseInt(rangeMatch[1], 10) : 1
        const end = rangeMatch && rangeMatch[2] !== '*' ? parseInt(rangeMatch[2], 10) : Infinity
        const matched = options.mails
          .filter((m) => m.uid >= start && m.uid <= end)
          .map((m) => m.uid)
        // Simulate RFC 3501 N:* wraparound returning highest UID when start > highest.
        const quirked =
          matched.length === 0 && end === Infinity && options.mails.length > 0
            ? [options.mails[options.mails.length - 1].uid]
            : matched
        socket.write(`* SEARCH${quirked.length > 0 ? ' ' + quirked.join(' ') : ''}\r\n`)
        socket.write(`${tag} OK UID SEARCH completed\r\n`)
        return
      }
      if (upper.startsWith('UID SEARCH SINCE ')) {
        const respond = () => {
          if (socket.destroyed) return
          if (options.oversizedSearchResponse) {
            const hugeList = Array.from({ length: 50_000 }, (_, i) => i + 1).join(' ')
            socket.write(`* SEARCH ${hugeList}\r\n`)
            socket.write(`${tag} OK UID SEARCH completed\r\n`)
            return
          }
          if (options.expungeFirstOnSearch && options.mails.length > 0) {
            options.mails.shift()
            socket.write('* 1 EXPUNGE\r\n')
          }
          const sinceMatch = rest.match(/\bSINCE\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i)
          const beforeMatch = rest.match(/\bBEFORE\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i)
          const sinceKey = parseImapDayKey(sinceMatch?.[1])
          const beforeKey = parseImapDayKey(beforeMatch?.[1])
          const matched = options.mails
            .filter((mail) => {
              const mailDay = parseImapDayKey(mail.internalDate ?? '15-Dec-2026 09:00:00 +0000')
              if (!mailDay) return false
              if (sinceKey && mailDay < sinceKey) return false
              if (beforeKey && mailDay >= beforeKey) return false
              return true
            })
            .map((m) => m.uid)
          const out = matched.length > 0 ? [...matched.slice().reverse(), matched[0]] : []
          socket.write(`* SEARCH${out.length > 0 ? ' ' + out.join(' ') : ''}\r\n`)
          socket.write(`${tag} OK UID SEARCH completed\r\n`)
        }
        if (options.delaySearchMs !== undefined) {
          const st = setTimeout(respond, options.delaySearchMs)
          socket.on('close', () => clearTimeout(st))
        } else {
          respond()
        }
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
    server.listen(0, bindHost, () => {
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

test('ImapClient handles N:* wraparound, read-only FLAGS preservation, sequence FETCH, summaries dedup, and IDLE pre-continuation EXISTS', async () => {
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
        internalDate: '15-Dec-2026 09:00:00 +0000',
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

    // Guard against RFC 3501 N:* wraparound returning UID 42 when searching after 42.
    assert.deepEqual(await client.searchUidsAfter(42), [])
    assert.deepEqual(await client.searchUidsAfter(41), [42])

    const latest = await client.searchLatestUids(5, ex.exists, ex.uidNext)
    assert.deepEqual(latest, [42])
    assert.ok(server.receivedCommands.some((c) => c.endsWith('FETCH 1:1 (UID)')))

    const summaries = await client.fetchSummaries([42])
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].subject, '合成通知 REF-77')
    assert.equal(summaries[0].parts[0].filename, 'sample.pdf')

    const full = await client.fetchFullMessage(42)
    assert.ok(full)
    assert.equal(full.plainText, '合成正文内容')
    assert.deepEqual((await client.fetchFlags([42])).get(42), [])

    const ac = new AbortController()
    assert.equal(await client.idle(ac.signal, 2000), 'new_mail')

    await client.close()
  } finally {
    client.destroy()
    await server.close()
  }
})

test('ImapClient runs single stable UID SEARCH SINCE across 50,000-message mailbox, concurrent EXPUNGE, timeout budget, and line limits', async () => {
  const mkMail = (uid: number, internalDate: string): MockMailRecord => ({
    uid,
    raw: Buffer.from(`Subject: Mail ${uid}\r\n\r\nBody ${uid}`, 'utf8'),
    internalDate
  })

  const largeServer = await startMockImapServer({
    mails: [
      mkMail(10, '10-Nov-2026 09:00:00 +0000'),
      mkMail(20, '05-Dec-2026 09:00:00 +0000'),
      mkMail(30, '20-Dec-2026 09:00:00 +0000'),
      mkMail(40, '02-Jan-2027 09:00:00 +0000')
    ],
    existsOverride: 50_000,
    uidNextOverride: 1_000_001
  })
  const expungeServer = await startMockImapServer({
    mails: [
      mkMail(1, '01-Dec-2026 09:00:00 +0000'),
      mkMail(2001, '10-Dec-2026 09:00:00 +0000')
    ],
    expungeFirstOnSearch: true
  })
  const slowSearchServer = await startMockImapServer({
    mails: [mkMail(1, '10-Dec-2026 09:00:00 +0000')],
    delaySearchMs: 500
  })
  const oversizedSearchServer = await startMockImapServer({
    mails: [],
    existsOverride: 50_000,
    oversizedSearchResponse: true
  })

  const cLarge = new ImapClient({ host: '127.0.0.1', port: largeServer.port, tlsMode: 'plain' })
  const cExpunge = new ImapClient({ host: '127.0.0.1', port: expungeServer.port, tlsMode: 'plain' })
  const cSlow = new ImapClient({ host: '127.0.0.1', port: slowSearchServer.port, tlsMode: 'plain' })
  const cHuge = new ImapClient({ host: '127.0.0.1', port: oversizedSearchServer.port, tlsMode: 'plain' })

  try {
    await cLarge.connect()
    await cLarge.login('user@example.com', 'pass', false)
    const matched = await cLarge.searchUidsSince(
      { since: '2026-12-01', before: '2027-01-01' },
      { exists: 50_000, budgetMs: 5000 }
    )
    assert.deepEqual(matched, [20, 30])
    const searchCmds = largeServer.receivedCommands.filter((c) => c.includes('UID SEARCH'))
    assert.equal(searchCmds.length, 1)
    assert.ok(searchCmds[0].includes('UID SEARCH SINCE 1-Dec-2026 BEFORE 1-Jan-2027'))

    assert.deepEqual(
      await cLarge.searchUidsSince(
        { since: '2028-01-01', before: '2028-02-01' },
        { exists: 50_000, budgetMs: 5000 }
      ),
      []
    )

    await cExpunge.connect()
    await cExpunge.login('user@example.com', 'pass', false)
    assert.deepEqual(
      await cExpunge.searchUidsSince(
        { since: '2026-12-01', before: '2027-01-01' },
        { exists: 2, budgetMs: 5000 }
      ),
      [2001]
    )

    await cSlow.connect()
    await cSlow.login('user@example.com', 'pass', false)
    const started = Date.now()
    await assert.rejects(
      () =>
        cSlow.searchUidsSince(
          { since: '2026-12-01' },
          { exists: 1, budgetMs: 80 }
        ),
      (err: unknown) => err instanceof ImapError && err.code === 'timeout'
    )
    assert.ok(Date.now() - started < 450)

    await cHuge.connect()
    await cHuge.login('user@example.com', 'pass', false)
    await assert.rejects(
      () =>
        cHuge.searchUidsSince(
          { since: '2020-01-01' },
          { exists: 50_000, budgetMs: 5000 }
        ),
      (err: unknown) => err instanceof ImapError && err.code === 'protocol_limit'
    )
  } finally {
    cLarge.destroy()
    cExpunge.destroy()
    cSlow.destroy()
    cHuge.destroy()
    await largeServer.close()
    await expungeServer.close()
    await slowSearchServer.close()
    await oversizedSearchServer.close()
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

test('ImapClient handles ID rejection/BYE, missing UID, zero-length literal, structured auth codes, and frame limits', async () => {
  const staleIdleServer = await startMockImapServer({
    mails: [],
    capabilities: ['IMAP4rev1', 'IDLE'],
    postLoginCapabilities: ['IMAP4rev1']
  })
  const unsupportedIdServer = await startMockImapServer({
    mails: [],
    rejectId: true,
    capabilities: ['IMAP4rev1']
  })
  const dropIdServer = await startMockImapServer({
    mails: [],
    dropDuringId: true
  })
  const strictUidServer = await startMockImapServer({
    mails: [{ uid: 10, raw: Buffer.from('Subject: Ok\r\n\r\nBody', 'utf8') }],
    skipUidInFetch: true,
    zeroLengthLiteralForUid: 10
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

  const clients = [
    new ImapClient({ host: '127.0.0.1', port: staleIdleServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: unsupportedIdServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: dropIdServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: strictUidServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: authWithRetryTextServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: tempLoginServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: partialServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: hugeHeaderServer.port, tlsMode: 'plain' }),
    new ImapClient({ host: '127.0.0.1', port: floodServer.port, tlsMode: 'plain' })
  ]

  try {
    await clients[0].connect()
    assert.equal(clients[0].supportsIdle, true)
    await clients[0].login('user@example.com', 'pass', false)
    assert.equal(clients[0].supportsIdle, false)
    await assert.rejects(
      () => clients[0].searchUidsSince({ since: '2026-12-10', before: '2026-12-10' }),
      ImapError
    )
    await assert.rejects(() => clients[0].fetchFullMessage(0), ImapError)
    await assert.rejects(() => clients[0].markAsSeen('INBOX', -1, 777), ImapError)

    await clients[1].connect()
    await clients[1].login('user@example.com', 'pass', true)
    assert.equal(clients[1].lastIdResult.status, 'unsupported')

    await clients[2].connect()
    await assert.rejects(() => clients[2].login('user@example.com', 'pass', true), /BYE/)

    await clients[3].connect()
    await clients[3].login('user@example.com', 'pass', false)
    assert.equal(await clients[3].fetchFullMessage(10), null)

    await clients[4].connect()
    await assert.rejects(
      () => clients[4].login('user@example.com', 'wrong-secret-pwd', false),
      (err: unknown) => {
        assert.ok(err instanceof ImapError)
        assert.equal(err.code, 'auth_failed')
        assert.equal(err.message.includes('wrong-secret-pwd'), false)
        return true
      }
    )

    await clients[5].connect()
    await assert.rejects(
      () => clients[5].login('user@example.com', 'pass', false),
      (err: unknown) => err instanceof ImapError && err.code === 'command_rejected'
    )

    await clients[6].connect()
    await clients[6].login('user@example.com', 'pass', false)
    assert.equal(await clients[6].fetchFullMessage(12), null)

    await clients[7].connect()
    await clients[7].login('user@example.com', 'pass', false)
    await assert.rejects(
      () => clients[7].fetchHeaders([13]),
      (err: unknown) => err instanceof ImapError && err.code === 'protocol_limit'
    )

    await clients[8].connect()
    await assert.rejects(
      () => clients[8].login('user@example.com', 'pass', false),
      (err: unknown) => err instanceof ImapError && err.code === 'protocol_limit'
    )
  } finally {
    for (const c of clients) c.destroy()
    await staleIdleServer.close()
    await unsupportedIdServer.close()
    await dropIdServer.close()
    await strictUidServer.close()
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

test('ImapClient enforces per-call maxBytes override in fetchFullMessage and rejects non-plain transportFactory', async () => {
  const server = await startMockImapServer({
    mails: [{ uid: 21, raw: Buffer.alloc(2048, 'B') }]
  })
  const client = new ImapClient({
    host: '127.0.0.1',
    port: server.port,
    tlsMode: 'plain',
    maxMessageBytes: 8192
  })
  const badTlsFactory = new ImapClient({
    host: '127.0.0.1',
    port: 993,
    tlsMode: 'tls',
    transportFactory: async () => {
      throw new Error('should not be called')
    }
  })
  try {
    await assert.rejects(() => badTlsFactory.connect(), /only permitted with tlsMode "plain"/)
    await client.connect()
    await client.login('user@example.com', 'pass', false)
    await assert.rejects(() => client.fetchFullMessage(21, { maxBytes: 512 }), ImapMessageTooLargeError)
  } finally {
    client.destroy()
    badTlsFactory.destroy()
    await server.close()
  }
})

test('ImapClient throws connection_closed deterministically on remote close and half-open read EOF', async () => {
  const server = await startMockImapServer({ mails: [] })
  const closedClient = new ImapClient({
    host: '127.0.0.1',
    port: server.port,
    tlsMode: 'plain'
  })
  try {
    await closedClient.connect()
    await closedClient.login('user@example.com', 'pass', false)
    await server.close()
    // Ensure client processes close event without a flaky fixed timeout race.
    await assert.rejects(
      async () => {
        for (let i = 0; i < 20; i += 1) {
          await closedClient.examine('INBOX')
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      },
      (err: unknown) => err instanceof ImapError && err.code === 'connection_closed'
    )
  } finally {
    closedClient.destroy()
    await server.close().catch(() => {})
  }

  // Case 1: peer sends read EOF before EXAMINE -> fails immediately without writing EXAMINE.
  const writtenBeforeEof: string[] = []
  let sock1!: Duplex
  const clientBeforeEof = new ImapClient({
    host: '127.0.0.1',
    port: 143,
    tlsMode: 'plain',
    commandTimeoutMs: 5_000,
    transportFactory: async () => {
      sock1 = new Duplex({
        allowHalfOpen: true,
        read() {},
        write(chunk, _enc, cb) {
          const text = chunk.toString('utf8')
          writtenBeforeEof.push(text)
          if (text.includes('LOGIN')) {
            sock1.push(Buffer.from('A0001 OK LOGIN completed\r\n'))
          } else if (text.includes('CAPABILITY')) {
            sock1.push(Buffer.from('* CAPABILITY IMAP4rev1\r\nA0002 OK CAPABILITY completed\r\n'))
          }
          cb()
        }
      })
      queueMicrotask(() => sock1.push(Buffer.from('* OK Mock ready\r\n')))
      return sock1
    }
  })
  try {
    await clientBeforeEof.connect()
    await clientBeforeEof.login('user@example.com', 'pass', false)
    const ended = new Promise<void>((resolve) => sock1.once('end', resolve))
    sock1.push(null)
    await ended
    const beforeCount = writtenBeforeEof.length
    const started = Date.now()
    await assert.rejects(
      () => clientBeforeEof.examine('INBOX'),
      (err: unknown) => err instanceof ImapError && err.code === 'connection_closed'
    )
    assert.ok(Date.now() - started < 1_000)
    assert.equal(writtenBeforeEof.length, beforeCount)
  } finally {
    clientBeforeEof.destroy()
  }

  // Case 2: peer sends read EOF while EXAMINE awaits response -> rejects immediately, not after timeout.
  let sock2!: Duplex
  const clientDuringEof = new ImapClient({
    host: '127.0.0.1',
    port: 143,
    tlsMode: 'plain',
    commandTimeoutMs: 5_000,
    transportFactory: async () => {
      sock2 = new Duplex({
        allowHalfOpen: true,
        read() {},
        write(chunk, _enc, cb) {
          const text = chunk.toString('utf8')
          if (text.includes('LOGIN')) {
            sock2.push(Buffer.from('A0001 OK LOGIN completed\r\n'))
          } else if (text.includes('CAPABILITY')) {
            sock2.push(Buffer.from('* CAPABILITY IMAP4rev1\r\nA0002 OK CAPABILITY completed\r\n'))
          } else if (text.includes('EXAMINE')) {
            queueMicrotask(() => sock2.push(null))
          }
          cb()
        }
      })
      queueMicrotask(() => sock2.push(Buffer.from('* OK Mock ready\r\n')))
      return sock2
    }
  })
  try {
    await clientDuringEof.connect()
    await clientDuringEof.login('user@example.com', 'pass', false)
    const started = Date.now()
    await assert.rejects(
      () => clientDuringEof.examine('INBOX'),
      (err: unknown) => err instanceof ImapError && err.code === 'connection_closed'
    )
    assert.ok(Date.now() - started < 1_000)
  } finally {
    clientDuringEof.destroy()
  }
})
