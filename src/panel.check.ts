import { defineCheck } from 'orca/testing'
import {
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  type AccountPageDto,
  type ArchiveProfileListDto,
  type RecordPageDto,
  type RouterSnapshot,
  type RulePageDto
} from './types.ts'

function baseSnapshot(overrides: Partial<RouterSnapshot> = {}): RouterSnapshot {
  return {
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    configRevision: 1,
    secretProtection: 'os-keyring',
    workerState: 'idle',
    configuredAccountsCount: 0,
    enabledAccountsCount: 0,
    errorAccountsCount: 0,
    rulesCount: 0,
    archiveProfilesCount: 0,
    accounts: [],
    activeJobs: [],
    lastDiagnostic: null,
    configWarning: null,
    updatedAt: '2026-12-26T10:00:00.000Z',
    ...overrides
  }
}

const emptyAccounts: AccountPageDto = {
  items: [],
  total: 0,
  nextCursor: null,
  configRevision: 0
}

const emptyRules: RulePageDto = {
  items: [],
  total: 0,
  nextCursor: null,
  configRevision: 0
}

const emptyProfiles: ArchiveProfileListDto = {
  items: [],
  configRevision: 0
}

const emptyRecords: RecordPageDto = {
  items: [],
  total: 0,
  nextCursor: null
}

const syntheticDiagnosticSnapshot: RouterSnapshot = baseSnapshot({
  lastDiagnostic: {
    ok: true,
    tlsMode: 'tls',
    latencyMs: 182,
    exists: 12,
    uidValidity: 1001,
    uidNext: 113,
    idleSupported: false,
    recommendedMode: 'poll',
    recommendedModeReason: '服务器 CAPABILITY 未声明 IDLE，自动模式将按设定间隔定时轮询。',
    idHandshakeStatus: 'ok',
    dateRangeStatus: 'complete',
    dateRangeMatchCount: 2,
    errorCode: null,
    errorSummary: null,
    testedAt: '2026-12-26T09:05:00.000Z'
  }
})

