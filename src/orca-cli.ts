import { spawn } from 'node:child_process'
import type { BotChatMode, BotOption, ChatOption } from './types.ts'

export const DEFAULT_CLI_LIST_TIMEOUT_MS = 10_000
export const DEFAULT_CLI_SEND_TIMEOUT_MS = 30_000
export const MAX_CLI_STDOUT_BYTES = 1024 * 1024
export const MAX_CLI_STDERR_BYTES = 64 * 1024
export const MAX_HANDOFF_BODY_BYTES = 64 * 1024
export const MAX_HANDOFF_SUBJECT_CHARS = 256
const MAX_ERROR_MESSAGE_CHARS = 512

export type OrcaCliErrorCode =
  | 'cli_unavailable'
  | 'cli_timeout'
  | 'cli_output_limit'
  | 'cli_invalid_json'
  | 'cli_invalid_envelope'
  | 'cli_rejected'
  | 'cli_schema_mismatch'
  | 'target_unavailable'
  | 'dispatch_uncertain'

export class OrcaCliError extends Error {
  readonly code: OrcaCliErrorCode
  readonly uncertain: boolean

  constructor(code: OrcaCliErrorCode, message: string, uncertain = false) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
    this.uncertain = uncertain
  }
}

export type ProcessRunRequest = {
  executable: string
  args: readonly string[]
  stdin?: string
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

export type ProcessRunResult = {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  outputLimitExceeded: boolean
  spawnErrorCode?: string
}

export type ProcessRunner = (request: ProcessRunRequest) => Promise<ProcessRunResult>

export type HandoffInput =
  | {
      kind: 'bot'
      botName: string
      chatMode: BotChatMode
      chatId?: string
      subject: string
      body: string
      retryRequestId?: string
    }
  | {
      kind: 'session'
      sessionId: string
      subject: string
      body: string
      retryRequestId?: string
    }

export type HandoffResult =
  | {
      status: 'accepted'
      receiptId?: string
      requestId?: string
    }
  | {
      status: 'failed'
      errorCode: OrcaCliErrorCode
      error: string
    }
  | {
      status: 'uncertain'
      errorCode: OrcaCliErrorCode
      error: string
      requestId?: string
    }

export type BotListResult = {
  bots: BotOption[]
  warnings: string[]
}

export type ChatListResult = {
  chats: ChatOption[]
  warnings: string[]
}

export interface OrcaCliClient {
  listBots(signal?: AbortSignal): Promise<BotOption[]>
  listBotChats(botName: string, signal?: AbortSignal): Promise<ChatOption[]>
  sendHandoff(input: HandoffInput, signal?: AbortSignal): Promise<HandoffResult>
}

export type OrcaCliClientOptions = {
  executable?: string
  runner?: ProcessRunner
  listTimeoutMs?: number
  sendTimeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  localBotFilter?: (rawBot: Record<string, unknown>, unreachable: unknown) => boolean
  verifyTargetBeforeSend?: boolean
  env?: NodeJS.ProcessEnv
}

type CliEnvelope = {
  id: string
  ok: boolean
  result?: unknown
  error?: unknown
  _meta?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function sanitizeCliText(value: string, maxChars = MAX_ERROR_MESSAGE_CHARS): string {
  const cleaned = value
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    // Redact emails, secret-like tokens, and absolute local paths before returning or persisting.
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]')
    .replace(/\b(?:Bearer\s+)?(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/\b(token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/(?:\/[A-Za-z0-9._-]+){3,}|[A-Za-z]:\\(?:[^\\\s]+\\?){2,}/g, '[path]')
    .trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1)}…`
}

function fixedCliErrorMessage(code: OrcaCliErrorCode): string {
  switch (code) {
    case 'cli_unavailable':
      return 'Orca CLI executable is unavailable'
    case 'cli_timeout':
      return 'Orca CLI request timed out'
    case 'cli_output_limit':
      return 'Orca CLI output exceeded configured limit'
    case 'cli_invalid_json':
      return 'Orca CLI returned invalid JSON output'
    case 'cli_invalid_envelope':
      return 'Orca CLI returned an invalid response envelope'
    case 'cli_rejected':
      return 'Orca CLI rejected the request'
    case 'cli_schema_mismatch':
      return 'Orca CLI response schema did not match expected confirmation fields'
    case 'target_unavailable':
      return 'Target bot, chat, or session is unavailable or closed'
    case 'dispatch_uncertain':
      return 'Delivery status could not be confirmed; manual verification required'
  }
}

function assertSafeArgValue(label: string, value: string): string {
  if (typeof value !== 'string') {
    throw new OrcaCliError('cli_rejected', `Invalid ${label}: expected string`)
  }
  const trimmed = value.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new OrcaCliError('cli_rejected', `Invalid ${label}: empty or contains control characters`)
  }
  if (trimmed.startsWith('-')) {
    throw new OrcaCliError('cli_rejected', `Invalid ${label}: must not start with "-"`)
  }
  return trimmed
}

function sanitizeSubjectArg(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const base = cleaned || 'Mail Handoff'
  return base.length <= MAX_HANDOFF_SUBJECT_CHARS
    ? base
    : `${base.slice(0, MAX_HANDOFF_SUBJECT_CHARS - 1)}…`
}

const ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SYSTEMROOT',
  'PATHEXT',
  'COMSPEC',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR'
])

function buildSafeChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (ALLOWED_ENV_KEYS.has(key.toUpperCase())) {
      out[key] = value
    }
  }
  return out
}

export function createSpawnProcessRunner(options?: { postExitGraceMs?: number }): ProcessRunner {
  const postExitGraceMs = options?.postExitGraceMs ?? 100
  return (request: ProcessRunRequest) =>
    new Promise<ProcessRunResult>((resolve) => {
      if (request.signal?.aborted) {
        resolve({
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: true,
          outputLimitExceeded: false
        })
        return
      }
      // Always enforce the environment allowlist at spawn boundary even when caller supplies `env`.
      const child = spawn(request.executable, [...request.args], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildSafeChildEnv(request.env ?? process.env)
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let timedOut = false
      let outputLimitExceeded = false
      let exited = false
      let exitCode: number | null = null
      let exitSignal: NodeJS.Signals | null = null
      let settled = false
      let killTimer: ReturnType<typeof setTimeout> | null = null
      let forceSettleTimer: ReturnType<typeof setTimeout> | null = null
      let postExitTimer: ReturnType<typeof setTimeout> | null = null

      const finish = (result: ProcessRunResult) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        if (killTimer) clearTimeout(killTimer)
        if (forceSettleTimer) clearTimeout(forceSettleTimer)
        if (postExitTimer) clearTimeout(postExitTimer)
        request.signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }

      const forceCloseAndSettle = () => {
        if (settled) return
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.stdin?.destroy()
        finish({
          exitCode: exitCode ?? child.exitCode,
          signal: exitSignal ?? child.signalCode,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          outputLimitExceeded
        })
      }

      const scheduleForceSettle = (delayMs: number) => {
        if (!forceSettleTimer && !settled) {
          forceSettleTimer = setTimeout(forceCloseAndSettle, delayMs)
          forceSettleTimer.unref?.()
        }
      }

      const stopChild = () => {
        // Always schedule forced stdio teardown/settlement even if direct child already exited
        // (descendant processes may keep inherited stdout/stderr pipes open).
        scheduleForceSettle(exited ? postExitGraceMs : 1500)
        if (exited) return
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (!exited) {
              try {
                child.kill('SIGKILL')
              } catch {
                // ignore
              }
            }
          }, 500)
          killTimer.unref?.()
        }
      }

      const onAbort = () => {
        timedOut = true
        stopChild()
      }

      const timeoutTimer = setTimeout(() => {
        timedOut = true
        stopChild()
      }, request.timeoutMs)
      timeoutTimer.unref?.()

      if (request.signal) {
        if (request.signal.aborted) {
          onAbort()
        } else {
          request.signal.addEventListener('abort', onAbort, { once: true })
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (outputLimitExceeded) return
        stdoutBytes += chunk.byteLength
        if (stdoutBytes > request.maxStdoutBytes) {
          outputLimitExceeded = true
          stopChild()
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        if (outputLimitExceeded) return
        stderrBytes += chunk.byteLength
        if (stderrBytes > request.maxStderrBytes) {
          outputLimitExceeded = true
          stopChild()
          return
        }
        stderrChunks.push(chunk)
      })

      child.on('exit', (code, sig) => {
        exited = true
        exitCode = code
        exitSignal = sig
        // Bound waiting for `close` when grandchildren inherit stdout/stderr pipes.
        if (!postExitTimer && !settled) {
          postExitTimer = setTimeout(forceCloseAndSettle, postExitGraceMs)
          postExitTimer.unref?.()
        }
      })

      child.on('error', (err: NodeJS.ErrnoException) => {
        exited = true
        finish({
          exitCode: null,
          signal: null,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: sanitizeCliText(err.message),
          timedOut,
          outputLimitExceeded,
          spawnErrorCode: err.code ?? 'SPAWN_ERROR'
        })
      })

      child.on('close', (code, sig) => {
        exited = true
        finish({
          exitCode: code,
          signal: sig,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          outputLimitExceeded
        })
      })

      child.stdin?.on('error', () => {
        // Ignore EPIPE when the child exits before reading stdin.
      })
      if (request.stdin !== undefined) {
        child.stdin?.end(request.stdin, 'utf8')
      } else {
        child.stdin?.end()
      }
    })
}

function parseEnvelope(rawStdout: string): CliEnvelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawStdout)
  } catch {
    throw new OrcaCliError('cli_invalid_json', 'CLI output is not valid JSON', true)
  }
  if (!isRecord(parsed)) {
    throw new OrcaCliError('cli_invalid_envelope', 'CLI JSON output must be an object', true)
  }
  if (typeof parsed.id !== 'string' || parsed.id.trim().length === 0) {
    throw new OrcaCliError('cli_invalid_envelope', 'CLI envelope missing valid string id', true)
  }
  if (typeof parsed.ok !== 'boolean') {
    throw new OrcaCliError('cli_invalid_envelope', 'CLI envelope missing boolean ok field', true)
  }
  return {
    id: parsed.id,
    ok: parsed.ok,
    result: parsed.result,
    error: parsed.error,
    _meta: parsed._meta
  }
}

function extractEnvelopeErrorText(envelope: CliEnvelope, fallbackStderr: string): string {
  if (typeof envelope.error === 'string' && envelope.error.trim()) {
    return sanitizeCliText(envelope.error)
  }
  if (isRecord(envelope.error)) {
    if (typeof envelope.error.message === 'string' && envelope.error.message.trim()) {
      return sanitizeCliText(envelope.error.message)
    }
    if (typeof envelope.error.code === 'string' && envelope.error.code.trim()) {
      return sanitizeCliText(envelope.error.code)
    }
  }
  if (fallbackStderr.trim()) {
    return sanitizeCliText(fallbackStderr)
  }
  return 'CLI request was rejected'
}

function isTargetUnavailableMessage(message: string): boolean {
  return /not found|unknown bot|unknown chat|chat.*closed|session.*not found|unreachable|no such|closed/i.test(
    message
  )
}

function extractUnreachableSet(rawUnreachable: unknown): Set<string> {
  const out = new Set<string>()
  if (!Array.isArray(rawUnreachable)) return out
  for (const item of rawUnreachable) {
    if (typeof item === 'string' && item.trim()) {
      out.add(item.trim().toLowerCase())
    } else if (isRecord(item)) {
      if (typeof item.id === 'string' && item.id.trim()) out.add(item.id.trim().toLowerCase())
      if (typeof item.name === 'string' && item.name.trim()) out.add(item.name.trim().toLowerCase())
    }
  }
  return out
}

function defaultIsLocalBot(
  rawBot: Record<string, unknown>,
  unreachable: unknown
): boolean {
  const unreachableSet = extractUnreachableSet(unreachable)
  const idLower = typeof rawBot.id === 'string' ? rawBot.id.trim().toLowerCase() : ''
  const nameLower = typeof rawBot.name === 'string' ? rawBot.name.trim().toLowerCase() : ''
  if ((idLower && unreachableSet.has(idLower)) || (nameLower && unreachableSet.has(nameLower))) {
    return false
  }
  // Verified host envelope: local bots carry no remote marker fields; only remote paired bots do.
  if (rawBot.remote === true || rawBot.paired === true || rawBot.local === false) return false
  if (typeof rawBot.location === 'string' && rawBot.location.trim().toLowerCase() !== 'local') {
    return false
  }
  if (typeof rawBot.scope === 'string' && rawBot.scope.trim().toLowerCase() === 'remote') {
    return false
  }
  for (const key of ['server', 'onServer', 'client', 'onClient', 'on', 'peer', 'host', 'hostId', 'remoteHost']) {
    if (typeof rawBot[key] === 'string' && rawBot[key].trim().length > 0) {
      return false
    }
  }
  return true
}

function parseBotListEnvelope(
  envelope: CliEnvelope,
  stderr: string,
  localBotFilter: (rawBot: Record<string, unknown>, unreachable: unknown) => boolean
): BotListResult {
  if (!envelope.ok) {
    throw new OrcaCliError('cli_rejected', fixedCliErrorMessage('cli_rejected'), false)
  }
  if (!isRecord(envelope.result) || !Array.isArray(envelope.result.bots)) {
    throw new OrcaCliError('cli_schema_mismatch', fixedCliErrorMessage('cli_schema_mismatch'), false)
  }

  const rawBots = envelope.result.bots
  const unreachable = envelope.result.unreachable
  const bots: BotOption[] = []
  const warnings: string[] = []
  let invalidCount = 0

  for (const item of rawBots) {
    // Verified host schema: `linked` is `string[]` (also stay compatible with legacy boolean).
    const linkedVal =
      isRecord(item) && Array.isArray(item.linked)
        ? item.linked.length > 0
        : isRecord(item) && typeof item.linked === 'boolean'
          ? item.linked
          : null
    if (
      !isRecord(item) ||
      !isNonEmptyString(item.id) ||
      !isNonEmptyString(item.name) ||
      typeof item.paused !== 'boolean' ||
      linkedVal === null
    ) {
      invalidCount += 1
      warnings.push('bot_entry_invalid_fields_skipped')
      continue
    }
    if (!localBotFilter(item, unreachable)) {
      warnings.push(`bot_filtered_non_local:${item.name.trim()}`)
      continue
    }
    // Strictly whitelist fields; never leak specialty, chats, lastAsked, lastSaid, or _meta.
    bots.push({
      id: item.id,
      name: item.name,
      paused: item.paused,
      linked: linkedVal
    })
  }

  if (rawBots.length > 0 && invalidCount === rawBots.length) {
    throw new OrcaCliError(
      'cli_schema_mismatch',
      fixedCliErrorMessage('cli_schema_mismatch'),
      false
    )
  }
  void stderr
  return { bots, warnings }
}

function parseChatListEnvelope(envelope: CliEnvelope, stderr: string): ChatListResult {
  if (!envelope.ok) {
    const rawMsg = extractEnvelopeErrorText(envelope, stderr)
    const code = isTargetUnavailableMessage(rawMsg) ? 'target_unavailable' : 'cli_rejected'
    throw new OrcaCliError(code, fixedCliErrorMessage(code), false)
  }
  if (!isRecord(envelope.result) || !Array.isArray(envelope.result.chats)) {
    throw new OrcaCliError('cli_schema_mismatch', 'bot chats result.chats must be an array', false)
  }

  const rawChats = envelope.result.chats
  const chats: ChatOption[] = []
  const warnings: string[] = []
  let invalidCount = 0

  for (const item of rawChats) {
    if (
      !isRecord(item) ||
      !isNonEmptyString(item.id) ||
      typeof item.title !== 'string' ||
      typeof item.home !== 'boolean' ||
      typeof item.self !== 'boolean' ||
      typeof item.closed !== 'boolean'
    ) {
      invalidCount += 1
      warnings.push('chat_entry_invalid_fields_skipped')
      continue
    }
    if (item.closed !== false) continue
    // Strictly whitelist fields; never leak lastAsked, lastSaid, homeOf, or _meta.
    chats.push({
      id: item.id,
      title: item.title,
      home: item.home,
      self: item.self
    })
  }

  if (rawChats.length > 0 && invalidCount === rawChats.length) {
    throw new OrcaCliError(
      'cli_schema_mismatch',
      'All entries in result.chats failed required field validation',
      false
    )
  }
  return { chats, warnings }
}

export function buildHandoffArgs(input: HandoffInput): string[] {
  const safeSubject = sanitizeSubjectArg(input.subject)
  let args: string[]
  if (input.kind === 'bot') {
    const botName = assertSafeArgValue('botName', input.botName)
    args = ['orchestration', 'send', '--to', `bot:${botName}`, '--type', 'handoff']
    if (input.chatMode === 'new') {
      args.push('--chat', 'new')
    } else if (input.chatMode === 'existing') {
      const chatId = assertSafeArgValue('chatId', input.chatId ?? '')
      args.push('--chat', chatId)
    }
    // `home` mode intentionally omits `--chat`.
    args.push('--subject', safeSubject, '--body-file', '-', '--json')
  } else {
    const sessionId = assertSafeArgValue('sessionId', input.sessionId)
    args = [
      'orchestration',
      'send',
      '--to',
      `orca_session_id:${sessionId}`,
      '--type',
      'handoff',
      '--subject',
      safeSubject,
      '--body-file',
      '-',
      '--json'
    ]
  }

  if (input.retryRequestId !== undefined) {
    const retryId = assertSafeArgValue('retryRequestId', input.retryRequestId)
    args.push('--retry-request', retryId)
  }
  return args
}

function resolveExecutable(explicit?: string): string {
  const candidate = explicit !== undefined ? explicit.trim() : (process.env.ORCA_CLI_COMMAND?.trim() ?? '')
  return candidate || 'orca'
}

const MAX_RECEIPT_ID_CHARS = 256

function extractReceiptId(resultObj: Record<string, unknown>): string | undefined {
  for (const key of ['receiptId', 'handoffId', 'deliveryId', 'messageId']) {
    const val = resultObj[key]
    if (typeof val === 'string') {
      const cleaned = val.replace(/[\x00-\x1f\x7f]+/g, '').trim()
      if (cleaned.length > 0) {
        return cleaned.length <= MAX_RECEIPT_ID_CHARS
          ? cleaned
          : cleaned.slice(0, MAX_RECEIPT_ID_CHARS)
      }
    }
  }
  return undefined
}

function extractReplayableRequestId(resultObj: Record<string, unknown>): string | undefined {
  // Only accept an explicitly replayable retryRequestId; never guess that generic requestId is replayable.
  const val = resultObj.retryRequestId
  if (typeof val === 'string' && val.trim().length > 0 && !val.trim().startsWith('-')) {
    return val.trim()
  }
  return undefined
}

const DENIAL_STATUSES = new Set([
  'failed',
  'rejected',
  'error',
  'cancelled',
  'canceled',
  'denied',
  'aborted',
  'queued_failed'
])
const UNCERTAIN_STATUSES = new Set(['unknown', 'uncertain', 'pending'])
const POSITIVE_STATUSES = new Set(['accepted', 'delivered', 'queued', 'sent'])

function classifyDeliveryEnvelopeResult(resultObj: Record<string, unknown>):
  | { kind: 'accepted' }
  | { kind: 'failed'; code: OrcaCliErrorCode; error: string }
  | { kind: 'uncertain'; code: OrcaCliErrorCode; error: string } {
  const hasDenialFlag =
    resultObj.ok === false ||
    resultObj.accepted === false ||
    resultObj.delivered === false ||
    resultObj.sent === false ||
    resultObj.queued === false
  const hasPositiveFlag =
    resultObj.accepted === true ||
    resultObj.delivered === true ||
    resultObj.sent === true ||
    resultObj.queued === true

  const rawStatus = typeof resultObj.status === 'string' ? resultObj.status.trim().toLowerCase() : null
  const isDenialStatus = rawStatus !== null && DENIAL_STATUSES.has(rawStatus)
  const isUncertainStatus = rawStatus !== null && UNCERTAIN_STATUSES.has(rawStatus)
  const isPositiveStatus = rawStatus !== null && POSITIVE_STATUSES.has(rawStatus)
  const hasUnknownStatus =
    rawStatus !== null && !isDenialStatus && !isUncertainStatus && !isPositiveStatus

  // Reject contradictory or negative signals before ever trusting messageId/receiptId.
  if (hasDenialFlag || isDenialStatus) {
    const rawMsg = typeof resultObj.error === 'string' ? resultObj.error : ''
    const code = isTargetUnavailableMessage(rawMsg) ? 'target_unavailable' : 'cli_rejected'
    return { kind: 'failed', code, error: fixedCliErrorMessage(code) }
  }
  if (isUncertainStatus || hasUnknownStatus) {
    return {
      kind: 'uncertain',
      code: 'dispatch_uncertain',
      error: fixedCliErrorMessage('dispatch_uncertain')
    }
  }
  if (hasPositiveFlag || isPositiveStatus || extractReceiptId(resultObj) !== undefined) {
    return { kind: 'accepted' }
  }
  return {
    kind: 'uncertain',
    code: 'cli_schema_mismatch',
    error: fixedCliErrorMessage('cli_schema_mismatch')
  }
}

export class DefaultOrcaCliClient implements OrcaCliClient {
  private readonly executable: string
  private readonly runner: ProcessRunner
  private readonly listTimeoutMs: number
  private readonly sendTimeoutMs: number
  private readonly maxStdoutBytes: number
  private readonly maxStderrBytes: number
  private readonly localBotFilter: (rawBot: Record<string, unknown>, unreachable: unknown) => boolean
  private readonly verifyTargetBeforeSend: boolean
  private readonly env: NodeJS.ProcessEnv | undefined

  constructor(options: OrcaCliClientOptions = {}) {
    this.executable = resolveExecutable(options.executable)
    this.runner = options.runner ?? createSpawnProcessRunner()
    this.listTimeoutMs = options.listTimeoutMs ?? DEFAULT_CLI_LIST_TIMEOUT_MS
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_CLI_SEND_TIMEOUT_MS
    this.maxStdoutBytes = options.maxStdoutBytes ?? MAX_CLI_STDOUT_BYTES
    this.maxStderrBytes = options.maxStderrBytes ?? MAX_CLI_STDERR_BYTES
    this.localBotFilter = options.localBotFilter ?? defaultIsLocalBot
    // Default ON per verified host envelope; callers/tests may explicitly pass false.
    this.verifyTargetBeforeSend = options.verifyTargetBeforeSend ?? true
    this.env = options.env
  }

  private async runQuery(args: readonly string[], signal?: AbortSignal): Promise<{
    envelope: CliEnvelope
    stderr: string
  }> {
    const res = await this.runner({
      executable: this.executable,
      args,
      timeoutMs: this.listTimeoutMs,
      maxStdoutBytes: this.maxStdoutBytes,
      maxStderrBytes: this.maxStderrBytes,
      env: buildSafeChildEnv(this.env ?? process.env),
      signal
    })
    if (res.spawnErrorCode) {
      throw new OrcaCliError('cli_unavailable', `CLI unavailable (${res.spawnErrorCode})`, false)
    }
    if (res.timedOut) {
      throw new OrcaCliError('cli_timeout', 'CLI query timed out', false)
    }
    if (res.outputLimitExceeded) {
      throw new OrcaCliError('cli_output_limit', 'CLI output exceeded byte limit', false)
    }
    if (!res.stdout.trim()) {
      throw new OrcaCliError(
        res.exitCode === 0 ? 'cli_invalid_json' : 'cli_rejected',
        res.stderr.trim() ? sanitizeCliText(res.stderr) : `CLI exited with code ${String(res.exitCode)}`,
        false
      )
    }
    const envelope = parseEnvelope(res.stdout)
    return { envelope, stderr: res.stderr }
  }

  async listBotsWithWarnings(signal?: AbortSignal): Promise<BotListResult> {
    const { envelope, stderr } = await this.runQuery(['bot', 'list', '--json'], signal)
    return parseBotListEnvelope(envelope, stderr, this.localBotFilter)
  }

  async listBots(signal?: AbortSignal): Promise<BotOption[]> {
    return (await this.listBotsWithWarnings(signal)).bots
  }

  async listBotChatsWithWarnings(botName: string, signal?: AbortSignal): Promise<ChatListResult> {
    const safeBotName = assertSafeArgValue('botName', botName)
    const { envelope, stderr } = await this.runQuery(
      ['bot', 'chats', '--bot', safeBotName, '--json'],
      signal
    )
    return parseChatListEnvelope(envelope, stderr)
  }

  async listBotChats(botName: string, signal?: AbortSignal): Promise<ChatOption[]> {
    return (await this.listBotChatsWithWarnings(botName, signal)).chats
  }

  async sendHandoff(input: HandoffInput, signal?: AbortSignal): Promise<HandoffResult> {
    const bodyBytes = Buffer.byteLength(input.body, 'utf8')
    if (bodyBytes > MAX_HANDOFF_BODY_BYTES) {
      return {
        status: 'failed',
        errorCode: 'cli_rejected',
        error: `Handoff body exceeds ${MAX_HANDOFF_BODY_BYTES} bytes limit`
      }
    }

    let args: string[]
    try {
      args = buildHandoffArgs(input)
    } catch (err) {
      return {
        status: 'failed',
        errorCode: err instanceof OrcaCliError ? err.code : 'cli_rejected',
        error: sanitizeCliText(err instanceof Error ? err.message : String(err))
      }
    }

    if (this.verifyTargetBeforeSend && input.kind === 'bot') {
      try {
        const bots = await this.listBots(signal)
        if (!bots.some((b) => b.name === input.botName)) {
          return {
            status: 'failed',
            errorCode: 'target_unavailable',
            error: `Target bot "${input.botName}" is not available locally`
          }
        }
        if (input.chatMode === 'existing' && input.chatId) {
          const chats = await this.listBotChats(input.botName, signal)
          if (!chats.some((c) => c.id === input.chatId)) {
            return {
              status: 'failed',
              errorCode: 'target_unavailable',
              error: `Target chat "${input.chatId}" is closed or unavailable`
            }
          }
        }
      } catch (err) {
        return {
          status: 'failed',
          errorCode: err instanceof OrcaCliError ? err.code : 'target_unavailable',
          error: sanitizeCliText(err instanceof Error ? err.message : String(err))
        }
      }
    }

    const res = await this.runner({
      executable: this.executable,
      args,
      stdin: input.body,
      timeoutMs: this.sendTimeoutMs,
      maxStdoutBytes: this.maxStdoutBytes,
      maxStderrBytes: this.maxStderrBytes,
      env: buildSafeChildEnv(this.env ?? process.env),
      signal
    })

    if (signal?.aborted) {
      return {
        status: 'failed',
        errorCode: 'cli_timeout',
        error: fixedCliErrorMessage('cli_timeout')
      }
    }
    if (res.spawnErrorCode) {
      return {
        status: 'failed',
        errorCode: 'cli_unavailable',
        error: fixedCliErrorMessage('cli_unavailable')
      }
    }
    if (res.timedOut) {
      return {
        status: 'uncertain',
        errorCode: 'cli_timeout',
        error: 'CLI send timed out; delivery status is uncertain'
      }
    }
    if (res.outputLimitExceeded) {
      return {
        status: 'uncertain',
        errorCode: 'cli_output_limit',
        error: 'CLI send output exceeded limit; delivery status is uncertain'
      }
    }

    if (!res.stdout.trim()) {
      return {
        status: 'uncertain',
        errorCode: 'dispatch_uncertain',
        error: fixedCliErrorMessage('dispatch_uncertain')
      }
    }

    let envelope: CliEnvelope
    try {
      envelope = parseEnvelope(res.stdout)
    } catch (err) {
      const code = err instanceof OrcaCliError ? err.code : 'cli_invalid_json'
      return {
        status: 'uncertain',
        errorCode: code,
        error: fixedCliErrorMessage(code)
      }
    }

    if (!envelope.ok) {
      const rawMsg = extractEnvelopeErrorText(envelope, res.stderr)
      const code = isTargetUnavailableMessage(rawMsg) ? 'target_unavailable' : 'cli_rejected'
      return {
        status: 'failed',
        errorCode: code,
        error: fixedCliErrorMessage(code)
      }
    }

    // Never treat exit code 0 or an unconfirmed/contradictory object result as accepted delivery.
    if (!isRecord(envelope.result)) {
      return {
        status: 'uncertain',
        errorCode: 'cli_schema_mismatch',
        error: fixedCliErrorMessage('cli_schema_mismatch')
      }
    }

    const replayRequestId = extractReplayableRequestId(envelope.result)
    const classified = classifyDeliveryEnvelopeResult(envelope.result)
    if (classified.kind === 'failed') {
      return {
        status: 'failed',
        errorCode: classified.code,
        error: classified.error
      }
    }

    if (res.exitCode !== 0) {
      return {
        status: 'uncertain',
        errorCode: 'dispatch_uncertain',
        error: fixedCliErrorMessage('dispatch_uncertain'),
        ...(replayRequestId ? { requestId: replayRequestId } : {})
      }
    }

    if (classified.kind === 'uncertain') {
      return {
        status: 'uncertain',
        errorCode: classified.code,
        error: classified.error,
        ...(replayRequestId ? { requestId: replayRequestId } : {})
      }
    }

    const receiptId = extractReceiptId(envelope.result)
    return {
      status: 'accepted',
      ...(receiptId ? { receiptId } : {}),
      ...(replayRequestId ? { requestId: replayRequestId } : {})
    }
  }
}
