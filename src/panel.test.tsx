import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import {
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  type AccountEditDto,
  type AccountPageDto,
  type ArchiveProfileListDto,
  type RecordDetailDto,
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

const emptyAccounts: AccountPageDto = { items: [], total: 0, nextCursor: null, configRevision: 1 }
const emptyRules: RulePageDto = { items: [], total: 0, nextCursor: null, configRevision: 1 }
const emptyProfiles: ArchiveProfileListDto = { items: [], configRevision: 1 }
const emptyRecords: RecordPageDto = { items: [], total: 0, nextCursor: null }

test('renders all 4 Simplified Chinese tabs cleanly with zero errors or refusals', async () => {
  const host = mockHost({
    requests: {
      'router.getSnapshot': () =>
        baseSnapshot({
          workerState: 'running',
          configuredAccountsCount: 1,
          enabledAccountsCount: 1,
          accounts: [
            {
              accountId: 'acc-1',
              label: '合成主邮箱',
              enabled: true,
              syncMode: 'auto',
              effectiveMode: 'poll',
              effectiveModeReason: 'detecting',
              effectiveModeLabel: '检测中（等待首次能力握手）',
              state: 'connecting',
              watchedFolderCount: 1,
              idleSupported: null,
              attempt: 0,
              lastCheckAt: null,
              lastSuccessAt: null,
              nextRetryAt: null,
              errorSummary: null
            }
          ]
        }),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': () => emptyAccounts,
      'router.listRules': () => emptyRules,
      'router.listArchiveProfiles': () => emptyProfiles,
      'router.listRecords': () => emptyRecords
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '系统钥匙串可用' }))
  const accCard = view.find({ label: '合成主邮箱' })
  assert.ok(accCard)
  assert.equal(accCard.props.description, '检测中（等待首次能力握手）')

  await view.select({ label: '导航标签' }, 'accounts')
  assert.ok(view.find({ text: '新建账号' }))

  await view.select({ label: '导航标签' }, 'rules')
  assert.ok(view.find({ text: '新建规则' }))

  await view.select({ label: '导航标签' }, 'records')
  assert.ok(view.find({ label: '筛选处理记录' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('preserves account draft during background snapshot broadcasts and warns on identity change', async () => {
  const editDto: AccountEditDto = {
    id: 'acc-1',
    label: '原始账号',
    enabled: true,
    preset: '163',
    host: 'imap.163.com',
    port: 993,
    tlsMode: 'tls',
    username: 'user@example.invalid',
    sendImapId: true,
    syncMode: 'auto',
    pollIntervalMinutes: 5,
    folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
    hasPassword: true,
    hasProxyAuth: false
  }

  let savedPassword: string | undefined
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot({ configRevision: 1 }),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': () => ({
        items: [
          {
            id: 'acc-1',
            label: '原始账号',
            enabled: true,
            preset: '163',
            tlsMode: 'tls',
            sendImapId: true,
            syncMode: 'auto',
            pollIntervalMinutes: 5,
            folderCount: 1,
            enabledFolderCount: 1,
            folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
            hasProxy: false,
            runtime: null
          }
        ],
        total: 1,
        nextCursor: null,
        configRevision: 1
      }),
      'router.getAccount': () => ({ account: editDto, configRevision: 1 }),
      'router.saveAccount': (input) => {
        savedPassword = input.password
        return {
          status: 'conflict',
          currentRevision: 5,
          message: '配置已被更新'
        }
      },
      'router.listRules': () => emptyRules,
      'router.listArchiveProfiles': () => emptyProfiles,
      'router.listRecords': () => emptyRecords
    }
  })

  const view = await mount(panel, { host })
  await view.select({ label: '导航标签' }, 'accounts')
  await view.press({ text: '编辑' })
  await view.type({ label: '账号名称' }, '编辑中名称', { replace: true })
  await view.type({ label: 'IMAP 服务器' }, 'imap.other.example.invalid', { replace: true })
  assert.ok(view.find({ label: '需要重新输入授权码' }))

  // Background snapshot update must NOT wipe editing draft.
  await view.post('router.snapshotChanged', baseSnapshot({ configRevision: 5 }))
  assert.equal(view.valueOf({ label: '账号名称' }), '编辑中名称')

  await view.type({ label: '授权码输入框' }, 'fresh-secret-code', { replace: true })
  await view.press({ text: '保存账号' })

  assert.equal(savedPassword, 'fresh-secret-code')
  assert.equal(view.valueOf({ label: '授权码输入框' }), '')
  assert.ok(view.find({ label: /配置版本冲突/ }))
  assert.ok(view.find({ text: '采用最新版本 v5 并重试提交' }))
  assert.equal(view.valueOf({ label: '账号名称' }), '编辑中名称')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('requires blocking Card/Callout confirmation before saving empty-condition rule', async () => {
  let saveCalls = 0
  let receivedDigest: string | undefined
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot({ configRevision: 2 }),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': () => ({
        items: [
          {
            id: 'acc-1',
            label: '主账号',
            enabled: true,
            preset: '163',
            tlsMode: 'tls',
            sendImapId: true,
            syncMode: 'manual',
            pollIntervalMinutes: 5,
            folderCount: 1,
            enabledFolderCount: 1,
            folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
            hasProxy: false,
            runtime: null
          }
        ],
        total: 1,
        nextCursor: null,
        configRevision: 2
      }),
      'router.listArchiveProfiles': () => ({
        items: [
          {
            id: 'prof-1',
            name: '默认归档',
            rootDirectory: '/archive-root',
            subdirectoryTemplate: '{YYYY-MM}/{shortId}',
            extractLinks: true,
            saveInlineParts: false,
            maxMessageBytes: 32 * 1024 * 1024
          }
        ],
        configRevision: 2
      }),
      'router.listRules': () => ({ items: [], total: 0, nextCursor: null, configRevision: 2 }),
      'router.listRecords': () => emptyRecords,
      'router.saveRule': (input) => {
        saveCalls += 1
        if (!input.emptyConditionConfirmation) {
          return {
            status: 'confirmation_required',
            digest: 'digest-abc',
            revision: 2,
            message: '当前规则没有任何筛选条件，将处理所选范围内的全部邮件。'
          }
        }
        receivedDigest = input.emptyConditionConfirmation.digest
        return {
          status: 'saved',
          configRevision: 3,
          rule: {
            ...input.rule,
            target: { id: 't-1', kind: 'local', notify: true }
          }
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.select({ label: '导航标签' }, 'rules')
  await view.press({ text: '新建规则' })
  await view.type({ label: '规则名称' }, '全部邮件归档', { replace: true })
  await view.press({ text: '保存规则' })

  assert.equal(saveCalls, 1)
  assert.ok(view.find({ label: '空条件规则风险提醒' }))
  assert.ok(view.find({ text: '确认保存全部邮件规则' }))
  // Major 11: editing input and switching away must stay locked while empty_rule confirmation is pending.
  assert.equal(view.find({ label: '规则名称' })?.disabled, true)
  await view.select({ label: '导航标签' }, 'overview')
  await view.select({ label: '导航标签' }, 'rules')
  assert.ok(view.find({ label: '空条件规则风险提醒' }))

  await view.press({ text: '确认保存全部邮件规则' })
  assert.equal(saveCalls, 2)
  assert.equal(receivedDigest, 'digest-abc')
  assert.ok(view.find({ label: '规则已保存' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows clipboard fallback input and requires confirmation before redispatching uncertain record', async () => {
  const detail: RecordDetailDto = {
    id: 'rec-u',
    archiveId: 'a'.repeat(64),
    accountId: 'acc-1',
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
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:00:10.000Z',
    archiveDir: '/archive-root/2026-12/rec-u',
    metaPath: '/archive-root/2026-12/rec-u/mail-meta.json',
    folderId: 'inbox',
    uidValidity: 10,
    uid: 5,
    receiptId: null,
    hasRetryRequestId: false,
    canRedispatch: true,
    isUncertain: true,
    targetSnapshot: {
      id: 't-1',
      kind: 'bot',
      botName: 'demo',
      chatMode: 'new',
      promptTemplate: 'Handle {archiveDir}'
    }
  }

  let confirmedRedispatch = false
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot(),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': () => emptyAccounts,
      'router.listRules': () => emptyRules,
      'router.listArchiveProfiles': () => emptyProfiles,
      'router.listRecords': () => ({
        items: [detail],
        total: 1,
        nextCursor: null
      }),
      'router.getRecord': () => detail,
      'router.copyArchivePath': () => ({
        copied: false,
        path: detail.archiveDir,
        reason: 'clipboard_unavailable'
      }),
      'router.redispatch': (input) => {
        if (!input.confirmUncertain) {
          return {
            status: 'rejected',
            reason: 'confirmation_required',
            message: '先前投递结果不确定，请确认可能重复唤起。'
          }
        }
        confirmedRedispatch = true
        return {
          status: 'accepted',
          recordId: 'rec-u-2',
          parentRecordId: 'rec-u',
          errorSummary: null
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.select({ label: '导航标签' }, 'records')
  await view.press({ text: '查看详情' })
  assert.ok(view.find({ label: '可能重复唤起' }))

  await view.press({ text: '复制归档路径' })
  assert.equal(view.valueOf({ label: '归档路径（请手动复制）' }), '/archive-root/2026-12/rec-u')

  await view.press({ text: '重新唤起' })
  assert.ok(view.find({ label: '确认重复唤起风险' }))
  await view.press({ text: '确认重新唤起' })
  assert.equal(confirmedRedispatch, true)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('merges jobChanged terminal state over stale snapshotChanged, handles write rejections, and deletes archive profile with in_use guard', async () => {
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot({ configRevision: 1 }),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': () => emptyAccounts,
      'router.listArchiveProfiles': () => ({
        items: [
          {
            id: 'prof-1',
            name: '默认归档',
            rootDirectory: '/archive-root',
            subdirectoryTemplate: '{YYYY-MM}/{shortId}',
            extractLinks: true,
            saveInlineParts: false,
            maxMessageBytes: 32 * 1024 * 1024
          }
        ],
        configRevision: 3
      }),
      'router.listRules': () => ({
        items: [
          {
            id: 'r-1',
            name: '规则一',
            enabled: true,
            priority: 10,
            accountId: 'acc-1',
            folderIds: [],
            allowedSenders: [],
            blockedSenders: [],
            matchMode: 'all',
            conditions: [{ field: 'subject', operator: 'contains', value: 'x' }],
            archiveProfileId: 'prof-1',
            markAsRead: false,
            target: { id: 't-1', kind: 'local', notify: true }
          },
          {
            id: 'r-2',
            name: '规则二',
            enabled: true,
            priority: 20,
            accountId: 'acc-1',
            folderIds: [],
            allowedSenders: [],
            blockedSenders: [],
            matchMode: 'all',
            conditions: [{ field: 'subject', operator: 'contains', value: 'y' }],
            archiveProfileId: 'prof-1',
            markAsRead: false,
            target: { id: 't-2', kind: 'local', notify: true }
          }
        ],
        total: 2,
        nextCursor: null,
        configRevision: 3
      }),
      'router.listRecords': () => emptyRecords,
      'router.deleteArchiveProfile': () => ({
        status: 'in_use',
        message: '该归档策略仍被规则引用'
      }),
      'router.deleteRule': () => {
        throw new Error('simulated transport failure')
      }
    }
  })

  const view = await mount(panel, { host })
  // Major 7: terminal jobChanged must not be downgraded by older running snapshotChanged.
  await view.post('router.jobChanged', {
    jobId: 'job-1',
    kind: 'check_now',
    accountId: 'acc-1',
    status: 'completed',
    processedCount: 2,
    archivedCount: 1,
    dispatchedCount: 1,
    skippedDuplicateCount: 0,
    failedCount: 0,
    summary: '检查已完成',
    errorSummary: null,
    startedAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:10.000Z',
    finishedAt: '2026-12-26T10:00:10.000Z'
  })
  await view.post('router.snapshotChanged', {
    ...baseSnapshot({ configRevision: 1 }),
    activeJobs: [
      {
        jobId: 'job-1',
        kind: 'check_now',
        accountId: 'acc-1',
        status: 'running',
        processedCount: 0,
        archivedCount: 0,
        dispatchedCount: 0,
        skippedDuplicateCount: 0,
        failedCount: 0,
        summary: '旧运行中状态',
        errorSummary: null,
        startedAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:00:05.000Z',
        finishedAt: null
      }
    ]
  })
  assert.ok(view.find({ label: /已完成/ }))
  assert.equal(view.find({ label: /执行中/ }), null)

  // Major 6 & Major 11: delete rule catch + delete archive profile in_use warning.
  await view.select({ label: '导航标签' }, 'rules')
  const delButtons = view.findAll({ text: '删除' })
  assert.equal(delButtons.length, 3)
  await view.press(delButtons[0])
  assert.ok(view.find({ label: '删除规则失败' }))
  await view.press(delButtons[2])
  assert.ok(view.find({ label: '确认删除归档策略' }))
  await view.press({ text: '确认删除归档策略' })
  assert.ok(view.find({ label: '归档策略正在使用中' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('links backfill Select controls by account, renders in-place backfill job status, and notifies on terminal jobChanged', async () => {
  const backfillCalls: Array<Record<string, unknown>> = []
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot({ configRevision: 2 }),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': () => ({
        items: [
          {
            id: 'acc-disabled',
            label: '停用账号',
            enabled: false,
            preset: '163',
            tlsMode: 'tls',
            sendImapId: true,
            syncMode: 'poll',
            pollIntervalMinutes: 10,
            folderCount: 1,
            enabledFolderCount: 1,
            folders: [{ id: 'f-disabled', name: 'INBOX', enabled: true }],
            hasProxy: false,
            runtime: null
          },
          {
            id: 'acc-1',
            label: '主用 163',
            enabled: true,
            preset: '163',
            tlsMode: 'tls',
            sendImapId: true,
            syncMode: 'poll',
            pollIntervalMinutes: 10,
            folderCount: 2,
            enabledFolderCount: 1,
            folders: [
              { id: 'f-off', name: 'Drafts', enabled: false },
              { id: 'f-inbox', name: 'INBOX', enabled: true }
            ],
            hasProxy: false,
            runtime: null
          },
          {
            id: 'acc-2',
            label: '备用邮箱',
            enabled: true,
            preset: 'qq',
            tlsMode: 'tls',
            sendImapId: false,
            syncMode: 'auto',
            pollIntervalMinutes: 5,
            folderCount: 1,
            enabledFolderCount: 1,
            folders: [{ id: 'f-alt', name: 'Archive', enabled: true }],
            hasProxy: false,
            runtime: null
          }
        ],
        total: 3,
        nextCursor: null,
        configRevision: 2
      }),
      'router.listRules': () => ({
        items: [
          {
            id: 'r-acc1',
            name: '主用规则',
            enabled: true,
            priority: 10,
            accountId: 'acc-1',
            folderIds: [],
            allowedSenders: [],
            blockedSenders: [],
            matchMode: 'all',
            conditions: [{ field: 'subject', operator: 'contains', value: 'bill' }],
            archiveProfileId: 'prof-1',
            markAsRead: false,
            target: { id: 't-1', kind: 'local', notify: true }
          },
          {
            id: 'r-acc2',
            name: '备用规则',
            enabled: true,
            priority: 20,
            accountId: 'acc-2',
            folderIds: [],
            allowedSenders: [],
            blockedSenders: [],
            matchMode: 'all',
            conditions: [{ field: 'subject', operator: 'contains', value: 'note' }],
            archiveProfileId: 'prof-1',
            markAsRead: false,
            target: { id: 't-2', kind: 'local', notify: true }
          }
        ],
        total: 2,
        nextCursor: null,
        configRevision: 2
      }),
      'router.listArchiveProfiles': () => emptyProfiles,
      'router.listRecords': () => emptyRecords,
      'router.backfill': (input) => {
        backfillCalls.push(input)
        return { jobId: 'job-bf-live', status: 'queued' }
      },
      'router.checkNow': () => ({ jobId: 'job-ck-live', status: 'queued' })
    }
  })

  const view = await mount(panel, { host })
  await view.select({ label: '导航标签' }, 'accounts')

  // Defaults to the first enabled account and its first enabled folder.
  assert.equal(view.valueOf({ label: '补扫账号' }), 'acc-1')
  assert.equal(view.valueOf({ label: '补扫文件夹' }), 'f-inbox')
  assert.equal(view.valueOf({ label: '限定规则（可选，仍按全量独占语义判定）' }), 'all')

  // Select account-1 rule, then switch account -> folder updates & rule resets to all.
  await view.select({ label: '限定规则（可选，仍按全量独占语义判定）' }, 'rule:r-acc1')
  assert.equal(view.valueOf({ label: '限定规则（可选，仍按全量独占语义判定）' }), 'rule:r-acc1')
  await view.select({ label: '补扫账号' }, 'acc-2')
  assert.equal(view.valueOf({ label: '补扫文件夹' }), 'f-alt')
  assert.equal(view.valueOf({ label: '限定规则（可选，仍按全量独占语义判定）' }), 'all')
  const ruleSelect = view.find({ label: '限定规则（可选，仍按全量独占语义判定）' })
  const ruleOptionValues = ((ruleSelect?.props.options ?? []) as Array<{ value: string }>).map(
    (o) => o.value
  )
  assert.deepEqual(ruleOptionValues, ['all', 'rule:r-acc2'])

  await view.select({ label: '限定规则（可选，仍按全量独占语义判定）' }, 'rule:r-acc2')
  await view.type({ label: '起始日期' }, '2026-12-01', { replace: true })
  await view.type({ label: '结束日期' }, '2026-12-05', { replace: true })
  await view.press({ text: '提交区间补扫' })

  assert.equal(backfillCalls.length, 1)
  assert.deepEqual(backfillCalls[0], {
    accountId: 'acc-2',
    folderId: 'f-alt',
    dateSince: '2026-12-01',
    dateUntil: '2026-12-05',
    targetRuleId: 'r-acc2'
  })

  // Queued/running backfill renders in-place inside the accounts tab.
  await view.post('router.jobChanged', {
    jobId: 'job-bf-live',
    kind: 'backfill',
    accountId: 'acc-2',
    status: 'running',
    processedCount: 3,
    archivedCount: 1,
    dispatchedCount: 1,
    skippedDuplicateCount: 1,
    failedCount: 0,
    summary: '正在补扫 2026-12-01 至 2026-12-05…',
    errorSummary: null,
    startedAt: '2026-12-27T02:00:00.000Z',
    updatedAt: '2026-12-27T02:00:01.000Z',
    finishedAt: null
  })
  assert.ok(view.find({ text: '最近补扫任务' }))
  assert.ok(view.find({ text: '执行中' }))

  // Terminal failure updates both in-place card and top noticeAtom.
  await view.post('router.jobChanged', {
    jobId: 'job-bf-live',
    kind: 'backfill',
    accountId: 'acc-2',
    status: 'failed',
    processedCount: 3,
    archivedCount: 1,
    dispatchedCount: 1,
    skippedDuplicateCount: 1,
    failedCount: 1,
    summary: '区间补扫失败。',
    errorSummary: 'IMAP 连接已断开且重连后仍失败',
    startedAt: '2026-12-27T02:00:00.000Z',
    updatedAt: '2026-12-27T02:00:02.000Z',
    finishedAt: '2026-12-27T02:00:02.000Z'
  })
  assert.ok(view.find({ text: '失败' }))
  assert.ok(
    view.find({
      type: 'Callout',
      label: '区间补扫失败',
      text: /IMAP 连接已断开且重连后仍失败/
    })
  )
  assert.ok(
    view.find({
      type: 'Callout',
      label: '补扫异常说明',
      text: /IMAP 连接已断开且重连后仍失败/
    })
  )
  assert.ok(view.find({ label: '补扫统计' }))

  // Tracked check_now completion also updates top noticeAtom.
  await view.post('router.snapshotChanged', {
    ...baseSnapshot({ configRevision: 2 }),
    accounts: [
      {
        accountId: 'acc-2',
        label: '备用邮箱',
        enabled: true,
        syncMode: 'auto',
        effectiveMode: 'poll',
        effectiveModeReason: 'configured_poll',
        effectiveModeLabel: '按配置使用定时轮询',
        state: 'polling',
        watchedFolderCount: 1,
        idleSupported: false,
        attempt: 0,
        lastCheckAt: null,
        lastSuccessAt: null,
        nextRetryAt: null,
        errorSummary: null
      }
    ]
  })
  await view.select({ label: '导航标签' }, 'overview')
  await view.press({ text: '立即检查' })
  await view.post('router.jobChanged', {
    jobId: 'job-ck-live',
    kind: 'check_now',
    accountId: 'acc-2',
    status: 'completed',
    processedCount: 2,
    archivedCount: 1,
    dispatchedCount: 1,
    skippedDuplicateCount: 0,
    failedCount: 0,
    summary: '检查完成：扫描 2，归档 1，派发 1，去重 0。',
    errorSummary: null,
    startedAt: '2026-12-27T02:01:00.000Z',
    updatedAt: '2026-12-27T02:01:01.000Z',
    finishedAt: '2026-12-27T02:01:01.000Z'
  })
  assert.ok(view.find({ label: '立即检查已完成' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('blocks wrong-account backfill when selected account is on unloaded page, encodes __all__ rule safely, scopes recent backfill by account, and notifies via snapshotChanged', async () => {
  const backfillCalls: Array<Record<string, unknown>> = []
  let allowSecondPage = false
  const host = mockHost({
    requests: {
      'router.getSnapshot': () =>
        baseSnapshot({
          configRevision: 2,
          accounts: [
            {
              accountId: 'acc-page2',
              label: '第二页账号',
              enabled: true,
              syncMode: 'poll',
              effectiveMode: 'poll',
              effectiveModeReason: 'configured_poll',
              effectiveModeLabel: '按配置使用定时轮询',
              state: 'polling',
              watchedFolderCount: 1,
              idleSupported: false,
              attempt: 0,
              lastCheckAt: null,
              lastSuccessAt: null,
              nextRetryAt: null,
              errorSummary: null
            }
          ]
        }),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.listAccounts': (input) => {
        if (input?.cursor === 'p2' && allowSecondPage) {
          return {
            items: [
              {
                id: 'acc-page2',
                label: '第二页账号',
                enabled: true,
                preset: '163',
                tlsMode: 'tls',
                sendImapId: true,
                syncMode: 'poll',
                pollIntervalMinutes: 10,
                folderCount: 1,
                enabledFolderCount: 1,
                folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
                hasProxy: false,
                runtime: null
              }
            ],
            total: 2,
            nextCursor: null,
            configRevision: 2
          }
        }
        return {
          items: [
            {
              id: 'acc-page1',
              label: '第一页账号',
              enabled: true,
              preset: '163',
              tlsMode: 'tls',
              sendImapId: true,
              syncMode: 'poll',
              pollIntervalMinutes: 10,
              folderCount: 1,
              enabledFolderCount: 1,
              folders: [{ id: 'inbox', name: 'INBOX', enabled: true }],
              hasProxy: false,
              runtime: null
            }
          ],
          total: 2,
          nextCursor: 'p2',
          configRevision: 2
        }
      },
      'router.listRules': () => ({
        items: [
          {
            id: '__all__',
            name: '名为双下划线all的规则',
            enabled: true,
            priority: 10,
            accountId: 'acc-page2',
            folderIds: [],
            allowedSenders: [],
            blockedSenders: [],
            matchMode: 'all',
            conditions: [{ field: 'subject', operator: 'contains', value: 'z' }],
            archiveProfileId: 'prof-1',
            markAsRead: false,
            target: { id: 't-1', kind: 'local', notify: true }
          }
        ],
        total: 1,
        nextCursor: null,
        configRevision: 2
      }),
      'router.listArchiveProfiles': () => emptyProfiles,
      'router.listRecords': () => emptyRecords,
      'router.backfill': (input) => {
        backfillCalls.push(input)
        return { jobId: 'job-snap-only', status: 'queued' }
      }
    }
  })

  const view = await mount(panel, { host })
  // Simulate overview jump to page-2 account while page-2 is not loaded yet.
  await view.press({ text: '区间补扫' })
  // Since mock returns nextCursor='p2' again without allowSecondPage, guard keeps account unloaded and blocks submit!
  // Now test the explicit guard state before allowSecondPage flips.
  assert.ok(view.find({ label: '补扫选择待确认' }))
  assert.equal(view.find({ text: '提交区间补扫' })?.disabled, true)
  assert.equal(backfillCalls.length, 0)

  // Allow page 2 to load, click "加载更多账号", and verify exact account + '__all__' rule ID submit.
  allowSecondPage = true
  await view.press({ text: '加载更多账号' })
  assert.equal(view.valueOf({ label: '补扫账号' }), 'acc-page2')
  assert.equal(view.valueOf({ label: '补扫文件夹' }), 'inbox')
  await view.select({ label: '限定规则（可选，仍按全量独占语义判定）' }, 'rule:__all__')
  await view.type({ label: '起始日期' }, '2026-12-01', { replace: true })
  await view.type({ label: '结束日期' }, '2026-12-02', { replace: true })
  await view.press({ text: '提交区间补扫' })
  assert.deepEqual(backfillCalls, [
    {
      accountId: 'acc-page2',
      folderId: 'inbox',
      dateSince: '2026-12-01',
      dateUntil: '2026-12-02',
      targetRuleId: '__all__'
    }
  ])

  // M-06: terminal state delivered only via router.snapshotChanged MUST update top noticeAtom.
  await view.post('router.snapshotChanged', {
    ...baseSnapshot({ configRevision: 2 }),
    activeJobs: [
      {
        jobId: 'job-snap-only',
        kind: 'backfill',
        accountId: 'acc-page2',
        status: 'completed',
        processedCount: 1,
        archivedCount: 1,
        dispatchedCount: 0,
        skippedDuplicateCount: 0,
        failedCount: 0,
        summary: '补扫完成：命中区间 1，新增归档 1，派发 0，去重 0。',
        errorSummary: null,
        startedAt: '2026-12-27T02:10:00.000Z',
        updatedAt: '2026-12-27T02:10:02.000Z',
        finishedAt: '2026-12-27T02:10:02.000Z'
      }
    ]
  })
  assert.ok(view.find({ type: 'Callout', label: '区间补扫已完成' }))
  assert.ok(view.find({ text: /账号：第二页账号/ }))

  // m-03: switching to acc-page1 hides acc-page2's backfill stats.
  await view.select({ label: '补扫账号' }, 'acc-page1')
  assert.equal(view.find({ text: '最近补扫任务' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
