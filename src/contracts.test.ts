import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  detectStorageSchemaVersion,
  hasEmptyConditions,
  isPhase2DispatchTarget,
  isSafeRelativePath,
  isSupportedStorageVersion,
  requiresProxyReauthorization,
  requiresReauthorization,
  serializeMailMetaV1,
  toAccountEditDto,
  validateAccountConfig,
  validateArchiveProfile,
  validateCursorState,
  validateDispatchRecord,
  validateMailMetaV1,
  validatePhase2RoutingRule,
  validateRouterConfig,
  validateRoutingRule,
  validateSubdirectoryTemplate
} from './contracts.ts'
import {
  ARCHIVE_SCHEMA_VERSION,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_POLL_INTERVAL_MINUTES,
  DEFAULT_SUBDIRECTORY_TEMPLATE,
  STORAGE_SCHEMA_VERSION,
  type AccountConfig,
  type ArchiveProfile,
  type CursorState,
  type DispatchRecord,
  type MailMetaV1,
  type RoutingRule
} from './types.ts'

function baseAccount(): AccountConfig {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'acc-demo',
    label: 'Demo Account',
    enabled: true,
    preset: '163',
    host: 'imap.163.com',
    port: 993,
    tlsMode: 'tls',
    username: 'user@example.com',
    secretRef: 'imap.acc-demo.auth',
    sendImapId: true,
    syncMode: 'auto',
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    folders: [{ id: 'inbox', name: 'INBOX', enabled: true }]
  }
}

function baseRule(): RoutingRule {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'rule-1',
    name: 'Archive notices',
    enabled: true,
    priority: 10,
    accountId: 'acc-demo',
    folderIds: ['inbox'],
    allowedSenders: [],
    blockedSenders: [],
    matchMode: 'all',
    conditions: [{ field: 'subject', operator: 'contains', value: 'Report' }],
    archiveProfileId: 'profile-default',
    markAsRead: false,
    target: {
      id: 'target-local',
      kind: 'local',
      notify: true
    }
  }
}

function baseProfile(): ArchiveProfile {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'profile-default',
    name: 'Default Archive',
    rootDirectory: 'archives/mail',
    subdirectoryTemplate: DEFAULT_SUBDIRECTORY_TEMPLATE,
    extractLinks: true,
    saveInlineParts: false,
    maxMessageBytes: DEFAULT_MAX_MESSAGE_BYTES
  }
}

function baseMailMeta(): MailMetaV1 {
  return {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    archiveId: 'archive-001',
    archivedAt: '2026-12-01T08:00:00Z',
    truncated: false,
    truncationReason: null,
    source: {
      accountId: 'acc-demo',
      folderId: 'inbox',
      folder: 'INBOX',
      uidValidity: 100,
      uid: 42
    },
    message: {
      messageId: '<msg-42@example.invalid>',
      subject: 'Sample Report',
      from: {
        name: 'Sender',
        address: 'sender@example.invalid'
      },
      headerDate: '2026-12-01T07:59:00Z',
      internalDate: '2026-12-01T08:00:00Z'
    },
    body: {
      plainTextPath: 'body.txt',
      htmlPath: null
    },
    attachments: [
      {
        partId: '2',
        originalFilename: 'report.pdf',
        relativePath: 'attachments/report.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1234,
        sha256: 'a'.repeat(64)
      }
    ],
    inlineParts: [],
    links: [
      {
        url: 'https://example.org/docs/guide',
        source: 'plain'
      }
    ],
    matchedRuleId: 'rule-1',
    warnings: []
  }
}

test('validates AccountConfig with syncMode, pollIntervalMinutes bounds, and secret exclusions', () => {
  const valid = validateAccountConfig(baseAccount())
  assert.equal(valid.ok, true)

  for (const mode of ['auto', 'poll', 'manual'] as const) {
    assert.equal(validateAccountConfig({ ...baseAccount(), syncMode: mode }).ok, true)
  }

  assert.equal(validateAccountConfig({ ...baseAccount(), pollIntervalMinutes: 1 }).ok, true)
  assert.equal(validateAccountConfig({ ...baseAccount(), pollIntervalMinutes: 1440 }).ok, true)
  assert.equal(validateAccountConfig({ ...baseAccount(), pollIntervalMinutes: 0 }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), pollIntervalMinutes: 1441 }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), pollIntervalMinutes: 5.5 }).ok, false)

  assert.equal(validateAccountConfig({ ...baseAccount(), syncMode: 'push' }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), tlsMode: 'plain' }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), password: 'secret' }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), schemaVersion: 2 }).ok, false)
})

