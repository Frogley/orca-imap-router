import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AccountCoordinator } from './coordinator.ts'
import { ImapError } from './mail/imap.ts'
import type { OrcaCliClient } from './orca-cli.ts'
import { RouterStore, StoreError } from './store.ts'
import type { SyncImapClientLike } from './sync.ts'
import {
  DEFAULT_SUBDIRECTORY_TEMPLATE,
  STORAGE_KEYS,
  STORAGE_SCHEMA_VERSION,
  type RouterConfig,
  type SecretsPort,
  type StoragePort
} from './types.ts'

function createStoreWithAccount(syncMode: 'auto' | 'poll' | 'manual', foldersEnabled = true) {
  const storageMap = new Map<string, unknown>()
  const secretMap = new Map<string, string>([['imap.acc-1.auth.1', 'auth-pw']])
  const storage: StoragePort = {
    async get(k) {
      return storageMap.has(k) ? structuredClone(storageMap.get(k)) : null
    },
    async set(k, v) {
      storageMap.set(k, structuredClone(v))
    },
    async keys() {
      return Array.from(storageMap.keys())
    }
  }
  const secrets: SecretsPort = {
    async get(k) {
      return secretMap.get(k) ?? null
    },
    async set(k, v) {
      secretMap.set(k, v)
    },
    async delete(k) {
      secretMap.delete(k)
    }
  }
  const store = new RouterStore({
    storage,
    secrets,
    getSecretProtection: async () => 'os-keyring',
    now: () => Date.parse('2026-12-26T03:00:00.000Z')
  })
  const config: RouterConfig = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    revision: 1,
    accounts: [
      {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'acc-1',
        label: 'Test Account',
        enabled: true,
        preset: '163',
        host: 'imap.example.invalid',
        port: 993,
        tlsMode: 'tls',
        username: 'user@example.invalid',
        secretRef: 'imap.acc-1.auth.1',
        sendImapId: true,
        syncMode,
        pollIntervalMinutes: 5,
        folders: [{ id: 'inbox', name: 'INBOX', enabled: foldersEnabled }]
      }
    ],
    archiveProfiles: [
      {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'prof-1',
        name: 'Default',
        rootDirectory: '/archive-root',
        subdirectoryTemplate: DEFAULT_SUBDIRECTORY_TEMPLATE,
        extractLinks: true,
        saveInlineParts: false,
        maxMessageBytes: 1024 * 1024
      }
    ],
    rules: [],
    updatedAt: '2026-12-26T03:00:00.000Z'
  }
  storageMap.set(STORAGE_KEYS.config, structuredClone(config))
  return { store, config }
}

function createFakeSyncClient(
  events: string[],
  idleSupports = false,
  exists = 0
): SyncImapClientLike {
  return {
    supportsIdle: idleSupports,
    async connect() {
      events.push('connect')
    },
    async login() {
      events.push('login')
    },
    async examine(folder) {
      events.push(`examine:${folder}`)
      return { folder, exists, uidValidity: 10, uidNext: exists + 1 }
    },
    async idle(signal) {
      events.push('idle:enter')
      return new Promise((resolve) => {
        if (signal.aborted) {
          events.push('idle:abort')
          resolve('aborted')
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            events.push('idle:abort')
            resolve('aborted')
          },
          { once: true }
        )
      })
    },
    async close() {
      events.push('close')
    },
    destroy() {
      events.push('destroy')
    },
    async searchUidsAfter() {
      return []
    },
    async searchLatestUids() {
      return []
    },
    async searchUidsSince() {
      events.push('searchSince')
      return []
    },
    async fetchSummaries() {
      return []
    },
    async fetchFullMessage() {
      return null
    },
    async fetchMessageBodyParts(uid) {
      return { uid, plainText: null, html: null, searchableText: '', bodyTruncated: true, warnings: [] }
    },
    async markAsSeen() {
      return { marked: true }
    }
  }
}

const noopCli: OrcaCliClient = {
  async listBots() {
    return []
  },
  async listBotChats() {
    return []
  },
  async sendHandoff() {
    return { status: 'accepted' }
  }
}

