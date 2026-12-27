import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { Disposable, HostErrorCode, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { ArchiveError } from './archive.ts'
import { isSafeStorageKeySegment, hasEmptyConditions, validatePhase2RoutingRule } from './contracts.ts'
import { AccountCoordinator, type CoordinatorAccountStatus } from './coordinator.ts'
import { runReadOnlyDiagnostic, type DiagnosticImapClientLike } from './diagnostics.ts'
import { getActiveSendingRecordIds, redispatchArchive, type LocalNotifyFn } from './dispatch.ts'
import { ImapClient, ImapError, formatImapDate } from './mail/imap.ts'
import { DefaultOrcaCliClient, type OrcaCliClient } from './orca-cli.ts'
import {
  buildAccountPage,
  buildArchiveProfileList,
  buildRecordPage,
  buildRouterSnapshot,
  buildRulePage,
  buildStatusBarPayload,
  clampPageLimit,
  enforceBroadcastBudget,
  fitBotListBudget,
  fitChatListBudget,
  mapDispatchErrorSummary,
  parseCursorOffset,
  projectArchiveProfileDto,
  projectJobSnapshot,
  projectRecordDetail,
  projectRuleDto,
  truncateChars,
  MAX_BROADCAST_BYTES
} from './snapshot.ts'
import {
  RouterStore,
  StoreError,
  computeRuleConfirmationDigest
} from './store.ts'
import { createStorageArchiveIntentPort, type SyncImapClientLike } from './sync.ts'
import {
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  STORAGE_SCHEMA_VERSION,
  type AccountDiagnosticInput,
  type ConnectionTestInput,
  type ConnectionTestRequestInput,
  type ConnectionTestResult,
  type CopyArchivePathResult,
  type JobSnapshotDto,
  type RecordsChangedEvent,
  type RedispatchResult,
  type RouterConfig,
  type RouterSnapshot,
  type SaveAccountResult,
  type SaveRuleResult,
  type SecretProtectionStatus,
  type SecretsPort,
  type SimpleMutationResult,
  type StoragePort
} from './types.ts'

const BROADCAST_THROTTLE_MS = 250
const MAX_JOBS_RETAINED = 50
const CLIPBOARD_TIMEOUT_MS = 2_000

export type ClipboardWriteFn = (text: string, signal?: AbortSignal) => Promise<boolean>

export type WorkerRuntimeDeps = {
  createImapClient?: (options: {
    host: string
    port: number
    tlsMode: 'tls' | 'starttls'
    proxyUrl?: string
  }) => SyncImapClientLike & DiagnosticImapClientLike
  createCliClient?: () => OrcaCliClient
  clipboardWriter?: ClipboardWriteFn
  throttleMs?: number
  now?: () => number
  idGenerator?: () => string
}

let injectedDeps: WorkerRuntimeDeps | null = null

/** Optional dependency override for deterministic offline worker tests; never called by production host. */
export function setWorkerRuntimeDepsForTesting(deps: WorkerRuntimeDeps | null): void {
  injectedDeps = deps
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

function defaultClipboardWriter(text: string, signal?: AbortSignal): Promise<boolean> {
  if (process.platform !== 'darwin' || signal?.aborted) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    let child
    try {
      child = spawn('pbcopy', [], {
        shell: false,
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true
      })
    } catch {
      finish(false)
      return
    }
    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(false)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(false)
    }, CLIPBOARD_TIMEOUT_MS)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))
    child.stdin?.on('error', () => finish(false))
    child.stdin?.end(text, 'utf8')
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function makeHostError(code: HostErrorCode, message: string): Error & { code: HostErrorCode } {
  const err = new Error(message) as Error & { code: HostErrorCode }
  err.code = code
  return err
}

function linkAbortSignals(
  caller: AbortSignal,
  lifecycle: AbortSignal
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (caller.aborted || lifecycle.aborted) {
    controller.abort()
    return { signal: controller.signal, dispose: () => {} }
  }
  caller.addEventListener('abort', abort, { once: true })
  lifecycle.addEventListener('abort', abort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => {
      caller.removeEventListener('abort', abort)
      lifecycle.removeEventListener('abort', abort)
    }
  }
}

function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedRoot, resolvedCandidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isAccountDiagnosticInput(
  input: unknown
): input is AccountDiagnosticInput {
  return (
    isPlainObject(input) &&
    typeof input.accountId === 'string' &&
    !('host' in input)
  )
}

function safeConfigWarningMessage(err: unknown): string {
  if (err instanceof StoreError) {
    if (err.code === 'schema_unsupported') {
      return '存储配置版本高于当前插件支持范围，已暂停自动监听与写回。'
    }
    if (err.code === 'storage_corrupt') {
      return '存储配置校验失败，已暂停自动监听，请检查配置。'
    }
  }
  return '读取本地配置失败，已暂停自动监听。'
}

type WorkerState = {
  orca: OrcaWorkerApi
  deps: WorkerRuntimeDeps
  nowFn: () => number
  idGen: () => string
  throttleMs: number
  runGen: number
  active: boolean
  stopping: boolean
  secretProtection: SecretProtectionStatus
  lastDiagnostic: ConnectionTestResult | null
  configWarning: string | null
  diagnosticSeq: number
  latestCommittedDiagSeq: number
  activeDiagnostics: Set<AbortController>
  activeJobsAbort: AbortController
  activeRedispatchIds: Set<string>
  jobs: Map<string, JobSnapshotDto>
  jobOrder: string[]
  store: RouterStore
  cli: OrcaCliClient
  coordinator: AccountCoordinator
  snapshotTimer: ReturnType<typeof setTimeout> | null
  snapshotInFlight: boolean
  snapshotDirty: boolean
  snapshotSeq: number
  lastPostedSnapshotSeq: number
  recordsTimer: ReturnType<typeof setTimeout> | null
  pendingRecordsEvent: RecordsChangedEvent | null
  jobTimers: Map<string, ReturnType<typeof setTimeout>>
  pendingJobs: Map<string, JobSnapshotDto>
  panelDisposables: Disposable[]
  lastStatusSignature: string
}

let currentState: WorkerState | null = null

function createMinimalSnapshotFallback(state: WorkerState): RouterSnapshot {
  return {
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    configRevision: 0,
    secretProtection: state.secretProtection,
    workerState: state.stopping ? 'stopping' : state.configWarning ? 'error' : 'idle',
    configuredAccountsCount: 0,
    enabledAccountsCount: 0,
    errorAccountsCount: 0,
    rulesCount: 0,
    archiveProfilesCount: 0,
    accounts: [],
    activeJobs: [],
    lastDiagnostic: null,
    configWarning: state.configWarning ? truncateChars(state.configWarning, 64) : null,
    updatedAt: new Date(state.nowFn()).toISOString(),
    degraded: true
  }
}

function isLiveState(state: WorkerState): boolean {
  return currentState === state && state.active && !state.stopping
}

async function detectSecretProtection(state: WorkerState): Promise<SecretProtectionStatus> {
  let detected: SecretProtectionStatus = 'unavailable'
  try {
    const result = await state.orca.host.call('secrets.protection')
    detected = result.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
  } catch {
    detected = 'unavailable'
    state.orca.log('secrets.protection unavailable')
  }
  if (currentState === state && state.active) {
    state.secretProtection = detected
  }
  return detected
}

async function loadConfigSafe(state: WorkerState): Promise<RouterConfig | null> {
  try {
    const cfg = await state.store.loadConfig()
    if (currentState === state && state.active) {
      state.configWarning = null
    }
    return cfg
  } catch (err) {
    if (currentState === state && state.active) {
      state.configWarning = safeConfigWarningMessage(err)
    }
    state.orca.log('config load failed; background listeners paused')
    return null
  }
}

