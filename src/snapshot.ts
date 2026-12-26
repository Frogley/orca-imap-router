import { isPhase2DispatchTarget } from './contracts.ts'
import type { CoordinatorAccountStatus } from './coordinator.ts'
import {
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  type AccountConfig,
  type AccountPageDto,
  type AccountStatusSummaryDto,
  type AccountSummaryDto,
  type ArchiveProfile,
  type ArchiveProfileDto,
  type ArchiveProfileListDto,
  type ConnectionTestResult,
  type DiagnosticErrorCode,
  type DiagnosticSummaryDto,
  type DispatchRecord,
  type DispatchStatus,
  type EffectiveModeReasonDto,
  type JobSnapshotDto,
  type MarkAsReadStatus,
  type Phase2DispatchTarget,
  type RecordDetailDto,
  type RecordPageDto,
  type RecordSummaryDto,
  type RouterSnapshot,
  type RoutingRule,
  type RuleDto,
  type RulePageDto,
  type SecretProtectionStatus
} from './types.ts'

export const MAX_BROADCAST_BYTES = 200 * 1024
export const MAX_SNAPSHOT_BYTES = 32 * 1024
export const MAX_ACCOUNT_PAGE_BYTES = 64 * 1024
export const MAX_RULE_PAGE_BYTES = 96 * 1024
export const MAX_RECORD_PAGE_BYTES = 128 * 1024
export const MAX_RECORD_DETAIL_BYTES = 128 * 1024
export const DEFAULT_PAGE_LIMIT = 25
export const MAX_PAGE_LIMIT = 100

const utf8Encoder = new TextEncoder()

export function serializedUtf8ByteLength(payload: unknown): number {
  return utf8Encoder.encode(JSON.stringify(payload)).byteLength
}

export function truncateChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  return maxChars === 1 ? '…' : `${text.slice(0, maxChars - 1)}…`
}

export function parseCursorOffset(cursor: string | undefined): number {
  if (!cursor) return 0
  if (!/^(?:0|[1-9]\d*)$/.test(cursor.trim())) return 0
  const parsed = Number(cursor.trim())
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

export function clampPageLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit)) return DEFAULT_PAGE_LIMIT
  return Math.max(1, Math.min(MAX_PAGE_LIMIT, limit))
}

export function mapEffectiveModeReasonLabel(reason: EffectiveModeReasonDto): string {
  switch (reason) {
    case 'detecting':
      return '检测中（等待首次能力握手）'
    case 'server_supports_idle':
      return 'IDLE 实时推送 + 轮询兜底'
    case 'server_no_idle':
      return '服务器未声明 IDLE，已降级定时轮询'
    case 'multi_folder_poll':
      return '多文件夹监听，已降级单连接定时轮询'
    case 'idle_rejected':
      return '服务器拒绝 IDLE，已降级定时轮询'
    case 'configured_poll':
      return '按配置使用定时轮询'
    case 'manual_only':
      return '仅手动检查（不自动后台拉取）'
    case 'no_enabled_folders':
      return '未启用监听文件夹'
    case 'disabled':
      return '账号已停用'
  }
}

export function mapDiagnosticErrorSummary(code: DiagnosticErrorCode | null): string | null {
  if (!code) return null
  switch (code) {
    case 'invalid_input':
      return '连接参数格式无效，请检查表单输入。'
    case 'auth_failed':
      return '认证失败，请核对登录名和客户端授权码。'
    case 'network_failed':
      return '网络连接或 TLS 握手失败，请检查网络和加密方式。'
    case 'protocol_failed':
      return 'IMAP 协议交互失败。'
    case 'timeout':
      return '连接诊断超时或已取消。'
  }
}

