import { randomUUID } from 'node:crypto'
import { archiveMessage, computeArchiveId, readArchiveBundle } from './archive.ts'
import {
  TRUNCATED_UNREAD_REASON,
  dispatchArchive,
  isDispatchRecordActive,
  type LocalNotifyFn
} from './dispatch.ts'
import { isPhase2DispatchTarget } from './contracts.ts'
import {
  ImapError,
  ImapMessageTooLargeError,
  formatImapDate,
  nextCalendarDate,
  type FetchBodyPartsOptions,
  type FetchedBodyPartsResult,
  type ImapDateRange,
  type ImapExamineResult,
  type ImapMarkAsSeenResult,
  type MailSummary
} from './mail/imap.ts'
import type { ParsedMail } from './mail/mime.ts'
import type { ImapSessionClientLike } from './mail/session.ts'
import type { OrcaCliClient } from './orca-cli.ts'
import { compileRules, matchFirstRule, type RuleFullContent } from './rules.ts'
import {
  StoreError,
  formatArchiveIntentStorageKey,
  type ArchiveIntentRecord,
  type RouterStore
} from './store.ts'
import {
  DEFAULT_MAX_PROCESSED_KEYS,
  STORAGE_SCHEMA_VERSION,
  type ArchiveProfile,
  type CursorState,
  type DispatchRecord,
  type FolderConfig,
  type MailMetaV1,
  type ProcessedShardEntry,
  type RouterConfig,
  type RoutingRule,
  type StoragePort
} from './types.ts'

export const DEFAULT_OVERSIZED_BODY_BUDGET_BYTES = 512 * 1024
export const DEFAULT_SUMMARY_BATCH_SIZE = 40

export interface SyncImapClientLike extends ImapSessionClientLike {
  searchUidsAfter(
    afterUid: number,
    options?: { upperBoundUid?: number; windowSize?: number }
  ): Promise<number[]>
  searchLatestUids(
    limit: number,
    existsOrUidNext?: number,
    explicitUidNext?: number
  ): Promise<number[]>
  searchUidsSince(
    range: ImapDateRange,
    options?: { exists?: number; budgetMs?: number; signal?: AbortSignal }
  ): Promise<number[]>
  fetchSummaries(uids: readonly number[]): Promise<MailSummary[]>
  fetchFullMessage(
    uid: number,
    options?: { maxBytes?: number; signal?: AbortSignal }
  ): Promise<ParsedMail | null>
  fetchMessageBodyParts(
    uid: number,
    parts: MailSummary['parts'],
    options: FetchBodyPartsOptions
  ): Promise<FetchedBodyPartsResult>
  markAsSeen(
    folder: string,
    uid: number,
    expectedUidValidity: number
  ): Promise<ImapMarkAsSeenResult>
}

export type ArchiveIntent = ArchiveIntentRecord

export type ArchiveIntentPort = {
  get(key: string): Promise<ArchiveIntent | null>
  set(key: string, intent: ArchiveIntent): Promise<void>
}

export function formatArchiveIntentKey(
  accountId: string,
  folderId: string,
  uidValidity: number,
  uid: number
): string {
  return formatArchiveIntentStorageKey(accountId, folderId, uidValidity, uid)
}

export function createStorageArchiveIntentPort(storage: StoragePort): ArchiveIntentPort {
  return {
    async get(key) {
      const raw = await storage.get(key)
      if (raw === null || raw === undefined) return null
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        throw new StoreError('storage_corrupt', `Archive intent "${key}" is invalid`)
      }
      const candidate = raw as Partial<ArchiveIntent>
      if (
        typeof candidate.schemaVersion === 'number' &&
        candidate.schemaVersion !== STORAGE_SCHEMA_VERSION
      ) {
        // M21: never return null for an unsupported newer schemaVersion (would trigger overwrite).
        throw new StoreError(
          'schema_unsupported',
          `Archive intent "${key}" uses unsupported schemaVersion ${candidate.schemaVersion}`
        )
      }
      if (
        candidate.schemaVersion === STORAGE_SCHEMA_VERSION &&
        typeof candidate.archiveId === 'string' &&
        typeof candidate.ruleId === 'string' &&
        typeof candidate.recordId === 'string' &&
        typeof candidate.dateIso === 'string' &&
        typeof candidate.accountId === 'string' &&
        typeof candidate.folderId === 'string' &&
        typeof candidate.uidValidity === 'number' &&
        typeof candidate.uid === 'number'
      ) {
        return candidate as ArchiveIntent
      }
      throw new StoreError('storage_corrupt', `Archive intent "${key}" has invalid fields`)
    },
    async set(key, intent) {
      const existingRaw = await storage.get(key)
      if (existingRaw !== null && existingRaw !== undefined && typeof existingRaw === 'object' && !Array.isArray(existingRaw)) {
        const existingVersion = (existingRaw as { schemaVersion?: unknown }).schemaVersion
        if (typeof existingVersion === 'number' && existingVersion !== STORAGE_SCHEMA_VERSION) {
          throw new StoreError(
            'schema_unsupported',
            `Archive intent "${key}" uses unsupported schemaVersion ${existingVersion}`
          )
        }
      }
      if (intent.schemaVersion !== STORAGE_SCHEMA_VERSION) {
        throw new StoreError('schema_unsupported', `Archive intent uses unsupported schemaVersion`)
      }
      await storage.set(key, intent)
    }
  }
}

export type SyncDeps = {
  store: RouterStore
  cli: OrcaCliClient
  notify?: LocalNotifyFn
  intents?: ArchiveIntentPort
  now?: () => number
  idGenerator?: () => string
  oversizedBodyBudgetBytes?: number
  summaryBatchSize?: number
  maxProcessedKeys?: number
  regexFlags?: string
  isStale?: () => boolean
}

export type SyncFolderResult = {
  status: 'complete' | 'incomplete' | 'aborted'
  accountId: string
  folderId: string
  uidValidity: number
  initializedNow: boolean
  uidValidityChanged: boolean
  previousLastUid: number
  nextLastUid: number
  scannedCount: number
  matchedCount: number
  archivedCount: number
  reusedArchiveCount: number
  dispatchedCount: number
  skippedDuplicateCount: number
  noMatchCount: number
  failedCount: number
  firstBlockedUid: number | null
  warnings: string[]
  error?: string
}

export type BackfillFolderInput = {
  config: RouterConfig
  accountId: string
  folder: FolderConfig
  client: SyncImapClientLike
  dateSince: string
  dateUntil: string
  targetRuleId?: string
  budgetMs?: number
  signal?: AbortSignal
}

export type BackfillFolderResult = {
  status: 'complete' | 'incomplete' | 'aborted'
  accountId: string
  folderId: string
  uidValidity: number
  matchedDateCount: number
  processedCount: number
  archivedCount: number
  dispatchedCount: number
  skippedDuplicateCount: number
  skippedOtherRuleCount: number
  noMatchCount: number
  failedCount: number
  warnings: string[]
  error?: string
}

function makeProcessedKey(
  accountId: string,
  folderId: string,
  uidValidity: number,
  uid: number
): string {
  return `${accountId}:${folderId}:${uidValidity}:${uid}`
}

function appendHotKey(existing: readonly string[], key: string, maxKeys: number): string[] {
  const deduped = existing.filter((k) => k !== key)
  deduped.push(key)
  return deduped.length > maxKeys ? deduped.slice(-maxKeys) : deduped
}

