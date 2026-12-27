// 4-tab Simplified Chinese management panel using Orca Catalog 2+ components (>=1.4.248).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  EmptyState,
  Field,
  Heading,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { PROVIDER_PRESET_LIST, PROVIDER_PRESETS } from './mail/providers.ts'
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_POLL_INTERVAL_MINUTES,
  DEFAULT_PROMPT_TEMPLATE,
  DEFAULT_SUBDIRECTORY_TEMPLATE,
  PLUGIN_VERSION,
  type AccountEditDto,
  type AccountPageDto,
  type AccountSummaryDto,
  type ArchiveProfileDto,
  type BotChatMode,
  type BotOption,
  type ChatOption,
  type ConnectionTestResult,
  type DispatchStatus,
  type FolderConfig,
  type JobSnapshotDto,
  type MatchCondition,
  type Phase2DispatchTarget,
  type ProviderPresetId,
  type ProxyProtocol,
  type RecordDetailDto,
  type RecordPageDto,
  type RouterSnapshot,
  type RuleDto,
  type RulePageDto,
  type SecretProtectionStatus,
  type SyncMode,
  type TlsMode
} from './types.ts'

type TabId = 'overview' | 'accounts' | 'rules' | 'records'

type NoticeState = {
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  title: string
  message: string
}

type AccountDraft = {
  isNew: boolean
  expectedRevision: number
  conflictRevision: number | null
  id: string
  label: string
  enabled: boolean
  preset: ProviderPresetId
  host: string
  port: string
  tlsMode: TlsMode
  username: string
  sendImapId: boolean
  syncMode: SyncMode
  pollIntervalMinutes: string
  folders: FolderConfig[]
  newFolderName: string
  proxyEnabled: boolean
  proxyProtocol: ProxyProtocol
  proxyHost: string
  proxyPort: string
  clearProxyAuth: boolean
  hasPassword: boolean
  hasProxyAuth: boolean
  originalIdentityKey: string
  originalProxyKey: string
}

type AccountSecretsMemory = {
  password: string
  proxyUsername: string
  proxyPassword: string
}

type RuleConditionDraft = {
  key: string
  kind:
    | 'subject_contains'
    | 'subject_regex'
    | 'body_contains'
    | 'body_regex'
    | 'attachmentName_contains'
    | 'attachmentName_regex'
    | 'attachmentExtension'
    | 'hasAttachment'
  value: string
  boolValue: boolean
}

type RuleDraft = {
  isNew: boolean
  expectedRevision: number
  conflictRevision: number | null
  id: string
  name: string
  enabled: boolean
  priority: string
  accountId: string
  folderIdsText: string
  allowedSendersText: string
  blockedSendersText: string
  matchMode: 'all' | 'any'
  conditions: RuleConditionDraft[]
  archiveProfileId: string
  markAsRead: boolean
  targetId: string
  targetKind: 'local' | 'bot' | 'session'
  localNotify: boolean
  botName: string
  botChatMode: BotChatMode
  botChatId: string
  sessionId: string
  promptTemplate: string
}

type ArchiveDraft = {
  isNew: boolean
  expectedRevision: number
  conflictRevision: number | null
  id: string
  name: string
  rootDirectory: string
  subdirectoryTemplate: string
  extractLinks: boolean
  saveInlineParts: boolean
  maxMessageMiB: string
}

type PendingEmptyRuleConfirmation = {
  expectedRevision: number
  digest: string
  message: string
  rulePayload: {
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
    target: Phase2DispatchTarget
  }
}

type PendingDeleteAccount = {
  accountId: string
  label: string
  removeLinkedRules: boolean
}

type PendingDeleteArchive = {
  profileId: string
  name: string
}

type PendingUncertainRedispatch = {
  recordId: string
}

type BackfillDraft = {
  accountId: string
  folderId: string
  dateSince: string
  dateUntil: string
  targetRuleId: string
}

type DiagnosticDraft = {
  preset: ProviderPresetId
  host: string
  port: string
  tlsMode: TlsMode
  folder: string
  username: string
  proxyUrl: string
  dateSince: string
  dateUntil: string
  sendImapId: boolean
}

type DiagnosticSecretMemory = {
  password: string
}

// Isolated atoms: background snapshots never overwrite editing drafts; secrets stay strictly in memory.
const snapshotAtom = atom<RouterSnapshot | null>(null)
const selectedTabAtom = atom<TabId>('overview')
const accountPageAtom = atom<AccountPageDto | null>(null)
const accountDraftAtom = atom<AccountDraft | null>(null)
const accountSecretAtom = atom<AccountSecretsMemory>({
  password: '',
  proxyUsername: '',
  proxyPassword: ''
})
const rulePageAtom = atom<RulePageDto | null>(null)
const ruleDraftAtom = atom<RuleDraft | null>(null)
const archiveProfilesAtom = atom<ArchiveProfileDto[]>([])
const archiveProfilesRevisionAtom = atom<number>(0)
const archiveDraftAtom = atom<ArchiveDraft | null>(null)
const recordPageAtom = atom<RecordPageDto | null>(null)
const recordFilterStatusAtom = atom<string>('__all__')
const recordFilterAccountAtom = atom<string>('')
const recordFilterRuleAtom = atom<string>('')
const selectedRecordDetailAtom = atom<RecordDetailDto | null>(null)

// Split confirmation atoms so distinct confirmations never overwrite each other.
const pendingEmptyRuleAtom = atom<PendingEmptyRuleConfirmation | null>(null)
const pendingDeleteAccountAtom = atom<PendingDeleteAccount | null>(null)
const pendingDeleteArchiveAtom = atom<PendingDeleteArchive | null>(null)
const pendingUncertainRedispatchAtom = atom<PendingUncertainRedispatch | null>(null)

const jobsAtom = atom<JobSnapshotDto[]>([])
const botOptionsAtom = atom<BotOption[]>([])
const chatOptionsAtom = atom<ChatOption[]>([])
const lastDiagnosticDetailAtom = atom<ConnectionTestResult | null>(null)
const diagnosticDraftAtom = atom<DiagnosticDraft>({
  preset: '163',
  host: PROVIDER_PRESETS['163'].host,
  port: String(PROVIDER_PRESETS['163'].port),
  tlsMode: PROVIDER_PRESETS['163'].tlsMode,
  folder: 'INBOX',
  username: '',
  proxyUrl: '',
  dateSince: '',
  dateUntil: '',
  sendImapId: PROVIDER_PRESETS['163'].sendImapId
})
const diagnosticSecretAtom = atom<DiagnosticSecretMemory>({ password: '' })
const backfillDraftAtom = atom<BackfillDraft>({
  accountId: '',
  folderId: '',
  dateSince: '',
  dateUntil: '',
  targetRuleId: ''
})
const clipboardFallbackPathAtom = atom<string | null>(null)
const noticeAtom = atom<NoticeState | null>(null)
const busyActionAtom = atom<string | null>(null)
const redispatchingIdsAtom = atom<Record<string, true>>({})

// Monotonic request counters to prevent stale async responses from overwriting newer state.
let snapshotEventVersion = 0
let accountListReqSeq = 0
let accountEditReqSeq = 0
let ruleListReqSeq = 0
let archiveListReqSeq = 0
let recordListReqSeq = 0
let recordDetailReqSeq = 0
let botListReqSeq = 0
let chatListReqSeq = 0
let diagReqSeq = 0
let localSeq = 0
const trackedJobIds = new Set<string>()
const BACKFILL_RULE_ALL_OPTION = 'all'
const MAX_BACKFILL_PAGINATION_PAGES = 20

function encodeBackfillRuleOption(ruleId: string): string {
  return ruleId ? `rule:${ruleId}` : BACKFILL_RULE_ALL_OPTION
}

function decodeBackfillRuleOption(optionValue: string): string {
  if (optionValue === BACKFILL_RULE_ALL_OPTION) return ''
  if (optionValue.startsWith('rule:')) return optionValue.slice('rule:'.length)
  return ''
}

type BackfillSelectionState = {
  accountId: string
  account: AccountSummaryDto | null
  accountStatus: 'empty' | 'resolved' | 'unloaded' | 'missing'
  folderId: string
  folderStatus: 'empty' | 'resolved' | 'missing'
  targetRuleId: string
  ruleStatus: 'all' | 'resolved' | 'unloaded' | 'missing' | 'wrong_account' | 'wrong_folder'
  accountOptions: Array<{ value: string; label: string }>
  folderOptions: Array<{ value: string; label: string }>
  ruleOptions: Array<{ value: string; label: string }>
  selectedRuleOptionValue: string
  blockingMessage: string | null
}

function resolveBackfillSelection(params: {
  draft: BackfillDraft
  accountPage: AccountPageDto | null
  rulePage: RulePageDto | null
}): BackfillSelectionState {
  const { draft, accountPage, rulePage } = params
  const accounts = accountPage?.items ?? []
  const accountsComplete = accountPage !== null && accountPage.nextCursor === null
  const rules = rulePage?.items ?? []
  const rulesComplete = rulePage !== null && rulePage.nextCursor === null

  const accountOptions = accounts.map((acc) => ({
    value: acc.id,
    label: acc.enabled ? acc.label : `${acc.label}（已停用）`
  }))

  let accountId = draft.accountId.trim()
  let account: AccountSummaryDto | null = null
  let accountStatus: BackfillSelectionState['accountStatus'] = 'empty'

  if (!accountId) {
    account = accounts.find((a) => a.enabled) ?? accounts[0] ?? null
    if (account) {
      accountId = account.id
      accountStatus = 'resolved'
    } else {
      accountStatus = 'empty'
    }
  } else {
    account = accounts.find((a) => a.id === accountId) ?? null
    if (account) {
      accountStatus = 'resolved'
    } else {
      accountStatus = accountsComplete ? 'missing' : 'unloaded'
    }
  }

  const folderOptions = (account?.folders ?? []).map((f) => ({
    value: f.id,
    label: f.enabled ? f.name : `${f.name}（已停用）`
  }))

  let folderId = draft.folderId.trim()
  let folderStatus: BackfillSelectionState['folderStatus'] = 'empty'
  if (accountStatus === 'resolved' && account) {
    if (!folderId) {
      folderId = account.folders.find((f) => f.enabled)?.id ?? account.folders[0]?.id ?? ''
      folderStatus = folderId ? 'resolved' : 'empty'
    } else if (account.folders.some((f) => f.id === folderId)) {
      folderStatus = 'resolved'
    } else {
      folderStatus = 'missing'
    }
  } else if (folderId) {
    folderStatus = 'empty'
  }

  const applicableRules =
    accountStatus === 'resolved' && account
      ? rules.filter(
          (r) =>
            r.accountId === account.id &&
            (r.folderIds.length === 0 || !folderId || r.folderIds.includes(folderId))
        )
      : []

  const ruleOptions = [
    { value: BACKFILL_RULE_ALL_OPTION, label: '不限定规则（按全量优先级）' },
    ...applicableRules.map((r) => ({
      value: encodeBackfillRuleOption(r.id),
      label: `#${r.priority} · ${r.name}${r.enabled ? '' : '（已停用）'}`
    }))
  ]

  const targetRuleId = draft.targetRuleId.trim()
  let ruleStatus: BackfillSelectionState['ruleStatus'] = 'all'
  let selectedRuleOptionValue = BACKFILL_RULE_ALL_OPTION

  if (targetRuleId) {
    const matchedRule = rules.find((r) => r.id === targetRuleId)
    if (!matchedRule) {
      ruleStatus = rulesComplete ? 'missing' : 'unloaded'
      selectedRuleOptionValue = ''
    } else if (accountStatus === 'resolved' && account && matchedRule.accountId !== account.id) {
      ruleStatus = 'wrong_account'
      selectedRuleOptionValue = ''
    } else if (
      accountStatus === 'resolved' &&
      matchedRule.folderIds.length > 0 &&
      folderId &&
      !matchedRule.folderIds.includes(folderId)
    ) {
      ruleStatus = 'wrong_folder'
      selectedRuleOptionValue = ''
    } else {
      ruleStatus = 'resolved'
      selectedRuleOptionValue = encodeBackfillRuleOption(targetRuleId)
    }
  }

  let blockingMessage: string | null = null
  if (accountStatus === 'unloaded') {
    blockingMessage = '已选补扫账号尚未出现在当前分页中，请先点击「加载更多账号」后再提交，避免误操作其他账号。'
  } else if (accountStatus === 'missing') {
    blockingMessage = '已选补扫账号不存在或已被删除，请重新选择账号。'
  } else if (folderStatus === 'missing') {
    blockingMessage = '已选补扫文件夹在当前账号中不存在，请重新选择文件夹。'
  } else if (ruleStatus === 'unloaded') {
    blockingMessage = '已选限定规则尚未出现在当前分页中，请先点击「加载更多规则」或显式改为「不限定规则」。'
  } else if (ruleStatus === 'missing') {
    blockingMessage = '已选限定规则已不存在，请重新选择规则或显式改为「不限定规则」。'
  } else if (ruleStatus === 'wrong_account') {
    blockingMessage = '已选限定规则不属于当前补扫账号，请重新选择规则或显式改为「不限定规则」。'
  } else if (ruleStatus === 'wrong_folder') {
    blockingMessage = '已选限定规则不适用于当前补扫文件夹，请更换文件夹或重新选择规则。'
  }

  return {
    accountId,
    account,
    accountStatus,
    folderId,
    folderStatus,
    targetRuleId,
    ruleStatus,
    accountOptions,
    folderOptions,
    ruleOptions,
    selectedRuleOptionValue,
    blockingMessage
  }
}

function nextLocalId(prefix: string): string {
  localSeq += 1
  return `${prefix}-${Date.now().toString(36)}-${localSeq}`
}

const PRESET_OPTIONS = PROVIDER_PRESET_LIST.map((preset) => ({
  value: preset.id,
  label: preset.label
}))

const TLS_OPTIONS = [
  { value: 'tls', label: 'SSL/TLS（推荐 993）' },
  { value: 'starttls', label: 'STARTTLS（推荐 143）' }
]

const SYNC_MODE_OPTIONS = [
  { value: 'auto', label: '自动（支持 IDLE 且单文件夹时实时推送）' },
  { value: 'poll', label: '仅定时轮询' },
  { value: 'manual', label: '仅手动检查（不自动后台拉取）' }
]

