import { MAX_REGEXES_PER_RULE, compileSafeRegex } from './safe-regex.ts'
import {
  ARCHIVE_SCHEMA_VERSION,
  MAX_POLL_INTERVAL_MINUTES,
  MIN_POLL_INTERVAL_MINUTES,
  STORAGE_SCHEMA_VERSION,
  type AccountConfig,
  type AccountEditDto,
  type ArchiveProfile,
  type CursorState,
  type DispatchIndexPage,
  type DispatchRecord,
  type DispatchTarget,
  type FolderConfig,
  type MailMetaAttachment,
  type MailMetaInlinePart,
  type MailMetaLink,
  type MailMetaV1,
  type MatchCondition,
  type Phase2DispatchTarget,
  type ProcessedShard,
  type ProcessedShardIndex,
  type ProxyConfig,
  type RouterConfig,
  type RoutingRule
} from './types.ts'

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] }

const VALID_PROVIDER_PRESETS = new Set([
  '163',
  '126',
  'qq',
  'exmail',
  'qiye163',
  'qiyealiyun',
  'aliyun',
  'feishu',
  'gmail',
  'outlook',
  'icloud',
  'fastmail',
  'zoho',
  'yahoo',
  'custom'
])
const VALID_TLS_MODES = new Set(['tls', 'starttls'])
const VALID_SYNC_MODES = new Set(['auto', 'poll', 'manual'])
const VALID_PROXY_PROTOCOLS = new Set(['http', 'https', 'socks5'])
const VALID_BOT_CHAT_MODES = new Set(['new', 'home', 'existing'])
const VALID_DISPATCH_STATUSES = new Set([
  'pending',
  'sending',
  'accepted',
  'failed',
  'uncertain',
  'skipped'
])
const VALID_MARK_AS_READ_STATUSES = new Set(['not_requested', 'marked', 'failed', 'skipped'])
const VALID_TARGET_KINDS = new Set(['local', 'bot', 'session', 'automation', 'webhook'])

const ALLOWED_TEMPLATE_TOKENS = new Set([
  'YYYY',
  'MM',
  'DD',
  'YYYY-MM',
  'YYYYMMDD_HHMMSS',
  'subject',
  'shortId',
  'archiveId',
  'year',
  'month',
  'date'
])

const FORBIDDEN_SECRET_FIELDS = new Set([
  'password',
  'authcode',
  'authorizationcode',
  'secret',
  'secretvalue',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'privatekey',
  'proxypassword',
  'signingsecret',
  'webhooksecret',
  'passphrase'
])

const FORBIDDEN_REMOVED_FIELDS = new Set([
  'extractzip',
  'extractedfiles',
  'downloadlinks',
  'downloadexternallinks',
  'fallthrough'
])

const SHA256_RE = /^[0-9a-f]{64}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isSafePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

const ALLOWED_MAIL_META_KEYS = new Set([
  'schemaVersion',
  'archiveId',
  'archivedAt',
  'truncated',
  'truncationReason',
  'source',
  'message',
  'body',
  'attachments',
  'inlineParts',
  'links',
  'matchedRuleId',
  'warnings'
])
const ALLOWED_SOURCE_KEYS = new Set(['accountId', 'folderId', 'folder', 'uidValidity', 'uid'])
const ALLOWED_MESSAGE_KEYS = new Set(['messageId', 'subject', 'from', 'headerDate', 'internalDate'])
const ALLOWED_FROM_KEYS = new Set(['name', 'address'])
const ALLOWED_BODY_KEYS = new Set(['plainTextPath', 'htmlPath'])
const ALLOWED_ATTACHMENT_KEYS = new Set([
  'partId',
  'originalFilename',
  'relativePath',
  'contentType',
  'sizeBytes',
  'sha256'
])
const ALLOWED_INLINE_KEYS = new Set([...ALLOWED_ATTACHMENT_KEYS, 'contentId'])
const ALLOWED_LINK_KEYS = new Set(['url', 'source', 'label'])

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  errors: string[]
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix ? `${prefix}.${key}` : key}: unexpected additional property`)
    }
  }
}

function isExactStringIn(value: unknown, set: ReadonlySet<string>): value is string {
  return typeof value === 'string' && set.has(value)
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/
  )
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (!isValidCalendarDate(year, month, day)) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  if (match[8] !== undefined && match[9] !== undefined) {
    const tzHour = Number(match[8])
    const tzMinute = Number(match[9])
    if (tzHour > 23 || tzMinute > 59) return false
  }
  return Number.isFinite(Date.parse(value))
}

function scanForbiddenFields(
  value: unknown,
  pathPrefix: string,
  errors: string[],
  seen = new Set<unknown>()
): void {
  if (typeof value !== 'object' || value === null) return
  if (seen.has(value)) {
    errors.push(`${pathPrefix}: circular reference is not allowed`)
    return
  }
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForbiddenFields(item, `${pathPrefix}[${index}]`, errors, seen))
    return
  }
  for (const [key, nested] of Object.entries(value)) {
    const lower = key.toLowerCase()
    const fieldPath = pathPrefix ? `${pathPrefix}.${key}` : key
    if (FORBIDDEN_SECRET_FIELDS.has(lower)) {
      errors.push(`${fieldPath}: plaintext secret field is forbidden`)
    }
    if (FORBIDDEN_REMOVED_FIELDS.has(lower)) {
      errors.push(`${fieldPath}: unsupported or removed field is forbidden`)
    }
    scanForbiddenFields(nested, fieldPath, errors, seen)
  }
}

function validateSchemaVersion(
  input: Record<string, unknown>,
  expected: number,
  errors: string[]
): boolean {
  const version = input.schemaVersion
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    errors.push('schemaVersion: must be an integer')
    return false
  }
  if (version > expected) {
    errors.push(`schemaVersion: unsupported newer schema version ${version} (max ${expected})`)
    return false
  }
  if (version !== expected) {
    errors.push(`schemaVersion: expected ${expected}, got ${version}`)
    return false
  }
  return true
}

export function isSafeRelativePath(value: string): boolean {
  if (!value || value.trim() !== value) return false
  if (CONTROL_CHAR_RE.test(value)) return false
  if (value.startsWith('/') || value.startsWith('\\')) return false
  if (value.includes('\\')) return false
  if (WINDOWS_DRIVE_RE.test(value)) return false
  const segments = value.split('/')
  if (segments.length === 0) return false
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false
  }
  return true
}

export function validateSubdirectoryTemplate(template: string): string[] {
  const errors: string[] = []
  if (!isNonEmptyString(template)) {
    errors.push('subdirectoryTemplate: must be a non-empty string')
    return errors
  }
  if (!isSafeRelativePath(template)) {
    errors.push('subdirectoryTemplate: must be a safe relative path without ".." or absolute prefix')
  }
  const tokenRe = /\{([^}]*)\}/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(template)) !== null) {
    if (!ALLOWED_TEMPLATE_TOKENS.has(match[1])) {
      errors.push(`subdirectoryTemplate: unsupported placeholder "{${match[1]}}"`)
    }
  }
  const stripped = template.replace(/\{[^}]*\}/g, '')
  if (stripped.includes('{') || stripped.includes('}')) {
    errors.push('subdirectoryTemplate: unbalanced braces')
  }
  return errors
}

/**
 * Returns true when a routing rule has no sender filters and no match conditions.
 * The UI must confirm explicitly before saving such a catch-all rule for any folder.
 */
export function hasEmptyConditions(
  rule: Pick<RoutingRule, 'allowedSenders' | 'blockedSenders' | 'conditions'>
): boolean {
  const hasAllowed = rule.allowedSenders.some((entry) => entry.trim().length > 0)
  const hasBlocked = rule.blockedSenders.some((entry) => entry.trim().length > 0)
  return !hasAllowed && !hasBlocked && rule.conditions.length === 0
}

const ALLOWED_ACCOUNT_KEYS = new Set([
  'schemaVersion',
  'id',
  'label',
  'enabled',
  'preset',
  'host',
  'port',
  'tlsMode',
  'username',
  'secretRef',
  'sendImapId',
  'syncMode',
  'pollIntervalMinutes',
  'folders',
  'proxy'
])
const ALLOWED_PROXY_KEYS = new Set(['protocol', 'host', 'port', 'secretRef'])
const ALLOWED_FOLDER_KEYS = new Set(['id', 'name', 'enabled'])

const IPV4_OCTET_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/

function isValidIpv4(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4 && parts.every((part) => IPV4_OCTET_RE.test(part))
}

function isValidIpv6Literal(value: string): boolean {
  const stripped = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
  if (!stripped || !stripped.includes(':') || /[^0-9A-Fa-f:.]/.test(stripped)) return false
  try {
    const parsed = new URL(`http://[${stripped}]/`)
    return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
  } catch {
    return false
  }
}

