import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { isSafeStorageKeySegment, hasEmptyConditions, validatePhase2RoutingRule } from './contracts.ts'
import { AccountCoordinator, type CoordinatorAccountStatus } from './coordinator.ts'
import { runReadOnlyDiagnostic, type DiagnosticImapClientLike } from './diagnostics.ts'
import { getActiveSendingRecordIds, redispatchArchive, type LocalNotifyFn } from './dispatch.ts'
import { ImapClient } from './mail/imap.ts'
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

function isAccountDiagnosticInput(
  input: ConnectionTestRequestInput
): input is AccountDiagnosticInput {
  return (
    typeof input === 'object' &&
    input !== null &&
    'accountId' in input &&
    typeof (input as { accountId?: unknown }).accountId === 'string' &&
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
  recordsTimer: ReturnType<typeof setTimeout> | null
  pendingRecordsEvent: RecordsChangedEvent | null
  jobTimers: Map<string, ReturnType<typeof setTimeout>>
  pendingJobs: Map<string, JobSnapshotDto>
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
  void (async () => {
    const snap = await buildCurrentSnapshot(state)
    if (!isLiveState(state)) return
    const bounded = enforceBroadcastBudget(snap, createMinimalSnapshotFallback(state), MAX_BROADCAST_BYTES)
    state.orca.panels.post('router.snapshotChanged', bounded)
    await updateStatusBar(state, bounded)
  })().catch(() => {})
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

function recordJob(state: WorkerState, job: JobSnapshotDto, immediate = false): void {
  const projected = projectJobSnapshot(job)
  state.jobs.set(projected.jobId, projected)
  const existingIdx = state.jobOrder.indexOf(projected.jobId)
  if (existingIdx >= 0) {
    state.jobOrder.splice(existingIdx, 1)
  }
  state.jobOrder.unshift(projected.jobId)
  while (state.jobOrder.length > MAX_JOBS_RETAINED) {
    const tailId = state.jobOrder[state.jobOrder.length - 1]
    const tailJob = state.jobs.get(tailId)
    if (tailJob && (tailJob.status === 'queued' || tailJob.status === 'running')) {
      break
    }
    state.jobOrder.pop()
    state.jobs.delete(tailId)
  }
  if (!isLiveState(state)) return
  state.pendingJobs.set(projected.jobId, projected)
  const emit = () => {
    const payload = state.pendingJobs.get(projected.jobId)
    state.pendingJobs.delete(projected.jobId)
    if (!payload || !isLiveState(state)) return
    const fallback: JobSnapshotDto = {
      ...payload,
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

  orca.panels.handle('router.getSnapshot', async () => {
    await detectSecretProtection(state)
    const snap = await buildCurrentSnapshot(state)
    await updateStatusBar(state, snap)
    return snap
  })

  orca.panels.handle('router.checkProtection', async () => {
    const status = await detectSecretProtection(state)
    scheduleSnapshotBroadcast(state)
    return { status }
  })

  orca.panels.handle('router.testConnection', async (input: ConnectionTestRequestInput, context) => {
    const controller = new AbortController()
    state.activeDiagnostics.add(controller)
    state.diagnosticSeq += 1
    const seq = state.diagnosticSeq
    const onCallerAbort = () => controller.abort()
    if (context.signal.aborted) {
      controller.abort()
    } else {
      context.signal.addEventListener('abort', onCallerAbort, { once: true })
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
      context.signal.removeEventListener('abort', onCallerAbort)
      state.activeDiagnostics.delete(controller)
    }
  })

  orca.panels.handle('router.listAccounts', async (input) => {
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
      cursor: input?.cursor,
      limit: input?.limit
    })
  })

  orca.panels.handle('router.getAccount', async (input) => {
    if (!input || typeof input.accountId !== 'string' || !isSafeStorageKeySegment(input.accountId)) {
      return { account: null, configRevision: await resolveCurrentRevision(state) }
    }
    const cfg = await loadConfigSafe(state)
    if (!cfg) return { account: null, configRevision: 0 }
    const dto = await state.store.getAccountEditDto(input.accountId)
    return { account: dto, configRevision: cfg.revision }
  })

  orca.panels.handle('router.saveAccount', async (input): Promise<SaveAccountResult> => {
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
  })

  orca.panels.handle('router.deleteAccount', async (input): Promise<SimpleMutationResult> => {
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
  })

  orca.panels.handle('router.setAccountEnabled', async (input): Promise<SimpleMutationResult> => {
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
  })

  orca.panels.handle('router.checkNow', async (input) => {
    const jobId = state.idGen()
    const nowIso = new Date(state.nowFn()).toISOString()
    const job: JobSnapshotDto = {
      jobId,
      kind: 'check_now',
      accountId: input.accountId,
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

    void runCheckNowJob(state, jobId, input.accountId, input.folderIds)
    return { jobId, status: 'queued' as const }
  })

  orca.panels.handle('router.backfill', async (input) => {
    const jobId = state.idGen()
    const nowIso = new Date(state.nowFn()).toISOString()
    const job: JobSnapshotDto = {
      jobId,
      kind: 'backfill',
      accountId: input.accountId,
      status: 'queued',
      processedCount: 0,
      archivedCount: 0,
      dispatchedCount: 0,
      skippedDuplicateCount: 0,
      failedCount: 0,
      summary: `已提交区间补扫任务（${input.dateSince} 至 ${input.dateUntil}）。`,
      errorSummary: null,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null
    }
    recordJob(state, job, true)
    scheduleSnapshotBroadcast(state)

    void runBackfillJob(state, jobId, input)
    return { jobId, status: 'queued' as const }
  })

  orca.panels.handle('router.getJob', async (input) => {
    if (!input || typeof input.jobId !== 'string') return null
    return state.jobs.get(input.jobId) ?? null
  })

  orca.panels.handle('router.listRules', async (input) => {
    const cfg = await loadConfigSafe(state)
    if (!cfg) {
      return { items: [], total: 0, nextCursor: null, configRevision: 0 }
    }
    return buildRulePage({
      rules: cfg.rules,
      configRevision: cfg.revision,
      cursor: input?.cursor,
      limit: input?.limit
    })
  })

  orca.panels.handle('router.saveRule', async (input): Promise<SaveRuleResult> => {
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
  })

  orca.panels.handle('router.deleteRule', async (input): Promise<SimpleMutationResult> => {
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
  })

  orca.panels.handle('router.reorderRules', async (input): Promise<SimpleMutationResult> => {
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
  })

  orca.panels.handle('router.listArchiveProfiles', async () => {
    const cfg = await loadConfigSafe(state)
    if (!cfg) {
      return { items: [], configRevision: 0 }
    }
    return buildArchiveProfileList({
      profiles: cfg.archiveProfiles,
      configRevision: cfg.revision
    })
  })

  orca.panels.handle('router.saveArchiveProfile', async (input): Promise<SimpleMutationResult> => {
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
  })

  orca.panels.handle('router.deleteArchiveProfile', async (input): Promise<SimpleMutationResult> => {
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
  })

  orca.panels.handle('router.listBots', async (_input, context) => {
    try {
      const bots = await state.cli.listBots(context.signal)
      return {
        bots: bots.map((b) => ({
          id: b.id,
          name: b.name,
          paused: Boolean(b.paused),
          linked: Boolean(b.linked)
        })),
        errorSummary: null
      }
    } catch {
      return {
        bots: [],
        errorSummary: '读取本地 Orca Bot 列表失败，请确认 CLI 可用。'
      }
    }
  })

  orca.panels.handle('router.listBotChats', async (input, context) => {
    if (!input || typeof input.botName !== 'string' || !input.botName.trim()) {
      return { chats: [], errorSummary: '请先选择或填写 Bot 名称。' }
    }
    try {
      const chats = await state.cli.listBotChats(input.botName.trim(), context.signal)
      return {
        chats: chats.map((c) => ({
          id: c.id,
          title: c.title,
          home: Boolean(c.home),
          self: Boolean(c.self)
        })),
        errorSummary: null
      }
    } catch {
      return {
        chats: [],
        errorSummary: '读取指定 Bot 的可用会话失败。'
      }
    }
  })

  orca.panels.handle('router.listRecords', async (input) => {
    const offset = parseCursorOffset(input?.cursor)
    const limit = clampPageLimit(input?.limit)
    try {
      const res = await state.store.listDispatchRecords({
        accountId: input?.accountId,
        ruleId: input?.ruleId,
        status: input?.status,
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
  })

  orca.panels.handle('router.getRecord', async (input) => {
    if (!input || typeof input.recordId !== 'string' || !isSafeStorageKeySegment(input.recordId)) {
      return null
    }
    try {
      const record = await state.store.getDispatchRecord(input.recordId)
      return record ? projectRecordDetail(record) : null
    } catch {
      return null
    }
  })

  orca.panels.handle('router.redispatch', async (input): Promise<RedispatchResult> => {
    if (!input || typeof input.recordId !== 'string' || !isSafeStorageKeySegment(input.recordId)) {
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
        : cfg?.archiveProfiles.find((p) =>
            existing.archiveDir === p.rootDirectory ||
            existing.archiveDir.startsWith(`${p.rootDirectory}/`) ||
            existing.archiveDir.startsWith(`${p.rootDirectory}\\`)
          )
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
    } catch {
      return {
        status: 'rejected',
        reason: 'archive_missing',
        message: '本地归档包不存在、已损坏或越界，已拒绝重新唤起。'
      }
    } finally {
      state.activeRedispatchIds.delete(input.recordId)
    }
  })

  orca.panels.handle('router.copyArchivePath', async (input): Promise<CopyArchivePathResult> => {
    if (!input || typeof input.recordId !== 'string' || !isSafeStorageKeySegment(input.recordId)) {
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
  })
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
  } catch {
    const finishedAt = new Date(state.nowFn()).toISOString()
    recordJob(
      state,
      {
        ...base,
        status: state.stopping ? 'aborted' : 'failed',
        summary: state.stopping ? '检查任务随插件停用中止。' : '立即检查失败。',
        errorSummary: state.stopping ? null : '账号未就绪或连接异常，请检查状态或执行只读诊断。',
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
        dispatchedCount: 0,
        skippedDuplicateCount: res.skippedDuplicateCount,
        failedCount: res.failedCount,
        summary:
          res.status === 'aborted'
            ? '补扫任务已取消。'
            : res.status === 'incomplete'
              ? `补扫未完成（超出预算或部分异常）：命中区间 ${res.matchedDateCount}，新增归档 ${res.archivedCount}，去重 ${res.skippedDuplicateCount}。`
              : `补扫完成：命中区间 ${res.matchedDateCount}，新增归档 ${res.archivedCount}，去重 ${res.skippedDuplicateCount}。`,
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
  } catch {
    const finishedAt = new Date(state.nowFn()).toISOString()
    recordJob(
      state,
      {
        ...base,
        status: state.stopping ? 'aborted' : 'failed',
        summary: state.stopping ? '补扫任务随插件停用中止。' : '区间补扫失败。',
        errorSummary: state.stopping ? null : '日期参数无效、账号未就绪或连接异常。',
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
    recordsTimer: null,
    pendingRecordsEvent: null,
    jobTimers: new Map(),
    pendingJobs: new Map(),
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
  state.lastDiagnostic = null
  state.secretProtection = 'unavailable'
  if (currentState === state) {
    currentState = null
  }
}