test('validates AccountConfig proxy shape without plaintext credentials', () => {
  const withProxy = validateAccountConfig({
    ...baseAccount(),
    proxy: {
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      secretRef: 'proxy.acc-demo'
    }
  })
  assert.equal(withProxy.ok, true)

  const withPlaintext = validateAccountConfig({
    ...baseAccount(),
    proxy: {
      protocol: 'http',
      host: '127.0.0.1',
      port: 8080,
      proxyPassword: 'nope'
    }
  })
  assert.equal(withPlaintext.ok, false)
})

test('validates RoutingRule exclusive priority, markAsRead, empty condition helper, and rejects fallthrough', () => {
  const rule = baseRule()
  assert.equal(validateRoutingRule(rule).ok, true)
  assert.equal(hasEmptyConditions(rule), false)

  const catchAll = { ...rule, allowedSenders: ['  '], blockedSenders: [], conditions: [] }
  assert.equal(validateRoutingRule(catchAll).ok, true)
  assert.equal(hasEmptyConditions(catchAll), true)

  const blockedOnly = { ...rule, allowedSenders: [], blockedSenders: ['spam@example.invalid'], conditions: [] }
  assert.equal(hasEmptyConditions(blockedOnly), false)

  const withRemovedFallthrough = { ...rule, fallthrough: true }
  assert.equal(validateRoutingRule(withRemovedFallthrough).ok, false)

  const invalidRegex = {
    ...rule,
    conditions: [{ field: 'subject', operator: 'regex', value: '[unclosed' }]
  }
  assert.equal(validateRoutingRule(invalidRegex).ok, false)
})

test('validates all DispatchTarget variants including Bot chat modes and Session target', () => {
  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-bot-new',
        kind: 'bot',
        botName: 'assistant',
        chatMode: 'new',
        promptTemplate: 'Handle {archiveDir}'
      }
    }).ok,
    true
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-bot-home',
        kind: 'bot',
        botName: 'assistant',
        chatMode: 'home',
        promptTemplate: 'Handle {metaPath}'
      }
    }).ok,
    true
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-bot-existing',
        kind: 'bot',
        botName: 'assistant',
        chatMode: 'existing',
        chatId: 'chat-123',
        promptTemplate: 'Handle {subject}'
      }
    }).ok,
    true
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-bot-missing-chat',
        kind: 'bot',
        botName: 'assistant',
        chatMode: 'existing',
        promptTemplate: 'Missing chatId'
      }
    }).ok,
    false
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-bot-extra-chat',
        kind: 'bot',
        botName: 'assistant',
        chatMode: 'new',
        chatId: 'unexpected',
        promptTemplate: 'Unexpected chatId'
      }
    }).ok,
    false
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-session',
        kind: 'session',
        sessionId: 'orca_session_demo',
        promptTemplate: 'Route {archiveDir}'
      }
    }).ok,
    true
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-automation',
        kind: 'automation',
        automationId: '00000000-0000-4000-8000-000000000001'
      }
    }).ok,
    true
  )

  assert.equal(
    validateRoutingRule({
      ...baseRule(),
      target: {
        id: 't-webhook',
        kind: 'webhook',
        endpointRef: 'webhook.endpoint',
        signingSecretRef: 'webhook.signing'
      }
    }).ok,
    true
  )
})

test('validates ArchiveProfile path safety and rejects removed zip/link-download fields', () => {
  assert.equal(validateArchiveProfile(baseProfile()).ok, true)
  assert.equal(validateArchiveProfile({ ...baseProfile(), extractZip: true }).ok, false)
  assert.equal(validateArchiveProfile({ ...baseProfile(), downloadExternalLinks: true }).ok, false)
  assert.equal(validateArchiveProfile({ ...baseProfile(), maxMessageBytes: 0 }).ok, false)

  assert.equal(validateSubdirectoryTemplate('../escape/{subject}').length > 0, true)
  assert.equal(validateSubdirectoryTemplate('/abs/{subject}').length > 0, true)
  assert.equal(validateSubdirectoryTemplate('{YYYY-MM}/{unknownToken}').length > 0, true)
  assert.equal(validateSubdirectoryTemplate('{YYYY-MM}/{subject').length > 0, true)
})

test('validates safe relative paths across POSIX and Windows edge cases', () => {
  assert.equal(isSafeRelativePath('attachments/report.pdf'), true)
  assert.equal(isSafeRelativePath('body.txt'), true)
  assert.equal(isSafeRelativePath('/etc/passwd'), false)
  assert.equal(isSafeRelativePath('attachments/../secret'), false)
  assert.equal(isSafeRelativePath('attachments\\file.pdf'), false)
  assert.equal(isSafeRelativePath('C:file.pdf'), false)
  assert.equal(isSafeRelativePath('./file.pdf'), false)
  assert.equal(isSafeRelativePath('attachments/bad\x00name'), false)
})

