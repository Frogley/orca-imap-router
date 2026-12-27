/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/imap.ts
 * See the repository LICENSE for the MIT license text.
 */
import net from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { isValidHost } from '../contracts.ts'
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  PLUGIN_ID,
  PLUGIN_VERSION,
  type TlsMode
} from '../types.ts'
import {
  parseFetchFrame,
  type ImapFrameSegment,
  type MailPartSummary
} from './bodystructure.ts'
import {
  bytesToBinaryString,
  classifyMimePart,
  decodeBodyPartBytes,
  htmlToPlainText,
  parseEmail,
  parseEmailHeader,
  type MailHeader,
  type ParsedMail
} from './mime.ts'
import { connectViaProxy, sanitizeProxyString } from './proxy.ts'

export type ImapTransportTlsMode = TlsMode | 'plain'

export const MAX_LINE_BYTES = 256 * 1024
export const MAX_HEADER_BYTES = 512 * 1024
export const MAX_METADATA_LITERAL_BYTES = 256 * 1024
export const MAX_BATCH_UIDS = 40
export const MAX_BATCH_COMMAND_BYTES = 4096
export const MAX_QUEUED_FRAMES = 512
export const MAX_COMMAND_FRAMES = 2048
export const MAX_COMMAND_TEXT_BYTES = 4 * 1024 * 1024
export const MAX_COMMAND_TOTAL_MS = 60_000
export const DEFAULT_COMMAND_LITERAL_BUDGET_BYTES = 16 * 1024 * 1024
export const DEFAULT_SEARCH_WINDOW_SIZE = 2000
export const DEFAULT_DATE_SEARCH_BUDGET_MS = 12_000
const MAX_SEARCH_WINDOWS = 50
const MAX_IDLE_INIT_FRAMES = 256

const IMAP_MAX_UID = 0xffffffff
const IMAP_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
] as const

export type ImapTestTransportFactory = (options: {
  host: string
  port: number
  tlsMode: ImapTransportTlsMode
  signal: AbortSignal
}) => Promise<Duplex>

export type ImapConnectOptions = {
  host: string
  port: number
  tlsMode: ImapTransportTlsMode
  /** Plaintext IMAP is restricted to loopback hosts for local mock testing. */
  allowInsecurePlain?: boolean
  /** Internal test-only duplex transport injection; never bypasses TLS in tls/starttls modes. */
  transportFactory?: ImapTestTransportFactory
  proxyUrl?: string
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  maxMessageBytes?: number
  clientName?: string
  clientVersion?: string
}

export type FetchBodyPartsOptions = {
  maxBytes: number
  maxPartBytes?: number
  signal?: AbortSignal
}

export type FetchedBodyPartsResult = {
  uid: number
  plainText: string | null
  html: string | null
  searchableText: string
  bodyTruncated: boolean
  warnings: string[]
}

export type ImapDateRange = {
  since: string
  before?: string
}

export type ImapExamineResult = {
  folder: string
  exists: number
  uidValidity: number
  uidNext: number
}

export type ImapIdResult = {
  attempted: boolean
  status: 'ok' | 'unsupported' | 'skipped' | 'failed'
  detail: string | null
}

export type MailSummary = {
  uid: number
  messageId: string | null
  subject: string
  fromName: string
  fromAddress: string
  headerDate: string | null
  internalDate: string | null
  sizeBytes: number | null
  structureStatus: 'available' | 'unknown'
  parts: MailPartSummary[]
  /** Distinguishes fetched headers (even if From/Subject are blank) from missing header literals. */
  headersPresent?: boolean
}

export type ImapIdleResult = 'new_mail' | 'timeout' | 'aborted'

export type ImapMarkAsSeenResult = {
  marked: boolean
  error?: string
}

export type ImapErrorCode =
  | 'auth_failed'
  | 'command_rejected'
  | 'connection_closed'
  | 'timeout'
  | 'protocol_limit'
  | 'invalid_argument'

export class ImapError extends Error {
  readonly code: ImapErrorCode

  constructor(code: ImapErrorCode, message: string) {
    super(message)
    this.name = 'ImapError'
    this.code = code
  }
}

export class ImapMessageTooLargeError extends ImapError {
  readonly sizeBytes: number
  readonly limitBytes: number

  constructor(sizeBytes: number, limitBytes: number) {
    super(
      'protocol_limit',
      `IMAP message size ${sizeBytes} bytes exceeds configured limit ${limitBytes} bytes`
    )
    this.name = 'ImapMessageTooLargeError'
    this.sizeBytes = sizeBytes
    this.limitBytes = limitBytes
  }
}

type ParsedFrame = {
  line: string
  lines: string[]
  segments: ImapFrameSegment[]
  literals: Uint8Array[]
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function isLoopbackHost(host: string): boolean {
  const normalized = stripIpv6Brackets(host.trim().toLowerCase())
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost'
}

function isValidUid(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= IMAP_MAX_UID
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30
  return 31
}

/** Validate strict `YYYY-MM-DD` calendar date and format as RFC 3501 IMAP date (`1-Dec-2026`). */
export function formatImapDate(isoDate: string): string {
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) {
    throw new ImapError('invalid_argument', `Invalid ISO date "${isoDate}" (expected YYYY-MM-DD)`)
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1970 || year > 9999 || month < 1 || month > 12) {
    throw new ImapError('invalid_argument', `Out-of-range ISO date "${isoDate}"`)
  }
  const maxDay = daysInMonth(year, month)
  if (day < 1 || day > maxDay) {
    throw new ImapError('invalid_argument', `Invalid calendar day in date "${isoDate}"`)
  }
  return `${day}-${IMAP_MONTHS[month - 1]}-${year}`
}

/** Compute next calendar day for converting an inclusive UI end date to exclusive IMAP BEFORE. */
export function nextCalendarDate(isoDate: string): string {
  formatImapDate(isoDate)
  const [y, m, d] = isoDate.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + 1))
  const nextYearNum = dt.getUTCFullYear()
  if (nextYearNum > 9999) {
    throw new ImapError('invalid_argument', `Date "${isoDate}" overflows supported calendar range`)
  }
  const nextY = String(nextYearNum).padStart(4, '0')
  const nextM = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const nextD = String(dt.getUTCDate()).padStart(2, '0')
  return `${nextY}-${nextM}-${nextD}`
}

/** Encode mailbox names using IMAP Modified UTF-7 (RFC 3501 §5.1.3). */
export function encodeModifiedUtf7(mailbox: string): string {
  if (/[\r\n\0]/.test(mailbox)) {
    throw new ImapError('invalid_argument', 'Mailbox name must not contain control line breaks')
  }
  let out = ''
  let nonAscii = ''

  const flushNonAscii = () => {
    if (!nonAscii) return
    const utf16be = Buffer.alloc(nonAscii.length * 2)
    for (let i = 0; i < nonAscii.length; i++) {
      utf16be.writeUInt16BE(nonAscii.charCodeAt(i), i * 2)
    }
    const b64 = utf16be.toString('base64').replace(/=+$/, '').replace(/\//g, ',')
    out += `&${b64}-`
    nonAscii = ''
  }

  for (let i = 0; i < mailbox.length; i++) {
    const code = mailbox.charCodeAt(i)
    if (code >= 0x20 && code <= 0x7e) {
      flushNonAscii()
      out += mailbox[i] === '&' ? '&-' : mailbox[i]
    } else {
      nonAscii += mailbox[i]
    }
  }
  flushNonAscii()
  return out
}

function formatImapArg(value: string): { text: string; trailingLiteral?: Buffer } {
  const isPrintableAscii = /^[\x20-\x7e]*$/.test(value)
  if (isPrintableAscii) {
    const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return { text: `"${escaped}"` }
  }
  const buf = Buffer.from(value, 'utf8')
  return { text: `{${buf.length}}`, trailingLiteral: buf }
}

function sanitizeImapError(message: string): string {
  return sanitizeProxyString(message).replace(/(LOGIN\s+)("[^"]*"|\S+)(\s+)(.+)/i, '$1$2$3***')
}

function isFatalTransportError(err: unknown): boolean {
  if (err instanceof ImapError) {
    return (
      err.code === 'connection_closed' ||
      err.code === 'timeout' ||
      err.code === 'protocol_limit'
    )
  }
  return true
}

function isDefinitiveAuthRejection(message: string): boolean {
  // Structured RFC 3501 / RFC 5530 response codes take precedence over free-form server text.
  if (/\[(?:AUTHENTICATIONFAILED|AUTHORIZATIONFAILED)\]/i.test(message)) {
    return true
  }
  if (/\[(?:UNAVAILABLE|TEMPFAIL|SERVERBUG|INUSE|LIMIT|OVERQUOTA|TRYCREATE)\]/i.test(message)) {
    return false
  }
  if (/TRY AGAIN|TEMPORARY|BUSY/i.test(message)) {
    return false
  }
  return /INVALID CREDENTIALS|BAD PASSWORD|AUTHENTICATION FAILED|ERR\.LOGIN\.PASSERR|USER OR PASSWORD|AUTH(?:ENTICATION)?\s+DENIED|WRONG PASSWORD/i.test(
    message
  )
}

function batchUids(uids: readonly number[]): number[][] {
  const sorted = Array.from(new Set(uids.filter((u) => isValidUid(u)))).sort((a, b) => a - b)
  const batches: number[][] = []
  let current: number[] = []
  let currentLen = 0
  for (const uid of sorted) {
    const tokenLen = String(uid).length + (current.length > 0 ? 1 : 0)
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_UIDS || currentLen + tokenLen > MAX_BATCH_COMMAND_BYTES)
    ) {
      batches.push(current)
      current = []
      currentLen = 0
    }
    current.push(uid)
    currentLen += tokenLen
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function extractCapabilityTokens(line: string): string[] | null {
  const bracketCap = line.match(/\[CAPABILITY\s+([^\]]+)\]/i)
  const starCap = line.match(/^\*\s+CAPABILITY\s+(.+)$/i)
  const capText = bracketCap?.[1] ?? starCap?.[1]
  if (!capText) return null
  return capText
    .trim()
    .split(/\s+/)
    .map((token) => token.toUpperCase())
    .filter(Boolean)
}

function detectLiteralKind(contextText: string): 'header' | 'body' | 'part' | 'metadata' {
  const combined = contextText.toUpperCase()
  if (/BODY\[\]\s*$/.test(combined) || /BODY\.PEEK\[\]\s*$/.test(combined)) {
    return 'body'
  }
  if (
    /BODY(?:\.PEEK)?\[(?:HEADER|HEADER\.FIELDS(?:\.NOT)?\s*\([^)]*\))\]\s*$/.test(combined)
  ) {
    return 'header'
  }
  if (/BODY(?:\.PEEK)?\[[^\]]*\]<\d+>\s*$/.test(combined)) {
    return 'part'
  }
  if (/BODY(?:\.PEEK)?\[[1-9]\d*(?:\.[1-9]\d*)*\]\s*$/.test(combined)) {
    return 'part'
  }
  return 'metadata'
}

