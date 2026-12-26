import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import {
  detectStorageSchemaVersion,
  hasEmptyConditions,
  isSafeStorageKeySegment,
  isSupportedStorageVersion,
  requiresProxyReauthorization,
  requiresReauthorization,
  toAccountEditDto,
  validateArchiveProfileAbsolute,
  validateCursorState,
  validateDispatchIndexPage,
  validateDispatchRecord,
  validatePhase2RoutingRule,
  validateProcessedShard,
  validateProcessedShardIndex,
  validateRouterConfig
} from './contracts.ts'
import {
  DEFAULT_MAX_PROCESSED_KEYS,
  STORAGE_KEYS,
  STORAGE_SCHEMA_VERSION,
  type AccountConfig,
  type AccountEditDto,
  type ArchiveProfile,
  type CursorState,
  type DispatchIndexEntry,
  type DispatchIndexPage,
  type DispatchRecord,
  type DispatchStatus,
  type MigrationState,
  type Phase2DispatchTarget,
  type ProcessedShard,
  type ProcessedShardEntry,
  type ProcessedShardIndex,
  type ProxyConfig,
  type RouterConfig,
  type RoutingRule,
  type SecretProtectionStatus,
  type SecretsPort,
  type StoragePort
} from './types.ts'

export const DEFAULT_SHARD_SPAN = 1000
export const DEFAULT_MAX_SHARD_BYTES = 64 * 1024
export const DEFAULT_DISPATCH_INDEX_PAGE_SIZE = 100

export type StoreErrorCode =
  | 'schema_unsupported'
  | 'storage_corrupt'
  | 'storage_limit'
  | 'revision_conflict'
  | 'keyring_unavailable'
  | 'validation_failed'
  | 'reauth_required'
  | 'confirmation_required'
  | 'not_found'
  | 'in_use'
  | 'secret_missing'

export class StoreError extends Error {
  readonly code: StoreErrorCode
  readonly details?: string[]

  constructor(code: StoreErrorCode, message: string, details?: string[]) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    this.details = details
  }
}

export type RouterStoreDeps = {
  storage: StoragePort
  secrets: SecretsPort
  getSecretProtection?: () => Promise<SecretProtectionStatus>
  now?: () => number
  idGenerator?: () => string
  maxProcessedKeys?: number
  maxShardBytes?: number
  shardSpan?: number
  dispatchIndexPageSize?: number
  regexFlags?: string
}

export type SaveAccountInput = {
  expectedRevision: number
  account: Omit<AccountConfig, 'schemaVersion' | 'secretRef' | 'proxy'> & {
    proxy?: Omit<ProxyConfig, 'secretRef'>
  }
  password?: string
  proxyAuth?: {
    username: string
    password: string
  } | null
  clearProxyAuth?: boolean
}

export type SaveRuleInput = {
  expectedRevision: number
  rule: Omit<RoutingRule, 'schemaVersion'>
  emptyConditionConfirmation?: {
    digest: string
    revision: number
  }
}

export type DispatchRecordQuery = {
  accountId?: string
  ruleId?: string
  status?: DispatchStatus
  offset?: number
  limit?: number
}

export type DispatchRecordPageResult = {
  items: DispatchRecord[]
  total: number
  nextOffset: number | null
}

type StoredProxyAuth = {
  username: string
  password: string
}

function buildEmptyConfig(nowIso: string): RouterConfig {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    revision: 0,
    accounts: [],
    rules: [],
    archiveProfiles: [],
    updatedAt: nowIso
  }
}

function assertSafeKeySegment(label: string, value: string): void {
  if (!isSafeStorageKeySegment(value)) {
    throw new StoreError('validation_failed', `Invalid storage key segment for ${label}`)
  }
}

