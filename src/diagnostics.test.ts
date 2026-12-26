import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReadOnlyDiagnostic, type DiagnosticImapClientLike } from './diagnostics.ts'
import { ImapError } from './mail/imap.ts'
import type { ConnectionTestInput } from './types.ts'

function baseInput(): ConnectionTestInput {
  return {
    preset: '163',
    host: 'imap.163.com',
    port: 993,
    tlsMode: 'tls',
    username: 'user@example.com',
    password: 'super-secret-auth-code',
    folder: 'INBOX',
    sendImapId: true,
    previewLimit: 2
  }
}

function fakeDiagnosticClient(
  overrides: Partial<DiagnosticImapClientLike> & { markAsSeenCalls?: number } = {}
): DiagnosticImapClientLike {
  return {
    supportsIdle: false,
    lastIdResult: { attempted: true, status: 'ok', detail: null },
    async connect() {},
    async login() {},
    async examine(folder) {
      return { folder, exists: 2, uidValidity: 88, uidNext: 103 }
    },
    async searchUidsSince() {
      return [101, 102]
    },
    async searchUidsAfter() {
      return [101, 102]
    },
    async fetchSummaries(uids) {
      return uids.map((uid) => ({
        uid,
        messageId: `<${uid}@example.invalid>`,
        subject: `Subject ${uid}`,
        fromName: 'Sender',
        fromAddress: 'sender@example.invalid',
        headerDate: 'Mon, 15 Dec 2026 09:00:00 +0000',
        internalDate: '15-Dec-2026 09:00:00 +0000',
        sizeBytes: 1024,
        structureStatus: 'available',
        parts:
          uid === 102
            ? [
                {
                  partId: '1',
                  contentType: 'application/pdf',
                  disposition: 'attachment',
                  filename: 'doc.pdf',
                  sizeBytes: 500,
                  contentId: null
                }
              ]
            : []
      }))
    },
    async close() {},
    destroy() {},
    ...overrides
  }
}

test('runs read-only diagnostic and recommends polling honestly when IDLE is unsupported', async () => {
  const result = await runReadOnlyDiagnostic(baseInput(), {
    createClient: () => fakeDiagnosticClient({ supportsIdle: false }),
    now: () => Date.parse('2026-12-15T10:00:00Z')
  })

  assert.equal(result.ok, true)
  assert.equal(result.host, '(redacted)')
  assert.equal(result.port, 0)
  assert.equal(result.idleSupported, false)
  assert.equal(result.recommendedMode, 'poll')
  assert.equal(result.idHandshake.status, 'ok')
  assert.equal(result.exists, 2)
  assert.equal(result.previews.length, 2)
  assert.equal(result.previews[0].uid, 102)
  assert.equal(result.previews[0].attachmentCount, 1)
  const json = JSON.stringify(result)
  assert.equal(json.includes('super-secret-auth-code'), false)
  assert.equal(json.includes('imap.163.com'), false)
  assert.equal(json.includes('user@example.com'), false)
  assert.equal(json.includes('993'), false)
})

test('converts inclusive dateUntil to exclusive IMAP before date during diagnostic preview', async () => {
  let capturedRange: { since: string; before?: string } | null = null
  const result = await runReadOnlyDiagnostic(
    {
      ...baseInput(),
      dateSince: '2026-12-01',
      dateUntil: '2026-12-31'
    },
    {
      createClient: () =>
        fakeDiagnosticClient({
          supportsIdle: true,
          async searchUidsSince(range) {
            capturedRange = range
            return [101]
          }
        })
    }
  )

  assert.equal(result.ok, true)
  assert.equal(result.idleSupported, true)
  assert.equal(result.recommendedMode, 'idle')
  assert.deepEqual(capturedRange, { since: '2026-12-01', before: '2027-01-01' })
  assert.equal(result.dateRangeMatchCount, 1)
})

test('redacts auth and proxy secrets from diagnostic errors', async () => {
  const result = await runReadOnlyDiagnostic(
    {
      ...baseInput(),
      proxyUrl: 'socks5://alice:proxy-secret-xyz@127.0.0.1:1080'
    },
    {
      createClient: () =>
        fakeDiagnosticClient({
          async login() {
            throw new ImapError(
              'auth_failed',
              'LOGIN failed with super-secret-auth-code via socks5://alice:proxy-secret-xyz@127.0.0.1:1080'
            )
          }
        })
    }
  )

  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'auth_failed')
  assert.ok(result.error)
  const serialized = JSON.stringify(result)
  assert.equal(serialized.includes('super-secret-auth-code'), false)
  assert.equal(serialized.includes('proxy-secret-xyz'), false)
  assert.equal(serialized.includes('127.0.0.1'), false)
  assert.equal(serialized.includes('alice'), false)
  assert.equal(serialized.includes('imap.163.com'), false)
  assert.equal(serialized.includes('user@example.com'), false)
  assert.equal(serialized.includes('LOGIN failed'), false)
})