const PROXY_PROTOCOL_OPTIONS = [
  { value: 'http', label: 'HTTP CONNECT' },
  { value: 'https', label: 'HTTPS CONNECT' },
  { value: 'socks5', label: 'SOCKS5' }
]

const RECORD_STATUS_FILTER_OPTIONS = [
  { value: '__all__', label: '全部状态' },
  { value: 'accepted', label: '已接受（accepted）' },
  { value: 'failed', label: '失败（failed）' },
  { value: 'uncertain', label: '不确定（uncertain）' },
  { value: 'skipped', label: '已跳过（skipped）' },
  { value: 'pending', label: '待派发（pending）' },
  { value: 'sending', label: '派发中（sending）' }
]

const CONDITION_KIND_OPTIONS = [
  { value: 'subject_contains', label: '主题包含' },
  { value: 'subject_regex', label: '主题正则（安全子集）' },
  { value: 'body_contains', label: '正文包含' },
  { value: 'body_regex', label: '正文正则（安全子集）' },
  { value: 'attachmentName_contains', label: '附件名包含' },
  { value: 'attachmentName_regex', label: '附件名正则（安全子集）' },
  { value: 'attachmentExtension', label: '附件扩展名列表（逗号分隔）' },
  { value: 'hasAttachment', label: '是否包含附件' }
]

const TERMINAL_JOB_STATUSES = new Set<JobSnapshotDto['status']>([
  'completed',
  'incomplete',
  'failed',
  'aborted'
])

function isTerminalJobStatus(status: JobSnapshotDto['status']): boolean {
  return TERMINAL_JOB_STATUSES.has(status)
}

function choosePreferredJob(a: JobSnapshotDto, b: JobSnapshotDto): JobSnapshotDto {
  const aTerm = isTerminalJobStatus(a.status)
  const bTerm = isTerminalJobStatus(b.status)
  if (aTerm && !bTerm) return a
  if (bTerm && !aTerm) return b
  const aTime = Date.parse(a.updatedAt) || 0
  const bTime = Date.parse(b.updatedAt) || 0
  return bTime >= aTime ? b : a
}

function mergeJobsList(
  existing: readonly JobSnapshotDto[],
  incoming: readonly JobSnapshotDto[]
): JobSnapshotDto[] {
  const byId = new Map<string, JobSnapshotDto>()
  for (const job of existing) {
    byId.set(job.jobId, job)
  }
  for (const job of incoming) {
    const prev = byId.get(job.jobId)
    byId.set(job.jobId, prev ? choosePreferredJob(prev, job) : job)
  }
  return Array.from(byId.values())
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .slice(0, 20)
}

function protectionBadge(status: SecretProtectionStatus | null): {
  tone: 'neutral' | 'success' | 'warning'
  text: string
} {
  if (status === 'os-keyring') return { tone: 'success', text: '系统钥匙串可用' }
  if (status === 'unavailable') return { tone: 'warning', text: '安全存储不可用' }
  return { tone: 'neutral', text: '检测中' }
}

function accountStateBadge(state: string): {
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  label: string
} {
  switch (state) {
    case 'idling':
      return { tone: 'success', label: 'IDLE 实时中' }
    case 'polling':
    case 'ready':
      return { tone: 'accent', label: '运行中' }
    case 'connecting':
    case 'authenticating':
    case 'examining':
      return { tone: 'accent', label: '连接检测中' }
    case 'reconnecting':
      return { tone: 'warning', label: '退避重连中' }
    case 'auth_failed':
      return { tone: 'danger', label: '认证失败已熔断' }
    default:
      return { tone: 'neutral', label: '已停止' }
  }
}

function dispatchStatusBadge(status: DispatchStatus): {
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  label: string
} {
  switch (status) {
    case 'accepted':
      return { tone: 'success', label: '已接受' }
    case 'failed':
      return { tone: 'danger', label: '失败' }
    case 'uncertain':
      return { tone: 'warning', label: '不确定' }
    case 'sending':
      return { tone: 'accent', label: '派发中' }
    case 'pending':
      return { tone: 'neutral', label: '待派发' }
    case 'skipped':
      return { tone: 'neutral', label: '已跳过' }
  }
}

function markAsReadLabel(status: string): string {
  switch (status) {
    case 'marked':
      return '已标记已读'
    case 'failed':
      return '标记已读失败'
    case 'skipped':
      return '保持未读'
    default:
      return '未开启'
  }
}

function jobStatusBadge(status: JobSnapshotDto['status']): {
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  label: string
} {
  switch (status) {
    case 'completed':
      return { tone: 'success', label: '已完成' }
    case 'running':
      return { tone: 'accent', label: '执行中' }
    case 'queued':
      return { tone: 'neutral', label: '排队中' }
    case 'incomplete':
      return { tone: 'warning', label: '未完全完成' }
    case 'aborted':
      return { tone: 'neutral', label: '已取消' }
    case 'failed':
      return { tone: 'danger', label: '失败' }
  }
}

function identityKeyOf(d: {
  preset: string
  host: string
  port: string
  tlsMode: string
  username: string
}): string {
  return `${d.preset}|${d.host.trim().toLowerCase()}|${d.port.trim()}|${d.tlsMode}|${d.username}`
}

function proxyKeyOf(d: {
  proxyEnabled: boolean
  proxyProtocol: string
  proxyHost: string
  proxyPort: string
}): string {
  if (!d.proxyEnabled) return 'none'
  return `${d.proxyProtocol}|${d.proxyHost.trim().toLowerCase()}|${d.proxyPort.trim()}`
}

function clearAccountSecrets(): void {
  set(accountSecretAtom, { password: '', proxyUsername: '', proxyPassword: '' })
}

function clearDiagnosticSecrets(): void {
  set(diagnosticSecretAtom, { password: '' })
}

function applyIncomingJobs(incoming: readonly JobSnapshotDto[]): void {
  if (incoming.length === 0) return
  const merged = mergeJobsList(read(jobsAtom), incoming)
  set(jobsAtom, merged)
  const incomingIds = new Set(incoming.map((job) => job.jobId))
  for (const job of merged) {
    if (incomingIds.has(job.jobId)) {
      notifyTrackedJobTerminal(job)
    }
  }
}

function notifyTrackedJobTerminal(job: JobSnapshotDto): boolean {
  if (!isTerminalJobStatus(job.status)) return false
  if (!trackedJobIds.delete(job.jobId)) return false
  const kindLabel = job.kind === 'backfill' ? '区间补扫' : '立即检查'
  if (job.status === 'completed') {
    set(noticeAtom, {
      tone: 'success',
      title: `${kindLabel}已完成`,
      message: job.summary
    })
  } else if (job.status === 'incomplete') {
    set(noticeAtom, {
      tone: 'warning',
      title: `${kindLabel}未完全完成`,
      message: job.errorSummary ? `${job.summary} ${job.errorSummary}` : job.summary
    })
  } else if (job.status === 'failed') {
    set(noticeAtom, {
      tone: 'danger',
      title: `${kindLabel}失败`,
      message: job.errorSummary ?? job.summary
    })
  } else {
    set(noticeAtom, {
      tone: 'neutral',
      title: `${kindLabel}已取消`,
      message: job.summary
    })
  }
  return true
}

function syncBackfillDefaults(accounts: readonly AccountSummaryDto[]): void {
  if (accounts.length === 0) return
  const draft = read(backfillDraftAtom)
  // Never rewrite an explicit accountId or clear targetRuleId based on a partial page.
  if (!draft.accountId.trim()) {
    const preferredAccount = accounts.find((a) => a.enabled) ?? accounts[0]
    const preferredFolderId =
      preferredAccount.folders.find((f) => f.enabled)?.id ??
      preferredAccount.folders[0]?.id ??
      ''
    set(backfillDraftAtom, {
      ...draft,
      accountId: preferredAccount.id,
      folderId: preferredFolderId
    })
    return
  }
  if (!draft.folderId.trim()) {
    const matchedAccount = accounts.find((a) => a.id === draft.accountId.trim())
    if (!matchedAccount) return
    const preferredFolderId =
      matchedAccount.folders.find((f) => f.enabled)?.id ??
      matchedAccount.folders[0]?.id ??
      ''
    if (preferredFolderId) {
      set(backfillDraftAtom, {
        ...draft,
        folderId: preferredFolderId
      })
    }
  }
}

async function ensureAccountLoadedForBackfill(accountId: string): Promise<void> {
  if (!accountId.trim()) return
  for (let i = 0; i < MAX_BACKFILL_PAGINATION_PAGES; i += 1) {
    const currentPage = read(accountPageAtom)
    if (!currentPage) {
      await refreshAccounts(false)
      continue
    }
    const prevCursor = currentPage.nextCursor
    const prevCount = currentPage.items.length
    if (currentPage.items.some((a) => a.id === accountId) || !prevCursor) {
      return
    }
    await refreshAccounts(true)
    const afterPage = read(accountPageAtom)
    if (
      !afterPage ||
      afterPage.items.some((a) => a.id === accountId) ||
      !afterPage.nextCursor ||
      (afterPage.nextCursor === prevCursor && afterPage.items.length === prevCount)
    ) {
      return
    }
  }
}

function newAccountDraft(configRevision: number): AccountDraft {
  accountEditReqSeq += 1
  const preset = PROVIDER_PRESETS['163']
  clearAccountSecrets()
  return {
    isNew: true,
    expectedRevision: configRevision,
    conflictRevision: null,
    id: nextLocalId('acc'),
    label: '',
    enabled: true,
    preset: preset.id,
    host: preset.host,
    port: String(preset.port),
    tlsMode: preset.tlsMode,
    username: '',
    sendImapId: preset.sendImapId,
    syncMode: 'auto',
    pollIntervalMinutes: String(DEFAULT_POLL_INTERVAL_MINUTES),
    folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
    newFolderName: '',
    proxyEnabled: false,
    proxyProtocol: 'http',
    proxyHost: '',
    proxyPort: '8080',
    clearProxyAuth: false,
    hasPassword: false,
    hasProxyAuth: false,
    originalIdentityKey: '',
    originalProxyKey: 'none'
  }
}

function draftFromAccountEdit(dto: AccountEditDto, configRevision: number): AccountDraft {
  clearAccountSecrets()
  const draft: AccountDraft = {
    isNew: false,
    expectedRevision: configRevision,
    conflictRevision: null,
    id: dto.id,
    label: dto.label,
    enabled: dto.enabled,
    preset: dto.preset,
    host: dto.host,
    port: String(dto.port),
    tlsMode: dto.tlsMode,
    username: dto.username,
    sendImapId: dto.sendImapId,
    syncMode: dto.syncMode,
    pollIntervalMinutes: String(dto.pollIntervalMinutes),
    folders: dto.folders.map((f) => ({ ...f })),
    newFolderName: '',
    proxyEnabled: Boolean(dto.proxy),
    proxyProtocol: dto.proxy?.protocol ?? 'http',
    proxyHost: dto.proxy?.host ?? '',
    proxyPort: dto.proxy ? String(dto.proxy.port) : '8080',
    clearProxyAuth: false,
    hasPassword: dto.hasPassword,
    hasProxyAuth: dto.hasProxyAuth,
    originalIdentityKey: '',
    originalProxyKey: ''
  }
  draft.originalIdentityKey = identityKeyOf(draft)
  draft.originalProxyKey = proxyKeyOf(draft)
  return draft
}

function newRuleDraft(configRevision: number): RuleDraft {
  const accounts = read(accountPageAtom)?.items ?? []
  const profiles = read(archiveProfilesAtom)
  return {
    isNew: true,
    expectedRevision: configRevision,
    conflictRevision: null,
    id: nextLocalId('rule'),
    name: '',
    enabled: true,
    priority: '10',
    accountId: accounts[0]?.id ?? '',
    folderIdsText: '',
    allowedSendersText: '',
    blockedSendersText: '',
    matchMode: 'all',
    conditions: [],
    archiveProfileId: profiles[0]?.id ?? '',
    markAsRead: false,
    targetId: nextLocalId('target'),
    targetKind: 'local',
    localNotify: true,
    botName: '',
    botChatMode: 'new',
    botChatId: '',
    sessionId: '',
    promptTemplate: DEFAULT_PROMPT_TEMPLATE
  }
}

function conditionToDraft(cond: MatchCondition): RuleConditionDraft {
  const key = nextLocalId('cond')
  if (cond.field === 'hasAttachment') {
    return { key, kind: 'hasAttachment', value: '', boolValue: cond.value }
  }
  if (cond.field === 'attachmentExtension') {
    return { key, kind: 'attachmentExtension', value: cond.values.join(', '), boolValue: true }
  }
  return {
    key,
    kind: `${cond.field}_${cond.operator}` as RuleConditionDraft['kind'],
    value: cond.value,
    boolValue: true
  }
}

function draftFromRule(rule: RuleDto, configRevision: number): RuleDraft {
  return {
    isNew: false,
    expectedRevision: configRevision,
    conflictRevision: null,
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    priority: String(rule.priority),
    accountId: rule.accountId,
    folderIdsText: rule.folderIds.join(', '),
    allowedSendersText: rule.allowedSenders.join('\n'),
    blockedSendersText: rule.blockedSenders.join('\n'),
    matchMode: rule.matchMode,
    conditions: rule.conditions.map(conditionToDraft),
    archiveProfileId: rule.archiveProfileId,
    markAsRead: rule.markAsRead,
    targetId: rule.target.id,
    targetKind: rule.target.kind,
    localNotify: rule.target.kind === 'local' ? rule.target.notify : true,
    botName: rule.target.kind === 'bot' ? rule.target.botName : '',
    botChatMode: rule.target.kind === 'bot' ? rule.target.chatMode : 'new',
    botChatId: rule.target.kind === 'bot' && rule.target.chatId ? rule.target.chatId : '',
    sessionId: rule.target.kind === 'session' ? rule.target.sessionId : '',
    promptTemplate:
      rule.target.kind === 'bot' || rule.target.kind === 'session'
        ? rule.target.promptTemplate
        : DEFAULT_PROMPT_TEMPLATE
  }
}

