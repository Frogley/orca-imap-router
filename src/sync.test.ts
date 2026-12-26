import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { archiveMessage } from './archive.ts'
import type { FetchBodyPartsOptions, FetchedBodyPartsResult, ImapExamineResult, MailSummary } from './mail/imap.ts'
import type { ParsedMail } from './mail/mime.ts'
import type { OrcaCliClient } from './orca-cli.ts'
import { RouterStore } from './store.ts'
import {
  backfillFolder,
  createStorageArchiveIntentPort,
  syncFolder,
  type SyncImapClientLike
} from './sync.ts'
import {
  DEFAULT_SUBDIRECTORY_TEMPLATE,
  STORAGE_SCHEMA_VERSION,
  type RouterConfig,
  type SecretsPort,
  type StoragePort
} from './types.ts'

async function makeRoot(label: string): Promise<string> {
  const dir = path.join(
    process.cwd(),
    '.test-artifacts',
    'phase2',
    `${label}-${Date.now()}-${randomUUID().slice(0, 8)}`
  )
  await fs.mkdir(dir, { recursive: true })
  return dir
}

function createHarness(rootDir: string, options?: { maxMessageBytes?: number }) {
  const storageMap = new Map<string, unknown>()
  const secretMap = new Map<string, string>()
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
    now: () => Date.parse('2026-12-26T02:00:00.000Z'),
    maxProcessedKeys: 2
  })
  const intents = createStorageArchiveIntentPort(storage)
  const config: RouterConfig = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    revision: 1,
    accounts: [
      {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'acc-1',
        label: 'Demo',
        enabled: true,
        preset: '163',
        host: 'imap.example.invalid',
        port: 993,
        tlsMode: 'tls',
        username: 'user@example.invalid',
        secretRef: 'imap.acc-1.auth.1',
        sendImapId: true,
        syncMode: 'poll',
        pollIntervalMinutes: 5,
        folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
      }
    ],
    archiveProfiles: [
      {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'prof-1',
        name: 'Default',
        rootDirectory: rootDir,
        subdirectoryTemplate: DEFAULT_SUBDIRECTORY_TEMPLATE,
        extractLinks: true,
        saveInlineParts: false,
        maxMessageBytes: options?.maxMessageBytes ?? 1024 * 1024
      }
    ],
    rules: [
      {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'rule-high',
        name: 'High Priority',
        enabled: true,
        priority: 10,
        accountId: 'acc-1',
        folderIds: ['inbox'],
        allowedSenders: [],
        blockedSenders: [],
        matchMode: 'all',
        conditions: [{ field: 'subject', operator: 'contains', value: 'priority' }],
        archiveProfileId: 'prof-1',
        markAsRead: true,
        target: { id: 't-local', kind: 'local', notify: true }
      },
      {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: 'rule-low',
        name: 'Low Priority',
        enabled: true,
        priority: 20,
        accountId: 'acc-1',
        folderIds: ['inbox'],
        allowedSenders: [],
        blockedSenders: [],
        matchMode: 'all',
        conditions: [{ field: 'subject', operator: 'contains', value: 'note' }],
        archiveProfileId: 'prof-1',
        markAsRead: true,
        target: { id: 't-bot', kind: 'bot', botName: 'helper', chatMode: 'home', promptTemplate: '{archiveDir}' }
      }
    ],
    updatedAt: '2026-12-26T02:00:00.000Z'
  }
  return { store, storage, intents, config }
}

function makeSummary(uid: number, subject: string, sizeBytes = 500): MailSummary {
  return {
    uid,
    messageId: `<m-${uid}@example.invalid>`,
    subject,
    fromName: 'Sender',
    fromAddress: 'sender@example.invalid',
    headerDate: '2026-12-26T01:00:00Z',
    internalDate: '2026-12-26T01:00:00Z',
    sizeBytes,
    structureStatus: 'available',
    parts: [
      {
        partId: '1',
        contentType: 'text/plain',
        disposition: null,
        filename: null,
        sizeBytes: 20,
        contentId: null
      }
    ]
  }
}

function makeParsed(uid: number, subject: string): ParsedMail {
  return {
    header: {
      uid,
      messageId: `<m-${uid}@example.invalid>`,
      subject,
      fromName: 'Sender',
      fromAddress: 'sender@example.invalid',
      date: '2026-12-26T01:00:00Z',
      rawHeaders: {}
    },
    plainText: `body for ${uid}`,
    html: null,
    searchableText: `body for ${uid}`,
    inlineParts: [],
    attachments: [],
    warnings: [],
    complete: true
  }
}