function computeUpperBoundUid(examine: ImapExamineResult): number | undefined {
  if (examine.uidNext > 1) return examine.uidNext - 1
  return undefined
}

async function resolveBaselineLastUid(
  client: SyncImapClientLike,
  examine: ImapExamineResult
): Promise<number> {
  if (examine.uidNext > 1) {
    return examine.uidNext - 1
  }
  if (examine.exists === 0) {
    return 0
  }
  const latest = await client.searchLatestUids(1, examine.exists, examine.uidNext)
  return latest.length > 0 ? latest[latest.length - 1] : 0
}

function buildOversizedParsedMail(
  summary: MailSummary,
  body: FetchedBodyPartsResult
): ParsedMail {
  return {
    header: {
      uid: summary.uid,
      messageId: summary.messageId ?? '',
      subject: summary.subject,
      fromName: summary.fromName,
      fromAddress: summary.fromAddress,
      date: summary.headerDate ?? '',
      rawHeaders: {}
    },
    plainText: body.plainText,
    html: body.html,
    searchableText: body.searchableText,
    inlineParts: [],
    attachments: [],
    warnings: [...body.warnings],
    complete: false
  }
}

type MessageOutcome =
  | { kind: 'no_match' }
  | { kind: 'skipped_duplicate' }
  | { kind: 'skipped_other_rule' }
  | { kind: 'uidvalidity_changed'; observedUidValidity: number }
  | {
      kind: 'completed'
      matched: boolean
      archived: boolean
      reusedArchive: boolean
      dispatched: boolean
      hotKey: string
      warnings: string[]
    }
  | { kind: 'incomplete'; error: string; warnings: string[] }

function isFatalTransportError(err: unknown): boolean {
  return (
    err instanceof ImapError &&
    (err.code === 'connection_closed' ||
      err.code === 'timeout' ||
      err.code === 'protocol_limit')
  )
}

function isRetryableBackfillDisconnect(
  err: unknown,
  deadlineMs: number | null,
  nowFn: () => number
): boolean {
  if (!(err instanceof ImapError)) return false
  if (err.code === 'connection_closed') return true
  if (err.code === 'timeout') {
    return deadlineMs === null || nowFn() < deadlineMs
  }
  return false
}

async function persistProcessedSnapshot(
  store: RouterStore,
  accountId: string,
  folderId: string,
  uidValidity: number,
  uid: number,
  record: DispatchRecord,
  nowIso: string
): Promise<void> {
  const entry: ProcessedShardEntry = {
    key: makeProcessedKey(accountId, folderId, uidValidity, uid),
    archiveId: record.archiveId,
    archiveDir: record.archiveDir,
    metaPath: record.metaPath,
    ruleId: record.ruleId,
    recordId: record.id,
    status: record.status,
    truncated: Boolean(record.truncated),
    markAsReadStatus: record.markAsReadStatus,
    updatedAt: nowIso
  }
  await store.putProcessedEntry(accountId, folderId, uidValidity, uid, entry)
}

async function maybeMarkAsSeenAfterDispatch(input: {
  client: SyncImapClientLike
  folderName: string
  uid: number
  uidValidity: number
  rule: RoutingRule
  record: DispatchRecord
  truncated: boolean
  deps: SyncDeps
  signal?: AbortSignal
}): Promise<{ record: DispatchRecord; usedSelect: boolean; warning?: string }> {
  const { client, folderName, uid, uidValidity, rule, truncated, deps, signal } = input
  let current = input.record

  // O3: truncated archives always stay unread with explicit skipped reason regardless of markAsRead toggle.
  if (truncated) {
    current = await deps.store.updateDispatchRecord(current.id, (cur) => ({
      ...cur,
      markAsReadStatus: 'skipped',
      markAsReadError: TRUNCATED_UNREAD_REASON
    }))
    return {
      record: current,
      usedSelect: false,
      warning: `uid_${uid}_truncated_kept_unread`
    }
  }

  if (!rule.markAsRead) {
    if (current.markAsReadStatus !== 'not_requested') {
      current = await deps.store.updateDispatchRecord(current.id, (cur) => ({
        ...cur,
        markAsReadStatus: 'not_requested',
        markAsReadError: null
      }))
    }
    return { record: current, usedSelect: false }
  }

  if (current.status !== 'accepted') {
    current = await deps.store.updateDispatchRecord(current.id, (cur) => ({
      ...cur,
      markAsReadStatus: 'skipped',
      markAsReadError: `Dispatch status is "${cur.status}"; keeping message unread`
    }))
    return { record: current, usedSelect: false }
  }

  if (deps.isStale?.() || signal?.aborted) {
    current = await deps.store.updateDispatchRecord(current.id, (cur) => ({
      ...cur,
      markAsReadStatus: 'skipped',
      markAsReadError: 'Lifecycle aborted before setting \\Seen'
    }))
    return { record: current, usedSelect: false }
  }

  const seenResult = await client.markAsSeen(folderName, uid, uidValidity)
  if (seenResult.marked) {
    current = await deps.store.updateDispatchRecord(current.id, (cur) => ({
      ...cur,
      markAsReadStatus: 'marked',
      markAsReadError: null
    }))
    return { record: current, usedSelect: true }
  }

  // Mark-as-read failure never rolls back archive or accepted dispatch.
  current = await deps.store.updateDispatchRecord(current.id, (cur) => ({
    ...cur,
    markAsReadStatus: 'failed',
    markAsReadError: seenResult.error ?? 'Failed to set \\Seen flag'
  }))
  return {
    record: current,
    usedSelect: true,
    warning: `uid_${uid}_mark_as_read_failed`
  }
}

function getProfileMap(config: RouterConfig): Map<string, ArchiveProfile> {
  return new Map(config.archiveProfiles.map((p) => [p.id, p]))
}

async function loadIntentDurable(
  deps: SyncDeps,
  accountId: string,
  folderId: string,
  uidValidity: number,
  uid: number
): Promise<ArchiveIntent | null> {
  if (deps.intents) {
    const key = formatArchiveIntentKey(accountId, folderId, uidValidity, uid)
    const hit = await deps.intents.get(key)
    if (
      hit &&
      hit.accountId === accountId &&
      hit.folderId === folderId &&
      hit.uidValidity === uidValidity &&
      hit.uid === uid
    ) {
      return hit
    }
    return null
  }
  return deps.store.getArchiveIntent(accountId, folderId, uidValidity, uid)
}

async function saveIntentDurable(deps: SyncDeps, intent: ArchiveIntent): Promise<void> {
  if (deps.intents) {
    const key = formatArchiveIntentKey(
      intent.accountId,
      intent.folderId,
      intent.uidValidity,
      intent.uid
    )
    await deps.intents.set(key, intent)
    return
  }
  await deps.store.saveArchiveIntent(intent)
}

async function verifyReExaminedUidValidity(
  client: SyncImapClientLike,
  folderName: string,
  expectedUidValidity: number
): Promise<{ ok: true } | { ok: false; observedUidValidity: number }> {
  const reExamined = await client.examine(folderName)
  if (
    !Number.isSafeInteger(reExamined.uidValidity) ||
    reExamined.uidValidity <= 0 ||
    reExamined.uidValidity !== expectedUidValidity
  ) {
    return { ok: false, observedUidValidity: reExamined.uidValidity }
  }
  return { ok: true }
}

