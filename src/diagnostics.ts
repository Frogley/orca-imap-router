import { PROVIDER_PRESETS } from './mail/providers.ts'
import {
  ImapClient,
  ImapError,
  formatImapDate,
  nextCalendarDate,
  type ImapExamineResult,
  type ImapIdResult,
  type MailSummary
} from './mail/imap.ts'
import { parseProxyUrl, sanitizeProxyString } from './mail/proxy.ts'
import type {
  ConnectionTestInput,
  ConnectionTestResult,
  DiagnosticErrorCode,
  DiagnosticMessagePreview
} from './types.ts'

export const DEFAULT_DIAGNOSTIC_PREVIEW_LIMIT = 5
export const MAX_DIAGNOSTIC_PREVIEW_LIMIT = 20
const MAX_PREVIEW_SUBJECT_CHARS = 256
const MAX_PREVIEW_FIELD_CHARS = 256
const MAX_ERROR_CHARS = 1024

export type DiagnosticImapClientLike = {
  readonly supportsIdle: boolean
  readonly lastIdResult: ImapIdResult
  connect(signal?: AbortSignal): Promise<void>
  login(username: string, password: string, sendImapId: boolean): Promise<void>
  examine(folder: string): Promise<ImapExamineResult>
  searchUidsSince(range: { since: string; before?: string }, maxUid?: number): Promise<number[]>
  searchLatestUids?(limit: number, uidNext?: number): Promise<number[]>
  searchUidsAfter(afterUid: number): Promise<number[]>
  fetchSummaries(uids: readonly number[]): Promise<MailSummary[]>
  close(): Promise<void>
  destroy(): void
}

