import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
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

test('runs manual checkNow asynchronously as jobId and supports clean fast deactivation', async () => {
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

  const queued = await worker.request('router.checkNow', { accountId: 'acc_manual' })
  assert.equal(queued.status, 'queued')
  assert.ok(queued.jobId)

  await new Promise((resolve) => setTimeout(resolve, 40))
  const job = await worker.request('router.getJob', { jobId: queued.jobId })
  assert.ok(job)
  assert.equal(job.status, 'completed')

  const startDeactivate = Date.now()
  await worker.deactivate()
  assert.ok(Date.now() - startDeactivate < 1900)
})