test('rejects invalid date ranges, unsupported tlsMode, and invalid proxy URLs without connecting', async () => {
  let created = 0
  const deps = {
    createClient: () => {
      created += 1
      return fakeDiagnosticClient()
    }
  }

  const badDate = await runReadOnlyDiagnostic(
    { ...baseInput(), dateSince: '2026-12-10', dateUntil: '2026-12-01' },
    deps
  )
  assert.equal(badDate.ok, false)
  assert.equal(badDate.errorCode, 'invalid_input')

  const badTls = await runReadOnlyDiagnostic(
    { ...baseInput(), tlsMode: 'plain' as 'tls' },
    deps
  )
  assert.equal(badTls.ok, false)
  assert.equal(badTls.errorCode, 'invalid_input')

  const badProxy = await runReadOnlyDiagnostic(
    { ...baseInput(), proxyUrl: 'ftp://127.0.0.1:21' },
    deps
  )
  assert.equal(badProxy.ok, false)
  assert.equal(badProxy.errorCode, 'invalid_input')
  assert.equal(created, 0)
})

test('reports fatal ID handshake failure and respects pre-aborted signal', async () => {
  const aborted = new AbortController()
  aborted.abort()
  let created = 0
  const cancelRes = await runReadOnlyDiagnostic(
    baseInput(),
    {
      createClient: () => {
        created += 1
        return fakeDiagnosticClient()
      }
    },
    aborted.signal
  )
  assert.equal(cancelRes.ok, false)
  assert.equal(cancelRes.errorCode, 'timeout')
  assert.equal(created, 0)

  const idFailRes = await runReadOnlyDiagnostic(baseInput(), {
    createClient: () =>
      fakeDiagnosticClient({
        lastIdResult: { attempted: true, status: 'failed', detail: 'BYE shutdown' },
        async login() {
          throw new ImapError('connection_closed', 'IMAP server sent BYE')
        }
      })
  })
  assert.equal(idFailRes.ok, false)
  assert.equal(idFailRes.errorCode, 'network_failed')
  assert.equal(idFailRes.idHandshake.status, 'failed')
  assert.equal(JSON.stringify(idFailRes).includes('BYE shutdown'), false)
})

test('never echoes schemeless proxy credentials, truncates huge preview fields, and prefers bounded search', async () => {
  const badProxy = await runReadOnlyDiagnostic({
    ...baseInput(),
    proxyUrl: 'u:synthetic-proxy-pass@proxy.example.invalid:99999'
  })
  assert.equal(badProxy.ok, false)
  assert.equal(badProxy.errorCode, 'invalid_input')
  assert.equal(JSON.stringify(badProxy).includes('synthetic-proxy-pass'), false)

  let usedLatest = false
  let unboundedAfterCalled = false
  const boundedRes = await runReadOnlyDiagnostic(baseInput(), {
    createClient: () =>
      fakeDiagnosticClient({
        async searchLatestUids(limit, exists, uidNext) {
          usedLatest = limit === 2 && exists === 2 && uidNext === 103
          return [102]
        },
        async searchUidsAfter() {
          unboundedAfterCalled = true
          return []
        },
        async fetchSummaries() {
          return [
            {
              uid: 102,
              messageId: '<102@example.invalid>',
              subject: 'S'.repeat(400),
              fromName: 'Sender',
              fromAddress: 'sender@example.invalid',
              headerDate: null,
              internalDate: null,
              sizeBytes: 100,
              structureStatus: 'available',
              parts: []
            }
          ]
        }
      })
  })
  assert.equal(boundedRes.ok, true)
  assert.equal(usedLatest, true)
  assert.equal(unboundedAfterCalled, false)
  assert.ok((boundedRes.previews[0]?.subject.length ?? 0) <= 256)
})

