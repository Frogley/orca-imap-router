import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { ArchiveError } from './archive.ts'
import { ImapError } from './mail/imap.ts'
import { PLUGIN_VERSION, PROTOCOL_VERSION, STORAGE_SCHEMA_VERSION } from './types.ts'
import type { DiagnosticImapClientLike } from './diagnostics.ts'
import type { SyncImapClientLike } from './sync.ts'
import { computeRuleConfirmationDigest, formatDispatchRecordKey } from './store.ts'
import * as main from './worker'

afterEach(() => {
  main.setWorkerRuntimeDepsForTesting(null)
})

function makeFakeImapClient(
  overrides: Partial<SyncImapClientLike & DiagnosticImapClientLike> = {}
): SyncImapClientLike & DiagnosticImapClientLike {
  return {
    supportsIdle: false,
    lastIdResult: { attempted: true, status: 'ok', detail: null },
    async connect() {},
    async login() {},
    async examine(folder) {
      return { folder, exists: 0, uidValidity: 100, uidNext: 1 }
    },
    async idle(signal) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return 'aborted'
    },
    async searchUidsAfter() {
      return []
    },
    async searchLatestUids() {
      return []
    },
    async searchUidsSince() {
      return []
    },
    async fetchSummaries() {
      return []
    },
    async fetchFullMessage() {
      return null
    },
    async fetchMessageBodyParts(uid) {
      return {
        uid,
        plainText: null,
        html: null,
        searchableText: '',
        bodyTruncated: false,
        warnings: []
      }
    },
    async markAsSeen() {
      return { marked: false, error: 'read-only' }
    },
    async close() {},
    destroy() {},
    ...overrides
  }
}