const SAFE_PART_SECTION_RE = /^[1-9]\d*(?:\.[1-9]\d*)*$/
const DEFAULT_MAX_PART_BYTES = 512 * 1024

function selectTextBodyCandidateParts(parts: readonly MailPartSummary[]): {
  candidates: MailPartSummary[]
  skippedBodyPart: boolean
} {
  const nestedMessageIds = parts
    .filter((p) => p.contentType.toLowerCase() === 'message/rfc822')
    .map((p) => p.partId)
  const candidates: MailPartSummary[] = []
  let skippedBodyPart = false
  for (const part of parts) {
    // Skip parts nested inside attached message/rfc822 items.
    if (nestedMessageIds.some((parentId) => part.partId.startsWith(`${parentId}.`))) {
      continue
    }
    const kind = classifyMimePart({
      contentType: part.contentType,
      disposition: part.disposition,
      contentId: part.contentId,
      filename: part.filename
    })
    if (kind !== 'body') continue
    if (!SAFE_PART_SECTION_RE.test(part.partId)) {
      skippedBodyPart = true
      continue
    }
    candidates.push(part)
  }
  return { candidates, skippedBodyPart }
}

export class ImapClient {
  private readonly options: ImapConnectOptions
  private readonly connectTimeoutMs: number
  private readonly commandTimeoutMs: number
  private readonly maxMessageBytes: number
  private readonly clientName: string
  private readonly clientVersion: string

  private socket: net.Socket | tls.TLSSocket | Duplex | null = null
  private pendingSocket: net.Socket | tls.TLSSocket | Duplex | null = null
  private pendingConnectAbort: AbortController | null = null
  private rxChunks: Buffer[] = []
  private rxLength = 0
  private frameQueue: ParsedFrame[] = []
  private frameWaiters: Array<{
    resolve: (frame: ParsedFrame) => void
    reject: (err: Error) => void
  }> = []
  private pendingLiteralBytes: number | null = null
  private currentLineParts: string[] = []
  private currentSegments: ImapFrameSegment[] = []
  private currentLiterals: Uint8Array[] = []
  private currentHeaderBytesAccumulated = 0
  private currentFrameLiteralBytes = 0
  private currentCommandLiteralBytes = 0
  private activeCommandLiteralLimit = DEFAULT_COMMAND_LITERAL_BUDGET_BYTES
  private activeBodyLiteralLimit = DEFAULT_MAX_MESSAGE_BYTES
  private activePartLiteralLimit = DEFAULT_MAX_PART_BYTES
  private closedError: Error | null = null
  private destroyed = false
  private tagSeq = 0
  private busy = false
  private capabilities = new Set<string>()
  private capabilitiesKnown = false
  private idResult: ImapIdResult = {
    attempted: false,
    status: 'skipped',
    detail: null
  }

  constructor(options: ImapConnectOptions) {
    this.options = options
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000
    this.commandTimeoutMs = options.commandTimeoutMs ?? 25_000
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    this.activeBodyLiteralLimit = this.maxMessageBytes
    this.clientName = options.clientName ?? PLUGIN_ID
    this.clientVersion = options.clientVersion ?? PLUGIN_VERSION
  }

  readonly supportsWakeSignal = true

  get supportsIdle(): boolean {
    return this.capabilitiesKnown && this.capabilities.has('IDLE')
  }