test('never echoes credential-bearing IMAP host URLs and enforces 200 KiB result byte budget', async () => {
  const hostLeakRes = await runReadOnlyDiagnostic({
    ...baseInput(),
    host: 'imaps://u:synthetic-host-secret@imap.example.invalid',
    dateSince: '2026-02-29'
  })
  assert.equal(hostLeakRes.ok, false)
  assert.equal(hostLeakRes.errorCode, 'invalid_input')
  assert.equal(hostLeakRes.host, '(invalid-host)')
  assert.equal(JSON.stringify(hostLeakRes).includes('synthetic-host-secret'), false)

  const hugeFolderRes = await runReadOnlyDiagnostic({
    ...baseInput(),
    folder: 'F'.repeat(300_000),
    dateSince: '2026-02-29'
  })
  assert.equal(hugeFolderRes.ok, false)
  assert.ok(Buffer.byteLength(JSON.stringify(hugeFolderRes), 'utf8') <= 200 * 1024)

  let capturedDateOpts: { exists?: number; budgetMs?: number; signal?: AbortSignal } | undefined
  let capturedLatestArgs: [number, number | undefined, number | undefined] | null = null
  await runReadOnlyDiagnostic(
    { ...baseInput(), dateSince: '2026-12-01' },
    {
      createClient: () =>
        fakeDiagnosticClient({
          async searchUidsSince(_range, opts) {
            capturedDateOpts = opts
            return [101]
          }
        })
    }
  )
  assert.equal(capturedDateOpts?.exists, 2)
  assert.equal(capturedDateOpts?.budgetMs, 12_000)

  await runReadOnlyDiagnostic(baseInput(), {
    createClient: () =>
      fakeDiagnosticClient({
        async searchLatestUids(limit, exists, uidNext) {
          capturedLatestArgs = [limit, exists, uidNext]
          return [102]
        }
      })
  })
  assert.deepEqual(capturedLatestArgs, [2, 2, 103])
})

test('separates connection success from incomplete date search and rejects non-string optional fields', async () => {
  const badProxyType = await runReadOnlyDiagnostic({
    ...baseInput(),
    proxyUrl: 123 as unknown as string
  })
  assert.equal(badProxyType.ok, false)
  assert.equal(badProxyType.errorCode, 'invalid_input')

  const badSinceType = await runReadOnlyDiagnostic({
    ...baseInput(),
    dateSince: ['2026-12-01'] as unknown as string
  })
  assert.equal(badSinceType.ok, false)
  assert.equal(badSinceType.errorCode, 'invalid_input')

  const hugeInvalidHost = await runReadOnlyDiagnostic({
    ...baseInput(),
    host: `imaps://${'a'.repeat(50_000)}:secret@imap.example.invalid`
  })
  assert.equal(hugeInvalidHost.ok, false)
  assert.equal(hugeInvalidHost.host, '(invalid-host)')

  for (const code of ['timeout', 'protocol_limit'] as const) {
    const partial = await runReadOnlyDiagnostic(
      { ...baseInput(), dateSince: '2026-01-01' },
      {
        dateSearchBudgetMs: 500,
        createClient: () =>
          fakeDiagnosticClient({
            async searchUidsSince() {
              throw new ImapError(code, 'budget exhausted')
            }
          })
      }
    )
    assert.equal(partial.ok, true)
    assert.equal(partial.dateRangeStatus, 'incomplete')
    assert.equal(partial.dateRangeMatchCount, null)
    assert.ok(partial.dateRangeError?.includes('连接与只读检查已成功'))
    assert.deepEqual(partial.previews, [])
  }
})

test('redacts custom folder name, valid host/port/username, proxy target, and raw preview emails', async () => {
  const result = await runReadOnlyDiagnostic(
    {
      preset: 'custom',
      host: 'imap.secret-host.example.invalid',
      port: 1993,
      tlsMode: 'tls',
      username: 'account-owner@example.invalid',
      password: 'auth-token-value',
      folder: 'PrivateFolderName',
      sendImapId: true,
      proxyUrl: 'http://proxy-user:proxy-pass@proxy-node.example.invalid:8443'
    },
    {
      createClient: () =>
        fakeDiagnosticClient({
          async fetchSummaries() {
            return [
              {
                uid: 7,
                messageId: '<7@example.invalid>',
                subject: 'Notice for imap.secret-host.example.invalid via proxy-node.example.invalid',
                fromName: 'Peer',
                fromAddress: 'peer@example.invalid',
                headerDate: null,
                internalDate: null,
                sizeBytes: 120,
                structureStatus: 'available',
                parts: []
              }
            ]
          }
        })
    }
  )

  assert.equal(result.ok, true)
  assert.equal(result.host, '(redacted)')
  assert.equal(result.port, 0)
  assert.equal(result.folder, '(custom-folder)')
  const serialized = JSON.stringify(result)
  for (const forbidden of [
    'imap.secret-host.example.invalid',
    '1993',
    'account-owner@example.invalid',
    'auth-token-value',
    'PrivateFolderName',
    'proxy-user',
    'proxy-pass',
    'proxy-node.example.invalid',
    '8443',
    'peer@example.invalid'
  ]) {
    assert.equal(serialized.includes(forbidden), false, `diagnostic leaked "${forbidden}"`)
  }
})