test('activates cleanly on empty config with zero external connections and updates minimal status bar', async () => {
  let connectCount = 0
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => {
      connectCount += 1
      return makeFakeImapClient()
    },
    clipboardWriter: async () => false
  })
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  const snapshot = await worker.request('router.getSnapshot')
  assert.equal(snapshot.protocolVersion, PROTOCOL_VERSION)
  assert.equal(snapshot.pluginVersion, PLUGIN_VERSION)
  assert.equal(snapshot.secretProtection, 'os-keyring')
  assert.equal(snapshot.configuredAccountsCount, 0)
  assert.equal(snapshot.workerState, 'idle')
  assert.equal(snapshot.lastDiagnostic, null)
  assert.equal(connectCount, 0)
  const barCalls = host.callsOf('statusBar.update') as Array<{ text: string; tooltip: string }>
  assert.ok(barCalls.length >= 1)
  assert.ok(barCalls[0].text.length <= 64)
  assert.ok(barCalls[0].tooltip.length <= 256)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('recovers interrupted sending records to uncertain during activation', async () => {
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => makeFakeImapClient(),
    clipboardWriter: async () => false
  })
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    storage: {
      [formatDispatchRecordKey('rec_stuck')]: {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'rec_stuck',
        archiveId: 'a'.repeat(64),
        archiveDir: '/archive/2026-12/msg',
        metaPath: '/archive/2026-12/msg/mail-meta.json',
        ruleId: 'rule-1',
        targetId: 't-1',
        targetKind: 'bot',
        status: 'sending',
        markAsReadStatus: 'not_requested',
        markAsReadError: null,
        error: null,
        createdAt: '2026-12-26T09:00:00.000Z',
        updatedAt: '2026-12-26T09:00:01.000Z',
        targetSnapshot: {
          id: 't-1',
          kind: 'bot',
          botName: 'demo-bot',
          chatMode: 'new',
          promptTemplate: 'Handle {archiveDir}'
        }
      }
    }
  })

  const worker = await mountWorker(main, { host })
  const detail = await worker.request('router.getRecord', { recordId: 'rec_stuck' })
  assert.ok(detail)
  assert.equal(detail.status, 'uncertain')
  assert.equal(detail.isUncertain, true)
  const blocked = await worker.request('router.redispatch', { recordId: 'rec_stuck' })
  assert.equal(blocked.status, 'rejected')
  if (blocked.status === 'rejected') {
    assert.equal(blocked.reason, 'confirmation_required')
  }
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('enforces visibility matrix across listAccounts, getAccount, logs, and snapshot broadcasts', async () => {
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => makeFakeImapClient(),
    clipboardWriter: async () => false
  })
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const saved = await worker.request('router.saveAccount', {
    expectedRevision: 0,
    account: {
      id: 'acc_demo',
      label: 'Demo Manual',
      enabled: true,
      preset: 'custom',
      host: 'imap.private-host.example.invalid',
      port: 1993,
      tlsMode: 'tls',
      username: 'owner@example.invalid',
      sendImapId: true,
      syncMode: 'manual',
      pollIntervalMinutes: 5,
      folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
      proxy: { protocol: 'socks5', host: 'proxy-private.example.invalid', port: 1088 }
    },
    password: 'super-secret-auth-code',
    proxyAuth: { username: 'proxy-u', password: 'proxy-secret-password' }
  })
  assert.equal(saved.status, 'saved')
  if (saved.status !== 'saved') return
  assert.equal(saved.account.hasPassword, true)
  assert.equal(saved.account.hasProxyAuth, true)
  assert.equal('secretRef' in saved.account, false)

  // Global snapshot, account list, posts, and logs must NEVER contain host/port/username/proxy/secrets.
  const listPage = await worker.request('router.listAccounts')
  const snap = await worker.request('router.getSnapshot')
  const leakSurface = JSON.stringify({ listPage, snap, posts: worker.posts, logs: worker.logs })
  for (const forbidden of [
    'imap.private-host.example.invalid',
    '1993',
    'owner@example.invalid',
    'proxy-private.example.invalid',
    '1088',
    'super-secret-auth-code',
    'proxy-secret-password',
    'secretRef'
  ]) {
    assert.equal(leakSurface.includes(forbidden), false, `leak surface exposed "${forbidden}"`)
  }

  // Explicit single-account edit returns non-secret connection fields without passwords or secretRef.
  const edit = await worker.request('router.getAccount', { accountId: 'acc_demo' })
  assert.ok(edit.account)
  assert.equal(edit.account.host, 'imap.private-host.example.invalid')
  assert.equal(edit.account.port, 1993)
  assert.equal(edit.account.username, 'owner@example.invalid')
  assert.equal(edit.account.proxy?.host, 'proxy-private.example.invalid')
  assert.equal(edit.account.hasPassword, true)
  assert.equal(edit.account.hasProxyAuth, true)
  assert.equal('secretRef' in edit.account, false)
  assert.equal(JSON.stringify(edit.account).includes('super-secret-auth-code'), false)

  // Changing connection identity without fresh password MUST fail with reauth_required.
  const reauthFail = await worker.request('router.saveAccount', {
    expectedRevision: saved.configRevision,
    account: {
      id: 'acc_demo',
      label: 'Demo Manual',
      enabled: true,
      preset: 'custom',
      host: 'imap.other-host.example.invalid',
      port: 1993,
      tlsMode: 'tls',
      username: 'owner@example.invalid',
      sendImapId: true,
      syncMode: 'manual',
      pollIntervalMinutes: 5,
      folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
    }
  })
  assert.equal(reauthFail.status, 'reauth_required')

  // Saved account diagnostic uses stored secrets in-worker and still redacts output.
  const diag = await worker.request('router.testConnection', { accountId: 'acc_demo' })
  assert.equal(diag.ok, true)
  assert.equal(diag.host, '(redacted)')
  assert.equal(diag.port, 0)
  assert.equal(JSON.stringify(diag).includes('imap.private-host.example.invalid'), false)
  assert.equal(JSON.stringify(diag).includes('super-secret-auth-code'), false)
  await worker.deactivate()
})