test('manual mode creates short-lived connections on demand, serializes concurrent tasks, and rejects disabled accounts', async () => {
  const events: string[] = []
  let activeConnections = 0
  let maxConcurrentConnections = 0
  const { store, config } = createStoreWithAccount('manual')
  const coordinator = new AccountCoordinator({
    store,
    cli: noopCli,
    createClient: () => {
      const base = createFakeSyncClient(events)
      return {
        ...base,
        async connect() {
          activeConnections += 1
          maxConcurrentConnections = Math.max(maxConcurrentConnections, activeConnections)
          events.push('connect')
          await new Promise((r) => setTimeout(r, 15))
        },
        async close() {
          activeConnections -= 1
          events.push('close')
        },
        destroy() {
          activeConnections = Math.max(0, activeConnections - 1)
          events.push('destroy')
        }
      }
    }
  })

  await coordinator.reconcile(config)
  assert.equal(events.length, 0)

  const [res] = await Promise.all([
    coordinator.triggerCheckNow('acc-1'),
    coordinator.triggerBackfill({
      accountId: 'acc-1',
      folderId: 'inbox',
      dateSince: '2026-12-20',
      dateUntil: '2026-12-26'
    })
  ])
  assert.equal(res.length, 1)
  assert.equal(res[0].initializedNow, true)
  assert.equal(maxConcurrentConnections, 1)
  assert.ok(events.includes('connect'))
  assert.ok(events.includes('close'))

  // M22: disabled account must reject manual triggers.
  await coordinator.reconcile({
    ...config,
    accounts: [{ ...config.accounts[0], enabled: false }]
  })
  await assert.rejects(() => coordinator.triggerCheckNow('acc-1'), /disabled/)
  await coordinator.stopAll()
})

test('does not start session when account has no enabled folders and stops IDLE accounts fast in parallel', async () => {
  const noFolderEvents: string[] = []
  const noFolder = createStoreWithAccount('auto', false)
  const c1 = new AccountCoordinator({
    store: noFolder.store,
    cli: noopCli,
    createClient: () => createFakeSyncClient(noFolderEvents, true)
  })
  await c1.reconcile(noFolder.config)
  assert.equal(c1.getSnapshots()[0].effectiveModeReason, 'no_enabled_folders')
  assert.equal(noFolderEvents.length, 0)
  await c1.stopAll()

  const events: string[] = []
  const active = createStoreWithAccount('auto', true)
  const c2 = new AccountCoordinator({
    store: active.store,
    cli: noopCli,
    createClient: () => createFakeSyncClient(events, true, 1)
  })
  await c2.reconcile(active.config)
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.ok(events.includes('idle:enter'))

  // Manual backfill interrupts IDLE cleanly without creating a second connection.
  await c2.triggerBackfill({
    accountId: 'acc-1',
    folderId: 'inbox',
    dateSince: '2026-12-20',
    dateUntil: '2026-12-26'
  })
  assert.equal(events.filter((e) => e === 'connect').length, 1)
  assert.ok(events.includes('searchSince'))

  // Parallel shutdown completes well within 1500ms budget.
  const started = Date.now()
  await c2.stopAll(1500)
  assert.ok(Date.now() - started < 1400)
})

test('M22 auto mode never spawns a second short connection while initial secret resolution is in flight', async () => {
  const { store, config } = createStoreWithAccount('auto', true)
  let resolveSecret!: () => void
  const origResolve = store.resolveAccountSecrets.bind(store)
  store.resolveAccountSecrets = async (id) => {
    await new Promise<void>((resolve) => {
      resolveSecret = resolve
    })
    return origResolve(id)
  }

  let connects = 0
  let maxActive = 0
  let active = 0
  const events: string[] = []
  const coordinator = new AccountCoordinator({
    store,
    cli: noopCli,
    createClient: () => {
      const base = createFakeSyncClient(events, true, 0)
      return {
        ...base,
        async connect() {
          connects += 1
          active += 1
          maxActive = Math.max(maxActive, active)
        },
        async close() {
          active = Math.max(0, active - 1)
        },
        destroy() {
          active = Math.max(0, active - 1)
        }
      }
    }
  })

  const reconcilePromise = coordinator.reconcile(config)
  await new Promise((r) => setTimeout(r, 15))
  const checkPromise = coordinator.triggerCheckNow('acc-1')
  await new Promise((r) => setTimeout(r, 15))
  resolveSecret()
  await reconcilePromise
  await checkPromise
  assert.equal(connects, 1)
  assert.equal(maxActive, 1)
  await coordinator.stopAll(1500)
})