test('validates Phase 2 routing rules, RouterConfig cross-references, AccountEditDto whitelist, and reauth rules', () => {
  const account = baseAccount()
  const profile = { ...baseProfile(), rootDirectory: '/archive-root' }
  const validRule = baseRule()

  assert.equal(isPhase2DispatchTarget(validRule.target), true)
  assert.equal(validatePhase2RoutingRule(validRule).ok, true)
  assert.equal(
    validatePhase2RoutingRule({
      ...validRule,
      conditions: [{ field: 'subject', operator: 'regex', value: '(a+)+' }]
    }).ok,
    false
  )
  assert.equal(
    validatePhase2RoutingRule({
      ...validRule,
      target: { id: 't-auto', kind: 'automation', automationId: 'auto-1' }
    }).ok,
    false
  )

  const configOk = validateRouterConfig({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    revision: 1,
    accounts: [account],
    archiveProfiles: [profile],
    rules: [validRule],
    updatedAt: '2026-12-26T00:00:00Z'
  })
  assert.equal(configOk.ok, true)

  const configBrokenRef = validateRouterConfig({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    revision: 1,
    accounts: [account],
    archiveProfiles: [profile],
    rules: [{ ...validRule, folderIds: ['missing-folder'] }],
    updatedAt: '2026-12-26T00:00:00Z'
  })
  assert.equal(configBrokenRef.ok, false)

  const dto = toAccountEditDto(
    { ...account, proxy: { protocol: 'http', host: 'proxy.example.invalid', port: 8080, secretRef: 'proxy.sec' } },
    { hasPassword: true, hasProxyAuth: true }
  )
  assert.equal('secretRef' in dto, false)
  assert.equal(dto.proxy && 'secretRef' in dto.proxy, false)
  assert.equal(dto.hasPassword, true)
  assert.equal(dto.hasProxyAuth, true)

  const renamedAccount: AccountConfig = { ...account, label: 'New Label' }
  assert.equal(requiresReauthorization(account, renamedAccount), false)
  assert.equal(requiresReauthorization(account, { ...account, host: 'other.example.invalid' }), true)
  assert.equal(requiresReauthorization(account, { ...account, port: 143 }), true)
  assert.equal(requiresReauthorization(account, { ...account, username: 'other@example.invalid' }), true)
  assert.equal(requiresReauthorization(account, { ...account, username: `${account.username} ` }), true)
  assert.equal(requiresReauthorization(account, { ...account, tlsMode: 'starttls' }), true)
  assert.equal(
    validateRouterConfig({
      schemaVersion: STORAGE_SCHEMA_VERSION,
      revision: 1,
      accounts: [{ ...account, id: 'a.b' }],
      archiveProfiles: [profile],
      rules: [],
      updatedAt: '2026-12-26T00:00:00Z'
    }).ok,
    false
  )
  assert.equal(
    requiresProxyReauthorization(
      { protocol: 'http', host: 'p1.example.invalid', port: 8080 },
      { protocol: 'http', host: 'p2.example.invalid', port: 8080 }
    ),
    true
  )
})

test('validates CursorState and DispatchRecord including re-dispatch fields and markAsReadStatus', () => {
  const cursor: CursorState = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    accountId: 'acc-demo',
    folderId: 'inbox',
    uidValidity: 123,
    lastUid: 456,
    initialized: true,
    processedKeys: ['acc-demo:inbox:123:456'],
    updatedAt: '2026-12-01T08:00:00Z'
  }
  assert.equal(validateCursorState(cursor).ok, true)
  assert.equal(validateCursorState({ ...cursor, updatedAt: 'not-a-date' }).ok, false)

  const record: DispatchRecord = {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'disp-1',
    archiveId: 'archive-001',
    archiveDir: 'archives/2026-12/archive-001',
    metaPath: 'archives/2026-12/archive-001/mail-meta.json',
    ruleId: 'rule-1',
    targetId: 'target-local',
    targetKind: 'local',
    status: 'accepted',
    markAsReadStatus: 'failed',
    markAsReadError: 'Mailbox is read-only',
    error: null,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:00:01Z'
  }
  assert.equal(validateDispatchRecord(record).ok, true)
  assert.equal(validateDispatchRecord({ ...record, markAsReadStatus: 'unknown' }).ok, false)
})

