import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  RouterStore,
  StoreError,
  computeRuleConfirmationDigest,
  formatCursorKey,
  formatDispatchIndexPageKey,
  formatProcessedIndexKey
} from './store.ts'
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_SUBDIRECTORY_TEMPLATE,
  STORAGE_KEYS,
  STORAGE_SCHEMA_VERSION,
  type DispatchRecord,
  type SecretProtectionStatus,
  type SecretsPort,
  type StoragePort
} from './types.ts'

function createMemoryPorts(options?: {
  protection?: SecretProtectionStatus
  failSetOn?: (key: string) => boolean
}) {
  const storageMap = new Map<string, unknown>()
  const secretMap = new Map<string, string>()
  const deletedSecrets: string[] = []
  let protection: SecretProtectionStatus = options?.protection ?? 'os-keyring'

  const storage: StoragePort = {
    async get(key) {
      return storageMap.has(key) ? structuredClone(storageMap.get(key)) : null
    },
    async set(key, value) {
      if (options?.failSetOn?.(key)) {
        throw new Error(`Injected storage failure on ${key}`)
      }
      storageMap.set(key, structuredClone(value))
    },
    async keys() {
      return Array.from(storageMap.keys())
    }
  }

  const secrets: SecretsPort = {
    async get(key) {
      return secretMap.get(key) ?? null
    },
    async set(key, value) {
      secretMap.set(key, value)
    },
    async delete(key) {
      deletedSecrets.push(key)
      secretMap.delete(key)
    }
  }

  return {
    storageMap,
    secretMap,
    deletedSecrets,
    setProtection: (next: SecretProtectionStatus) => {
      protection = next
    },
    store: new RouterStore({
      storage,
      secrets,
      getSecretProtection: async () => protection,
      now: () => Date.parse('2026-12-26T00:00:00.000Z'),
      maxProcessedKeys: 3,
      maxShardBytes: 700,
      shardSpan: 100
    })
  }
}

function sampleAccountInput(overrides: Partial<{
  id: string
  host: string
  port: number
  username: string
  tlsMode: 'tls' | 'starttls'
  label: string
  pollIntervalMinutes: number
  syncMode: 'auto' | 'poll' | 'manual'
}> = {}) {
  return {
    id: overrides.id ?? 'acc-1',
    label: overrides.label ?? 'Demo Mail',
    enabled: true,
    preset: '163' as const,
    host: overrides.host ?? 'imap.example.invalid',
    port: overrides.port ?? 993,
    tlsMode: overrides.tlsMode ?? 'tls',
    username: overrides.username ?? 'user@example.invalid',
    sendImapId: true,
    syncMode: overrides.syncMode ?? 'auto',
    pollIntervalMinutes: overrides.pollIntervalMinutes ?? 5,
    folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
  }
}

test('initializes empty config, persists account via os-keyring, and returns whitelist edit DTO without secretRef', async () => {
  const { store, secretMap } = createMemoryPorts()
  const initial = await store.loadConfig()
  assert.equal(initial.revision, 0)
  assert.equal(initial.accounts.length, 0)

  const saved = await store.saveAccount({
    expectedRevision: 0,
    account: sampleAccountInput(),
    password: 'auth-code-placeholder'
  })
  assert.equal(saved.config.revision, 1)
  assert.equal(saved.account.hasPassword, true)
  assert.equal(saved.account.hasProxyAuth, false)
  assert.equal('secretRef' in saved.account, false)
  assert.equal('password' in saved.account, false)
  assert.equal(secretMap.size, 1)

  const fetched = await store.getAccountEditDto('acc-1')
  assert.ok(fetched)
  assert.equal(fetched.host, 'imap.example.invalid')
  assert.equal(fetched.username, 'user@example.invalid')
  assert.equal('secretRef' in fetched, false)

  const resolved = await store.resolveAccountSecrets('acc-1')
  assert.equal(resolved.password, 'auth-code-placeholder')
})