/** Strict hostname / IP validation rejecting URLs, userinfo, paths, and whitespace. */
export function isValidHost(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!value || value.trim() !== value || value.length > 253) return false
  if (CONTROL_CHAR_RE.test(value) || /\s/.test(value)) return false
  if (
    value.includes('://') ||
    value.includes('@') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#')
  ) {
    return false
  }
  if (value.includes(':')) {
    return isValidIpv6Literal(value)
  }
  if (isValidIpv4(value)) return true
  if (value.includes('..') || value.startsWith('.') || value.endsWith('.')) return false
  const labels = value.split('.')
  if (labels.length === 0) return false
  return labels.every((label) => DOMAIN_LABEL_RE.test(label))
}

function validateProxyConfig(value: unknown, errors: string[]): ProxyConfig | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    errors.push('proxy: must be an object')
    return undefined
  }
  rejectUnknownKeys(value, ALLOWED_PROXY_KEYS, 'proxy', errors)
  if (!isExactStringIn(value.protocol, VALID_PROXY_PROTOCOLS)) {
    errors.push('proxy.protocol: must be http, https, or socks5')
  }
  if (!isValidHost(value.host)) {
    errors.push('proxy.host: must be a valid hostname or IP without URL or credentials')
  }
  if (!isSafePort(value.port)) {
    errors.push('proxy.port: must be an integer between 1 and 65535')
  }
  if (value.secretRef !== undefined && !isNonEmptyString(value.secretRef)) {
    errors.push('proxy.secretRef: must be a non-empty secret reference')
  }
  return value as unknown as ProxyConfig
}

function validateFolders(value: unknown, errors: string[]): FolderConfig[] {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push('folders: must contain at least one folder')
    return []
  }
  const ids = new Set<string>()
  value.forEach((item, index) => {
    const prefix = `folders[${index}]`
    if (!isRecord(item)) {
      errors.push(`${prefix}: must be an object`)
      return
    }
    rejectUnknownKeys(item, ALLOWED_FOLDER_KEYS, prefix, errors)
    if (!isNonEmptyString(item.id)) {
      errors.push(`${prefix}.id: must be a non-empty string`)
    } else if (ids.has(item.id)) {
      errors.push(`${prefix}.id: duplicate folder id "${item.id}"`)
    } else {
      ids.add(item.id)
    }
    if (!isNonEmptyString(item.name) || CONTROL_CHAR_RE.test(item.name)) {
      errors.push(`${prefix}.name: must be a valid non-empty folder name`)
    }
    if (typeof item.enabled !== 'boolean') {
      errors.push(`${prefix}.enabled: must be a boolean`)
    }
  })
  return value as FolderConfig[]
}

