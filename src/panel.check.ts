import { defineCheck } from 'orca/testing'
import { PLUGIN_VERSION, PROTOCOL_VERSION, type RouterSnapshot } from './types.ts'

const syntheticDiagnosticSnapshot: RouterSnapshot = {
  protocolVersion: PROTOCOL_VERSION,
  pluginVersion: PLUGIN_VERSION,
  secretProtection: 'os-keyring',
  configuredAccountsCount: 0,
  lastDiagnostic: {
    ok: true,
    host: 'imap.example.invalid',
    port: 993,
    tlsMode: 'tls',
    folder: 'INBOX',
    latencyMs: 182,
    exists: 12,
    uidValidity: 1001,
    uidNext: 113,
    idleSupported: false,
    recommendedMode: 'poll',
    recommendedModeReason:
      '服务器 CAPABILITY 未声明 IDLE，自动模式将按设定间隔（默认 5 分钟）定时轮询。',
    idHandshake: {
      attempted: true,
      status: 'ok',
      detail: null
    },
    dateRangeStatus: 'complete',
    dateRangeMatchCount: 2,
    dateRangeError: null,
    previews: [
      {
        uid: 112,
        subject: '合成测试邮件 A',
        fromAddress: 'sender-a@example.invalid',
        headerDate: 'Mon, 15 Dec 2026 09:00:00 +0000',
        internalDate: '15-Dec-2026 09:00:05 +0000',
        sizeBytes: 4096,
        structureStatus: 'available',
        attachmentCount: 1
      },
      {
        uid: 111,
        subject: '合成测试邮件 B',
        fromAddress: 'sender-b@example.invalid',
        headerDate: 'Mon, 15 Dec 2026 08:30:00 +0000',
        internalDate: '15-Dec-2026 08:30:02 +0000',
        sizeBytes: 2048,
        structureStatus: 'available',
        attachmentCount: 0
      }
    ],
    errorCode: null,
    error: null,
    testedAt: '2026-12-15T09:05:00.000Z'
  }
}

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
      'router.getSnapshot': syntheticDiagnosticSnapshot
    }
  }
})