async function buildCurrentSnapshot(state: WorkerState): Promise<RouterSnapshot> {
  const cfg = await loadConfigSafe(state)
  const statuses = state.coordinator.getSnapshots()
  const activeJobs = state.jobOrder
    .map((id) => state.jobs.get(id))
    .filter((j): j is JobSnapshotDto => Boolean(j))
    .slice(0, 10)
  return buildRouterSnapshot({
    configRevision: cfg?.revision ?? 0,
    secretProtection: state.secretProtection,
    configuredAccountsCount: cfg?.accounts.length ?? 0,
    enabledAccountsCount: cfg?.accounts.filter((a) => a.enabled).length ?? 0,
    rulesCount: cfg?.rules.length ?? 0,
    archiveProfilesCount: cfg?.archiveProfiles.length ?? 0,
    accountStatuses: statuses,
    activeJobs,
    lastDiagnostic: state.lastDiagnostic,
    configWarning: state.configWarning,
    stopping: state.stopping,
    nowIso: new Date(state.nowFn()).toISOString()
  })
}

async function updateStatusBar(state: WorkerState, snapshot: RouterSnapshot): Promise<void> {
  if (!isLiveState(state)) return
  if (!state.orca.host.has('statusBar.update')) return
  const payload = buildStatusBarPayload(snapshot)
  const sig = `${payload.text}|${payload.tone}|${payload.tooltip}`
  if (sig === state.lastStatusSignature) return
  state.lastStatusSignature = sig
  try {
    await state.orca.host.call('statusBar.update', payload)
  } catch {
    // Non-fatal: older hosts or test stubs may omit statusBar rendering.
    state.orca.log('statusBar.update skipped')
  }
}

function flushSnapshotBroadcast(state: WorkerState): void {
  if (!isLiveState(state)) return
  if (state.snapshotInFlight) {
    state.snapshotDirty = true
    return
  }
  state.snapshotInFlight = true
  state.snapshotDirty = false
  state.snapshotSeq += 1
  const seq = state.snapshotSeq
  void (async () => {
    try {
      const snap = await buildCurrentSnapshot(state)
      if (!isLiveState(state) || seq <= state.lastPostedSnapshotSeq) return
      const bounded = enforceBroadcastBudget(snap, createMinimalSnapshotFallback(state), MAX_BROADCAST_BYTES)
      state.lastPostedSnapshotSeq = seq
      state.orca.panels.post('router.snapshotChanged', bounded)
      await updateStatusBar(state, bounded)
    } catch {
      // ignore transient broadcast errors while shutting down
    } finally {
      state.snapshotInFlight = false
      if (state.snapshotDirty && isLiveState(state)) {
        state.snapshotDirty = false
        flushSnapshotBroadcast(state)
      }
    }
  })()
}

function scheduleSnapshotBroadcast(state: WorkerState, immediate = false): void {
  if (!isLiveState(state)) return
  if (immediate || state.throttleMs <= 0) {
    if (state.snapshotTimer) {
      clearTimeout(state.snapshotTimer)
      state.snapshotTimer = null
    }
    flushSnapshotBroadcast(state)
    return
  }
  if (state.snapshotTimer) return
  state.snapshotTimer = setTimeout(() => {
    state.snapshotTimer = null
    flushSnapshotBroadcast(state)
  }, state.throttleMs)
  state.snapshotTimer.unref?.()
}

function scheduleRecordsChanged(state: WorkerState, event: RecordsChangedEvent): void {
  if (!isLiveState(state)) return
  state.pendingRecordsEvent = event
  const emit = () => {
    const payload = state.pendingRecordsEvent
    state.pendingRecordsEvent = null
    if (!payload || !isLiveState(state)) return
    const fallback: RecordsChangedEvent = { reason: payload.reason, updatedAt: payload.updatedAt }
    state.orca.panels.post('router.recordsChanged', enforceBroadcastBudget(payload, fallback, MAX_BROADCAST_BYTES))
  }
  if (state.throttleMs <= 0) {
    emit()
    return
  }
  if (state.recordsTimer) return
  state.recordsTimer = setTimeout(() => {
    state.recordsTimer = null
    emit()
  }, state.throttleMs)
  state.recordsTimer.unref?.()
}

function findActiveJob(
  state: WorkerState,
  kind: JobSnapshotDto['kind'],
  accountId: string
): JobSnapshotDto | null {
  for (const id of state.jobOrder) {
    const job = state.jobs.get(id)
    if (
      job &&
      job.kind === kind &&
      job.accountId === accountId &&
      (job.status === 'queued' || job.status === 'running')
    ) {
      return job
    }
  }
  return null
}

function recordJob(state: WorkerState, job: JobSnapshotDto, immediate = false): void {
  const projected = projectJobSnapshot(job)
  state.jobs.set(projected.jobId, projected)
  const existingIdx = state.jobOrder.indexOf(projected.jobId)
  if (existingIdx >= 0) {
    state.jobOrder.splice(existingIdx, 1)
  }
  state.jobOrder.unshift(projected.jobId)
  // Evict oldest terminal jobs from the tail while preserving queued/running jobs.
  for (let i = state.jobOrder.length - 1; i >= 0 && state.jobOrder.length > MAX_JOBS_RETAINED; i -= 1) {
    const candidateId = state.jobOrder[i]
    const candidate = state.jobs.get(candidateId)
    if (candidate && (candidate.status === 'queued' || candidate.status === 'running')) {
      continue
    }
    state.jobOrder.splice(i, 1)
    state.jobs.delete(candidateId)
    const timer = state.jobTimers.get(candidateId)
    if (timer) {
      clearTimeout(timer)
      state.jobTimers.delete(candidateId)
    }
    state.pendingJobs.delete(candidateId)
  }
  if (!isLiveState(state)) return
  state.pendingJobs.set(projected.jobId, projected)
  const emit = () => {
    const payload = state.pendingJobs.get(projected.jobId)
    state.pendingJobs.delete(projected.jobId)
    if (!payload || !isLiveState(state)) return
    const fallback: JobSnapshotDto = {
      ...payload,
      jobId: truncateChars(payload.jobId, 64),
      accountId: truncateChars(payload.accountId, 64),
      summary: truncateChars(payload.summary, 48),
      errorSummary: payload.errorSummary ? truncateChars(payload.errorSummary, 48) : null
    }
    state.orca.panels.post('router.jobChanged', enforceBroadcastBudget(payload, fallback, MAX_BROADCAST_BYTES))
  }
  if (immediate || state.throttleMs <= 0) {
    const existingTimer = state.jobTimers.get(projected.jobId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      state.jobTimers.delete(projected.jobId)
    }
    emit()
    return
  }
  if (state.jobTimers.has(projected.jobId)) return
  const timer = setTimeout(() => {
    state.jobTimers.delete(projected.jobId)
    emit()
  }, state.throttleMs)
  timer.unref?.()
  state.jobTimers.set(projected.jobId, timer)
}

function safeMutationErrorMessage(code: StoreError['code']): string {
  switch (code) {
    case 'revision_conflict':
      return '配置已被其他操作更新，已保留你的草稿，请刷新后重试。'
    case 'reauth_required':
      return '修改了连接标识或代理目标，请重新输入对应的授权码或代理凭证。'
    case 'keyring_unavailable':
      return '系统钥匙串（os-keyring）不可用，拒绝读取或持久化凭证。'
    case 'confirmation_required':
      return '空条件规则将处理所选范围内的全部邮件，请先完成二次确认。'
    case 'in_use':
      return '该对象仍被其他规则引用，请先解除关联或勾选级联删除。'
    case 'not_found':
      return '目标记录不存在或已被删除。'
    case 'schema_unsupported':
      return '存储配置版本高于当前插件支持范围，拒绝覆盖。'
    case 'storage_corrupt':
      return '本地存储校验失败，请检查配置完整性。'
    default:
      return '输入校验未通过，请检查字段后重试。'
  }
}

async function resolveCurrentRevision(state: WorkerState): Promise<number> {
  try {
    return (await state.store.loadConfig()).revision
  } catch {
    return 0
  }
}

function statusMapFromCoordinator(state: WorkerState): Map<string, CoordinatorAccountStatus> {
  const map = new Map<string, CoordinatorAccountStatus>()
  for (const item of state.coordinator.getSnapshots()) {
    map.set(item.accountId, item)
  }
  return map
}