function newArchiveDraft(configRevision: number): ArchiveDraft {
  return {
    isNew: true,
    expectedRevision: configRevision,
    conflictRevision: null,
    id: nextLocalId('profile'),
    name: '',
    rootDirectory: '',
    subdirectoryTemplate: DEFAULT_SUBDIRECTORY_TEMPLATE,
    extractLinks: true,
    saveInlineParts: false,
    maxMessageMiB: String(Math.round(DEFAULT_MAX_MESSAGE_BYTES / (1024 * 1024)))
  }
}

function draftFromArchiveProfile(profile: ArchiveProfileDto, configRevision: number): ArchiveDraft {
  return {
    isNew: false,
    expectedRevision: configRevision,
    conflictRevision: null,
    id: profile.id,
    name: profile.name,
    rootDirectory: profile.rootDirectory,
    subdirectoryTemplate: profile.subdirectoryTemplate,
    extractLinks: profile.extractLinks,
    saveInlineParts: profile.saveInlineParts,
    maxMessageMiB: String(Math.max(1, Math.round(profile.maxMessageBytes / (1024 * 1024))))
  }
}

function parseListLines(text: string): string[] {
  return text
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function buildConditionsFromDraft(drafts: readonly RuleConditionDraft[]): MatchCondition[] | string {
  const out: MatchCondition[] = []
  for (const item of drafts) {
    if (item.kind === 'hasAttachment') {
      out.push({ field: 'hasAttachment', operator: 'equals', value: item.boolValue })
      continue
    }
    if (item.kind === 'attachmentExtension') {
      const values = item.value
        .split(/[\s,]+/)
        .map((v) => v.trim())
        .filter(Boolean)
      if (values.length === 0) return '附件扩展名条件不能为空。'
      out.push({ field: 'attachmentExtension', operator: 'in', values })
      continue
    }
    const val = item.value.trim()
    if (!val) return '存在空白的匹配条件内容，请填写或移除该条件。'
    const [field, operator] = item.kind.split('_') as [
      'subject' | 'body' | 'attachmentName',
      'contains' | 'regex'
    ]
    out.push({ field, operator, value: val })
  }
  return out
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function refreshAccounts(append = false): Promise<void> {
  accountListReqSeq += 1
  const seq = accountListReqSeq
  const prev = read(accountPageAtom)
  const cursor = append ? prev?.nextCursor ?? null : null
  const input: { cursor?: string; limit: number } = { limit: 25 }
  if (cursor) input.cursor = cursor
  try {
    const page = await plugin.request('router.listAccounts', input)
    if (seq !== accountListReqSeq) return
    if (append && prev) {
      const byId = new Map<string, AccountSummaryDto>()
      for (const item of prev.items) byId.set(item.id, item)
      for (const item of page.items) byId.set(item.id, item)
      const mergedItems = Array.from(byId.values())
      set(accountPageAtom, {
        ...page,
        items: mergedItems
      })
      syncBackfillDefaults(mergedItems)
    } else {
      set(accountPageAtom, page)
      syncBackfillDefaults(page.items)
    }
  } catch (err) {
    if (seq === accountListReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取账号列表失败',
        message: errorMessageOf(err)
      })
    }
  }
}

async function refreshRules(append = false): Promise<void> {
  ruleListReqSeq += 1
  const seq = ruleListReqSeq
  const prev = read(rulePageAtom)
  const cursor = append ? prev?.nextCursor ?? null : null
  const input: { cursor?: string; limit: number } = { limit: 25 }
  if (cursor) input.cursor = cursor
  try {
    const page = await plugin.request('router.listRules', input)
    if (seq !== ruleListReqSeq) return
    if (append && prev) {
      set(rulePageAtom, {
        ...page,
        items: [...prev.items, ...page.items]
      })
    } else {
      set(rulePageAtom, page)
    }
  } catch (err) {
    if (seq === ruleListReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取规则列表失败',
        message: errorMessageOf(err)
      })
    }
  }
}

async function refreshArchiveProfiles(): Promise<void> {
  archiveListReqSeq += 1
  const seq = archiveListReqSeq
  try {
    const res = await plugin.request('router.listArchiveProfiles')
    if (seq !== archiveListReqSeq) return
    set(archiveProfilesAtom, res.items)
    set(archiveProfilesRevisionAtom, res.configRevision)
  } catch (err) {
    if (seq === archiveListReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取归档策略失败',
        message: errorMessageOf(err)
      })
    }
  }
}

async function refreshRecords(append = false): Promise<void> {
  recordListReqSeq += 1
  const seq = recordListReqSeq
  const prev = read(recordPageAtom)
  const statusVal = read(recordFilterStatusAtom)
  const accountId = read(recordFilterAccountAtom).trim()
  const ruleId = read(recordFilterRuleAtom).trim()
  const cursor = append ? prev?.nextCursor ?? null : null
  const input: {
    accountId?: string
    ruleId?: string
    status?: DispatchStatus
    cursor?: string
    limit: number
  } = { limit: 25 }
  if (statusVal !== '__all__') input.status = statusVal as DispatchStatus
  if (accountId) input.accountId = accountId
  if (ruleId) input.ruleId = ruleId
  if (cursor) input.cursor = cursor
  try {
    const page = await plugin.request('router.listRecords', input)
    if (seq !== recordListReqSeq) return
    if (append && prev) {
      set(recordPageAtom, {
        ...page,
        items: [...prev.items, ...page.items]
      })
    } else {
      set(recordPageAtom, page)
    }
  } catch (err) {
    if (seq === recordListReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取处理记录失败',
        message: errorMessageOf(err)
      })
    }
  }
}

async function refreshProtection(): Promise<void> {
  if (read(busyActionAtom) === 'protection') return
  set(busyActionAtom, 'protection')
  const reqVer = snapshotEventVersion
  try {
    const res = await plugin.request('router.checkProtection')
    const current = read(snapshotAtom)
    if (current && reqVer === snapshotEventVersion) {
      set(snapshotAtom, { ...current, secretProtection: res.status })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '钥匙串检测失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function loadAccountForEdit(accountId: string): Promise<void> {
  // Always wipe in-memory secrets immediately and invalidate any older in-flight edit request.
  clearAccountSecrets()
  accountEditReqSeq += 1
  const seq = accountEditReqSeq
  set(busyActionAtom, 'load-account')
  try {
    const res = await plugin.request('router.getAccount', { accountId })
    if (seq !== accountEditReqSeq) return
    if (!res.account) {
      set(noticeAtom, { tone: 'warning', title: '未找到账号', message: '该账号可能已被删除。' })
      return
    }
    set(accountDraftAtom, draftFromAccountEdit(res.account, res.configRevision))
    set(noticeAtom, null)
  } catch (err) {
    if (seq === accountEditReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取账号编辑详情失败',
        message: errorMessageOf(err)
      })
    }
  } finally {
    if (seq === accountEditReqSeq) {
      set(busyActionAtom, null)
    }
  }
}

async function saveAccountDraft(overrideRevision?: number): Promise<void> {
  const draft = read(accountDraftAtom)
  if (!draft) return
  const expectedRevision = overrideRevision ?? draft.expectedRevision
  const secrets = read(accountSecretAtom)
  const portNum = Number(draft.port.trim())
  const pollNum = Number(draft.pollIntervalMinutes.trim())
  if (!draft.label.trim()) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写账号名称。' })
    return
  }
  if (!draft.host.trim() || !draft.username.trim()) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写 IMAP 服务器与登录用户名。' })
    return
  }
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '端口必须为 1–65535 的整数。' })
    return
  }
  if (!Number.isInteger(pollNum) || pollNum < 1 || pollNum > 1440) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '轮询间隔必须为 1–1440 分钟的整数。' })
    return
  }
  if (draft.folders.length === 0) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '至少需要保留一个监听文件夹。' })
    return
  }
  const identityChanged = !draft.isNew && identityKeyOf(draft) !== draft.originalIdentityKey
  if ((draft.isNew || identityChanged) && !secrets.password) {
    set(noticeAtom, {
      tone: 'warning',
      title: '需要输入授权码',
      message: draft.isNew
        ? '新建账号必须提供 IMAP 授权码。'
        : '检测到连接标识已变更，请重新输入授权码后再保存。'
    })
    return
  }

  let proxyPayload: { protocol: ProxyProtocol; host: string; port: number } | undefined
  if (draft.proxyEnabled) {
    const proxyPortNum = Number(draft.proxyPort.trim())
    if (!draft.proxyHost.trim() || !Number.isInteger(proxyPortNum) || proxyPortNum < 1 || proxyPortNum > 65535) {
      set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写有效的代理地址与端口。' })
      return
    }
    proxyPayload = {
      protocol: draft.proxyProtocol,
      host: draft.proxyHost.trim(),
      port: proxyPortNum
    }
  }

  const proxyAuthPayload =
    draft.proxyEnabled && secrets.proxyUsername.trim() && secrets.proxyPassword
      ? { username: secrets.proxyUsername.trim(), password: secrets.proxyPassword }
      : undefined

  // Clear in-memory secrets before sending the request.
  const passwordToSend = secrets.password || undefined
  clearAccountSecrets()
  set(busyActionAtom, 'save-account')
  try {
    const res = await plugin.request('router.saveAccount', {
      expectedRevision,
      account: {
        id: draft.id.trim(),
        label: draft.label.trim(),
        enabled: draft.enabled,
        preset: draft.preset,
        host: draft.host.trim(),
        port: portNum,
        tlsMode: draft.tlsMode,
        username: draft.username.trim(),
        sendImapId: draft.sendImapId,
        syncMode: draft.syncMode,
        pollIntervalMinutes: pollNum,
        folders: draft.folders,
        ...(proxyPayload ? { proxy: proxyPayload } : {})
      },
      ...(passwordToSend ? { password: passwordToSend } : {}),
      ...(proxyAuthPayload ? { proxyAuth: proxyAuthPayload } : {}),
      ...(draft.clearProxyAuth ? { clearProxyAuth: true } : {})
    })
    if (res.status === 'saved') {
      set(accountDraftAtom, null)
      set(noticeAtom, { tone: 'success', title: '账号已保存', message: '受影响的监听会话已按新配置同步。' })
      await refreshAccounts(false)
      return
    }
    if (res.status === 'conflict') {
      set(accountDraftAtom, { ...draft, conflictRevision: res.currentRevision })
      set(noticeAtom, {
        tone: 'warning',
        title: `配置版本冲突（当前 v${res.currentRevision}）`,
        message: '已保留你的编辑草稿。可点击「采用最新版本并重试提交」，若涉及新建或修改连接标识请先重新输入授权码。'
      })
      return
    }
    set(noticeAtom, {
      tone: 'danger',
      title: res.status === 'reauth_required' ? '需要重新授权' : '保存账号失败',
      message: res.message
    })
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '保存账号失败',
      message: errorMessageOf(err)
    })
  } finally {
    clearAccountSecrets()
    set(busyActionAtom, null)
  }
}

