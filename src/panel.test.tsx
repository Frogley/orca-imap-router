import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { PLUGIN_VERSION, PROTOCOL_VERSION, type RouterSnapshot } from './types.ts'

function baseSnapshot(secretProtection: 'os-keyring' | 'unavailable'): RouterSnapshot {
  return {
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    secretProtection,
    configuredAccountsCount: 0,
    lastDiagnostic: null
  }
}

test('renders Chinese diagnostic panel, clears password on submit, and shows IDLE status', async () => {
  let receivedHost = ''
  let receivedPassword = ''

  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot('os-keyring'),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.testConnection': (input) => {
        receivedHost = input.host
        receivedPassword = input.password
        return {
          ok: true,
          host: input.host,
          port: input.port,
          tlsMode: input.tlsMode,
          folder: input.folder,
          latencyMs: 120,
          exists: 3,
          uidValidity: 99,
          uidNext: 10,
          idleSupported: false,
          recommendedMode: 'poll',
          recommendedModeReason: '服务器 CAPABILITY 未声明 IDLE，自动模式将定时轮询。',
          idHandshake: { attempted: true, status: 'ok', detail: null },
          dateRangeStatus: 'not_requested',
          dateRangeMatchCount: null,
          dateRangeError: null,
          previews: [
            {
              uid: 9,
              subject: '合成摘要邮件',
              fromAddress: 'sender@example.invalid',
              headerDate: null,
              internalDate: null,
              sizeBytes: 512,
              structureStatus: 'available',
              attachmentCount: 1
            }
          ],
          errorCode: null,
          error: null,
          testedAt: '2026-12-15T10:00:00.000Z'
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '系统钥匙串可用' }))

  await view.type({ label: '用户名 / 邮箱' }, 'user@example.invalid', { replace: true })
  await view.type({ label: '授权码 / 密码' }, 'temp-auth-code', { replace: true })
  await view.type(
    { label: '代理地址（可选）' },
    'socks5://demo:secret@127.0.0.1:1080',
    { replace: true }
  )
  await view.press({ text: '执行只读诊断' })

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.equal(receivedHost, 'imap.163.com')
  assert.equal(receivedPassword, 'temp-auth-code')
  assert.equal(view.valueOf({ label: '授权码 / 密码' }), '')
  assert.equal(view.valueOf({ label: '代理地址（可选）' }), '')
  assert.ok(view.find({ text: '不支持 IDLE（将自动轮询）' }))
  assert.ok(view.find({ label: '合成摘要邮件' }))
  await view.unmount()
})

test('shows unavailable warning and switches preset fields cleanly', async () => {
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot('unavailable'),
      'router.checkProtection': () => ({ status: 'unavailable' })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '安全存储不可用' }))
  assert.ok(view.find({ label: '安全存储提醒' }))

  await view.select({ label: '邮箱预设' }, 'gmail')
  assert.equal(view.valueOf({ label: 'IMAP 服务器' }), 'imap.gmail.com')
  assert.equal(view.valueOf({ label: '端口' }), '993')

  const updatedSnapshot: RouterSnapshot = {
    ...baseSnapshot('os-keyring')
  }
  await view.post('router.snapshotChanged', updatedSnapshot)
  assert.ok(view.find({ text: '系统钥匙串可用' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('does not let slow diagnostic response overwrite newer pushed snapshot', async () => {
  let viewRef: Awaited<ReturnType<typeof mount>> | null = null
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot('os-keyring'),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.testConnection': async () => {
        // Trigger a newer pushed snapshot without awaiting settled(), then return the stale response.
        void viewRef?.post('router.snapshotChanged', {
          ...baseSnapshot('os-keyring'),
          lastDiagnostic: {
            ok: true,
            host: 'imap.example.invalid',
            port: 993,
            tlsMode: 'tls',
            folder: 'INBOX',
            latencyMs: 50,
            exists: 1,
            uidValidity: 10,
            uidNext: 11,
            idleSupported: true,
            recommendedMode: 'idle',
            recommendedModeReason: 'new',
            idHandshake: { attempted: false, status: 'skipped', detail: null },
            dateRangeStatus: 'not_requested',
            dateRangeMatchCount: null,
            dateRangeError: null,
            previews: [
              {
                uid: 10,
                subject: '最新推送摘要',
                fromAddress: 'sender@example.invalid',
                headerDate: null,
                internalDate: null,
                sizeBytes: 100,
                structureStatus: 'available',
                attachmentCount: 0
              }
            ],
            errorCode: null,
            error: null,
            testedAt: '2026-12-15T10:01:00.000Z'
          }
        })
        await new Promise((resolve) => setTimeout(resolve, 20))
        return {
          ok: false,
          host: 'imap.163.com',
          port: 993,
          tlsMode: 'tls',
          folder: 'INBOX',
          latencyMs: 900,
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
          errorCode: 'timeout',
          error: 'stale failure',
          testedAt: '2026-12-15T10:00:00.000Z'
        }
      }
    }
  })

  const view = await mount(panel, { host })
  viewRef = view
  await view.type({ label: '用户名 / 邮箱' }, 'user@example.invalid', { replace: true })
  await view.type({ label: '授权码 / 密码' }, 'temp-pass', { replace: true })
  await view.press({ text: '执行只读诊断' })

  assert.ok(view.find({ label: '最新推送摘要' }))
  assert.equal(view.find({ text: /stale failure/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('validates required diagnostic fields and clears password when request fails', async () => {
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => baseSnapshot('os-keyring'),
      'router.checkProtection': () => ({ status: 'os-keyring' }),
      'router.testConnection': () => {
        throw new Error('connection refused')
      }
    }
  })

  const view = await mount(panel, { host })
  await view.press({ text: '执行只读诊断' })
  assert.ok(view.find({ text: '请填写登录用户名或邮箱地址。' }))

  await view.type({ label: '用户名 / 邮箱' }, 'user@example.invalid', { replace: true })
  await view.type({ label: '授权码 / 密码' }, 'should-clear-on-fail', { replace: true })
  await view.press({ text: '执行只读诊断' })

  assert.equal(view.valueOf({ label: '授权码 / 密码' }), '')
  assert.ok(view.find({ text: /诊断请求失败/ }))
  assert.equal(view.find({ text: /should-clear-on-fail/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows connection success with warning badge when date search is incomplete', async () => {
  const host = mockHost({
    requests: {
      'router.getSnapshot': () => ({
        ...baseSnapshot('os-keyring'),
        lastDiagnostic: {
          ok: true,
          host: 'imap.example.invalid',
          port: 993,
          tlsMode: 'tls',
          folder: 'INBOX',
          latencyMs: 95,
          exists: 50000,
          uidValidity: 42,
          uidNext: 50001,
          idleSupported: false,
          recommendedMode: 'poll',
          recommendedModeReason: '未声明 IDLE',
          idHandshake: { attempted: true, status: 'ok', detail: null },
          dateRangeStatus: 'incomplete',
          dateRangeMatchCount: null,
          dateRangeError: '连接与只读检查已成功，但该日期范围检索超出时间或响应预算，请缩小日期范围重试。',
          previews: [],
          errorCode: null,
          error: null,
          testedAt: '2026-12-15T10:00:00.000Z'
        }
      }),
      'router.checkProtection': () => ({ status: 'os-keyring' })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: '诊断结果：连接成功' }))
  assert.ok(view.find({ text: '日期检索未完成' }))
  assert.ok(view.find({ text: /超出时间或响应预算/ }))
  assert.equal(view.find({ text: /指定日期区间命中/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
