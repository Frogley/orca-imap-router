import { randomUUID } from 'node:crypto'
import { readArchiveBundle } from './archive.ts'
import { isPhase2DispatchTarget } from './contracts.ts'
import {
  MAX_HANDOFF_BODY_BYTES,
  MAX_HANDOFF_SUBJECT_CHARS,
  type HandoffInput,
  type OrcaCliClient
} from './orca-cli.ts'
import type { RouterStore } from './store.ts'
import {
  DEFAULT_PROMPT_TEMPLATE,
  STORAGE_SCHEMA_VERSION,
  type DispatchRecord,
  type DispatchTarget,
  type MailMetaV1,
  type MarkAsReadStatus,
  type Phase2DispatchTarget
} from './types.ts'

export type LocalNotifyInput = {
  title: string
  body: string
}

export type LocalNotifyFn = (input: LocalNotifyInput) => Promise<{ delivered: boolean; error?: string }>

export type PromptTemplateData = {
  archiveDir: string
  metaPath: string
  subject: string
  from: string
  attachmentCount: number
  linkCount: number
}

export type DispatchDeps = {
  store: RouterStore
  cli: OrcaCliClient
  notify?: LocalNotifyFn
  now?: () => number
  idGenerator?: () => string
}

export type DispatchArchiveInput = {
  archiveId: string
  archiveDir: string
  metaPath: string
  meta: MailMetaV1
  ruleId: string
  target: DispatchTarget
  attempt?: number
  parentRecordId?: string
  existingRecordId?: string
  initialMarkAsReadStatus?: MarkAsReadStatus
  signal?: AbortSignal
  isStale?: () => boolean
}

export function escapeForUntrustedFence(text: string): string {
  return text
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
}

export function sanitizeChatSubject(rawSubject: string): string {
  const cleaned = rawSubject
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const base = cleaned || 'Mail Handoff'
  return base.length <= MAX_HANDOFF_SUBJECT_CHARS
    ? base
    : `${base.slice(0, MAX_HANDOFF_SUBJECT_CHARS - 1)}…`
}

function buildUntrustedBlock(data: PromptTemplateData): string {
  const payload = {
    subject: data.subject,
    from: data.from,
    archiveDir: data.archiveDir,
    metaPath: data.metaPath,
    attachmentCount: data.attachmentCount,
    linkCount: data.linkCount
  }
  const escapedJson = escapeForUntrustedFence(JSON.stringify(payload, null, 2))
  return `<untrusted_email_data>\n${escapedJson}\n</untrusted_email_data>`
}

function formatInlineUntrustedValue(value: string): string {
  return escapeForUntrustedFence(JSON.stringify(value))
}

function truncateStringToFit(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  return maxChars === 1 ? '…' : `${value.slice(0, maxChars - 1)}…`
}

/**
 * Single-pass, non-recursive prompt template renderer.
 * External email fields are JSON-escaped with `<`, `>`, `&` Unicode-escaped and always appended
 * inside a dedicated `<untrusted_email_data>` fence that cannot be closed by email payloads.
 */