export function mapDispatchErrorSummary(
  status: DispatchStatus,
  errorCode?: string | null
): string | null {
  if (status === 'accepted' || status === 'skipped' || status === 'pending' || status === 'sending') {
    return null
  }
  switch (errorCode) {
    case 'cli_unavailable':
      return 'Orca CLI 不可用，请确认运行环境。'
    case 'cli_timeout':
      return 'Orca CLI 派发超时，投递状态不确定。'
    case 'cli_output_limit':
      return 'Orca CLI 输出超过预算，投递状态不确定。'
    case 'cli_invalid_json':
    case 'cli_invalid_envelope':
    case 'cli_schema_mismatch':
      return 'Orca CLI 返回结构无法确认，请人工核实。'
    case 'cli_rejected':
      return 'Orca CLI 拒绝了派发请求。'
    case 'target_unavailable':
      return '目标 Bot、Chat 或 Session 不可用或已关闭。'
    case 'dispatch_uncertain':
      return '派发结果不确定，请人工核实后再决定是否重新唤起。'
    case 'dispatch_aborted':
      return '派发在执行前已取消。'
    case 'notification_unavailable':
      return '本地通知能力不可用。'
    case 'notification_failed':
      return '桌面通知未成功投递。'
    case 'unsupported_target':
      return '当前版本不支持该派发目标类型。'
    default:
      return status === 'uncertain'
        ? '派发结果不确定，请人工核实后再决定是否重新唤起。'
        : '派发失败，请检查目标配置后重试。'
  }
}

export function mapMarkAsReadErrorSummary(
  status: MarkAsReadStatus,
  truncated: boolean,
  dispatchStatus: DispatchStatus
): string | null {
  if (status === 'not_requested' || status === 'marked') return null
  if (truncated) return '归档存在截断，默认保持未读。'
  if (status === 'skipped') {
    return dispatchStatus === 'accepted'
      ? '未执行标记已读（历史重唤起或生命周期中止）。'
      : '派发未确认成功，保持未读。'
  }
  return '派发成功，但远端标记已读失败。'
}

export function mapRuntimeErrorSummary(
  state: CoordinatorAccountStatus['state'],
  rawError: string | null
): string | null {
  if (state === 'auth_failed') {
    return '邮箱认证失败，已熔断暂停监听；请核对或更新授权码。'
  }
  if (!rawError) return null
  const lower = rawError.toLowerCase()
  if (lower.includes('keyring') || lower.includes('os-keyring')) {
    return '系统钥匙串不可用，无法读取凭证。'
  }
  if (lower.includes('secret') && lower.includes('missing')) {
    return '已保存的凭证缺失，请重新输入授权码。'
  }
  if (lower.includes('auth')) {
    return '认证失败，请核对登录信息或授权码。'
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return '同步超时，将按退避策略重试。'
  }
  if (lower.includes('connection') || lower.includes('socket') || lower.includes('tls')) {
    return '连接异常，将按退避策略重连。'
  }
  if (lower.includes('schema')) {
    return '存储结构版本不兼容，已停止自动写入。'
  }
  if (lower.includes('corrupt')) {
    return '本地存储校验异常，已暂停相关任务。'
  }
  return '后台同步发生异常，请检查状态或执行只读诊断。'
}

export function toDiagnosticSummaryDto(
  result: ConnectionTestResult | null
): DiagnosticSummaryDto | null {
  if (!result) return null
  return {
    ok: result.ok,
    tlsMode: result.tlsMode === 'starttls' ? 'starttls' : 'tls',
    latencyMs: Number.isFinite(result.latencyMs) ? Math.max(0, Math.round(result.latencyMs)) : 0,
    exists: result.exists,
    uidValidity: result.uidValidity,
    uidNext: result.uidNext,
    idleSupported: result.idleSupported,
    recommendedMode: result.recommendedMode,
    recommendedModeReason: result.recommendedModeReason
      ? truncateChars(result.recommendedModeReason, 160)
      : null,
    idHandshakeStatus: result.idHandshake.status,
    dateRangeStatus: result.dateRangeStatus,
    dateRangeMatchCount: result.dateRangeMatchCount,
    errorCode: result.errorCode,
    errorSummary: result.ok ? null : mapDiagnosticErrorSummary(result.errorCode),
    testedAt: result.testedAt
  }
}

export function projectAccountStatus(status: CoordinatorAccountStatus): AccountStatusSummaryDto {
  let effectiveModeReason: EffectiveModeReasonDto = status.effectiveModeReason
  if (
    status.enabled &&
    status.syncMode === 'auto' &&
    status.watchedFolderIds.length === 1 &&
    status.idleSupported === null &&
    status.state !== 'auth_failed' &&
    status.state !== 'idling' &&
    status.state !== 'polling'
  ) {
    effectiveModeReason = 'detecting'
  }

  return {
    accountId: status.accountId,
    label: truncateChars(status.label, 80),
    enabled: status.enabled,
    syncMode: status.syncMode,
    effectiveMode: status.effectiveMode,
    effectiveModeReason,
    effectiveModeLabel: mapEffectiveModeReasonLabel(effectiveModeReason),
    state: status.state,
    watchedFolderCount: status.watchedFolderIds.length,
    idleSupported: status.idleSupported,
    attempt: status.attempt,
    lastCheckAt: status.lastCheckAt,
    lastSuccessAt: status.lastSuccessAt,
    nextRetryAt: status.nextRetryAt,
    errorSummary: mapRuntimeErrorSummary(status.state, status.lastError)
  }
}