test('blocks empty-condition rule save without matching digest/revision and rejects Phase 3 targets', async () => {
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => makeFakeImapClient(),
    clipboardWriter: async () => false
  })
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const acc = await worker.request('router.saveAccount', {
    expectedRevision: 0,
    account: {
      id: 'acc_r',
      label: 'Rule Acc',
      enabled: false,
      preset: '163',
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      sendImapId: true,
      syncMode: 'manual',
      pollIntervalMinutes: 5,
      folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
    },
    password: 'temp-auth-password'
  })
  assert.equal(acc.status, 'saved')
  if (acc.status !== 'saved') return

  const prof = await worker.request('router.saveArchiveProfile', {
    expectedRevision: acc.configRevision,
    profile: {
      id: 'prof_1',
      name: 'Default',
      rootDirectory: '/tmp-archive-root',
      subdirectoryTemplate: '{YYYY-MM}/{shortId}',
      extractLinks: true,
      saveInlineParts: false,
      maxMessageBytes: 32 * 1024 * 1024
    }
  })
  assert.equal(prof.status, 'ok')
  if (prof.status !== 'ok') return

  const automationRejected = await worker.request('router.saveRule', {
    expectedRevision: prof.configRevision,
    rule: {
      id: 'rule_auto',
      name: 'Bad target',
      enabled: true,
      priority: 10,
      accountId: 'acc_r',
      folderIds: [],
      allowedSenders: [],
      blockedSenders: [],
      matchMode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'x' }],
      archiveProfileId: 'prof_1',
      markAsRead: false,
      target: { id: 't_auto', kind: 'automation', automationId: 'auto-1' }
    }
  })
  assert.equal(automationRejected.status, 'validation_failed')

  const emptyRule = {
    id: 'rule_catchall',
    name: 'Catch all',
    enabled: true,
    priority: 100,
    accountId: 'acc_r',
    folderIds: [],
    allowedSenders: [],
    blockedSenders: [],
    matchMode: 'all' as const,
    conditions: [],
    archiveProfileId: 'prof_1',
    markAsRead: false,
    target: { id: 't_local', kind: 'local' as const, notify: true }
  }

  const challenge = await worker.request('router.saveRule', {
    expectedRevision: prof.configRevision,
    rule: emptyRule
  })
  assert.equal(challenge.status, 'confirmation_required')
  if (challenge.status !== 'confirmation_required') return
  assert.equal(
    challenge.digest,
    computeRuleConfirmationDigest(emptyRule, prof.configRevision)
  )

  const tampered = await worker.request('router.saveRule', {
    expectedRevision: prof.configRevision,
    rule: { ...emptyRule, name: 'Tampered', markAsRead: true },
    emptyConditionConfirmation: { digest: challenge.digest, revision: challenge.revision }
  })
  assert.equal(tampered.status, 'confirmation_required')

  // Tampering with enabled, priority, or name MUST also require re-confirmation (Blocker 2).
  for (const tamperedMeta of [
    { ...emptyRule, enabled: false },
    { ...emptyRule, priority: 1 },
    { ...emptyRule, name: 'Renamed' }
  ]) {
    const res = await worker.request('router.saveRule', {
      expectedRevision: prof.configRevision,
      rule: tamperedMeta,
      emptyConditionConfirmation: { digest: challenge.digest, revision: challenge.revision }
    })
    assert.equal(res.status, 'confirmation_required')
  }

  const savedRule = await worker.request('router.saveRule', {
    expectedRevision: prof.configRevision,
    rule: emptyRule,
    emptyConditionConfirmation: { digest: challenge.digest, revision: challenge.revision }
  })
  assert.equal(savedRule.status, 'saved')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('copyArchivePath reads only stored record archiveDir and falls back cleanly when clipboard fails', async () => {
  const copiedTexts: string[] = []
  let shouldSucceed = true
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => makeFakeImapClient(),
    clipboardWriter: async (text) => {
      copiedTexts.push(text)
      return shouldSucceed
    }
  })

  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    },
    storage: {
      [formatDispatchRecordKey('rec_copy')]: {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'rec_copy',
        archiveId: 'b'.repeat(64),
        archiveDir: '/archive-root/2026-12/msg-1',
        metaPath: '/archive-root/2026-12/msg-1/mail-meta.json',
        ruleId: 'rule-1',
        targetId: 't-1',
        targetKind: 'local',
        status: 'accepted',
        markAsReadStatus: 'not_requested',
        markAsReadError: null,
        error: null,
        createdAt: '2026-12-26T09:00:00.000Z',
        updatedAt: '2026-12-26T09:00:01.000Z'
      }
    }
  })

  const worker = await mountWorker(main, { host })
  const bad = await worker.request('router.copyArchivePath', { recordId: '../escape' })
  assert.equal(bad.copied, false)
  assert.equal(bad.reason, 'invalid_input')

  const missing = await worker.request('router.copyArchivePath', { recordId: 'does_not_exist' })
  assert.equal(missing.copied, false)
  assert.equal(missing.reason, 'not_found')

  const ok = await worker.request('router.copyArchivePath', { recordId: 'rec_copy' })
  assert.equal(ok.copied, true)
  assert.equal(ok.path, '/archive-root/2026-12/msg-1')
  assert.deepEqual(copiedTexts, ['/archive-root/2026-12/msg-1'])

  shouldSucceed = false
  const fallback = await worker.request('router.copyArchivePath', { recordId: 'rec_copy' })
  assert.equal(fallback.copied, false)
  assert.equal(fallback.path, '/archive-root/2026-12/msg-1')
  assert.equal(fallback.reason, 'clipboard_unavailable')
  await worker.deactivate()
})