function createFakeClient(handlers: {
  examine: () => ImapExamineResult
  searchUidsAfter?: (afterUid: number) => number[]
  searchUidsSince?: () => number[]
  summaries: Map<number, MailSummary>
  full?: (uid: number) => ParsedMail | null
  bodyParts?: (uid: number, opts: FetchBodyPartsOptions) => FetchedBodyPartsResult
  markAsSeen?: (folder: string, uid: number, uv: number) => { marked: boolean; error?: string }
}): SyncImapClientLike {
  return {
    supportsIdle: false,
    async connect() {},
    async login() {},
    async examine() {
      return handlers.examine()
    },
    async idle() {
      return 'aborted'
    },
    async close() {},
    destroy() {},
    async searchUidsAfter(afterUid) {
      return handlers.searchUidsAfter ? handlers.searchUidsAfter(afterUid) : []
    },
    async searchLatestUids() {
      return []
    },
    async searchUidsSince() {
      return handlers.searchUidsSince ? handlers.searchUidsSince() : []
    },
    async fetchSummaries(uids) {
      return uids
        .map((u) => handlers.summaries.get(u))
        .filter((s): s is MailSummary => Boolean(s))
    },
    async fetchFullMessage(uid) {
      return handlers.full ? handlers.full(uid) : makeParsed(uid, handlers.summaries.get(uid)?.subject ?? '')
    },
    async fetchMessageBodyParts(uid, _parts, opts) {
      return handlers.bodyParts
        ? handlers.bodyParts(uid, opts)
        : { uid, plainText: 'truncated text', html: null, searchableText: 'truncated text', bodyTruncated: true, warnings: ['body_part_truncated_1'] }
    },
    async markAsSeen(folder, uid, uv) {
      return handlers.markAsSeen ? handlers.markAsSeen(folder, uid, uv) : { marked: true }
    }
  }
}

test('skips historical mail on initial sync, advances contiguous watermark on middle failure, and isolates UIDVALIDITY changes', async () => {
  const root = await makeRoot('sync-watermark')
  const { store, intents, config } = createHarness(root)
  const cli: OrcaCliClient = {
    async listBots() {
      return []
    },
    async listBotChats() {
      return []
    },
    async sendHandoff() {
      return { status: 'accepted', receiptId: 'r-1' }
    }
  }
  const seenMarks: number[] = []
  const summaries = new Map<number, MailSummary>([
    [101, makeSummary(101, 'priority ok')],
    [102, makeSummary(102, 'note fail')],
    [103, makeSummary(103, 'priority after gap')]
  ])
  const client = createFakeClient({
    examine: () => ({ folder: 'INBOX', exists: 100, uidValidity: 500, uidNext: 101 }),
    searchUidsAfter: (after) => [101, 102, 103].filter((u) => u > after),
    summaries,
    full: (uid) => {
      if (uid === 102) return null
      return makeParsed(uid, summaries.get(uid)!.subject)
    },
    markAsSeen: (_f, uid) => {
      seenMarks.push(uid)
      return { marked: true }
    }
  })

  // First sync aligns baseline to UIDNEXT - 1 = 100 and skips history.
  const initRes = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  assert.equal(initRes.initializedNow, true)
  assert.equal(initRes.nextLastUid, 100)
  assert.equal(initRes.archivedCount, 0)

  // Second sync processes 101 (ok), 102 (fails), 103 (ok) -> watermark stops at 101!
  const incRes = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  assert.equal(incRes.status, 'incomplete')
  assert.equal(incRes.nextLastUid, 101)
  assert.equal(incRes.firstBlockedUid, 102)
  assert.deepEqual(seenMarks, [101, 103])

  // Re-running must deduplicate 103 without re-dispatching or re-marking seen.
  const retryRes = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  assert.equal(retryRes.skippedDuplicateCount, 1)
  assert.deepEqual(seenMarks, [101, 103])

  // UIDVALIDITY change re-baselines cleanly without replaying history.
  const uvClient = createFakeClient({
    examine: () => ({ folder: 'INBOX', exists: 5, uidValidity: 999, uidNext: 10 }),
    summaries
  })
  const uvRes = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client: uvClient,
    deps: { store, cli, intents }
  })
  assert.equal(uvRes.uidValidityChanged, true)
  assert.equal(uvRes.nextLastUid, 9)
})