function registerHandlers(state: WorkerState): void {
  const { orca } = state
  const track = (disposable: Disposable) => {
    state.panelDisposables.push(disposable)
  }

  track(orca.panels.handle('router.getSnapshot', async () => {
    await detectSecretProtection(state)
    const snap = await buildCurrentSnapshot(state)
    await updateStatusBar(state, snap)
    return snap
  }))

  track(orca.panels.handle('router.checkProtection', async () => {
    const status = await detectSecretProtection(state)
    scheduleSnapshotBroadcast(state)
    return { status }
  }))

  track(orca.panels.handle('router.testConnection', async (input: ConnectionTestRequestInput, context) => {
    if (!isPlainObject(input)) {
      return {
        ok: false,
        host: '(invalid-host)',
        port: 0,
        tlsMode: 'tls',
        folder: 'INBOX',
        latencyMs: 0,
        exists: null,
        uidValidity: null,
        uidNext: null,
        idleSupported: null,
        recommendedMode: null,
        recommendedModeReason: null,
        idHandshake: { attempted: false, status: 'skipped', detail: null },
        dateRangeStatus: 'not_requested',
        dateRangeMatchCount: null,
        dateRangeError: null,
        previews: [],
        errorCode: 'invalid_input',
        error: '连接参数格式无效。',
        testedAt: new Date(state.nowFn()).toISOString()
      }
    }
    const { signal: linkedSignal, dispose: unlink } = linkAbortSignals(
      context.signal,
      state.activeJobsAbort.signal
    )
    const controller = new AbortController()
    state.activeDiagnostics.add(controller)
    state.diagnosticSeq += 1
    const seq = state.diagnosticSeq
    const onAbort = () => controller.abort()
    if (linkedSignal.aborted) {
      controller.abort()
    } else {
      linkedSignal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      let resolvedInput: ConnectionTestInput
      if (isAccountDiagnosticInput(input)) {
        if (!isSafeStorageKeySegment(input.accountId)) {
          return {
            ok: false,
            host: '(invalid-host)',
            port: 0,
            tlsMode: 'tls',
            folder: 'INBOX',
            latencyMs: 0,
            exists: null,
            uidValidity: null,
            uidNext: null,
            idleSupported: null,
            recommendedMode: null,
            recommendedModeReason: null,
            idHandshake: { attempted: false, status: 'skipped', detail: null },
            dateRangeStatus: 'not_requested',
            dateRangeMatchCount: null,
            dateRangeError: null,
            previews: [],
            errorCode: 'invalid_input',
            error: '账号标识无效。',
            testedAt: new Date(state.nowFn()).toISOString()
          }
        }
        const cfg = await loadConfigSafe(state)
        const account = cfg?.accounts.find((a) => a.id === input.accountId)
        if (!account) {
          return {
            ok: false,
            host: '(redacted)',
            port: 0,
            tlsMode: 'tls',
            folder: 'INBOX',
            latencyMs: 0,
            exists: null,
            uidValidity: null,
            uidNext: null,
            idleSupported: null,
            recommendedMode: null,
            recommendedModeReason: null,
            idHandshake: { attempted: false, status: 'skipped', detail: null },
            dateRangeStatus: 'not_requested',
            dateRangeMatchCount: null,
            dateRangeError: null,
            previews: [],
            errorCode: 'invalid_input',
            error: '未找到指定账号。',
            testedAt: new Date(state.nowFn()).toISOString()
          }
        }
        let secrets: { password: string; proxyUrl?: string }
        try {
          secrets = await state.store.resolveAccountSecrets(account.id)
        } catch {
          return {
            ok: false,
            host: '(redacted)',
            port: 0,
            tlsMode: account.tlsMode,
            folder: 'INBOX',
            latencyMs: 0,
            exists: null,
            uidValidity: null,
            uidNext: null,
            idleSupported: null,
            recommendedMode: null,
            recommendedModeReason: null,
            idHandshake: { attempted: false, status: 'skipped', detail: null },
            dateRangeStatus: 'not_requested',
            dateRangeMatchCount: null,
            dateRangeError: null,
            previews: [],
            errorCode: 'auth_failed',
            error: '系统钥匙串不可用或已保存凭证缺失，请重新输入授权码。',
            testedAt: new Date(state.nowFn()).toISOString()
          }
        }
        const defaultFolder = account.folders.find((f) => f.enabled)?.name ?? 'INBOX'
        resolvedInput = {
          preset: account.preset,
          host: account.host,
          port: account.port,
          tlsMode: account.tlsMode,
          username: account.username,
          password: secrets.password,
          folder: input.folder?.trim() || defaultFolder,
          sendImapId: account.sendImapId,
          ...(secrets.proxyUrl ? { proxyUrl: secrets.proxyUrl } : {}),
          ...(input.dateSince !== undefined ? { dateSince: input.dateSince } : {}),
          ...(input.dateUntil !== undefined ? { dateUntil: input.dateUntil } : {}),
          ...(input.previewLimit !== undefined ? { previewLimit: input.previewLimit } : {})
        }
      } else {
        resolvedInput = input
      }

      const result = await runReadOnlyDiagnostic(
        resolvedInput,
        {
          createClient: state.deps.createImapClient,
          now: state.nowFn
        },
        controller.signal
      )
      const isCurrent =
        isLiveState(state) &&
        !controller.signal.aborted &&
        seq >= state.latestCommittedDiagSeq
      if (isCurrent) {
        state.latestCommittedDiagSeq = seq
        state.lastDiagnostic = result
        // Never log host, port, username, proxy address, or raw server messages.
        state.orca.log(
          `diagnostic ok=${String(result.ok)} errorCode=${result.errorCode ?? 'none'} idle=${String(result.idleSupported)}`
        )
        scheduleSnapshotBroadcast(state)
      }
      return result
    } finally {
      linkedSignal.removeEventListener('abort', onAbort)
      unlink()
      state.activeDiagnostics.delete(controller)
    }
  }))

  track(orca.panels.handle('router.listAccounts', async (input) => {
    const safeInput = isPlainObject(input) ? input : {}
    const cfg = await loadConfigSafe(state)
    if (!cfg) {
      return {
        items: [],
        total: 0,
        nextCursor: null,
        configRevision: 0
      }
    }
    return buildAccountPage({
      accounts: cfg.accounts,
      statuses: statusMapFromCoordinator(state),
      configRevision: cfg.revision,
      cursor: typeof safeInput.cursor === 'string' ? safeInput.cursor : undefined,
      limit: typeof safeInput.limit === 'number' ? safeInput.limit : undefined
    })
  }))

  track(orca.panels.handle('router.getAccount', async (input) => {
    if (!isPlainObject(input) || typeof input.accountId !== 'string' || !isSafeStorageKeySegment(input.accountId)) {
      return { account: null, configRevision: await resolveCurrentRevision(state) }
    }
    const cfg = await loadConfigSafe(state)
    if (!cfg) return { account: null, configRevision: 0 }
    const dto = await state.store.getAccountEditDto(input.accountId)
    return { account: dto, configRevision: cfg.revision }
  }))

  track(orca.panels.handle('router.saveAccount', async (input): Promise<SaveAccountResult> => {
    if (!isPlainObject(input) || !isPlainObject(input.account) || typeof input.expectedRevision !== 'number') {
      return {
        status: 'validation_failed',
        message: '账号保存参数格式无效。',
        errors: ['请提供完整的账号配置与 expectedRevision。']
      }
    }
    try {
      const saved = await state.store.saveAccount({
        expectedRevision: input.expectedRevision,
        account: input.account,
        password: input.password,
        proxyAuth: input.proxyAuth,
        clearProxyAuth: input.clearProxyAuth
      })
      state.configWarning = null
      if (isLiveState(state)) {
        await state.coordinator.reconcile(saved.config)
        state.orca.log(`account saved id=${saved.account.id} enabled=${String(saved.account.enabled)}`)
        scheduleSnapshotBroadcast(state, true)
      }
      return {
        status: 'saved',
        configRevision: saved.config.revision,
        account: saved.account
      }
    } catch (err) {
      if (err instanceof StoreError) {
        if (err.code === 'revision_conflict') {
          return {
            status: 'conflict',
            currentRevision: await resolveCurrentRevision(state),
            message: safeMutationErrorMessage(err.code)
          }
        }
        if (err.code === 'reauth_required') {
          return { status: 'reauth_required', message: safeMutationErrorMessage(err.code) }
        }
        if (err.code === 'keyring_unavailable') {
          return { status: 'keyring_unavailable', message: safeMutationErrorMessage(err.code) }
        }
        return {
          status: 'validation_failed',
          message: safeMutationErrorMessage(err.code),
          errors: ['账号配置未通过校验，请核对必填字段、端口、同步间隔（1–1440）与文件夹配置。']
        }
      }
      return {
        status: 'validation_failed',
        message: '保存账号失败，请检查配置后重试。'
      }
    }
  }))

  track(orca.panels.handle('router.deleteAccount', async (input): Promise<SimpleMutationResult> => {
    if (
      !isPlainObject(input) ||
      typeof input.accountId !== 'string' ||
      !isSafeStorageKeySegment(input.accountId) ||
      typeof input.expectedRevision !== 'number'
    ) {
      return { status: 'validation_failed', message: '删除账号参数无效。' }
    }
    try {
      const res = await state.store.deleteAccount({
        accountId: input.accountId,
        expectedRevision: input.expectedRevision,
        removeLinkedRules: input.removeLinkedRules
      })
      if (isLiveState(state)) {
        await state.coordinator.reconcile(res.config)
        state.orca.log(`account deleted id=${input.accountId}`)
        scheduleSnapshotBroadcast(state, true)
      }
      return {
        status: 'ok',
        configRevision: res.config.revision,
        removedRuleIds: res.removedRuleIds
      }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.setAccountEnabled', async (input): Promise<SimpleMutationResult> => {
    if (
      !isPlainObject(input) ||
      typeof input.accountId !== 'string' ||
      !isSafeStorageKeySegment(input.accountId) ||
      typeof input.expectedRevision !== 'number'
    ) {
      return { status: 'validation_failed', message: '账号状态参数无效。' }
    }
    try {
      const cfg = await state.store.loadConfig()
      if (cfg.revision !== input.expectedRevision) {
        return {
          status: 'conflict',
          currentRevision: cfg.revision,
          message: safeMutationErrorMessage('revision_conflict')
        }
      }
      const account = cfg.accounts.find((a) => a.id === input.accountId)
      if (!account) {
        return { status: 'not_found', message: safeMutationErrorMessage('not_found') }
      }
      const saved = await state.store.saveAccount({
        expectedRevision: input.expectedRevision,
        account: {
          id: account.id,
          label: account.label,
          enabled: Boolean(input.enabled),
          preset: account.preset,
          host: account.host,
          port: account.port,
          tlsMode: account.tlsMode,
          username: account.username,
          sendImapId: account.sendImapId,
          syncMode: account.syncMode,
          pollIntervalMinutes: account.pollIntervalMinutes,
          folders: account.folders,
          ...(account.proxy
            ? {
                proxy: {
                  protocol: account.proxy.protocol,
                  host: account.proxy.host,
                  port: account.proxy.port
                }
              }
            : {})
        }
      })
      if (isLiveState(state)) {
        await state.coordinator.reconcile(saved.config)
        state.orca.log(`account enabled changed id=${account.id} enabled=${String(Boolean(input.enabled))}`)
        scheduleSnapshotBroadcast(state, true)
      }
      return { status: 'ok', configRevision: saved.config.revision }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.checkNow', async (input) => {
    if (!isPlainObject(input) || typeof input.accountId !== 'string' || !isSafeStorageKeySegment(input.accountId)) {
      throw makeHostError('invalid_params', '无效的 accountId。')
    }
    const cfg = await loadConfigSafe(state)
    const account = cfg?.accounts.find((a) => a.id === input.accountId)
    if (!account) {
      throw makeHostError('invalid_params', '未找到指定账号。')
    }
    if (!account.enabled) {
      throw makeHostError('invalid_params', '账号已停用，无法执行立即检查。')
    }
    let folderIds: string[] | undefined
    if (input.folderIds !== undefined) {
      if (!Array.isArray(input.folderIds) || !input.folderIds.every((id) => typeof id === 'string' && isSafeStorageKeySegment(id))) {
        throw makeHostError('invalid_params', 'folderIds 参数格式无效。')
      }
      const validIds = new Set(account.folders.map((f) => f.id))
      if (!input.folderIds.every((id) => validIds.has(id))) {
        throw makeHostError('invalid_params', 'folderIds 包含不存在的文件夹。')
      }
      folderIds = [...input.folderIds]
    }
    const existing = findActiveJob(state, 'check_now', account.id)
    if (existing) {
      return { jobId: existing.jobId, status: 'queued' as const }
    }

    const jobId = state.idGen()
    const nowIso = new Date(state.nowFn()).toISOString()
    const job: JobSnapshotDto = {
      jobId,
      kind: 'check_now',
      accountId: account.id,
      status: 'queued',
      processedCount: 0,
      archivedCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      failedCount: 0,
      summary: '已提交立即检查任务，等待执行。',
      errorSummary: null,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null
    }
    recordJob(state, job, true)
    scheduleSnapshotBroadcast(state)

    void runCheckNowJob(state, jobId, account.id, folderIds)
    return { jobId, status: 'queued' as const }
  }))

  track(orca.panels.handle('router.backfill', async (input) => {
    if (
      !isPlainObject(input) ||
      typeof input.accountId !== 'string' ||
      !isSafeStorageKeySegment(input.accountId) ||
      typeof input.folderId !== 'string' ||
      !isSafeStorageKeySegment(input.folderId) ||
      typeof input.dateSince !== 'string' ||
      typeof input.dateUntil !== 'string'
    ) {
      throw makeHostError('invalid_params', '补扫参数格式无效。')
    }
    const cfg = await loadConfigSafe(state)
    const account = cfg?.accounts.find((a) => a.id === input.accountId)
    if (!account) {
      throw makeHostError('invalid_params', '未找到指定账号。')
    }
    if (!account.enabled) {
      throw makeHostError('invalid_params', '账号已停用，无法执行区间补扫。')
    }
    if (!account.folders.some((f) => f.id === input.folderId)) {
      throw makeHostError('invalid_params', '指定文件夹不存在。')
    }
    const dateSince = input.dateSince.trim()
    const dateUntil = input.dateUntil.trim()
    try {
      formatImapDate(dateSince)
      formatImapDate(dateUntil)
    } catch {
      throw makeHostError('invalid_params', '补扫日期必须为有效的 YYYY-MM-DD（含闰年校验）。')
    }
    if (dateUntil < dateSince) {
      throw makeHostError('invalid_params', '结束日期不能早于起始日期。')
    }
    let targetRuleId: string | undefined
    if (input.targetRuleId !== undefined && input.targetRuleId !== '') {
      if (typeof input.targetRuleId !== 'string' || !isSafeStorageKeySegment(input.targetRuleId)) {
        throw makeHostError('invalid_params', 'targetRuleId 参数无效。')
      }
      const targetRule = cfg?.rules.find((r) => r.id === input.targetRuleId)
      if (!targetRule) {
        throw makeHostError('invalid_params', '指定的 targetRuleId 不存在。')
      }
      if (targetRule.accountId !== account.id) {
        throw makeHostError('invalid_params', '指定的 targetRuleId 不属于当前账号。')
      }
      if (targetRule.folderIds.length > 0 && !targetRule.folderIds.includes(input.folderId)) {
        throw makeHostError('invalid_params', '指定的 targetRuleId 不适用于当前文件夹。')
      }
      targetRuleId = input.targetRuleId
    }
    const existing = findActiveJob(state, 'backfill', account.id)
    if (existing) {
      return { jobId: existing.jobId, status: 'queued' as const }
    }

    const jobId = state.idGen()
    const nowIso = new Date(state.nowFn()).toISOString()
    const job: JobSnapshotDto = {
      jobId,
      kind: 'backfill',
      accountId: account.id,
      status: 'queued',
      processedCount: 0,
      archivedCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      failedCount: 0,
      summary: `已提交区间补扫任务（${dateSince} 至 ${dateUntil}）。`,
      errorSummary: null,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null
    }
    recordJob(state, job, true)
    scheduleSnapshotBroadcast(state)

    void runBackfillJob(state, jobId, {
      accountId: account.id,
      folderId: input.folderId,
      dateSince,
      dateUntil,
      targetRuleId
    })
    return { jobId, status: 'queued' as const }
  }))

  track(orca.panels.handle('router.getJob', async (input) => {
    if (!isPlainObject(input) || typeof input.jobId !== 'string') return null
    return state.jobs.get(input.jobId) ?? null
  }))

  track(orca.panels.handle('router.listRules', async (input) => {
    const safeInput = isPlainObject(input) ? input : {}
    const cfg = await loadConfigSafe(state)
    if (!cfg) {
      return { items: [], total: 0, nextCursor: null, configRevision: 0 }
    }
    return buildRulePage({
      rules: cfg.rules,
      configRevision: cfg.revision,
      cursor: typeof safeInput.cursor === 'string' ? safeInput.cursor : undefined,
      limit: typeof safeInput.limit === 'number' ? safeInput.limit : undefined
    })
  }))

  track(orca.panels.handle('router.saveRule', async (input): Promise<SaveRuleResult> => {
    if (!isPlainObject(input) || !isPlainObject(input.rule) || typeof input.expectedRevision !== 'number') {
      return {
        status: 'validation_failed',
        message: '规则保存参数格式无效。',
        errors: ['请提供完整的规则配置与 expectedRevision。']
      }
    }
    try {
      const cfg = await state.store.loadConfig()
      if (cfg.revision !== input.expectedRevision) {
        return {
          status: 'conflict',
          currentRevision: cfg.revision,
          message: safeMutationErrorMessage('revision_conflict')
        }
      }
      const checked = validatePhase2RoutingRule({
        ...input.rule,
        schemaVersion: STORAGE_SCHEMA_VERSION
      })
      if (!checked.ok) {
        return {
          status: 'validation_failed',
          message: '规则校验未通过（仅允许 local、bot、session 目标与安全正则子集）。',
          errors: checked.errors.map((e) => truncateChars(e, 160))
        }
      }
      if (hasEmptyConditions(checked.value)) {
        const expectedDigest = computeRuleConfirmationDigest(input.rule, input.expectedRevision)
        if (
          !input.emptyConditionConfirmation ||
          input.emptyConditionConfirmation.revision !== input.expectedRevision ||
          input.emptyConditionConfirmation.digest !== expectedDigest
        ) {
          return {
            status: 'confirmation_required',
            digest: expectedDigest,
            revision: input.expectedRevision,
            message:
              '当前规则没有任何筛选条件，将处理所选范围内的全部邮件，可能产生大量本地归档和下游唤起。请确认后再次提交。'
          }
        }
      }

      const nextCfg = await state.store.saveRule({
        expectedRevision: input.expectedRevision,
        rule: input.rule,
        emptyConditionConfirmation: input.emptyConditionConfirmation
      })
      if (isLiveState(state)) {
        await state.coordinator.reconcile(nextCfg)
        state.orca.log(`rule saved id=${checked.value.id} enabled=${String(checked.value.enabled)}`)
        scheduleSnapshotBroadcast(state)
      }
      const savedRule = nextCfg.rules.find((r) => r.id === checked.value.id) ?? checked.value
      return {
        status: 'saved',
        configRevision: nextCfg.revision,
        rule: projectRuleDto(savedRule)
      }
    } catch (err) {
      if (err instanceof StoreError && err.code === 'revision_conflict') {
        return {
          status: 'conflict',
          currentRevision: await resolveCurrentRevision(state),
          message: safeMutationErrorMessage(err.code)
        }
      }
      if (err instanceof StoreError && err.code === 'confirmation_required') {
        const expectedDigest = computeRuleConfirmationDigest(input.rule, input.expectedRevision)
        return {
          status: 'confirmation_required',
          digest: expectedDigest,
          revision: input.expectedRevision,
          message: safeMutationErrorMessage(err.code)
        }
      }
      if (err instanceof StoreError) {
        return {
          status: 'validation_failed',
          message: safeMutationErrorMessage(err.code),
          errors: (err.details ?? []).map((d) => truncateChars(d, 160))
        }
      }
      return {
        status: 'validation_failed',
        message: '保存规则失败，请检查配置后重试。',
        errors: []
      }
    }
  }))

  track(orca.panels.handle('router.deleteRule', async (input): Promise<SimpleMutationResult> => {
    if (!isPlainObject(input) || typeof input.ruleId !== 'string' || typeof input.expectedRevision !== 'number') {
      return { status: 'validation_failed', message: '删除规则参数无效。' }
    }
    try {
      const nextCfg = await state.store.deleteRule(input)
      if (isLiveState(state)) {
        await state.coordinator.reconcile(nextCfg)
        state.orca.log(`rule deleted id=${input.ruleId}`)
        scheduleSnapshotBroadcast(state)
      }
      return { status: 'ok', configRevision: nextCfg.revision }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.reorderRules', async (input): Promise<SimpleMutationResult> => {
    if (
      !isPlainObject(input) ||
      typeof input.expectedRevision !== 'number' ||
      !Array.isArray(input.orderedRuleIds) ||
      !input.orderedRuleIds.every((id) => typeof id === 'string')
    ) {
      return { status: 'validation_failed', message: '重排规则参数无效。' }
    }
    try {
      const nextCfg = await state.store.reorderRules(input)
      if (isLiveState(state)) {
        await state.coordinator.reconcile(nextCfg)
        state.orca.log('rules reordered')
        scheduleSnapshotBroadcast(state)
      }
      return { status: 'ok', configRevision: nextCfg.revision }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.moveRule', async (input): Promise<SimpleMutationResult> => {
    if (
      !isPlainObject(input) ||
      typeof input.expectedRevision !== 'number' ||
      typeof input.ruleId !== 'string' ||
      (input.direction !== 'up' && input.direction !== 'down')
    ) {
      return { status: 'validation_failed', message: '移动规则参数无效。' }
    }
    try {
      const nextCfg = await state.store.moveRule({
        expectedRevision: input.expectedRevision,
        ruleId: input.ruleId,
        direction: input.direction
      })
      if (isLiveState(state)) {
        await state.coordinator.reconcile(nextCfg)
        state.orca.log(`rule moved direction=${input.direction}`)
        scheduleSnapshotBroadcast(state)
      }
      return { status: 'ok', configRevision: nextCfg.revision }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.listArchiveProfiles', async () => {
    const cfg = await loadConfigSafe(state)
    if (!cfg) {
      return { items: [], configRevision: 0 }
    }
    return buildArchiveProfileList({
      profiles: cfg.archiveProfiles,
      configRevision: cfg.revision
    })
  }))

  track(orca.panels.handle('router.saveArchiveProfile', async (input): Promise<SimpleMutationResult> => {
    if (!isPlainObject(input) || !isPlainObject(input.profile) || typeof input.expectedRevision !== 'number') {
      return { status: 'validation_failed', message: '归档策略参数无效。' }
    }
    try {
      const nextCfg = await state.store.saveArchiveProfile(input)
      if (isLiveState(state)) {
        await state.coordinator.reconcile(nextCfg)
        state.orca.log(`archive profile saved id=${input.profile.id}`)
        scheduleSnapshotBroadcast(state)
      }
      return { status: 'ok', configRevision: nextCfg.revision }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.deleteArchiveProfile', async (input): Promise<SimpleMutationResult> => {
    if (!isPlainObject(input) || typeof input.profileId !== 'string' || typeof input.expectedRevision !== 'number') {
      return { status: 'validation_failed', message: '删除归档策略参数无效。' }
    }
    try {
      const nextCfg = await state.store.deleteArchiveProfile(input)
      if (isLiveState(state)) {
        await state.coordinator.reconcile(nextCfg)
        state.orca.log(`archive profile deleted id=${input.profileId}`)
        scheduleSnapshotBroadcast(state)
      }
      return { status: 'ok', configRevision: nextCfg.revision }
    } catch (err) {
      return mapStoreMutationError(state, err)
    }
  }))

  track(orca.panels.handle('router.listBots', async (_input, context) => {
    const { signal, dispose } = linkAbortSignals(context.signal, state.activeJobsAbort.signal)
    try {
      const bots = await state.cli.listBots(signal)
      return fitBotListBudget(bots, null)
    } catch {
      return {
        bots: [],
        errorSummary: '读取本地 Orca Bot 列表失败，请确认 CLI 可用。'
      }
    } finally {
      dispose()
    }
  }))

  track(orca.panels.handle('router.listBotChats', async (input, context) => {
    if (!isPlainObject(input) || typeof input.botName !== 'string' || !input.botName.trim()) {
      return { chats: [], errorSummary: '请先选择或填写 Bot 名称。' }
    }
    const { signal, dispose } = linkAbortSignals(context.signal, state.activeJobsAbort.signal)
    try {
      const chats = await state.cli.listBotChats(input.botName.trim(), signal)
      return fitChatListBudget(chats, null)
    } catch {
      return {
        chats: [],
        errorSummary: '读取指定 Bot 的可用会话失败。'
      }
    } finally {
      dispose()
    }
  }))

  track(orca.panels.handle('router.listRecords', async (input) => {
    const safeInput = isPlainObject(input) ? input : {}
    const offset = parseCursorOffset(typeof safeInput.cursor === 'string' ? safeInput.cursor : undefined)
    const limit = clampPageLimit(typeof safeInput.limit === 'number' ? safeInput.limit : undefined)
    try {
      const res = await state.store.listDispatchRecords({
        accountId: typeof safeInput.accountId === 'string' ? safeInput.accountId : undefined,
        ruleId: typeof safeInput.ruleId === 'string' ? safeInput.ruleId : undefined,
        status: safeInput.status as Parameters<RouterStore['listDispatchRecords']>[0]['status'],
        offset,
        limit
      })
      return buildRecordPage({
        records: res.items,
        offset,
        total: res.total
      })
    } catch {
      return { items: [], total: 0, nextCursor: null }
    }
  }))

  track(orca.panels.handle('router.getRecord', async (input) => {
    if (!isPlainObject(input) || typeof input.recordId !== 'string' || !isSafeStorageKeySegment(input.recordId)) {
      return null
    }
    try {
      const record = await state.store.getDispatchRecord(input.recordId)
      return record ? projectRecordDetail(record) : null
    } catch {
      return null
    }
  }))

  track(orca.panels.handle('router.redispatch', async (input): Promise<RedispatchResult> => {
    if (!isPlainObject(input) || typeof input.recordId !== 'string' || !isSafeStorageKeySegment(input.recordId)) {
      return {
        status: 'rejected',
        reason: 'invalid_input',
        message: '记录标识无效。'
      }
    }
    if (state.activeRedispatchIds.has(input.recordId)) {
      return {
        status: 'rejected',
        reason: 'in_flight',
        message: '该记录正在重新唤起中，请勿重复点击。'
      }
    }
    state.activeRedispatchIds.add(input.recordId)
    try {
      const existing = await state.store.getDispatchRecord(input.recordId)
      if (!existing) {
        return {
          status: 'rejected',
          reason: 'not_found',
          message: '未找到指定派发记录。'
        }
      }
      if (existing.status === 'pending' || existing.status === 'sending') {
        return {
          status: 'rejected',
          reason: 'in_flight',
          message: '该记录尚在处理中，不能重复唤起。'
        }
      }
      if (existing.status === 'uncertain' && input.confirmUncertain !== true) {
        return {
          status: 'rejected',
          reason: 'confirmation_required',
          message: '该记录先前投递结果不确定，重新唤起可能导致下游重复收到消息，请明确确认。'
        }
      }
      const cfg = await loadConfigSafe(state)
      const rule = cfg?.rules.find((r) => r.id === existing.ruleId)
      const profile = rule
        ? cfg?.archiveProfiles.find((p) => p.id === rule.archiveProfileId)
        : cfg?.archiveProfiles.find((p) => isPathWithinRoot(p.rootDirectory, existing.archiveDir))
      if (!profile) {
        return {
          status: 'rejected',
          reason: 'profile_missing',
          message: '未找到该记录对应的归档策略，无法校验本地归档根目录边界。'
        }
      }
      const nextRecord = await redispatchArchive(
        {
          recordId: existing.id,
          archiveRoot: projectArchiveProfileDto(profile).rootDirectory,
          signal: state.activeJobsAbort.signal
        },
        {
          store: state.store,
          cli: state.cli,
          notify: buildNotifyFn(state),
          now: state.nowFn,
          idGenerator: state.idGen
        }
      )
      scheduleRecordsChanged(state, {
        reason: 'redispatched',
        recordId: nextRecord.id,
        accountId: nextRecord.accountId,
        updatedAt: nextRecord.updatedAt
      })
      state.orca.log(`record redispatched status=${nextRecord.status}`)
      return {
        status:
          nextRecord.status === 'accepted' ||
          nextRecord.status === 'failed' ||
          nextRecord.status === 'uncertain' ||
          nextRecord.status === 'skipped'
            ? nextRecord.status
            : 'failed',
        recordId: nextRecord.id,
        parentRecordId: existing.id,
        errorSummary: mapDispatchErrorSummary(nextRecord.status, nextRecord.errorCode)
      }
    } catch (err) {
      if (err instanceof StoreError && (err.code === 'storage_corrupt' || err.code === 'schema_unsupported')) {
        return {
          status: 'rejected',
          reason: 'storage_corrupt',
          message: '存储记录损坏或版本不兼容，已拒绝重新唤起。'
        }
      }
      if (err instanceof ArchiveError) {
        return {
          status: 'rejected',
          reason: err.code === 'archive_corrupt' ? 'storage_corrupt' : 'archive_missing',
          message: '本地归档包不存在、已损坏或越界，已拒绝重新唤起。'
        }
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (/currently sending|still "(?:pending|sending)"/i.test(msg)) {
        return {
          status: 'rejected',
          reason: 'in_flight',
          message: '该记录正在处理中，请勿重复唤起。'
        }
      }
      if (/no valid Phase 2 target snapshot|target.*not found/i.test(msg)) {
        return {
          status: 'rejected',
          reason: 'target_missing',
          message: '原派发目标快照缺失或已失效，已拒绝静默切换目标。'
        }
      }
      return {
        status: 'rejected',
        reason: 'archive_missing',
        message: '本地归档包不存在、已损坏或越界，已拒绝重新唤起。'
      }
    } finally {
      state.activeRedispatchIds.delete(input.recordId)
    }
  }))

  track(orca.panels.handle('router.copyArchivePath', async (input): Promise<CopyArchivePathResult> => {
    if (!isPlainObject(input) || typeof input.recordId !== 'string' || !isSafeStorageKeySegment(input.recordId)) {
      return { copied: false, path: null, reason: 'invalid_input' }
    }
    const record = await state.store.getDispatchRecord(input.recordId).catch(() => null)
    if (!record) {
      return { copied: false, path: null, reason: 'not_found' }
    }
    const writer = state.deps.clipboardWriter ?? defaultClipboardWriter
    const copied = await writer(record.archiveDir, state.activeJobsAbort.signal).catch(() => false)
    if (copied) {
      return { copied: true, path: record.archiveDir }
    }
    return { copied: false, path: record.archiveDir, reason: 'clipboard_unavailable' }
  }))
}

async function mapStoreMutationError(
  state: WorkerState,
  err: unknown
): Promise<SimpleMutationResult> {
  if (err instanceof StoreError) {
    if (err.code === 'revision_conflict') {
      return {
        status: 'conflict',
        currentRevision: await resolveCurrentRevision(state),
        message: safeMutationErrorMessage(err.code)
      }
    }
    if (err.code === 'in_use') {
      return { status: 'in_use', message: safeMutationErrorMessage(err.code) }
    }
    if (err.code === 'not_found') {
      return { status: 'not_found', message: safeMutationErrorMessage(err.code) }
    }
    return {
      status: 'validation_failed',
      message: safeMutationErrorMessage(err.code),
      errors: (err.details ?? []).map((d) => truncateChars(d, 160))
    }
  }
  return { status: 'validation_failed', message: '操作失败，请检查输入后重试。' }
}

const SAFE_STANDARD_ERROR_CODES: ReadonlyMap<string, string> = new Map([
  ['AbortError', 'aborted'],
  ['TimeoutError', 'timeout'],
  ['RangeError', 'range_error'],
  ['TypeError', 'type_error'],
  ['SyntaxError', 'syntax_error']
])

function classifyJobErrorCode(err: unknown): string {
  if (err instanceof ImapError) return err.code
  if (err instanceof StoreError) return `store_${err.code}`
  if (err instanceof ArchiveError) return `archive_${err.code}`
  if (err instanceof Error) {
    const standard = SAFE_STANDARD_ERROR_CODES.get(err.name)
    if (standard) return standard
    const msg = err.message
    if (/^Session (?:is not active|stopping|stopped)$/.test(msg)) return 'session_inactive'
    if (/session is not ready|is not registered$/.test(msg)) return 'session_not_ready'
    if (/is disabled(?: or stopping)?$/.test(msg)) return 'account_disabled'
    if (/^Folder "[^"]+" not found on account /.test(msg)) return 'folder_not_found'
  }
  return 'unknown_error'
}

function mapJobErrorSummary(
  code: string,
  kind: 'backfill' | 'check_now',
  isManualMode = false
): string {
  switch (code) {
    case 'connection_closed':
      return isManualMode
        ? 'IMAP 连接已断开，请稍后重试'
        : 'IMAP 连接已断开且重连后仍失败'
    case 'auth_failed':
      return '邮箱认证失败，请检查授权码'
    case 'timeout':
      return kind === 'backfill'
        ? 'IMAP 连接或检索超时，可缩小日期范围重试'
        : 'IMAP 连接或检索超时，请稍后重试'
    case 'protocol_limit':
      return kind === 'backfill'
        ? '服务端响应超出安全上限，请缩小日期范围'
        : '服务端响应超出安全上限，请稍后重试'
    case 'command_rejected':
      return 'IMAP 服务端拒绝了当前请求，请检查文件夹或稍后重试'
    case 'invalid_argument':
      return kind === 'backfill'
        ? '补扫日期或文件夹参数无效，请核对后重试'
        : '检查参数无效，请核对账号与文件夹配置'
    case 'store_keyring_unavailable':
      return '系统钥匙串不可用，请检查系统钥匙串状态后重试'
    case 'store_secret_missing':
      return '已保存授权码缺失，请编辑账号重新输入授权码'
    case 'archive_corrupt':
      return '本地归档元数据已损坏，请检查归档目录'
    case 'archive_exists_conflict':
      return '本地归档目录冲突，已拒绝覆盖'
    case 'archive_path_escape':
    case 'archive_symlink_escape':
    case 'archive_invalid_profile':
      return '本地归档路径无效或越界，请检查归档策略配置'
    case 'archive_io_failed':
      return '本地归档目录不可写或 IO 失败'
    case 'account_disabled':
      return '账号已停用，请先启用账号后重试'
    case 'folder_not_found':
      return '指定文件夹不存在，请核对文件夹配置'
    case 'session_not_ready':
    case 'session_inactive':
      return '监听会话尚未就绪，请稍后重试或检查账号状态'
    default:
      if (code.startsWith('archive_')) {
        return '本地归档目录不可写或路径无效'
      }
      if (code.startsWith('store_')) {
        return '本地配置或存储状态异常，请检查插件存储'
      }
      return kind === 'backfill'
        ? '区间补扫失败：账号未就绪或连接异常，请查看插件日志或执行只读诊断。'
        : '立即检查失败：账号未就绪或连接异常，请查看插件日志或执行只读诊断。'
  }
}

async function runCheckNowJob(
  state: WorkerState,
  jobId: string,
  accountId: string,
  folderIds?: string[]
): Promise<void> {
  const runningAt = new Date(state.nowFn()).toISOString()
  const base = state.jobs.get(jobId)
  if (!base || !isLiveState(state)) return
  recordJob(
    state,
    {
      ...base,
      status: 'running',
      summary: '正在执行增量检查…',
      updatedAt: runningAt
    },
    true
  )
  try {
    const results = await state.coordinator.triggerCheckNow(accountId, folderIds)
    const finishedAt = new Date(state.nowFn()).toISOString()
    if (!isLiveState(state)) return
    const processedCount = results.reduce((sum, r) => sum + r.scannedCount, 0)
    const archivedCount = results.reduce((sum, r) => sum + r.archivedCount, 0)
    const dispatchedCount = results.reduce((sum, r) => sum + r.dispatchedCount, 0)
    const skippedDuplicateCount = results.reduce((sum, r) => sum + r.skippedDuplicateCount, 0)
    const failedCount = results.reduce((sum, r) => sum + r.failedCount, 0)
    const incomplete = results.some((r) => r.status === 'incomplete')
    const aborted = results.some((r) => r.status === 'aborted')
    recordJob(
      state,
      {
        ...base,
        status: aborted ? 'aborted' : incomplete ? 'incomplete' : 'completed',
        processedCount,
        archivedCount,
        dispatchedCount,
        skippedDuplicateCount,
        failedCount,
        summary: aborted
          ? '检查任务已取消。'
          : incomplete
            ? `检查未完全完成：归档 ${archivedCount}，失败 ${failedCount}。`
            : `检查完成：扫描 ${processedCount}，归档 ${archivedCount}，派发 ${dispatchedCount}，去重 ${skippedDuplicateCount}。`,
        errorSummary: incomplete ? '部分文件夹未完成同步，请稍后重试或查看异常。' : null,
        updatedAt: finishedAt,
        finishedAt
      },
      true
    )
    scheduleRecordsChanged(state, { reason: 'job_finished', accountId, updatedAt: finishedAt })
    scheduleSnapshotBroadcast(state)
  } catch (err) {
    const finishedAt = new Date(state.nowFn()).toISOString()
    const code = classifyJobErrorCode(err)
    const cfg = await loadConfigSafe(state)
    const isManualMode = cfg?.accounts.find((a) => a.id === accountId)?.syncMode === 'manual'
    if (!state.stopping) {
      state.orca.log(`check_now job failed jobId=${jobId} code=${code}`)
    }
    recordJob(
      state,
      {
        ...base,
        status: state.stopping ? 'aborted' : 'failed',
        summary: state.stopping ? '检查任务随插件停用中止。' : '立即检查失败。',
        errorSummary: state.stopping ? null : mapJobErrorSummary(code, 'check_now', isManualMode),
        updatedAt: finishedAt,
        finishedAt
      },
      true
    )
    scheduleSnapshotBroadcast(state)
  }
}

async function runBackfillJob(
  state: WorkerState,
  jobId: string,
  input: {
    accountId: string
    folderId: string
    dateSince: string
    dateUntil: string
    targetRuleId?: string
  }
): Promise<void> {
  const runningAt = new Date(state.nowFn()).toISOString()
  const base = state.jobs.get(jobId)
  if (!base || !isLiveState(state)) return
  recordJob(
    state,
    {
      ...base,
      status: 'running',
      summary: `正在补扫 ${input.dateSince} 至 ${input.dateUntil}…`,
      updatedAt: runningAt
    },
    true
  )
  try {
    const res = await state.coordinator.triggerBackfill({
      accountId: input.accountId,
      folderId: input.folderId,
      dateSince: input.dateSince,
      dateUntil: input.dateUntil,
      targetRuleId: input.targetRuleId
    })
    const finishedAt = new Date(state.nowFn()).toISOString()
    if (!isLiveState(state)) return
    recordJob(
      state,
      {
        ...base,
        status: res.status === 'aborted' ? 'aborted' : res.status === 'incomplete' ? 'incomplete' : 'completed',
        processedCount: res.processedCount,
        archivedCount: res.archivedCount,
        dispatchedCount: res.dispatchedCount,
        skippedDuplicateCount: res.skippedDuplicateCount,
        failedCount: res.failedCount,
        summary:
          res.status === 'aborted'
            ? '补扫任务已取消。'
            : res.status === 'incomplete'
              ? `补扫未完成（超出预算或部分异常）：命中区间 ${res.matchedDateCount}，新增归档 ${res.archivedCount}，派发 ${res.dispatchedCount}，去重 ${res.skippedDuplicateCount}。`
              : `补扫完成：命中区间 ${res.matchedDateCount}，新增归档 ${res.archivedCount}，派发 ${res.dispatchedCount}，去重 ${res.skippedDuplicateCount}。`,
        errorSummary: res.status === 'incomplete' ? '补扫超出时间预算或部分失败，可缩小日期范围重试。' : null,
        updatedAt: finishedAt,
        finishedAt
      },
      true
    )
    scheduleRecordsChanged(state, {
      reason: 'job_finished',
      accountId: input.accountId,
      updatedAt: finishedAt
    })
    scheduleSnapshotBroadcast(state)
  } catch (err) {
    const finishedAt = new Date(state.nowFn()).toISOString()
    const code = classifyJobErrorCode(err)
    const cfg = await loadConfigSafe(state)
    const isManualMode = cfg?.accounts.find((a) => a.id === input.accountId)?.syncMode === 'manual'
    if (!state.stopping) {
      state.orca.log(`backfill job failed jobId=${jobId} code=${code}`)
    }
    recordJob(
      state,
      {
        ...base,
        status: state.stopping ? 'aborted' : 'failed',
        summary: state.stopping ? '补扫任务随插件停用中止。' : '区间补扫失败。',
        errorSummary: state.stopping ? null : mapJobErrorSummary(code, 'backfill', isManualMode),
        updatedAt: finishedAt,
        finishedAt
      },
      true
    )
    scheduleSnapshotBroadcast(state)
  }
}

function buildNotifyFn(state: WorkerState): LocalNotifyFn {
  return async ({ title, body }) => {
    if (!state.orca.host.has('notifications.show')) {
      return { delivered: false, error: 'notification_unavailable' }
    }
    try {
      const res = await state.orca.host.call('notifications.show', {
        title: truncateChars(title, 64),
        body: truncateChars(body, 256)
      })
      return { delivered: Boolean(res.delivered) }
    } catch {
      return { delivered: false, error: 'notification_failed' }
    }
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (currentState) {
    await deactivate()
  }

  const deps = injectedDeps ?? {}
  const nowFn = deps.now ?? Date.now
  const idGen = deps.idGenerator ?? randomUUID
  const throttleMs = deps.throttleMs ?? BROADCAST_THROTTLE_MS

  const storageAdapter: StoragePort = {
    async get(key) {
      return orca.storage.get(key)
    },
    async set(key, value) {
      await orca.storage.set(key, toJsonValue(value))
    },
    async keys() {
      return orca.storage.keys()
    }
  }

  const secretsAdapter: SecretsPort = {
    async get(key) {
      return orca.secrets.get(key)
    },
    async set(key, value) {
      await orca.secrets.set(key, value)
    },
    async delete(key) {
      await orca.secrets.delete(key)
    }
  }

  const cli = deps.createCliClient ? deps.createCliClient() : new DefaultOrcaCliClient()
  const createImapClient =
    deps.createImapClient ??
    ((opts: { host: string; port: number; tlsMode: 'tls' | 'starttls'; proxyUrl?: string }) =>
      new ImapClient({
        host: opts.host,
        port: opts.port,
        tlsMode: opts.tlsMode,
        proxyUrl: opts.proxyUrl
      }))

  const stateRef: { current: WorkerState | null } = { current: null }

  const store = new RouterStore({
    storage: storageAdapter,
    secrets: secretsAdapter,
    getSecretProtection: async () => {
      if (!stateRef.current) return 'unavailable'
      return detectSecretProtection(stateRef.current)
    },
    now: nowFn,
    idGenerator: idGen
  })

  const coordinator = new AccountCoordinator({
    store,
    cli,
    intents: createStorageArchiveIntentPort(storageAdapter),
    createClient: (cfg) =>
      createImapClient({
        host: cfg.host,
        port: cfg.port,
        tlsMode: cfg.tlsMode,
        proxyUrl: cfg.proxyUrl
      }),
    notify: async (input) => {
      if (!stateRef.current) return { delivered: false, error: 'worker_stopped' }
      return buildNotifyFn(stateRef.current)(input)
    },
    now: nowFn,
    idGenerator: idGen,
    onSnapshotChange: () => {
      if (stateRef.current) {
        scheduleSnapshotBroadcast(stateRef.current)
      }
    }
  })

  const state: WorkerState = {
    orca,
    deps,
    nowFn,
    idGen,
    throttleMs,
    runGen: (currentState?.runGen ?? 0) + 1,
    active: true,
    stopping: false,
    secretProtection: 'unavailable',
    lastDiagnostic: null,
    configWarning: null,
    diagnosticSeq: 0,
    latestCommittedDiagSeq: 0,
    activeDiagnostics: new Set(),
    activeJobsAbort: new AbortController(),
    activeRedispatchIds: new Set(),
    jobs: new Map(),
    jobOrder: [],
    store,
    cli,
    coordinator,
    snapshotTimer: null,
    snapshotInFlight: false,
    snapshotDirty: false,
    snapshotSeq: 0,
    lastPostedSnapshotSeq: 0,
    recordsTimer: null,
    pendingRecordsEvent: null,
    jobTimers: new Map(),
    pendingJobs: new Map(),
    panelDisposables: [],
    lastStatusSignature: ''
  }

  stateRef.current = state
  currentState = state

  // 1. Register Protocol v2 handlers first so early panel requests never get unknown_method.
  registerHandlers(state)

  // 2. Detect keyring availability via host API.
  await detectSecretProtection(state)
  if (!isLiveState(state)) return

  // 3. Load and validate persisted configuration (empty config performs zero external connections).
  const cfg = await loadConfigSafe(state)
  if (!isLiveState(state)) return

  // 4. Recover interrupted in-flight dispatch records (sending -> uncertain) and repair index pages.
  try {
    const recovered = await state.store.recoverInFlightRecords({
      activeSendingIds: getActiveSendingRecordIds()
    })
    if (recovered.recoveredIds.length > 0 && isLiveState(state)) {
      state.orca.log(`recovered ${recovered.recoveredIds.length} interrupted record(s)`)
      scheduleRecordsChanged(state, {
        reason: 'recovered',
        updatedAt: new Date(nowFn()).toISOString()
      })
    }
  } catch {
    state.orca.log('record recovery skipped due to storage error')
  }

  // 5. Start enabled non-manual accounts only when config loaded cleanly and contains any.
  if (cfg && cfg.accounts.some((a) => a.enabled && a.syncMode !== 'manual') && isLiveState(state)) {
    await state.coordinator.reconcile(cfg)
  }

  // 6. Update minimal status bar and broadcast sanitized initial snapshot.
  const initialSnapshot = await buildCurrentSnapshot(state)
  await updateStatusBar(state, initialSnapshot)
  if (isLiveState(state)) {
    state.orca.panels.post(
      'router.snapshotChanged',
      enforceBroadcastBudget(initialSnapshot, createMinimalSnapshotFallback(state), MAX_BROADCAST_BYTES)
    )
  }
}

export async function deactivate(): Promise<void> {
  const state = currentState
  if (!state) return
  state.active = false
  state.stopping = true
  state.runGen += 1

  if (state.snapshotTimer) {
    clearTimeout(state.snapshotTimer)
    state.snapshotTimer = null
  }
  if (state.recordsTimer) {
    clearTimeout(state.recordsTimer)
    state.recordsTimer = null
  }
  state.pendingRecordsEvent = null
  for (const timer of state.jobTimers.values()) {
    clearTimeout(timer)
  }
  state.jobTimers.clear()
  state.pendingJobs.clear()

  state.activeJobsAbort.abort()
  const controllers = Array.from(state.activeDiagnostics)
  state.activeDiagnostics.clear()
  for (const controller of controllers) {
    controller.abort()
  }

  await state.coordinator.stopAll(1_500).catch(() => {})
  const disposables = state.panelDisposables.splice(0, state.panelDisposables.length)
  for (const d of disposables) {
    try {
      d.dispose()
    } catch {
      // ignore
    }
  }
  state.lastDiagnostic = null
  state.secretProtection = 'unavailable'
  if (currentState === state) {
    currentState = null
  }
}