/**
 * Build a strictly whitelisted account list summary.
 * Never includes host, port, username, proxy address, password, or secretRef.
 */
export function projectAccountSummary(
  account: AccountConfig,
  runtime: CoordinatorAccountStatus | null
): AccountSummaryDto {
  return {
    id: account.id,
    label: truncateChars(account.label, 80),
    enabled: account.enabled,
    preset: account.preset,
    tlsMode: account.tlsMode,
    sendImapId: account.sendImapId,
    syncMode: account.syncMode,
    pollIntervalMinutes: account.pollIntervalMinutes,
    folderCount: account.folders.length,
    enabledFolderCount: account.folders.filter((f) => f.enabled).length,
    folders: account.folders.map((f) => ({
      id: f.id,
      name: truncateChars(f.name, 80),
      enabled: f.enabled
    })),
    hasProxy: Boolean(account.proxy),
    runtime: runtime ? projectAccountStatus(runtime) : null
  }
}

export function projectRuleDto(rule: RoutingRule): RuleDto {
  const target: Phase2DispatchTarget = isPhase2DispatchTarget(rule.target)
    ? cloneSafeTarget(rule.target)
    : { id: rule.target.id, kind: 'local', notify: false }
  return {
    id: rule.id,
    name: truncateChars(rule.name, 120),
    enabled: rule.enabled,
    priority: rule.priority,
    accountId: rule.accountId,
    folderIds: [...rule.folderIds],
    allowedSenders: [...rule.allowedSenders],
    blockedSenders: [...rule.blockedSenders],
    matchMode: rule.matchMode,
    conditions: rule.conditions.map((c) =>
      c.field === 'attachmentExtension'
        ? { field: c.field, operator: c.operator, values: [...c.values] }
        : { ...c }
    ),
    archiveProfileId: rule.archiveProfileId,
    markAsRead: rule.markAsRead,
    target
  }
}