/**
 * Process one message through the strict ordered commit pipeline:
 * dedup -> exclusive 2-stage match -> intent -> atomic archive -> pending -> sending -> dispatch
 * -> accepted/failed/uncertain -> optional markAsSeen -> processed index persistence.
 */
export async function processSingleMessage(input: {
  config: RouterConfig
  accountId: string
  folder: FolderConfig
  uidValidity: number
  summary: MailSummary
  client: SyncImapClientLike
  targetRuleId?: string
  deps: SyncDeps
  signal?: AbortSignal
  onSelectAttempted?: () => void
}): Promise<MessageOutcome> {
  const {
    config,
    accountId,
    folder,
    uidValidity,
    summary,
    client,
    targetRuleId,
    deps,
    signal,
    onSelectAttempted
  } = input
  const nowFn = deps.now ?? Date.now
  const idGen = deps.idGenerator ?? randomUUID
  const hotKey = makeProcessedKey(accountId, folder.id, uidValidity, summary.uid)
  const warnings: string[] = []
  const expectedSource = { accountId, folderId: folder.id, uidValidity, uid: summary.uid }
  const expectedArchiveId = computeArchiveId(expectedSource)

  if (deps.isStale?.() || signal?.aborted) {
    return { kind: 'incomplete', error: 'aborted', warnings }
  }

  return deps.store.withMessageLock(hotKey, async (): Promise<MessageOutcome> => {
    const profileMap = getProfileMap(config)
    const ruleMap = new Map(config.rules.map((r) => [r.id, r]))
    const compiled = compileRules(config.rules, { regexFlags: deps.regexFlags ?? 'i' })
    const oversizedBodyBudget =
      deps.oversizedBodyBudgetBytes ?? DEFAULT_OVERSIZED_BODY_BUDGET_BYTES

    let fetchedOversized = false
    let oversizedReason: string | null = null
    let loadErrorCode: string | null = null

    const loadContentOnDemand = async (
      evaluatingRule: RoutingRule,
      existing: RuleFullContent | null
    ): Promise<RuleFullContent | null> => {
      const ruleProfile = profileMap.get(evaluatingRule.archiveProfileId)
      const ruleLimit = ruleProfile ? ruleProfile.maxMessageBytes : 32 * 1024 * 1024
      const canUpgradeFromBounded =
        existing !== null &&
        existing.fetchMode === 'bounded_parts' &&
        (summary.sizeBytes === null || summary.sizeBytes <= ruleLimit)
      if (existing && !canUpgradeFromBounded) {
        return existing
      }
      if (summary.sizeBytes !== null && summary.sizeBytes > ruleLimit) {
        fetchedOversized = true
        oversizedReason = `Message size ${summary.sizeBytes} bytes exceeded configured limit ${ruleLimit} bytes`
        const bodyRes = await client.fetchMessageBodyParts(summary.uid, summary.parts, {
          maxBytes: Math.min(ruleLimit, oversizedBodyBudget),
          signal
        })
        return {
          parsedMail: buildOversizedParsedMail(summary, bodyRes),
          bodyTruncated: bodyRes.bodyTruncated,
          attachmentsComplete: false,
          fetchMode: 'bounded_parts',
          fetchLimitBytes: ruleLimit,
          warnings: bodyRes.warnings
        }
      }
      try {
        const parsedMail = await client.fetchFullMessage(summary.uid, {
          maxBytes: ruleLimit,
          signal
        })
        if (!parsedMail) return null
        fetchedOversized = false
        oversizedReason = null
        // M08: separate body completeness from attachment_limit_exceeded so full bodies still allow `$` anchors.
        const bodyWarningIncomplete = parsedMail.warnings.some(
          (w) =>
            w.startsWith('missing_multipart_boundary') ||
            w.startsWith('missing_closing_boundary') ||
            w.startsWith('mime_depth_exceeded')
        )
        return {
          parsedMail,
          bodyTruncated: bodyWarningIncomplete,
          attachmentsComplete: parsedMail.complete,
          fetchMode: 'full',
          fetchLimitBytes: ruleLimit,
          warnings: parsedMail.warnings
        }
      } catch (err) {
        if (err instanceof ImapMessageTooLargeError) {
          loadErrorCode = 'message_too_large'
        }
        throw err
      }
    }

    // 1. Check durable sharded processed index first (handles crash recovery + evicted hot keys).
    const existingEntry = await deps.store.getProcessedEntry(
      accountId,
      folder.id,
      uidValidity,
      summary.uid
    )
    if (existingEntry) {
      if (existingEntry.key !== hotKey) {
        throw new StoreError('storage_corrupt', `Processed entry key mismatch for UID ${summary.uid}`)
      }
      const existingRecord = await deps.store.getDispatchRecord(existingEntry.recordId)
      if (existingRecord) {
        // R03: cross-check record identity against processed shard entry and current mail identity.
        if (
          existingRecord.archiveId !== existingEntry.archiveId ||
          (existingRecord.accountId !== undefined && existingRecord.accountId !== accountId) ||
          (existingRecord.folderId !== undefined && existingRecord.folderId !== folder.id) ||
          (existingRecord.uidValidity !== undefined && existingRecord.uidValidity !== uidValidity) ||
          (existingRecord.uid !== undefined && existingRecord.uid !== summary.uid)
        ) {
          throw new StoreError(
            'storage_corrupt',
            `Dispatch record "${existingRecord.id}" identity conflicts with processed entry for UID ${summary.uid}`
          )
        }
        if (existingRecord.status === 'sending') {
          // R04: never clobber a live concurrent sending dispatch; re-check under record lock.
          if (isDispatchRecordActive(existingRecord.id)) {
            return { kind: 'skipped_duplicate' }
          }
          await deps.store.withRecordLock(existingRecord.id, async () => {
            if (isDispatchRecordActive(existingRecord.id)) return
            const latest = await deps.store.getDispatchRecord(existingRecord.id)
            if (!latest || latest.status !== 'sending') return
            const recovered = await deps.store.updateDispatchRecord(latest.id, (cur) => ({
              ...cur,
              status: 'uncertain',
              errorCode: 'dispatch_uncertain',
              error: 'Interrupted while sending; manual verification required before re-dispatch.'
            }))
            await persistProcessedSnapshot(
              deps.store,
              accountId,
              folder.id,
              uidValidity,
              summary.uid,
              recovered,
              new Date(nowFn()).toISOString()
            )
          })
          return { kind: 'skipped_duplicate' }
        }
        if (existingRecord.status === 'pending') {
          // M05: targeted backfill must re-verify exclusive ownership across ALL enabled rules before resuming pending.
          if (targetRuleId) {
            if (existingRecord.ruleId !== targetRuleId) {
              return { kind: 'skipped_other_rule' }
            }
            const reMatch = await matchFirstRule({
              compiled,
              accountId,
              folderId: folder.id,
              summary,
              loadFullContent: loadContentOnDemand,
              now: deps.now
            })
            warnings.push(...reMatch.warnings)
            if (reMatch.outcome !== 'matched' || reMatch.rule.id !== targetRuleId) {
              return { kind: 'skipped_other_rule' }
            }
          }
          if (deps.isStale?.() || signal?.aborted) {
            return { kind: 'incomplete', error: 'aborted_before_dispatch', warnings }
          }
          const rule = ruleMap.get(existingRecord.ruleId)
          const profile = rule ? profileMap.get(rule.archiveProfileId) : undefined
          if (profile && rule && existingRecord.targetSnapshot) {
            const bundle = await readArchiveBundle({
              archiveRoot: profile.rootDirectory,
              archiveDir: existingRecord.archiveDir,
              metaPath: existingRecord.metaPath,
              expectedArchiveId: existingRecord.archiveId,
              expectedSource
            })
            let record = await dispatchArchive(
              {
                archiveId: existingRecord.archiveId,
                archiveDir: bundle.archiveDir,
                metaPath: bundle.metaPath,
                meta: bundle.meta,
                ruleId: rule.id,
                target: existingRecord.targetSnapshot,
                existingRecordId: existingRecord.id,
                signal,
                isStale: deps.isStale
              },
              { store: deps.store, cli: deps.cli, notify: deps.notify, now: deps.now, idGenerator: deps.idGenerator }
            )
            if (rule.markAsRead && !bundle.meta.truncated && record.status === 'accepted' && !deps.isStale?.() && !signal?.aborted) {
              onSelectAttempted?.()
            }
            const seenOut = await maybeMarkAsSeenAfterDispatch({
              client,
              folderName: folder.name,
              uid: summary.uid,
              uidValidity,
              rule,
              record,
              truncated: bundle.meta.truncated,
              deps,
              signal
            })
            record = seenOut.record
            if (seenOut.warning) warnings.push(seenOut.warning)
            await persistProcessedSnapshot(
              deps.store,
              accountId,
              folder.id,
              uidValidity,
              summary.uid,
              record,
              new Date(nowFn()).toISOString()
            )
            if (seenOut.usedSelect) {
              const checkUv = await verifyReExaminedUidValidity(client, folder.name, uidValidity)
              if (!checkUv.ok) {
                return { kind: 'uidvalidity_changed', observedUidValidity: checkUv.observedUidValidity }
              }
            }
            return {
              kind: 'completed',
              matched: true,
              archived: false,
              reusedArchive: true,
              dispatched: true,
              hotKey,
              warnings
            }
          }
        }
      }
      return { kind: 'skipped_duplicate' }
    }

    // 2. Check durable archive intent BEFORE re-evaluating rules so recovery never silently switches rule/target (M17).
    const existingIntent = await loadIntentDurable(deps, accountId, folder.id, uidValidity, summary.uid)
    if (existingIntent && existingIntent.targetSnapshot && existingIntent.archiveDir && existingIntent.metaPath) {
      if (existingIntent.archiveId !== expectedArchiveId) {
        return { kind: 'incomplete', error: 'archive_intent_identity_mismatch', warnings }
      }
      if (targetRuleId && existingIntent.ruleId !== targetRuleId) {
        return { kind: 'skipped_other_rule' }
      }
      const intentRule = ruleMap.get(existingIntent.ruleId)
      const intentProfile = intentRule ? profileMap.get(intentRule.archiveProfileId) : undefined
      if (!intentProfile) {
        return { kind: 'incomplete', error: 'archive_intent_rule_unavailable', warnings }
      }
      const recoveredBundle = await readArchiveBundle({
        archiveRoot: intentProfile.rootDirectory,
        archiveDir: existingIntent.archiveDir,
        metaPath: existingIntent.metaPath,
        expectedArchiveId: existingIntent.archiveId,
        expectedSource
      }).catch(() => null)
      if (!recoveredBundle) {
        return { kind: 'incomplete', error: 'archive_intent_bundle_unavailable', warnings }
      }
      const prior = await deps.store.getDispatchRecord(existingIntent.recordId)
          if (prior && prior.status !== 'pending') {
            await persistProcessedSnapshot(
              deps.store,
              accountId,
              folder.id,
              uidValidity,
              summary.uid,
              prior,
              new Date(nowFn()).toISOString()
            )
            return {
              kind: 'completed',
              matched: true,
              archived: false,
              reusedArchive: true,
              dispatched: false,
              hotKey,
              warnings
            }
          }
          if (deps.isStale?.() || signal?.aborted) {
            return { kind: 'incomplete', error: 'aborted_before_dispatch', warnings }
          }
          let record = await dispatchArchive(
            {
              archiveId: existingIntent.archiveId,
              archiveDir: recoveredBundle.archiveDir,
              metaPath: recoveredBundle.metaPath,
              meta: recoveredBundle.meta,
              ruleId: existingIntent.ruleId,
              target: existingIntent.targetSnapshot,
              existingRecordId: existingIntent.recordId,
              initialMarkAsReadStatus: recoveredBundle.meta.truncated
                ? 'skipped'
                : existingIntent.markAsRead
                  ? 'skipped'
                  : 'not_requested',
              signal,
              isStale: deps.isStale
            },
            {
              store: deps.store,
              cli: deps.cli,
              notify: deps.notify,
              now: deps.now,
              idGenerator: deps.idGenerator
            }
          )
          const markAsReadFlag = Boolean(existingIntent.markAsRead)
          if (markAsReadFlag && !recoveredBundle.meta.truncated && record.status === 'accepted' && !deps.isStale?.() && !signal?.aborted) {
            onSelectAttempted?.()
          }
          const seenOut = await maybeMarkAsSeenAfterDispatch({
            client,
            folderName: folder.name,
            uid: summary.uid,
            uidValidity,
            rule: {
              ...(intentRule ?? {
                schemaVersion: STORAGE_SCHEMA_VERSION,
                id: existingIntent.ruleId,
                name: existingIntent.ruleId,
                enabled: false,
                priority: 0,
                accountId,
                folderIds: [],
                allowedSenders: [],
                blockedSenders: [],
                matchMode: 'all',
                conditions: [],
                archiveProfileId: intentProfile.id,
                markAsRead: markAsReadFlag,
                target: existingIntent.targetSnapshot
              }),
              markAsRead: markAsReadFlag
            },
            record,
            truncated: recoveredBundle.meta.truncated,
            deps,
            signal
          })
          record = seenOut.record
          if (seenOut.warning) warnings.push(seenOut.warning)
          await persistProcessedSnapshot(
            deps.store,
            accountId,
            folder.id,
            uidValidity,
            summary.uid,
            record,
            new Date(nowFn()).toISOString()
          )
          if (seenOut.usedSelect) {
            const checkUv = await verifyReExaminedUidValidity(client, folder.name, uidValidity)
            if (!checkUv.ok) {
              return { kind: 'uidvalidity_changed', observedUidValidity: checkUv.observedUidValidity }
            }
          }
          return {
            kind: 'completed',
            matched: true,
            archived: false,
            reusedArchive: true,
            dispatched: true,
            hotKey,
            warnings
          }
    }

    // 3. Two-stage exclusive rule evaluation over ALL enabled rules (O1 & O2).
    const matchResult = await matchFirstRule({
      compiled,
      accountId,
      folderId: folder.id,
      summary,
      loadFullContent: loadContentOnDemand,
      now: deps.now
    })
    warnings.push(...matchResult.warnings)

    if (matchResult.outcome === 'incomplete') {
      return {
        kind: 'incomplete',
        error: `${loadErrorCode ?? matchResult.errorCode}: ${matchResult.reason}`,
        warnings
      }
    }

    if (matchResult.outcome === 'no_match') {
      return { kind: 'no_match' }
    }

    const matchedRule = matchResult.rule
    // O2: targetRuleId backfill still evaluates all rules and only processes messages uniquely matching targetRuleId.
    if (targetRuleId && matchedRule.id !== targetRuleId) {
      return { kind: 'skipped_other_rule' }
    }

    const profile = profileMap.get(matchedRule.archiveProfileId)
    if (!profile) {
      return {
        kind: 'incomplete',
        error: `missing_archive_profile: "${matchedRule.archiveProfileId}"`,
        warnings
      }
    }

    // 4. Ensure content matches the matched rule's ArchiveProfile (never keep a bounded_parts cache when full fits).
    let parsedMail: ParsedMail | null = matchResult.loadedContent?.parsedMail ?? null
    const cachedFetchMode = matchResult.loadedContent?.fetchMode
    let truncated = fetchedOversized
    let truncationReason: string | null = oversizedReason
    let contentWarnings: string[] = [...(matchResult.loadedContent?.warnings ?? [])]

    const oversizedForProfile =
      summary.sizeBytes !== null && summary.sizeBytes > profile.maxMessageBytes

    if (oversizedForProfile && cachedFetchMode !== 'bounded_parts') {
      truncated = true
      truncationReason = `Message size ${summary.sizeBytes} bytes exceeded archive profile limit ${profile.maxMessageBytes} bytes`
      const bodyRes = await client.fetchMessageBodyParts(summary.uid, summary.parts, {
        maxBytes: Math.min(profile.maxMessageBytes, oversizedBodyBudget),
        signal
      })
      parsedMail = buildOversizedParsedMail(summary, bodyRes)
      contentWarnings = [...bodyRes.warnings]
    } else if (!parsedMail || (!oversizedForProfile && cachedFetchMode === 'bounded_parts')) {
      try {
        parsedMail = await client.fetchFullMessage(summary.uid, {
          maxBytes: profile.maxMessageBytes,
          signal
        })
      } catch (err) {
        if (err instanceof ImapMessageTooLargeError) {
          return {
            kind: 'incomplete',
            error: `message_too_large: ${err.message}`,
            warnings
          }
        }
        throw err
      }
      if (!parsedMail) {
        return {
          kind: 'incomplete',
          error: `content_unavailable: full message missing for UID ${summary.uid}`,
          warnings
        }
      }
      truncated = false
      truncationReason = null
      contentWarnings = [...parsedMail.warnings]
    }

    // Propagate incomplete MIME parsing (e.g. >64 attachments, depth limit, missing closing boundary) as truncated + O3.
    if (parsedMail && !parsedMail.complete && !truncated) {
      truncated = true
      truncationReason =
        parsedMail.warnings.length > 0
          ? `MIME parsing incomplete: ${parsedMail.warnings.join('; ')}`
          : 'MIME parsing incomplete; archive may be missing parts'
    }

    if (deps.isStale?.() || signal?.aborted) {
      return { kind: 'incomplete', error: 'aborted_before_archive', warnings }
    }

    // 5. Atomically archive first using fixed intent date, persisting original rule/target/paths in intent (M17).
    const recordId = existingIntent?.recordId ?? idGen()
    const intentDateIso = existingIntent?.dateIso ?? new Date(nowFn()).toISOString()
    const targetSnapshot = isPhase2DispatchTarget(matchedRule.target)
      ? matchedRule.target
      : undefined
    if (!existingIntent) {
      await saveIntentDurable(deps, {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        archiveId: expectedArchiveId,
        ruleId: matchedRule.id,
        recordId,
        accountId,
        folderId: folder.id,
        uidValidity,
        uid: summary.uid,
        dateIso: intentDateIso,
        targetSnapshot,
        markAsRead: matchedRule.markAsRead,
        createdAt: intentDateIso
      })
    }

    const archived = await archiveMessage({
      profile,
      source: {
        accountId,
        folderId: folder.id,
        folder: folder.name,
        uidValidity,
        uid: summary.uid
      },
      matchedRuleId: matchedRule.id,
      parsedMail,
      internalDate: summary.internalDate,
      truncated,
      truncationReason,
      warnings: [...warnings, ...contentWarnings],
      now: () => new Date(intentDateIso)
    })

    // Record committed archive location in durable intent for crash-safe recovery without switching targets.
    await saveIntentDurable(deps, {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      archiveId: archived.archiveId,
      ruleId: existingIntent?.ruleId ?? matchedRule.id,
      recordId,
      accountId,
      folderId: folder.id,
      uidValidity,
      uid: summary.uid,
      dateIso: intentDateIso,
      archiveDir: archived.archiveDir,
      metaPath: archived.metaPath,
      targetSnapshot: existingIntent?.targetSnapshot ?? targetSnapshot,
      markAsRead: existingIntent?.markAsRead ?? matchedRule.markAsRead,
      createdAt: intentDateIso
    })

    // Check whether an interrupted dispatch record already exists for this intent.
    const priorRecord = await deps.store.getDispatchRecord(recordId)
    if (priorRecord && priorRecord.status !== 'pending') {
      await persistProcessedSnapshot(
        deps.store,
        accountId,
        folder.id,
        uidValidity,
        summary.uid,
        priorRecord,
        new Date(nowFn()).toISOString()
      )
      return {
        kind: 'completed',
        matched: true,
        archived: !archived.reused,
        reusedArchive: archived.reused,
        dispatched: false,
        hotKey,
        warnings
      }
    }

    const pendingMeta: MailMetaV1 = archived.meta
    if (!priorRecord) {
      const pendingRecord: DispatchRecord = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: recordId,
        archiveId: archived.archiveId,
        archiveDir: archived.archiveDir,
        metaPath: archived.metaPath,
        ruleId: matchedRule.id,
        targetId: matchedRule.target.id,
        targetKind: matchedRule.target.kind,
        status: 'pending',
        markAsReadStatus: pendingMeta.truncated
          ? 'skipped'
          : matchedRule.markAsRead
            ? 'skipped'
            : 'not_requested',
        markAsReadError: pendingMeta.truncated ? TRUNCATED_UNREAD_REASON : null,
        error: null,
        createdAt: new Date(nowFn()).toISOString(),
        updatedAt: new Date(nowFn()).toISOString(),
        accountId,
        folderId: folder.id,
        uidValidity,
        uid: summary.uid,
        attempt: 1,
        ...(targetSnapshot ? { targetSnapshot } : {}),
        truncated: pendingMeta.truncated
      }
      await deps.store.saveDispatchRecord(pendingRecord)
      await persistProcessedSnapshot(
        deps.store,
        accountId,
        folder.id,
        uidValidity,
        summary.uid,
        pendingRecord,
        new Date(nowFn()).toISOString()
      )
    } else {
      await persistProcessedSnapshot(
        deps.store,
        accountId,
        folder.id,
        uidValidity,
        summary.uid,
        priorRecord,
        new Date(nowFn()).toISOString()
      )
    }

    if (deps.isStale?.() || signal?.aborted) {
      return { kind: 'incomplete', error: 'aborted_before_dispatch', warnings }
    }

    // 6. Execute dispatch state machine (pending -> sending -> accepted/failed/uncertain/skipped).
    let record = await dispatchArchive(
      {
        archiveId: archived.archiveId,
        archiveDir: archived.archiveDir,
        metaPath: archived.metaPath,
        meta: pendingMeta,
        ruleId: matchedRule.id,
        target: matchedRule.target,
        existingRecordId: recordId,
        initialMarkAsReadStatus: pendingMeta.truncated
          ? 'skipped'
          : matchedRule.markAsRead
            ? 'skipped'
            : 'not_requested',
        signal,
        isStale: deps.isStale
      },
      {
        store: deps.store,
        cli: deps.cli,
        notify: deps.notify,
        now: deps.now,
        idGenerator: deps.idGenerator
      }
    )

    // B05: mark selectAttempted BEFORE calling markAsSeen so any subsequent throw still forces EXAMINE re-check.
    if (matchedRule.markAsRead && !pendingMeta.truncated && record.status === 'accepted' && !deps.isStale?.() && !signal?.aborted) {
      onSelectAttempted?.()
    }
    const seenOut = await maybeMarkAsSeenAfterDispatch({
      client,
      folderName: folder.name,
      uid: summary.uid,
      uidValidity,
      rule: matchedRule,
      record,
      truncated: pendingMeta.truncated,
      deps,
      signal
    })
    record = seenOut.record
    if (seenOut.warning) warnings.push(seenOut.warning)

    // 8. Persist final processed index snapshot.
    await persistProcessedSnapshot(
      deps.store,
      accountId,
      folder.id,
      uidValidity,
      summary.uid,
      record,
      new Date(nowFn()).toISOString()
    )

    if (seenOut.usedSelect) {
      const checkUv = await verifyReExaminedUidValidity(client, folder.name, uidValidity)
      if (!checkUv.ok) {
        return { kind: 'uidvalidity_changed', observedUidValidity: checkUv.observedUidValidity }
      }
    }

    return {
      kind: 'completed',
      matched: true,
      archived: !archived.reused,
      reusedArchive: archived.reused,
      dispatched: true,
      hotKey,
      warnings
    }
  })
}

