import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CoordinatorAccountStatus } from './coordinator.ts'
import {
  MAX_ACCOUNT_PAGE_BYTES,
  MAX_BROADCAST_BYTES,
  MAX_RECORD_DETAIL_BYTES,
  MAX_RECORD_PAGE_BYTES,
  MAX_RULE_PAGE_BYTES,
  MAX_SNAPSHOT_BYTES,
  buildAccountPage,
  buildRecordPage,
  buildRouterSnapshot,
  buildRulePage,
  buildStatusBarPayload,
  projectAccountStatus,
  projectAccountSummary,
  projectRecordDetail,
  serializedUtf8ByteLength,
  toDiagnosticSummaryDto
} from './snapshot.ts'
import {
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  STORAGE_SCHEMA_VERSION,
  type AccountConfig,
  type ConnectionTestResult,
  type DispatchRecord,
  type RoutingRule
} from './types.ts'

function sampleAccount(id = 'acc-1'): AccountConfig {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id,
    label: `Account ${id}`,
    enabled: true,
    preset: '163',
    host: 'imap.secret-host.example.invalid',
    port: 993,
    tlsMode: 'tls',
    username: 'secret-user@example.invalid',
    secretRef: 'imap.acc-1.auth.abc123',
    sendImapId: true,
    syncMode: 'auto',
    pollIntervalMinutes: 5,
    folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
    proxy: {
      protocol: 'socks5',
      host: 'proxy-node.example.invalid',
      port: 1080,
      secretRef: 'imap.acc-1.proxy.xyz789'
    }
  }
}

function sampleStatus(overrides: Partial<CoordinatorAccountStatus> = {}): CoordinatorAccountStatus {
  return {
    accountId: 'acc-1',
    label: 'Account 1',
    enabled: true,
    syncMode: 'auto',
    effectiveMode: 'poll',
    effectiveModeReason: 'server_no_idle',
    state: 'connecting',
    watchedFolderIds: ['inbox'],
    idleSupported: null,
    attempt: 0,
    lastCheckAt: null,
    lastSuccessAt: null,
    nextRetryAt: null,
    lastError: null,
    ...overrides
  }
}

test('projects account summaries and snapshots strictly without leaking host, port, username, proxy, secretRef, or raw errors', () => {
  const account = sampleAccount()
  const runtime = sampleStatus({
    lastError:
      'LOGIN failed for secret-user@example.invalid at imap.secret-host.example.invalid:993 via proxy-node.example.invalid:1080'
  })
  const summary = projectAccountSummary(account, runtime)
  const summaryJson = JSON.stringify(summary)

  for (const forbidden of [
    'imap.secret-host.example.invalid',
    '993',
    'secret-user@example.invalid',
    'proxy-node.example.invalid',
    '1080',
    'imap.acc-1.auth.abc123',
    'imap.acc-1.proxy.xyz789',
    'LOGIN failed'
  ]) {
    assert.equal(summaryJson.includes(forbidden), false, `account summary leaked "${forbidden}"`)
  }
  assert.equal(summary.hasProxy, true)
  assert.equal(summary.runtime?.effectiveModeReason, 'detecting')

  const diag: ConnectionTestResult = {
    ok: false,
    host: 'imap.secret-host.example.invalid',
    port: 993,
    tlsMode: 'tls',
    folder: 'SecretFolder',
    latencyMs: 120,
    exists: 5,
    uidValidity: 10,
    uidNext: 15,
    idleSupported: false,
    recommendedMode: 'poll',
    recommendedModeReason: '未声明 IDLE',
    idHandshake: { attempted: true, status: 'failed', detail: 'RAW_SERVER_DETAIL' },
    dateRangeStatus: 'complete',
    dateRangeMatchCount: 2,
    dateRangeError: null,
    previews: [
      {
        uid: 14,
        subject: 'Private Subject',
        fromAddress: 'peer@example.invalid',
        headerDate: null,
        internalDate: null,
        sizeBytes: 100,
        structureStatus: 'available',
        attachmentCount: 0
      }
    ],
    errorCode: 'auth_failed',
    error: 'RAW AUTH ERR secret-user@example.invalid',
    testedAt: '2026-12-26T10:00:00.000Z'
  }

  const diagDto = toDiagnosticSummaryDto(diag)
  const diagJson = JSON.stringify(diagDto)
  for (const forbidden of [
    'imap.secret-host.example.invalid',
    '993',
    'SecretFolder',
    'RAW_SERVER_DETAIL',
    'Private Subject',
    'peer@example.invalid',
    'RAW AUTH ERR'
  ]) {
    assert.equal(diagJson.includes(forbidden), false, `diagnostic summary leaked "${forbidden}"`)
  }

  const snap = buildRouterSnapshot({
    configRevision: 3,
    secretProtection: 'os-keyring',
    configuredAccountsCount: 1,
    enabledAccountsCount: 1,
    rulesCount: 2,
    archiveProfilesCount: 1,
    accountStatuses: [runtime],
    activeJobs: [],
    lastDiagnostic: diag,
    configWarning: null,
    stopping: false,
    nowIso: '2026-12-26T10:00:00.000Z'
  })
  assert.equal(snap.protocolVersion, PROTOCOL_VERSION)
  assert.equal(snap.pluginVersion, PLUGIN_VERSION)
  assert.equal(snap.errorAccountsCount, 1)
  assert.ok(serializedUtf8ByteLength(snap) <= MAX_SNAPSHOT_BYTES)
})