async function waitFor<T>(
  predicate: () => Promise<T | null | false>,
  timeoutMs = 3_000,
  intervalMs = 10
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await predicate()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

test('runs manual checkNow asynchronously with validation, deduplication, and clean fast deactivation', async () => {
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => makeFakeImapClient(),
    clipboardWriter: async () => false
  })
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  const acc = await worker.request('router.saveAccount', {
    expectedRevision: 0,
    account: {
      id: 'acc_manual',
      label: 'Manual Acc',
      enabled: true,
      preset: '163',
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      sendImapId: true,
      syncMode: 'manual',
      pollIntervalMinutes: 5,
      folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
    },
    password: 'temp-auth-password'
  })
  assert.equal(acc.status, 'saved')

  // Blocker 1: invalid/oversized accountId, missing folder, invalid date must be rejected.
  await assert.rejects(() =>
    worker.request('router.checkNow', { accountId: 'x'.repeat(250_000) })
  )
  await assert.rejects(() =>
    worker.request('router.backfill', {
      accountId: 'acc_manual',
      folderId: 'inbox',
      dateSince: '2026-02-29',
      dateUntil: '2026-03-01'
    })
  )
  await assert.rejects(() =>
    worker.request('router.backfill', {
      accountId: 'acc_manual',
      folderId: 'missing',
      dateSince: '2026-12-01',
      dateUntil: '2026-12-02'
    })
  )

  // Major 4: concurrent checkNow for same account reuses the in-flight jobId.
  const [first, second] = await Promise.all([
    worker.request('router.checkNow', { accountId: 'acc_manual' }),
    worker.request('router.checkNow', { accountId: 'acc_manual' })
  ])
  assert.equal(first.status, 'queued')
  assert.equal(second.jobId, first.jobId)

  const doneJob = await waitFor(async () => {
    const job = await worker.request('router.getJob', { jobId: first.jobId })
    return job && job.status === 'completed' ? job : null
  })
  assert.equal(doneJob.status, 'completed')

  const startDeactivate = Date.now()
  await worker.deactivate()
  assert.ok(Date.now() - startDeactivate < 1900)
})