async function fetchSummariesBatched(
  client: SyncImapClientLike,
  uids: readonly number[],
  batchSize: number
): Promise<Map<number, MailSummary>> {
  const byUid = new Map<number, MailSummary>()
  for (let i = 0; i < uids.length; i += batchSize) {
    const chunk = uids.slice(i, i + batchSize)
    const summaries = await client.fetchSummaries(chunk)
    for (const s of summaries) byUid.set(s.uid, s)
  }
  return byUid
}

/**
 * Incremental folder sync:
 * - First run skips historical messages by aligning watermark to latest UID.
 * - UIDVALIDITY change isolates historical records and re-baselines to latest UID.
 * - Advances `lastUid` strictly along the contiguous completed boundary.
 */
export async function syncFolder(input: {
  config: RouterConfig
  accountId: string
  folder: FolderConfig
  client: SyncImapClientLike
  deps: SyncDeps
  signal?: AbortSignal
}): Promise<SyncFolderResult> {
  const { config, accountId, folder, client, deps, signal } = input
  const nowFn = deps.now ?? Date.now
  const maxProcessedKeys = deps.maxProcessedKeys ?? DEFAULT_MAX_PROCESSED_KEYS
  const batchSize = Math.max(1, Math.min(40, deps.summaryBatchSize ?? DEFAULT_SUMMARY_BATCH_SIZE))
  const warnings: string[] = []

  const examine = await client.examine(folder.name)
  if (!Number.isSafeInteger(examine.uidValidity) || examine.uidValidity <= 0) {
    return {
      status: 'incomplete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      initializedNow: false,
      uidValidityChanged: false,
      previousLastUid: 0,
      nextLastUid: 0,
      scannedCount: 0,
      matchedCount: 0,
      archivedCount: 0,
      reusedArchiveCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      noMatchCount: 0,
      failedCount: 1,
      firstBlockedUid: null,
      warnings,
      error: `Invalid or missing UIDVALIDITY (${examine.uidValidity}) for folder "${folder.name}"`
    }
  }

  let cursor = await deps.store.loadCursor(accountId, folder.id)

  if (!cursor || !cursor.initialized) {
    const baseline = await resolveBaselineLastUid(client, examine)
    if (deps.isStale?.() || signal?.aborted) {
      return {
        status: 'aborted',
        accountId,
        folderId: folder.id,
        uidValidity: examine.uidValidity,
        initializedNow: false,
        uidValidityChanged: false,
        previousLastUid: 0,
        nextLastUid: 0,
        scannedCount: 0,
        matchedCount: 0,
        archivedCount: 0,
        reusedArchiveCount: 0,
        dispatchedCount: 0,
        skippedDuplicateCount: 0,
        noMatchCount: 0,
        failedCount: 0,
        firstBlockedUid: null,
        warnings
      }
    }
    const nextCursor: CursorState = {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      lastUid: baseline,
      initialized: true,
      processedKeys: [],
      updatedAt: new Date(nowFn()).toISOString()
    }
    await deps.store.saveCursor(nextCursor)
    return {
      status: 'complete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      initializedNow: true,
      uidValidityChanged: false,
      previousLastUid: 0,
      nextLastUid: baseline,
      scannedCount: 0,
      matchedCount: 0,
      archivedCount: 0,
      reusedArchiveCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      noMatchCount: 0,
      failedCount: 0,
      firstBlockedUid: null,
      warnings
    }
  }

  if (cursor.uidValidity !== examine.uidValidity) {
    const baseline = await resolveBaselineLastUid(client, examine)
    if (deps.isStale?.() || signal?.aborted) {
      return {
        status: 'aborted',
        accountId,
        folderId: folder.id,
        uidValidity: examine.uidValidity,
        initializedNow: false,
        uidValidityChanged: true,
        previousLastUid: cursor.lastUid,
        nextLastUid: cursor.lastUid,
        scannedCount: 0,
        matchedCount: 0,
        archivedCount: 0,
        reusedArchiveCount: 0,
        dispatchedCount: 0,
        skippedDuplicateCount: 0,
        noMatchCount: 0,
        failedCount: 0,
        firstBlockedUid: null,
        warnings
      }
    }
    warnings.push(
      `uidvalidity_changed: ${cursor.uidValidity} -> ${examine.uidValidity}; re-baselined without replaying history`
    )
    const nextCursor: CursorState = {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      lastUid: baseline,
      initialized: true,
      processedKeys: [],
      updatedAt: new Date(nowFn()).toISOString()
    }
    await deps.store.saveCursor(nextCursor)
    return {
      status: 'complete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      initializedNow: false,
      uidValidityChanged: true,
      previousLastUid: cursor.lastUid,
      nextLastUid: baseline,
      scannedCount: 0,
      matchedCount: 0,
      archivedCount: 0,
      reusedArchiveCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      noMatchCount: 0,
      failedCount: 0,
      firstBlockedUid: null,
      warnings
    }
  }

  const previousLastUid = cursor.lastUid
  const upperBoundUid = computeUpperBoundUid(examine)
  const uids = await client.searchUidsAfter(previousLastUid, { upperBoundUid })

  if (uids.length === 0) {
    return {
      status: 'complete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      initializedNow: false,
      uidValidityChanged: false,
      previousLastUid,
      nextLastUid: previousLastUid,
      scannedCount: 0,
      matchedCount: 0,
      archivedCount: 0,
      reusedArchiveCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      noMatchCount: 0,
      failedCount: 0,
      firstBlockedUid: null,
      warnings
    }
  }

  const summariesByUid = await fetchSummariesBatched(client, uids, batchSize)

  let matchedCount = 0
  let archivedCount = 0
  let reusedArchiveCount = 0
  let dispatchedCount = 0
  let skippedDuplicateCount = 0
  let noMatchCount = 0
  let failedCount = 0
  let firstBlockedUid: number | null = null
  let contiguousLastUid = previousLastUid
  let hotKeys = [...cursor.processedKeys]
  let firstError: string | undefined

  for (const uid of uids) {
    if (deps.isStale?.() || signal?.aborted) {
      if (firstBlockedUid === null) firstBlockedUid = uid
      break
    }

    const summary = summariesByUid.get(uid)
    if (!summary) {
      // Missing summary blocks watermark advancement unless confirmed expunged; treat conservatively.
      failedCount += 1
      firstError ??= `summary_missing_uid_${uid}`
      warnings.push(`summary_missing_uid_${uid}`)
      if (firstBlockedUid === null) firstBlockedUid = uid
      continue
    }

    let outcome: MessageOutcome
    let selectAttempted = false
    try {
      outcome = await processSingleMessage({
        config,
        accountId,
        folder,
        uidValidity: examine.uidValidity,
        summary,
        client,
        deps,
        signal,
        onSelectAttempted: () => {
          selectAttempted = true
        }
      })
    } catch (err) {
      // B05: if SELECT was attempted before a persistence error threw, verify UIDVALIDITY before continuing.
      if (selectAttempted) {
        let uvOk = false
        let observed = 0
        try {
          const check = await verifyReExaminedUidValidity(client, folder.name, examine.uidValidity)
          uvOk = check.ok
          if (!check.ok) observed = check.observedUidValidity
        } catch {
          uvOk = false
        }
        if (!uvOk) {
          warnings.push(
            `uidvalidity_changed_after_error: ${examine.uidValidity} -> ${observed || 'unknown'}; aborting batch`
          )
          return {
            status: 'incomplete',
            accountId,
            folderId: folder.id,
            uidValidity: examine.uidValidity,
            initializedNow: false,
            uidValidityChanged: true,
            previousLastUid,
            nextLastUid: contiguousLastUid,
            scannedCount: uids.length,
            matchedCount,
            archivedCount,
            reusedArchiveCount,
            dispatchedCount,
            skippedDuplicateCount,
            noMatchCount,
            failedCount: failedCount + 1,
            firstBlockedUid: firstBlockedUid ?? uid,
            warnings,
            error: `UIDVALIDITY changed or unconfirmed after SELECT error (expected ${examine.uidValidity})`
          }
        }
      }
      if (isFatalTransportError(err)) {
        if (firstBlockedUid === null) firstBlockedUid = uid
        if (contiguousLastUid > previousLastUid || hotKeys.length !== cursor.processedKeys.length) {
          await deps.store.saveCursor({
            ...cursor,
            lastUid: contiguousLastUid,
            processedKeys: hotKeys,
            updatedAt: new Date(nowFn()).toISOString()
          })
        }
        throw err
      }
      failedCount += 1
      firstError ??= err instanceof Error ? err.message : String(err)
      if (firstBlockedUid === null) firstBlockedUid = uid
      continue
    }

    if (outcome.kind === 'uidvalidity_changed') {
      warnings.push(
        `uidvalidity_changed_mid_batch: ${examine.uidValidity} -> ${outcome.observedUidValidity}; aborted remaining batch`
      )
      if (!deps.isStale?.() && (contiguousLastUid !== previousLastUid || hotKeys.length !== cursor.processedKeys.length)) {
        await deps.store.saveCursor({
          ...cursor,
          lastUid: contiguousLastUid,
          processedKeys: hotKeys,
          updatedAt: new Date(nowFn()).toISOString()
        })
      }
      return {
        status: 'incomplete',
        accountId,
        folderId: folder.id,
        uidValidity: examine.uidValidity,
        initializedNow: false,
        uidValidityChanged: true,
        previousLastUid,
        nextLastUid: contiguousLastUid,
        scannedCount: uids.length,
        matchedCount,
        archivedCount,
        reusedArchiveCount,
        dispatchedCount,
        skippedDuplicateCount,
        noMatchCount,
        failedCount: failedCount + 1,
        firstBlockedUid: firstBlockedUid ?? uid,
        warnings,
        error: `UIDVALIDITY changed mid-batch (${examine.uidValidity} -> ${outcome.observedUidValidity})`
      }
    }

    if (outcome.kind === 'incomplete') {
      warnings.push(...outcome.warnings)
      failedCount += 1
      firstError ??= outcome.error
      if (firstBlockedUid === null) firstBlockedUid = uid
      continue
    }

    if (outcome.kind === 'no_match') {
      noMatchCount += 1
    } else if (outcome.kind === 'skipped_duplicate') {
      skippedDuplicateCount += 1
    } else if (outcome.kind === 'completed') {
      warnings.push(...outcome.warnings)
      if (outcome.matched) matchedCount += 1
      if (outcome.archived) archivedCount += 1
      if (outcome.reusedArchive) reusedArchiveCount += 1
      if (outcome.dispatched) dispatchedCount += 1
      hotKeys = appendHotKey(hotKeys, outcome.hotKey, maxProcessedKeys)
    }

    if (firstBlockedUid === null) {
      contiguousLastUid = Math.max(contiguousLastUid, uid)
    }
  }

  if (!deps.isStale?.() && (contiguousLastUid !== previousLastUid || hotKeys.length !== cursor.processedKeys.length)) {
    cursor = await deps.store.saveCursor({
      ...cursor,
      lastUid: contiguousLastUid,
      processedKeys: hotKeys,
      updatedAt: new Date(nowFn()).toISOString()
    })
  }

  const status: SyncFolderResult['status'] =
    signal?.aborted || deps.isStale?.()
      ? 'aborted'
      : firstBlockedUid !== null
        ? 'incomplete'
        : 'complete'

  return {
    status,
    accountId,
    folderId: folder.id,
    uidValidity: examine.uidValidity,
    initializedNow: false,
    uidValidityChanged: false,
    previousLastUid,
    nextLastUid: contiguousLastUid,
    scannedCount: uids.length,
    matchedCount,
    archivedCount,
    reusedArchiveCount,
    dispatchedCount,
    skippedDuplicateCount,
    noMatchCount,
    failedCount,
    firstBlockedUid,
    warnings,
    ...(firstError ? { error: firstError } : {})
  }
}