export function validateAccountConfig(input: unknown): ValidationResult<AccountConfig> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['account: must be an object'] }
  }
  rejectUnknownKeys(input, ALLOWED_ACCOUNT_KEYS, 'account', errors)
  scanForbiddenFields(input, 'account', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)

  if (!isNonEmptyString(input.id)) errors.push('id: must be a non-empty string')
  if (!isNonEmptyString(input.label)) errors.push('label: must be a non-empty string')
  if (typeof input.enabled !== 'boolean') errors.push('enabled: must be a boolean')
  if (!isExactStringIn(input.preset, VALID_PROVIDER_PRESETS)) {
    errors.push('preset: unsupported provider preset')
  }
  if (!isValidHost(input.host)) {
    errors.push('host: must be a valid hostname or IP without URL or credentials')
  }
  if (!isSafePort(input.port)) errors.push('port: must be an integer between 1 and 65535')
  if (!isExactStringIn(input.tlsMode, VALID_TLS_MODES)) {
    errors.push('tlsMode: must be tls or starttls')
  }
  if (!isNonEmptyString(input.username) || CONTROL_CHAR_RE.test(input.username)) {
    errors.push('username: must be a non-empty string')
  }
  if (!isNonEmptyString(input.secretRef) || CONTROL_CHAR_RE.test(input.secretRef)) {
    errors.push('secretRef: must be a non-empty secret reference')
  }
  if (typeof input.sendImapId !== 'boolean') errors.push('sendImapId: must be a boolean')
  if (!isExactStringIn(input.syncMode, VALID_SYNC_MODES)) {
    errors.push('syncMode: must be auto, poll, or manual')
  }
  if (
    typeof input.pollIntervalMinutes !== 'number' ||
    !Number.isInteger(input.pollIntervalMinutes) ||
    input.pollIntervalMinutes < MIN_POLL_INTERVAL_MINUTES ||
    input.pollIntervalMinutes > MAX_POLL_INTERVAL_MINUTES
  ) {
    errors.push(
      `pollIntervalMinutes: must be an integer between ${MIN_POLL_INTERVAL_MINUTES} and ${MAX_POLL_INTERVAL_MINUTES}`
    )
  }

  validateFolders(input.folders, errors)
  validateProxyConfig(input.proxy, errors)

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as AccountConfig }
}