test('keeps truncated oversized archives unread (O3) and enforces O2 exclusive rule matching during backfill without moving lastUid', async () => {
  const root = await makeRoot('sync-o2-o3')
  const { store, intents, config } = createHarness(root, { maxMessageBytes: 1000 })
  await store.saveCursor({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-1',
    folderId: 'inbox',
    uidValidity: 500,
    lastUid: 50,
    initialized: true,
    processedKeys: [],
    updatedAt: '2026-12-26T02:00:00.000Z'
  })

  let seenCalls = 0
  let cliCalls = 0
  const cli: OrcaCliClient = {
    async listBots() {
      return []
    },
    async listBotChats() {
      return []
    },
    async sendHandoff() {
      cliCalls += 1
      return { status: 'accepted', receiptId: 'r-ok' }
    }
  }
  const summaries = new Map<number, MailSummary>([
    [51, makeSummary(51, 'priority huge', 5000)],
    [52, makeSummary(52, 'priority note overlap', 500)]
  ])
  const client = createFakeClient({
    examine: () => ({ folder: 'INBOX', exists: 52, uidValidity: 500, uidNext: 53 }),
    searchUidsAfter: (after) => (after < 51 ? [51] : []),
    searchUidsSince: () => [52],
    summaries,
    markAsSeen: () => {
      seenCalls += 1
      return { marked: true }
    }
  })

  // O3: UID 51 exceeds 1000 bytes -> archived truncated, dispatch accepted, still kept unread!
  const inc = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  assert.equal(inc.archivedCount, 1)
  assert.equal(seenCalls, 0)
  const entry51 = await store.getProcessedEntry('acc-1', 'inbox', 500, 51)
  assert.equal(entry51?.truncated, true)
  assert.equal(entry51?.markAsReadStatus, 'skipped')

  // O2: Backfill targeting rule-low must NOT match UID 52 because rule-high wins exclusively!
  const bf = await backfillFolder(
    {
      config,
      accountId: 'acc-1',
      folder: config.accounts[0].folders[0],
      client,
      dateSince: '2026-12-20',
      dateUntil: '2026-12-26',
      targetRuleId: 'rule-low'
    },
    { store, cli, intents, notify: async () => ({ delivered: true }) }
  )
  assert.equal(bf.skippedOtherRuleCount, 1)
  assert.equal(bf.archivedCount, 0)
  assert.equal(cliCalls, 0)
  // Backfill must never advance or rewind daily lastUid.
  assert.equal((await store.loadCursor('acc-1', 'inbox'))?.lastUid, 51)
})

test('reuses committed archive on crash recovery and does not blindly resend interrupted sending records', async () => {
  const root = await makeRoot('sync-recovery')
  const { store, intents, config } = createHarness(root)
  await store.saveCursor({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-1',
    folderId: 'inbox',
    uidValidity: 500,
    lastUid: 10,
    initialized: true,
    processedKeys: [],
    updatedAt: '2026-12-26T02:00:00.000Z'
  })

  // Pre-commit archive on disk without saving dispatch record (simulates crash right after rename).
  const preArchived = await archiveMessage({
    profile: config.archiveProfiles[0],
    source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 500, uid: 11 },
    matchedRuleId: 'rule-high',
    parsedMail: makeParsed(11, 'priority crash'),
    internalDate: '2026-12-26T01:00:00Z'
  })

  let notified = 0
  const cli: OrcaCliClient = {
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
  const summaries = new Map<number, MailSummary>([
    [11, makeSummary(11, 'priority crash')],
    [12, makeSummary(12, 'priority sending')]
  ])
  const client = createFakeClient({
    examine: () => ({ folder: 'INBOX', exists: 12, uidValidity: 500, uidNext: 13 }),
    searchUidsAfter: (after) => [11, 12].filter((u) => u > after),
    summaries,
    markAsSeen: () => ({ marked: false, error: 'READ-ONLY' })
  })

  // Pre-seed UID 12 as interrupted `sending` record.
  await store.saveDispatchRecord({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'rec-sending-12',
    archiveId: 'arch-12',
    archiveDir: preArchived.archiveDir,
    metaPath: preArchived.metaPath,
    ruleId: 'rule-high',
    targetId: 't-local',
    targetKind: 'local',
    status: 'sending',
    markAsReadStatus: 'skipped',
    markAsReadError: null,
    error: null,
    createdAt: '2026-12-26T01:00:00Z',
    updatedAt: '2026-12-26T01:00:00Z'
  })
  await store.putProcessedEntry('acc-1', 'inbox', 500, 12, {
    key: 'acc-1:inbox:500:12',
    archiveId: 'arch-12',
    archiveDir: preArchived.archiveDir,
    metaPath: preArchived.metaPath,
    ruleId: 'rule-high',
    recordId: 'rec-sending-12',
    status: 'sending',
    truncated: false,
    markAsReadStatus: 'skipped',
    updatedAt: '2026-12-26T01:00:00Z'
  })

  const res = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client,
    deps: {
      store,
      cli,
      intents,
      notify: async () => {
        notified += 1
        return { delivered: true }
      }
    }
  })

  // UID 11 reused pre-committed archive, dispatch accepted even though markAsSeen failed.
  assert.equal(res.reusedArchiveCount, 1)
  assert.equal(notified, 1)
  const entry11 = await store.getProcessedEntry('acc-1', 'inbox', 500, 11)
  assert.equal(entry11?.status, 'accepted')
  assert.equal(entry11?.markAsReadStatus, 'failed')

  // UID 12 converted from `sending` to `uncertain` without re-dispatching.
  assert.equal((await store.getDispatchRecord('rec-sending-12'))?.status, 'uncertain')
  assert.equal(res.skippedDuplicateCount, 1)
  assert.equal(res.nextLastUid, 12)
})