test('bounds listBots/listBotChats to 200 KiB, aborts CLI on deactivate, supports moveRule and defensive non-object inputs', async () => {
  let abortedOnDeactivate = false
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => makeFakeImapClient(),
    clipboardWriter: async () => false,
    createCliClient: () => ({
      async listBots(signal) {
        if (signal?.aborted) {
          abortedOnDeactivate = true
          throw new Error('aborted')
        }
        return Array.from({ length: 1500 }, (_, i) => ({
          id: `b-${i}-${'x'.repeat(100)}`,
          name: `bot-${i}-${'名'.repeat(60)}`,
          paused: false,
          linked: false
        }))
      },
      async listBotChats(_botName, signal) {
        await new Promise<void>((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              abortedOnDeactivate = true
              reject(new Error('aborted'))
            },
            { once: true }
          )
        })
        return []
      },
      async sendHandoff() {
        return { status: 'failed', errorCode: 'cli_unavailable', error: 'nope' }
      }
    })
  })

  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const botList = await worker.request('router.listBots')
  assert.ok(Buffer.byteLength(JSON.stringify(botList), 'utf8') <= 200 * 1024)
  assert.ok(botList.bots.length < 1500)

  // Defensive non-object input check (Minor 3).
  const badSave = await worker.request('router.saveRule', null as unknown as Parameters<typeof worker.request<'router.saveRule'>>[1])
  assert.equal(badSave.status, 'validation_failed')
  const badCopy = await worker.request('router.copyArchivePath', null as unknown as Parameters<typeof worker.request<'router.copyArchivePath'>>[1])
  assert.equal(badCopy.copied, false)

  // Verify router.moveRule swaps priorities directly.
  const acc = await worker.request('router.saveAccount', {
    expectedRevision: 0,
    account: {
      id: 'acc_mv',
      label: 'Move',
      enabled: false,
      preset: '163',
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      sendImapId: true,
      syncMode: 'manual',
      pollIntervalMinutes: 5,
      folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
    },
    password: 'temp-auth-password'
  })
  assert.equal(acc.status, 'saved')
  if (acc.status !== 'saved') return
  const prof = await worker.request('router.saveArchiveProfile', {
    expectedRevision: acc.configRevision,
    profile: {
      id: 'prof_mv',
      name: 'Default',
      rootDirectory: '/tmp-archive-root/',
      subdirectoryTemplate: '{YYYY-MM}/{shortId}',
      extractLinks: true,
      saveInlineParts: false,
      maxMessageBytes: 32 * 1024 * 1024
    }
  })
  assert.equal(prof.status, 'ok')
  if (prof.status !== 'ok') return
  const r1 = await worker.request('router.saveRule', {
    expectedRevision: prof.configRevision,
    rule: {
      id: 'r1',
      name: 'First',
      enabled: true,
      priority: 10,
      accountId: 'acc_mv',
      folderIds: [],
      allowedSenders: [],
      blockedSenders: [],
      matchMode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'a' }],
      archiveProfileId: 'prof_mv',
      markAsRead: false,
      target: { id: 't1', kind: 'local', notify: true }
    }
  })
  assert.equal(r1.status, 'saved')
  if (r1.status !== 'saved') return
  const r2 = await worker.request('router.saveRule', {
    expectedRevision: r1.configRevision,
    rule: {
      id: 'r2',
      name: 'Second',
      enabled: true,
      priority: 20,
      accountId: 'acc_mv',
      folderIds: [],
      allowedSenders: [],
      blockedSenders: [],
      matchMode: 'all',
      conditions: [{ field: 'subject', operator: 'contains', value: 'b' }],
      archiveProfileId: 'prof_mv',
      markAsRead: false,
      target: { id: 't2', kind: 'local', notify: true }
    }
  })
  assert.equal(r2.status, 'saved')
  if (r2.status !== 'saved') return
  const moved = await worker.request('router.moveRule', {
    expectedRevision: r2.configRevision,
    ruleId: 'r2',
    direction: 'up'
  })
  assert.equal(moved.status, 'ok')
  const listedRules = await worker.request('router.listRules')
  assert.equal(listedRules.items[0]?.id, 'r2')
  assert.equal(listedRules.items[0]?.priority, 10)
  assert.equal(listedRules.items[1]?.id, 'r1')
  assert.equal(listedRules.items[1]?.priority, 20)

  // Deactivate aborts pending listBotChats call (Major 8).
  const pendingChats = worker.request('router.listBotChats', { botName: 'demo' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  await worker.deactivate()
  const chatsRes = await pendingChats
  assert.equal(abortedOnDeactivate, true)
  assert.deepEqual(chatsRes.chats, [])
})