async function toggleAccountEnabled(account: AccountSummaryDto): Promise<void> {
  const revision = read(accountPageAtom)?.configRevision ?? read(snapshotAtom)?.configRevision ?? 0
  set(busyActionAtom, `toggle-${account.id}`)
  try {
    const res = await plugin.request('router.setAccountEnabled', {
      accountId: account.id,
      enabled: !account.enabled,
      expectedRevision: revision
    })
    if (res.status === 'ok') {
      set(noticeAtom, {
        tone: 'success',
        title: !account.enabled ? '已启用账号' : '已停用账号',
        message: `账号「${account.label}」状态已更新。`
      })
      await refreshAccounts(false)
    } else {
      set(noticeAtom, { tone: 'warning', title: '更新账号状态失败', message: res.message })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '更新账号状态失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function confirmDeleteAccount(): Promise<void> {
  const pending = read(pendingDeleteAccountAtom)
  if (!pending) return
  const revision = read(accountPageAtom)?.configRevision ?? read(snapshotAtom)?.configRevision ?? 0
  set(busyActionAtom, 'delete-account')
  try {
    const res = await plugin.request('router.deleteAccount', {
      accountId: pending.accountId,
      expectedRevision: revision,
      removeLinkedRules: pending.removeLinkedRules
    })
    set(pendingDeleteAccountAtom, null)
    if (res.status === 'ok') {
      set(noticeAtom, { tone: 'success', title: '账号已删除', message: '历史归档与派发记录已保留。' })
      await refreshAccounts(false)
      await refreshRules(false)
    } else {
      set(noticeAtom, { tone: 'warning', title: '删除账号失败', message: res.message })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '删除账号失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function triggerCheckNow(accountId: string): Promise<void> {
  set(busyActionAtom, `check-${accountId}`)
  try {
    const res = await plugin.request('router.checkNow', { accountId })
    trackedJobIds.add(res.jobId)
    const existing = read(jobsAtom).find((job) => job.jobId === res.jobId)
    if (existing && notifyTrackedJobTerminal(existing)) {
      return
    }
    set(noticeAtom, {
      tone: 'accent',
      title: '已提交立即检查',
      message: `后台任务 ${res.jobId} 已入队，关闭面板后仍会继续执行。`
    })
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '提交立即检查失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function submitBackfill(): Promise<void> {
  const rawDraft = read(backfillDraftAtom)
  const selection = resolveBackfillSelection({
    draft: rawDraft,
    accountPage: read(accountPageAtom),
    rulePage: read(rulePageAtom)
  })
  if (selection.blockingMessage) {
    set(noticeAtom, {
      tone: 'warning',
      title: '补扫选择待确认',
      message: selection.blockingMessage
    })
    return
  }
  if (
    !selection.accountId ||
    !selection.folderId ||
    !rawDraft.dateSince.trim() ||
    !rawDraft.dateUntil.trim()
  ) {
    set(noticeAtom, {
      tone: 'warning',
      title: '补扫参数不完整',
      message: '请选择账号、文件夹并填写起止日期（YYYY-MM-DD）。'
    })
    return
  }
  set(busyActionAtom, 'backfill')
  try {
    const res = await plugin.request('router.backfill', {
      accountId: selection.accountId,
      folderId: selection.folderId,
      dateSince: rawDraft.dateSince.trim(),
      dateUntil: rawDraft.dateUntil.trim(),
      ...(selection.targetRuleId ? { targetRuleId: selection.targetRuleId } : {})
    })
    trackedJobIds.add(res.jobId)
    const existing = read(jobsAtom).find((job) => job.jobId === res.jobId)
    if (existing && notifyTrackedJobTerminal(existing)) {
      return
    }
    set(noticeAtom, {
      tone: 'accent',
      title: '已提交区间补扫',
      message: `后台任务 ${res.jobId} 已入队（遵循去重，不改变日常增量水位）。`
    })
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '提交补扫失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function runSavedAccountDiagnostic(accountId: string): Promise<void> {
  diagReqSeq += 1
  const seq = diagReqSeq
  set(busyActionAtom, `diag-${accountId}`)
  try {
    const res = await plugin.request('router.testConnection', { accountId, previewLimit: 5 })
    if (seq !== diagReqSeq) return
    set(lastDiagnosticDetailAtom, res)
    set(noticeAtom, {
      tone: res.ok ? 'success' : 'danger',
      title: res.ok ? '只读诊断成功' : '只读诊断失败',
      message: res.ok
        ? `IDLE 支持：${res.idleSupported ? '是' : '否'}；耗时 ${res.latencyMs}ms。`
        : (res.error ?? '请检查账号连接配置或授权码。')
    })
  } catch (err) {
    if (seq === diagReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '诊断请求失败',
        message: errorMessageOf(err)
      })
    }
  } finally {
    set(busyActionAtom, null)
  }
}

async function runAdHocDiagnostic(): Promise<void> {
  const draft = read(diagnosticDraftAtom)
  const secret = read(diagnosticSecretAtom).password
  const portNum = Number(draft.port.trim())
  if (!draft.host.trim() || !draft.username.trim() || !secret) {
    set(noticeAtom, { tone: 'warning', title: '诊断参数不完整', message: '请填写服务器、用户名与授权码。' })
    return
  }
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    set(noticeAtom, { tone: 'warning', title: '端口无效', message: '端口必须为 1–65535 的整数。' })
    return
  }
  // Clear in-memory password and credential-bearing proxy URL before dispatching.
  clearDiagnosticSecrets()
  if (draft.proxyUrl.includes('@')) {
    set(diagnosticDraftAtom, { ...draft, proxyUrl: '' })
  }
  diagReqSeq += 1
  const seq = diagReqSeq
  set(busyActionAtom, 'diag-adhoc')
  try {
    const res = await plugin.request('router.testConnection', {
      preset: draft.preset,
      host: draft.host.trim(),
      port: portNum,
      tlsMode: draft.tlsMode,
      username: draft.username.trim(),
      password: secret,
      folder: draft.folder.trim() || 'INBOX',
      sendImapId: draft.sendImapId,
      previewLimit: 5,
      ...(draft.proxyUrl.trim() ? { proxyUrl: draft.proxyUrl.trim() } : {}),
      ...(draft.dateSince.trim() ? { dateSince: draft.dateSince.trim() } : {}),
      ...(draft.dateUntil.trim() ? { dateUntil: draft.dateUntil.trim() } : {})
    })
    if (seq !== diagReqSeq) return
    set(lastDiagnosticDetailAtom, res)
    set(noticeAtom, {
      tone: res.ok ? 'success' : 'danger',
      title: res.ok ? '只读诊断成功' : '只读诊断失败',
      message: res.ok
        ? `IDLE 支持：${res.idleSupported ? '是' : '否'}；未修改未读状态。`
        : (res.error ?? '请检查参数后重试。')
    })
  } catch (err) {
    if (seq === diagReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '诊断请求失败',
        message: errorMessageOf(err)
      })
    }
  } finally {
    clearDiagnosticSecrets()
    set(busyActionAtom, null)
  }
}

async function refreshBots(): Promise<void> {
  botListReqSeq += 1
  const seq = botListReqSeq
  set(busyActionAtom, 'bots')
  try {
    const res = await plugin.request('router.listBots')
    if (seq !== botListReqSeq) return
    set(botOptionsAtom, res.bots)
    if (res.errorSummary) {
      set(noticeAtom, { tone: 'warning', title: 'Bot 列表提示', message: res.errorSummary })
    }
  } catch (err) {
    if (seq === botListReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取 Bot 列表失败',
        message: errorMessageOf(err)
      })
    }
  } finally {
    if (seq === botListReqSeq) {
      set(busyActionAtom, null)
    }
  }
}

async function refreshBotChats(botName: string): Promise<void> {
  if (!botName.trim()) return
  chatListReqSeq += 1
  const seq = chatListReqSeq
  set(busyActionAtom, 'chats')
  try {
    const res = await plugin.request('router.listBotChats', { botName: botName.trim() })
    if (seq !== chatListReqSeq) return
    set(chatOptionsAtom, res.chats)
    if (res.errorSummary) {
      set(noticeAtom, { tone: 'warning', title: '会话列表提示', message: res.errorSummary })
    }
  } catch (err) {
    if (seq === chatListReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取会话列表失败',
        message: errorMessageOf(err)
      })
    }
  } finally {
    if (seq === chatListReqSeq) {
      set(busyActionAtom, null)
    }
  }
}