function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function serializeProxyUrlWithAuth(
  proxy: Pick<ProxyConfig, 'protocol' | 'host' | 'port'>,
  auth: StoredProxyAuth | null
): string {
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[')
    ? `[${proxy.host}]`
    : proxy.host
  if (!auth) {
    return `${proxy.protocol}://${host}:${proxy.port}`
  }
  const encUser = encodeURIComponent(auth.username)
  const encPass = encodeURIComponent(auth.password)
  return `${proxy.protocol}://${encUser}:${encPass}@${host}:${proxy.port}`
}

export function computeRuleConfirmationDigest(
  rule: Omit<RoutingRule, 'schemaVersion'>,
  revision: number
): string {
  const canonical = JSON.stringify({
    revision,
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    priority: rule.priority,
    accountId: rule.accountId,
    folderIds: [...rule.folderIds].sort(),
    allowedSenders: rule.allowedSenders.map((s) => s.trim().toLowerCase()),
    blockedSenders: rule.blockedSenders.map((s) => s.trim().toLowerCase()),
    matchMode: rule.matchMode,
    conditions: rule.conditions,
    archiveProfileId: rule.archiveProfileId,
    markAsRead: rule.markAsRead,
    target: rule.target
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export type ArchiveIntentRecord = {
  schemaVersion: typeof STORAGE_SCHEMA_VERSION
  archiveId: string
  ruleId: string
  recordId: string
  accountId: string
  folderId: string
  uidValidity: number
  uid: number
  dateIso: string
  archiveDir?: string
  metaPath?: string
  targetSnapshot?: Phase2DispatchTarget
  markAsRead?: boolean
  createdAt: string
}

function encodeKeySegment(label: string, value: string): string {
  assertSafeKeySegment(label, value)
  return `${value.length}_${value}`
}

export function formatCursorKey(accountId: string, folderId: string): string {
  return `${STORAGE_KEYS.cursorPrefix}${encodeKeySegment('accountId', accountId)}.${encodeKeySegment('folderId', folderId)}`
}

export function formatProcessedIndexKey(
  accountId: string,
  folderId: string,
  uidValidity: number
): string {
  if (!Number.isSafeInteger(uidValidity) || uidValidity < 0) {
    throw new StoreError('validation_failed', 'uidValidity must be a non-negative integer')
  }
  return `${STORAGE_KEYS.processedPrefix}${encodeKeySegment('accountId', accountId)}.${encodeKeySegment('folderId', folderId)}.${uidValidity}.index`
}

export function formatProcessedShardKey(
  accountId: string,
  folderId: string,
  uidValidity: number,
  rangeStart: number,
  rangeEnd: number
): string {
  return `${STORAGE_KEYS.processedPrefix}${encodeKeySegment('accountId', accountId)}.${encodeKeySegment('folderId', folderId)}.${uidValidity}.${rangeStart}-${rangeEnd}`
}

export function formatArchiveIntentStorageKey(
  accountId: string,
  folderId: string,
  uidValidity: number,
  uid: number
): string {
  if (!Number.isSafeInteger(uidValidity) || uidValidity < 0) {
    throw new StoreError('validation_failed', 'uidValidity must be a non-negative integer')
  }
  if (!Number.isSafeInteger(uid) || uid < 1) {
    throw new StoreError('validation_failed', 'uid must be a positive integer')
  }
  return `${STORAGE_KEYS.processedPrefix}${encodeKeySegment('accountId', accountId)}.${encodeKeySegment('folderId', folderId)}.${uidValidity}.intent.${uid}`
}

export function formatDispatchRecordKey(recordId: string): string {
  return `${STORAGE_KEYS.dispatchPrefix}${encodeKeySegment('recordId', recordId)}`
}

export function formatDispatchIndexPageKey(page: number): string {
  if (!Number.isSafeInteger(page) || page < 0) {
    throw new StoreError('validation_failed', 'Dispatch index page must be a non-negative integer')
  }
  return `${STORAGE_KEYS.dispatchIndexPrefix}${page}`
}

class KeyedSerialLock {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly heldKeys = new AsyncLocalStorage<Set<string>>()

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const active = this.heldKeys.getStore()
    if (active?.has(key)) {
      return fn()
    }
    const prev = this.queues.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => current)
    this.queues.set(key, chained)
    await prev
    const nextActive = new Set(active)
    nextActive.add(key)
    try {
      return await this.heldKeys.run(nextActive, fn)
    } finally {
      release()
      if (this.queues.get(key) === chained) {
        this.queues.delete(key)
      }
    }
  }
}

export class RouterStore {
  private readonly storage: StoragePort
  private readonly secrets: SecretsPort
  private readonly getSecretProtection: () => Promise<SecretProtectionStatus>
  private readonly nowFn: () => number
  private readonly idGen: () => string
  private readonly maxProcessedKeys: number
  private readonly maxShardBytes: number
  private readonly shardSpan: number
  private readonly dispatchIndexPageSize: number
  private readonly regexFlags: string

  private readonly configLock = new KeyedSerialLock()
  private readonly accountLock = new KeyedSerialLock()
  private readonly messageLock = new KeyedSerialLock()
  private readonly recordLock = new KeyedSerialLock()
  private readonly processedLock = new KeyedSerialLock()
  private readonly dispatchIndexLock = new KeyedSerialLock()

  constructor(deps: RouterStoreDeps) {
    this.storage = deps.storage
    this.secrets = deps.secrets
    // Fail closed when secret protection adapter is omitted (never assume os-keyring).
    this.getSecretProtection = deps.getSecretProtection ?? (async () => 'unavailable')
    this.nowFn = deps.now ?? Date.now
    this.idGen = deps.idGenerator ?? randomUUID
    this.maxProcessedKeys = deps.maxProcessedKeys ?? DEFAULT_MAX_PROCESSED_KEYS
    this.maxShardBytes = deps.maxShardBytes ?? DEFAULT_MAX_SHARD_BYTES
    this.shardSpan = Math.max(10, deps.shardSpan ?? DEFAULT_SHARD_SPAN)
    this.dispatchIndexPageSize = Math.max(10, deps.dispatchIndexPageSize ?? DEFAULT_DISPATCH_INDEX_PAGE_SIZE)
    this.regexFlags = deps.regexFlags ?? 'i'
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString()
  }

  withConfigLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.configLock.run('global', fn)
  }

  withAccountLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    return this.accountLock.run(accountId, fn)
  }

  withMessageLock<T>(messageKey: string, fn: () => Promise<T>): Promise<T> {
    return this.messageLock.run(messageKey, fn)
  }

  withRecordLock<T>(recordId: string, fn: () => Promise<T>): Promise<T> {
    return this.recordLock.run(recordId, fn)
  }

  private async assertKeyringAvailable(): Promise<void> {
    let status: SecretProtectionStatus = 'unavailable'
    try {
      status = await this.getSecretProtection()
    } catch {
      status = 'unavailable'
    }
    if (status !== 'os-keyring') {
      throw new StoreError(
        'keyring_unavailable',
        'System keyring (os-keyring) is unavailable; refusing to read or persist credentials.'
      )
    }
  }

  private parseVersionedObject(raw: unknown, label: string): void {
    const version = detectStorageSchemaVersion(raw)
    if (version !== null && !isSupportedStorageVersion(version)) {
      throw new StoreError(
        'schema_unsupported',
        `${label} uses unsupported schemaVersion ${version} (expected ${STORAGE_SCHEMA_VERSION})`
      )
    }
  }

  private async loadConfigUnsafe(): Promise<RouterConfig> {
    const raw = await this.storage.get(STORAGE_KEYS.config)
    if (raw === null || raw === undefined) {
      return buildEmptyConfig(this.nowIso())
    }
    this.parseVersionedObject(raw, 'router.v1.config')
    const checked = validateRouterConfig(raw, {
      enforcePhase2: true,
      regexFlags: this.regexFlags
    })
    if (!checked.ok) {
      throw new StoreError(
        'storage_corrupt',
        `Stored router configuration is invalid: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    return checked.value
  }

  async loadConfig(): Promise<RouterConfig> {
    return this.loadConfigUnsafe()
  }

  private async commitConfigUnsafe(config: RouterConfig, expectedRevision: number): Promise<RouterConfig> {
    const current = await this.loadConfigUnsafe()
    if (current.revision !== expectedRevision) {
      throw new StoreError(
        'revision_conflict',
        `Config revision mismatch: expected ${expectedRevision}, current ${current.revision}`
      )
    }
    const next: RouterConfig = {
      ...config,
      schemaVersion: STORAGE_SCHEMA_VERSION,
      revision: expectedRevision + 1,
      updatedAt: this.nowIso()
    }
    const checked = validateRouterConfig(next, {
      enforcePhase2: true,
      regexFlags: this.regexFlags
    })
    if (!checked.ok) {
      throw new StoreError(
        'validation_failed',
        `Configuration validation failed: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    await this.storage.set(STORAGE_KEYS.config, checked.value)
    return checked.value
  }

  private makeSecretRef(accountId: string, kind: 'auth' | 'proxy'): string {
    const token = this.idGen().replace(/[^A-Za-z0-9]/g, '').slice(0, 16) || String(this.nowFn())
    return `imap.${accountId}.${kind}.${token}`
  }

  async saveAccount(input: SaveAccountInput): Promise<{ config: RouterConfig; account: AccountEditDto }> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      assertSafeKeySegment('accountId', input.account.id)
      const existing = current.accounts.find((a) => a.id === input.account.id)

      const newPassword =
        typeof input.password === 'string' && input.password.length > 0 ? input.password : undefined
      const newProxyAuth = input.proxyAuth ?? undefined

      if (!existing && !newPassword) {
        throw new StoreError('validation_failed', 'New account requires an IMAP authorization code.')
      }

      if (existing) {
        const identityChanged = requiresReauthorization(existing, input.account)
        if (identityChanged && !newPassword) {
          throw new StoreError(
            'reauth_required',
            'Connection identity changed (host/port/username/tlsMode/preset); a fresh authorization code is required.'
          )
        }
      }

      const proxyChanged = existing
        ? requiresProxyReauthorization(existing.proxy, input.account.proxy)
        : Boolean(input.account.proxy)
      if (
        existing &&
        proxyChanged &&
        existing.proxy?.secretRef &&
        !input.clearProxyAuth &&
        !newProxyAuth
      ) {
        throw new StoreError(
          'reauth_required',
          'Proxy target changed; re-enter proxy credentials or explicitly clear proxy authentication.'
        )
      }

      const createdSecretKeys: string[] = []
      const obsoleteSecretKeys: string[] = []

      let secretRef = existing?.secretRef ?? ''
      let proxySecretRef: string | undefined = input.account.proxy
        ? existing?.proxy?.secretRef
        : undefined

      if (input.clearProxyAuth || !input.account.proxy) {
        if (existing?.proxy?.secretRef) {
          obsoleteSecretKeys.push(existing.proxy.secretRef)
        }
        proxySecretRef = undefined
      }

      if (newPassword || newProxyAuth) {
        await this.assertKeyringAvailable()
      }

      try {
        if (newPassword) {
          const nextRef = this.makeSecretRef(input.account.id, 'auth')
          // Pre-register before set() so a throw after persistence still triggers cleanup.
          createdSecretKeys.push(nextRef)
          await this.secrets.set(nextRef, newPassword)
          if (existing?.secretRef) obsoleteSecretKeys.push(existing.secretRef)
          secretRef = nextRef
        }

        if (input.account.proxy && newProxyAuth) {
          const nextProxyRef = this.makeSecretRef(input.account.id, 'proxy')
          createdSecretKeys.push(nextProxyRef)
          await this.secrets.set(nextProxyRef, JSON.stringify(newProxyAuth))
          if (existing?.proxy?.secretRef && !obsoleteSecretKeys.includes(existing.proxy.secretRef)) {
            obsoleteSecretKeys.push(existing.proxy.secretRef)
          }
          proxySecretRef = nextProxyRef
        } else if (input.account.proxy && proxyChanged && !newProxyAuth && !existing?.proxy?.secretRef) {
          proxySecretRef = undefined
        }

        const nextAccount: AccountConfig = {
          schemaVersion: STORAGE_SCHEMA_VERSION,
          id: input.account.id,
          label: input.account.label,
          enabled: input.account.enabled,
          preset: input.account.preset,
          host: input.account.host,
          port: input.account.port,
          tlsMode: input.account.tlsMode,
          username: input.account.username,
          secretRef,
          sendImapId: input.account.sendImapId,
          syncMode: input.account.syncMode,
          pollIntervalMinutes: input.account.pollIntervalMinutes,
          folders: input.account.folders.map((f) => ({ id: f.id, name: f.name, enabled: f.enabled }))
        }
        if (input.account.proxy) {
          nextAccount.proxy = {
            protocol: input.account.proxy.protocol,
            host: input.account.proxy.host,
            port: input.account.proxy.port,
            ...(proxySecretRef ? { secretRef: proxySecretRef } : {})
          }
        }

        const accounts = existing
          ? current.accounts.map((a) => (a.id === nextAccount.id ? nextAccount : a))
          : [...current.accounts, nextAccount]

        const committed = await this.commitConfigUnsafe(
          { ...current, accounts },
          input.expectedRevision
        )

        for (const oldKey of obsoleteSecretKeys) {
          await this.secrets.delete(oldKey).catch(() => {})
        }

        const dto = toAccountEditDto(nextAccount, {
          hasPassword: Boolean(nextAccount.secretRef),
          hasProxyAuth: Boolean(nextAccount.proxy?.secretRef)
        })
        return { config: committed, account: dto }
      } catch (err) {
        // Compensate by deleting only the single newly written secret keys from this failed save.
        for (const key of createdSecretKeys) {
          await this.secrets.delete(key).catch(() => {})
        }
        throw err
      }
    })
  }

  async deleteAccount(input: {
    accountId: string
    expectedRevision: number
    removeLinkedRules?: boolean
  }): Promise<{ config: RouterConfig; removedRuleIds: string[] }> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      const existing = current.accounts.find((a) => a.id === input.accountId)
      if (!existing) {
        throw new StoreError('not_found', `Account "${input.accountId}" not found`)
      }
      const linkedRules = current.rules.filter((r) => r.accountId === input.accountId)
      if (linkedRules.length > 0 && !input.removeLinkedRules) {
        throw new StoreError(
          'in_use',
          `Account "${input.accountId}" is referenced by ${linkedRules.length} rule(s)`
        )
      }
      const removedRuleIds = linkedRules.map((r) => r.id)
      const committed = await this.commitConfigUnsafe(
        {
          ...current,
          accounts: current.accounts.filter((a) => a.id !== input.accountId),
          rules: input.removeLinkedRules
            ? current.rules.filter((r) => r.accountId !== input.accountId)
            : current.rules
        },
        input.expectedRevision
      )

      await this.secrets.delete(existing.secretRef).catch(() => {})
      if (existing.proxy?.secretRef) {
        await this.secrets.delete(existing.proxy.secretRef).catch(() => {})
      }
      return { config: committed, removedRuleIds }
    })
  }

  async getAccountEditDto(accountId: string): Promise<AccountEditDto | null> {
    const config = await this.loadConfigUnsafe()
    const account = config.accounts.find((a) => a.id === accountId)
    if (!account) return null
    let hasPassword = false
    let hasProxyAuth = false
    const protection = await this.getSecretProtection()
    if (protection === 'os-keyring') {
      hasPassword = (await this.secrets.get(account.secretRef)) !== null
      hasProxyAuth = account.proxy?.secretRef
        ? (await this.secrets.get(account.proxy.secretRef)) !== null
        : false
    }
    return toAccountEditDto(account, { hasPassword, hasProxyAuth })
  }

  /** Internal runtime resolver for IMAP connections; never expose result to Panel or logs. */
  async resolveAccountSecrets(
    accountId: string
  ): Promise<{ password: string; proxyUrl?: string }> {
    await this.assertKeyringAvailable()
    const config = await this.loadConfigUnsafe()
    const account = config.accounts.find((a) => a.id === accountId)
    if (!account) {
      throw new StoreError('not_found', `Account "${accountId}" not found`)
    }
    const password = await this.secrets.get(account.secretRef)
    if (!password) {
      throw new StoreError('secret_missing', `Stored credentials missing for account "${accountId}"`)
    }
    let proxyUrl: string | undefined
    if (account.proxy) {
      let auth: StoredProxyAuth | null = null
      if (account.proxy.secretRef) {
        const rawAuth = await this.secrets.get(account.proxy.secretRef)
        if (!rawAuth) {
          throw new StoreError(
            'secret_missing',
            `Stored proxy credentials missing for account "${accountId}"`
          )
        }
        try {
          const parsed = JSON.parse(rawAuth) as Partial<StoredProxyAuth>
          if (typeof parsed.username === 'string' && typeof parsed.password === 'string') {
            auth = { username: parsed.username, password: parsed.password }
          } else {
            throw new Error('bad proxy auth shape')
          }
        } catch {
          throw new StoreError('storage_corrupt', 'Stored proxy credential payload is invalid')
        }
      }
      proxyUrl = serializeProxyUrlWithAuth(account.proxy, auth)
    }
    return { password, proxyUrl }
  }

  async saveArchiveProfile(input: {
    expectedRevision: number
    profile: Omit<ArchiveProfile, 'schemaVersion'>
  }): Promise<RouterConfig> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      const nextProfile: ArchiveProfile = {
        ...input.profile,
        schemaVersion: STORAGE_SCHEMA_VERSION
      }
      const checked = validateArchiveProfileAbsolute(nextProfile)
      if (!checked.ok) {
        throw new StoreError(
          'validation_failed',
          `Archive profile invalid: ${checked.errors.join('; ')}`,
          checked.errors
        )
      }
      const exists = current.archiveProfiles.some((p) => p.id === nextProfile.id)
      const archiveProfiles = exists
        ? current.archiveProfiles.map((p) => (p.id === nextProfile.id ? checked.value : p))
        : [...current.archiveProfiles, checked.value]
      return this.commitConfigUnsafe({ ...current, archiveProfiles }, input.expectedRevision)
    })
  }

  async deleteArchiveProfile(input: {
    profileId: string
    expectedRevision: number
  }): Promise<RouterConfig> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      if (!current.archiveProfiles.some((p) => p.id === input.profileId)) {
        throw new StoreError('not_found', `Archive profile "${input.profileId}" not found`)
      }
      const refs = current.rules.filter((r) => r.archiveProfileId === input.profileId)
      if (refs.length > 0) {
        throw new StoreError(
          'in_use',
          `Archive profile "${input.profileId}" is referenced by ${refs.length} rule(s)`
        )
      }
      return this.commitConfigUnsafe(
        {
          ...current,
          archiveProfiles: current.archiveProfiles.filter((p) => p.id !== input.profileId)
        },
        input.expectedRevision
      )
    })
  }

  async saveRule(input: SaveRuleInput): Promise<RouterConfig> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      const nextRule: RoutingRule = {
        ...input.rule,
        schemaVersion: STORAGE_SCHEMA_VERSION
      }
      const checked = validatePhase2RoutingRule(nextRule, { regexFlags: this.regexFlags })
      if (!checked.ok) {
        throw new StoreError(
          'validation_failed',
          `Routing rule invalid: ${checked.errors.join('; ')}`,
          checked.errors
        )
      }
      if (hasEmptyConditions(checked.value)) {
        const expectedDigest = computeRuleConfirmationDigest(input.rule, input.expectedRevision)
        if (
          !input.emptyConditionConfirmation ||
          input.emptyConditionConfirmation.revision !== input.expectedRevision ||
          input.emptyConditionConfirmation.digest !== expectedDigest
        ) {
          throw new StoreError(
            'confirmation_required',
            'Empty-condition rule requires explicit confirmation bound to the current draft and revision.'
          )
        }
      }
      const exists = current.rules.some((r) => r.id === checked.value.id)
      const rules = exists
        ? current.rules.map((r) => (r.id === checked.value.id ? checked.value : r))
        : [...current.rules, checked.value]
      return this.commitConfigUnsafe({ ...current, rules }, input.expectedRevision)
    })
  }

  async deleteRule(input: { ruleId: string; expectedRevision: number }): Promise<RouterConfig> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      if (!current.rules.some((r) => r.id === input.ruleId)) {
        throw new StoreError('not_found', `Rule "${input.ruleId}" not found`)
      }
      return this.commitConfigUnsafe(
        {
          ...current,
          rules: current.rules.filter((r) => r.id !== input.ruleId)
        },
        input.expectedRevision
      )
    })
  }

  async reorderRules(input: {
    expectedRevision: number
    orderedRuleIds: readonly string[]
  }): Promise<RouterConfig> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      const byId = new Map(current.rules.map((r) => [r.id, r]))
      if (input.orderedRuleIds.length !== byId.size) {
        throw new StoreError('validation_failed', 'orderedRuleIds must include every existing rule once')
      }
      const seen = new Set<string>()
      const reordered: RoutingRule[] = []
      for (const id of input.orderedRuleIds) {
        const rule = byId.get(id)
        if (!rule || seen.has(id)) {
          throw new StoreError('validation_failed', `Invalid or duplicate rule id "${id}"`)
        }
        seen.add(id)
        reordered.push(rule)
      }
      return this.commitConfigUnsafe({ ...current, rules: reordered }, input.expectedRevision)
    })
  }

  /**
   * Moves one rule up or down in the global effective priority ordering (ascending priority,
   * then array order). Swaps priorities when neighbors differ so the move takes effect immediately
   * even across paginated views (>25 rules).
   */
  async moveRule(input: {
    expectedRevision: number
    ruleId: string
    direction: 'up' | 'down'
  }): Promise<RouterConfig> {
    return this.withConfigLock(async () => {
      const current = await this.loadConfigUnsafe()
      if (current.revision !== input.expectedRevision) {
        throw new StoreError(
          'revision_conflict',
          `Config revision mismatch: expected ${input.expectedRevision}, current ${current.revision}`
        )
      }
      const indexed = current.rules.map((rule, originalIndex) => ({ rule, originalIndex }))
      indexed.sort((a, b) => a.rule.priority - b.rule.priority || a.originalIndex - b.originalIndex)
      const pos = indexed.findIndex((item) => item.rule.id === input.ruleId)
      if (pos < 0) {
        throw new StoreError('not_found', `Rule "${input.ruleId}" not found`)
      }
      const targetPos = input.direction === 'up' ? pos - 1 : pos + 1
      if (targetPos < 0 || targetPos >= indexed.length) {
        return this.commitConfigUnsafe({ ...current, rules: indexed.map((i) => i.rule) }, input.expectedRevision)
      }
      const currentItem = indexed[pos]
      const neighborItem = indexed[targetPos]
      const currentPriority = currentItem.rule.priority
      const neighborPriority = neighborItem.rule.priority

      const swappedRules = indexed.map((item, idx) => {
        if (idx === pos) {
          return { ...neighborItem.rule, priority: currentPriority }
        }
        if (idx === targetPos) {
          return { ...currentItem.rule, priority: neighborPriority }
        }
        return item.rule
      })
      return this.commitConfigUnsafe({ ...current, rules: swappedRules }, input.expectedRevision)
    })
  }

  async loadCursor(accountId: string, folderId: string): Promise<CursorState | null> {
    const key = formatCursorKey(accountId, folderId)
    const raw = await this.storage.get(key)
    if (raw === null || raw === undefined) return null
    this.parseVersionedObject(raw, key)
    const checked = validateCursorState(raw)
    if (!checked.ok) {
      throw new StoreError(
        'storage_corrupt',
        `Cursor "${key}" is invalid: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    if (checked.value.accountId !== accountId || checked.value.folderId !== folderId) {
      throw new StoreError('storage_corrupt', `Cursor "${key}" identity mismatch`)
    }
    return checked.value
  }

  async saveCursor(cursor: CursorState): Promise<CursorState> {
    const key = formatCursorKey(cursor.accountId, cursor.folderId)
    const existingRaw = await this.storage.get(key)
    if (existingRaw !== null && existingRaw !== undefined) {
      this.parseVersionedObject(existingRaw, key)
    }
    this.parseVersionedObject(cursor, key)
    const trimmedKeys =
      cursor.processedKeys.length > this.maxProcessedKeys
        ? cursor.processedKeys.slice(-this.maxProcessedKeys)
        : [...cursor.processedKeys]
    const next: CursorState = {
      ...cursor,
      processedKeys: trimmedKeys,
      updatedAt: cursor.updatedAt || this.nowIso()
    }
    const checked = validateCursorState(next)
    if (!checked.ok) {
      throw new StoreError(
        'validation_failed',
        `Cursor validation failed: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    await this.storage.set(key, checked.value)
    return checked.value
  }

  async getArchiveIntent(
    accountId: string,
    folderId: string,
    uidValidity: number,
    uid: number
  ): Promise<ArchiveIntentRecord | null> {
    const key = formatArchiveIntentStorageKey(accountId, folderId, uidValidity, uid)
    const raw = await this.storage.get(key)
    if (raw === null || raw === undefined) return null
    this.parseVersionedObject(raw, key)
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new StoreError('storage_corrupt', `Archive intent "${key}" is invalid`)
    }
    const rec = raw as Partial<ArchiveIntentRecord>
    if (
      rec.schemaVersion !== STORAGE_SCHEMA_VERSION ||
      typeof rec.archiveId !== 'string' ||
      typeof rec.ruleId !== 'string' ||
      typeof rec.recordId !== 'string' ||
      typeof rec.dateIso !== 'string' ||
      rec.accountId !== accountId ||
      rec.folderId !== folderId ||
      rec.uidValidity !== uidValidity ||
      rec.uid !== uid
    ) {
      throw new StoreError('storage_corrupt', `Archive intent "${key}" failed identity validation`)
    }
    return rec as ArchiveIntentRecord
  }

  async saveArchiveIntent(intent: ArchiveIntentRecord): Promise<ArchiveIntentRecord> {
    const key = formatArchiveIntentStorageKey(
      intent.accountId,
      intent.folderId,
      intent.uidValidity,
      intent.uid
    )
    const existingRaw = await this.storage.get(key)
    if (existingRaw !== null && existingRaw !== undefined) {
      this.parseVersionedObject(existingRaw, key)
    }
    this.parseVersionedObject(intent, key)
    if (intent.schemaVersion !== STORAGE_SCHEMA_VERSION) {
      throw new StoreError('schema_unsupported', `Archive intent uses unsupported schemaVersion`)
    }
    await this.storage.set(key, intent)
    return intent
  }

  private async loadProcessedIndexUnsafe(
    accountId: string,
    folderId: string,
    uidValidity: number
  ): Promise<ProcessedShardIndex> {
    const indexKey = formatProcessedIndexKey(accountId, folderId, uidValidity)
    const raw = await this.storage.get(indexKey)
    if (raw === null || raw === undefined) {
      return {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        accountId,
        folderId,
        uidValidity,
        ranges: [],
        updatedAt: this.nowIso()
      }
    }
    this.parseVersionedObject(raw, indexKey)
    const checked = validateProcessedShardIndex(raw)
    if (!checked.ok) {
      throw new StoreError(
        'storage_corrupt',
        `Processed index "${indexKey}" is invalid: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    if (
      checked.value.accountId !== accountId ||
      checked.value.folderId !== folderId ||
      checked.value.uidValidity !== uidValidity
    ) {
      throw new StoreError('storage_corrupt', `Processed index "${indexKey}" identity mismatch`)
    }
    return checked.value
  }

  private async loadProcessedShardUnsafe(
    key: string,
    expected?: { accountId: string; folderId: string; uidValidity: number }
  ): Promise<ProcessedShard | null> {
    const raw = await this.storage.get(key)
    if (raw === null || raw === undefined) return null
    this.parseVersionedObject(raw, key)
    const checked = validateProcessedShard(raw)
    if (!checked.ok) {
      throw new StoreError(
        'storage_corrupt',
        `Processed shard "${key}" is invalid: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    if (
      expected &&
      (checked.value.accountId !== expected.accountId ||
        checked.value.folderId !== expected.folderId ||
        checked.value.uidValidity !== expected.uidValidity)
    ) {
      throw new StoreError('storage_corrupt', `Processed shard "${key}" identity mismatch`)
    }
    return checked.value
  }

  async getProcessedEntry(
    accountId: string,
    folderId: string,
    uidValidity: number,
    uid: number
  ): Promise<ProcessedShardEntry | null> {
    const index = await this.loadProcessedIndexUnsafe(accountId, folderId, uidValidity)
    const match = index.ranges.find((r) => uid >= r.start && uid <= r.end)
    if (!match) return null
    const shard = await this.loadProcessedShardUnsafe(match.key, { accountId, folderId, uidValidity })
    if (!shard) {
      throw new StoreError(
        'storage_corrupt',
        `Processed shard "${match.key}" referenced by index is missing`
      )
    }
    const entry = shard.entries[String(uid)] ?? null
    if (entry) {
      const expectedKey = `${accountId}:${folderId}:${uidValidity}:${uid}`
      if (entry.key !== expectedKey) {
        throw new StoreError(
          'storage_corrupt',
          `Processed shard entry key mismatch for UID ${uid} in "${match.key}"`
        )
      }
    }
    return entry
  }

  async putProcessedEntry(
    accountId: string,
    folderId: string,
    uidValidity: number,
    uid: number,
    entry: ProcessedShardEntry
  ): Promise<void> {
    if (!Number.isSafeInteger(uid) || uid < 1) {
      throw new StoreError('validation_failed', 'uid must be a positive integer')
    }
    const indexKey = formatProcessedIndexKey(accountId, folderId, uidValidity)
    await this.processedLock.run(indexKey, async () => {
      const index = await this.loadProcessedIndexUnsafe(accountId, folderId, uidValidity)
      const existingIdx = index.ranges.findIndex((r) => uid >= r.start && uid <= r.end)

      if (existingIdx < 0) {
        const rangeStart = Math.floor((uid - 1) / this.shardSpan) * this.shardSpan + 1
        const rangeEnd = rangeStart + this.shardSpan - 1
        const key = formatProcessedShardKey(accountId, folderId, uidValidity, rangeStart, rangeEnd)
        const shard: ProcessedShard = {
          schemaVersion: STORAGE_SCHEMA_VERSION,
          accountId,
          folderId,
          uidValidity,
          rangeStart,
          rangeEnd,
          entries: { [String(uid)]: entry },
          updatedAt: this.nowIso()
        }
        if (utf8ByteLength(shard) > this.maxShardBytes) {
          throw new StoreError(
            'storage_limit',
            `Single processed entry exceeds maxShardBytes (${this.maxShardBytes})`
          )
        }
        // M21: never overwrite an unindexed existing shard with unsupported newer schemaVersion.
        const existingShardRaw = await this.storage.get(key)
        if (existingShardRaw !== null && existingShardRaw !== undefined) {
          this.parseVersionedObject(existingShardRaw, key)
        }
        await this.storage.set(key, shard)
        const nextRanges = [...index.ranges, { start: rangeStart, end: rangeEnd, key }].sort(
          (a, b) => a.start - b.start
        )
        await this.storage.set(indexKey, {
          ...index,
          ranges: nextRanges,
          updatedAt: this.nowIso()
        })
        return
      }

      const target = index.ranges[existingIdx]
      const currentShard = await this.loadProcessedShardUnsafe(target.key, {
        accountId,
        folderId,
        uidValidity
      })
      if (!currentShard) {
        throw new StoreError(
          'storage_corrupt',
          `Processed shard "${target.key}" referenced by index is missing`
        )
      }
      const nextEntries = { ...currentShard.entries, [String(uid)]: entry }
      const nowIso = this.nowIso()
      const candidate: ProcessedShard = {
        ...currentShard,
        entries: nextEntries,
        updatedAt: nowIso
      }
      if (utf8ByteLength(candidate) <= this.maxShardBytes) {
        await this.storage.set(target.key, candidate)
        return
      }

      // Recursively split in memory until EVERY child shard satisfies maxShardBytes before writing.
      const splitRecursively = (
        rangeStart: number,
        rangeEnd: number,
        entries: Record<string, ProcessedShardEntry>
      ): Array<{ start: number; end: number; key: string; shard: ProcessedShard }> => {
        const key = formatProcessedShardKey(accountId, folderId, uidValidity, rangeStart, rangeEnd)
        const shard: ProcessedShard = {
          schemaVersion: STORAGE_SCHEMA_VERSION,
          accountId,
          folderId,
          uidValidity,
          rangeStart,
          rangeEnd,
          entries,
          updatedAt: nowIso
        }
        if (utf8ByteLength(shard) <= this.maxShardBytes) {
          return [{ start: rangeStart, end: rangeEnd, key, shard }]
        }
        if (rangeStart >= rangeEnd) {
          throw new StoreError(
            'storage_limit',
            `Processed shard for UID ${rangeStart} cannot split further and exceeds maxShardBytes (${this.maxShardBytes})`
          )
        }
        const mid = Math.floor((rangeStart + rangeEnd) / 2)
        const leftEntries: Record<string, ProcessedShardEntry> = {}
        const rightEntries: Record<string, ProcessedShardEntry> = {}
        for (const [k, v] of Object.entries(entries)) {
          if (Number(k) <= mid) leftEntries[k] = v
          else rightEntries[k] = v
        }
        return [
          ...splitRecursively(rangeStart, mid, leftEntries),
          ...splitRecursively(mid + 1, rangeEnd, rightEntries)
        ]
      }

      const splitShards = splitRecursively(target.start, target.end, nextEntries)
      // M21: verify every target child shard key does not hold an unsupported newer schemaVersion.
      for (const piece of splitShards) {
        const existingChildRaw = await this.storage.get(piece.key)
        if (existingChildRaw !== null && existingChildRaw !== undefined) {
          this.parseVersionedObject(existingChildRaw, piece.key)
        }
      }
      for (const piece of splitShards) {
        await this.storage.set(piece.key, piece.shard)
      }
      const nextRanges = [
        ...index.ranges.slice(0, existingIdx),
        ...splitShards.map((p) => ({ start: p.start, end: p.end, key: p.key })),
        ...index.ranges.slice(existingIdx + 1)
      ]
      await this.storage.set(indexKey, {
        ...index,
        ranges: nextRanges,
        updatedAt: nowIso
      })
    })
  }

  async getDispatchRecord(recordId: string): Promise<DispatchRecord | null> {
    const key = formatDispatchRecordKey(recordId)
    const raw = await this.storage.get(key)
    if (raw === null || raw === undefined) return null
    this.parseVersionedObject(raw, key)
    const checked = validateDispatchRecord(raw)
    if (!checked.ok) {
      throw new StoreError(
        'storage_corrupt',
        `Dispatch record "${key}" is invalid: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    return checked.value
  }

  async saveDispatchRecord(record: DispatchRecord): Promise<DispatchRecord> {
    return this.withRecordLock(record.id, async () => {
      const key = formatDispatchRecordKey(record.id)
      const existingRaw = await this.storage.get(key)
      if (existingRaw !== null && existingRaw !== undefined) {
        this.parseVersionedObject(existingRaw, key)
      }
      this.parseVersionedObject(record, key)
      const checked = validateDispatchRecord(record)
      if (!checked.ok) {
        throw new StoreError(
          'validation_failed',
          `Dispatch record invalid: ${checked.errors.join('; ')}`,
          checked.errors
        )
      }
      await this.storage.set(key, checked.value)
      await this.upsertDispatchIndexEntry(checked.value)
      return checked.value
    })
  }

  async updateDispatchRecord(
    recordId: string,
    updater: (current: DispatchRecord) => DispatchRecord
  ): Promise<DispatchRecord> {
    return this.withRecordLock(recordId, async () => {
      const key = formatDispatchRecordKey(recordId)
      const current = await this.getDispatchRecord(recordId)
      if (!current) {
        throw new StoreError('not_found', `Dispatch record "${recordId}" not found`)
      }
      const nextRaw = updater(current)
      this.parseVersionedObject(nextRaw, key)
      const checked = validateDispatchRecord({
        ...nextRaw,
        id: recordId,
        updatedAt: this.nowIso()
      })
      if (!checked.ok) {
        throw new StoreError(
          'validation_failed',
          `Dispatch record update invalid: ${checked.errors.join('; ')}`,
          checked.errors
        )
      }
      await this.storage.set(key, checked.value)
      await this.upsertDispatchIndexEntry(checked.value)
      return checked.value
    })
  }

  private async listDispatchIndexPageKeys(): Promise<number[]> {
    const keys = await this.storage.keys()
    const pages: number[] = []
    for (const key of keys) {
      if (!key.startsWith(STORAGE_KEYS.dispatchIndexPrefix)) continue
      const suffix = key.slice(STORAGE_KEYS.dispatchIndexPrefix.length)
      if (/^(?:0|[1-9]\d*)$/.test(suffix)) {
        pages.push(Number(suffix))
      }
    }
    return pages.sort((a, b) => a - b)
  }

  private async loadDispatchIndexPageUnsafe(page: number): Promise<DispatchIndexPage> {
    const key = formatDispatchIndexPageKey(page)
    const raw = await this.storage.get(key)
    if (raw === null || raw === undefined) {
      return {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        page,
        entries: [],
        updatedAt: this.nowIso()
      }
    }
    this.parseVersionedObject(raw, key)
    const checked = validateDispatchIndexPage(raw)
    if (!checked.ok) {
      throw new StoreError(
        'storage_corrupt',
        `Dispatch index page "${key}" is invalid: ${checked.errors.join('; ')}`,
        checked.errors
      )
    }
    return checked.value
  }

  private async upsertDispatchIndexEntry(record: DispatchRecord): Promise<void> {
    await this.dispatchIndexLock.run('global', async () => {
      const entry: DispatchIndexEntry = {
        id: record.id,
        archiveId: record.archiveId,
        accountId: record.accountId ?? null,
        ruleId: record.ruleId,
        status: record.status,
        truncated: Boolean(record.truncated),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt
      }
      const pages = await this.listDispatchIndexPageKeys()
      for (const pageNum of pages) {
        const page = await this.loadDispatchIndexPageUnsafe(pageNum)
        const idx = page.entries.findIndex((e) => e.id === record.id)
        if (idx >= 0) {
          const nextEntries = [...page.entries]
          nextEntries[idx] = entry
          await this.storage.set(formatDispatchIndexPageKey(pageNum), {
            ...page,
            entries: nextEntries,
            updatedAt: this.nowIso()
          })
          return
        }
      }
      const targetPageNum = pages.length > 0 ? pages[pages.length - 1] : 0
      const targetPage = await this.loadDispatchIndexPageUnsafe(targetPageNum)
      if (targetPage.entries.length < this.dispatchIndexPageSize) {
        await this.storage.set(formatDispatchIndexPageKey(targetPageNum), {
          ...targetPage,
          entries: [...targetPage.entries, entry],
          updatedAt: this.nowIso()
        })
        return
      }
      const nextPageNum = targetPageNum + 1
      await this.storage.set(formatDispatchIndexPageKey(nextPageNum), {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        page: nextPageNum,
        entries: [entry],
        updatedAt: this.nowIso()
      })
    })
  }

  async listDispatchRecords(query: DispatchRecordQuery = {}): Promise<DispatchRecordPageResult> {
    const pages = await this.listDispatchIndexPageKeys()
    const allEntries: DispatchIndexEntry[] = []
    for (const pageNum of pages) {
      const page = await this.loadDispatchIndexPageUnsafe(pageNum)
      allEntries.push(...page.entries)
    }
    const filtered = allEntries
      .filter((entry) => {
        if (query.accountId && entry.accountId !== query.accountId) return false
        if (query.ruleId && entry.ruleId !== query.ruleId) return false
        if (query.status && entry.status !== query.status) return false
        return true
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))

    const offset = Math.max(0, query.offset ?? 0)
    const limit = Math.max(1, Math.min(100, query.limit ?? 25))
    const slice = filtered.slice(offset, offset + limit)
    const items: DispatchRecord[] = []
    for (const meta of slice) {
      const record = await this.getDispatchRecord(meta.id)
      if (record) items.push(record)
    }
    const nextOffset = offset + slice.length < filtered.length ? offset + slice.length : null
    return { items, total: filtered.length, nextOffset }
  }

  /**
   * Recover in-flight `sending` records in O(N) using a single scan of primary records and index pages.
   * Only writes dirty index pages (0 redundant writes when all records are healthy and indexed).
   * Skips any record id in `options.activeSendingIds` so live concurrent dispatches are never clobbered.
   */
  async recoverInFlightRecords(options?: {
    activeSendingIds?: ReadonlySet<string>
  }): Promise<{ recoveredIds: string[]; repairedIndexCount: number; migration: MigrationState }> {
    const existingMigrationRaw = await this.storage.get(STORAGE_KEYS.migration)
    if (existingMigrationRaw !== null && existingMigrationRaw !== undefined) {
      this.parseVersionedObject(existingMigrationRaw, STORAGE_KEYS.migration)
    }

    const allKeys = await this.storage.keys()
    const indexPageNums: number[] = []
    const recordKeys: string[] = []
    for (const key of allKeys) {
      if (key.startsWith(STORAGE_KEYS.dispatchIndexPrefix)) {
        const suffix = key.slice(STORAGE_KEYS.dispatchIndexPrefix.length)
        if (/^(?:0|[1-9]\d*)$/.test(suffix)) indexPageNums.push(Number(suffix))
      } else if (key.startsWith(STORAGE_KEYS.dispatchPrefix)) {
        recordKeys.push(key)
      }
    }
    indexPageNums.sort((a, b) => a - b)

    const loadedPages = new Map<number, DispatchIndexPage>()
    const indexLocById = new Map<string, { pageNum: number; idx: number; entry: DispatchIndexEntry }>()
    for (const pageNum of indexPageNums) {
      const page = await this.loadDispatchIndexPageUnsafe(pageNum)
      loadedPages.set(pageNum, page)
      page.entries.forEach((entry, idx) => {
        indexLocById.set(entry.id, { pageNum, idx, entry })
      })
    }

    const dirtyPages = new Set<number>()
    const recoveredIds: string[] = []
    let repairedIndexCount = 0
    const nowIso = this.nowIso()

    const stageIndexUpdate = (record: DispatchRecord) => {
      const nextEntry: DispatchIndexEntry = {
        id: record.id,
        archiveId: record.archiveId,
        accountId: record.accountId ?? null,
        ruleId: record.ruleId,
        status: record.status,
        truncated: Boolean(record.truncated),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt
      }
      const existing = indexLocById.get(record.id)
      if (existing) {
        const prev = existing.entry
        const matches =
          prev.archiveId === nextEntry.archiveId &&
          prev.accountId === nextEntry.accountId &&
          prev.ruleId === nextEntry.ruleId &&
          prev.status === nextEntry.status &&
          prev.truncated === nextEntry.truncated &&
          prev.createdAt === nextEntry.createdAt &&
          prev.updatedAt === nextEntry.updatedAt
        if (matches) return
        const page = loadedPages.get(existing.pageNum)!
        page.entries[existing.idx] = nextEntry
        page.updatedAt = nowIso
        existing.entry = nextEntry
        dirtyPages.add(existing.pageNum)
        repairedIndexCount += 1
        return
      }
      let targetPageNum =
        indexPageNums.length > 0 ? indexPageNums[indexPageNums.length - 1] : 0
      let targetPage = loadedPages.get(targetPageNum)
      if (!targetPage) {
        targetPage = {
          schemaVersion: STORAGE_SCHEMA_VERSION,
          page: targetPageNum,
          entries: [],
          updatedAt: nowIso
        }
        loadedPages.set(targetPageNum, targetPage)
        indexPageNums.push(targetPageNum)
      } else if (targetPage.entries.length >= this.dispatchIndexPageSize) {
        targetPageNum += 1
        targetPage = {
          schemaVersion: STORAGE_SCHEMA_VERSION,
          page: targetPageNum,
          entries: [],
          updatedAt: nowIso
        }
        loadedPages.set(targetPageNum, targetPage)
        indexPageNums.push(targetPageNum)
      }
      const idx = targetPage.entries.length
      targetPage.entries.push(nextEntry)
      targetPage.updatedAt = nowIso
      indexLocById.set(record.id, { pageNum: targetPageNum, idx, entry: nextEntry })
      dirtyPages.add(targetPageNum)
      repairedIndexCount += 1
    }

    for (const key of recordKeys) {
      const raw = await this.storage.get(key)
      if (raw === null || raw === undefined) continue
      this.parseVersionedObject(raw, key)
      const checked = validateDispatchRecord(raw)
      if (!checked.ok) {
        throw new StoreError(
          'storage_corrupt',
          `Dispatch record "${key}" is invalid during recovery: ${checked.errors.join('; ')}`,
          checked.errors
        )
      }
      let current = checked.value
      if (current.status === 'sending' && !options?.activeSendingIds?.has(current.id)) {
        let converted = false
        await this.withRecordLock(current.id, async () => {
          const latest = await this.getDispatchRecord(current.id)
          if (!latest || latest.status !== 'sending' || options?.activeSendingIds?.has(latest.id)) {
            return
          }
          const updated = {
            ...latest,
            status: 'uncertain' as const,
            errorCode: 'dispatch_uncertain',
            error: 'Interrupted while sending; manual verification required before re-dispatch.',
            updatedAt: nowIso
          }
          await this.storage.set(formatDispatchRecordKey(latest.id), updated)
          current = updated
          converted = true
        })
        if (converted) recoveredIds.push(current.id)
      }
      stageIndexUpdate(current)
    }

    for (const pageNum of dirtyPages) {
      const page = loadedPages.get(pageNum)
      if (page) {
        await this.storage.set(formatDispatchIndexPageKey(pageNum), page)
      }
    }

    const migration: MigrationState =
      recoveredIds.length === 0 && repairedIndexCount === 0 && existingMigrationRaw !== null && existingMigrationRaw !== undefined
        ? (existingMigrationRaw as MigrationState)
        : {
            schemaVersion: STORAGE_SCHEMA_VERSION,
            lastRecoveredAt: nowIso,
            note:
              recoveredIds.length > 0
                ? `Converted ${recoveredIds.length} interrupted sending record(s) to uncertain.`
                : null
          }

    if (recoveredIds.length > 0 || repairedIndexCount > 0 || existingMigrationRaw === null || existingMigrationRaw === undefined) {
      await this.storage.set(STORAGE_KEYS.migration, migration)
    }
    return { recoveredIds, repairedIndexCount, migration }
  }
}