test('maps single-folder auto mode with unknown idleSupported to detecting and preserves real degradation reasons', () => {
  assert.equal(
    projectAccountStatus(sampleStatus({ state: 'connecting', idleSupported: null })).effectiveModeReason,
    'detecting'
  )
  assert.equal(
    projectAccountStatus(
      sampleStatus({
        state: 'idling',
        effectiveMode: 'idle',
        effectiveModeReason: 'server_supports_idle',
        idleSupported: true
      })
    ).effectiveModeReason,
    'server_supports_idle'
  )
  assert.equal(
    projectAccountStatus(
      sampleStatus({
        state: 'polling',
        effectiveMode: 'poll',
        effectiveModeReason: 'server_no_idle',
        idleSupported: false
      })
    ).effectiveModeReason,
    'server_no_idle'
  )
  assert.equal(
    projectAccountStatus(
      sampleStatus({
        state: 'polling',
        effectiveMode: 'poll',
        effectiveModeReason: 'multi_folder_poll',
        watchedFolderIds: ['inbox', 'alt'],
        idleSupported: true
      })
    ).effectiveModeReason,
    'multi_folder_poll'
  )
  assert.equal(
    projectAccountStatus(
      sampleStatus({
        state: 'polling',
        effectiveMode: 'poll',
        effectiveModeReason: 'idle_rejected',
        idleSupported: false
      })
    ).effectiveModeReason,
    'idle_rejected'
  )
})