function cloneSafeTarget(target: Phase2DispatchTarget): Phase2DispatchTarget {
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

export function projectArchiveProfileDto(profile: ArchiveProfile): ArchiveProfileDto {
  return {
    id: profile.id,
    name: truncateChars(profile.name, 120),
    rootDirectory: profile.rootDirectory,
    subdirectoryTemplate: profile.subdirectoryTemplate,
    extractLinks: profile.extractLinks,
    saveInlineParts: profile.saveInlineParts,
    maxMessageBytes: profile.maxMessageBytes
  }
}

function formatTargetSummary(record: DispatchRecord): string {
  const snap = record.targetSnapshot
  if (!snap) {
    if (record.targetKind === 'local') return '仅本地归档'
    if (record.targetKind === 'bot') return 'Orca Bot'
    if (record.targetKind === 'session') return '已有 Session'
    return record.targetKind
  }
  if (snap.kind === 'local') {
    return snap.notify ? '仅本地归档（通知）' : '仅本地归档（静默）'
  }
  if (snap.kind === 'bot') {
    const modeLabel =
      snap.chatMode === 'new'
        ? '新建会话'
        : snap.chatMode === 'home'
          ? 'Home Chat'
          : '指定会话'
    return `Bot: ${truncateChars(snap.botName, 40)}（${modeLabel}）`
  }
  return `Session: ${truncateChars(snap.sessionId, 32)}`
}

export function projectRecordSummary(record: DispatchRecord): RecordSummaryDto {
  const truncated = Boolean(record.truncated)
  return {
    id: record.id,
    archiveId: record.archiveId,
    accountId: record.accountId ?? null,
    ruleId: record.ruleId,
    targetKind: record.targetKind,
    targetSummary: formatTargetSummary(record),
    status: record.status,
    markAsReadStatus: record.markAsReadStatus,
    truncated,
    attempt: record.attempt ?? 1,
    parentRecordId: record.parentRecordId ?? null,
    errorCode: record.errorCode ?? null,
    errorSummary: mapDispatchErrorSummary(record.status, record.errorCode),
    markAsReadErrorSummary: mapMarkAsReadErrorSummary(
      record.markAsReadStatus,
      truncated,
      record.status
    ),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}

export function projectRecordDetail(record: DispatchRecord): RecordDetailDto {
  const summary = projectRecordSummary(record)
  const targetSnapshot =
    record.targetSnapshot && isPhase2DispatchTarget(record.targetSnapshot)
      ? cloneSafeTarget(record.targetSnapshot)
      : null
  const canRedispatch =
    targetSnapshot !== null &&
    record.status !== 'pending' &&
    record.status !== 'sending'
  const detail: RecordDetailDto = {
    ...summary,
    archiveDir: record.archiveDir,
    metaPath: record.metaPath,
    folderId: record.folderId ?? null,
    uidValidity: record.uidValidity ?? null,
    uid: record.uid ?? null,
    receiptId: record.receiptId ?? null,
    hasRetryRequestId: Boolean(record.requestId),
    canRedispatch,
    isUncertain: record.status === 'uncertain',
    targetSnapshot
  }
  return enforceRecordDetailBudget(detail)
}

export function enforceRecordDetailBudget(
  detail: RecordDetailDto,
  maxBytes = Math.min(MAX_RECORD_DETAIL_BYTES, MAX_BROADCAST_BYTES)
): RecordDetailDto {
  if (serializedUtf8ByteLength(detail) <= maxBytes) return detail
  const trimmed: RecordDetailDto = {
    ...detail,
    targetSnapshot: detail.targetSnapshot
      ? detail.targetSnapshot.kind === 'local'
        ? detail.targetSnapshot
        : {
            ...detail.targetSnapshot,
            promptTemplate: truncateChars(detail.targetSnapshot.promptTemplate, 1024)
          }
      : null,
    errorSummary: detail.errorSummary ? truncateChars(detail.errorSummary, 160) : null,
    markAsReadErrorSummary: detail.markAsReadErrorSummary
      ? truncateChars(detail.markAsReadErrorSummary, 160)
      : null,
    receiptId: detail.receiptId ? truncateChars(detail.receiptId, 256) : null,
    truncatedByBudget: true
  }
  if (serializedUtf8ByteLength(trimmed) <= maxBytes) return trimmed

  const compact: RecordDetailDto = {
    ...trimmed,
    targetSnapshot: null,
    targetSummary: truncateChars(trimmed.targetSummary, 48),
    errorSummary: trimmed.errorSummary ? truncateChars(trimmed.errorSummary, 96) : null,
    markAsReadErrorSummary: null,
    receiptId: trimmed.receiptId ? truncateChars(trimmed.receiptId, 128) : null
  }
  if (serializedUtf8ByteLength(compact) <= maxBytes) return compact

  // Ultimate safeguard against corrupted/oversized storage fields (e.g. giant archiveDir/receiptId/ids).
  const hardBounded: RecordDetailDto = {
    ...compact,
    id: truncateChars(compact.id, 128),
    archiveId: truncateChars(compact.archiveId, 128),
    accountId: compact.accountId ? truncateChars(compact.accountId, 128) : null,
    folderId: compact.folderId ? truncateChars(compact.folderId, 128) : null,
    ruleId: truncateChars(compact.ruleId, 128),
    parentRecordId: compact.parentRecordId ? truncateChars(compact.parentRecordId, 128) : null,
    errorCode: compact.errorCode ? truncateChars(compact.errorCode, 64) : null,
    receiptId: null,
    archiveDir: truncateChars(compact.archiveDir, 256),
    metaPath: truncateChars(compact.metaPath, 256),
    targetSummary: truncateChars(compact.targetSummary, 32),
    errorSummary: null,
    truncatedByBudget: true
  }
  if (serializedUtf8ByteLength(hardBounded) <= maxBytes) return hardBounded

  return {
    ...hardBounded,
    archiveDir: '[truncated-by-budget]',
    metaPath: '[truncated-by-budget]',
    targetSummary: truncateChars(hardBounded.targetKind, 16),
    truncatedByBudget: true
  }
}

export function projectJobSnapshot(job: JobSnapshotDto): JobSnapshotDto {
  return {
    jobId: truncateChars(job.jobId, 128),
    kind: job.kind,
    accountId: truncateChars(job.accountId, 128),
    status: job.status,
    processedCount: job.processedCount,
    archivedCount: job.archivedCount,
    dispatchedCount: job.dispatchedCount,
    skippedDuplicateCount: job.skippedDuplicateCount,
    failedCount: job.failedCount,
    summary: truncateChars(job.summary, 160),
    errorSummary: job.errorSummary ? truncateChars(job.errorSummary, 160) : null,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt
  }
}

export function buildRouterSnapshot(input: {
  configRevision: number
  secretProtection: SecretProtectionStatus
  configuredAccountsCount: number
  enabledAccountsCount: number
  rulesCount: number
  archiveProfilesCount: number
  accountStatuses: readonly CoordinatorAccountStatus[]
  activeJobs: readonly JobSnapshotDto[]
  lastDiagnostic: ConnectionTestResult | null
  configWarning: string | null
  stopping: boolean
  nowIso: string
  maxBytes?: number
}): RouterSnapshot {
  const maxBytes = Math.min(input.maxBytes ?? MAX_SNAPSHOT_BYTES, MAX_BROADCAST_BYTES)
  const projectedAccounts = input.accountStatuses.map(projectAccountStatus)
  const errorAccountsCount = projectedAccounts.filter(
    (a) => a.enabled && (a.state === 'auth_failed' || a.state === 'reconnecting' || a.errorSummary !== null)
  ).length
  const workerState: RouterSnapshot['workerState'] = input.stopping
    ? 'stopping'
    : errorAccountsCount > 0 || input.configWarning !== null
      ? 'error'
      : input.enabledAccountsCount > 0
        ? 'running'
        : 'idle'

  const snapshot: RouterSnapshot = {
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    configRevision: input.configRevision,
    secretProtection: input.secretProtection,
    workerState,
    configuredAccountsCount: input.configuredAccountsCount,
    enabledAccountsCount: input.enabledAccountsCount,
    errorAccountsCount,
    rulesCount: input.rulesCount,
    archiveProfilesCount: input.archiveProfilesCount,
    accounts: projectedAccounts,
    activeJobs: input.activeJobs.slice(0, 10).map(projectJobSnapshot),
    lastDiagnostic: toDiagnosticSummaryDto(input.lastDiagnostic),
    configWarning: input.configWarning ? truncateChars(input.configWarning, 160) : null,
    updatedAt: input.nowIso
  }

  return enforceSnapshotBudget(snapshot, maxBytes)
}

export function enforceSnapshotBudget(
  snapshot: RouterSnapshot,
  maxBytes = Math.min(MAX_SNAPSHOT_BYTES, MAX_BROADCAST_BYTES)
): RouterSnapshot {
  if (serializedUtf8ByteLength(snapshot) <= maxBytes) return snapshot

  const trimmed: RouterSnapshot = {
    ...snapshot,
    accounts: snapshot.accounts.map((a) => ({
      ...a,
      label: truncateChars(a.label, 32),
      effectiveModeLabel: truncateChars(a.effectiveModeLabel, 40),
      errorSummary: a.errorSummary ? truncateChars(a.errorSummary, 48) : null
    })),
    activeJobs: snapshot.activeJobs.map((j) => ({
      ...j,
      summary: truncateChars(j.summary, 48),
      errorSummary: j.errorSummary ? truncateChars(j.errorSummary, 48) : null
    })),
    lastDiagnostic: snapshot.lastDiagnostic
      ? {
          ...snapshot.lastDiagnostic,
          recommendedModeReason: null,
          errorSummary: snapshot.lastDiagnostic.errorSummary
            ? truncateChars(snapshot.lastDiagnostic.errorSummary, 48)
            : null
        }
      : null,
    configWarning: snapshot.configWarning ? truncateChars(snapshot.configWarning, 64) : null,
    degraded: true
  }
  if (serializedUtf8ByteLength(trimmed) <= maxBytes) return trimmed

  while (trimmed.activeJobs.length > 0 && serializedUtf8ByteLength(trimmed) > maxBytes) {
    trimmed.activeJobs.pop()
  }
  if (serializedUtf8ByteLength(trimmed) <= maxBytes) return trimmed

  while (trimmed.accounts.length > 0 && serializedUtf8ByteLength(trimmed) > maxBytes) {
    trimmed.accounts.pop()
  }
  if (serializedUtf8ByteLength(trimmed) <= maxBytes) return trimmed

  return {
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    configRevision: snapshot.configRevision,
    secretProtection: snapshot.secretProtection,
    workerState: snapshot.workerState,
    configuredAccountsCount: snapshot.configuredAccountsCount,
    enabledAccountsCount: snapshot.enabledAccountsCount,
    errorAccountsCount: snapshot.errorAccountsCount,
    rulesCount: snapshot.rulesCount,
    archiveProfilesCount: snapshot.archiveProfilesCount,
    accounts: [],
    activeJobs: [],
    lastDiagnostic: null,
    configWarning: null,
    updatedAt: snapshot.updatedAt,
    degraded: true
  }
}

export function buildAccountPage(input: {
  accounts: readonly AccountConfig[]
  statuses: ReadonlyMap<string, CoordinatorAccountStatus>
  configRevision: number
  cursor?: string
  limit?: number
  maxBytes?: number
}): AccountPageDto {
  const maxBytes = Math.min(input.maxBytes ?? MAX_ACCOUNT_PAGE_BYTES, MAX_BROADCAST_BYTES)
  const offset = parseCursorOffset(input.cursor)
  const limit = clampPageLimit(input.limit)
  const slice = input.accounts.slice(offset, offset + limit)
  const projected = slice.map((acc) => projectAccountSummary(acc, input.statuses.get(acc.id) ?? null))
  return fitPagedPayload(
    projected,
    offset,
    input.accounts.length,
    maxBytes,
    (items, nextCursor, truncatedByBudget, skippedOversized) => ({
      items,
      total: input.accounts.length,
      nextCursor,
      configRevision: input.configRevision,
      ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
      ...(skippedOversized > 0 ? { skippedOversized } : {})
    }),
    (item) => ({
      ...item,
      id: truncateChars(item.id, 64),
      label: truncateChars(item.label, 32),
      folders: item.folders.slice(0, 8).map((f) => ({
        id: truncateChars(f.id, 32),
        name: truncateChars(f.name, 24),
        enabled: f.enabled
      })),
      runtime: item.runtime
        ? {
            ...item.runtime,
            accountId: truncateChars(item.runtime.accountId, 64),
            label: truncateChars(item.runtime.label, 32),
            effectiveModeLabel: truncateChars(item.runtime.effectiveModeLabel, 32),
            errorSummary: item.runtime.errorSummary
              ? truncateChars(item.runtime.errorSummary, 48)
              : null
          }
        : null
    })
  )
}

export function buildRulePage(input: {
  rules: readonly RoutingRule[]
  configRevision: number
  cursor?: string
  limit?: number
  maxBytes?: number
}): RulePageDto {
  const maxBytes = Math.min(input.maxBytes ?? MAX_RULE_PAGE_BYTES, MAX_BROADCAST_BYTES)
  const offset = parseCursorOffset(input.cursor)
  const limit = clampPageLimit(input.limit)
  const sorted = input.rules
    .map((rule, idx) => ({ rule, idx }))
    .sort((a, b) => a.rule.priority - b.rule.priority || a.idx - b.idx)
    .map((item) => item.rule)
  const slice = sorted.slice(offset, offset + limit).map(projectRuleDto)
  return fitPagedPayload(
    slice,
    offset,
    sorted.length,
    maxBytes,
    (items, nextCursor, truncatedByBudget, skippedOversized) => ({
      items,
      total: sorted.length,
      nextCursor,
      configRevision: input.configRevision,
      ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
      ...(skippedOversized > 0 ? { skippedOversized } : {})
    }),
    (item) => ({
      ...item,
      id: truncateChars(item.id, 64),
      name: truncateChars(item.name, 48),
      folderIds: item.folderIds.slice(0, 8).map((id) => truncateChars(id, 32)),
      allowedSenders: item.allowedSenders.slice(0, 8).map((s) => truncateChars(s, 64)),
      blockedSenders: item.blockedSenders.slice(0, 8).map((s) => truncateChars(s, 64)),
      conditions: item.conditions.slice(0, 4).map((c) =>
        c.field === 'attachmentExtension'
          ? { field: c.field, operator: c.operator, values: c.values.slice(0, 8).map((v) => truncateChars(v, 16)) }
          : c.field === 'hasAttachment'
            ? c
            : { ...c, value: truncateChars(c.value, 64) }
      ),
      target:
        item.target.kind === 'local'
          ? item.target
          : { ...item.target, promptTemplate: truncateChars(item.target.promptTemplate, 512) }
    })
  )
}

export function buildArchiveProfileList(input: {
  profiles: readonly ArchiveProfile[]
  configRevision: number
  maxBytes?: number
}): ArchiveProfileListDto {
  const maxBytes = Math.min(input.maxBytes ?? MAX_RULE_PAGE_BYTES, MAX_BROADCAST_BYTES)
  const items = input.profiles.map(projectArchiveProfileDto)
  const full: ArchiveProfileListDto = { items, configRevision: input.configRevision }
  if (serializedUtf8ByteLength(full) <= maxBytes) return full
  const next = [...items]
  while (next.length > 0 && serializedUtf8ByteLength({ items: next, configRevision: input.configRevision, truncatedByBudget: true }) > maxBytes) {
    next.pop()
  }
  return {
    items: next,
    configRevision: input.configRevision,
    truncatedByBudget: true
  }
}

export function buildRecordPage(input: {
  records: readonly DispatchRecord[]
  offset: number
  total: number
  maxBytes?: number
}): RecordPageDto {
  const maxBytes = Math.min(input.maxBytes ?? MAX_RECORD_PAGE_BYTES, MAX_BROADCAST_BYTES)
  const projected = input.records.map(projectRecordSummary)
  return fitPagedPayload(
    projected,
    input.offset,
    input.total,
    maxBytes,
    (items, nextCursor, truncatedByBudget, skippedOversized) => ({
      items,
      total: input.total,
      nextCursor,
      ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
      ...(skippedOversized > 0 ? { skippedOversized } : {})
    }),
    (item) => ({
      ...item,
      id: truncateChars(item.id, 64),
      archiveId: truncateChars(item.archiveId, 64),
      ruleId: truncateChars(item.ruleId, 64),
      accountId: item.accountId ? truncateChars(item.accountId, 64) : null,
      targetSummary: truncateChars(item.targetSummary, 40),
      errorSummary: item.errorSummary ? truncateChars(item.errorSummary, 48) : null,
      markAsReadErrorSummary: item.markAsReadErrorSummary
        ? truncateChars(item.markAsReadErrorSummary, 48)
        : null
    })
  )
}

function fitPagedPayload<T, P>(
  initialItems: readonly T[],
  offset: number,
  total: number,
  maxBytes: number,
  wrap: (
    items: T[],
    nextCursor: string | null,
    truncatedByBudget: boolean,
    skippedOversized: number
  ) => P,
  compact: (item: T) => T
): P {
  const defaultNextCursor = offset + initialItems.length < total ? String(offset + initialItems.length) : null
  const candidate = wrap([...initialItems], defaultNextCursor, false, 0)
  if (serializedUtf8ByteLength(candidate) <= maxBytes) return candidate

  const compacted = initialItems.map(compact)
  const compactedPayload = wrap(compacted, defaultNextCursor, true, 0)
  if (serializedUtf8ByteLength(compactedPayload) <= maxBytes) return compactedPayload

  const kept = [...compacted]
  while (kept.length > 0) {
    kept.pop()
    const nextCursor = offset + kept.length < total ? String(offset + kept.length) : null
    const shrunk = wrap(kept, nextCursor, true, 0)
    if (kept.length > 0 && serializedUtf8ByteLength(shrunk) <= maxBytes) return shrunk
  }
  // Never emit nextCursor === String(offset) when items were present (prevents infinite pagination loops).
  if (initialItems.length > 0) {
    const advanceCursor = offset + 1 < total ? String(offset + 1) : null
    return wrap([], advanceCursor, true, 1)
  }
  return wrap([], null, true, 0)
}

function clampStringsRecursive(value: unknown, maxLen: number): unknown {
  if (typeof value === 'string') return truncateChars(value, maxLen)
  if (Array.isArray(value)) return value.map((item) => clampStringsRecursive(item, maxLen))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = clampStringsRecursive(v, maxLen)
    }
    return out
  }
  return value
}