test('rejects credential persistence when os-keyring is unavailable and refuses plain fallback', async () => {
  const { store, secretMap } = createMemoryPorts({ protection: 'unavailable' })
  await assert.rejects(
    () =>
      store.saveAccount({
        expectedRevision: 0,
        account: sampleAccountInput(),
        password: 'auth-code-placeholder'
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'keyring_unavailable'
  )
  assert.equal(secretMap.size, 0)
})

test('compensates by deleting only the newly created secret key when config storage write fails', async () => {
  const { store, secretMap, deletedSecrets } = createMemoryPorts({
    failSetOn: (key) => key === STORAGE_KEYS.config
  })
  await assert.rejects(
    () =>
      store.saveAccount({
        expectedRevision: 0,
        account: sampleAccountInput(),
        password: 'temp-auth-code'
      }),
    /Injected storage failure/
  )
  assert.equal(secretMap.size, 0)
  assert.equal(deletedSecrets.length, 1)
})

test('enforces optimistic revision conflicts, reauthorization on identity change, and serializes concurrent writes', async () => {
  const { store, secretMap } = createMemoryPorts()
  await store.saveAccount({
    expectedRevision: 0,
    account: sampleAccountInput(),
    password: 'initial-code'
  })

  // Editing label keeps existing credential without re-entering auth code.
  const renamed = await store.saveAccount({
    expectedRevision: 1,
    account: sampleAccountInput({ label: 'Renamed Mail' })
  })
  assert.equal(renamed.config.revision, 2)
  assert.equal(secretMap.size, 1)

  // Changing host requires a new authorization code.
  await assert.rejects(
    () =>
      store.saveAccount({
        expectedRevision: 2,
        account: sampleAccountInput({ host: 'other.example.invalid' })
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'reauth_required'
  )

  // Supplying a fresh password succeeds and swaps secretRef cleanly.
  const rotated = await store.saveAccount({
    expectedRevision: 2,
    account: sampleAccountInput({ host: 'other.example.invalid' }),
    password: 'fresh-code'
  })
  assert.equal(rotated.config.revision, 3)
  assert.equal(secretMap.size, 1)
  assert.equal((await store.resolveAccountSecrets('acc-1')).password, 'fresh-code')

  // Concurrent conflicting saves with same expectedRevision: exactly one succeeds.
  const results = await Promise.allSettled([
    store.saveAccount({ expectedRevision: 3, account: sampleAccountInput({ host: 'other.example.invalid', label: 'A' }) }),
    store.saveAccount({ expectedRevision: 3, account: sampleAccountInput({ host: 'other.example.invalid', label: 'B' }) })
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1)
})

test('refuses to overwrite unknown schemaVersion or corrupt stored config', async () => {
  const { store, storageMap } = createMemoryPorts()
  storageMap.set(STORAGE_KEYS.config, { schemaVersion: 99, revision: 5 })
  await assert.rejects(
    () => store.loadConfig(),
    (err: unknown) => err instanceof StoreError && err.code === 'schema_unsupported'
  )
  await assert.rejects(
    () =>
      store.saveAccount({
        expectedRevision: 0,
        account: sampleAccountInput(),
        password: 'pw'
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'schema_unsupported'
  )
  assert.equal((storageMap.get(STORAGE_KEYS.config) as { schemaVersion: number }).schemaVersion, 99)

  storageMap.set(STORAGE_KEYS.config, { schemaVersion: STORAGE_SCHEMA_VERSION, bad: true })
  await assert.rejects(
    () => store.loadConfig(),
    (err: unknown) => err instanceof StoreError && err.code === 'storage_corrupt'
  )
})

test('requires digest-bound confirmation for empty-condition rules and rejects Phase 3 targets', async () => {
  const { store } = createMemoryPorts()
  await store.saveAccount({
    expectedRevision: 0,
    account: sampleAccountInput(),
    password: 'pw'
  })
  await store.saveArchiveProfile({
    expectedRevision: 1,
    profile: {
      id: 'prof-1',
      name: 'Default',
      rootDirectory: '/archive-root',
      subdirectoryTemplate: DEFAULT_SUBDIRECTORY_TEMPLATE,
      extractLinks: true,
      saveInlineParts: false,
      maxMessageBytes: DEFAULT_MAX_MESSAGE_BYTES
    }
  })

  const emptyRule = {
    id: 'rule-catch-all',
    name: 'Catch All',
    enabled: true,
    priority: 100,
    accountId: 'acc-1',
    folderIds: [],
    allowedSenders: [],
    blockedSenders: [],
    matchMode: 'all' as const,
    conditions: [],
    archiveProfileId: 'prof-1',
    markAsRead: false,
    target: { id: 't-local', kind: 'local' as const, notify: true }
  }

  await assert.rejects(
    () => store.saveRule({ expectedRevision: 2, rule: emptyRule }),
    (err: unknown) => err instanceof StoreError && err.code === 'confirmation_required'
  )

  const digest = computeRuleConfirmationDigest(emptyRule, 2)
  const saved = await store.saveRule({
    expectedRevision: 2,
    rule: emptyRule,
    emptyConditionConfirmation: { digest, revision: 2 }
  })
  assert.equal(saved.rules.length, 1)

  await assert.rejects(
    () =>
      store.saveRule({
        expectedRevision: 3,
        rule: {
          ...emptyRule,
          id: 'rule-webhook',
          target: {
            id: 't-wh',
            kind: 'webhook',
            endpointRef: 'wh.url',
            signingSecretRef: 'wh.key'
          }
        }
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'validation_failed'
  )
})

test('splits oversized processed shards without losing entries and keeps hot cursor keys independent', async () => {
  const { store, storageMap } = createMemoryPorts()
  for (let uid = 1; uid <= 6; uid++) {
    await store.putProcessedEntry('acc-1', 'inbox', 100, uid, {
      key: `acc-1:inbox:100:${uid}`,
      archiveId: `archive-${String(uid).padStart(8, '0')}`,
      archiveDir: `/archive-root/2026-12/item-${uid}`,
      metaPath: `/archive-root/2026-12/item-${uid}/mail-meta.json`,
      ruleId: 'rule-1',
      recordId: `rec-${uid}`,
      status: 'accepted',
      truncated: false,
      markAsReadStatus: 'not_requested',
      updatedAt: '2026-12-26T00:00:00.000Z'
    })
  }
  const index = storageMap.get(formatProcessedIndexKey('acc-1', 'inbox', 100)) as {
    ranges: Array<{ start: number; end: number; key: string }>
  }
  assert.ok(index.ranges.length >= 2)
  for (let uid = 1; uid <= 6; uid++) {
    const entry = await store.getProcessedEntry('acc-1', 'inbox', 100, uid)
    assert.ok(entry)
    assert.equal(entry.recordId, `rec-${uid}`)
  }

  await store.saveCursor({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-1',
    folderId: 'inbox',
    uidValidity: 100,
    lastUid: 6,
    initialized: true,
    processedKeys: ['k1', 'k2', 'k3', 'k4', 'k5'],
    updatedAt: '2026-12-26T00:00:00.000Z'
  })
  const loadedCursor = await store.loadCursor('acc-1', 'inbox')
  assert.deepEqual(loadedCursor?.processedKeys, ['k3', 'k4', 'k5'])
  assert.ok(storageMap.has(formatCursorKey('acc-1', 'inbox')))
  // Evicted hot key UID 1 still exists in durable shard index.
  assert.equal((await store.getProcessedEntry('acc-1', 'inbox', 100, 1))?.recordId, 'rec-1')
})

test('recovers interrupted sending dispatch records to uncertain and paginates index queries', async () => {
  const { store } = createMemoryPorts()
  const base: DispatchRecord = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'rec-sending',
    archiveId: 'arch-1',
    archiveDir: '/archive-root/a1',
    metaPath: '/archive-root/a1/mail-meta.json',
    ruleId: 'rule-1',
    targetId: 't-bot',
    targetKind: 'bot',
    status: 'sending',
    markAsReadStatus: 'skipped',
    markAsReadError: null,
    error: null,
    createdAt: '2026-12-26T00:00:01.000Z',
    updatedAt: '2026-12-26T00:00:01.000Z',
    accountId: 'acc-1'
  }
  await store.saveDispatchRecord(base)
  await store.saveDispatchRecord({
    ...base,
    id: 'rec-accepted',
    status: 'accepted',
    createdAt: '2026-12-26T00:00:02.000Z',
    updatedAt: '2026-12-26T00:00:02.000Z'
  })

  const recovery = await store.recoverInFlightRecords()
  assert.deepEqual(recovery.recoveredIds, ['rec-sending'])
  assert.equal((await store.getDispatchRecord('rec-sending'))?.status, 'uncertain')
  assert.equal((await store.getDispatchRecord('rec-accepted'))?.status, 'accepted')

  const page = await store.listDispatchRecords({ status: 'uncertain', limit: 10 })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].id, 'rec-sending')
})

test('fails closed without protection adapter, enforces shard byte limits, compensates secret set errors, and recovers without index', async () => {
  const storageMap = new Map<string, unknown>()
  const secretMap = new Map<string, string>()
  let failIndexWrite = false
  let throwAfterSecretSet = false

  const storage: StoragePort = {
    async get(key) {
      return storageMap.has(key) ? structuredClone(storageMap.get(key)) : null
    },
    async set(key, value) {
      if (failIndexWrite && key === formatDispatchIndexPageKey(0)) {
        throw new Error('Injected index write failure')
      }
      storageMap.set(key, structuredClone(value))
    },
    async keys() {
      return Array.from(storageMap.keys())
    }
  }
  const secrets: SecretsPort = {
    async get(key) {
      return secretMap.get(key) ?? null
    },
    async set(key, value) {
      secretMap.set(key, value)
      if (throwAfterSecretSet) throw new Error('ack lost after secret persisted')
    },
    async delete(key) {
      secretMap.delete(key)
    }
  }

  // B02: omitting getSecretProtection must fail closed.
  const storeNoProtection = new RouterStore({ storage, secrets })
  await assert.rejects(
    () =>
      storeNoProtection.saveAccount({
        expectedRevision: 0,
        account: sampleAccountInput(),
        password: 'pw'
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'keyring_unavailable'
  )

  // N02: secret persisted before set() throws must still be compensated and deleted.
  const store = new RouterStore({
    storage,
    secrets,
    getSecretProtection: async () => 'os-keyring',
    now: () => Date.parse('2026-12-26T00:00:00.000Z'),
    maxShardBytes: 700,
    shardSpan: 100
  })
  throwAfterSecretSet = true
  await assert.rejects(
    () =>
      store.saveAccount({
        expectedRevision: 0,
        account: sampleAccountInput(),
        password: 'pw'
      }),
    /ack lost/
  )
  throwAfterSecretSet = false
  assert.equal(secretMap.size, 0)

  // B03: reject dots in key segments so keys can never collide across accounts/folders.
  assert.throws(() => formatCursorKey('a.b', 'c'), StoreError)
  assert.notEqual(formatCursorKey('ab', 'c'), formatCursorKey('a', 'bc'))

  // M20: EVERY child shard after recursive split must stay <= maxShardBytes (700).
  for (let uid = 1; uid <= 6; uid++) {
    await store.putProcessedEntry('acc-1', 'inbox', 100, uid, {
      key: `acc-1:inbox:100:${uid}`,
      archiveId: `archive-${String(uid).padStart(8, '0')}`,
      archiveDir: `/archive-root/2026-12/item-${uid}`,
      metaPath: `/archive-root/2026-12/item-${uid}/mail-meta.json`,
      ruleId: 'rule-1',
      recordId: `rec-${uid}`,
      status: 'accepted',
      truncated: false,
      markAsReadStatus: 'not_requested',
      updatedAt: '2026-12-26T00:00:00.000Z'
    })
  }
  const idx = storageMap.get(formatProcessedIndexKey('acc-1', 'inbox', 100)) as {
    ranges: Array<{ key: string }>
  }
  for (const r of idx.ranges) {
    const bytes = Buffer.byteLength(JSON.stringify(storageMap.get(r.key)), 'utf8')
    assert.ok(bytes <= 700, `Expected shard ${r.key} <= 700 bytes, got ${bytes}`)
  }

  // M21: refuse overwriting newer schemaVersion cursor and dispatch record.
  storageMap.set(formatCursorKey('acc-1', 'newer'), { schemaVersion: 2, accountId: 'acc-1', folderId: 'newer' })
  await assert.rejects(
    () =>
      store.saveCursor({
        schemaVersion: STORAGE_SCHEMA_VERSION,
        accountId: 'acc-1',
        folderId: 'newer',
        uidValidity: 1,
        lastUid: 1,
        initialized: true,
        processedKeys: [],
        updatedAt: '2026-12-26T00:00:00.000Z'
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'schema_unsupported'
  )

  // M18: recoverInFlightRecords finds primary `sending` record even when index update failed.
  const pending: DispatchRecord = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'rec-no-idx',
    archiveId: 'arch-x',
    archiveDir: '/archive-root/x',
    metaPath: '/archive-root/x/mail-meta.json',
    ruleId: 'rule-1',
    targetId: 't-local',
    targetKind: 'local',
    status: 'pending',
    markAsReadStatus: 'skipped',
    markAsReadError: null,
    error: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z'
  }
  await store.saveDispatchRecord(pending)
  failIndexWrite = true
  await assert.rejects(() => store.updateDispatchRecord('rec-no-idx', (r) => ({ ...r, status: 'sending' })))
  failIndexWrite = false
  const rec = await store.recoverInFlightRecords()
  assert.deepEqual(rec.recoveredIds, ['rec-no-idx'])
  assert.equal((await store.getDispatchRecord('rec-no-idx'))?.status, 'uncertain')
})

test('R06 recovers 100 healthy accepted records in O(N) with zero redundant storage writes', async () => {
  const storageMap = new Map<string, unknown>()
  const secretMap = new Map<string, string>()
  let writeCount = 0
  let keyScans = 0
  const storage: StoragePort = {
    async get(key) {
      return storageMap.has(key) ? structuredClone(storageMap.get(key)) : null
    },
    async set(key, value) {
      writeCount += 1
      storageMap.set(key, structuredClone(value))
    },
    async keys() {
      keyScans += 1
      return Array.from(storageMap.keys())
    }
  }
  const secrets: SecretsPort = {
    async get(key) {
      return secretMap.get(key) ?? null
    },
    async set(key, value) {
      secretMap.set(key, value)
    },
    async delete(key) {
      secretMap.delete(key)
    }
  }
  const store = new RouterStore({
    storage,
    secrets,
    getSecretProtection: async () => 'os-keyring',
    dispatchIndexPageSize: 10
  })

  for (let i = 1; i <= 100; i++) {
    await store.saveDispatchRecord({
      schemaVersion: STORAGE_SCHEMA_VERSION,
      id: `ok-${i}`,
      archiveId: `arch-${i}`,
      archiveDir: `/archive-root/item-${i}`,
      metaPath: `/archive-root/item-${i}/mail-meta.json`,
      ruleId: 'rule-1',
      targetId: 't-local',
      targetKind: 'local',
      status: 'accepted',
      markAsReadStatus: 'not_requested',
      markAsReadError: null,
      error: null,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      accountId: 'acc-1'
    })
  }
  // Seed initial migration record once.
  await store.recoverInFlightRecords()

  // Measure steady-state recovery: 100 healthy accepted records must perform 0 writes and 1 keys scan.
  writeCount = 0
  keyScans = 0
  const steady = await store.recoverInFlightRecords()
  assert.deepEqual(steady.recoveredIds, [])
  assert.equal(steady.repairedIndexCount, 0)
  assert.equal(keyScans, 1)
  assert.equal(writeCount, 0)
})

test('binds enabled, priority, and name in empty-condition confirmation digest and moveRule swaps priorities across >25 rules', async () => {
  const { store } = createMemoryPorts()
  const savedAcc = await store.saveAccount({
    expectedRevision: 0,
    account: {
      id: 'acc-mv',
      label: 'Move Acc',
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
  let rev = (
    await store.saveArchiveProfile({
      expectedRevision: savedAcc.config.revision,
      profile: {
        id: 'prof-mv',
        name: 'Default',
        rootDirectory: '/archive-root',
        subdirectoryTemplate: '{YYYY-MM}/{shortId}',
        extractLinks: true,
        saveInlineParts: false,
        maxMessageBytes: 32 * 1024 * 1024
      }
    })
  ).revision

  const emptyBase = {
    id: 'rule-empty-b2',
    name: 'Catch All Disabled',
    enabled: false,
    priority: 100,
    accountId: 'acc-mv',
    folderIds: [],
    allowedSenders: [],
    blockedSenders: [],
    matchMode: 'all' as const,
    conditions: [],
    archiveProfileId: 'prof-mv',
    markAsRead: false,
    target: { id: 't-local', kind: 'local' as const, notify: true }
  }
  const digest = computeRuleConfirmationDigest(emptyBase, rev)
  for (const tampered of [
    { ...emptyBase, enabled: true },
    { ...emptyBase, priority: 1 },
    { ...emptyBase, name: 'Different Name' }
  ]) {
    await assert.rejects(
      () =>
        store.saveRule({
          expectedRevision: rev,
          rule: tampered,
          emptyConditionConfirmation: { digest, revision: rev }
        }),
      (err: unknown) => err instanceof StoreError && err.code === 'confirmation_required'
    )
  }

  // Create 30 rules with distinct ascending priorities to verify moveRule works beyond 25-item page size.
  for (let i = 0; i < 30; i += 1) {
    rev = (
      await store.saveRule({
        expectedRevision: rev,
        rule: {
          ...emptyBase,
          id: `rule-${i}`,
          name: `Rule ${i}`,
          enabled: true,
          priority: (i + 1) * 10,
          conditions: [{ field: 'subject', operator: 'contains', value: `k${i}` }]
        }
      })
    ).revision
  }

  const moved = await store.moveRule({
    expectedRevision: rev,
    ruleId: 'rule-1',
    direction: 'up'
  })
  const r0 = moved.rules.find((r) => r.id === 'rule-0')
  const r1 = moved.rules.find((r) => r.id === 'rule-1')
  assert.equal(r1?.priority, 10)
  assert.equal(r0?.priority, 20)
})