  get lastIdResult(): ImapIdResult {
    return { ...this.idResult }
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) {
      throw new ImapError('invalid_argument', 'IMAP client allows only one active command at a time')
    }
    this.busy = true
    try {
      return await operation()
    } finally {
      this.busy = false
    }
  }

  private resetCommandBudget(
    limitBytes = DEFAULT_COMMAND_LITERAL_BUDGET_BYTES,
    bodyLimitBytes = this.maxMessageBytes,
    partLimitBytes = DEFAULT_MAX_PART_BYTES
  ): void {
    this.currentCommandLiteralBytes = 0
    this.activeCommandLiteralLimit = limitBytes
    this.activeBodyLiteralLimit = bodyLimitBytes
    this.activePartLiteralLimit = partLimitBytes
  }

  private indexOfByteInRx(target: number): number {
    let offset = 0
    for (const chunk of this.rxChunks) {
      const idx = chunk.indexOf(target)
      if (idx >= 0) return offset + idx
      offset += chunk.length
    }
    return -1
  }

  private consumeRxBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0)
    const first = this.rxChunks[0]
    if (first && first.length === count) {
      this.rxChunks.shift()
      this.rxLength -= count
      return first
    }
    if (first && first.length > count) {
      const slice = first.subarray(0, count)
      this.rxChunks[0] = first.subarray(count)
      this.rxLength -= count
      return slice
    }
    const out = Buffer.allocUnsafe(count)
    let written = 0
    while (written < count && this.rxChunks.length > 0) {
      const chunk = this.rxChunks[0]
      const take = Math.min(chunk.length, count - written)
      chunk.copy(out, written, 0, take)
      written += take
      if (take === chunk.length) {
        this.rxChunks.shift()
      } else {
        this.rxChunks[0] = chunk.subarray(take)
      }
    }
    this.rxLength -= written
    return out
  }

  /** Open TCP/proxy connection, negotiate TLS/STARTTLS, and read the server greeting. */
  async connect(signal?: AbortSignal): Promise<void> {
    return this.withLock(async () => {
      if (this.socket || this.pendingSocket) {
        throw new ImapError('invalid_argument', 'IMAP socket is already open')
      }
      if (this.destroyed || signal?.aborted) {
        throw new ImapError('timeout', 'IMAP connection aborted')
      }

      const { host: rawHost, port, tlsMode, proxyUrl, allowInsecurePlain } = this.options
      if (!isValidHost(rawHost)) {
        throw new ImapError('invalid_argument', 'Invalid IMAP host')
      }
      const host = stripIpv6Brackets(rawHost)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ImapError('invalid_argument', 'Invalid IMAP port')
      }
      if (tlsMode !== 'tls' && tlsMode !== 'starttls' && tlsMode !== 'plain') {
        throw new ImapError('invalid_argument', 'Unsupported IMAP TLS mode')
      }
      if (tlsMode === 'plain' && !allowInsecurePlain && !isLoopbackHost(host)) {
        throw new ImapError(
          'invalid_argument',
          'Plaintext IMAP is prohibited for non-loopback hosts'
        )
      }

      const connectAbort = new AbortController()
      this.pendingConnectAbort = connectAbort
      const onCallerAbort = () => connectAbort.abort()
      signal?.addEventListener('abort', onCallerAbort, { once: true })

      try {
        if (this.options.transportFactory) {
          if (tlsMode !== 'plain') {
            throw new ImapError(
              'invalid_argument',
              'Injected test transportFactory is only permitted with tlsMode "plain"'
            )
          }
          const injected = await this.options.transportFactory({
            host,
            port,
            tlsMode,
            signal: connectAbort.signal
          })
          this.pendingSocket = injected
          if (connectAbort.signal.aborted || this.destroyed) {
            injected.destroy()
            throw new ImapError('timeout', 'IMAP connection aborted')
          }
          this.pendingSocket = null
          this.socket = injected
          this.attachSocketListeners(injected)
          if (typeof injected.resume === 'function') injected.resume()
          const greeting = await this.readNextFrame(this.connectTimeoutMs, connectAbort.signal)
          this.inspectGreetingAndCaps(greeting)
          return
        }

        const trimmedProxy = (proxyUrl ?? '').trim()

        if (tlsMode === 'tls') {
          if (trimmedProxy) {
            const tunnelSocket = await connectViaProxy({
              proxyUrl: trimmedProxy,
              targetHost: host,
              targetPort: port,
              timeoutMs: this.connectTimeoutMs,
              signal: connectAbort.signal
            })
            this.pendingSocket = tunnelSocket
            if (connectAbort.signal.aborted || this.destroyed) {
              tunnelSocket.destroy()
              throw new ImapError('timeout', 'IMAP connection aborted')
            }
            this.socket = await this.upgradeSocketToTls(tunnelSocket, host, connectAbort.signal)
          } else {
            this.socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
              let settled = false
              const cleanup = () => {
                clearTimeout(timer)
                connectAbort.signal.removeEventListener('abort', onAbort)
              }
              const onAbort = () => {
                if (settled) return
                settled = true
                cleanup()
                sock.destroy()
                reject(new ImapError('timeout', 'IMAP TLS connection aborted'))
              }
              const timer = setTimeout(() => {
                if (settled) return
                settled = true
                cleanup()
                sock.destroy()
                reject(
                  new ImapError(
                    'timeout',
                    `IMAP TLS connection timed out after ${this.connectTimeoutMs}ms`
                  )
                )
              }, this.connectTimeoutMs)

              const sock = tls.connect(
                { host, port, servername: host, rejectUnauthorized: true },
                () => {
                  if (settled) return
                  settled = true
                  cleanup()
                  resolve(sock)
                }
              )
              this.pendingSocket = sock
              connectAbort.signal.addEventListener('abort', onAbort, { once: true })
              sock.once('error', (err) => {
                if (settled) return
                settled = true
                cleanup()
                reject(new ImapError('connection_closed', sanitizeImapError(err.message)))
              })
            })
          }
          this.pendingSocket = null
          this.attachSocketListeners(this.socket)
          const greeting = await this.readNextFrame(this.connectTimeoutMs, connectAbort.signal)
          this.inspectGreetingAndCaps(greeting)
          return
        }

        const tcpSocket: net.Socket | tls.TLSSocket = trimmedProxy
          ? await connectViaProxy({
              proxyUrl: trimmedProxy,
              targetHost: host,
              targetPort: port,
              timeoutMs: this.connectTimeoutMs,
              signal: connectAbort.signal
            })
          : await new Promise<net.Socket>((resolve, reject) => {
              let settled = false
              const cleanup = () => {
                clearTimeout(timer)
                connectAbort.signal.removeEventListener('abort', onAbort)
              }
              const onAbort = () => {
                if (settled) return
                settled = true
                cleanup()
                sock.destroy()
                reject(new ImapError('timeout', 'IMAP TCP connection aborted'))
              }
              const timer = setTimeout(() => {
                if (settled) return
                settled = true
                cleanup()
                sock.destroy()
                reject(
                  new ImapError(
                    'timeout',
                    `IMAP TCP connection timed out after ${this.connectTimeoutMs}ms`
                  )
                )
              }, this.connectTimeoutMs)

              const sock = net.connect({ host, port }, () => {
                if (settled) return
                settled = true
                cleanup()
                resolve(sock)
              })
              this.pendingSocket = sock
              connectAbort.signal.addEventListener('abort', onAbort, { once: true })
              sock.once('error', (err) => {
                if (settled) return
                settled = true
                cleanup()
                reject(new ImapError('connection_closed', sanitizeImapError(err.message)))
              })
            })

        this.pendingSocket = null
        if (connectAbort.signal.aborted || this.destroyed) {
          tcpSocket.destroy()
          throw new ImapError('timeout', 'IMAP connection aborted')
        }
        this.socket = tcpSocket
        this.attachSocketListeners(tcpSocket)
        tcpSocket.resume()
        const greeting = await this.readNextFrame(this.connectTimeoutMs, connectAbort.signal)
        this.inspectGreetingAndCaps(greeting)

        if (tlsMode === 'starttls') {
          await this.runCommand('STARTTLS', connectAbort.signal)
          this.detachSocketListeners(tcpSocket)
          this.pendingSocket = tcpSocket
          const upgraded = await this.upgradeSocketToTls(tcpSocket, host, connectAbort.signal)
          this.pendingSocket = null
          this.socket = upgraded
          this.attachSocketListeners(upgraded)
          this.capabilities.clear()
          this.capabilitiesKnown = false
          await this.refreshCapabilities(connectAbort.signal)
        }
      } catch (err) {
        if (connectAbort.signal.aborted || this.destroyed) {
          this.destroy()
        }
        throw err
      } finally {
        signal?.removeEventListener('abort', onCallerAbort)
        if (this.pendingConnectAbort === connectAbort) {
          this.pendingConnectAbort = null
        }
        if (this.pendingSocket && this.pendingSocket !== this.socket) {
          this.pendingSocket.destroy()
          this.pendingSocket = null
        }
      }
    })
  }

  private async upgradeSocketToTls(
    baseSocket: net.Socket | tls.TLSSocket,
    host: string,
    signal?: AbortSignal
  ): Promise<tls.TLSSocket> {
    if (signal?.aborted || this.destroyed) {
      baseSocket.destroy()
      throw new ImapError('timeout', 'IMAP TLS handshake aborted')
    }
    return await new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        tlsSock.destroy()
        reject(new ImapError('timeout', 'IMAP STARTTLS handshake aborted'))
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        tlsSock.destroy()
        reject(new ImapError('timeout', 'IMAP STARTTLS handshake timed out'))
      }, this.connectTimeoutMs)

      const tlsSock = tls.connect(
        {
          socket: baseSocket,
          servername: host,
          rejectUnauthorized: true
        },
        () => {
          if (settled) return
          settled = true
          cleanup()
          resolve(tlsSock)
        }
      )
      this.pendingSocket = tlsSock
      signal?.addEventListener('abort', onAbort, { once: true })
      tlsSock.once('error', (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(new ImapError('connection_closed', sanitizeProxyString(err.message)))
      })
    })
  }

  /** Authenticate using LOGIN, refresh CAPABILITY (replacing prior set), and optionally send RFC 2971 ID. */
  async login(username: string, password: string, sendImapId: boolean): Promise<void> {
    return this.withLock(async () => {
      // Keep exact username bytes consistent with AccountConfig identity comparison (no implicit trim).
      const userArg = formatImapArg(username)
      const passArg = formatImapArg(password)
      const tag = this.nextTag()
      let loginSawCapabilities = false

      try {
        const frames = await this.sendArgsAndCollect(tag, 'LOGIN', [userArg, passArg])
        const latestCaps = this.findLatestCapabilities(frames)
        if (latestCaps) {
          this.capabilities = new Set(latestCaps)
          this.capabilitiesKnown = true
          loginSawCapabilities = true
        }
      } catch (err) {
        if (err instanceof ImapError && err.code === 'command_rejected') {
          const sanitized = sanitizeImapError(err.message)
          if (isDefinitiveAuthRejection(err.message)) {
            throw new ImapError('auth_failed', sanitized)
          }
          throw new ImapError('command_rejected', sanitized)
        }
        throw err instanceof ImapError
          ? new ImapError(err.code, sanitizeImapError(err.message))
          : new ImapError('connection_closed', sanitizeImapError(String(err)))
      }

      try {
        await this.refreshCapabilities()
      } catch (err) {
        if (isFatalTransportError(err)) throw err
        // Do not trust pre-auth IDLE declarations if post-auth CAPABILITY could not be confirmed.
        if (!loginSawCapabilities) {
          this.capabilities.clear()
          this.capabilitiesKnown = false
        }
      }

      if (!sendImapId) {
        this.idResult = { attempted: false, status: 'skipped', detail: null }
        return
      }

      const idName = formatImapArg(this.clientName).text
      const idVersion = formatImapArg(this.clientVersion).text
      try {
        await this.runCommand(`ID ("name" ${idName} "version" ${idVersion} "vendor" "Frogley")`)
        this.idResult = { attempted: true, status: 'ok', detail: null }
      } catch (err) {
        if (isFatalTransportError(err)) {
          this.idResult = {
            attempted: true,
            status: 'failed',
            detail: sanitizeImapError(err instanceof Error ? err.message : String(err))
          }
          throw err
        }
        this.idResult = {
          attempted: true,
          status: 'unsupported',
          detail: sanitizeImapError(err instanceof Error ? err.message : String(err))
        }
      }
    })
  }

  /** Open mailbox in strict read-only EXAMINE mode without altering message flags. */
  async examine(folder: string): Promise<ImapExamineResult> {
    return this.withLock(async () => {
      const target = folder || 'INBOX'
      const encoded = encodeModifiedUtf7(target)
      const folderArg = formatImapArg(encoded)
      const frames = await this.sendArgsAndCollect(this.nextTag(), 'EXAMINE', [folderArg])
      return this.parseMailboxSelection(target, frames)
    })
  }

  private parseMailboxSelection(
    folder: string,
    frames: readonly ParsedFrame[]
  ): ImapExamineResult {
    let exists = 0
    let uidValidity = 0
    let uidNext = 0
    for (const frame of frames) {
      for (const rawLine of frame.lines) {
        const existsMatch = rawLine.match(/^\*\s+(\d+)\s+EXISTS\b/i)
        if (existsMatch) exists = parseInt(existsMatch[1], 10)
        const validityMatch = rawLine.match(/\[UIDVALIDITY\s+(\d+)\]/i)
        if (validityMatch) uidValidity = parseInt(validityMatch[1], 10)
        const uidNextMatch = rawLine.match(/\[UIDNEXT\s+(\d+)\]/i)
        if (uidNextMatch) uidNext = parseInt(uidNextMatch[1], 10)
      }
    }
    return { folder, exists, uidValidity, uidNext }
  }

  /** Search UIDs strictly greater than `afterUid` (guards against RFC 3501 `N:*` wraparound). */
  async searchUidsAfter(
    afterUid: number,
    options?: { upperBoundUid?: number; windowSize?: number }
  ): Promise<number[]> {
    return this.withLock(async () => {
      if (!Number.isSafeInteger(afterUid) || afterUid < 0 || afterUid >= IMAP_MAX_UID) {
        throw new ImapError('invalid_argument', `Invalid afterUid "${afterUid}"`)
      }
      const startUid = Math.max(1, afterUid + 1)
      const upper = options?.upperBoundUid
      if (upper !== undefined && isValidUid(upper)) {
        if (upper < startUid) return []
        const windowSize = Math.max(100, Math.min(5000, options?.windowSize ?? DEFAULT_SEARCH_WINDOW_SIZE))
        const collected = new Set<number>()
        for (let lo = startUid; lo <= upper; lo += windowSize) {
          const hi = Math.min(upper, lo + windowSize - 1)
          const frames = await this.runCommand(`UID SEARCH UID ${lo}:${hi}`)
          for (const uid of this.extractSearchUids(frames, (u) => u > afterUid && u <= upper)) {
            collected.add(uid)
          }
        }
        return Array.from(collected).sort((a, b) => a - b)
      }

      const frames = await this.runCommand(`UID SEARCH UID ${startUid}:*`)
      return this.extractSearchUids(frames, (uid) => uid > afterUid)
    })
  }

  /**
   * Fetch the latest `limit` UIDs. Prefers sequence-number `FETCH <lo>:<hi> (UID)` when `exists`
   * is known so sparse mailboxes never miss surviving mail or hit unbounded SEARCH limits.
   */
  async searchLatestUids(
    limit: number,
    existsOrUidNext?: number,
    explicitUidNext?: number
  ): Promise<number[]> {
    return this.withLock(async () => {
      const targetCount = Math.max(1, Math.min(100, Math.floor(limit)))
      const hasExplicitExists = explicitUidNext !== undefined
      const exists = hasExplicitExists ? existsOrUidNext : undefined
      const uidNext = hasExplicitExists ? explicitUidNext : existsOrUidNext

      if (exists !== undefined) {
        if (!Number.isSafeInteger(exists) || exists < 0) {
          throw new ImapError('invalid_argument', `Invalid EXISTS count "${exists}"`)
        }
        if (exists === 0) return []
        const lo = Math.max(1, exists - targetCount + 1)
        const frames = await this.runCommand(`FETCH ${lo}:${exists} (UID)`)
        const uidSet = new Set<number>()
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (attrs?.uid !== null && attrs?.uid !== undefined) {
            uidSet.add(attrs.uid)
          }
        }
        return Array.from(uidSet)
          .sort((a, b) => a - b)
          .slice(-targetCount)
      }

      const upper = uidNext !== undefined && uidNext > 1 ? Math.min(IMAP_MAX_UID, uidNext - 1) : null
      if (upper === null) {
        throw new ImapError(
          'protocol_limit',
          'Cannot safely search latest UIDs without EXISTS or UIDNEXT metadata'
        )
      }

      const found = new Set<number>()
      let hi = upper
      let windowsScanned = 0
      while (hi >= 1 && found.size < targetCount && windowsScanned < MAX_SEARCH_WINDOWS) {
        const lo = Math.max(1, hi - DEFAULT_SEARCH_WINDOW_SIZE + 1)
        const frames = await this.runCommand(`UID SEARCH UID ${lo}:${hi}`)
        for (const uid of this.extractSearchUids(frames, (u) => u >= lo && u <= hi)) {
          found.add(uid)
        }
        hi = lo - 1
        windowsScanned += 1
      }
      if (found.size === 0 && hi >= 1) {
        throw new ImapError(
          'protocol_limit',
          'Bounded UID search reached window limit without finding surviving messages'
        )
      }
      return Array.from(found)
        .sort((a, b) => a - b)
        .slice(-targetCount)
    })
  }

  /**
   * Search UIDs by IMAP INTERNALDATE range (`since` inclusive, `before` exclusive) using a single
   * stable `UID SEARCH SINCE ... [BEFORE ...]` command so large mailboxes are not capped by fixed
   * window counts and concurrent EXPUNGE operations cannot cause sequence drift misses.
   * Remaining `budgetMs` is enforced directly on the in-flight command deadline.
   */
  async searchUidsSince(
    range: ImapDateRange,
    options?: {
      exists?: number
      budgetMs?: number
      signal?: AbortSignal
    }
  ): Promise<number[]> {
    return this.withLock(async () => {
      const sinceToken = formatImapDate(range.since)
      let criteria = `SINCE ${sinceToken}`
      if (range.before !== undefined) {
        const beforeToken = formatImapDate(range.before)
        if (range.before <= range.since) {
          throw new ImapError(
            'invalid_argument',
            `Date range end "${range.before}" must be after start "${range.since}"`
          )
        }
        criteria += ` BEFORE ${beforeToken}`
      }

      if (options?.exists !== undefined) {
        if (!Number.isSafeInteger(options.exists) || options.exists < 0) {
          throw new ImapError('invalid_argument', `Invalid EXISTS count "${options.exists}"`)
        }
        if (options.exists === 0) return []
      }

      const budgetMs = Math.max(1, options?.budgetMs ?? DEFAULT_DATE_SEARCH_BUDGET_MS)
      const frames = await this.runCommand(
        `UID SEARCH ${criteria}`,
        options?.signal,
        DEFAULT_COMMAND_LITERAL_BUDGET_BYTES,
        budgetMs
      )
      return this.extractSearchUids(frames)
    })
  }

  private extractSearchUids(
    frames: readonly ParsedFrame[],
    predicate: (uid: number) => boolean = () => true
  ): number[] {
    const uidSet = new Set<number>()
    for (const frame of frames) {
      const match = frame.line.match(/^\*\s+SEARCH(?:\s+(.*))?$/i)
      if (!match || !match[1]) continue
      for (const token of match[1].trim().split(/\s+/)) {
        if (!/^\d+$/.test(token)) continue
        const uid = Number(token)
        if (isValidUid(uid) && predicate(uid)) {
          uidSet.add(uid)
        }
      }
    }
    return Array.from(uidSet).sort((a, b) => a - b)
  }

  /** Fetch headers using exact FETCH attribute literal association (BODY.PEEK). */
  async fetchHeaders(uids: readonly number[]): Promise<MailHeader[]> {
    return this.withLock(async () => {
      const batches = batchUids(uids)
      if (batches.length === 0) return []
      const byUid = new Map<number, MailHeader>()

      for (const batch of batches) {
        const expected = new Set(batch)
        const frames = await this.runCommand(
          `UID FETCH ${batch.join(',')} (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)])`,
          undefined,
          Math.min(DEFAULT_COMMAND_LITERAL_BUDGET_BYTES, batch.length * MAX_HEADER_BYTES)
        )
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (!attrs || attrs.uid === null || !expected.has(attrs.uid) || !attrs.headerBytes) {
            continue
          }
          if (attrs.headerBytes.length > MAX_HEADER_BYTES) {
            throw new ImapError(
              'protocol_limit',
              `IMAP header literal exceeded ${MAX_HEADER_BYTES} bytes`
            )
          }
          byUid.set(attrs.uid, parseEmailHeader(attrs.headerBytes, attrs.uid))
        }
      }

      return Array.from(byUid.values()).sort((a, b) => a.uid - b.uid)
    })
  }

  /** Fetch pre-screen summaries aggregated per UID while ignoring unrelated flag-only FETCH updates. */
  async fetchSummaries(uids: readonly number[]): Promise<MailSummary[]> {
    return this.withLock(async () => {
      const batches = batchUids(uids)
      if (batches.length === 0) return []
      const byUid = new Map<number, MailSummary>()

      for (const batch of batches) {
        const expected = new Set(batch)
        const frames = await this.runCommand(
          `UID FETCH ${batch.join(',')} (UID INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)])`,
          undefined,
          Math.min(
            DEFAULT_COMMAND_LITERAL_BUDGET_BYTES,
            batch.length * (MAX_HEADER_BYTES + MAX_METADATA_LITERAL_BYTES)
          )
        )
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (!attrs || attrs.uid === null || !expected.has(attrs.uid)) continue

          const hasSummaryData =
            attrs.headerBytes !== null ||
            attrs.internalDate !== null ||
            attrs.sizeBytes !== null ||
            attrs.bodyStructure.structureStatus === 'available' ||
            attrs.bodyStructure.parts.length > 0
          if (!hasSummaryData) continue

          if (attrs.headerBytes && attrs.headerBytes.length > MAX_HEADER_BYTES) {
            throw new ImapError(
              'protocol_limit',
              `IMAP header literal exceeded ${MAX_HEADER_BYTES} bytes`
            )
          }
          const header = attrs.headerBytes ? parseEmailHeader(attrs.headerBytes, attrs.uid) : null
          const prev = byUid.get(attrs.uid)
          byUid.set(attrs.uid, {
            uid: attrs.uid,
            messageId: header ? (header.messageId || null) : (prev?.messageId ?? null),
            subject: header ? header.subject : (prev?.subject ?? ''),
            fromName: header ? header.fromName : (prev?.fromName ?? ''),
            fromAddress: header ? header.fromAddress : (prev?.fromAddress ?? ''),
            headerDate: header ? (header.date || null) : (prev?.headerDate ?? null),
            internalDate: attrs.internalDate ?? prev?.internalDate ?? null,
            sizeBytes: attrs.sizeBytes ?? prev?.sizeBytes ?? null,
            structureStatus:
              attrs.bodyStructure.structureStatus === 'available'
                ? 'available'
                : (prev?.structureStatus ?? 'unknown'),
            parts:
              attrs.bodyStructure.structureStatus === 'available'
                ? attrs.bodyStructure.parts
                : (prev?.parts ?? []),
            headersPresent: header !== null ? true : (prev?.headersPresent ?? false)
          })
        }
      }

      return Array.from(byUid.values()).sort((a, b) => a.uid - b.uid)
    })
  }

  /** Fetch flags read-only for verifying unread state preservation. */
  async fetchFlags(uids: readonly number[]): Promise<Map<number, string[]>> {
    return this.withLock(async () => {
      const result = new Map<number, string[]>()
      const batches = batchUids(uids)
      for (const batch of batches) {
        const expected = new Set(batch)
        const frames = await this.runCommand(`UID FETCH ${batch.join(',')} (UID FLAGS)`)
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (!attrs || attrs.uid === null || !expected.has(attrs.uid) || attrs.flags === null) {
            continue
          }
          result.set(attrs.uid, attrs.flags)
        }
      }
      return result
    })
  }

  /** Fetch a single complete RFC 5322 message via BODY.PEEK[] with exact UID and non-partial checks. */
  async fetchFullMessage(
    uid: number,
    options?: { maxBytes?: number; signal?: AbortSignal }
  ): Promise<ParsedMail | null> {
    return this.withLock(async () => {
      if (!isValidUid(uid)) {
        throw new ImapError('invalid_argument', `Invalid UID "${uid}"`)
      }
      const effectiveMaxBytes =
        options?.maxBytes !== undefined
          ? Math.max(1, Math.min(this.maxMessageBytes, Math.floor(options.maxBytes)))
          : this.maxMessageBytes
      if (options?.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)) {
        throw new ImapError('invalid_argument', `Invalid maxBytes "${options.maxBytes}"`)
      }
      const frames = await this.runCommand(
        `UID FETCH ${uid} (UID BODY.PEEK[])`,
        options?.signal,
        effectiveMaxBytes,
        undefined,
        effectiveMaxBytes
      )
      let matchedBody: Uint8Array | null = null
      for (const frame of frames) {
        if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
        const attrs = parseFetchFrame(frame.segments)
        if (!attrs || attrs.uid !== uid || !attrs.bodyBytes) continue
        if (attrs.bodyBytes.length > effectiveMaxBytes) {
          throw new ImapMessageTooLargeError(attrs.bodyBytes.length, effectiveMaxBytes)
        }
        if (matchedBody !== null) {
          throw new ImapError('protocol_limit', `Conflicting BODY[] responses for UID ${uid}`)
        }
        matchedBody = attrs.bodyBytes
      }
      return matchedBody ? parseEmail(matchedBody, uid) : null
    })
  }

  /**
   * Bounded text-body fetcher for oversized messages whose full BODY.PEEK[] exceeds configured limits.
   * Never downloads oversized attachments and never treats partial BODY[]<0.N> prefixes as complete mail.
   */
  async fetchMessageBodyParts(
    uid: number,
    parts: readonly MailPartSummary[],
    options: FetchBodyPartsOptions
  ): Promise<FetchedBodyPartsResult> {
    return this.withLock(async () => {
      if (!isValidUid(uid)) {
        throw new ImapError('invalid_argument', `Invalid UID "${uid}"`)
      }
      if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
        throw new ImapError('invalid_argument', `Invalid maxBytes "${options.maxBytes}"`)
      }
      const totalBudget = Math.floor(options.maxBytes)
      const perPartCap = Math.max(
        1,
        Math.min(totalBudget, Math.floor(options.maxPartBytes ?? DEFAULT_MAX_PART_BYTES))
      )
      const warnings: string[] = []
      const textParts: string[] = []
      const htmlParts: string[] = []
      let remaining = totalBudget
      let bodyTruncated = false
      let fetchedAnyCandidate = false

      const { candidates, skippedBodyPart } = selectTextBodyCandidateParts(parts)
      if (skippedBodyPart) {
        bodyTruncated = true
        warnings.push('body_part_skipped_unsafe_section')
      }
      for (const part of candidates) {
        if (remaining <= 0) {
          bodyTruncated = true
          warnings.push('oversized_body_budget_exhausted')
          break
        }
        const limit = Math.max(1, Math.min(remaining, perPartCap))
        const frames = await this.runCommand(
          `UID FETCH ${uid} (UID BODY.PEEK[${part.partId}]<0.${limit}>)`,
          options.signal,
          limit + MAX_METADATA_LITERAL_BYTES,
          undefined,
          this.maxMessageBytes,
          limit
        )
        let matchingSections: Array<{ section: string; origin: number | null; bytes: Uint8Array }> = []
        let sawWrongOrigin = false
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (!attrs || attrs.uid !== uid) continue
          for (const s of attrs.bodySections ?? []) {
            if (s.section === part.partId && (s.origin === 0 || s.origin === null)) {
              matchingSections.push(s)
            } else if (s.section === part.partId && s.origin !== null && s.origin !== 0) {
              sawWrongOrigin = true
            }
          }
        }
        if (sawWrongOrigin) {
          bodyTruncated = true
          warnings.push(`unexpected_partial_origin_part_${part.partId}`)
        }
        if (matchingSections.length === 0) {
          bodyTruncated = true
          warnings.push(`body_part_missing_${part.partId}`)
          continue
        }
        if (matchingSections.length > 1) {
          bodyTruncated = true
          warnings.push(`body_part_conflict_${part.partId}`)
          continue
        }
        const bytes = matchingSections[0].bytes
        fetchedAnyCandidate = true
        remaining -= bytes.length
        if (
          (part.sizeBytes !== null && part.sizeBytes > limit) ||
          (part.sizeBytes === null && bytes.length >= limit)
        ) {
          bodyTruncated = true
          warnings.push(`body_part_truncated_${part.partId}`)
        } else if (part.sizeBytes !== null && bytes.length < part.sizeBytes) {
          bodyTruncated = true
          warnings.push(`body_part_short_read_${part.partId}`)
        }
        const decoded = decodeBodyPartBytes(bytes, part.encoding, part.charset)
        if (decoded.lossyFallback) {
          warnings.push(`charset_lossy_fallback: part ${part.partId} used ${decoded.usedCharset}`)
        }
        if (part.contentType === 'text/html') {
          htmlParts.push(decoded.text)
        } else {
          textParts.push(decoded.text)
        }
      }

      if (!fetchedAnyCandidate) {
        const prefixLimit = Math.max(1, Math.min(totalBudget, perPartCap))
        const frames = await this.runCommand(
          `UID FETCH ${uid} (UID BODY.PEEK[]<0.${prefixLimit}>)`,
          options.signal,
          prefixLimit + MAX_METADATA_LITERAL_BYTES,
          undefined,
          this.maxMessageBytes,
          prefixLimit
        )
        let prefixBytes: Uint8Array | null = null
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (!attrs || attrs.uid !== uid) continue
          const section = (attrs.bodySections ?? []).find(
            (s) => s.section === '' && s.origin === 0
          )
          if (section) {
            prefixBytes = section.bytes
          }
        }
        bodyTruncated = true
        warnings.push(
          parts.length === 0
            ? 'oversized_structure_unknown_prefix_only'
            : 'oversized_body_prefix_only'
        )
        if (prefixBytes && prefixBytes.length > 0) {
          const partialParsed = parseEmail(prefixBytes, uid)
          if (partialParsed.plainText) textParts.push(partialParsed.plainText)
          if (partialParsed.html) htmlParts.push(partialParsed.html)
          warnings.push(...partialParsed.warnings)
        }
      }

      const plainText = textParts.length > 0 ? textParts.join('\n\n').replace(/\r\n/g, '\n').trim() : null
      const html = htmlParts.length > 0 ? htmlParts.join('\n\n').trim() : null
      const searchableText =
        plainText !== null && plainText.length > 0
          ? plainText
          : html !== null
            ? htmlToPlainText(html)
            : ''

      return {
        uid,
        plainText,
        html,
        searchableText,
        bodyTruncated,
        warnings
      }
    })
  }

  /**
   * Explicitly mark a single message `\Seen` after local archiving and downstream dispatch succeed.
   * Requires matching `expectedUidValidity` and verifies the resulting `\Seen` flag via UID FETCH.
   */
  async markAsSeen(
    folder: string,
    uid: number,
    expectedUidValidity: number
  ): Promise<ImapMarkAsSeenResult> {
    if (!isValidUid(uid)) {
      throw new ImapError('invalid_argument', `Invalid UID "${uid}"`)
    }
    if (!Number.isSafeInteger(expectedUidValidity) || expectedUidValidity <= 0) {
      throw new ImapError('invalid_argument', `Invalid expectedUidValidity "${expectedUidValidity}"`)
    }
    const target = folder || 'INBOX'
    const encoded = encodeModifiedUtf7(target)

    return this.withLock(async () => {
      try {
        const selectFrames = await this.sendArgsAndCollect(this.nextTag(), 'SELECT', [
          formatImapArg(encoded)
        ])
        const readOnly = selectFrames.some((frame) =>
          frame.lines.some((line) => /\[READ-ONLY\]/i.test(line))
        )
        if (readOnly) {
          return {
            marked: false,
            error: `Mailbox "${target}" opened read-only; cannot set \\Seen`
          }
        }
        const selected = this.parseMailboxSelection(target, selectFrames)
        if (selected.uidValidity <= 0 || selected.uidValidity !== expectedUidValidity) {
          return {
            marked: false,
            error: `Mailbox UIDVALIDITY mismatch (expected ${expectedUidValidity}, got ${selected.uidValidity || 'missing'})`
          }
        }
        await this.runCommand(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`)

        const verifyFrames = await this.runCommand(`UID FETCH ${uid} (UID FLAGS)`)
        let verifiedFlags: string[] | null = null
        for (const frame of verifyFrames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (attrs && attrs.uid === uid && attrs.flags !== null) {
            verifiedFlags = attrs.flags
          }
        }
        if (!verifiedFlags) {
          return {
            marked: false,
            error: `Unable to verify \\Seen flag: UID ${uid} not found after STORE`
          }
        }
        const hasSeen = verifiedFlags.some((flag) => flag.toLowerCase() === '\\seen')
        if (!hasSeen) {
          return {
            marked: false,
            error: `Server did not persist \\Seen flag for UID ${uid}`
          }
        }
        return { marked: true }
      } catch (err) {
        return {
          marked: false,
          error: sanitizeImapError(err instanceof Error ? err.message : String(err))
        }
      }
    })
  }

  /**
   * Enter RFC 2177 IDLE and exit cleanly via DONE upon mail arrival, timeout, shutdown `signal`,
   * or optional `wakeSignal` (which waits for `+ idling` before sending DONE so the connection stays alive).
   */
  async idle(
    signal: AbortSignal,
    timeoutMs = 15 * 60 * 1000,
    wakeSignal?: AbortSignal
  ): Promise<ImapIdleResult> {
    return this.withLock(async () => {
      if (signal.aborted) return 'aborted'
      const tag = this.nextTag()
      await this.writeRaw(`${tag} IDLE\r\n`)

      // Consume legitimate untagged mailbox updates arriving before the `+ idling` continuation.
      let sawNewMailDuringInit = false
      const initDeadline = Date.now() + this.commandTimeoutMs
      let initFrames = 0
      while (true) {
        const remaining = initDeadline - Date.now()
        if (remaining <= 0 || initFrames >= MAX_IDLE_INIT_FRAMES) {
          throw new ImapError('timeout', 'Timed out waiting for IDLE continuation')
        }
        let frame: ParsedFrame
        try {
          frame = await this.readNextFrame(remaining, signal)
        } catch (err) {
          if (signal.aborted) {
            this.destroy()
            return 'aborted'
          }
          throw err
        }
        initFrames += 1
        if (frame.line.startsWith('+')) {
          break
        }
        const upper = frame.line.toUpperCase()
        if (upper.startsWith(`${tag} BAD`) || upper.startsWith(`${tag} NO`)) {
          throw new ImapError('command_rejected', `IDLE rejected: ${frame.line}`)
        }
        if (/^\*\s+BYE\b/i.test(frame.line)) {
          throw new ImapError('connection_closed', `Server closed connection before IDLE: ${frame.line}`)
        }
        if (/^\*\s+\d+\s+(EXISTS|RECENT)\b/i.test(frame.line)) {
          sawNewMailDuringInit = true
          continue
        }
        if (
          /^\*\s+(?:\d+\s+(?:EXPUNGE|FETCH)|OK|NO|BAD|FLAGS|LIST|STATUS)\b/i.test(frame.line)
        ) {
          continue
        }
        throw new ImapError('protocol_limit', `Unexpected IDLE response: ${frame.line}`)
      }

      let reason: ImapIdleResult = sawNewMailDuringInit
        ? 'new_mail'
        : wakeSignal?.aborted
          ? 'aborted'
          : 'timeout'
      if (!sawNewMailDuringInit && !wakeSignal?.aborted) {
        const pumpAbort = new AbortController()
        let abortListener: (() => void) | null = null
        let wakeListener: (() => void) | null = null
        let timer: ReturnType<typeof setTimeout> | null = null

        try {
          reason = await new Promise<ImapIdleResult>((resolve, reject) => {
            let finished = false
            const finish = (outcome: ImapIdleResult) => {
              if (finished) return
              finished = true
              pumpAbort.abort()
              resolve(outcome)
            }
            const fail = (err: Error) => {
              if (finished) return
              finished = true
              pumpAbort.abort()
              reject(err)
            }

            timer = setTimeout(() => finish('timeout'), timeoutMs)
            abortListener = () => finish('aborted')
            wakeListener = () => finish('aborted')
            signal.addEventListener('abort', abortListener, { once: true })
            wakeSignal?.addEventListener('abort', wakeListener, { once: true })

            const pump = async () => {
              try {
                while (!finished) {
                  const frame = await this.readNextFrame(timeoutMs + 30_000, pumpAbort.signal)
                  if (finished) return
                  if (/^\*\s+\d+\s+(EXISTS|RECENT)\b/i.test(frame.line)) {
                    finish('new_mail')
                    return
                  }
                  if (/^\*\s+BYE\b/i.test(frame.line)) {
                    fail(
                      new ImapError(
                        'connection_closed',
                        `Server closed connection during IDLE: ${frame.line}`
                      )
                    )
                    return
                  }
                }
              } catch (err) {
                if (pumpAbort.signal.aborted || finished) return
                fail(err instanceof Error ? err : new Error(String(err)))
              }
            }
            void pump()
          })
        } finally {
          pumpAbort.abort()
          if (timer) clearTimeout(timer)
          if (abortListener) signal.removeEventListener('abort', abortListener)
          if (wakeListener) wakeSignal?.removeEventListener('abort', wakeListener)
        }
      }

      await this.writeRaw('DONE\r\n')
      const doneDeadline = Date.now() + (reason === 'aborted' ? 1_500 : 8_000)
      while (Date.now() < doneDeadline) {
        const remaining = Math.max(200, doneDeadline - Date.now())
        const frame = await this.readNextFrame(remaining)
        if (frame.line.startsWith(`${tag} `)) {
          const status = frame.line.slice(tag.length + 1).trim().toUpperCase()
          if (status.startsWith('OK')) return reason
          throw new ImapError('command_rejected', `IDLE termination failed: ${frame.line}`)
        }
        if (/^\*\s+\d+\s+(EXISTS|RECENT)\b/i.test(frame.line) && reason === 'timeout') {
          reason = 'new_mail'
        }
      }
      throw new ImapError('timeout', 'Timed out waiting for IDLE DONE confirmation')
    })
  }

  /** Gracefully LOGOUT and destroy the underlying socket. */
  async close(): Promise<void> {
    const sock = this.socket
    if (!sock) {
      this.destroy()
      return
    }
    try {
      if (!sock.destroyed && sock.writable) {
        const tag = this.nextTag()
        await Promise.race([
          this.writeRaw(`${tag} LOGOUT\r\n`),
          new Promise<void>((resolve) => setTimeout(resolve, 600))
        ])
      }
    } catch {
      // Ignore write failures during shutdown.
    } finally {
      this.destroy()
    }
  }

  /** Immediately destroy active and pending sockets and reject all waiters. */
  destroy(): void {
    this.destroyed = true
    if (this.pendingConnectAbort) {
      this.pendingConnectAbort.abort()
      this.pendingConnectAbort = null
    }
    if (this.pendingSocket) {
      const pending = this.pendingSocket
      this.pendingSocket = null
      pending.on('error', () => {})
      if (!pending.destroyed) pending.destroy()
    }
    const sock = this.socket
    this.socket = null
    if (sock) {
      this.detachSocketListeners(sock)
      sock.on('error', () => {})
      if (!sock.destroyed) sock.destroy()
    }
    this.failAllWaiters(new ImapError('connection_closed', 'IMAP connection closed'))
  }

  private async refreshCapabilities(signal?: AbortSignal): Promise<void> {
    const frames = await this.runCommand('CAPABILITY', signal)
    const latestCaps = this.findLatestCapabilities(frames)
    if (latestCaps) {
      this.capabilities = new Set(latestCaps)
      this.capabilitiesKnown = true
    } else {
      this.capabilities.clear()
      this.capabilitiesKnown = false
    }
  }

  private findLatestCapabilities(frames: readonly ParsedFrame[]): string[] | null {
    let latest: string[] | null = null
    for (const frame of frames) {
      for (const line of frame.lines) {
        const tokens = extractCapabilityTokens(line)
        if (tokens) latest = tokens
      }
    }
    return latest
  }

  private nextTag(): string {
    this.tagSeq += 1
    return `A${String(this.tagSeq).padStart(4, '0')}`
  }

  private async runCommand(
    commandBody: string,
    signal?: AbortSignal,
    literalBudgetBytes = DEFAULT_COMMAND_LITERAL_BUDGET_BYTES,
    timeoutBudgetMs?: number,
    bodyLiteralLimit = this.maxMessageBytes,
    partLiteralLimit = DEFAULT_MAX_PART_BYTES
  ): Promise<ParsedFrame[]> {
    const tag = this.nextTag()
    this.resetCommandBudget(literalBudgetBytes, bodyLiteralLimit, partLiteralLimit)
    await this.writeRaw(`${tag} ${commandBody}\r\n`)
    return this.collectTaggedFrames(tag, signal, timeoutBudgetMs)
  }

  private async sendArgsAndCollect(
    tag: string,
    commandName: string,
    args: Array<{ text: string; trailingLiteral?: Buffer }>,
    signal?: AbortSignal,
    timeoutBudgetMs?: number
  ): Promise<ParsedFrame[]> {
    this.resetCommandBudget(DEFAULT_COMMAND_LITERAL_BUDGET_BYTES)
    const hasLiteral = args.some((a) => Boolean(a.trailingLiteral))
    if (!hasLiteral) {
      await this.writeRaw(`${tag} ${commandName} ${args.map((a) => a.text).join(' ')}\r\n`)
      return this.collectTaggedFrames(tag, signal, timeoutBudgetMs)
    }

    await this.writeRaw(`${tag} ${commandName}`)
    for (const arg of args) {
      if (!arg.trailingLiteral) {
        await this.writeRaw(` ${arg.text}`)
        continue
      }
      await this.writeRaw(` ${arg.text}\r\n`)
      const cont = await this.readNextFrame(this.commandTimeoutMs, signal)
      if (!cont.line.startsWith('+')) {
        throw new ImapError(
          'command_rejected',
          `IMAP server rejected literal continuation: ${cont.line}`
        )
      }
      await this.writeRaw(arg.trailingLiteral)
    }
    await this.writeRaw('\r\n')
    return this.collectTaggedFrames(tag, signal, timeoutBudgetMs)
  }

  private async collectTaggedFrames(
    tag: string,
    signal?: AbortSignal,
    timeoutBudgetMs?: number
  ): Promise<ParsedFrame[]> {
    const collected: ParsedFrame[] = []
    let frameCount = 0
    let textBytes = 0
    const maxBudget = Math.min(MAX_COMMAND_TOTAL_MS, this.commandTimeoutMs * 2)
    const effectiveBudget =
      timeoutBudgetMs !== undefined
        ? Math.max(1, Math.min(MAX_COMMAND_TOTAL_MS, timeoutBudgetMs))
        : maxBudget
    const deadline = Date.now() + effectiveBudget

    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const err = new ImapError('timeout', `IMAP command (${tag}) exceeded total deadline`)
        this.abortForProtocolLimit(err)
        throw err
      }
      let frame: ParsedFrame
      try {
        frame = await this.readNextFrame(Math.min(this.commandTimeoutMs, remaining), signal)
      } catch (err) {
        if (err instanceof ImapError && err.code === 'timeout') {
          this.abortForProtocolLimit(err)
        }
        throw err
      }
      frameCount += 1
      textBytes += frame.line.length
      if (frameCount > MAX_COMMAND_FRAMES) {
        const err = new ImapError(
          'protocol_limit',
          `IMAP command (${tag}) exceeded max frame count (${MAX_COMMAND_FRAMES})`
        )
        this.abortForProtocolLimit(err)
        throw err
      }
      if (textBytes > MAX_COMMAND_TEXT_BYTES) {
        const err = new ImapError(
          'protocol_limit',
          `IMAP command (${tag}) exceeded max text bytes (${MAX_COMMAND_TEXT_BYTES})`
        )
        this.abortForProtocolLimit(err)
        throw err
      }
      collected.push(frame)

      if (frame.line.startsWith(`${tag} `)) {
        const rest = frame.line.slice(tag.length + 1).trim()
        const upper = rest.toUpperCase()
        if (upper.startsWith('OK')) return collected
        throw new ImapError('command_rejected', `IMAP command failed (${tag}): ${rest}`)
      }
      if (/^\*\s+BYE\b/i.test(frame.line)) {
        throw new ImapError('connection_closed', `IMAP server sent BYE: ${frame.line}`)
      }
    }
  }

  private inspectGreetingAndCaps(frame: ParsedFrame): void {
    const caps = extractCapabilityTokens(frame.line)
    if (caps) {
      this.capabilities = new Set(caps)
      this.capabilitiesKnown = true
    } else {
      this.capabilities.clear()
      this.capabilitiesKnown = false
    }
    if (!/^\*\s+(OK|PREAUTH)\b/i.test(frame.line)) {
      throw new ImapError('protocol_limit', `Unexpected IMAP greeting: ${frame.line}`)
    }
  }

  private async writeRaw(data: string | Buffer): Promise<void> {
    const sock = this.socket
    const isClosed =
      !sock ||
      sock.destroyed ||
      !sock.writable ||
      ('closed' in sock && Boolean(sock.closed)) ||
      ('writableEnded' in sock && Boolean(sock.writableEnded)) ||
      ('readableEnded' in sock && Boolean(sock.readableEnded))
    if (isClosed) {
      throw this.closedError ?? new ImapError('connection_closed', 'IMAP socket is not writable')
    }
    await new Promise<void>((resolve, reject) => {
      try {
        sock.write(data, (err) => {
          if (err) reject(new ImapError('connection_closed', sanitizeImapError(err.message)))
          else resolve()
        })
      } catch (err) {
        reject(
          new ImapError(
            'connection_closed',
            sanitizeImapError(err instanceof Error ? err.message : String(err))
          )
        )
      }
    })
  }

  private readNextFrame(timeoutMs: number, abortSignal?: AbortSignal): Promise<ParsedFrame> {
    if (this.frameQueue.length > 0) {
      return Promise.resolve(this.frameQueue.shift()!)
    }
    if (this.closedError) {
      return Promise.reject(this.closedError)
    }
    const sock = this.socket
    if (
      !sock ||
      sock.destroyed ||
      ('closed' in sock && Boolean(sock.closed)) ||
      ('readableEnded' in sock && Boolean(sock.readableEnded))
    ) {
      return Promise.reject(new ImapError('connection_closed', 'IMAP connection closed by peer'))
    }
    if (abortSignal?.aborted) {
      return Promise.reject(new ImapError('timeout', 'IMAP wait aborted'))
    }
    return new Promise<ParsedFrame>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        abortSignal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        const idx = this.frameWaiters.indexOf(waiter)
        if (idx >= 0) this.frameWaiters.splice(idx, 1)
        cleanup()
        reject(new ImapError('timeout', 'IMAP wait aborted'))
      }
      const timer = setTimeout(() => {
        const idx = this.frameWaiters.indexOf(waiter)
        if (idx >= 0) this.frameWaiters.splice(idx, 1)
        cleanup()
        reject(new ImapError('timeout', `IMAP response timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      const waiter = {
        resolve: (frame: ParsedFrame) => {
          cleanup()
          resolve(frame)
        },
        reject: (err: Error) => {
          cleanup()
          reject(err)
        }
      }
      abortSignal?.addEventListener('abort', onAbort, { once: true })
      this.frameWaiters.push(waiter)
    })
  }

  private readonly onSocketData = (chunk: Buffer) => {
    this.rxChunks.push(chunk)
    this.rxLength += chunk.length
    this.drainFrames()
  }

  private readonly onSocketError = (err: Error) => {
    this.failAllWaiters(new ImapError('connection_closed', sanitizeImapError(err.message)))
  }

  private readonly onSocketEnd = () => {
    this.failAllWaiters(new ImapError('connection_closed', 'IMAP connection ended by peer'))
  }

  private readonly onSocketClose = () => {
    this.failAllWaiters(new ImapError('connection_closed', 'IMAP connection closed by peer'))
  }

  private attachSocketListeners(sock: net.Socket | tls.TLSSocket | Duplex): void {
    if ('setKeepAlive' in sock && typeof sock.setKeepAlive === 'function') {
      sock.setKeepAlive(true, 60_000)
    }
    sock.on('data', this.onSocketData)
    sock.on('error', this.onSocketError)
    sock.on('end', this.onSocketEnd)
    sock.on('close', this.onSocketClose)
  }

  private detachSocketListeners(sock: net.Socket | tls.TLSSocket | Duplex): void {
    sock.off('data', this.onSocketData)
    sock.off('error', this.onSocketError)
    sock.off('end', this.onSocketEnd)
    sock.off('close', this.onSocketClose)
  }

  private failAllWaiters(err: Error): void {
    if (!this.closedError) this.closedError = err
    const waiters = this.frameWaiters.splice(0, this.frameWaiters.length)
    for (const waiter of waiters) {
      waiter.reject(err)
    }
  }

  private abortForProtocolLimit(err: ImapError): void {
    this.failAllWaiters(err)
    this.rxChunks = []
    this.rxLength = 0
    const sock = this.socket
    this.socket = null
    if (sock) {
      this.detachSocketListeners(sock)
      sock.on('error', () => {})
      if (!sock.destroyed) sock.destroy()
    }
  }

  /** Byte-accurate CRLF line and `{N}` literal frame parser with early per-attribute limits. */
  private drainFrames(): void {
    while (true) {
      if (this.pendingLiteralBytes !== null) {
        if (this.rxLength < this.pendingLiteralBytes) return
        const literalBuf = this.consumeRxBytes(this.pendingLiteralBytes)
        const literalCopy = Uint8Array.from(literalBuf)
        this.currentLiterals.push(literalCopy)
        this.currentSegments.push({
          kind: 'literal',
          declaredLength: this.pendingLiteralBytes,
          bytes: literalCopy
        })
        this.pendingLiteralBytes = null
        continue
      }

      const lfIdx = this.indexOfByteInRx(0x0a /* '\n' */)
      if (lfIdx < 0) {
        if (this.rxLength > MAX_LINE_BYTES) {
          this.abortForProtocolLimit(
            new ImapError('protocol_limit', `IMAP response line exceeded ${MAX_LINE_BYTES} bytes`)
          )
        }
        return
      }

      if (lfIdx > MAX_LINE_BYTES) {
        this.abortForProtocolLimit(
          new ImapError('protocol_limit', `IMAP response line exceeded ${MAX_LINE_BYTES} bytes`)
        )
        return
      }

      const rawLine = this.consumeRxBytes(lfIdx + 1)
      const lineEnd = lfIdx > 0 && rawLine[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx
      const lineStr = bytesToBinaryString(rawLine.subarray(0, lineEnd))
      this.currentLineParts.push(lineStr)

      const litMatch = lineStr.match(/^(.*)\{(\d+)\}$/)
      if (litMatch) {
        const declaredLength = Number(litMatch[2])
        const prefix = litMatch[1]
        if (prefix) {
          this.currentSegments.push({ kind: 'text', text: prefix })
        }
        this.currentHeaderBytesAccumulated += lineEnd + 1
        if (this.currentHeaderBytesAccumulated > MAX_LINE_BYTES * 2) {
          this.abortForProtocolLimit(
            new ImapError('protocol_limit', 'IMAP response frame text exceeded limit')
          )
          return
        }

        const prevLine =
          prefix.trim().length === 0 && this.currentLineParts.length >= 2
            ? this.currentLineParts[this.currentLineParts.length - 2].slice(-128)
            : ''
        const kind = detectLiteralKind(prevLine ? `${prevLine}${prefix}` : prefix)
        const perLiteralLimit =
          kind === 'body'
            ? this.activeBodyLiteralLimit
            : kind === 'part'
              ? this.activePartLiteralLimit
              : kind === 'header'
                ? MAX_HEADER_BYTES
                : MAX_METADATA_LITERAL_BYTES
        if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > perLiteralLimit) {
          if (kind === 'body') {
            this.abortForProtocolLimit(new ImapMessageTooLargeError(declaredLength, this.activeBodyLiteralLimit))
          } else {
            this.abortForProtocolLimit(
              new ImapError(
                'protocol_limit',
                `IMAP ${kind} literal ${declaredLength} bytes exceeded limit ${perLiteralLimit} bytes`
              )
            )
          }
          return
        }

        this.currentFrameLiteralBytes += declaredLength
        this.currentCommandLiteralBytes += declaredLength
        const maxFrameLiteralBytes =
          Math.max(this.activeBodyLiteralLimit, this.activePartLiteralLimit) + 2 * MAX_HEADER_BYTES
        if (
          this.currentFrameLiteralBytes > maxFrameLiteralBytes ||
          this.currentCommandLiteralBytes > this.activeCommandLiteralLimit
        ) {
          this.abortForProtocolLimit(
            new ImapError('protocol_limit', 'IMAP literal budget exceeded')
          )
          return
        }

        this.pendingLiteralBytes = declaredLength
        continue
      }

      if (lineStr) {
        this.currentSegments.push({ kind: 'text', text: lineStr })
      }
      const frame: ParsedFrame = {
        line: this.currentLineParts.join(''),
        lines: this.currentLineParts.slice(),
        segments: this.currentSegments.slice(),
        literals: this.currentLiterals.slice()
      }
      this.currentLineParts = []
      this.currentSegments = []
      this.currentLiterals = []
      this.currentHeaderBytesAccumulated = 0
      this.currentFrameLiteralBytes = 0

      const waiter = this.frameWaiters.shift()
      if (waiter) {
        waiter.resolve(frame)
      } else if (this.frameQueue.length >= MAX_QUEUED_FRAMES) {
        this.abortForProtocolLimit(
          new ImapError('protocol_limit', 'IMAP response frame queue overflow')
        )
        return
      } else {
        this.frameQueue.push(frame)
      }
    }
  }
}