export function enforceBroadcastBudget<T extends object>(
  payload: T,
  minimalFallback: T,
  maxBytes = MAX_BROADCAST_BYTES
): T {
  if (serializedUtf8ByteLength(payload) <= maxBytes) return payload
  if (serializedUtf8ByteLength(minimalFallback) <= maxBytes) return minimalFallback

  // Progressively clamp string fields so the returned fallback NEVER exceeds maxBytes.
  for (const maxLen of [128, 64, 32, 16, 8]) {
    const clamped = clampStringsRecursive(minimalFallback, maxLen) as T
    if (serializedUtf8ByteLength(clamped) <= maxBytes) return clamped
  }
  return { degraded: true } as T
}

export function fitBotListBudget(
  bots: readonly { id: string; name: string; paused: boolean; linked: boolean }[],
  errorSummary: string | null,
  maxBytes = MAX_BROADCAST_BYTES
): {
  bots: Array<{ id: string; name: string; paused: boolean; linked: boolean }>
  errorSummary: string | null
} {
  const normalized = bots.map((b) => ({
    id: truncateChars(b.id, 128),
    name: truncateChars(b.name, 128),
    paused: Boolean(b.paused),
    linked: Boolean(b.linked)
  }))
  const full = { bots: normalized, errorSummary: errorSummary ? truncateChars(errorSummary, 160) : null }
  if (serializedUtf8ByteLength(full) <= maxBytes) return full

  const kept = [...normalized]
  const notice = 'Bot 列表超出大小预算，仅展示部分结果。'
  while (kept.length > 0) {
    kept.pop()
    const candidate = { bots: kept, errorSummary: notice }
    if (serializedUtf8ByteLength(candidate) <= maxBytes) return candidate
  }
  return { bots: [], errorSummary: notice }
}

