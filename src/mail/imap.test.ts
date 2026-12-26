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
  triggerIdleAfterMs?: number
  readOnlySelect?: boolean
  rejectStore?: boolean
  rejectLogin?: boolean
  skipUidInFetch?: boolean
  zeroLengthLiteralForUid?: number
  extraUnrequestedUid?: number
}) {
  const receivedCommands: string[] = []
  const sockets = new Set<net.Socket>()
  const caps = options.capabilities ?? ['IMAP4rev1', 'IDLE', 'ID']

  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let rx = Buffer.alloc(0)
    let inIdle = false
    let idleTag = ''
    let idleTimer: ReturnType<typeof setTimeout> | null = null

    socket.write(`* OK [CAPABILITY ${caps.join(' ')}] Mock IMAP Ready\r\n`)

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
        if (options.rejectLogin) {
          socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
        } else {
          socket.write(`${tag} OK [CAPABILITY ${caps.join(' ')}] Logged in\r\n`)
        }
        return
      }
      if (upper === 'CAPABILITY') {
        socket.write(`* CAPABILITY ${caps.join(' ')}\r\n`)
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
        socket.write(`* ${options.mails.length} EXISTS\r\n`)
        socket.write('* OK [UIDVALIDITY 777] UIDs valid\r\n')
        socket.write(`* OK [UIDNEXT ${highest + 1}] Predicted next UID\r\n`)
        socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        return
      }
      if (upper.startsWith('SELECT ')) {
        socket.write(`* ${options.mails.length} EXISTS\r\n`)
        socket.write('* OK [UIDVALIDITY 777] UIDs valid\r\n')
        if (options.readOnlySelect) {
          socket.write(`${tag} OK [READ-ONLY] SELECT completed\r\n`)
        } else {
          socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`)
        }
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
        const target = options.mails.find((m) => m.uid === uid)
        if (target) {
          target.flags = Array.from(new Set([...(target.flags ?? []), '\\Seen']))
        }
        socket.write(`${tag} OK UID STORE completed\r\n`)
        return
      }
      if (upper.startsWith('UID SEARCH UID ')) {
        const rangeMatch = upper.match(/UID SEARCH UID (\d+):\*$/)
        const start = rangeMatch ? parseInt(rangeMatch[1], 10) : 1
        const matched = options.mails.filter((m) => m.uid >= start).map((m) => m.uid)
        const quirked =
          matched.length === 0 && options.mails.length > 0
            ? [options.mails[options.mails.length - 1].uid]
            : matched
        socket.write(`* SEARCH${quirked.length > 0 ? ' ' + quirked.join(' ') : ''}\r\n`)
        socket.write(`${tag} OK UID SEARCH completed\r\n`)
        return
      }
      if (upper.startsWith('UID SEARCH SINCE ')) {
        const uids = options.mails.map((m) => m.uid)
        // Return duplicated & unsorted UIDs to verify client normalization.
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

        if (options.extraUnrequestedUid) {
          const dummy = Buffer.from('extra', 'utf8')
          socket.write(
            `* 99 FETCH (UID ${options.extraUnrequestedUid} BODY[] {${dummy.length}}\r\n`
          )
          socket.write(dummy)
          socket.write(')\r\n')
        }

        wantedUids.forEach((uid, idx) => {
          const rec = options.mails.find((m) => m.uid === uid)
          if (!rec) return
          let payload = rec.raw
          if (isHeaderOnly) {
            const sep = rec.raw.indexOf('\r\n\r\n')
            payload = sep >= 0 ? rec.raw.subarray(0, sep + 2) : rec.raw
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

test('encodes modified UTF-7 names and validates IMAP dates including leap years', () => {
  assert.equal(encodeModifiedUtf7('INBOX'), 'INBOX')
  assert.equal(encodeModifiedUtf7('A&B'), 'A&-B')
  assert.equal(encodeModifiedUtf7('告警通知'), '&VEqLZpAad+U-')
  assert.throws(() => encodeModifiedUtf7('BAD\r\nNAME'), ImapError)

  assert.equal(formatImapDate('2026-12-01'), '1-Dec-2026')
  assert.equal(formatImapDate('2024-02-29'), '29-Feb-2024')
  assert.equal(nextCalendarDate('2026-12-31'), '2027-01-01')
  assert.equal(nextCalendarDate('2024-02-28'), '2024-02-29')
  assert.throws(() => formatImapDate('2026-02-29'), ImapError)
  assert.throws(() => formatImapDate('2026-13-01'), ImapError)
  assert.throws(() => formatImapDate('1-Dec-2026'), ImapError)
})

test('ImapClient handles LOGIN with imap-router ID, EXAMINE, date search, summaries, flags, and IDLE', async () => {
  const mail100 = Buffer.from(
    [
      'Message-ID: <100@example.invalid>',
      'From: sender@example.invalid',
      'Subject: Old Mail',
      '',
      'Old body'
    ].join('\r\n'),
    'utf8'
  )
  const mail101 = Buffer.from(
    [
      'Message-ID: <101@example.invalid>',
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
        uid: 100,
        raw: mail100,
        flags: []
      },
      {
        uid: 101,
        raw: mail101,
        flags: [],
        bodyStructure:
          '("APPLICATION" "PDF" ("NAME" "sample.pdf") NIL NIL "BASE64" 512 NIL ("ATTACHMENT" ("FILENAME" "sample.pdf")) NIL NIL)'
      }
    ],
    triggerIdleAfterMs: 30
  })

  const client = new ImapClient({
    host: '127.0.0.1',
    port: server.port,
    tlsMode: 'plain'
  })

  try {
    await client.connect()
    await client.login('user@example.com', 'p@ss"w\\ord', true)
    assert.equal(client.supportsIdle, true)
    assert.equal(client.lastIdResult.status, 'ok')
    assert.ok(
      server.receivedCommands.some((c) =>
        c.includes(`ID ("name" "${PLUGIN_ID}" "version" "${PLUGIN_VERSION}"`)
      )
    )

    const ex = await client.examine('INBOX')
    assert.equal(ex.exists, 2)
    assert.equal(ex.uidValidity, 777)
    assert.equal(ex.uidNext, 102)

    assert.deepEqual(await client.searchUidsAfter(101), [])
    assert.deepEqual(await client.searchUidsAfter(100), [101])

    const ranged = await client.searchUidsSince({ since: '2026-12-01', before: '2027-01-01' })
    assert.deepEqual(ranged, [100, 101])
    assert.ok(server.receivedCommands.some((c) => c.includes('UID SEARCH SINCE 1-Dec-2026 BEFORE 1-Jan-2027')))

    const summaries = await client.fetchSummaries([101])
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].subject, '合成通知 REF-77')
    assert.equal(summaries[0].fromAddress, 'notify@example.com')
    assert.equal(summaries[0].structureStatus, 'available')
    assert.equal(summaries[0].parts[0].filename, 'sample.pdf')

    const full = await client.fetchFullMessage(101)
    assert.ok(full)
    assert.equal(full.plainText, '合成正文内容')

    const flags = await client.fetchFlags([101])
    assert.deepEqual(flags.get(101), [])

    const ac = new AbortController()
    const idleResult = await client.idle(ac.signal, 2000)
    assert.equal(idleResult, 'new_mail')

    await client.close()
  } finally {
    client.destroy()
    await server.close()
  }
})

test('ImapClient handles markAsSeen explicitly and degrades gracefully on read-only or NO responses', async () => {
  const mail = Buffer.from('Subject: Test\r\n\r\nHello', 'utf8')
  const writableServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }]
  })
  const roServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }],
    readOnlySelect: true
  })
  const noStoreServer = await startMockImapServer({
    mails: [{ uid: 5, raw: mail, flags: [] }],
    rejectStore: true
  })

  const c1 = new ImapClient({ host: '127.0.0.1', port: writableServer.port, tlsMode: 'plain' })
  const c2 = new ImapClient({ host: '127.0.0.1', port: roServer.port, tlsMode: 'plain' })
  const c3 = new ImapClient({ host: '127.0.0.1', port: noStoreServer.port, tlsMode: 'plain' })

  try {
    await c1.connect()
    await c1.login('user@example.com', 'pass', false)
    assert.deepEqual(await c1.markAsSeen('INBOX', 5), { marked: true })
    assert.deepEqual((await c1.fetchFlags([5])).get(5), ['\\Seen'])

    await c2.connect()
    await c2.login('user@example.com', 'pass', false)
    const roRes = await c2.markAsSeen('INBOX', 5)
    assert.equal(roRes.marked, false)
    assert.ok(roRes.error)

    await c3.connect()
    await c3.login('user@example.com', 'pass', false)
    const noRes = await c3.markAsSeen('INBOX', 5)
    assert.equal(noRes.marked, false)
    assert.ok(noRes.error?.includes('Store denied'))
  } finally {
    c1.destroy()
    c2.destroy()
    c3.destroy()
    await writableServer.close()
    await roServer.close()
    await noStoreServer.close()
  }
})

test('ImapClient distinguishes unsupported ID from fatal BYE, guards UID matching, and handles zero-length literal', async () => {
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

  const c1 = new ImapClient({ host: '127.0.0.1', port: unsupportedIdServer.port, tlsMode: 'plain' })
  const c2 = new ImapClient({ host: '127.0.0.1', port: dropIdServer.port, tlsMode: 'plain' })
  const c3 = new ImapClient({ host: '127.0.0.1', port: strictUidServer.port, tlsMode: 'plain' })

  try {
    await c1.connect()
    await c1.login('user@example.com', 'pass', true)
    assert.equal(c1.supportsIdle, false)
    assert.equal(c1.lastIdResult.status, 'unsupported')

    await c2.connect()
    await assert.rejects(() => c2.login('user@example.com', 'pass', true), /BYE/)

    await c3.connect()
    await c3.login('user@example.com', 'pass', false)
    assert.equal(await c3.fetchFullMessage(10), null)
  } finally {
    c1.destroy()
    c2.destroy()
    c3.destroy()
    await unsupportedIdServer.close()
    await dropIdServer.close()
    await strictUidServer.close()
  }
})

test('ImapClient enforces message size limit, auth error classification, non-loopback plain refusal, and IDLE abort', async () => {
  const largeMail = Buffer.alloc(4096, 'A')
  const server = await startMockImapServer({
    mails: [{ uid: 7, raw: largeMail }]
  })
  const authFailServer = await startMockImapServer({
    mails: [],
    rejectLogin: true
  })

  const plainRemote = new ImapClient({ host: 'imap.example.invalid', port: 143, tlsMode: 'plain' })
  const limited = new ImapClient({
    host: '127.0.0.1',
    port: server.port,
    tlsMode: 'plain',
    maxMessageBytes: 1024
  })
  const authClient = new ImapClient({ host: '127.0.0.1', port: authFailServer.port, tlsMode: 'plain' })

  try {
    await assert.rejects(() => plainRemote.connect(), /Plaintext IMAP is prohibited/)

    await authClient.connect()
    await assert.rejects(
      () => authClient.login('user@example.com', 'wrong-secret-pwd', false),
      (err: unknown) => {
        assert.ok(err instanceof ImapError)
        assert.equal(err.code, 'auth_failed')
        assert.equal(err.message.includes('wrong-secret-pwd'), false)
        return true
      }
    )

    await limited.connect()
    await limited.login('user@example.com', 'pass', false)
    await assert.rejects(() => limited.fetchFullMessage(7), ImapMessageTooLargeError)

    await assert.rejects(() => limited.searchUidsSince({ since: '2026-12-10', before: '2026-12-10' }), ImapError)
    await assert.rejects(() => limited.fetchFullMessage(0), ImapError)
    await assert.rejects(() => limited.markAsSeen('INBOX', -1), ImapError)

    const abortServer = await startMockImapServer({ mails: [] })
    const abortClient = new ImapClient({ host: '127.0.0.1', port: abortServer.port, tlsMode: 'plain' })
    try {
      await abortClient.connect()
      await abortClient.login('user@example.com', 'pass', false)
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 30)
      assert.equal(await abortClient.idle(ac.signal, 5000), 'aborted')
    } finally {
      abortClient.destroy()
      await abortServer.close()
    }
  } finally {
    plainRemote.destroy()
    limited.destroy()
    authClient.destroy()
    await server.close()
    await authFailServer.close()
  }
})
