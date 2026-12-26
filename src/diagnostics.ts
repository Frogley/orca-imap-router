import { isValidHost } from './contracts.ts'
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
export const MAX_DIAGNOSTIC_RESULT_BYTES = 200 * 1024
const MAX_PREVIEW_SUBJECT_CHARS = 256
const MAX_PREVIEW_FIELD_CHARS = 256
const MAX_FOLDER_CHARS = 256
const MAX_ERROR_CHARS = 1024
const DIAGNOSTIC_DATE_SEARCH_BUDGET_MS = 12_000
const MAX_SECRET_SCAN_INPUT_CHARS = 512
const REDACTED_HOST = '(redacted)'
const REDACTED_CUSTOM_FOLDER = '(custom-folder)'

export type DiagnosticImapClientLike = {
  readonly supportsIdle: boolean
  readonly lastIdResult: ImapIdResult
  connect(signal?: AbortSignal): Promise<void>
  login(username: string, password: string, sendImapId: boolean): Promise<void>
  examine(folder: string): Promise<ImapExamineResult>
  searchUidsSince(
    range: { since: string; before?: string },
    options?: { exists?: number; budgetMs?: number; signal?: AbortSignal }
  ): Promise<number[]>
  searchLatestUids?(limit: number, exists?: number, uidNext?: number): Promise<number[]>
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
  dateSearchBudgetMs?: number
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1)}…`
}

function safeHostForOutput(rawHost: unknown): string {
  if (typeof rawHost !== 'string') return '(invalid-host)'
  const trimmed = rawHost.trim()
  return isValidHost(trimmed) ? REDACTED_HOST : '(invalid-host)'
}

function safeFolderForOutput(rawFolder: unknown): string {
  if (typeof rawFolder !== 'string') return 'INBOX'
  const trimmed = rawFolder.trim()
  if (!trimmed) return 'INBOX'
  if (/[\r\n\0]/.test(trimmed)) return '(invalid-folder)'
  return trimmed.toUpperCase() === 'INBOX' ? 'INBOX' : REDACTED_CUSTOM_FOLDER
}

function safePortForOutput(_rawPort: unknown): number {
  return 0
}

function safeTlsModeForOutput(rawTls: unknown): 'tls' | 'starttls' {
  return rawTls === 'starttls' ? 'starttls' : 'tls'
}

function extractUrlSecret(rawValue: string): string | null {
  if (rawValue.length > MAX_SECRET_SCAN_INPUT_CHARS) return null
  const atIndex = rawValue.lastIndexOf('@')
  if (atIndex <= 0) return null
  const schemeSep = rawValue.indexOf('://')
  const authorityPrefix =
    schemeSep >= 0 && schemeSep + 3 < atIndex
      ? rawValue.slice(schemeSep + 3, atIndex)
      : rawValue.slice(0, atIndex)
  const colonIndex = authorityPrefix.indexOf(':')
  if (colonIndex < 0 || colonIndex === authorityPrefix.length - 1) return null
  const secretPart = authorityPrefix.slice(colonIndex + 1)
  if (!secretPart || /[\s/]/.test(secretPart)) return null
  try {
    return decodeURIComponent(secretPart)
  } catch {
    return secretPart
  }
}

function redactSecrets(message: string, secrets: readonly string[]): string {
  let out = sanitizeProxyString(message)
  for (const secret of secrets) {
    if (!secret) continue
    out = out.split(secret).join('***')
  }
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
  return truncateText(out, MAX_ERROR_CHARS)
}

function fixedDiagnosticErrorMessage(code: DiagnosticErrorCode): string {
  switch (code) {
    case 'invalid_input':
      return '连接参数格式无效，请检查表单输入。'
    case 'auth_failed':
      return '认证失败，请核对登录名和客户端授权码。'
    case 'network_failed':
      return '网络连接或 TLS 握手失败，请检查服务器设置和网络状态。'
    case 'protocol_failed':
      return 'IMAP 协议交互失败。'
    case 'timeout':
      return '连接诊断超时或已取消。'
  }
}

function safeIdHandshakeResult(raw: ImapIdResult): ImapIdResult {
  const status = raw.status
  let detail: string | null = null
  if (status === 'unsupported') detail = '服务端未支持 RFC 2971 ID，已兼容跳过。'
  else if (status === 'failed') detail = 'RFC 2971 ID 握手失败。'
  return {
    attempted: Boolean(raw.attempted),
    status,
    detail
  }
}

function enforceResultByteBudget(result: ConnectionTestResult): ConnectionTestResult {
  const encoder = new TextEncoder()
  const fits = (candidate: ConnectionTestResult) =>
    encoder.encode(JSON.stringify(candidate)).length <= MAX_DIAGNOSTIC_RESULT_BYTES
  if (fits(result)) return result

  const trimmed: ConnectionTestResult = {
    ...result,
    previews: [...result.previews],
    idHandshake: { ...result.idHandshake }
  }
  while (trimmed.previews.length > 0 && !fits(trimmed)) {
    trimmed.previews.pop()
  }
  if (!fits(trimmed)) {
    trimmed.folder = truncateText(trimmed.folder, 64)
    trimmed.recommendedModeReason = trimmed.recommendedModeReason
      ? truncateText(trimmed.recommendedModeReason, 128)
      : null
    trimmed.idHandshake.detail = trimmed.idHandshake.detail
      ? truncateText(trimmed.idHandshake.detail, 128)
      : null
    trimmed.error = trimmed.error ? truncateText(trimmed.error, 256) : null
  }
  if (!fits(trimmed)) {
    trimmed.host = safeHostForOutput(trimmed.host).slice(0, 128)
    trimmed.error = trimmed.error ? trimmed.error.slice(0, 128) : '诊断结果超出大小限制。'
  }
  return trimmed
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

function toPreview(summary: MailSummary, secretsToRedact: readonly string[]): DiagnosticMessagePreview {
  return {
    uid: summary.uid,
    subject: truncateText(redactSecrets(summary.subject, secretsToRedact), MAX_PREVIEW_SUBJECT_CHARS),
    fromAddress: truncateText(redactSecrets(summary.fromAddress, secretsToRedact), MAX_PREVIEW_FIELD_CHARS),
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
  return enforceResultByteBudget({
    ok: false,
    host: safeHostForOutput(input.host),
    port: safePortForOutput(input.port),
    tlsMode: safeTlsModeForOutput(input.tlsMode),
    folder: safeFolderForOutput(input.folder),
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
    dateRangeStatus: 'not_requested',
    dateRangeMatchCount: null,
    dateRangeError: null,
    previews: [],
    errorCode,
    error: truncateText(error, MAX_ERROR_CHARS),
    testedAt: new Date(nowFn()).toISOString(),
    ...partial
  })
}

/**
 * Execute a strictly read-only, one-shot IMAP diagnostic check.
 * Never mutates remote flags, persists archives, or echoes unvalidated inputs/secrets.
 */
export async function runReadOnlyDiagnostic(
  input: ConnectionTestInput,
  deps: DiagnosticDeps = {},
  signal?: AbortSignal
): Promise<ConnectionTestResult> {
  const nowFn = deps.now ?? Date.now
  const startedAt = nowFn()
  const host = typeof input.host === 'string' ? input.host.trim() : ''
  const username = typeof input.username === 'string' ? input.username.trim() : ''
  const password = typeof input.password === 'string' ? input.password : ''
  const folder = typeof input.folder === 'string' ? (input.folder.trim() || 'INBOX') : ''
  const secretsToRedact: string[] = [password]
  if (host) secretsToRedact.push(host)
  if (username) secretsToRedact.push(username)

  if (typeof input.preset !== 'string' || !PROVIDER_PRESETS[input.preset]) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '不支持的邮箱预设。')
  }
  if (!isValidHost(host)) {
    return makeFailure(
      input,
      startedAt,
      nowFn,
      'invalid_input',
      '请填写有效的 IMAP 主机名或 IP 地址（禁止填写 URL、用户名密码或路径）。'
    )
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
  if (!folder || /[\r\n\0]/.test(folder)) {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '文件夹名称不能包含换行或控制字符。')
  }

  if (input.proxyUrl !== undefined && typeof input.proxyUrl !== 'string') {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '代理地址必须是字符串。')
  }
  if (input.dateSince !== undefined && typeof input.dateSince !== 'string') {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '起始日期必须是 YYYY-MM-DD 字符串。')
  }
  if (input.dateUntil !== undefined && typeof input.dateUntil !== 'string') {
    return makeFailure(input, startedAt, nowFn, 'invalid_input', '结束日期必须是 YYYY-MM-DD 字符串。')
  }

  const proxyRaw = typeof input.proxyUrl === 'string' ? input.proxyUrl.trim() : ''
  const rawProxySecret = proxyRaw ? extractUrlSecret(proxyRaw) : null
  if (rawProxySecret) secretsToRedact.push(rawProxySecret)

  const dateSince = typeof input.dateSince === 'string' ? input.dateSince.trim() : ''
  const dateUntil = typeof input.dateUntil === 'string' ? input.dateUntil.trim() : ''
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
    } catch {
      return makeFailure(
        input,
        startedAt,
        nowFn,
        'invalid_input',
        '日期格式必须为有效的 YYYY-MM-DD（支持闰年校验）。'
      )
    }
  }

  if (proxyRaw) {
    try {
      const parsedProxy = parseProxyUrl(proxyRaw)
      if (parsedProxy?.host) secretsToRedact.push(parsedProxy.host)
      if (parsedProxy?.username) secretsToRedact.push(parsedProxy.username)
      if (parsedProxy?.password) secretsToRedact.push(parsedProxy.password)
    } catch {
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
    idHandshake = safeIdHandshakeResult(client.lastIdResult)
    idleSupported = client.supportsIdle

    const examine = await client.examine(folder)
    let matchedUids: number[] = []
    let dateRangeStatus: ConnectionTestResult['dateRangeStatus'] = 'not_requested'
    let dateRangeMatchCount: number | null = null
    let dateRangeError: string | null = null
    const dateSearchBudgetMs = Math.max(
      1,
      deps.dateSearchBudgetMs ?? DIAGNOSTIC_DATE_SEARCH_BUDGET_MS
    )

    if (dateSince) {
      if (examine.exists === 0) {
        dateRangeStatus = 'complete'
        dateRangeMatchCount = 0
      } else {
        try {
          matchedUids = await client.searchUidsSince(
            { since: dateSince, before: dateBefore },
            {
              exists: examine.exists,
              budgetMs: dateSearchBudgetMs,
              signal
            }
          )
          dateRangeStatus = 'complete'
          dateRangeMatchCount = matchedUids.length
        } catch (err) {
          if (signal?.aborted) throw err
          if (
            err instanceof ImapError &&
            (err.code === 'timeout' || err.code === 'protocol_limit')
          ) {
            dateRangeStatus = 'incomplete'
            dateRangeMatchCount = null
            dateRangeError =
              '连接与只读检查已成功，但该日期范围检索超出时间或响应预算，请缩小日期范围重试。'
          } else {
            throw err
          }
        }
      }
    } else if (examine.exists > 0) {
      matchedUids = client.searchLatestUids
        ? await client.searchLatestUids(previewLimit, examine.exists, examine.uidNext)
        : await client.searchUidsAfter(0)
    }

    const sampleUids =
      dateRangeStatus === 'incomplete' ? [] : matchedUids.slice(-previewLimit).reverse()
    const summaries = sampleUids.length > 0 ? await client.fetchSummaries(sampleUids) : []
    const previews = summaries
      .sort((a, b) => b.uid - a.uid)
      .slice(0, previewLimit)
      .map((item) => toPreview(item, secretsToRedact))

    const recommendedMode = idleSupported ? 'idle' : 'poll'
    const recommendedModeReason = idleSupported
      ? '服务器 CAPABILITY 声明支持 IDLE：仅监听 1 个文件夹时使用实时推送 + 轮询兜底；监听 ≥2 个文件夹时自动降级为单连接定时轮询。'
      : '服务器 CAPABILITY 未声明 IDLE，自动模式将按设定间隔（默认 5 分钟）定时轮询。'

    return enforceResultByteBudget({
      ok: true,
      host: REDACTED_HOST,
      port: 0,
      tlsMode: input.tlsMode,
      folder: safeFolderForOutput(examine.folder),
      latencyMs: Math.max(0, nowFn() - startedAt),
      exists: examine.exists,
      uidValidity: examine.uidValidity,
      uidNext: examine.uidNext,
      idleSupported,
      recommendedMode,
      recommendedModeReason,
      idHandshake,
      dateRangeStatus,
      dateRangeMatchCount,
      dateRangeError,
      previews,
      errorCode: null,
      error: null,
      testedAt: new Date(nowFn()).toISOString()
    })
  } catch (err) {
    idHandshake = safeIdHandshakeResult(client.lastIdResult)
    const errorCode = signal?.aborted ? 'timeout' : classifyError(err)
    return makeFailure(
      input,
      startedAt,
      nowFn,
      errorCode,
      fixedDiagnosticErrorMessage(errorCode),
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