async function submitRuleDraft(
  confirmation?: {
    digest: string
    revision: number
    payload?: PendingEmptyRuleConfirmation['rulePayload']
  },
  overrideRevision?: number
): Promise<void> {
  const draft = read(ruleDraftAtom)
  let payload: PendingEmptyRuleConfirmation['rulePayload']
  let expectedRevision: number

  if (confirmation?.payload) {
    payload = confirmation.payload
    expectedRevision = confirmation.revision
  } else {
    if (!draft) return
    const priorityNum = Number(draft.priority.trim())
    if (!draft.name.trim()) {
      set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写规则名称。' })
      return
    }
    if (!Number.isInteger(priorityNum)) {
      set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '优先级必须为整数（数值越小越优先）。' })
      return
    }
    if (!draft.accountId.trim() || !draft.archiveProfileId.trim()) {
      set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请选择所属账号与归档策略。' })
      return
    }
    const builtConditions = buildConditionsFromDraft(draft.conditions)
    if (typeof builtConditions === 'string') {
      set(noticeAtom, { tone: 'danger', title: '校验未通过', message: builtConditions })
      return
    }

    let target: Phase2DispatchTarget
    if (draft.targetKind === 'local') {
      target = { id: draft.targetId, kind: 'local', notify: draft.localNotify }
    } else if (draft.targetKind === 'bot') {
      if (!draft.botName.trim()) {
        set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写或选择 Bot 名称。' })
        return
      }
      if (draft.botChatMode === 'existing' && !draft.botChatId.trim()) {
        set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '指定已有会话时必须填写 Chat ID。' })
        return
      }
      target = {
        id: draft.targetId,
        kind: 'bot',
        botName: draft.botName.trim(),
        chatMode: draft.botChatMode,
        ...(draft.botChatMode === 'existing' ? { chatId: draft.botChatId.trim() } : {}),
        promptTemplate: draft.promptTemplate
      }
    } else {
      if (!draft.sessionId.trim()) {
        set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写已有 Session ID。' })
        return
      }
      target = {
        id: draft.targetId,
        kind: 'session',
        sessionId: draft.sessionId.trim(),
        promptTemplate: draft.promptTemplate
      }
    }

    expectedRevision = overrideRevision ?? draft.expectedRevision
    payload = {
      id: draft.id.trim(),
      name: draft.name.trim(),
      enabled: draft.enabled,
      priority: priorityNum,
      accountId: draft.accountId.trim(),
      folderIds: parseListLines(draft.folderIdsText),
      allowedSenders: parseListLines(draft.allowedSendersText),
      blockedSenders: parseListLines(draft.blockedSendersText),
      matchMode: draft.matchMode,
      conditions: builtConditions,
      archiveProfileId: draft.archiveProfileId.trim(),
      markAsRead: draft.markAsRead,
      target
    }
  }

  set(busyActionAtom, 'save-rule')
  try {
    const res = await plugin.request('router.saveRule', {
      expectedRevision,
      rule: payload,
      ...(confirmation ? { emptyConditionConfirmation: { digest: confirmation.digest, revision: confirmation.revision } } : {})
    })
    if (res.status === 'confirmation_required') {
      set(pendingEmptyRuleAtom, {
        expectedRevision: res.revision,
        digest: res.digest,
        message: res.message,
        rulePayload: payload
      })
      return
    }
    set(pendingEmptyRuleAtom, null)
    if (res.status === 'saved') {
      set(ruleDraftAtom, null)
      set(noticeAtom, { tone: 'success', title: '规则已保存', message: `规则「${res.rule.name}」已生效。` })
      await refreshRules(false)
      return
    }
    if (res.status === 'conflict') {
      const currentDraft = read(ruleDraftAtom)
      if (currentDraft) {
        set(ruleDraftAtom, { ...currentDraft, conflictRevision: res.currentRevision })
      }
      set(noticeAtom, {
        tone: 'warning',
        title: `配置版本冲突（当前 v${res.currentRevision}）`,
        message: '已保留你的规则草稿。可点击「采用最新版本并重试提交」继续。'
      })
      return
    }
    set(noticeAtom, {
      tone: 'danger',
      title: '规则校验失败',
      message: res.errors.length > 0 ? `${res.message} ${res.errors[0]}` : res.message
    })
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '保存规则失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function moveRuleOrder(ruleId: string, direction: 'up' | 'down'): Promise<void> {
  const page = read(rulePageAtom)
  if (!page) return
  set(busyActionAtom, 'reorder-rules')
  try {
    const res = await plugin.request('router.moveRule', {
      expectedRevision: page.configRevision,
      ruleId,
      direction
    })
    if (res.status === 'ok') {
      await refreshRules(false)
    } else {
      set(noticeAtom, { tone: 'warning', title: '调整顺序失败', message: res.message })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '调整顺序失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function deleteRule(ruleId: string): Promise<void> {
  const revision = read(rulePageAtom)?.configRevision ?? read(snapshotAtom)?.configRevision ?? 0
  set(busyActionAtom, `delete-rule-${ruleId}`)
  try {
    const res = await plugin.request('router.deleteRule', {
      ruleId,
      expectedRevision: revision
    })
    if (res.status === 'ok') {
      set(noticeAtom, { tone: 'success', title: '规则已删除', message: '历史归档包与派发记录不受影响。' })
      await refreshRules(false)
    } else {
      set(noticeAtom, { tone: 'warning', title: '删除规则失败', message: res.message })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '删除规则失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function saveArchiveProfileDraft(overrideRevision?: number): Promise<void> {
  const draft = read(archiveDraftAtom)
  if (!draft) return
  const expectedRevision = overrideRevision ?? draft.expectedRevision
  const maxMiB = Number(draft.maxMessageMiB.trim())
  if (!draft.name.trim() || !draft.rootDirectory.trim()) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '请填写归档策略名称与本地根目录绝对路径。' })
    return
  }
  if (!Number.isFinite(maxMiB) || maxMiB < 1 || maxMiB > 512) {
    set(noticeAtom, { tone: 'danger', title: '校验未通过', message: '单封大小限制必须为 1–512 MiB。' })
    return
  }
  set(busyActionAtom, 'save-archive')
  try {
    const res = await plugin.request('router.saveArchiveProfile', {
      expectedRevision,
      profile: {
        id: draft.id.trim(),
        name: draft.name.trim(),
        rootDirectory: draft.rootDirectory.trim(),
        subdirectoryTemplate: draft.subdirectoryTemplate.trim() || DEFAULT_SUBDIRECTORY_TEMPLATE,
        extractLinks: draft.extractLinks,
        saveInlineParts: draft.saveInlineParts,
        maxMessageBytes: Math.round(maxMiB * 1024 * 1024)
      }
    })
    if (res.status === 'ok') {
      set(archiveDraftAtom, null)
      set(noticeAtom, { tone: 'success', title: '归档策略已保存', message: '可在路由规则中选择该策略。' })
      await refreshArchiveProfiles()
      return
    }
    if (res.status === 'conflict') {
      set(archiveDraftAtom, { ...draft, conflictRevision: res.currentRevision })
      set(noticeAtom, {
        tone: 'warning',
        title: `配置版本冲突（当前 v${res.currentRevision}）`,
        message: '已保留你的归档策略草稿，可点击「采用最新版本并重试提交」继续。'
      })
      return
    }
    set(noticeAtom, { tone: 'warning', title: '保存归档策略失败', message: res.message })
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '保存归档策略失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function confirmDeleteArchiveProfile(): Promise<void> {
  const pending = read(pendingDeleteArchiveAtom)
  if (!pending) return
  const revision = read(archiveProfilesRevisionAtom)
  set(busyActionAtom, 'delete-archive')
  try {
    const res = await plugin.request('router.deleteArchiveProfile', {
      profileId: pending.profileId,
      expectedRevision: revision
    })
    set(pendingDeleteArchiveAtom, null)
    if (res.status === 'ok') {
      set(noticeAtom, { tone: 'success', title: '归档策略已删除', message: '历史本地归档包不受影响。' })
      await refreshArchiveProfiles()
    } else {
      set(noticeAtom, {
        tone: res.status === 'in_use' ? 'warning' : 'danger',
        title: res.status === 'in_use' ? '归档策略正在使用中' : '删除归档策略失败',
        message: res.message
      })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '删除归档策略失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function openRecordDetail(recordId: string): Promise<void> {
  recordDetailReqSeq += 1
  const seq = recordDetailReqSeq
  set(clipboardFallbackPathAtom, null)
  try {
    const detail = await plugin.request('router.getRecord', { recordId })
    if (seq !== recordDetailReqSeq) return
    set(selectedRecordDetailAtom, detail)
  } catch (err) {
    if (seq === recordDetailReqSeq) {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取记录详情失败',
        message: errorMessageOf(err)
      })
    }
  }
}

async function copyRecordArchivePath(recordId: string): Promise<void> {
  set(busyActionAtom, `copy-${recordId}`)
  try {
    const res = await plugin.request('router.copyArchivePath', { recordId })
    if (res.copied) {
      set(clipboardFallbackPathAtom, null)
      set(noticeAtom, { tone: 'success', title: '已复制归档路径', message: '路径已写入系统剪贴板。' })
    } else if (res.path) {
      set(clipboardFallbackPathAtom, res.path)
      set(noticeAtom, {
        tone: 'warning',
        title: '无法自动写入剪贴板',
        message: '已展开只读路径输入框，请手动选择复制。'
      })
    } else {
      set(noticeAtom, { tone: 'danger', title: '复制失败', message: '未找到对应记录或路径。' })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '复制归档路径失败',
      message: errorMessageOf(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function triggerRedispatch(recordId: string, confirmUncertain = false): Promise<void> {
  const activeMap = read(redispatchingIdsAtom)
  if (activeMap[recordId]) return
  set(redispatchingIdsAtom, { ...activeMap, [recordId]: true })
  try {
    const res = await plugin.request('router.redispatch', { recordId, confirmUncertain })
    if (res.status === 'rejected') {
      if (res.reason === 'confirmation_required') {
        set(pendingUncertainRedispatchAtom, { recordId })
      } else {
        set(noticeAtom, { tone: 'warning', title: '未执行重新唤起', message: res.message })
      }
      return
    }
    if (read(pendingUncertainRedispatchAtom)?.recordId === recordId) {
      set(pendingUncertainRedispatchAtom, null)
    }
    set(noticeAtom, {
      tone: res.status === 'accepted' ? 'success' : res.status === 'uncertain' ? 'warning' : 'danger',
      title: `重新唤起结果：${dispatchStatusBadge(res.status).label}`,
      message: res.errorSummary ?? `已生成关联记录 ${res.recordId}（原归档与原记录未改动）。`
    })
    await refreshRecords(false)
    await openRecordDetail(res.recordId)
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      title: '重新唤起失败',
      message: errorMessageOf(err)
    })
  } finally {
    const nextMap = { ...read(redispatchingIdsAtom) }
    delete nextMap[recordId]
    set(redispatchingIdsAtom, nextMap)
  }
}

export function setup(ctx: PanelContext): void {
  snapshotEventVersion = 0
  accountListReqSeq = 0
  accountEditReqSeq = 0
  ruleListReqSeq = 0
  archiveListReqSeq = 0
  recordListReqSeq = 0
  recordDetailReqSeq = 0
  botListReqSeq = 0
  chatListReqSeq = 0
  diagReqSeq = 0
  trackedJobIds.clear()

  ctx.subscriptions.push(
    plugin.on('router.snapshotChanged', (next) => {
      snapshotEventVersion += 1
      set(snapshotAtom, next)
      if (next.activeJobs.length > 0) {
        applyIncomingJobs(next.activeJobs)
      }
    }),
    plugin.on('router.jobChanged', (job) => {
      applyIncomingJobs([job])
    }),
    plugin.on('router.recordsChanged', () => {
      if (read(selectedTabAtom) === 'records') {
        void refreshRecords(false)
      }
    })
  )

  const initialVer = snapshotEventVersion
  void plugin
    .request('router.getSnapshot')
    .then((next) => {
      if (initialVer === snapshotEventVersion) {
        set(snapshotAtom, next)
        applyIncomingJobs(next.activeJobs)
      }
    })
    .catch((err) => {
      set(noticeAtom, {
        tone: 'danger',
        title: '读取插件状态失败',
        message: errorMessageOf(err)
      })
    })
  void refreshAccounts(false)
  void refreshRules(false)
  void refreshArchiveProfiles()
  void refreshRecords(false)
}

function renderOverviewTab() {
  const snapshot = read(snapshotAtom)
  const jobs = read(jobsAtom)
  const diag = snapshot?.lastDiagnostic ?? null
  const diagDetail = read(lastDiagnosticDetailAtom)
  const busy = read(busyActionAtom)

  return (
    <Stack gap="md">
      {snapshot?.configWarning ? (
        <Callout tone="danger" title="配置校验告警">
          {snapshot.configWarning}
        </Callout>
      ) : null}

      <Card title="运行概览" description="关闭侧边栏后，启用且非手动模式的账号会在后台继续运行。">
        <KeyValue
          label="全局状态"
          items={[
            { label: '已配置账号', value: snapshot?.configuredAccountsCount ?? 0 },
            { label: '已启用账号', value: snapshot?.enabledAccountsCount ?? 0 },
            {
              label: '异常账号',
              value: snapshot?.errorAccountsCount ?? 0,
              tone: (snapshot?.errorAccountsCount ?? 0) > 0 ? 'danger' : 'success'
            },
            { label: '路由规则', value: snapshot?.rulesCount ?? 0 },
            { label: '归档策略', value: snapshot?.archiveProfilesCount ?? 0 },
            { label: '配置版本', value: `v${snapshot?.configRevision ?? 0}`, code: true }
          ]}
        />
      </Card>

      <Card title="账号监听状态">
        {snapshot && snapshot.accounts.length > 0 ? (
          <Stack gap="sm">
            {snapshot.accounts.map((acc) => {
              const stBadge = accountStateBadge(acc.state)
              return (
                <Card key={acc.accountId} title={acc.label} description={acc.effectiveModeLabel}>
                  <Stack gap="xs">
                    <Row gap="xs" wrap>
                      <Badge tone={acc.enabled ? stBadge.tone : 'neutral'}>
                        {acc.enabled ? stBadge.label : '已停用'}
                      </Badge>
                      <Badge tone="neutral">模式：{acc.effectiveMode}</Badge>
                      <Badge tone="neutral">监听文件夹：{acc.watchedFolderCount}</Badge>
                    </Row>
                    <Text size="xs" muted>
                      最近检查：{acc.lastCheckAt ?? '尚无'} · 最近成功：{acc.lastSuccessAt ?? '尚无'}
                    </Text>
                    {acc.nextRetryAt ? (
                      <Text size="xs" tone="warning">
                        下次退避重试：{acc.nextRetryAt}
                      </Text>
                    ) : null}
                    {acc.errorSummary ? (
                      <Callout tone={acc.state === 'auth_failed' ? 'danger' : 'warning'} title="运行异常">
                        {acc.errorSummary}
                      </Callout>
                    ) : null}
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        icon="play"
                        disabled={!acc.enabled || busy === `check-${acc.accountId}`}
                        onPress={() => triggerCheckNow(acc.accountId)}
                      >
                        立即检查
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        icon="calendar"
                        disabled={!acc.enabled}
                        onPress={() => {
                          const existing = read(accountPageAtom)?.items.find((i) => i.id === acc.accountId)
                          const preferredFolder =
                            existing?.folders.find((f) => f.enabled)?.id ?? existing?.folders[0]?.id ?? ''
                          set(backfillDraftAtom, {
                            ...read(backfillDraftAtom),
                            accountId: acc.accountId,
                            folderId: preferredFolder,
                            targetRuleId: ''
                          })
                          set(selectedTabAtom, 'accounts')
                          if (!existing) {
                            void ensureAccountLoadedForBackfill(acc.accountId)
                          }
                        }}
                      >
                        区间补扫
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="search"
                        disabled={busy === `diag-${acc.accountId}`}
                        onPress={() => runSavedAccountDiagnostic(acc.accountId)}
                      >
                        只读诊断
                      </Button>
                    </Row>
                  </Stack>
                </Card>
              )
            })}
          </Stack>
        ) : (
          <EmptyState
            title="尚未配置监听账号"
            description="请切换到「邮箱账号」标签新增账号，或先执行一次性只读连接诊断。"
            icon="plug"
          />
        )}
      </Card>

      {jobs.length > 0 ? (
        <Card title="后台任务进度">
          <List label="后台任务列表">
            {jobs.map((job) => {
              const badge = jobStatusBadge(job.status)
              return (
                <ListItem
                  key={job.jobId}
                  icon="activity"
                  title={`${job.kind === 'backfill' ? '区间补扫' : '立即检查'} · ${badge.label}`}
                  description={`${job.summary}${job.errorSummary ? `（${job.errorSummary}）` : ''}`}
                />
              )
            })}
          </List>
        </Card>
      ) : null}

      {diag ? (
        <Card
          title={diag.ok ? '最近只读诊断：连接成功' : '最近只读诊断：连接失败'}
          description={`加密：${diag.tlsMode} · 耗时：${diag.latencyMs}ms`}
        >
          <Stack gap="xs">
            <Row gap="xs" wrap>
              <Badge tone={diag.ok ? 'success' : 'danger'}>
                {diag.ok ? '只读连通正常' : diag.errorCode ?? 'failed'}
              </Badge>
              {diag.idleSupported === true ? (
                <Badge tone="success">支持 IDLE 实时推送</Badge>
              ) : diag.idleSupported === false ? (
                <Badge tone="warning">不支持 IDLE（将自动轮询）</Badge>
              ) : null}
              {diag.dateRangeStatus === 'incomplete' ? (
                <Badge tone="warning">日期检索未完成</Badge>
              ) : null}
            </Row>
            {diag.recommendedModeReason ? (
              <Text size="xs" muted>
                {diag.recommendedModeReason}
              </Text>
            ) : null}
            {diag.errorSummary ? (
              <Text size="xs" tone="danger">
                {diag.errorSummary}
              </Text>
            ) : null}
            {diagDetail && diagDetail.previews.length > 0 ? (
              <List label="诊断脱敏邮件摘要">
                {diagDetail.previews.map((item) => (
                  <ListItem
                    key={String(item.uid)}
                    icon="file-text"
                    title={item.subject || '(无主题)'}
                    description={`UID ${item.uid} · 附件 ${item.attachmentCount} · 结构 ${item.structureStatus}`}
                  />
                ))}
              </List>
            ) : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}

function renderAccountsTab() {
  const page = read(accountPageAtom)
  const draft = read(accountDraftAtom)
  const secrets = read(accountSecretAtom)
  const backfill = read(backfillDraftAtom)
  const diagDraft = read(diagnosticDraftAtom)
  const diagSecret = read(diagnosticSecretAtom)
  const busy = read(busyActionAtom)
  const loadedAccounts = page?.items ?? []
  const loadedRulePage = read(rulePageAtom)
  const backfillSelection = resolveBackfillSelection({
    draft: backfill,
    accountPage: page,
    rulePage: loadedRulePage
  })
  const latestBackfillJob = backfillSelection.accountId
    ? (read(jobsAtom).find(
        (job) => job.kind === 'backfill' && job.accountId === backfillSelection.accountId
      ) ?? null)
    : null
  const latestBackfillAccountLabel =
    latestBackfillJob
      ? (loadedAccounts.find((a) => a.id === latestBackfillJob.accountId)?.label ??
        read(snapshotAtom)?.accounts.find((a) => a.accountId === latestBackfillJob.accountId)?.label ??
        latestBackfillJob.accountId)
      : ''
  const identityChanged =
    draft !== null && !draft.isNew && identityKeyOf(draft) !== draft.originalIdentityKey
  const proxyChanged =
    draft !== null && !draft.isNew && proxyKeyOf(draft) !== draft.originalProxyKey

  return (
    <Stack gap="md">
      <Card title="已保存邮箱账号" description="列表仅展示脱敏摘要，编辑单个账号时才加载非密钥连接参数。">
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              size="sm"
              tone="accent"
              icon="add"
              onPress={() => set(accountDraftAtom, newAccountDraft(page?.configRevision ?? 0))}
            >
              新建账号
            </Button>
            <Button size="sm" variant="ghost" icon="refresh" onPress={() => refreshAccounts(false)}>
              刷新列表
            </Button>
          </Row>

          {page && page.items.length > 0 ? (
            <Stack gap="xs">
              {page.items.map((acc) => (
                <Card
                  key={acc.id}
                  title={acc.label}
                  description={`${acc.preset} · ${acc.syncMode} · ${acc.pollIntervalMinutes} 分钟 · 已启用文件夹 ${acc.enabledFolderCount}/${acc.folderCount}`}
                >
                  <Row gap="xs" wrap>
                    <Badge tone={acc.enabled ? 'success' : 'neutral'}>
                      {acc.enabled ? '已启用' : '已停用'}
                    </Badge>
                    {acc.hasProxy ? <Badge tone="neutral">已配置代理</Badge> : null}
                    <Button size="xs" icon="edit" onPress={() => loadAccountForEdit(acc.id)}>
                      编辑
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy === `toggle-${acc.id}`}
                      onPress={() => toggleAccountEnabled(acc)}
                    >
                      {acc.enabled ? '停用' : '启用'}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon="delete"
                      tone="danger"
                      onPress={() =>
                        set(pendingDeleteAccountAtom, {
                          accountId: acc.id,
                          label: acc.label,
                          removeLinkedRules: true
                        })
                      }
                    >
                      删除
                    </Button>
                  </Row>
                </Card>
              ))}
              {page.nextCursor ? (
                <Button size="xs" variant="outline" onPress={() => refreshAccounts(true)}>
                  加载更多账号
                </Button>
              ) : null}
            </Stack>
          ) : (
            <EmptyState title="暂无邮箱账号" description="点击「新建账号」添加 IMAP 监听配置。" icon="plug" />
          )}
        </Stack>
      </Card>

      {draft ? (
        <Card
          title={draft.isNew ? '新建邮箱账号' : `编辑账号：${draft.label}`}
          description={`基于配置版本 v${draft.expectedRevision}，后台推送不会覆盖当前草稿。`}
        >
          <Stack gap="sm">
            {draft.conflictRevision !== null ? (
              <Callout tone="warning" title={`存在更新配置版本 v${draft.conflictRevision}`}>
                当前草稿已完整保留。确认无误后点击下方按钮采用最新版本并重试提交。
              </Callout>
            ) : null}
            <Input
              label="账号名称"
              value={draft.label}
              placeholder="例如：主邮箱"
              onChange={(v) => set(accountDraftAtom, { ...draft, label: v })}
            />
            <Switch
              label="启用该账号"
              checked={draft.enabled}
              onChange={(v) => set(accountDraftAtom, { ...draft, enabled: v })}
            />
            <Select
              label="邮箱预设"
              value={draft.preset}
              options={PRESET_OPTIONS}
              onChange={(nextId) => {
                const preset = PROVIDER_PRESETS[nextId as ProviderPresetId]
                if (!preset) return
                set(accountDraftAtom, {
                  ...draft,
                  preset: preset.id,
                  host: preset.host || draft.host,
                  port: String(preset.port),
                  tlsMode: preset.tlsMode,
                  sendImapId: preset.sendImapId
                })
              }}
            />
            <Input
              label="IMAP 服务器"
              value={draft.host}
              placeholder="imap.example.com"
              onChange={(v) => set(accountDraftAtom, { ...draft, host: v })}
            />
            <Row gap="sm" align="end">
              <Input
                label="端口"
                value={draft.port}
                placeholder="993"
                onChange={(v) => set(accountDraftAtom, { ...draft, port: v })}
              />
              <Select
                label="加密方式"
                value={draft.tlsMode}
                options={TLS_OPTIONS}
                onChange={(v) => set(accountDraftAtom, { ...draft, tlsMode: v as TlsMode })}
              />
            </Row>
            <Input
              label="登录用户名 / 邮箱"
              value={draft.username}
              placeholder="user@example.com"
              onChange={(v) => set(accountDraftAtom, { ...draft, username: v })}
            />

            {identityChanged ? (
              <Callout tone="warning" title="需要重新输入授权码">
                修改了 IMAP 服务器、端口、加密方式、预设或登录名，为防止凭证误发，保存时必须重新输入授权码。
              </Callout>
            ) : null}

            <Field
              label="授权码 / 应用专用密码"
              description={
                draft.hasPassword
                  ? '钥匙串已保存授权码；未更改连接标识且留空时保留原凭证。'
                  : '仅提交至系统钥匙串，不在面板中回填。'
              }
            >
              <Input
                label="授权码输入框"
                labelHidden
                type="password"
                value={secrets.password}
                placeholder="输入新授权码（提交后自动清空）"
                onChange={(v) => set(accountSecretAtom, { ...secrets, password: v })}
              />
            </Field>

            <Select
              label="同步模式"
              value={draft.syncMode}
              options={SYNC_MODE_OPTIONS}
              onChange={(v) => set(accountDraftAtom, { ...draft, syncMode: v as SyncMode })}
            />
            <Input
              label="轮询间隔（分钟，1–1440）"
              value={draft.pollIntervalMinutes}
              placeholder="5"
              onChange={(v) => set(accountDraftAtom, { ...draft, pollIntervalMinutes: v })}
            />
            <Switch
              label="登录后发送 RFC 2971 ID 握手"
              checked={draft.sendImapId}
              onChange={(v) => set(accountDraftAtom, { ...draft, sendImapId: v })}
            />

            <Separator />
            <Text size="sm" weight="medium">
              监听文件夹
            </Text>
            <Stack gap="xs">
              {draft.folders.map((folder, index) => (
                <Row key={folder.id} gap="xs" align="center" justify="between">
                  <Switch
                    label={folder.name}
                    checked={folder.enabled}
                    onChange={(checked) => {
                      const nextFolders = draft.folders.map((f, i) =>
                        i === index ? { ...f, enabled: checked } : f
                      )
                      set(accountDraftAtom, { ...draft, folders: nextFolders })
                    }}
                  />
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="delete"
                    disabled={draft.folders.length <= 1}
                    onPress={() => {
                      const nextFolders = draft.folders.filter((_, i) => i !== index)
                      set(accountDraftAtom, { ...draft, folders: nextFolders })
                    }}
                  >
                    移除
                  </Button>
                </Row>
              ))}
              <Row gap="xs" align="end">
                <Input
                  label="新增文件夹名"
                  value={draft.newFolderName}
                  placeholder="例如：INBOX 或自定义目录名"
                  onChange={(v) => set(accountDraftAtom, { ...draft, newFolderName: v })}
                />
                <Button
                  size="sm"
                  variant="outline"
                  icon="add"
                  onPress={() => {
                    const name = draft.newFolderName.trim()
                    if (!name) return
                    set(accountDraftAtom, {
                      ...draft,
                      newFolderName: '',
                      folders: [...draft.folders, { id: nextLocalId('fld'), name, enabled: true }]
                    })
                  }}
                >
                  添加
                </Button>
              </Row>
            </Stack>

            <Separator />
            <Switch
              label="启用显式代理"
              checked={draft.proxyEnabled}
              onChange={(v) => set(accountDraftAtom, { ...draft, proxyEnabled: v })}
            />
            {draft.proxyEnabled ? (
              <Stack gap="xs">
                {proxyChanged && draft.hasProxyAuth ? (
                  <Callout tone="warning" title="代理目标已变更">
                    请重新输入代理凭证，或勾选「清除已保存代理认证」。
                  </Callout>
                ) : null}
                <Row gap="sm" align="end">
                  <Select
                    label="代理协议"
                    value={draft.proxyProtocol}
                    options={PROXY_PROTOCOL_OPTIONS}
                    onChange={(v) => set(accountDraftAtom, { ...draft, proxyProtocol: v as ProxyProtocol })}
                  />
                  <Input
                    label="代理地址"
                    value={draft.proxyHost}
                    placeholder="127.0.0.1"
                    onChange={(v) => set(accountDraftAtom, { ...draft, proxyHost: v })}
                  />
                  <Input
                    label="代理端口"
                    value={draft.proxyPort}
                    placeholder="8080"
                    onChange={(v) => set(accountDraftAtom, { ...draft, proxyPort: v })}
                  />
                </Row>
                <Input
                  label="代理用户名（可选，仅内存）"
                  value={secrets.proxyUsername}
                  onChange={(v) => set(accountSecretAtom, { ...secrets, proxyUsername: v })}
                />
                <Input
                  label="代理密码（可选，仅内存）"
                  type="password"
                  value={secrets.proxyPassword}
                  onChange={(v) => set(accountSecretAtom, { ...secrets, proxyPassword: v })}
                />
                <Checkbox
                  label="清除已保存代理认证"
                  checked={draft.clearProxyAuth}
                  onChange={(v) => set(accountDraftAtom, { ...draft, clearProxyAuth: v })}
                />
              </Stack>
            ) : null}

            <Row gap="xs" wrap>
              <Button
                tone="accent"
                icon="check"
                disabled={busy === 'save-account'}
                onPress={() => saveAccountDraft()}
              >
                保存账号
              </Button>
              {draft.conflictRevision !== null ? (
                <Button
                  tone="warning"
                  variant="outline"
                  disabled={busy === 'save-account'}
                  onPress={() => {
                    const nextRev = draft.conflictRevision as number
                    set(accountDraftAtom, { ...draft, expectedRevision: nextRev, conflictRevision: null })
                    void saveAccountDraft(nextRev)
                  }}
                >
                  {`采用最新版本 v${draft.conflictRevision} 并重试提交`}
                </Button>
              ) : null}
              {!draft.isNew ? (
                <Button
                  variant="outline"
                  icon="search"
                  disabled={busy === `diag-${draft.id}`}
                  onPress={() => runSavedAccountDiagnostic(draft.id)}
                >
                  使用已保存凭证只读诊断
                </Button>
              ) : null}
              <Button
                variant="ghost"
                onPress={() => {
                  accountEditReqSeq += 1
                  clearAccountSecrets()
                  set(accountDraftAtom, null)
                }}
              >
                取消编辑
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      <Card title="区间补扫" description="按起止日期（含首尾）检索遗漏邮件，遵循去重且不改变日常增量水位。">
        <Stack gap="sm">
          {backfillSelection.blockingMessage ? (
            <Callout tone="warning" title="补扫选择待确认">
              {backfillSelection.blockingMessage}
            </Callout>
          ) : null}
          {backfillSelection.accountOptions.length > 0 ? (
            <Select
              label="补扫账号"
              value={
                backfillSelection.accountStatus === 'resolved'
                  ? backfillSelection.accountId
                  : ''
              }
              placeholder="当前已选账号未加载或已失效，请加载或重新选择"
              options={backfillSelection.accountOptions}
              onChange={(nextAccountId) => {
                const nextAccount = loadedAccounts.find((a) => a.id === nextAccountId)
                const nextFolderId =
                  nextAccount?.folders.find((f) => f.enabled)?.id ??
                  nextAccount?.folders[0]?.id ??
                  ''
                set(backfillDraftAtom, {
                  ...backfill,
                  accountId: nextAccountId,
                  folderId: nextFolderId,
                  targetRuleId: ''
                })
              }}
            />
          ) : (
            <Input
              label="补扫账号 ID"
              value={backfill.accountId}
              placeholder="从列表选择或填写账号 ID"
              onChange={(v) => set(backfillDraftAtom, { ...backfill, accountId: v })}
            />
          )}
          {page?.nextCursor ? (
            <Button
              size="xs"
              variant="ghost"
              onPress={() => refreshAccounts(true)}
            >
              加载更多账号
            </Button>
          ) : null}
          {backfillSelection.folderOptions.length > 0 ? (
            <Select
              label="补扫文件夹"
              value={
                backfillSelection.folderStatus === 'resolved'
                  ? backfillSelection.folderId
                  : ''
              }
              placeholder="请选择有效文件夹"
              options={backfillSelection.folderOptions}
              onChange={(nextFolderId) =>
                set(backfillDraftAtom, {
                  ...backfill,
                  accountId: backfillSelection.accountId,
                  folderId: nextFolderId
                })
              }
            />
          ) : (
            <Input
              label="补扫文件夹 ID"
              value={backfill.folderId}
              placeholder="inbox"
              onChange={(v) => set(backfillDraftAtom, { ...backfill, folderId: v })}
            />
          )}
          <Row gap="sm" align="end">
            <Input
              label="起始日期"
              value={backfill.dateSince}
              placeholder="YYYY-MM-DD"
              onChange={(v) => set(backfillDraftAtom, { ...backfill, dateSince: v })}
            />
            <Input
              label="结束日期"
              value={backfill.dateUntil}
              placeholder="YYYY-MM-DD"
              onChange={(v) => set(backfillDraftAtom, { ...backfill, dateUntil: v })}
            />
          </Row>
          <Select
            label="限定规则（可选，仍按全量独占语义判定）"
            value={backfillSelection.selectedRuleOptionValue}
            placeholder="当前已选规则未加载或已失效"
            options={backfillSelection.ruleOptions}
            onChange={(v) =>
              set(backfillDraftAtom, {
                ...backfill,
                targetRuleId: decodeBackfillRuleOption(v)
              })
            }
          />
          <Row gap="xs" wrap>
            {loadedRulePage?.nextCursor ? (
              <Button
                size="xs"
                variant="ghost"
                onPress={() => refreshRules(true)}
              >
                加载更多规则
              </Button>
            ) : null}
            {backfillSelection.ruleStatus !== 'all' &&
            backfillSelection.ruleStatus !== 'resolved' ? (
              <Button
                size="xs"
                variant="outline"
                onPress={() => set(backfillDraftAtom, { ...backfill, targetRuleId: '' })}
              >
                改为不限定规则
              </Button>
            ) : null}
          </Row>
          <Button
            variant="outline"
            icon="calendar"
            disabled={busy === 'backfill' || backfillSelection.blockingMessage !== null}
            onPress={submitBackfill}
          >
            提交区间补扫
          </Button>
          {latestBackfillJob ? (
            <Stack gap="xs">
              <Separator />
              <Row gap="xs" align="center" justify="between" wrap>
                <Text size="sm" weight="medium">
                  最近补扫任务
                </Text>
                <Badge tone={jobStatusBadge(latestBackfillJob.status).tone}>
                  {jobStatusBadge(latestBackfillJob.status).label}
                </Badge>
              </Row>
              <Text size="xs" muted>
                {`账号：${latestBackfillAccountLabel} · 更新时间：${latestBackfillJob.updatedAt}`}
              </Text>
              <Text size="xs">{latestBackfillJob.summary}</Text>
              <KeyValue
                label="补扫统计"
                items={[
                  { label: '已处理', value: latestBackfillJob.processedCount },
                  { label: '新增归档', value: latestBackfillJob.archivedCount },
                  { label: '派发', value: latestBackfillJob.dispatchedCount },
                  { label: '去重', value: latestBackfillJob.skippedDuplicateCount },
                  {
                    label: '失败',
                    value: latestBackfillJob.failedCount,
                    tone: latestBackfillJob.failedCount > 0 ? 'danger' : undefined
                  }
                ]}
              />
              {latestBackfillJob.errorSummary ? (
                <Callout
                  tone={latestBackfillJob.status === 'failed' ? 'danger' : 'warning'}
                  title="补扫异常说明"
                >
                  {latestBackfillJob.errorSummary}
                </Callout>
              ) : null}
            </Stack>
          ) : null}
        </Stack>
      </Card>

      <Card title="一次性只读连接诊断" description="不保存凭证、不改动未读状态、不落盘归档。">
        <Stack gap="sm">
          <Select
            label="诊断邮箱预设"
            value={diagDraft.preset}
            options={PRESET_OPTIONS}
            onChange={(nextId) => {
              const preset = PROVIDER_PRESETS[nextId as ProviderPresetId]
              if (!preset) return
              set(diagnosticDraftAtom, {
                ...diagDraft,
                preset: preset.id,
                host: preset.host,
                port: String(preset.port),
                tlsMode: preset.tlsMode,
                sendImapId: preset.sendImapId
              })
            }}
          />
          <Input
            label="诊断 IMAP 服务器"
            value={diagDraft.host}
            onChange={(v) => set(diagnosticDraftAtom, { ...diagDraft, host: v })}
          />
          <Row gap="sm" align="end">
            <Input
              label="诊断端口"
              value={diagDraft.port}
              onChange={(v) => set(diagnosticDraftAtom, { ...diagDraft, port: v })}
            />
            <Select
              label="诊断加密方式"
              value={diagDraft.tlsMode}
              options={TLS_OPTIONS}
              onChange={(v) => set(diagnosticDraftAtom, { ...diagDraft, tlsMode: v as TlsMode })}
            />
          </Row>
          <Input
            label="诊断用户名 / 邮箱"
            value={diagDraft.username}
            onChange={(v) => set(diagnosticDraftAtom, { ...diagDraft, username: v })}
          />
          <Input
            label="诊断授权码（不落盘）"
            type="password"
            value={diagSecret.password}
            onChange={(v) => set(diagnosticSecretAtom, { password: v })}
          />
          <Input
            label="诊断代理地址（可选）"
            value={diagDraft.proxyUrl}
            onChange={(v) => set(diagnosticDraftAtom, { ...diagDraft, proxyUrl: v })}
          />
          <Button
            icon="play"
            disabled={busy === 'diag-adhoc'}
            onPress={runAdHocDiagnostic}
          >
            执行只读诊断
          </Button>
        </Stack>
      </Card>
    </Stack>
  )
}

function renderRulesTab() {
  const page = read(rulePageAtom)
  const draft = read(ruleDraftAtom)
  const profiles = read(archiveProfilesAtom)
  const archiveProfilesRev = read(archiveProfilesRevisionAtom)
  const archiveDraft = read(archiveDraftAtom)
  const bots = read(botOptionsAtom)
  const chats = read(chatOptionsAtom)
  const pendingEmpty = read(pendingEmptyRuleAtom)
  const busy = read(busyActionAtom)

  const profileOptions = profiles.map((p) => ({ value: p.id, label: p.name }))
  const accountOptions = (read(accountPageAtom)?.items ?? []).map((a) => ({
    value: a.id,
    label: a.label
  }))
  const isBlockedByEmptyConfirm = pendingEmpty !== null

  return (
    <Stack gap="md">
      {pendingEmpty ? (
        <Card title="确认保存全部邮件规则">
          <Stack gap="sm">
            <Callout tone="warning" title="空条件规则风险提醒">
              {pendingEmpty.message}
            </Callout>
            <Row gap="xs" wrap>
              <Button variant="outline" onPress={() => set(pendingEmptyRuleAtom, null)}>
                返回修改
              </Button>
              <Button
                tone="danger"
                disabled={busy === 'save-rule'}
                onPress={() =>
                  submitRuleDraft({
                    digest: pendingEmpty.digest,
                    revision: pendingEmpty.expectedRevision,
                    payload: pendingEmpty.rulePayload
                  })
                }
              >
                确认保存全部邮件规则
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      <Card
        title="路由规则"
        description="按优先级数值从小到大评估（数值越小优先级越高），每封邮件最多命中首条规则，无穿透。"
      >
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              size="sm"
              tone="accent"
              icon="add"
              disabled={isBlockedByEmptyConfirm}
              onPress={() => set(ruleDraftAtom, newRuleDraft(page?.configRevision ?? 0))}
            >
              新建规则
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              disabled={isBlockedByEmptyConfirm}
              onPress={() => refreshRules(false)}
            >
              刷新规则
            </Button>
          </Row>

          {page && page.items.length > 0 ? (
            <Stack gap="xs">
              {page.items.map((rule, index) => (
                <Card
                  key={rule.id}
                  title={`#${rule.priority} · ${rule.name}`}
                  description={`目标：${rule.target.kind === 'local' ? '仅本地归档' : rule.target.kind === 'bot' ? `Bot (${rule.target.botName})` : '已有 Session'} · 已读：${rule.markAsRead ? '开启' : '关闭'}`}
                >
                  <Row gap="xs" wrap>
                    <Badge tone={rule.enabled ? 'success' : 'neutral'}>
                      {rule.enabled ? '已启用' : '已停用'}
                    </Badge>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={isBlockedByEmptyConfirm || index === 0 || busy === 'reorder-rules'}
                      onPress={() => moveRuleOrder(rule.id, 'up')}
                    >
                      上移
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={
                        isBlockedByEmptyConfirm ||
                        (index === page.items.length - 1 && !page.nextCursor) ||
                        busy === 'reorder-rules'
                      }
                      onPress={() => moveRuleOrder(rule.id, 'down')}
                    >
                      下移
                    </Button>
                    <Button
                      size="xs"
                      icon="edit"
                      disabled={isBlockedByEmptyConfirm}
                      onPress={() => set(ruleDraftAtom, draftFromRule(rule, page.configRevision))}
                    >
                      编辑
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      tone="danger"
                      icon="delete"
                      disabled={isBlockedByEmptyConfirm}
                      onPress={() => deleteRule(rule.id)}
                    >
                      删除
                    </Button>
                  </Row>
                </Card>
              ))}
              {page.nextCursor ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={isBlockedByEmptyConfirm}
                  onPress={() => refreshRules(true)}
                >
                  加载更多规则
                </Button>
              ) : null}
            </Stack>
          ) : (
            <EmptyState title="暂无路由规则" description="请先创建归档策略，再新建路由规则。" icon="filter" />
          )}
        </Stack>
      </Card>

      {draft ? (
        <Card
          title={draft.isNew ? '新建路由规则' : `编辑规则：${draft.name}`}
          description="黑名单优先排除，非空白名单为前置约束，AND/OR 仅组合普通筛选条件。"
        >
          <Stack gap="sm">
            {draft.conflictRevision !== null ? (
              <Callout tone="warning" title={`存在更新配置版本 v${draft.conflictRevision}`}>
                已保留当前规则草稿。确认后可采用最新版本重试提交（空条件规则会重新触发确认）。
              </Callout>
            ) : null}
            <Input
              label="规则名称"
              disabled={isBlockedByEmptyConfirm}
              value={draft.name}
              onChange={(v) => set(ruleDraftAtom, { ...draft, name: v })}
            />
            <Row gap="sm" align="end">
              <Switch
                label="启用规则"
                disabled={isBlockedByEmptyConfirm}
                checked={draft.enabled}
                onChange={(v) => set(ruleDraftAtom, { ...draft, enabled: v })}
              />
              <Input
                label="优先级（数值越小越高）"
                disabled={isBlockedByEmptyConfirm}
                value={draft.priority}
                onChange={(v) => set(ruleDraftAtom, { ...draft, priority: v })}
              />
            </Row>
            {accountOptions.length > 0 ? (
              <Select
                label="所属账号"
                disabled={isBlockedByEmptyConfirm}
                value={draft.accountId}
                options={accountOptions}
                onChange={(v) => set(ruleDraftAtom, { ...draft, accountId: v })}
              />
            ) : (
              <Input
                label="所属账号 ID"
                disabled={isBlockedByEmptyConfirm}
                value={draft.accountId}
                onChange={(v) => set(ruleDraftAtom, { ...draft, accountId: v })}
              />
            )}
            <Input
              label="限定文件夹 ID（逗号分隔，留空表示全部已启用文件夹）"
              disabled={isBlockedByEmptyConfirm}
              value={draft.folderIdsText}
              onChange={(v) => set(ruleDraftAtom, { ...draft, folderIdsText: v })}
            />
            <Textarea
              label="发件人白名单（每行或逗号分隔，可选）"
              disabled={isBlockedByEmptyConfirm}
              rows={2}
              value={draft.allowedSendersText}
              onChange={(v) => set(ruleDraftAtom, { ...draft, allowedSendersText: v })}
            />
            <Textarea
              label="发件人黑名单（优先排除，每行或逗号分隔，可选）"
              disabled={isBlockedByEmptyConfirm}
              rows={2}
              value={draft.blockedSendersText}
              onChange={(v) => set(ruleDraftAtom, { ...draft, blockedSendersText: v })}
            />
            <RadioGroup
              label="条件组合方式"
              disabled={isBlockedByEmptyConfirm}
              value={draft.matchMode}
              options={[
                { value: 'all', label: '满足全部条件（all）' },
                { value: 'any', label: '满足任一条件（any）' }
              ]}
              onChange={(v) => set(ruleDraftAtom, { ...draft, matchMode: v as 'all' | 'any' })}
            />

            <Stack gap="xs">
              <Row justify="between" align="center">
                <Text size="sm" weight="medium">
                  筛选条件（留空将在保存时触发二次确认）
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  icon="add"
                  disabled={isBlockedByEmptyConfirm}
                  onPress={() =>
                    set(ruleDraftAtom, {
                      ...draft,
                      conditions: [
                        ...draft.conditions,
                        { key: nextLocalId('cond'), kind: 'subject_contains', value: '', boolValue: true }
                      ]
                    })
                  }
                >
                  添加条件
                </Button>
              </Row>
              {draft.conditions.map((cond, idx) => (
                <Card key={cond.key}>
                  <Stack gap="xs">
                    <Row gap="xs" align="end">
                      <Select
                        label={`条件 ${idx + 1} 类型`}
                        disabled={isBlockedByEmptyConfirm}
                        value={cond.kind}
                        options={CONDITION_KIND_OPTIONS}
                        onChange={(v) => {
                          const next = draft.conditions.map((c, i) =>
                            i === idx ? { ...c, kind: v as RuleConditionDraft['kind'] } : c
                          )
                          set(ruleDraftAtom, { ...draft, conditions: next })
                        }}
                      />
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="delete"
                        disabled={isBlockedByEmptyConfirm}
                        onPress={() =>
                          set(ruleDraftAtom, {
                            ...draft,
                            conditions: draft.conditions.filter((_, i) => i !== idx)
                          })
                        }
                      >
                        移除
                      </Button>
                    </Row>
                    {cond.kind === 'hasAttachment' ? (
                      <Switch
                        label="必须包含普通附件"
                        disabled={isBlockedByEmptyConfirm}
                        checked={cond.boolValue}
                        onChange={(v) => {
                          const next = draft.conditions.map((c, i) =>
                            i === idx ? { ...c, boolValue: v } : c
                          )
                          set(ruleDraftAtom, { ...draft, conditions: next })
                        }}
                      />
                    ) : (
                      <Input
                        label="匹配内容"
                        disabled={isBlockedByEmptyConfirm}
                        value={cond.value}
                        placeholder={cond.kind === 'attachmentExtension' ? 'pdf, zip' : '输入关键词或安全正则'}
                        onChange={(v) => {
                          const next = draft.conditions.map((c, i) =>
                            i === idx ? { ...c, value: v } : c
                          )
                          set(ruleDraftAtom, { ...draft, conditions: next })
                        }}
                      />
                    )}
                  </Stack>
                </Card>
              ))}
            </Stack>

            {profileOptions.length > 0 ? (
              <Select
                label="归档策略"
                disabled={isBlockedByEmptyConfirm}
                value={draft.archiveProfileId}
                options={profileOptions}
                onChange={(v) => set(ruleDraftAtom, { ...draft, archiveProfileId: v })}
              />
            ) : (
              <Input
                label="归档策略 ID"
                disabled={isBlockedByEmptyConfirm}
                value={draft.archiveProfileId}
                onChange={(v) => set(ruleDraftAtom, { ...draft, archiveProfileId: v })}
              />
            )}

            <Separator />
            <RadioGroup
              label="派发目标"
              disabled={isBlockedByEmptyConfirm}
              value={draft.targetKind}
              options={[
                { value: 'local', label: '仅本地归档' },
                { value: 'bot', label: 'Orca Bot' },
                { value: 'session', label: '已有 Session（手填 ID）' }
              ]}
              onChange={(v) =>
                set(ruleDraftAtom, {
                  ...draft,
                  targetKind: v as 'local' | 'bot' | 'session'
                })
              }
            />

            {draft.targetKind === 'local' ? (
              <Switch
                label="归档完成后发送桌面通知"
                disabled={isBlockedByEmptyConfirm}
                checked={draft.localNotify}
                onChange={(v) => set(ruleDraftAtom, { ...draft, localNotify: v })}
              />
            ) : null}

            {draft.targetKind === 'bot' ? (
              <Stack gap="xs">
                <Row gap="xs" align="end">
                  <Input
                    label="Bot 名称"
                    disabled={isBlockedByEmptyConfirm}
                    value={draft.botName}
                    placeholder="填写或从下方列表选择"
                    onChange={(v) => set(ruleDraftAtom, { ...draft, botName: v })}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    icon="refresh"
                    disabled={isBlockedByEmptyConfirm}
                    onPress={refreshBots}
                  >
                    刷新 Bot
                  </Button>
                </Row>
                {bots.length > 0 ? (
                  <Select
                    label="选择本地 Bot"
                    disabled={isBlockedByEmptyConfirm}
                    value={draft.botName}
                    options={bots.map((b) => ({
                      value: b.name,
                      label: `${b.name}${b.paused ? '（已暂停）' : ''}`
                    }))}
                    onChange={(v) => set(ruleDraftAtom, { ...draft, botName: v })}
                  />
                ) : null}
                <RadioGroup
                  label="Bot 会话模式"
                  disabled={isBlockedByEmptyConfirm}
                  value={draft.botChatMode}
                  options={[
                    { value: 'new', label: '新建独立会话' },
                    { value: 'home', label: 'Home Chat' },
                    { value: 'existing', label: '指定已有会话' }
                  ]}
                  onChange={(v) => set(ruleDraftAtom, { ...draft, botChatMode: v as BotChatMode })}
                />
                {draft.botChatMode === 'existing' ? (
                  <Stack gap="xs">
                    <Row gap="xs" align="end">
                      <Input
                        label="Chat ID"
                        disabled={isBlockedByEmptyConfirm}
                        value={draft.botChatId}
                        placeholder="填写或刷新选择"
                        onChange={(v) => set(ruleDraftAtom, { ...draft, botChatId: v })}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        icon="refresh"
                        disabled={isBlockedByEmptyConfirm}
                        onPress={() => refreshBotChats(draft.botName)}
                      >
                        刷新会话
                      </Button>
                    </Row>
                    {chats.length > 0 ? (
                      <Select
                        label="选择打开中的会话"
                        disabled={isBlockedByEmptyConfirm}
                        value={draft.botChatId}
                        options={chats.map((c) => ({ value: c.id, label: c.title || c.id }))}
                        onChange={(v) => set(ruleDraftAtom, { ...draft, botChatId: v })}
                      />
                    ) : null}
                  </Stack>
                ) : null}
                <Field
                  label="提示词模板"
                  description="支持变量：{archiveDir} {metaPath} {subject} {from} {attachmentCount} {linkCount}（外部字段自动放入不可信围栏）"
                >
                  <Textarea
                    label="Bot 提示词模板"
                    labelHidden
                    disabled={isBlockedByEmptyConfirm}
                    rows={5}
                    value={draft.promptTemplate}
                    onChange={(v) => set(ruleDraftAtom, { ...draft, promptTemplate: v })}
                  />
                </Field>
              </Stack>
            ) : null}

            {draft.targetKind === 'session' ? (
              <Stack gap="xs">
                <Input
                  label="已有 Session ID"
                  disabled={isBlockedByEmptyConfirm}
                  value={draft.sessionId}
                  placeholder="手填目标 orca_session_id"
                  onChange={(v) => set(ruleDraftAtom, { ...draft, sessionId: v })}
                />
                <Field
                  label="提示词模板"
                  description="支持变量：{archiveDir} {metaPath} {subject} {from} {attachmentCount} {linkCount}"
                >
                  <Textarea
                    label="Session 提示词模板"
                    labelHidden
                    disabled={isBlockedByEmptyConfirm}
                    rows={5}
                    value={draft.promptTemplate}
                    onChange={(v) => set(ruleDraftAtom, { ...draft, promptTemplate: v })}
                  />
                </Field>
              </Stack>
            ) : null}

            <Switch
              label="处理成功后标记为已读（默认关闭；截断归档始终保持未读）"
              disabled={isBlockedByEmptyConfirm}
              checked={draft.markAsRead}
              onChange={(v) => set(ruleDraftAtom, { ...draft, markAsRead: v })}
            />

            <Row gap="xs" wrap>
              <Button
                tone="accent"
                icon="check"
                disabled={isBlockedByEmptyConfirm || busy === 'save-rule'}
                onPress={() => submitRuleDraft()}
              >
                保存规则
              </Button>
              {draft.conflictRevision !== null ? (
                <Button
                  tone="warning"
                  variant="outline"
                  disabled={isBlockedByEmptyConfirm || busy === 'save-rule'}
                  onPress={() => {
                    const nextRev = draft.conflictRevision as number
                    set(ruleDraftAtom, { ...draft, expectedRevision: nextRev, conflictRevision: null })
                    void submitRuleDraft(undefined, nextRev)
                  }}
                >
                  {`采用最新版本 v${draft.conflictRevision} 并重试提交`}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                disabled={isBlockedByEmptyConfirm}
                onPress={() => set(ruleDraftAtom, null)}
              >
                取消
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      <Card title="归档策略" description="仅保存原始邮件正文、附件与离线链接清单，不解压、不联网下载。">
        <Stack gap="sm">
          <Button
            size="xs"
            variant="outline"
            icon="add"
            onPress={() => set(archiveDraftAtom, newArchiveDraft(archiveProfilesRev))}
          >
            新建归档策略
          </Button>
          {profiles.map((p) => (
            <Card key={p.id} title={p.name} description={`目录：${p.rootDirectory} · 模板：${p.subdirectoryTemplate}`}>
              <Row gap="xs">
                <Button
                  size="xs"
                  icon="edit"
                  onPress={() => set(archiveDraftAtom, draftFromArchiveProfile(p, archiveProfilesRev))}
                >
                  编辑
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  tone="danger"
                  icon="delete"
                  onPress={() => set(pendingDeleteArchiveAtom, { profileId: p.id, name: p.name })}
                >
                  删除
                </Button>
              </Row>
            </Card>
          ))}
          {archiveDraft ? (
            <Card title={archiveDraft.isNew ? '新建归档策略' : `编辑归档策略：${archiveDraft.name}`}>
              <Stack gap="xs">
                {archiveDraft.conflictRevision !== null ? (
                  <Callout tone="warning" title={`存在更新配置版本 v${archiveDraft.conflictRevision}`}>
                    已保留归档策略草稿，可点击「采用最新版本并重试提交」继续。
                  </Callout>
                ) : null}
                <Input
                  label="策略名称"
                  value={archiveDraft.name}
                  onChange={(v) => set(archiveDraftAtom, { ...archiveDraft, name: v })}
                />
                <Input
                  label="归档根目录（绝对路径）"
                  value={archiveDraft.rootDirectory}
                  onChange={(v) => set(archiveDraftAtom, { ...archiveDraft, rootDirectory: v })}
                />
                <Input
                  label="子目录模板"
                  value={archiveDraft.subdirectoryTemplate}
                  onChange={(v) => set(archiveDraftAtom, { ...archiveDraft, subdirectoryTemplate: v })}
                />
                <Input
                  label="单封大小上限（MiB）"
                  value={archiveDraft.maxMessageMiB}
                  onChange={(v) => set(archiveDraftAtom, { ...archiveDraft, maxMessageMiB: v })}
                />
                <Switch
                  label="离线提取正文 HTTP(S) 链接"
                  checked={archiveDraft.extractLinks}
                  onChange={(v) => set(archiveDraftAtom, { ...archiveDraft, extractLinks: v })}
                />
                <Switch
                  label="保存内嵌图片（默认关闭）"
                  checked={archiveDraft.saveInlineParts}
                  onChange={(v) => set(archiveDraftAtom, { ...archiveDraft, saveInlineParts: v })}
                />
                <Row gap="xs" wrap>
                  <Button tone="accent" size="sm" onPress={() => saveArchiveProfileDraft()}>
                    保存归档策略
                  </Button>
                  {archiveDraft.conflictRevision !== null ? (
                    <Button
                      tone="warning"
                      variant="outline"
                      size="sm"
                      onPress={() => {
                        const nextRev = archiveDraft.conflictRevision as number
                        set(archiveDraftAtom, {
                          ...archiveDraft,
                          expectedRevision: nextRev,
                          conflictRevision: null
                        })
                        void saveArchiveProfileDraft(nextRev)
                      }}
                    >
                      {`采用最新版本 v${archiveDraft.conflictRevision} 并重试提交`}
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="sm" onPress={() => set(archiveDraftAtom, null)}>
                    取消
                  </Button>
                </Row>
              </Stack>
            </Card>
          ) : null}
        </Stack>
      </Card>
    </Stack>
  )
}

function renderRecordsTab() {
  const page = read(recordPageAtom)
  const detail = read(selectedRecordDetailAtom)
  const fallbackPath = read(clipboardFallbackPathAtom)
  const redispatchingIds = read(redispatchingIdsAtom)
  const busy = read(busyActionAtom)

  return (
    <Stack gap="md">
      <Card title="筛选处理记录">
        <Stack gap="sm">
          <Select
            label="派发状态筛选"
            value={read(recordFilterStatusAtom)}
            options={RECORD_STATUS_FILTER_OPTIONS}
            onChange={(v) => set(recordFilterStatusAtom, v)}
          />
          <Row gap="sm" align="end">
            <Input
              label="账号 ID 筛选（可选）"
              value={read(recordFilterAccountAtom)}
              onChange={(v) => set(recordFilterAccountAtom, v)}
            />
            <Input
              label="规则 ID 筛选（可选）"
              value={read(recordFilterRuleAtom)}
              onChange={(v) => set(recordFilterRuleAtom, v)}
            />
          </Row>
          <Row gap="xs">
            <Button size="sm" icon="search" onPress={() => refreshRecords(false)}>
              应用筛选
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                set(recordFilterStatusAtom, '__all__')
                set(recordFilterAccountAtom, '')
                set(recordFilterRuleAtom, '')
                void refreshRecords(false)
              }}
            >
              重置筛选
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title={`处理记录（共 ${page?.total ?? 0} 条）`}>
        {page && page.items.length > 0 ? (
          <Stack gap="xs">
            {page.items.map((rec) => {
              const st = dispatchStatusBadge(rec.status)
              return (
                <Card
                  key={rec.id}
                  title={rec.targetSummary}
                  description={`${rec.createdAt} · 规则 ${rec.ruleId} · 第 ${rec.attempt} 次`}
                >
                  <Stack gap="xs">
                    <Row gap="xs" wrap>
                      <Badge tone={st.tone}>{st.label}</Badge>
                      <Badge tone={rec.markAsReadStatus === 'failed' ? 'warning' : 'neutral'}>
                        已读：{markAsReadLabel(rec.markAsReadStatus)}
                      </Badge>
                      {rec.truncated ? <Badge tone="warning">已截断（保持未读）</Badge> : null}
                    </Row>
                    {rec.errorSummary ? (
                      <Text size="xs" tone="danger">
                        {rec.errorSummary}
                      </Text>
                    ) : null}
                    {rec.markAsReadErrorSummary ? (
                      <Text size="xs" tone="warning">
                        {rec.markAsReadErrorSummary}
                      </Text>
                    ) : null}
                    <Button size="xs" variant="outline" onPress={() => openRecordDetail(rec.id)}>
                      查看详情
                    </Button>
                  </Stack>
                </Card>
              )
            })}
            {page.nextCursor ? (
              <Button size="xs" variant="outline" onPress={() => refreshRecords(true)}>
                加载更多记录
              </Button>
            ) : null}
          </Stack>
        ) : (
          <EmptyState title="暂无处理记录" description="邮件命中规则并完成归档后会在此显示。" icon="file-text" />
        )}
      </Card>

      {detail ? (
        <Card title="记录详情" description={`记录 ID：${detail.id}`}>
          <Stack gap="sm">
            <Row gap="xs" wrap>
              <Badge tone={dispatchStatusBadge(detail.status).tone}>
                {dispatchStatusBadge(detail.status).label}
              </Badge>
              <Badge tone={detail.markAsReadStatus === 'failed' ? 'warning' : 'neutral'}>
                {markAsReadLabel(detail.markAsReadStatus)}
              </Badge>
              {detail.truncated ? <Badge tone="warning">超限截断归档</Badge> : null}
            </Row>
            <KeyValue
              label="归档与派发信息"
              items={[
                { label: '目标', value: detail.targetSummary },
                { label: '尝试次数', value: detail.attempt },
                { label: '回执 ID', value: detail.receiptId ?? '-', code: Boolean(detail.receiptId) },
                { label: '时间', value: detail.updatedAt }
              ]}
            />
            <Text size="xs" weight="medium">
              本地归档目录
            </Text>
            <Code block>{detail.archiveDir}</Code>
            {fallbackPath ? (
              <Input label="归档路径（请手动复制）" value={fallbackPath} />
            ) : null}
            {detail.errorSummary ? (
              <Callout tone={detail.isUncertain ? 'warning' : 'danger'} title="派发状态说明">
                {detail.errorSummary}
              </Callout>
            ) : null}
            {detail.markAsReadErrorSummary ? (
              <Callout tone="warning" title="标记已读说明">
                {detail.markAsReadErrorSummary}
              </Callout>
            ) : null}
            {detail.isUncertain ? (
              <Callout tone="warning" title="可能重复唤起">
                该记录先前投递结果不确定，重新唤起可能导致下游重复收到消息。
              </Callout>
            ) : null}
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="outline"
                icon="copy"
                disabled={busy === `copy-${detail.id}`}
                onPress={() => copyRecordArchivePath(detail.id)}
              >
                复制归档路径
              </Button>
              <Button
                size="sm"
                tone={detail.isUncertain ? 'warning' : 'accent'}
                icon="play"
                disabled={!detail.canRedispatch || Boolean(redispatchingIds[detail.id])}
                onPress={() => triggerRedispatch(detail.id, false)}
              >
                {redispatchingIds[detail.id] ? '唤起中...' : '重新唤起'}
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const tab = read(selectedTabAtom)
  const notice = read(noticeAtom)
  const pendingDeleteAccount = read(pendingDeleteAccountAtom)
  const pendingDeleteArchive = read(pendingDeleteArchiveAtom)
  const pendingUncertain = read(pendingUncertainRedispatchAtom)
  const busy = read(busyActionAtom)
  const badge = protectionBadge(snapshot?.secretProtection ?? null)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>IMAP Router</Heading>
          <Badge tone="neutral">{snapshot?.pluginVersion ?? PLUGIN_VERSION}</Badge>
        </Row>
        <Badge tone={badge.tone}>{badge.text}</Badge>
      </Row>

      <Row justify="between" align="center">
        <Text size="xs" muted>
          通用 IMAP 邮件路由、本地只读归档与受控 Orca Bot/Session 唤起。
        </Text>
        <Button
          size="xs"
          variant="ghost"
          icon="refresh"
          disabled={busy === 'protection'}
          onPress={refreshProtection}
        >
          复检钥匙串
        </Button>
      </Row>

      {snapshot?.secretProtection === 'unavailable' ? (
        <Callout tone="warning" title="安全存储提醒">
          未检测到可用的系统钥匙串（os-keyring），拒绝保存凭证或明文回退。
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone={notice.tone} title={notice.title}>
          {notice.message}
        </Callout>
      ) : null}

      {pendingDeleteAccount ? (
        <Card title="确认删除邮箱账号">
          <Stack gap="sm">
            <Callout tone="warning" title={`即将删除账号「${pendingDeleteAccount.label}」`}>
              历史本地归档与派发记录会保留；关联路由规则将同步清理。
            </Callout>
            <Checkbox
              label="同时删除关联的路由规则"
              checked={pendingDeleteAccount.removeLinkedRules}
              onChange={(v) =>
                set(pendingDeleteAccountAtom, { ...pendingDeleteAccount, removeLinkedRules: v })
              }
            />
            <Row gap="xs">
              <Button variant="outline" onPress={() => set(pendingDeleteAccountAtom, null)}>
                取消
              </Button>
              <Button tone="danger" onPress={confirmDeleteAccount}>
                确认删除账号
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {pendingDeleteArchive ? (
        <Card title="确认删除归档策略">
          <Stack gap="sm">
            <Callout tone="warning" title={`即将删除归档策略「${pendingDeleteArchive.name}」`}>
              若仍有规则引用该策略将被拒绝；历史本地归档包不受影响。
            </Callout>
            <Row gap="xs">
              <Button variant="outline" onPress={() => set(pendingDeleteArchiveAtom, null)}>
                取消
              </Button>
              <Button tone="danger" onPress={confirmDeleteArchiveProfile}>
                确认删除归档策略
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {pendingUncertain ? (
        <Card title="确认重复唤起风险">
          <Stack gap="sm">
            <Callout tone="warning" title="先前投递结果不确定">
              该记录先前状态为 uncertain，再次唤起可能导致下游重复收到消息。是否继续？
            </Callout>
            <Row gap="xs">
              <Button variant="outline" onPress={() => set(pendingUncertainRedispatchAtom, null)}>
                取消
              </Button>
              <Button
                tone="warning"
                onPress={() => triggerRedispatch(pendingUncertain.recordId, true)}
              >
                确认重新唤起
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {busy !== null ? <Spinner label="正在处理请求" labelHidden /> : null}

      <Tabs
        label="导航标签"
        value={tab}
        onChange={(value) => {
          set(selectedTabAtom, value as TabId)
          if (value === 'records') void refreshRecords(false)
          if (value === 'accounts') {
            void refreshAccounts(false)
            void refreshRules(false)
          }
          if (value === 'rules') {
            void refreshRules(false)
            void refreshArchiveProfiles()
          }
        }}
      >
        <Tab value="overview" label="概览" icon="activity">
          {renderOverviewTab()}
        </Tab>
        <Tab value="accounts" label="邮箱账号" icon="plug">
          {renderAccountsTab()}
        </Tab>
        <Tab value="rules" label="路由规则" icon="filter">
          {renderRulesTab()}
        </Tab>
        <Tab value="records" label="处理记录" icon="file-text">
          {renderRecordsTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