export type DiagnosticDeps = {
  createClient?: (options: {
    host: string
    port: number
    tlsMode: 'tls' | 'starttls'
    proxyUrl?: string
  }) => DiagnosticImapClientLike
  now?: () => number
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1)}…`
}

function redactSecrets(message: string, secrets: readonly string[]): string {
  let out = sanitizeProxyString(message)
  for (const secret of secrets) {
    if (!secret) continue
    out = out.split(secret).join('***')
  }
  return truncateText(out, MAX_ERROR_CHARS)
}

function extractRawProxySecret(rawProxy: string): string | null {
  const match = rawProxy.match(/(?:[a-z][a-z0-9+.-]*:\/\/)?[^/@\s:]+:([^/@\s]+)@/i)
  if (!match?.[1]) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function classifyError(err: unknown): DiagnosticErrorCode {
  if (err instanceof ImapError) {
    if (err.code === 'auth_failed') return 'auth_failed'
    if (err.code === 'timeout') return 'timeout'
    if (err.code === 'invalid_argument') return 'invalid_input'
    if (err.code === 'connection_closed') return 'network_failed'
    return 'protocol_failed'
  }
  const text = err instanceof Error ? err.message : String(err)
  if (/timed out|timeout|aborted/i.test(text)) return 'timeout'
  if (/AUTHENTICATIONFAILED|INVALID CREDENTIALS|LOGIN/i.test(text)) return 'auth_failed'
  if (/ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|TLS|CERT|socket/i.test(text)) return 'network_failed'
  return 'protocol_failed'
}

function countAttachments(summary: MailSummary): number {
  return summary.parts.filter(
    (part) =>
      part.disposition === 'attachment' ||
      (part.disposition !== 'inline' &&
        Boolean(part.filename) &&
        part.contentType !== 'text/plain' &&
        part.contentType !== 'text/html')
  ).length
}

function toPreview(summary: MailSummary): DiagnosticMessagePreview {
  return {
    uid: summary.uid,
    subject: truncateText(summary.subject, MAX_PREVIEW_SUBJECT_CHARS),
    fromAddress: truncateText(summary.fromAddress, MAX_PREVIEW_FIELD_CHARS),
    headerDate: summary.headerDate
      ? truncateText(summary.headerDate, MAX_PREVIEW_FIELD_CHARS)
      : null,
    internalDate: summary.internalDate
      ? truncateText(summary.internalDate, MAX_PREVIEW_FIELD_CHARS)
      : null,
    sizeBytes: summary.sizeBytes,
    structureStatus: summary.structureStatus,
    attachmentCount: countAttachments(summary)
  }
}

function makeFailure(
  input: ConnectionTestInput,
  startedAt: number,
  nowFn: () => number,
  errorCode: DiagnosticErrorCode,
  error: string,
  partial?: Partial<ConnectionTestResult>
): ConnectionTestResult {
  return {
    ok: false,
    host: input.host.trim(),
    port: input.port,
    tlsMode: input.tlsMode,
    folder: input.folder.trim() || 'INBOX',
    latencyMs: Math.max(0, nowFn() - startedAt),
    exists: null,
    uidValidity: null,
    uidNext: null,
    idleSupported: null,
    recommendedMode: null,
    recommendedModeReason: null,
    idHandshake: {
      attempted: false,
      status: 'skipped',
      detail: null
    },
    dateRangeMatchCount: null,
    previews: [],
    errorCode,
    error: truncateText(error, MAX_ERROR_CHARS),
    testedAt: new Date(nowFn()).toISOString(),
    ...partial
  }
}

/**
 * Execute a strictly read-only, one-shot IMAP diagnostic check.
 * Never mutates remote flags, persists archives, or echoes secrets in outputs.
 */
export async function runReadOnlyDiagnostic(
  input: ConnectionTestInput,
  deps: DiagnosticDeps = {},
  signal?: AbortSignal
): Promise<ConnectionTestResult> {
  const nowFn = deps.now ?? Date.now
  const startedAt = nowFn()
  const host = input.host.trim()
  const username = input.username.trim()
  const password = input.password
  const folder = input.folder.trim() || 'INBOX'
  const proxyRaw = (input.proxyUrl ?? '').trim()
  const secretsToRedact: string[] = [password]

  const rawProxySecret = proxyRaw ? extractRawProxySecret(proxyRaw) : null
  if (rawProxySecret) secretsToRedact.push(rawProxySecret)

  if (typeof input.preset !== 'string' || !PROVIDER_PRESETS[input.preset]) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '不支持的邮箱预设。')
  }
  if (!host || /[\r\n\0\s]/.test(host)) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '请填写有效的 IMAP 服务器地址。')
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '端口必须为 1–65535 之间的整数。')
  }
  if (input.tlsMode !== 'tls' && input.tlsMode !== 'starttls') {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '仅允许使用 SSL/TLS 或 STARTTLS。')
  }
  if (!username || /[\r\n\0]/.test(username)) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '请填写有效的登录用户名。')
  }
  if (!password) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '请填写 IMAP 授权码或应用专用密码。')
  }
  if (/[\r\n\0]/.test(folder)) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '文件夹名称不能包含换行或控制字符。')
  }

  const dateSince = (input.dateSince ?? '').trim()
  const dateUntil = (input.dateUntil ?? '').trim()
  let dateBefore: string | undefined
  if (dateUntil && !dateSince) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '填写结束日期时必须同时填写起始日期。')
  }
  if (dateSince) {
    try {
      formatImapDate(dateSince)
      if (dateUntil) {
        formatImapDate(dateUntil)
        if (dateUntil < dateSince) {
          return makeFailure(input, startedAt, nowFn, 'invalid_input', '结束日期不能早于起始日期。')
        }
        dateBefore = nextCalendarDate(dateUntil)
      }
    } catch (err) {
      return makeFailure(
        input,
        startedAt,
        nowFn,
        'invalid_input',
        err instanceof Error ? err.message : '日期格式必须为 YYYY-MM-DD。'
      )
    }
  }

  if (proxyRaw) {
    try {
      const parsedProxy = parseProxyUrl(proxyRaw)
      if (parsedProxy?.password) secretsToRedact.push(parsedProxy.password)
    } catch {
      // Never echo raw proxy input back to logs, snapshots, or UI panels.
      return makeFailure(
        input,
        startedAt,
        nowFn,
        'invalid_input',
        '代理地址格式无效，请使用 http://host:port、https://host:port 或 socks5://host:port。'
      )
    }
  }

  const previewLimit = Math.max(
    1,
    Math.min(
      MAX_DIAGNOSTIC_PREVIEW_LIMIT,
      Number.isInteger(input.previewLimit)
        ? (input.previewLimit as number)
        : DEFAULT_DIAGNOSTIC_PREVIEW_LIMIT
    )
  )

  if (signal?.aborted) {
    return makeFailure(input, startedAt, nowFn, 'timeout', '连接诊断已取消。')
  }

  const createClient =
    deps.createClient ??
    ((opts) =>
      new ImapClient({
        host: opts.host,
        port: opts.port,
        tlsMode: opts.tlsMode,
        proxyUrl: opts.proxyUrl
      }))

  const client = createClient({
    host,
    port: input.port,
    tlsMode: input.tlsMode,
    proxyUrl: proxyRaw || undefined
  })

  const onAbort = () => client.destroy()
  signal?.addEventListener('abort', onAbort, { once: true })

  let idHandshake: ImapIdResult = {
    attempted: false,
    status: 'skipped',
    detail: null
  }
  let idleSupported: boolean | null = null

  try {
    await client.connect(signal)
    await client.login(username, password, input.sendImapId)
    idHandshake = {
      ...client.lastIdResult,
      detail: client.lastIdResult.detail
        ? redactSecrets(client.lastIdResult.detail, secretsToRedact)
        : null
    }
    idleSupported = client.supportsIdle

    const examine = await client.examine(folder)
    let matchedUids: number[] = []
    let dateRangeMatchCount: number | null = null
    const maxUid = examine.uidNext > 1 ? examine.uidNext - 1 : undefined

    if (dateSince) {
      matchedUids =
        examine.exists > 0
          ? await client.searchUidsSince(
              { since: dateSince, before: dateBefore },
              maxUid
            )
          : []
      dateRangeMatchCount = matchedUids.length
    } else if (examine.exists > 0) {
      matchedUids = client.searchLatestUids
        ? await client.searchLatestUids(previewLimit, examine.uidNext)
        : await client.searchUidsAfter(0)
    }

    const sampleUids = matchedUids.slice(-previewLimit).reverse()
    const summaries = sampleUids.length > 0 ? await client.fetchSummaries(sampleUids) : []
    const previews = summaries
      .sort((a, b) => b.uid - a.uid)
      .slice(0, previewLimit)
      .map(toPreview)

    const recommendedMode = idleSupported ? 'idle' : 'poll'
    const recommendedModeReason = idleSupported
      ? '服务器 CAPABILITY 声明支持 IDLE，单文件夹自动模式将使用实时推送 + 轮询兜底；多文件夹自动模式将按间隔轮询。'
      : '服务器 CAPABILITY 未声明 IDLE，自动模式将按设定间隔（默认 5 分钟）定时轮询。'

    return {
      ok: true,
      host,
      port: input.port,
      tlsMode: input.tlsMode,
      folder: examine.folder,
      latencyMs: Math.max(0, nowFn() - startedAt),
      exists: examine.exists,
      uidValidity: examine.uidValidity,
      uidNext: examine.uidNext,
      idleSupported,
      recommendedMode,
      recommendedModeReason,
      idHandshake,
      dateRangeMatchCount,
      previews,
      errorCode: null,
      error: null,
      testedAt: new Date(nowFn()).toISOString()
    }
  } catch (err) {
    idHandshake = {
      ...client.lastIdResult,
      detail: client.lastIdResult.detail
        ? redactSecrets(client.lastIdResult.detail, secretsToRedact)
        : null
    }
    const rawMsg = signal?.aborted
      ? '连接诊断已取消。'
      : err instanceof Error
        ? err.message
        : String(err)
    return makeFailure(
      input,
      startedAt,
      nowFn,
      signal?.aborted ? 'timeout' : classifyError(err),
      redactSecrets(rawMsg, secretsToRedact),
      {
        idleSupported,
        idHandshake
      }
    )
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (signal?.aborted) {
      client.destroy()
    } else {
      await client.close().catch(() => client.destroy())
    }
  }
}