test('enforces strict UTF-8 byte budgets across snapshot, accounts, rules, records, and detail DTOs', () => {
  const manyAccounts = Array.from({ length: 100 }, (_, i) => ({
    ...sampleAccount(`acc-${i}`),
    label: '汉字账号名称'.repeat(20)
  }))
  const statusMap = new Map<string, CoordinatorAccountStatus>()
  const statuses: CoordinatorAccountStatus[] = manyAccounts.map((acc) => {
    const st = sampleStatus({
      accountId: acc.id,
      label: acc.label,
      state: 'reconnecting',
      lastError: 'connection timeout'
    })
    statusMap.set(acc.id, st)
    return st
  })

  const snap = buildRouterSnapshot({
    configRevision: 10,
    secretProtection: 'os-keyring',
    configuredAccountsCount: manyAccounts.length,
    enabledAccountsCount: manyAccounts.length,
    rulesCount: 50,
    archiveProfilesCount: 5,
    accountStatuses: statuses,
    activeJobs: Array.from({ length: 10 }, (_, i) => ({
      jobId: `job-${i}`,
      kind: 'backfill' as const,
      accountId: `acc-${i}`,
      status: 'running' as const,
      processedCount: i,
      archivedCount: i,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      failedCount: 0,
      summary: '正在执行补扫任务'.repeat(30),
      errorSummary: '部分失败'.repeat(20),
      startedAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:01:00.000Z',
      finishedAt: null
    })),
    lastDiagnostic: null,
    configWarning: '告警'.repeat(100),
    stopping: false,
    nowIso: '2026-12-26T10:01:00.000Z',
    maxBytes: 1200
  })
  assert.ok(serializedUtf8ByteLength(snap) <= 1200)
  assert.equal(snap.degraded, true)

  const accPage = buildAccountPage({
    accounts: manyAccounts,
    statuses: statusMap,
    configRevision: 10,
    cursor: '0',
    limit: 100,
    maxBytes: 2048
  })
  assert.ok(serializedUtf8ByteLength(accPage) <= 2048)
  assert.ok(accPage.nextCursor !== null)
  assert.equal(accPage.truncatedByBudget, true)
  assert.ok(accPage.items.length < manyAccounts.length)

  const rules: RoutingRule[] = Array.from({ length: 60 }, (_, i) => ({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: `rule-${i}`,
    name: `规则名称-${i}-`.repeat(10),
    enabled: true,
    priority: i * 10,
    accountId: 'acc-0',
    folderIds: [],
    allowedSenders: [],
    blockedSenders: [],
    matchMode: 'all',
    conditions: [],
    archiveProfileId: 'profile-1',
    markAsRead: false,
    target: {
      id: `t-${i}`,
      kind: 'bot',
      botName: 'demo-bot',
      chatMode: 'new',
      promptTemplate: '模板内容'.repeat(2000)
    }
  }))
  const rulePage = buildRulePage({
    rules,
    configRevision: 5,
    cursor: '0',
    limit: 60
  })
  assert.ok(serializedUtf8ByteLength(rulePage) <= MAX_RULE_PAGE_BYTES)
  assert.ok(serializedUtf8ByteLength(rulePage) <= MAX_BROADCAST_BYTES)
  assert.ok(rulePage.nextCursor !== null)

  const records: DispatchRecord[] = Array.from({ length: 60 }, (_, i) => ({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: `rec-${i}`,
    archiveId: 'a'.repeat(64),
    archiveDir: `/archive/2026-12/${'目录'.repeat(30)}-${i}`,
    metaPath: `/archive/2026-12/${'目录'.repeat(30)}-${i}/mail-meta.json`,
    ruleId: 'rule-1',
    targetId: 't-1',
    targetKind: 'bot',
    status: 'uncertain',
    markAsReadStatus: 'skipped',
    markAsReadError: 'RAW ERROR secret-user@example.invalid',
    error: 'RAW CLI STDOUT secret-host.example.invalid',
    errorCode: 'cli_timeout',
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:10.000Z',
    targetSnapshot: {
      id: 't-1',
      kind: 'bot',
      botName: 'demo-bot',
      chatMode: 'new',
      promptTemplate: '超大模板'.repeat(40000)
    },
    requestId: 'req-replay-1',
    truncated: true
  }))

  const recordPage = buildRecordPage({
    records,
    offset: 0,
    total: 60,
    maxBytes: 2048
  })
  assert.ok(serializedUtf8ByteLength(recordPage) <= 2048)
  assert.ok(recordPage.nextCursor !== null)
  assert.equal(JSON.stringify(recordPage).includes('RAW CLI STDOUT'), false)
  assert.equal(JSON.stringify(recordPage).includes('req-replay-1'), false)

  const detail = projectRecordDetail(records[0])
  assert.ok(serializedUtf8ByteLength(detail) <= MAX_RECORD_DETAIL_BYTES)
  assert.equal(detail.isUncertain, true)
  assert.equal(detail.hasRetryRequestId, true)
  assert.equal(JSON.stringify(detail).includes('RAW CLI STDOUT'), false)
  assert.equal(JSON.stringify(detail).includes('RAW ERROR'), false)

  const fullAccPage = buildAccountPage({
    accounts: manyAccounts.slice(0, 5),
    statuses: statusMap,
    configRevision: 10
  })
  assert.ok(serializedUtf8ByteLength(fullAccPage) <= MAX_ACCOUNT_PAGE_BYTES)

  const fullRecPage = buildRecordPage({
    records: records.slice(0, 5),
    offset: 0,
    total: 5
  })
  assert.ok(serializedUtf8ByteLength(fullRecPage) <= MAX_RECORD_PAGE_BYTES)
})

test('status bar payload stays within 64-char text and 256-char tooltip limits', () => {
  const snap = buildRouterSnapshot({
    configRevision: 1,
    secretProtection: 'unavailable',
    configuredAccountsCount: 2,
    enabledAccountsCount: 2,
    rulesCount: 1,
    archiveProfilesCount: 1,
    accountStatuses: [
      sampleStatus({ accountId: 'a1', label: 'A1', state: 'idling', effectiveMode: 'idle', effectiveModeReason: 'server_supports_idle', idleSupported: true }),
      sampleStatus({ accountId: 'a2', label: 'A2', state: 'auth_failed', lastError: 'auth failed' })
    ],
    activeJobs: [],
    lastDiagnostic: null,
    configWarning: 'warn',
    stopping: false,
    nowIso: '2026-12-26T10:00:00.000Z'
  })
  const bar = buildStatusBarPayload(snap)
  assert.equal(bar.id, 'imap-status')
  assert.equal(bar.icon, 'activity')
  assert.equal(bar.tone, 'danger')
  assert.ok(bar.text.length <= 64)
  assert.ok(bar.tooltip.length <= 256)
})