/**
 * Manual inclusive date-range backfill sharing the exact message processing pipeline.
 * Never advances or rewinds the daily `lastUid` watermark and enforces O2 exclusive rule matching
 * even when `targetRuleId` is supplied.
 */
export async function backfillFolder(
  input: BackfillFolderInput,
  deps: SyncDeps
): Promise<BackfillFolderResult> {
  const { config, accountId, folder, client, dateSince, dateUntil, targetRuleId, budgetMs, signal } =
    input
  const batchSize = Math.max(1, Math.min(40, deps.summaryBatchSize ?? DEFAULT_SUMMARY_BATCH_SIZE))
  const nowFn = deps.now ?? Date.now
  const deadlineMs = budgetMs !== undefined && budgetMs > 0 ? nowFn() + budgetMs : null
  const warnings: string[] = []

  // Strict inclusive date validation via Phase 1 helpers.
  formatImapDate(dateSince)
  formatImapDate(dateUntil)
  if (dateUntil < dateSince) {
    throw new ImapError('invalid_argument', 'dateUntil must not precede dateSince')
  }
  const before = nextCalendarDate(dateUntil)

  const examine = await client.examine(folder.name)
  if (!Number.isSafeInteger(examine.uidValidity) || examine.uidValidity <= 0) {
    return {
      status: 'incomplete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      matchedDateCount: 0,
      processedCount: 0,
      archivedCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      skippedOtherRuleCount: 0,
      noMatchCount: 0,
      failedCount: 1,
      warnings,
      error: `Invalid or missing UIDVALIDITY (${examine.uidValidity}) for folder "${folder.name}"`
    }
  }

  let uids: number[]
  try {
    uids =
      examine.exists === 0
        ? []
        : await client.searchUidsSince(
            { since: dateSince, before },
            { exists: examine.exists, budgetMs, signal }
          )
  } catch (err) {
    if (signal?.aborted) {
      return {
        status: 'aborted',
        accountId,
        folderId: folder.id,
        uidValidity: examine.uidValidity,
        matchedDateCount: 0,
        processedCount: 0,
        archivedCount: 0,
        dispatchedCount: 0,
        skippedDuplicateCount: 0,
        skippedOtherRuleCount: 0,
        noMatchCount: 0,
        failedCount: 0,
        warnings,
        error: 'Backfill cancelled'
      }
    }
    if (isRetryableBackfillDisconnect(err, deadlineMs, nowFn)) {
      throw err
    }
    return {
      status: 'incomplete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      matchedDateCount: 0,
      processedCount: 0,
      archivedCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      skippedOtherRuleCount: 0,
      noMatchCount: 0,
      failedCount: 1,
      warnings,
      error: err instanceof Error ? err.message : String(err)
    }
  }

  if (uids.length === 0) {
    return {
      status: 'complete',
      accountId,
      folderId: folder.id,
      uidValidity: examine.uidValidity,
      matchedDateCount: 0,
      processedCount: 0,
      archivedCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      skippedOtherRuleCount: 0,
      noMatchCount: 0,
      failedCount: 0,
      warnings
    }
  }

  const summariesByUid = await fetchSummariesBatched(client, uids, batchSize)
  let processedCount = 0
  let archivedCount = 0
  let dispatchedCount = 0
  let skippedDuplicateCount = 0
  let skippedOtherRuleCount = 0
  let noMatchCount = 0
  let failedCount = 0
  let firstError: string | undefined

  for (const uid of uids) {
    if (deps.isStale?.() || signal?.aborted) {
      return {
        status: 'aborted',
        accountId,
        folderId: folder.id,
        uidValidity: examine.uidValidity,
        matchedDateCount: uids.length,
        processedCount,
        archivedCount,
        dispatchedCount,
        skippedDuplicateCount,
        skippedOtherRuleCount,
        noMatchCount,
        failedCount,
        warnings,
        error: 'Backfill cancelled'
      }
    }

    const summary = summariesByUid.get(uid)
    if (!summary) {
      failedCount += 1
      firstError ??= `summary_missing_uid_${uid}`
      continue
    }

    let selectAttempted = false
    try {
      const outcome = await processSingleMessage({
        config,
        accountId,
        folder,
        uidValidity: examine.uidValidity,
        summary,
        client,
        targetRuleId,
        deps,
        signal,
        onSelectAttempted: () => {
          selectAttempted = true
        }
      })
      if (outcome.kind === 'uidvalidity_changed') {
        warnings.push(
          `uidvalidity_changed_mid_backfill: ${examine.uidValidity} -> ${outcome.observedUidValidity}`
        )
        return {
          status: 'incomplete',
          accountId,
          folderId: folder.id,
          uidValidity: examine.uidValidity,
          matchedDateCount: uids.length,
          processedCount,
          archivedCount,
          dispatchedCount,
          skippedDuplicateCount,
          skippedOtherRuleCount,
          noMatchCount,
          failedCount: failedCount + 1,
          warnings,
          error: `UIDVALIDITY changed during backfill (${examine.uidValidity} -> ${outcome.observedUidValidity})`
        }
      }
      processedCount += 1
      if (outcome.kind === 'no_match') {
        noMatchCount += 1
      } else if (outcome.kind === 'skipped_duplicate') {
        skippedDuplicateCount += 1
      } else if (outcome.kind === 'skipped_other_rule') {
        skippedOtherRuleCount += 1
      } else if (outcome.kind === 'completed') {
        warnings.push(...outcome.warnings)
        if (outcome.archived) archivedCount += 1
        if (outcome.dispatched) dispatchedCount += 1
      } else {
        warnings.push(...outcome.warnings)
        failedCount += 1
        firstError ??= outcome.error
      }
    } catch (err) {
      failedCount += 1
      firstError ??= err instanceof Error ? err.message : String(err)
      if (selectAttempted) {
        const check = await verifyReExaminedUidValidity(client, folder.name, examine.uidValidity).catch(
          () => ({ ok: false as const, observedUidValidity: 0 })
        )
        if (!check.ok && check.observedUidValidity > 0) {
          return {
            status: 'incomplete',
            accountId,
            folderId: folder.id,
            uidValidity: examine.uidValidity,
            matchedDateCount: uids.length,
            processedCount,
            archivedCount,
            dispatchedCount,
            skippedDuplicateCount,
            skippedOtherRuleCount,
            noMatchCount,
            failedCount,
            warnings,
            error: `UIDVALIDITY changed or unconfirmed after SELECT error during backfill`
          }
        }
        if (!check.ok && !isRetryableBackfillDisconnect(err, deadlineMs, nowFn)) {
          return {
            status: 'incomplete',
            accountId,
            folderId: folder.id,
            uidValidity: examine.uidValidity,
            matchedDateCount: uids.length,
            processedCount,
            archivedCount,
            dispatchedCount,
            skippedDuplicateCount,
            skippedOtherRuleCount,
            noMatchCount,
            failedCount,
            warnings,
            error: `UIDVALIDITY changed or unconfirmed after SELECT error during backfill`
          }
        }
      }
      if (!signal?.aborted && isRetryableBackfillDisconnect(err, deadlineMs, nowFn)) {
        throw err
      }
      if (isFatalTransportError(err)) {
        return {
          status: 'incomplete',
          accountId,
          folderId: folder.id,
          uidValidity: examine.uidValidity,
          matchedDateCount: uids.length,
          processedCount,
          archivedCount,
          dispatchedCount,
          skippedDuplicateCount,
          skippedOtherRuleCount,
          noMatchCount,
          failedCount,
          warnings,
          error: firstError
        }
      }
    }
  }

  return {
    status: failedCount > 0 ? 'incomplete' : 'complete',
    accountId,
    folderId: folder.id,
    uidValidity: examine.uidValidity,
    matchedDateCount: uids.length,
    processedCount,
    archivedCount,
    dispatchedCount,
    skippedDuplicateCount,
    skippedOtherRuleCount,
    noMatchCount,
    failedCount,
    warnings,
    ...(firstError ? { error: firstError } : {})
  }
}