test('validates and serializes MailMetaV1 with truncation contract and version detection', () => {
  const meta = baseMailMeta()
  const serialized = serializeMailMetaV1(meta)
  const parsed = JSON.parse(serialized) as MailMetaV1
  assert.equal(parsed.matchedRuleId, 'rule-1')
  assert.equal(parsed.truncated, false)

  const truncatedValid = validateMailMetaV1({
    ...meta,
    truncated: true,
    truncationReason: 'Message exceeded 32 MiB limit'
  })
  assert.equal(truncatedValid.ok, true)

  const truncatedMissingReason = validateMailMetaV1({
    ...meta,
    truncated: true,
    truncationReason: null
  })
  assert.equal(truncatedMissingReason.ok, false)

  assert.equal(validateMailMetaV1({ ...meta, extractedFiles: [] }).ok, false)
  assert.equal(
    validateMailMetaV1({
      ...meta,
      attachments: [{ ...meta.attachments[0], relativePath: '../outside.pdf' }]
    }).ok,
    false
  )
  assert.equal(
    validateMailMetaV1({
      ...meta,
      links: [{ url: 'javascript:alert(1)', source: 'html' }]
    }).ok,
    false
  )
  assert.equal(validateMailMetaV1({ ...meta, schemaVersion: 99 }).ok, false)

  assert.equal(detectStorageSchemaVersion({ schemaVersion: 1 }), 1)
  assert.equal(detectStorageSchemaVersion({ schemaVersion: '1' }), null)
  assert.equal(isSupportedStorageVersion(1), true)
  assert.equal(isSupportedStorageVersion(2), false)
})

test('rejects circular objects, oversized regex, and invalid condition operators', () => {
  const circular: Record<string, unknown> = {
    ...baseRule()
  }
  circular.self = circular
  assert.equal(validateRoutingRule(circular).ok, false)

  const longRegex = {
    ...baseRule(),
    conditions: [{ field: 'body', operator: 'regex', value: 'a'.repeat(257) }]
  }
  assert.equal(validateRoutingRule(longRegex).ok, false)

  const badExt = {
    ...baseRule(),
    conditions: [{ field: 'attachmentExtension', operator: 'in', values: ['   '] }]
  }
  assert.equal(validateRoutingRule(badExt).ok, false)
})

test('validates MailMetaV1 rejects uppercase SHA-256 and secret keys nested deeply', () => {
  const meta = baseMailMeta()
  const upperSha = {
    ...meta,
    attachments: [{ ...meta.attachments[0], sha256: 'A'.repeat(64) }]
  }
  assert.equal(validateMailMetaV1(upperSha).ok, false)

  const nestedSecret = {
    ...meta,
    source: { ...meta.source, authCode: 'leaked' }
  }
  assert.equal(validateMailMetaV1(nestedSecret).ok, false)
})

test('rejects array-coerced enum bypasses, extra MailMetaV1 properties, and rolled-over dates', () => {
  assert.equal(validateAccountConfig({ ...baseAccount(), tlsMode: ['tls'] }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), syncMode: ['auto'] }).ok, false)
  assert.equal(validateAccountConfig({ ...baseAccount(), preset: ['163'] }).ok, false)

  const meta = baseMailMeta()
  assert.equal(
    validateMailMetaV1({ ...meta, source: { ...meta.source, extra: true } }).ok,
    false
  )
  assert.equal(
    validateMailMetaV1({ ...meta, archivedAt: '2026-02-29T00:00:00Z' }).ok,
    false
  )
  assert.equal(
    validateMailMetaV1({ ...meta, archivedAt: '2024-02-29T12:00:00Z' }).ok,
    true
  )
})

test('rejects URL/credential host, undeclared proxyUrl, non-string subdirectoryTemplate, and uppercase URL schemes', () => {
  assert.equal(
    validateAccountConfig({
      ...baseAccount(),
      host: 'imaps://u:synthetic-secret@imap.example.invalid'
    }).ok,
    false
  )
  assert.equal(
    validateAccountConfig({
      ...baseAccount(),
      proxyUrl: 'http://127.0.0.1:8080'
    }).ok,
    false
  )
  assert.equal(
    validateAccountConfig({
      ...baseAccount(),
      proxy: { protocol: 'socks5', host: 'http://127.0.0.1', port: 1080 }
    }).ok,
    false
  )
  assert.equal(
    validateArchiveProfile({
      ...baseProfile(),
      subdirectoryTemplate: ['{YYYY-MM}']
    }).ok,
    false
  )
  assert.equal(
    validateMailMetaV1({
      ...baseMailMeta(),
      links: [{ url: 'HTTPS://example.invalid/path', source: 'html' }]
    }).ok,
    false
  )
})