test('aborts batch on mid-batch UIDVALIDITY change, honors per-rule fetch limit, and propagates incomplete MIME (O3)', async () => {
  const root = await makeRoot('sync-r1-fixes')
  const { store, intents, config } = createHarness(root, { maxMessageBytes: 1024 })
  await store.saveCursor({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-1',
    folderId: 'inbox',
    uidValidity: 500,
    lastUid: 10,
    initialized: true,
    processedKeys: [],
    updatedAt: '2026-12-26T02:00:00.000Z'
  })

  // B05: UIDVALIDITY flips right after UID 11 markAsSeen -> UID 12 must NOT be processed with stale summary.
  let examineCount = 0
  const processedFull: number[] = []
  const cli: OrcaCliClient = {
    async listBots() {
      return []
    },
    async listBotChats() {
      return []
    },
    async sendHandoff() {
      return { status: 'accepted', receiptId: 'r-ok' }
    }
  }
  const uvFlipClient = createFakeClient({
    examine: () => {
      examineCount += 1
      return { folder: 'INBOX', exists: 12, uidValidity: examineCount >= 2 ? 777 : 500, uidNext: 13 }
    },
    searchUidsAfter: (after) => [11, 12].filter((u) => u > after),
    summaries: new Map([
      [11, makeSummary(11, 'priority 11')],
      [12, makeSummary(12, 'priority 12')]
    ]),
    full: (uid) => {
      processedFull.push(uid)
      return makeParsed(uid, `priority ${uid}`)
    },
    markAsSeen: () => ({ marked: true })
  })
  const uvFlipRes = await syncFolder({
    config,
    accountId: 'acc-1',
    folder: config.accounts[0].folders[0],
    client: uvFlipClient,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  assert.equal(uvFlipRes.uidValidityChanged, true)
  assert.equal(uvFlipRes.status, 'incomplete')
  assert.deepEqual(processedFull, [11])

  // M06: high-priority rule (1 KiB) evaluates 2 KiB message via bounded part fetch, NOT low-priority 4 KiB full fetch.
  const m06Config: RouterConfig = {
    ...config,
    archiveProfiles: [
      { ...config.archiveProfiles[0], id: 'small', maxMessageBytes: 1024 },
      { ...config.archiveProfiles[0], id: 'large', maxMessageBytes: 4096 }
    ],
    rules: [
      {
        ...config.rules[0],
        id: 'r-small',
        priority: 1,
        archiveProfileId: 'small',
        conditions: [{ field: 'body', operator: 'contains', value: 'hit' }]
      },
      {
        ...config.rules[1],
        id: 'r-large',
        priority: 2,
        archiveProfileId: 'large',
        conditions: [{ field: 'body', operator: 'contains', value: 'other' }]
      }
    ]
  }
  const trace: string[] = []
  const m06Client = createFakeClient({
    examine: () => ({ folder: 'INBOX', exists: 20, uidValidity: 500, uidNext: 21 }),
    searchUidsAfter: () => [20],
    summaries: new Map([[20, makeSummary(20, 'neutral', 2048)]]),
    full: (uid) => {
      trace.push(`full:${uid}`)
      return makeParsed(uid, 'neutral')
    },
    bodyParts: (uid, opts) => {
      trace.push(`part:${uid}:${opts.maxBytes}`)
      return {
        uid,
        plainText: 'hit inside bounded body',
        html: null,
        searchableText: 'hit inside bounded body',
        bodyTruncated: false,
        warnings: []
      }
    }
  })
  await store.saveCursor({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-1',
    folderId: 'inbox',
    uidValidity: 500,
    lastUid: 19,
    initialized: true,
    processedKeys: [],
    updatedAt: '2026-12-26T02:00:00.000Z'
  })
  await syncFolder({
    config: m06Config,
    accountId: 'acc-1',
    folder: m06Config.accounts[0].folders[0],
    client: m06Client,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  assert.deepEqual(trace, ['part:20:1024'])

  // M08 + N04: incomplete MIME (`complete: false`) with `markAsRead: false` marks archived `truncated: true` and `markAsReadStatus: 'skipped'`.
  const m08Config: RouterConfig = {
    ...config,
    rules: [{ ...config.rules[0], markAsRead: false }]
  }
  const m08Client = createFakeClient({
    examine: () => ({ folder: 'INBOX', exists: 30, uidValidity: 500, uidNext: 31 }),
    searchUidsAfter: () => [30],
    summaries: new Map([[30, makeSummary(30, 'priority incomplete-mime', 200)]]),
    full: (uid) => ({
      ...makeParsed(uid, 'priority incomplete-mime'),
      complete: false,
      warnings: ['attachment_limit_exceeded: omitted']
    })
  })
  await store.saveCursor({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-1',
    folderId: 'inbox',
    uidValidity: 500,
    lastUid: 29,
    initialized: true,
    processedKeys: [],
    updatedAt: '2026-12-26T02:00:00.000Z'
  })
  await syncFolder({
    config: m08Config,
    accountId: 'acc-1',
    folder: m08Config.accounts[0].folders[0],
    client: m08Client,
    deps: { store, cli, intents, notify: async () => ({ delivered: true }) }
  })
  const entry30 = await store.getProcessedEntry('acc-1', 'inbox', 500, 30)
  assert.equal(entry30?.truncated, true)
  assert.equal(entry30?.markAsReadStatus, 'skipped')

  // M05: targeted backfill for rule-low must NOT resume a pending record owned by rule-high.
  const preBundle = await archiveMessage({
    profile: config.archiveProfiles[0],
    source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 500, uid: 40 },
    matchedRuleId: 'rule-high',
    parsedMail: makeParsed(40, 'priority pending'),
    internalDate: '2026-12-26T01:00:00Z'
  })
  await store.saveDispatchRecord({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'rec-pending-40',
    archiveId: preBundle.archiveId,
    archiveDir: preBundle.archiveDir,
    metaPath: preBundle.metaPath,
    ruleId: 'rule-high',
    targetId: 't-local',
    targetKind: 'local',
    status: 'pending',
    markAsReadStatus: 'skipped',
    markAsReadError: null,
    error: null,
    createdAt: '2026-12-26T01:00:00Z',
    updatedAt: '2026-12-26T01:00:00Z',
    targetSnapshot: { id: 't-local', kind: 'local', notify: true }
  })
  await store.putProcessedEntry('acc-1', 'inbox', 500, 40, {
    key: 'acc-1:inbox:500:40',
    archiveId: preBundle.archiveId,
    archiveDir: preBundle.archiveDir,
    metaPath: preBundle.metaPath,
    ruleId: 'rule-high',
    recordId: 'rec-pending-40',
    status: 'pending',
    truncated: false,
    markAsReadStatus: 'skipped',
    updatedAt: '2026-12-26T01:00:00Z'
  })
  let m05Notified = 0
  const bfM05 = await backfillFolder(
    {
      config,
      accountId: 'acc-1',
      folder: config.accounts[0].folders[0],
      client: createFakeClient({
        examine: () => ({ folder: 'INBOX', exists: 40, uidValidity: 500, uidNext: 41 }),
        searchUidsSince: () => [40],
        summaries: new Map([[40, makeSummary(40, 'priority pending')]])
      }),
      dateSince: '2026-12-20',
      dateUntil: '2026-12-26',
      targetRuleId: 'rule-low'
    },
    {
      store,
      cli,
      intents,
      notify: async () => {
        m05Notified += 1
        return { delivered: true }
      }
    }
  )
  assert.equal(bfM05.skippedOtherRuleCount, 1)
  assert.equal(m05Notified, 0)
  assert.equal((await store.getDispatchRecord('rec-pending-40'))?.status, 'pending')
})