function validateCondition(value: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${prefix}: must be an object`)
    return
  }
  const field = value.field
  if (field === 'subject' || field === 'body' || field === 'attachmentName') {
    if (value.operator !== 'contains' && value.operator !== 'regex') {
      errors.push(`${prefix}.operator: must be contains or regex`)
    }
    if (!isNonEmptyString(value.value)) {
      errors.push(`${prefix}.value: must be a non-empty string`)
    } else if (value.operator === 'regex') {
      if (value.value.length > 256) {
        errors.push(`${prefix}.value: regex length must not exceed 256 characters`)
      }
      try {
        new RegExp(value.value)
      } catch {
        errors.push(`${prefix}.value: invalid regular expression`)
      }
    }
    return
  }
  if (field === 'attachmentExtension') {
    if (value.operator !== 'in') {
      errors.push(`${prefix}.operator: must be in`)
    }
    if (!isStringArray(value.values) || value.values.length === 0 || value.values.some((v) => !v.trim())) {
      errors.push(`${prefix}.values: must be a non-empty array of extensions`)
    }
    return
  }
  if (field === 'hasAttachment') {
    if (value.operator !== 'equals') {
      errors.push(`${prefix}.operator: must be equals`)
    }
    if (typeof value.value !== 'boolean') {
      errors.push(`${prefix}.value: must be a boolean`)
    }
    return
  }
  errors.push(`${prefix}.field: unsupported condition field`)
}

function validateDispatchTarget(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push('target: must be an object')
    return
  }
  if (!isNonEmptyString(value.id)) {
    errors.push('target.id: must be a non-empty string')
  }
  const kind = value.kind
  if (kind === 'local') {
    if (typeof value.notify !== 'boolean') errors.push('target.notify: must be a boolean')
    return
  }
  if (kind === 'bot') {
    if (!isNonEmptyString(value.botName)) errors.push('target.botName: must be a non-empty string')
    if (!isExactStringIn(value.chatMode, VALID_BOT_CHAT_MODES)) {
      errors.push('target.chatMode: must be new, home, or existing')
    }
    if (value.chatMode === 'existing' && !isNonEmptyString(value.chatId)) {
      errors.push('target.chatId: required when chatMode is existing')
    } else if (value.chatMode !== 'existing' && value.chatId !== undefined) {
      errors.push('target.chatId: only allowed when chatMode is existing')
    }
    if (typeof value.promptTemplate !== 'string') {
      errors.push('target.promptTemplate: must be a string')
    }
    return
  }
  if (kind === 'session') {
    if (!isNonEmptyString(value.sessionId)) {
      errors.push('target.sessionId: must be a non-empty string')
    }
    if (typeof value.promptTemplate !== 'string') {
      errors.push('target.promptTemplate: must be a string')
    }
    return
  }
  if (kind === 'automation') {
    if (!isNonEmptyString(value.automationId)) {
      errors.push('target.automationId: must be a non-empty string')
    }
    return
  }
  if (kind === 'webhook') {
    if (!isNonEmptyString(value.endpointRef)) {
      errors.push('target.endpointRef: must be a non-empty secret reference')
    }
    if (!isNonEmptyString(value.signingSecretRef)) {
      errors.push('target.signingSecretRef: must be a non-empty secret reference')
    }
    return
  }
  errors.push('target.kind: unsupported dispatch target kind')
}

export function validateRoutingRule(input: unknown): ValidationResult<RoutingRule> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['rule: must be an object'] }
  }
  scanForbiddenFields(input, 'rule', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)

  if (!isNonEmptyString(input.id)) errors.push('id: must be a non-empty string')
  if (!isNonEmptyString(input.name)) errors.push('name: must be a non-empty string')
  if (typeof input.enabled !== 'boolean') errors.push('enabled: must be a boolean')
  if (typeof input.priority !== 'number' || !Number.isInteger(input.priority)) {
    errors.push('priority: must be an integer')
  }
  if (!isNonEmptyString(input.accountId)) errors.push('accountId: must be a non-empty string')
  if (!isStringArray(input.folderIds) || input.folderIds.some((id) => !id.trim())) {
    errors.push('folderIds: must be an array of non-empty folder ids')
  }
  if (!isStringArray(input.allowedSenders)) {
    errors.push('allowedSenders: must be an array of strings')
  }
  if (!isStringArray(input.blockedSenders)) {
    errors.push('blockedSenders: must be an array of strings')
  }
  if (input.matchMode !== 'all' && input.matchMode !== 'any') {
    errors.push('matchMode: must be all or any')
  }
  if (!Array.isArray(input.conditions)) {
    errors.push('conditions: must be an array')
  } else {
    input.conditions.forEach((condition, index) => {
      validateCondition(condition, `conditions[${index}]`, errors)
    })
  }
  if (!isNonEmptyString(input.archiveProfileId)) {
    errors.push('archiveProfileId: must be a non-empty string')
  }
  if (typeof input.markAsRead !== 'boolean') {
    errors.push('markAsRead: must be a boolean')
  }
  validateDispatchTarget(input.target, errors)

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as RoutingRule }
}

export function validateArchiveProfile(input: unknown): ValidationResult<ArchiveProfile> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['archiveProfile: must be an object'] }
  }
  scanForbiddenFields(input, 'archiveProfile', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)

  if (!isNonEmptyString(input.id)) errors.push('id: must be a non-empty string')
  if (!isNonEmptyString(input.name)) errors.push('name: must be a non-empty string')
  if (!isNonEmptyString(input.rootDirectory) || CONTROL_CHAR_RE.test(input.rootDirectory)) {
    errors.push('rootDirectory: must be a non-empty directory path')
  }
  if (typeof input.subdirectoryTemplate !== 'string') {
    errors.push('subdirectoryTemplate: must be a string')
  } else {
    errors.push(...validateSubdirectoryTemplate(input.subdirectoryTemplate))
  }
  if (typeof input.extractLinks !== 'boolean') errors.push('extractLinks: must be a boolean')
  if (typeof input.saveInlineParts !== 'boolean') {
    errors.push('saveInlineParts: must be a boolean')
  }
  if (!isPositiveSafeInt(input.maxMessageBytes)) {
    errors.push('maxMessageBytes: must be a positive integer')
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as ArchiveProfile }
}

export function validateCursorState(input: unknown): ValidationResult<CursorState> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['cursor: must be an object'] }
  }
  scanForbiddenFields(input, 'cursor', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)

  if (!isNonEmptyString(input.accountId)) errors.push('accountId: must be a non-empty string')
  if (!isNonEmptyString(input.folderId)) errors.push('folderId: must be a non-empty string')
  if (!isNonNegativeSafeInt(input.uidValidity)) {
    errors.push('uidValidity: must be a non-negative integer')
  }
  if (!isNonNegativeSafeInt(input.lastUid)) errors.push('lastUid: must be a non-negative integer')
  if (typeof input.initialized !== 'boolean') errors.push('initialized: must be a boolean')
  if (!isStringArray(input.processedKeys)) {
    errors.push('processedKeys: must be an array of strings')
  }
  if (!isValidIsoTimestamp(input.updatedAt)) {
    errors.push('updatedAt: must be a valid ISO 8601 timestamp')
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as CursorState }
}

const SAFE_STORAGE_KEY_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const MAX_PROMPT_TEMPLATE_CHARS = 32 * 1024

export function isSafeStorageKeySegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    SAFE_STORAGE_KEY_SEGMENT_RE.test(value)
  )
}

export function isPhase2DispatchTarget(target: DispatchTarget): target is Phase2DispatchTarget {
  return target.kind === 'local' || target.kind === 'bot' || target.kind === 'session'
}

export function isAbsoluteDirectoryPath(value: string): boolean {
  if (!isNonEmptyString(value) || value.trim() !== value || CONTROL_CHAR_RE.test(value)) {
    return false
  }
  if (value.startsWith('/')) {
    const segments = value.split('/')
    return !segments.includes('..') && !value.includes('\\')
  }
  // Windows drive path (e.g. C:\archive or C:/archive), rejecting relative drive paths like C:foo.
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    const segments = value.slice(3).split(/[\\/]/)
    return !segments.includes('..')
  }
  return false
}

export function validateDispatchRecord(input: unknown): ValidationResult<DispatchRecord> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['dispatchRecord: must be an object'] }
  }
  scanForbiddenFields(input, 'dispatchRecord', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)

  if (!isNonEmptyString(input.id)) errors.push('id: must be a non-empty string')
  if (!isNonEmptyString(input.archiveId)) errors.push('archiveId: must be a non-empty string')
  if (!isNonEmptyString(input.archiveDir)) errors.push('archiveDir: must be a non-empty path')
  if (!isNonEmptyString(input.metaPath)) errors.push('metaPath: must be a non-empty path')
  if (!isNonEmptyString(input.ruleId)) errors.push('ruleId: must be a non-empty string')
  if (!isNonEmptyString(input.targetId)) errors.push('targetId: must be a non-empty string')
  if (!isExactStringIn(input.targetKind, VALID_TARGET_KINDS)) {
    errors.push('targetKind: unsupported target kind')
  }
  if (!isExactStringIn(input.status, VALID_DISPATCH_STATUSES)) {
    errors.push('status: unsupported dispatch status')
  }
  if (!isExactStringIn(input.markAsReadStatus, VALID_MARK_AS_READ_STATUSES)) {
    errors.push('markAsReadStatus: unsupported markAsReadStatus')
  }
  if (input.markAsReadError !== null && typeof input.markAsReadError !== 'string') {
    errors.push('markAsReadError: must be string or null')
  }
  if (input.error !== null && typeof input.error !== 'string') {
    errors.push('error: must be string or null')
  }
  if (!isValidIsoTimestamp(input.createdAt)) {
    errors.push('createdAt: must be a valid ISO 8601 timestamp')
  }
  if (!isValidIsoTimestamp(input.updatedAt)) {
    errors.push('updatedAt: must be a valid ISO 8601 timestamp')
  }
  if (input.accountId !== undefined && !isNonEmptyString(input.accountId)) {
    errors.push('accountId: must be a non-empty string when present')
  }
  if (input.folderId !== undefined && !isNonEmptyString(input.folderId)) {
    errors.push('folderId: must be a non-empty string when present')
  }
  if (input.uidValidity !== undefined && !isNonNegativeSafeInt(input.uidValidity)) {
    errors.push('uidValidity: must be a non-negative integer when present')
  }
  if (input.uid !== undefined && !isPositiveSafeInt(input.uid)) {
    errors.push('uid: must be a positive integer when present')
  }
  if (input.attempt !== undefined && !isPositiveSafeInt(input.attempt)) {
    errors.push('attempt: must be a positive integer when present')
  }
  if (input.parentRecordId !== undefined && !isNonEmptyString(input.parentRecordId)) {
    errors.push('parentRecordId: must be a non-empty string when present')
  }
  if (input.requestId !== undefined && !isNonEmptyString(input.requestId)) {
    errors.push('requestId: must be a non-empty string when present')
  }
  if (input.receiptId !== undefined && !isNonEmptyString(input.receiptId)) {
    errors.push('receiptId: must be a non-empty string when present')
  }
  if (input.errorCode !== undefined && !isNonEmptyString(input.errorCode)) {
    errors.push('errorCode: must be a non-empty string when present')
  }
  if (input.truncated !== undefined && typeof input.truncated !== 'boolean') {
    errors.push('truncated: must be a boolean when present')
  }
  if (input.targetSnapshot !== undefined) {
    const snapErrors: string[] = []
    if (!isRecord(input.targetSnapshot)) {
      errors.push('targetSnapshot: must be an object')
    } else {
      validateDispatchTarget(input.targetSnapshot, snapErrors)
      if (snapErrors.length > 0) {
        errors.push(...snapErrors.map((e) => `targetSnapshot.${e}`))
      } else if (!isPhase2DispatchTarget(input.targetSnapshot as unknown as DispatchTarget)) {
        errors.push('targetSnapshot.kind: Phase 2 only permits local, bot, or session targets')
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as DispatchRecord }
}

export function validatePhase2RoutingRule(
  input: unknown,
  options?: { regexFlags?: string }
): ValidationResult<RoutingRule> {
  const base = validateRoutingRule(input)
  if (!base.ok) return base
  const rule = base.value
  const errors: string[] = []

  if (!isPhase2DispatchTarget(rule.target)) {
    errors.push(`target.kind: "${rule.target.kind}" is not supported in Phase 2 (allowed: local, bot, session)`)
  } else if (rule.target.kind === 'bot') {
    if (CONTROL_CHAR_RE.test(rule.target.botName) || rule.target.botName.startsWith('-')) {
      errors.push('target.botName: invalid characters or leading dash')
    }
    if (
      rule.target.chatMode === 'existing' &&
      rule.target.chatId &&
      (CONTROL_CHAR_RE.test(rule.target.chatId) || rule.target.chatId.startsWith('-'))
    ) {
      errors.push('target.chatId: invalid characters or leading dash')
    }
    if (rule.target.promptTemplate.length > MAX_PROMPT_TEMPLATE_CHARS) {
      errors.push(`target.promptTemplate: must not exceed ${MAX_PROMPT_TEMPLATE_CHARS} characters`)
    }
  } else if (rule.target.kind === 'session') {
    if (CONTROL_CHAR_RE.test(rule.target.sessionId) || rule.target.sessionId.startsWith('-')) {
      errors.push('target.sessionId: invalid characters or leading dash')
    }
    if (rule.target.promptTemplate.length > MAX_PROMPT_TEMPLATE_CHARS) {
      errors.push(`target.promptTemplate: must not exceed ${MAX_PROMPT_TEMPLATE_CHARS} characters`)
    }
  }

  let regexCount = 0
  const flags = options?.regexFlags ?? 'i'
  rule.conditions.forEach((condition, index) => {
    if (
      (condition.field === 'subject' ||
        condition.field === 'body' ||
        condition.field === 'attachmentName') &&
      condition.operator === 'regex'
    ) {
      regexCount += 1
      const compiled = compileSafeRegex(condition.value, flags)
      if (!compiled.ok) {
        errors.push(`conditions[${index}].value: unsafe regex (${compiled.code}): ${compiled.message}`)
      }
    }
  })
  if (regexCount > MAX_REGEXES_PER_RULE) {
    errors.push(`conditions: regex count must not exceed ${MAX_REGEXES_PER_RULE} per rule`)
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: rule }
}

export function validateArchiveProfileAbsolute(input: unknown): ValidationResult<ArchiveProfile> {
  const base = validateArchiveProfile(input)
  if (!base.ok) return base
  if (!isAbsoluteDirectoryPath(base.value.rootDirectory)) {
    return {
      ok: false,
      errors: ['rootDirectory: must be a safe absolute directory path without traversal segments']
    }
  }
  return base
}

export function validateRouterConfig(
  input: unknown,
  options?: { enforcePhase2?: boolean; regexFlags?: string }
): ValidationResult<RouterConfig> {
  const enforcePhase2 = options?.enforcePhase2 ?? true
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['config: must be an object'] }
  }
  scanForbiddenFields(input, 'config', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)
  if (!isNonNegativeSafeInt(input.revision)) {
    errors.push('revision: must be a non-negative integer')
  }
  if (!isValidIsoTimestamp(input.updatedAt)) {
    errors.push('updatedAt: must be a valid ISO 8601 timestamp')
  }

  const accountIds = new Set<string>()
  const accountFolders = new Map<string, Set<string>>()
  if (!Array.isArray(input.accounts)) {
    errors.push('accounts: must be an array')
  } else {
    input.accounts.forEach((item, index) => {
      const checked = validateAccountConfig(item)
      if (!checked.ok) {
        errors.push(...checked.errors.map((e) => `accounts[${index}].${e}`))
        return
      }
      if (!isSafeStorageKeySegment(checked.value.id)) {
        errors.push(`accounts[${index}].id: contains unsafe storage key characters`)
      }
      if (accountIds.has(checked.value.id)) {
        errors.push(`accounts[${index}].id: duplicate account id "${checked.value.id}"`)
      } else {
        accountIds.add(checked.value.id)
      }
      const folderSet = new Set<string>()
      for (const folder of checked.value.folders) {
        if (!isSafeStorageKeySegment(folder.id)) {
          errors.push(
            `accounts[${index}].folders[${folder.id}]: folder id contains unsafe storage key characters`
          )
        }
        folderSet.add(folder.id)
      }
      accountFolders.set(checked.value.id, folderSet)
    })
  }

  const profileIds = new Set<string>()
  if (!Array.isArray(input.archiveProfiles)) {
    errors.push('archiveProfiles: must be an array')
  } else {
    input.archiveProfiles.forEach((item, index) => {
      const checked = enforcePhase2
        ? validateArchiveProfileAbsolute(item)
        : validateArchiveProfile(item)
      if (!checked.ok) {
        errors.push(...checked.errors.map((e) => `archiveProfiles[${index}].${e}`))
        return
      }
      if (profileIds.has(checked.value.id)) {
        errors.push(`archiveProfiles[${index}].id: duplicate archive profile id "${checked.value.id}"`)
      } else {
        profileIds.add(checked.value.id)
      }
    })
  }

  const ruleIds = new Set<string>()
  if (!Array.isArray(input.rules)) {
    errors.push('rules: must be an array')
  } else {
    input.rules.forEach((item, index) => {
      const checked = enforcePhase2
        ? validatePhase2RoutingRule(item, { regexFlags: options?.regexFlags })
        : validateRoutingRule(item)
      if (!checked.ok) {
        errors.push(...checked.errors.map((e) => `rules[${index}].${e}`))
        return
      }
      const rule = checked.value
      if (ruleIds.has(rule.id)) {
        errors.push(`rules[${index}].id: duplicate rule id "${rule.id}"`)
      } else {
        ruleIds.add(rule.id)
      }
      const knownFolders = accountFolders.get(rule.accountId)
      if (!knownFolders) {
        errors.push(`rules[${index}].accountId: references unknown account "${rule.accountId}"`)
      } else {
        for (const folderId of rule.folderIds) {
          if (!knownFolders.has(folderId)) {
            errors.push(
              `rules[${index}].folderIds: references unknown folder "${folderId}" on account "${rule.accountId}"`
            )
          }
        }
      }
      if (!profileIds.has(rule.archiveProfileId)) {
        errors.push(
          `rules[${index}].archiveProfileId: references unknown archive profile "${rule.archiveProfileId}"`
        )
      }
    })
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as RouterConfig }
}

export function validateProcessedShard(input: unknown): ValidationResult<ProcessedShard> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['processedShard: must be an object'] }
  }
  scanForbiddenFields(input, 'processedShard', errors)
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)
  if (!isNonEmptyString(input.accountId) || !isSafeStorageKeySegment(input.accountId)) {
    errors.push('accountId: invalid account id')
  }
  if (!isNonEmptyString(input.folderId) || !isSafeStorageKeySegment(input.folderId)) {
    errors.push('folderId: invalid folder id')
  }
  if (!isNonNegativeSafeInt(input.uidValidity)) {
    errors.push('uidValidity: must be a non-negative integer')
  }
  if (!isPositiveSafeInt(input.rangeStart)) {
    errors.push('rangeStart: must be a positive integer')
  }
  if (
    !isPositiveSafeInt(input.rangeEnd) ||
    (isPositiveSafeInt(input.rangeStart) && input.rangeEnd < input.rangeStart)
  ) {
    errors.push('rangeEnd: must be an integer >= rangeStart')
  }
  if (!isValidIsoTimestamp(input.updatedAt)) {
    errors.push('updatedAt: must be a valid ISO 8601 timestamp')
  }
  if (!isRecord(input.entries)) {
    errors.push('entries: must be an object map')
  } else {
    for (const [uidKey, entry] of Object.entries(input.entries)) {
      if (!/^[1-9]\d*$/.test(uidKey)) {
        errors.push(`entries.${uidKey}: key must be a positive UID string`)
        continue
      }
      if (!isRecord(entry)) {
        errors.push(`entries.${uidKey}: must be an object`)
        continue
      }
      if (!isNonEmptyString(entry.key)) errors.push(`entries.${uidKey}.key: required`)
      if (!isNonEmptyString(entry.archiveId)) errors.push(`entries.${uidKey}.archiveId: required`)
      if (!isNonEmptyString(entry.archiveDir)) errors.push(`entries.${uidKey}.archiveDir: required`)
      if (!isNonEmptyString(entry.metaPath)) errors.push(`entries.${uidKey}.metaPath: required`)
      if (!isNonEmptyString(entry.ruleId)) errors.push(`entries.${uidKey}.ruleId: required`)
      if (!isNonEmptyString(entry.recordId)) errors.push(`entries.${uidKey}.recordId: required`)
      if (!isExactStringIn(entry.status, VALID_DISPATCH_STATUSES)) {
        errors.push(`entries.${uidKey}.status: invalid dispatch status`)
      }
      if (typeof entry.truncated !== 'boolean') {
        errors.push(`entries.${uidKey}.truncated: must be boolean`)
      }
      if (!isExactStringIn(entry.markAsReadStatus, VALID_MARK_AS_READ_STATUSES)) {
        errors.push(`entries.${uidKey}.markAsReadStatus: invalid markAsReadStatus`)
      }
      if (!isValidIsoTimestamp(entry.updatedAt)) {
        errors.push(`entries.${uidKey}.updatedAt: invalid ISO timestamp`)
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as ProcessedShard }
}

export function validateProcessedShardIndex(input: unknown): ValidationResult<ProcessedShardIndex> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['processedShardIndex: must be an object'] }
  }
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)
  if (!isNonEmptyString(input.accountId) || !isSafeStorageKeySegment(input.accountId)) {
    errors.push('accountId: invalid account id')
  }
  if (!isNonEmptyString(input.folderId) || !isSafeStorageKeySegment(input.folderId)) {
    errors.push('folderId: invalid folder id')
  }
  if (!isNonNegativeSafeInt(input.uidValidity)) {
    errors.push('uidValidity: must be a non-negative integer')
  }
  if (!isValidIsoTimestamp(input.updatedAt)) {
    errors.push('updatedAt: must be a valid ISO 8601 timestamp')
  }
  if (!Array.isArray(input.ranges)) {
    errors.push('ranges: must be an array')
  } else {
    input.ranges.forEach((item, index) => {
      if (!isRecord(item)) {
        errors.push(`ranges[${index}]: must be an object`)
        return
      }
      if (!isPositiveSafeInt(item.start)) errors.push(`ranges[${index}].start: invalid`)
      if (
        !isPositiveSafeInt(item.end) ||
        (isPositiveSafeInt(item.start) && item.end < item.start)
      ) {
        errors.push(`ranges[${index}].end: invalid`)
      }
      if (!isNonEmptyString(item.key)) errors.push(`ranges[${index}].key: required`)
    })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as ProcessedShardIndex }
}

export function validateDispatchIndexPage(input: unknown): ValidationResult<DispatchIndexPage> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['dispatchIndexPage: must be an object'] }
  }
  validateSchemaVersion(input, STORAGE_SCHEMA_VERSION, errors)
  if (!isNonNegativeSafeInt(input.page)) errors.push('page: must be non-negative integer')
  if (!isValidIsoTimestamp(input.updatedAt)) errors.push('updatedAt: invalid ISO timestamp')
  if (!Array.isArray(input.entries)) {
    errors.push('entries: must be an array')
  } else {
    input.entries.forEach((entry, index) => {
      if (!isRecord(entry)) {
        errors.push(`entries[${index}]: must be an object`)
        return
      }
      if (!isNonEmptyString(entry.id)) errors.push(`entries[${index}].id: required`)
      if (!isNonEmptyString(entry.archiveId)) errors.push(`entries[${index}].archiveId: required`)
      if (entry.accountId !== null && !isNonEmptyString(entry.accountId)) {
        errors.push(`entries[${index}].accountId: must be non-empty string or null`)
      }
      if (!isNonEmptyString(entry.ruleId)) errors.push(`entries[${index}].ruleId: required`)
      if (!isExactStringIn(entry.status, VALID_DISPATCH_STATUSES)) {
        errors.push(`entries[${index}].status: invalid`)
      }
      if (typeof entry.truncated !== 'boolean') {
        errors.push(`entries[${index}].truncated: must be boolean`)
      }
      if (!isValidIsoTimestamp(entry.createdAt)) errors.push(`entries[${index}].createdAt: invalid`)
      if (!isValidIsoTimestamp(entry.updatedAt)) errors.push(`entries[${index}].updatedAt: invalid`)
    })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as DispatchIndexPage }
}

/** Explicit whitelist projection for single-account edit forms; never spreads AccountConfig or leaks secrets/secretRef. */
export function toAccountEditDto(
  account: AccountConfig,
  flags: { hasPassword: boolean; hasProxyAuth: boolean }
): AccountEditDto {
  const dto: AccountEditDto = {
    id: account.id,
    label: account.label,
    enabled: account.enabled,
    preset: account.preset,
    host: account.host,
    port: account.port,
    tlsMode: account.tlsMode,
    username: account.username,
    sendImapId: account.sendImapId,
    syncMode: account.syncMode,
    pollIntervalMinutes: account.pollIntervalMinutes,
    folders: account.folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      enabled: folder.enabled
    })),
    hasPassword: Boolean(flags.hasPassword),
    hasProxyAuth: Boolean(flags.hasProxyAuth)
  }
  if (account.proxy) {
    dto.proxy = {
      protocol: account.proxy.protocol,
      host: account.proxy.host,
      port: account.proxy.port
    }
  }
  return dto
}

/** Determine whether an account edit changes connection identity and must supply fresh credentials. */
export function requiresReauthorization(
  previous: Pick<AccountConfig, 'host' | 'port' | 'username' | 'tlsMode' | 'preset'>,
  next: Pick<AccountConfig, 'host' | 'port' | 'username' | 'tlsMode' | 'preset'>
): boolean {
  return (
    previous.host.trim().toLowerCase() !== next.host.trim().toLowerCase() ||
    previous.port !== next.port ||
    previous.username.trim() !== next.username.trim() ||
    previous.tlsMode !== next.tlsMode ||
    previous.preset !== next.preset
  )
}

/** Determine whether a proxy change alters the proxy target and requires reconfirming proxy credentials. */
export function requiresProxyReauthorization(
  previous: Pick<ProxyConfig, 'protocol' | 'host' | 'port'> | undefined,
  next: Pick<ProxyConfig, 'protocol' | 'host' | 'port'> | undefined
): boolean {
  if (!next) return false
  if (!previous) return true
  return (
    previous.protocol !== next.protocol ||
    previous.host.trim().toLowerCase() !== next.host.trim().toLowerCase() ||
    previous.port !== next.port
  )
}

function validateAttachmentItem(
  item: unknown,
  prefix: string,
  requireContentIdField: boolean,
  errors: string[]
): void {
  if (!isRecord(item)) {
    errors.push(`${prefix}: must be an object`)
    return
  }
  rejectUnknownKeys(
    item,
    requireContentIdField ? ALLOWED_INLINE_KEYS : ALLOWED_ATTACHMENT_KEYS,
    prefix,
    errors
  )
  if (!isNonEmptyString(item.partId)) errors.push(`${prefix}.partId: must be a non-empty string`)
  if (item.originalFilename !== null && typeof item.originalFilename !== 'string') {
    errors.push(`${prefix}.originalFilename: must be string or null`)
  }
  if (typeof item.relativePath !== 'string' || !isSafeRelativePath(item.relativePath)) {
    errors.push(`${prefix}.relativePath: must be a safe relative path`)
  }
  if (!isNonEmptyString(item.contentType)) {
    errors.push(`${prefix}.contentType: must be a non-empty string`)
  }
  if (!isNonNegativeSafeInt(item.sizeBytes)) {
    errors.push(`${prefix}.sizeBytes: must be a non-negative integer`)
  }
  if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) {
    errors.push(`${prefix}.sha256: must be a 64-char lowercase hex SHA-256`)
  }
  if (requireContentIdField && item.contentId !== null && typeof item.contentId !== 'string') {
    errors.push(`${prefix}.contentId: must be string or null`)
  }
}

function validateLinkItem(item: unknown, prefix: string, errors: string[]): void {
  if (!isRecord(item)) {
    errors.push(`${prefix}: must be an object`)
    return
  }
  rejectUnknownKeys(item, ALLOWED_LINK_KEYS, prefix, errors)
  if (typeof item.url !== 'string' || !/^https?:\/\//.test(item.url)) {
    errors.push(`${prefix}.url: must be a valid lowercase http:// or https:// URL`)
  } else {
    try {
      const parsed = new URL(item.url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push(`${prefix}.url: only http and https schemes are allowed`)
      }
    } catch {
      errors.push(`${prefix}.url: must be a valid http(s) URL`)
    }
  }
  if (item.source !== 'plain' && item.source !== 'html') {
    errors.push(`${prefix}.source: must be plain or html`)
  }
  if (item.label !== undefined && typeof item.label !== 'string') {
    errors.push(`${prefix}.label: must be a string when present`)
  }
}