export default defineCheck({
  fresh: {
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  },
  protectionUnavailable: {
    results: {
      'secrets.protection': { status: 'unavailable' }
    }
  },
  diagnosticSuccess: {
    results: {
      'secrets.protection': { status: 'os-keyring' }
    },
    requests: {
      'router.getSnapshot': syntheticDiagnosticSnapshot,
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  },
  configuredIdle: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot({
        workerState: 'running',
        configuredAccountsCount: 1,
        enabledAccountsCount: 1,
        accounts: [
          {
            accountId: 'acc-idle',
            label: '合成实时账号',
            enabled: true,
            syncMode: 'auto',
            effectiveMode: 'idle',
            effectiveModeReason: 'server_supports_idle',
            effectiveModeLabel: 'IDLE 实时推送 + 轮询兜底',
            state: 'idling',
            watchedFolderCount: 1,
            idleSupported: true,
            attempt: 0,
            lastCheckAt: '2026-12-26T10:00:00.000Z',
            lastSuccessAt: '2026-12-26T10:00:00.000Z',
            nextRetryAt: null,
            errorSummary: null
          }
        ]
      }),
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  },
  configuredPolling: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot({
        workerState: 'running',
        configuredAccountsCount: 1,
        enabledAccountsCount: 1,
        accounts: [
          {
            accountId: 'acc-poll',
            label: '合成轮询账号',
            enabled: true,
            syncMode: 'auto',
            effectiveMode: 'poll',
            effectiveModeReason: 'server_no_idle',
            effectiveModeLabel: '服务器未声明 IDLE，已降级定时轮询',
            state: 'polling',
            watchedFolderCount: 1,
            idleSupported: false,
            attempt: 0,
            lastCheckAt: '2026-12-26T10:00:00.000Z',
            lastSuccessAt: '2026-12-26T10:00:00.000Z',
            nextRetryAt: null,
            errorSummary: null
          }
        ]
      }),
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  },
  multiFolderPolling: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot({
        workerState: 'running',
        configuredAccountsCount: 1,
        enabledAccountsCount: 1,
        accounts: [
          {
            accountId: 'acc-multi',
            label: '合成多文件夹账号',
            enabled: true,
            syncMode: 'auto',
            effectiveMode: 'poll',
            effectiveModeReason: 'multi_folder_poll',
            effectiveModeLabel: '多文件夹监听，已降级单连接定时轮询',
            state: 'polling',
            watchedFolderCount: 3,
            idleSupported: true,
            attempt: 0,
            lastCheckAt: '2026-12-26T10:00:00.000Z',
            lastSuccessAt: '2026-12-26T10:00:00.000Z',
            nextRetryAt: null,
            errorSummary: null
          }
        ]
      }),
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  },
  authenticationFailed: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot({
        workerState: 'error',
        configuredAccountsCount: 1,
        enabledAccountsCount: 1,
        errorAccountsCount: 1,
        accounts: [
          {
            accountId: 'acc-auth',
            label: '合成异常账号',
            enabled: true,
            syncMode: 'auto',
            effectiveMode: 'poll',
            effectiveModeReason: 'detecting',
            effectiveModeLabel: '检测中（等待首次能力握手）',
            state: 'auth_failed',
            watchedFolderCount: 1,
            idleSupported: null,
            attempt: 3,
            lastCheckAt: '2026-12-26T10:00:00.000Z',
            lastSuccessAt: null,
            nextRetryAt: null,
            errorSummary: '邮箱认证失败，已熔断暂停监听；请核对或更新授权码。'
          }
        ]
      }),
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  },
  emptyRuleConfirmation: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot({ rulesCount: 1 }),
      'router.listAccounts': emptyAccounts,
      'router.listRules': {
        items: [
          {
            id: 'rule-all',
            name: '合成兜底规则',
            enabled: true,
            priority: 100,
            accountId: 'acc-idle',
            folderIds: [],
            allowedSenders: [],
            blockedSenders: [],
            matchMode: 'all',
            conditions: [],
            archiveProfileId: 'profile-1',
            markAsRead: false,
            target: { id: 't-local', kind: 'local', notify: true }
          }
        ],
        total: 1,
        nextCursor: null,
        configRevision: 1
      },
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  },
  recordsWithIssues: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot(),
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': {
        items: [
          {
            id: 'rec-uncertain',
            archiveId: 'arc-1',
            accountId: 'acc-idle',
            ruleId: 'rule-1',
            targetKind: 'bot',
            targetSummary: 'Bot: demo（新建会话）',
            status: 'uncertain',
            markAsReadStatus: 'skipped',
            truncated: false,
            attempt: 1,
            parentRecordId: null,
            errorCode: 'cli_timeout',
            errorSummary: 'Orca CLI 派发超时，投递状态不确定。',
            markAsReadErrorSummary: '派发未确认成功，保持未读。',
            createdAt: '2026-12-26T09:30:00.000Z',
            updatedAt: '2026-12-26T09:30:30.000Z'
          },
          {
            id: 'rec-truncated',
            archiveId: 'arc-2',
            accountId: 'acc-idle',
            ruleId: 'rule-1',
            targetKind: 'local',
            targetSummary: '仅本地归档（通知）',
            status: 'accepted',
            markAsReadStatus: 'failed',
            truncated: true,
            attempt: 1,
            parentRecordId: null,
            errorCode: null,
            errorSummary: null,
            markAsReadErrorSummary: '归档存在截断，默认保持未读。',
            createdAt: '2026-12-26T09:00:00.000Z',
            updatedAt: '2026-12-26T09:00:05.000Z'
          }
        ],
        total: 2,
        nextCursor: null
      }
    }
  },
  backfillIncomplete: {
    results: { 'secrets.protection': { status: 'os-keyring' } },
    requests: {
      'router.getSnapshot': baseSnapshot({
        activeJobs: [
          {
            jobId: 'job-bf-1',
            kind: 'backfill',
            accountId: 'acc-poll',
            status: 'incomplete',
            processedCount: 20,
            archivedCount: 5,
            dispatchedCount: 0,
            skippedDuplicateCount: 15,
            failedCount: 0,
            summary: '补扫未完成（超出预算或部分异常）：命中区间 40，新增归档 5，去重 15。',
            errorSummary: '补扫超出时间预算或部分失败，可缩小日期范围重试。',
            startedAt: '2026-12-26T09:50:00.000Z',
            updatedAt: '2026-12-26T09:51:00.000Z',
            finishedAt: '2026-12-26T09:51:00.000Z'
          }
        ]
      }),
      'router.listAccounts': emptyAccounts,
      'router.listRules': emptyRules,
      'router.listArchiveProfiles': emptyProfiles,
      'router.listRecords': emptyRecords
    }
  }
})