test('logs sanitized error codes and maps accurate Chinese errorSummary on backfill and checkNow failures', async () => {
  const cases: Array<{
    name: string
    throwErr: () => Error
    expectedCode: string
    expectedBackfillSummary: string
    expectedCheckSummary: string
  }> = [
    {
      name: 'connection_closed',
      throwErr: () =>
        new ImapError(
          'connection_closed',
          'host=imap.example.invalid user=alice@example.invalid pass=TOPSECRET'
        ),
      expectedCode: 'connection_closed',
      expectedBackfillSummary: 'IMAP 连接已断开，请稍后重试',
      expectedCheckSummary: 'IMAP 连接已断开，请稍后重试'
    },
    {
      name: 'auth_failed',
      throwErr: () =>
        new ImapError(
          'auth_failed',
          'LOGIN rejected for bob@example.invalid with token=SECRETTOKEN'
        ),
      expectedCode: 'auth_failed',
      expectedBackfillSummary: '邮箱认证失败，请检查授权码',
      expectedCheckSummary: '邮箱认证失败，请检查授权码'
    },
    {
      name: 'timeout',
      throwErr: () =>
        new ImapError('timeout', 'timed out talking to imap.secret.example.invalid'),
      expectedCode: 'timeout',
      expectedBackfillSummary: 'IMAP 连接或检索超时，可缩小日期范围重试',
      expectedCheckSummary: 'IMAP 连接或检索超时，请稍后重试'
    },
    {
      name: 'protocol_limit',
      throwErr: () =>
        new ImapError('protocol_limit', 'limit exceeded on /tmp-archive-limit/synthetic'),
      expectedCode: 'protocol_limit',
      expectedBackfillSummary: '服务端响应超出安全上限，请缩小日期范围',
      expectedCheckSummary: '服务端响应超出安全上限，请稍后重试'
    },
    {
      name: 'archive_io_failed',
      throwErr: () =>
        new ArchiveError('io_failed', 'EACCES writing /tmp-archive-io/synthetic'),
      expectedCode: 'archive_io_failed',
      expectedBackfillSummary: '本地归档目录不可写或 IO 失败',
      expectedCheckSummary: '本地归档目录不可写或 IO 失败'
    }
  ]

  let activeErrorFactory: () => Error = () => new Error('unused')
  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () =>
      makeFakeImapClient({
        async examine() {
          throw activeErrorFactory()
        }
      }),
    clipboardWriter: async () => false
  })

  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })

  const acc = await worker.request('router.saveAccount', {
    expectedRevision: 0,
    account: {
      id: 'acc_err',
      label: 'Error Test Acc',
      enabled: true,
      preset: '163',
      host: 'imap.secret.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'alice@example.invalid',
      sendImapId: true,
      syncMode: 'manual',
      pollIntervalMinutes: 10,
      folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
    },
    password: 'super-secret-password'
  })
  assert.equal(acc.status, 'saved')

  for (const tc of cases) {
    activeErrorFactory = tc.throwErr
    const bf = await worker.request('router.backfill', {
      accountId: 'acc_err',
      folderId: 'inbox',
      dateSince: '2026-12-01',
      dateUntil: '2026-12-02'
    })
    const bfDone = await waitFor(async () => {
      const job = await worker.request('router.getJob', { jobId: bf.jobId })
      return job && job.status === 'failed' ? job : null
    })
    assert.equal(bfDone.errorSummary, tc.expectedBackfillSummary, `backfill ${tc.name}`)
    assert.ok(
      worker.logs.some(
        (line) =>
          line.includes(`backfill job failed jobId=${bf.jobId}`) &&
          line.includes(`code=${tc.expectedCode}`) &&
          !line.includes('accountId=')
      ),
      `expected sanitized backfill log for ${tc.name}`
    )

    const ck = await worker.request('router.checkNow', { accountId: 'acc_err' })
    const ckDone = await waitFor(async () => {
      const job = await worker.request('router.getJob', { jobId: ck.jobId })
      return job && job.status === 'failed' ? job : null
    })
    assert.equal(ckDone.errorSummary, tc.expectedCheckSummary, `checkNow ${tc.name}`)
    assert.ok(
      worker.logs.some(
        (line) =>
          line.includes(`check_now job failed jobId=${ck.jobId}`) &&
          line.includes(`code=${tc.expectedCode}`) &&
          !line.includes('accountId=')
      ),
      `expected sanitized check_now log for ${tc.name}`
    )
  }

  const allLogs = worker.logs.join('\n')
  for (const forbidden of [
    'imap.secret.example.invalid',
    'imap.example.invalid',
    'alice@example.invalid',
    'bob@example.invalid',
    'TOPSECRET',
    'SECRETTOKEN',
    'super-secret-password',
    '/tmp-archive-limit/synthetic',
    '/tmp-archive-io/synthetic'
  ]) {
    assert.equal(allLogs.includes(forbidden), false, `logs leaked "${forbidden}"`)
  }

  await worker.deactivate()
})