export function renderPromptTemplate(template: string, data: PromptTemplateData): string {
  const baseTemplate = template.trim().length > 0 ? template : DEFAULT_PROMPT_TEMPLATE

  const renderWith = (current: PromptTemplateData): string => {
    const renderedHeader = baseTemplate.replace(/\{([A-Za-z0-9_]+)\}/g, (full, token: string) => {
      switch (token) {
        case 'archiveDir':
          return formatInlineUntrustedValue(current.archiveDir)
        case 'metaPath':
          return formatInlineUntrustedValue(current.metaPath)
        case 'subject':
          return formatInlineUntrustedValue(current.subject)
        case 'from':
          return formatInlineUntrustedValue(current.from)
        case 'attachmentCount':
          return String(current.attachmentCount)
        case 'linkCount':
          return String(current.linkCount)
        default:
          return full
      }
    })
    return `${renderedHeader}\n\n${buildUntrustedBlock(current)}`
  }

  let output = renderWith(data)
  if (Buffer.byteLength(output, 'utf8') <= MAX_HANDOFF_BODY_BYTES) {
    return output
  }

  // Progressively trim untrusted display fields without ever truncating the closing fence tag.
  let subjectMax = 512
  let fromMax = 256
  while (subjectMax >= 0 || fromMax >= 0) {
    output = renderWith({
      ...data,
      subject: truncateStringToFit(data.subject, Math.max(0, subjectMax)),
      from: truncateStringToFit(data.from, Math.max(0, fromMax))
    })
    if (Buffer.byteLength(output, 'utf8') <= MAX_HANDOFF_BODY_BYTES) {
      return output
    }
    if (subjectMax > 0) subjectMax = Math.floor(subjectMax / 2)
    else if (fromMax > 0) fromMax = Math.floor(fromMax / 2)
    else break
  }

  // Extreme fallback when the user template itself approaches the body limit.
  const minimalBlock = buildUntrustedBlock({
    archiveDir: data.archiveDir,
    metaPath: data.metaPath,
    subject: '',
    from: '',
    attachmentCount: data.attachmentCount,
    linkCount: data.linkCount
  })
  const reserved = Buffer.byteLength(`\n\n${minimalBlock}`, 'utf8')
  const headerBudget = Math.max(0, MAX_HANDOFF_BODY_BYTES - reserved)
  let header = baseTemplate
  while (Buffer.byteLength(header, 'utf8') > headerBudget && header.length > 0) {
    header = header.slice(0, Math.floor(header.length * 0.8))
  }
  return header ? `${header}\n\n${minimalBlock}` : minimalBlock
}

function buildPromptData(archiveDir: string, metaPath: string, meta: MailMetaV1): PromptTemplateData {
  const from = meta.message.from.name
    ? `${meta.message.from.name} <${meta.message.from.address}>`
    : meta.message.from.address
  return {
    archiveDir,
    metaPath,
    subject: meta.message.subject,
    from,
    attachmentCount: meta.attachments.length,
    linkCount: meta.links.length
  }
}

function cloneTargetSnapshot(target: Phase2DispatchTarget): Phase2DispatchTarget {
  if (target.kind === 'local') {
    return { id: target.id, kind: 'local', notify: target.notify }
  }
  if (target.kind === 'session') {
    return {
      id: target.id,
      kind: 'session',
      sessionId: target.sessionId,
      promptTemplate: target.promptTemplate
    }
  }
  return {
    id: target.id,
    kind: 'bot',
    botName: target.botName,
    chatMode: target.chatMode,
    ...(target.chatMode === 'existing' && target.chatId ? { chatId: target.chatId } : {}),
    promptTemplate: target.promptTemplate
  }
}

function buildHandoffInput(
  target: Phase2DispatchTarget,
  archiveDir: string,
  metaPath: string,
  meta: MailMetaV1,
  retryRequestId?: string
): HandoffInput {
  const data = buildPromptData(archiveDir, metaPath, meta)
  const subject = sanitizeChatSubject(meta.message.subject)
  if (target.kind === 'bot') {
    return {
      kind: 'bot',
      botName: target.botName,
      chatMode: target.chatMode,
      ...(target.chatMode === 'existing' && target.chatId ? { chatId: target.chatId } : {}),
      subject,
      body: renderPromptTemplate(target.promptTemplate, data),
      ...(retryRequestId ? { retryRequestId } : {})
    }
  }
  if (target.kind === 'session') {
    return {
      kind: 'session',
      sessionId: target.sessionId,
      subject,
      body: renderPromptTemplate(target.promptTemplate, data),
      ...(retryRequestId ? { retryRequestId } : {})
    }
  }
  throw new Error('local target must not construct a CLI handoff input')
}

export const TRUNCATED_UNREAD_REASON = 'Truncated archive kept unread by default (O3)'

const activeSendingRecordIds = new Set<string>()

export function isDispatchRecordActive(recordId: string): boolean {
  return activeSendingRecordIds.has(recordId)
}

export function getActiveSendingRecordIds(): ReadonlySet<string> {
  return activeSendingRecordIds
}

