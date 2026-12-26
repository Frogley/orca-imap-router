export const PLUGIN_ID = 'imap-router' as const
export const PLUGIN_VERSION = '0.1.1' as const
export const STORAGE_SCHEMA_VERSION = 1 as const
export const ARCHIVE_SCHEMA_VERSION = 1 as const
export const PROTOCOL_VERSION = 1 as const

export const DEFAULT_POLL_INTERVAL_MINUTES = 5
export const MIN_POLL_INTERVAL_MINUTES = 1
export const MAX_POLL_INTERVAL_MINUTES = 1440
export const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024
export const DEFAULT_SUBDIRECTORY_TEMPLATE =
  '{YYYY-MM}/{YYYYMMDD_HHMMSS}_{subject}_{shortId}'

export const STORAGE_KEYS = {
  config: 'router.v1.config',
  cursorPrefix: 'router.v1.cursor.',
  processedPrefix: 'router.v1.processed.',
  dispatchPrefix: 'router.v1.dispatch.',
  migration: 'router.v1.migration'
} as const

export type ProviderPresetId =
  | '163'
  | '126'
  | 'qq'
  | 'exmail'
  | 'qiye163'
  | 'qiyealiyun'
  | 'aliyun'
  | 'feishu'
  | 'gmail'
  | 'outlook'
  | 'icloud'
  | 'fastmail'
  | 'zoho'
  | 'yahoo'
  | 'custom'

export type TlsMode = 'tls' | 'starttls'
export type SyncMode = 'auto' | 'poll' | 'manual'
export type EffectiveSyncMode = 'idle' | 'poll' | 'manual'
export type ProxyProtocol = 'http' | 'https' | 'socks5'

export type ProxyConfig = {
  protocol: ProxyProtocol
  host: string
  port: number
  secretRef?: string
}

export type FolderConfig = {
  id: string
  name: string
  enabled: boolean
}

export type AccountConfig = {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  id: string
  label: string
  enabled: boolean
  preset: ProviderPresetId
  host: string
  port: number
  tlsMode: TlsMode
  username: string
  secretRef: string
  sendImapId: boolean
  syncMode: SyncMode
  pollIntervalMinutes: number
  folders: FolderConfig[]
  proxy?: ProxyConfig
}

export type MatchCondition =
  | {
      field: 'subject' | 'body' | 'attachmentName'
      operator: 'contains' | 'regex'
      value: string
    }
  | {
      field: 'attachmentExtension'
      operator: 'in'
      values: string[]
    }
  | {
      field: 'hasAttachment'
      operator: 'equals'
      value: boolean
    }

export type BotChatMode = 'new' | 'home' | 'existing'

export type DispatchTarget =
  | {
      id: string
      kind: 'local'
      notify: boolean
    }
  | {
      id: string
      kind: 'bot'
      botName: string
      chatMode: BotChatMode
      chatId?: string
      promptTemplate: string
    }
  | {
      id: string
      kind: 'session'
      sessionId: string
      promptTemplate: string
    }
  | {
      id: string
      kind: 'automation'
      automationId: string
    }
  | {
      id: string
      kind: 'webhook'
      endpointRef: string
      signingSecretRef: string
    }

export type DispatchTargetKind = DispatchTarget['kind']

export type RoutingRule = {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  id: string
  name: string
  enabled: boolean
  priority: number
  accountId: string
  folderIds: string[]
  allowedSenders: string[]
  blockedSenders: string[]
  matchMode: 'all' | 'any'
  conditions: MatchCondition[]
  archiveProfileId: string
  markAsRead: boolean
  target: DispatchTarget
}

export type ArchiveProfile = {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  id: string
  name: string
  rootDirectory: string
  subdirectoryTemplate: string
  extractLinks: boolean
  saveInlineParts: boolean
  maxMessageBytes: number
}

export type CursorState = {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  accountId: string
  folderId: string
  uidValidity: number
  lastUid: number
  initialized: boolean
  processedKeys: string[]
  updatedAt: string
}

export type DispatchStatus =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'failed'
  | 'uncertain'
  | 'skipped'

export type MarkAsReadStatus = 'not_requested' | 'marked' | 'failed' | 'skipped'

export type DispatchRecord = {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  id: string
  archiveId: string
  archiveDir: string
  metaPath: string
  ruleId: string
  targetId: string
  targetKind: DispatchTargetKind
  status: DispatchStatus
  markAsReadStatus: MarkAsReadStatus
  markAsReadError: string | null
  error: string | null
  createdAt: string
  updatedAt: string
}

export type MailMetaAttachment = {
  partId: string
  originalFilename: string | null
  relativePath: string
  contentType: string
  sizeBytes: number
  sha256: string
}

export type MailMetaInlinePart = MailMetaAttachment & {
  contentId: string | null
}

export type MailMetaLink = {
  url: string
  source: 'plain' | 'html'
  label?: string
}

export type MailMetaV1 = {
  schemaVersion: typeof ARCHIVE_SCHEMA_VERSION
  archiveId: string
  archivedAt: string
  truncated: boolean
  truncationReason?: string | null
  source: {
    accountId: string
    folderId: string
    folder: string
    uidValidity: number
    uid: number
  }
  message: {
    messageId: string | null
    subject: string
    from: {
      name: string
      address: string
    }
    headerDate: string | null
    internalDate: string | null
  }
  body: {
    plainTextPath: string | null
    htmlPath: string | null
  }
  attachments: MailMetaAttachment[]
  inlineParts: MailMetaInlinePart[]
  links: MailMetaLink[]
  matchedRuleId: string
  warnings: string[]
}

export type SecretProtectionStatus = 'os-keyring' | 'unavailable'

export type DiagnosticMessagePreview = {
  uid: number
  subject: string
  fromAddress: string
  headerDate: string | null
  internalDate: string | null
  sizeBytes: number | null
  structureStatus: 'available' | 'unknown'
  attachmentCount: number
}

export type DiagnosticIdHandshake = {
  attempted: boolean
  status: 'ok' | 'unsupported' | 'skipped' | 'failed'
  detail: string | null
}

export type DiagnosticErrorCode =
  | 'invalid_input'
  | 'auth_failed'
  | 'network_failed'
  | 'protocol_failed'
  | 'timeout'

export type ConnectionTestInput = {
  preset: ProviderPresetId
  host: string
  port: number
  tlsMode: TlsMode
  username: string
  password: string
  folder: string
  sendImapId: boolean
  proxyUrl?: string
  dateSince?: string
  dateUntil?: string
  previewLimit?: number
}

export type ConnectionTestResult = {
  ok: boolean
  host: string
  port: number
  tlsMode: TlsMode
  folder: string
  latencyMs: number
  exists: number | null
  uidValidity: number | null
  uidNext: number | null
  idleSupported: boolean | null
  recommendedMode: 'idle' | 'poll' | null
  recommendedModeReason: string | null
  idHandshake: DiagnosticIdHandshake
  dateRangeStatus: 'not_requested' | 'complete' | 'incomplete'
  dateRangeMatchCount: number | null
  dateRangeError: string | null
  previews: DiagnosticMessagePreview[]
  errorCode: DiagnosticErrorCode | null
  error: string | null
  testedAt: string
}

export type RouterSnapshot = {
  protocolVersion: typeof PROTOCOL_VERSION
  pluginVersion: typeof PLUGIN_VERSION
  secretProtection: SecretProtectionStatus
  configuredAccountsCount: number
  lastDiagnostic: ConnectionTestResult | null
}