test('multi-folder checkNow skips already-completed folders on reconnect retry and preserves secret_missing StoreError', async () => {
  const { store, config } = createStoreWithAccount('poll', true)
  const twoFolderConfig: RouterConfig = {
    ...config,
    accounts: [
      {
        ...config.accounts[0],
        folders: [
          { id: 'folder-a', name: 'FolderA', enabled: true },
          { id: 'folder-b', name: 'FolderB', enabled: true }
        ]
      }
    ]
  }
  const fixedNow = Date.parse('2026-12-27T02:00:00.000Z')
  const examineCalls: string[] = []
  const syncedFolders: string[] = []
  let activeFolder = ''
  let connSeq = 0
  let inCheckNow = false
  let droppedFolderBOnce = false
  let resolvePolling!: () => void
  const enteredPolling = new Promise<void>((resolve) => {
    resolvePolling = resolve
  })

  const coordinator = new AccountCoordinator({
    store,
    cli: noopCli,
    now: () => fixedNow,
    sleep: async (ms, signal) => {
      if (ms === 5 * 60 * 1000) {
        resolvePolling()
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    createClient: () => {
      connSeq += 1
      const connId = connSeq
      const base = createFakeSyncClient([], false, 0)
      return {
        ...base,
        async examine(folder) {
          activeFolder = folder
          examineCalls.push(`c${connId}:${folder}`)
          if (inCheckNow && folder === 'FolderB' && connId === 1 && !droppedFolderBOnce) {
            droppedFolderBOnce = true
            throw new ImapError('connection_closed', 'FolderB dropped')
          }
          return { folder, exists: 0, uidValidity: 10, uidNext: 1 }
        },
        async searchLatestUids() {
          if (inCheckNow) {
            syncedFolders.push(activeFolder)
          }
          return []
        }
      }
    }
  })

  await coordinator.reconcile(twoFolderConfig)
  await enteredPolling
  examineCalls.length = 0
  syncedFolders.length = 0
  inCheckNow = true

  const results = await coordinator.triggerCheckNow('acc-1', ['folder-a', 'folder-b'])
  assert.deepEqual(
    results.map((r) => r.folderId),
    ['folder-a', 'folder-b']
  )
  assert.equal(results.every((r) => r.status === 'complete'), true)
  // FolderA completed during conn 1 and was skipped when conn 2 retried checkNow; only FolderB ran again.
  assert.equal(
    examineCalls.filter((e) => e === 'c1:FolderA').length,
    1
  )
  assert.equal(
    syncedFolders.filter((f) => f === 'FolderA').length,
    0
  )
  assert.equal(droppedFolderBOnce, true)
  assert.equal(connSeq, 2)
  await coordinator.stopAll(1500)

  // Missing secret during non-manual session start propagates StoreError('secret_missing').
  const missing = createStoreWithAccount('poll', true)
  missing.store.resolveAccountSecrets = async () => {
    throw new StoreError('secret_missing', 'missing secret')
  }
  const cMissing = new AccountCoordinator({
    store: missing.store,
    cli: noopCli,
    createClient: () => createFakeSyncClient([], false, 0)
  })
  await cMissing.reconcile(missing.config)
  await assert.rejects(
    () => cMissing.triggerCheckNow('acc-1'),
    (err: unknown) => err instanceof StoreError && err.code === 'secret_missing'
  )
  await assert.rejects(
    () =>
      cMissing.triggerBackfill({
        accountId: 'acc-1',
        folderId: 'inbox',
        dateSince: '2026-12-01',
        dateUntil: '2026-12-02'
      }),
    (err: unknown) => err instanceof StoreError && err.code === 'secret_missing'
  )
  await cMissing.stopAll(1500)
})