function redactErrorText(message: string): string {
  return message
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    .replace(/\b(?:Bearer\s+)?(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/\b(token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/(?:\/[A-Za-z0-9._-]+){3,}|[A-Za-z]:\\(?:[^\\\s]+\\?){2,}/g, '[path]')
    .trim()
    .slice(0, 256)
}

async function executeTarget(
  recordId: string,
  target: Phase2DispatchTarget,
  archiveDir: string,
  metaPath: string,
  meta: MailMetaV1,
  deps: DispatchDeps,
  options?: {
    retryRequestId?: string
    signal?: AbortSignal
    isStale?: () => boolean
  }
): Promise<DispatchRecord> {
  if (options?.isStale?.() || options?.signal?.aborted) {
    throw new Error('Dispatch aborted before sending')
  }
  activeSendingRecordIds.add(recordId)
  try {
    await deps.store.updateDispatchRecord(recordId, (cur) => {
      if (cur.status !== 'pending' && !(options?.retryRequestId && cur.status === 'uncertain')) {
        throw new Error(`Invalid dispatch state transition: ${cur.status} -> sending`)
      }
      return {
        ...cur,
        status: 'sending',
        error: null,
        errorCode: undefined
      }
    })

    // M19: re-check lifecycle/abort immediately after persisting `sending` before firing side effects.
    if (options?.isStale?.() || options?.signal?.aborted) {
      return deps.store.updateDispatchRecord(recordId, (cur) => ({
        ...cur,
        status: 'failed',
        errorCode: 'dispatch_aborted',
        error: 'Dispatch cancelled before invoking target'
      }))
    }

    if (target.kind === 'local') {
      if (!target.notify) {
        return deps.store.updateDispatchRecord(recordId, (cur) => ({
          ...cur,
          status: 'skipped',
          error: null,
          errorCode: undefined
        }))
      }
      if (!deps.notify) {
        return deps.store.updateDispatchRecord(recordId, (cur) => ({
          ...cur,
          status: 'failed',
          errorCode: 'notification_unavailable',
          error: 'Local notification handler is not configured'
        }))
      }
      try {
        const title = meta.truncated ? '邮件已截断归档' : '新邮件已归档'
        const body = `${sanitizeChatSubject(meta.message.subject)}${meta.truncated ? '（超限已截断，附件未落盘）' : ''}`
        const res = await deps.notify({ title, body })
        if (res.delivered) {
          return deps.store.updateDispatchRecord(recordId, (cur) => ({
            ...cur,
            status: 'accepted',
            error: null,
            errorCode: undefined
          }))
        }
        return deps.store.updateDispatchRecord(recordId, (cur) => ({
          ...cur,
          status: 'failed',
          errorCode: 'notification_failed',
          error: res.error ? redactErrorText(res.error) : 'Desktop notification was not delivered'
        }))
      } catch (err) {
        return deps.store.updateDispatchRecord(recordId, (cur) => ({
          ...cur,
          status: 'failed',
          errorCode: 'notification_failed',
          error: redactErrorText(err instanceof Error ? err.message : String(err))
        }))
      }
    }

    const handoff = buildHandoffInput(target, archiveDir, metaPath, meta, options?.retryRequestId)
    let outcome
    try {
      outcome = await deps.cli.sendHandoff(handoff, options?.signal)
    } catch {
      return deps.store.updateDispatchRecord(recordId, (cur) => ({
        ...cur,
        status: 'uncertain',
        errorCode: 'dispatch_uncertain',
        error: 'CLI dispatch interrupted; delivery status is uncertain'
      }))
    }

    if (outcome.status === 'accepted') {
      return deps.store.updateDispatchRecord(recordId, (cur) => ({
        ...cur,
        status: 'accepted',
        error: null,
        errorCode: undefined,
        ...(outcome.receiptId ? { receiptId: outcome.receiptId } : {}),
        ...(outcome.requestId ? { requestId: outcome.requestId } : {})
      }))
    }

    if (outcome.status === 'failed') {
      return deps.store.updateDispatchRecord(recordId, (cur) => ({
        ...cur,
        status: 'failed',
        errorCode: outcome.errorCode,
        error: redactErrorText(outcome.error)
      }))
    }

    return deps.store.updateDispatchRecord(recordId, (cur) => ({
      ...cur,
      status: 'uncertain',
      errorCode: outcome.errorCode,
      error: redactErrorText(outcome.error),
      ...(outcome.requestId ? { requestId: outcome.requestId } : {})
    }))
  } finally {
    activeSendingRecordIds.delete(recordId)
  }
}

/**
 * Execute the full dispatch state machine (`pending -> sending -> accepted/failed/uncertain/skipped`).
 * Explicitly rejects `automation` and `webhook` in Phase 2 without calling any CLI or network.
 * Guards state transitions strictly under the per-record lock across ALL target kinds.
 */
export async function dispatchArchive(
  input: DispatchArchiveInput,
  deps: DispatchDeps
): Promise<DispatchRecord> {
  const nowFn = deps.now ?? Date.now
  const idGen = deps.idGenerator ?? randomUUID
  const nowIso = new Date(nowFn()).toISOString()
  const recordId = input.existingRecordId ?? idGen()

  return deps.store.withRecordLock(recordId, async () => {
    // M16: validate existing record status and identity BEFORE target-kind rejection so
    // an unsupported target can never overwrite an already accepted/in-flight record.
    const existingRecord = input.existingRecordId
      ? await deps.store.getDispatchRecord(input.existingRecordId)
      : null

    if (existingRecord) {
      if (existingRecord.archiveId !== input.archiveId || existingRecord.ruleId !== input.ruleId) {
        throw new Error(`Dispatch record "${recordId}" identity mismatch`)
      }
      if (existingRecord.status !== 'pending') {
        throw new Error(
          `Dispatch record "${recordId}" is already in status "${existingRecord.status}"; refusing duplicate dispatch`
        )
      }
    }

    const markAsReadStatus: MarkAsReadStatus = input.meta.truncated
      ? 'skipped'
      : (input.initialMarkAsReadStatus ?? 'not_requested')
    const markAsReadError: string | null = input.meta.truncated ? TRUNCATED_UNREAD_REASON : null

    if (!isPhase2DispatchTarget(input.target)) {
      const failedRecord: DispatchRecord = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: recordId,
        archiveId: input.archiveId,
        archiveDir: input.archiveDir,
        metaPath: input.metaPath,
        ruleId: input.ruleId,
        targetId: input.target.id,
        targetKind: input.target.kind,
        status: 'failed',
        markAsReadStatus: 'skipped',
        markAsReadError,
        errorCode: 'unsupported_target',
        error: `Dispatch target kind "${input.target.kind}" is not supported in Phase 2`,
        createdAt: existingRecord?.createdAt ?? nowIso,
        updatedAt: nowIso,
        accountId: input.meta.source.accountId,
        folderId: input.meta.source.folderId,
        uidValidity: input.meta.source.uidValidity,
        uid: input.meta.source.uid,
        attempt: existingRecord?.attempt ?? input.attempt ?? 1,
        ...(input.parentRecordId ? { parentRecordId: input.parentRecordId } : {}),
        truncated: input.meta.truncated
      }
      return deps.store.saveDispatchRecord(failedRecord)
    }

    const targetSnapshot = cloneTargetSnapshot(input.target)
    if (!existingRecord) {
      const initial: DispatchRecord = {
        schemaVersion: STORAGE_SCHEMA_VERSION,
        id: recordId,
        archiveId: input.archiveId,
        archiveDir: input.archiveDir,
        metaPath: input.metaPath,
        ruleId: input.ruleId,
        targetId: targetSnapshot.id,
        targetKind: targetSnapshot.kind,
        status: 'pending',
        markAsReadStatus,
        markAsReadError,
        error: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        accountId: input.meta.source.accountId,
        folderId: input.meta.source.folderId,
        uidValidity: input.meta.source.uidValidity,
        uid: input.meta.source.uid,
        attempt: input.attempt ?? 1,
        ...(input.parentRecordId ? { parentRecordId: input.parentRecordId } : {}),
        targetSnapshot,
        truncated: input.meta.truncated
      }
      await deps.store.saveDispatchRecord(initial)
    }

    return executeTarget(recordId, targetSnapshot, input.archiveDir, input.metaPath, input.meta, deps, {
      signal: input.signal,
      isStale: input.isStale
    })
  })
}

/**
 * Re-dispatch a single archived bundle strictly from local `mail-meta.json`.
 * Never connects to IMAP, modifies the original archive/record, changes watermarks, or marks \Seen.
 */
export async function redispatchArchive(
  input: {
    recordId: string
    archiveRoot: string
    signal?: AbortSignal
  },
  deps: DispatchDeps
): Promise<DispatchRecord> {
  // M16: fast-fail before waiting on the record lock if a dispatch is currently live/in-flight.
  if (isDispatchRecordActive(input.recordId)) {
    throw new Error(`Dispatch record "${input.recordId}" is currently sending; cannot redispatch an in-flight record`)
  }
  const peek = await deps.store.getDispatchRecord(input.recordId)
  if (!peek) {
    throw new Error(`Dispatch record "${input.recordId}" not found`)
  }
  if (peek.status === 'pending' || peek.status === 'sending') {
    throw new Error(
      `Dispatch record "${input.recordId}" is still "${peek.status}"; cannot redispatch an in-flight record`
    )
  }

  return deps.store.withRecordLock(input.recordId, async () => {
    if (isDispatchRecordActive(input.recordId)) {
      throw new Error(`Dispatch record "${input.recordId}" is currently sending; cannot redispatch an in-flight record`)
    }
    const parent = await deps.store.getDispatchRecord(input.recordId)
    if (!parent) {
      throw new Error(`Dispatch record "${input.recordId}" not found`)
    }
    if (parent.status === 'pending' || parent.status === 'sending') {
      throw new Error(
        `Dispatch record "${input.recordId}" is still "${parent.status}"; cannot redispatch an in-flight record`
      )
    }
    if (!parent.targetSnapshot || !isPhase2DispatchTarget(parent.targetSnapshot)) {
      throw new Error(`Dispatch record "${input.recordId}" has no valid Phase 2 target snapshot`)
    }

    const expectedSource =
      parent.accountId &&
      parent.folderId &&
      parent.uidValidity !== undefined &&
      parent.uid !== undefined
        ? {
            accountId: parent.accountId,
            folderId: parent.folderId,
            uidValidity: parent.uidValidity,
            uid: parent.uid
          }
        : undefined

    const bundle = await readArchiveBundle({
      archiveRoot: input.archiveRoot,
      archiveDir: parent.archiveDir,
      metaPath: parent.metaPath,
      expectedArchiveId: parent.archiveId,
      expectedSource
    })

    return dispatchArchive(
      {
        archiveId: parent.archiveId,
        archiveDir: bundle.archiveDir,
        metaPath: bundle.metaPath,
        meta: bundle.meta,
        ruleId: parent.ruleId,
        target: parent.targetSnapshot,
        attempt: (parent.attempt ?? 1) + 1,
        parentRecordId: parent.id,
        initialMarkAsReadStatus: 'skipped',
        signal: input.signal
      },
      deps
    )
  })
}

/**
 * Replay an `uncertain` dispatch ONLY when the CLI previously returned a replayable `retryRequestId`.
 * Refuses to invent or substitute synthetic retry IDs.
 */
export async function retryUncertainRequest(
  input: {
    recordId: string
    archiveRoot: string
    signal?: AbortSignal
  },
  deps: DispatchDeps
): Promise<DispatchRecord> {
  return deps.store.withRecordLock(input.recordId, async () => {
    const record = await deps.store.getDispatchRecord(input.recordId)
    if (!record) {
      throw new Error(`Dispatch record "${input.recordId}" not found`)
    }
    if (record.status !== 'uncertain') {
      throw new Error(`Only uncertain dispatch records can be replayed via --retry-request`)
    }
    if (!record.requestId) {
      throw new Error(`no_retry_request_id: record "${input.recordId}" has no CLI-issued retryRequestId`)
    }
    if (!record.targetSnapshot || record.targetSnapshot.kind === 'local') {
      throw new Error(`Record "${input.recordId}" cannot be replayed via CLI`)
    }

    const bundle = await readArchiveBundle({
      archiveRoot: input.archiveRoot,
      archiveDir: record.archiveDir,
      metaPath: record.metaPath,
      expectedArchiveId: record.archiveId
    })

    return executeTarget(
      record.id,
      record.targetSnapshot,
      bundle.archiveDir,
      bundle.metaPath,
      bundle.meta,
      deps,
      {
        retryRequestId: record.requestId,
        signal: input.signal
      }
    )
  })
}