test('backfill rejects cross-account or wrong-folder targetRuleId and retries disconnected poll session end-to-end', async () => {
  let connSeq = 0
  let droppedSearchOnce = false
  let searchAttempts = 0
  let resolveInitialPollReady!: () => void
  const initialPollReady = new Promise<void>((resolve) => {
    resolveInitialPollReady = resolve
  })

  main.setWorkerRuntimeDepsForTesting({
    throttleMs: 0,
    createImapClient: () => {
      connSeq += 1
      const connId = connSeq
      return makeFakeImapClient({
        async examine(folder) {
          return { folder, exists: 3, uidValidity: 200, uidNext: 0 }
        },
        async searchLatestUids() {
          resolveInitialPollReady()
          return []
        },
        async searchUidsSince() {
          searchAttempts += 1
          if (connId === 1 && !droppedSearchOnce) {
            droppedSearchOnce = true
            throw new ImapError('connection_closed', 'stale idle connection on SEARCH')
          }
          return []
        }
      })
    },
    clipboardWriter: async () => false
  })

  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const acc1 = await worker.request('router.saveAccount', {
      expectedRevision: 0,
      account: {
        id: 'acc_poll',
        label: 'Poll Acc',
        enabled: true,
        preset: '163',
        host: 'imap.example.invalid',
        port: 993,
        tlsMode: 'tls',
        username: 'poll@example.invalid',
        sendImapId: true,
        syncMode: 'poll',
        pollIntervalMinutes: 10,
        folders: [
          { id: 'inbox', name: 'INBOX', enabled: true },
          { id: 'archive', name: 'Archive', enabled: true }
        ]
      },
      password: 'temp-auth-password'
    })
    assert.equal(acc1.status, 'saved')
    if (acc1.status !== 'saved') return

    const acc2 = await worker.request('router.saveAccount', {
      expectedRevision: acc1.configRevision,
      account: {
        id: 'acc_other',
        label: 'Other Acc',
        enabled: false,
        preset: '163',
        host: 'imap.example.invalid',
        port: 993,
        tlsMode: 'tls',
        username: 'other@example.invalid',
        sendImapId: true,
        syncMode: 'manual',
        pollIntervalMinutes: 10,
        folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
      },
      password: 'temp-auth-password'
    })
    assert.equal(acc2.status, 'saved')
    if (acc2.status !== 'saved') return

    const prof = await worker.request('router.saveArchiveProfile', {
      expectedRevision: acc2.configRevision,
      profile: {
        id: 'prof_bf',
        name: 'Default',
        rootDirectory: '/tmp-archive-bf',
        subdirectoryTemplate: '{YYYY-MM}/{shortId}',
        extractLinks: true,
        saveInlineParts: false,
        maxMessageBytes: 32 * 1024 * 1024
      }
    })
    assert.equal(prof.status, 'ok')
    if (prof.status !== 'ok') return

    const otherRule = await worker.request('router.saveRule', {
      expectedRevision: prof.configRevision,
      rule: {
        id: 'r_other',
        name: 'Other Rule',
        enabled: true,
        priority: 10,
        accountId: 'acc_other',
        folderIds: [],
        allowedSenders: [],
        blockedSenders: [],
        matchMode: 'all',
        conditions: [{ field: 'subject', operator: 'contains', value: 'x' }],
        archiveProfileId: 'prof_bf',
        markAsRead: false,
        target: { id: 't_1', kind: 'local', notify: true }
      }
    })
    assert.equal(otherRule.status, 'saved')
    if (otherRule.status !== 'saved') return

    const archiveOnlyRule = await worker.request('router.saveRule', {
      expectedRevision: otherRule.configRevision,
      rule: {
        id: 'r_archive_only',
        name: 'Archive Only',
        enabled: true,
        priority: 20,
        accountId: 'acc_poll',
        folderIds: ['archive'],
        allowedSenders: [],
        blockedSenders: [],
        matchMode: 'all',
        conditions: [{ field: 'subject', operator: 'contains', value: 'y' }],
        archiveProfileId: 'prof_bf',
        markAsRead: false,
        target: { id: 't_2', kind: 'local', notify: true }
      }
    })
    assert.equal(archiveOnlyRule.status, 'saved')

    await assert.rejects(
      () =>
        worker.request('router.backfill', {
          accountId: 'acc_poll',
          folderId: 'inbox',
          dateSince: '2026-12-01',
          dateUntil: '2026-12-02',
          targetRuleId: 'r_other'
        }),
      /不属于当前账号/
    )
    await assert.rejects(
      () =>
        worker.request('router.backfill', {
          accountId: 'acc_poll',
          folderId: 'inbox',
          dateSince: '2026-12-01',
          dateUntil: '2026-12-02',
          targetRuleId: 'r_archive_only'
        }),
      /不适用于当前文件夹/
    )

    await Promise.race([
      initialPollReady,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('initialPollReady timed out')), 2_000)
      )
    ])
    const started = Date.now()
    const bf = await worker.request('router.backfill', {
      accountId: 'acc_poll',
      folderId: 'inbox',
      dateSince: '2026-12-01',
      dateUntil: '2026-12-02'
    })
    const bfDone = await waitFor(async () => {
      const job = await worker.request('router.getJob', { jobId: bf.jobId })
      return job && job.status === 'completed' ? job : null
    })
    assert.equal(bfDone.status, 'completed')
    assert.equal(droppedSearchOnce, true)
    assert.equal(searchAttempts, 2)
    assert.ok(Date.now() - started < 2_500)
  } finally {
    await worker.deactivate()
  }
})