export function fitChatListBudget(
  chats: readonly { id: string; title: string; home: boolean; self: boolean }[],
  errorSummary: string | null,
  maxBytes = MAX_BROADCAST_BYTES
): {
  chats: Array<{ id: string; title: string; home: boolean; self: boolean }>
  errorSummary: string | null
} {
  const normalized = chats.map((c) => ({
    id: truncateChars(c.id, 128),
    title: truncateChars(c.title, 160),
    home: Boolean(c.home),
    self: Boolean(c.self)
  }))
  const full = { chats: normalized, errorSummary: errorSummary ? truncateChars(errorSummary, 160) : null }
  if (serializedUtf8ByteLength(full) <= maxBytes) return full

  const kept = [...normalized]
  const notice = '会话列表超出大小预算，仅展示部分结果。'
  while (kept.length > 0) {
    kept.pop()
    const candidate = { chats: kept, errorSummary: notice }
    if (serializedUtf8ByteLength(candidate) <= maxBytes) return candidate
  }
  return { chats: [], errorSummary: notice }
}

export function buildStatusBarPayload(snapshot: RouterSnapshot): {
  id: 'imap-status'
  text: string
  icon: 'activity'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  const enabled = snapshot.accounts.filter((a) => a.enabled)
  let text = 'IMAP · 未配置'
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'

  if (snapshot.configWarning || snapshot.errorAccountsCount > 0) {
    const count = Math.max(1, snapshot.errorAccountsCount)
    text = `IMAP · ${count} 个异常`
    tone = snapshot.accounts.some((a) => a.state === 'auth_failed') ? 'danger' : 'warning'
  } else if (enabled.length === 0) {
    text = 'IMAP · 未配置'
    tone = 'neutral'
  } else if (enabled.every((a) => a.effectiveMode === 'manual')) {
    text = 'IMAP · 手动'
    tone = 'neutral'
  } else if (enabled.length === 1) {
    if (enabled[0].effectiveMode === 'idle') {
      text = 'IMAP · 实时'
      tone = 'success'
    } else if (enabled[0].effectiveModeReason === 'detecting') {
      text = 'IMAP · 检测中'
      tone = 'accent'
    } else {
      text = 'IMAP · 轮询'
      tone = 'accent'
    }
  } else {
    text = `IMAP · ${enabled.length} 个账号`
    tone = 'success'
  }

  const idleCount = enabled.filter((a) => a.effectiveMode === 'idle').length
  const pollCount = enabled.filter((a) => a.effectiveMode === 'poll').length
  const manualCount = enabled.filter((a) => a.effectiveMode === 'manual').length
  const tooltipParts = [
    `IMAP Router v${PLUGIN_VERSION}`,
    `启用 ${enabled.length} 个账号（实时 ${idleCount} / 轮询 ${pollCount} / 手动 ${manualCount}）`
  ]
  if (snapshot.errorAccountsCount > 0) {
    tooltipParts.push(`异常 ${snapshot.errorAccountsCount} 个`)
  }
  if (snapshot.secretProtection === 'unavailable') {
    tooltipParts.push('系统钥匙串不可用')
  }
  if (snapshot.configWarning) {
    tooltipParts.push('配置需检查')
  }

  return {
    id: 'imap-status',
    text: truncateChars(text, 64),
    icon: 'activity',
    tone,
    tooltip: truncateChars(tooltipParts.join(' · '), 256)
  }
}