export function validateMailMetaV1(input: unknown): ValidationResult<MailMetaV1> {
  const errors: string[] = []
  if (!isRecord(input)) {
    return { ok: false, errors: ['mailMeta: must be an object'] }
  }
  rejectUnknownKeys(input, ALLOWED_MAIL_META_KEYS, 'mailMeta', errors)
  scanForbiddenFields(input, 'mailMeta', errors)
  validateSchemaVersion(input, ARCHIVE_SCHEMA_VERSION, errors)

  if (!isNonEmptyString(input.archiveId)) errors.push('archiveId: must be a non-empty string')
  if (!isValidIsoTimestamp(input.archivedAt)) {
    errors.push('archivedAt: must be a valid ISO 8601 timestamp')
  }
  if (typeof input.truncated !== 'boolean') {
    errors.push('truncated: must be a boolean')
  } else if (input.truncated) {
    if (!isNonEmptyString(input.truncationReason)) {
      errors.push('truncationReason: required non-empty string when truncated is true')
    }
  } else if (input.truncationReason !== undefined && input.truncationReason !== null && typeof input.truncationReason !== 'string') {
    errors.push('truncationReason: must be string, null, or omitted')
  }

  if (!isRecord(input.source)) {
    errors.push('source: must be an object')
  } else {
    rejectUnknownKeys(input.source, ALLOWED_SOURCE_KEYS, 'source', errors)
    if (!isNonEmptyString(input.source.accountId)) errors.push('source.accountId: required')
    if (!isNonEmptyString(input.source.folderId)) errors.push('source.folderId: required')
    if (!isNonEmptyString(input.source.folder)) errors.push('source.folder: required')
    if (!isNonNegativeSafeInt(input.source.uidValidity)) {
      errors.push('source.uidValidity: must be a non-negative integer')
    }
    if (!isPositiveSafeInt(input.source.uid)) {
      errors.push('source.uid: must be a positive integer')
    }
  }

  if (!isRecord(input.message)) {
    errors.push('message: must be an object')
  } else {
    rejectUnknownKeys(input.message, ALLOWED_MESSAGE_KEYS, 'message', errors)
    if (input.message.messageId !== null && typeof input.message.messageId !== 'string') {
      errors.push('message.messageId: must be string or null')
    }
    if (typeof input.message.subject !== 'string') {
      errors.push('message.subject: must be a string')
    }
    if (!isRecord(input.message.from)) {
      errors.push('message.from: must be an object')
    } else {
      rejectUnknownKeys(input.message.from, ALLOWED_FROM_KEYS, 'message.from', errors)
      if (typeof input.message.from.name !== 'string') errors.push('message.from.name: must be a string')
      if (typeof input.message.from.address !== 'string') {
        errors.push('message.from.address: must be a string')
      }
    }
    if (input.message.headerDate !== null && !isValidIsoTimestamp(input.message.headerDate)) {
      errors.push('message.headerDate: must be ISO 8601 timestamp or null')
    }
    if (input.message.internalDate !== null && !isValidIsoTimestamp(input.message.internalDate)) {
      errors.push('message.internalDate: must be ISO 8601 timestamp or null')
    }
  }

  if (!isRecord(input.body)) {
    errors.push('body: must be an object')
  } else {
    rejectUnknownKeys(input.body, ALLOWED_BODY_KEYS, 'body', errors)
    if (
      input.body.plainTextPath !== null &&
      (typeof input.body.plainTextPath !== 'string' || !isSafeRelativePath(input.body.plainTextPath))
    ) {
      errors.push('body.plainTextPath: must be a safe relative path or null')
    }
    if (
      input.body.htmlPath !== null &&
      (typeof input.body.htmlPath !== 'string' || !isSafeRelativePath(input.body.htmlPath))
    ) {
      errors.push('body.htmlPath: must be a safe relative path or null')
    }
  }

  if (!Array.isArray(input.attachments)) {
    errors.push('attachments: must be an array')
  } else {
    input.attachments.forEach((item, index) =>
      validateAttachmentItem(item, `attachments[${index}]`, false, errors)
    )
  }

  if (!Array.isArray(input.inlineParts)) {
    errors.push('inlineParts: must be an array')
  } else {
    input.inlineParts.forEach((item, index) =>
      validateAttachmentItem(item, `inlineParts[${index}]`, true, errors)
    )
  }

  if (!Array.isArray(input.links)) {
    errors.push('links: must be an array')
  } else {
    input.links.forEach((item, index) => validateLinkItem(item, `links[${index}]`, errors))
  }

  if (!isNonEmptyString(input.matchedRuleId)) {
    errors.push('matchedRuleId: must be a non-empty string')
  }
  if (!isStringArray(input.warnings)) {
    errors.push('warnings: must be an array of strings')
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: input as unknown as MailMetaV1 }
}

export function serializeMailMetaV1(meta: MailMetaV1): string {
  const checked = validateMailMetaV1(meta)
  if (!checked.ok) {
    throw new Error(`Invalid MailMetaV1: ${checked.errors.join('; ')}`)
  }
  return JSON.stringify(checked.value, null, 2)
}

export function detectStorageSchemaVersion(input: unknown): number | null {
  if (!isRecord(input) || typeof input.schemaVersion !== 'number' || !Number.isInteger(input.schemaVersion)) {
    return null
  }
  return input.schemaVersion
}

export function isSupportedStorageVersion(version: number): boolean {
  return version === STORAGE_SCHEMA_VERSION
}

export type {
  MailMetaAttachment,
  MailMetaInlinePart,
  MailMetaLink,
  MatchCondition,
  DispatchTarget,
  Phase2DispatchTarget
}
