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
import tls from 'node:tls'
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
  parseEmail,
  parseEmailHeader,
  type MailHeader,
  type ParsedMail
} from './mime.ts'
import { connectViaProxy, sanitizeProxyString } from './proxy.ts'

export type ImapTransportTlsMode = TlsMode | 'plain'

export const MAX_LINE_BYTES = 256 * 1024
export const MAX_HEADER_BYTES = 512 * 1024
export const MAX_BATCH_UIDS = 40
export const MAX_BATCH_COMMAND_BYTES = 4096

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

export type ImapConnectOptions = {
  host: string
  port: number
  tlsMode: ImapTransportTlsMode
  /** Plaintext IMAP is restricted to loopback hosts for local mock testing. */
  allowInsecurePlain?: boolean
  proxyUrl?: string
  connectTimeoutMs?: number
  commandTimeoutMs?: number
  maxMessageBytes?: number
  clientName?: string
  clientVersion?: string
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

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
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
  const nextY = String(dt.getUTCFullYear()).padStart(4, '0')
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

export class ImapClient {
  private readonly options: ImapConnectOptions
  private readonly connectTimeoutMs: number
  private readonly commandTimeoutMs: number
  private readonly maxMessageBytes: number
  private readonly clientName: string
  private readonly clientVersion: string

  private socket: net.Socket | tls.TLSSocket | null = null
  private rxBuffer: Buffer = Buffer.alloc(0)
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
  private closedError: Error | null = null
  private tagSeq = 0
  private busy = false
  private capabilities = new Set<string>()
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
    this.clientName = options.clientName ?? PLUGIN_ID
    this.clientVersion = options.clientVersion ?? PLUGIN_VERSION
  }

  get supportsIdle(): boolean {
    return this.capabilities.has('IDLE')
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

  /** Open TCP/proxy connection, negotiate TLS/STARTTLS, and read the server greeting. */
  async connect(): Promise<void> {
    return this.withLock(async () => {
      if (this.socket) {
        throw new ImapError('invalid_argument', 'IMAP socket is already open')
      }

      const { host, port, tlsMode, proxyUrl, allowInsecurePlain } = this.options
      if (!host || /[\r\n\0\s]/.test(host)) {
        throw new ImapError('invalid_argument', 'Invalid IMAP host')
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ImapError('invalid_argument', 'Invalid IMAP port')
      }
      if (tlsMode === 'plain' && !allowInsecurePlain && !isLoopbackHost(host)) {
        throw new ImapError(
          'invalid_argument',
          'Plaintext IMAP is prohibited for non-loopback hosts'
        )
      }

      const trimmedProxy = (proxyUrl ?? '').trim()

      if (tlsMode === 'tls') {
        if (trimmedProxy) {
          const tunnelSocket = await connectViaProxy({
            proxyUrl: trimmedProxy,
            targetHost: host,
            targetPort: port,
            timeoutMs: this.connectTimeoutMs
          })
          this.socket = await this.upgradeSocketToTls(tunnelSocket, host)
        } else {
          this.socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
            let settled = false
            const timer = setTimeout(() => {
              if (settled) return
              settled = true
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
                clearTimeout(timer)
                resolve(sock)
              }
            )
            sock.once('error', (err) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              reject(new ImapError('connection_closed', sanitizeImapError(err.message)))
            })
          })
        }
        this.attachSocketListeners(this.socket)
        const greeting = await this.readNextFrame(this.connectTimeoutMs)
        this.inspectGreetingAndCaps(greeting)
        return
      }

      const tcpSocket: net.Socket | tls.TLSSocket = trimmedProxy
        ? await connectViaProxy({
            proxyUrl: trimmedProxy,
            targetHost: host,
            targetPort: port,
            timeoutMs: this.connectTimeoutMs
          })
        : await new Promise<net.Socket>((resolve, reject) => {
            let settled = false
            const timer = setTimeout(() => {
              if (settled) return
              settled = true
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
              clearTimeout(timer)
              resolve(sock)
            })
            sock.once('error', (err) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              reject(new ImapError('connection_closed', sanitizeImapError(err.message)))
            })
          })

      this.socket = tcpSocket
      this.attachSocketListeners(tcpSocket)
      tcpSocket.resume()
      const greeting = await this.readNextFrame(this.connectTimeoutMs)
      this.inspectGreetingAndCaps(greeting)

      if (tlsMode === 'starttls') {
        await this.runCommand('STARTTLS')
        this.detachSocketListeners(tcpSocket)
        const upgraded = await this.upgradeSocketToTls(tcpSocket, host)
        this.socket = upgraded
        this.attachSocketListeners(upgraded)
        this.capabilities.clear()
        await this.refreshCapabilities()
      }
    })
  }

  private async upgradeSocketToTls(
    baseSocket: net.Socket | tls.TLSSocket,
    host: string
  ): Promise<tls.TLSSocket> {
    return await new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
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
          clearTimeout(timer)
          resolve(tlsSock)
        }
      )
      tlsSock.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new ImapError('connection_closed', sanitizeProxyString(err.message)))
      })
    })
  }

  /** Authenticate using LOGIN, refresh CAPABILITY, and optionally send RFC 2971 ID. */
  async login(username: string, password: string, sendImapId: boolean): Promise<void> {
    return this.withLock(async () => {
      const userArg = formatImapArg(username)
      const passArg = formatImapArg(password)
      const tag = this.nextTag()

      try {
        await this.sendArgsAndCollect(tag, 'LOGIN', [userArg, passArg])
      } catch (err) {
        if (err instanceof ImapError && err.code === 'command_rejected') {
          throw new ImapError('auth_failed', sanitizeImapError(err.message))
        }
        throw err instanceof ImapError
          ? new ImapError(err.code, sanitizeImapError(err.message))
          : new ImapError('connection_closed', sanitizeImapError(String(err)))
      }

      try {
        await this.refreshCapabilities()
      } catch (err) {
        if (isFatalTransportError(err)) throw err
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
        // Only downgrade when the server explicitly answered NO/BAD for RFC 2971 ID.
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

      return { folder: target, exists, uidValidity, uidNext }
    })
  }

  /** Search UIDs strictly greater than `afterUid` (guards against RFC 3501 `N:*` wraparound). */
  async searchUidsAfter(afterUid: number): Promise<number[]> {
    return this.withLock(async () => {
      if (!Number.isSafeInteger(afterUid) || afterUid < 0 || afterUid >= IMAP_MAX_UID) {
        throw new ImapError('invalid_argument', `Invalid afterUid "${afterUid}"`)
      }
      const startUid = Math.max(1, afterUid + 1)
      const frames = await this.runCommand(`UID SEARCH UID ${startUid}:*`)
      return this.extractSearchUids(frames, (uid) => uid > afterUid)
    })
  }

  /**
   * Search UIDs by IMAP INTERNALDATE range (`since` inclusive, `before` exclusive).
   * Strict `YYYY-MM-DD` validation prevents arbitrary command injection.
   */
  async searchUidsSince(range: ImapDateRange): Promise<number[]> {
    return this.withLock(async () => {
      const sinceToken = formatImapDate(range.since)
      let command = `UID SEARCH SINCE ${sinceToken}`
      if (range.before !== undefined) {
        const beforeToken = formatImapDate(range.before)
        if (range.before <= range.since) {
          throw new ImapError(
            'invalid_argument',
            `Date range end "${range.before}" must be after start "${range.since}"`
          )
        }
        command += ` BEFORE ${beforeToken}`
      }
      const frames = await this.runCommand(command)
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
      const results: MailHeader[] = []

      for (const batch of batches) {
        const expected = new Set(batch)
        const frames = await this.runCommand(
          `UID FETCH ${batch.join(',')} (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)])`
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
          results.push(parseEmailHeader(attrs.headerBytes, attrs.uid))
        }
      }

      return results.sort((a, b) => a.uid - b.uid)
    })
  }

  /** Fetch pre-screen summaries including INTERNALDATE, RFC822.SIZE, BODYSTRUCTURE, and key headers. */
  async fetchSummaries(uids: readonly number[]): Promise<MailSummary[]> {
    return this.withLock(async () => {
      const batches = batchUids(uids)
      if (batches.length === 0) return []
      const results: MailSummary[] = []

      for (const batch of batches) {
        const expected = new Set(batch)
        const frames = await this.runCommand(
          `UID FETCH ${batch.join(',')} (UID INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM DATE CONTENT-TYPE)])`
        )
        for (const frame of frames) {
          if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
          const attrs = parseFetchFrame(frame.segments)
          if (!attrs || attrs.uid === null || !expected.has(attrs.uid)) continue
          if (attrs.headerBytes && attrs.headerBytes.length > MAX_HEADER_BYTES) {
            throw new ImapError(
              'protocol_limit',
              `IMAP header literal exceeded ${MAX_HEADER_BYTES} bytes`
            )
          }
          const header = attrs.headerBytes ? parseEmailHeader(attrs.headerBytes, attrs.uid) : null
          results.push({
            uid: attrs.uid,
            messageId: header?.messageId || null,
            subject: header?.subject ?? '',
            fromName: header?.fromName ?? '',
            fromAddress: header?.fromAddress ?? '',
            headerDate: header?.date || null,
            internalDate: attrs.internalDate,
            sizeBytes: attrs.sizeBytes,
            structureStatus: attrs.bodyStructure.structureStatus,
            parts: attrs.bodyStructure.parts
          })
        }
      }

      return results.sort((a, b) => a.uid - b.uid)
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

  /** Fetch a single complete RFC 5322 message via BODY.PEEK[] with exact UID and literal checks. */
  async fetchFullMessage(uid: number): Promise<ParsedMail | null> {
    return this.withLock(async () => {
      if (!isValidUid(uid)) {
        throw new ImapError('invalid_argument', `Invalid UID "${uid}"`)
      }
      const frames = await this.runCommand(`UID FETCH ${uid} (UID BODY.PEEK[])`)
      for (const frame of frames) {
        if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue
        const attrs = parseFetchFrame(frame.segments)
        if (!attrs || attrs.uid !== uid || !attrs.bodyBytes) continue
        if (attrs.bodyBytes.length > this.maxMessageBytes) {
          throw new ImapMessageTooLargeError(attrs.bodyBytes.length, this.maxMessageBytes)
        }
        return parseEmail(attrs.bodyBytes, attrs.uid)
      }
      return null
    })
  }

  /**
   * Explicitly mark a single message `\Seen` after local archiving and downstream dispatch succeed.
   * This is the only mutating method on ImapClient; regular polling always uses read-only EXAMINE.
   */
  async markAsSeen(folder: string, uid: number): Promise<ImapMarkAsSeenResult> {
    if (!isValidUid(uid)) {
      throw new ImapError('invalid_argument', `Invalid UID "${uid}"`)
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
        await this.runCommand(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`)
        return { marked: true }
      } catch (err) {
        return {
          marked: false,
          error: sanitizeImapError(err instanceof Error ? err.message : String(err))
        }
      }
    })
  }

  /** Enter RFC 2177 IDLE and exit cleanly via DONE upon mail arrival, timeout, or AbortSignal. */
  async idle(signal: AbortSignal, timeoutMs = 15 * 60 * 1000): Promise<ImapIdleResult> {
    return this.withLock(async () => {
      if (signal.aborted) return 'aborted'
      const tag = this.nextTag()
      await this.writeRaw(`${tag} IDLE\r\n`)

      const first = await this.readNextFrame(this.commandTimeoutMs)
      if (!first.line.startsWith('+')) {
        const upper = first.line.toUpperCase()
        if (upper.startsWith(`${tag} BAD`) || upper.startsWith(`${tag} NO`)) {
          throw new ImapError('command_rejected', `IDLE rejected: ${first.line}`)
        }
        throw new ImapError('protocol_limit', `Unexpected IDLE response: ${first.line}`)
      }

      const pumpAbort = new AbortController()
      let reason: ImapIdleResult = 'timeout'
      let abortListener: (() => void) | null = null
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
          signal.addEventListener('abort', abortListener, { once: true })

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
                  fail(new ImapError('connection_closed', `Server closed connection during IDLE: ${frame.line}`))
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
    if (!sock) return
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

  /** Immediately destroy socket and reject all pending waiters. */
  destroy(): void {
    const sock = this.socket
    this.socket = null
    if (sock) {
      this.detachSocketListeners(sock)
      sock.on('error', () => {})
      if (!sock.destroyed) sock.destroy()
    }
    this.failAllWaiters(new ImapError('connection_closed', 'IMAP connection closed'))
  }

  private async refreshCapabilities(): Promise<void> {
    const frames = await this.runCommand('CAPABILITY')
    for (const frame of frames) {
      this.parseCapabilitiesFromLine(frame.line)
    }
  }

  private nextTag(): string {
    this.tagSeq += 1
    return `A${String(this.tagSeq).padStart(4, '0')}`
  }

  private async runCommand(commandBody: string): Promise<ParsedFrame[]> {
    const tag = this.nextTag()
    await this.writeRaw(`${tag} ${commandBody}\r\n`)
    return this.collectTaggedFrames(tag)
  }

  private async sendArgsAndCollect(
    tag: string,
    commandName: string,
    args: Array<{ text: string; trailingLiteral?: Buffer }>
  ): Promise<ParsedFrame[]> {
    const hasLiteral = args.some((a) => Boolean(a.trailingLiteral))
    if (!hasLiteral) {
      await this.writeRaw(`${tag} ${commandName} ${args.map((a) => a.text).join(' ')}\r\n`)
      return this.collectTaggedFrames(tag)
    }

    await this.writeRaw(`${tag} ${commandName}`)
    for (const arg of args) {
      if (!arg.trailingLiteral) {
        await this.writeRaw(` ${arg.text}`)
        continue
      }
      await this.writeRaw(` ${arg.text}\r\n`)
      const cont = await this.readNextFrame(this.commandTimeoutMs)
      if (!cont.line.startsWith('+')) {
        throw new ImapError(
          'command_rejected',
          `IMAP server rejected literal continuation: ${cont.line}`
        )
      }
      await this.writeRaw(arg.trailingLiteral)
    }
    await this.writeRaw('\r\n')
    return this.collectTaggedFrames(tag)
  }

  private async collectTaggedFrames(tag: string): Promise<ParsedFrame[]> {
    const collected: ParsedFrame[] = []
    while (true) {
      const frame = await this.readNextFrame(this.commandTimeoutMs)
      this.parseCapabilitiesFromLine(frame.line)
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
    this.parseCapabilitiesFromLine(frame.line)
    if (!/^\*\s+(OK|PREAUTH)\b/i.test(frame.line)) {
      throw new ImapError('protocol_limit', `Unexpected IMAP greeting: ${frame.line}`)
    }
  }

  private parseCapabilitiesFromLine(line: string): void {
    const bracketCap = line.match(/\[CAPABILITY\s+([^\]]+)\]/i)
    const starCap = line.match(/^\*\s+CAPABILITY\s+(.+)$/i)
    const capText = bracketCap?.[1] ?? starCap?.[1]
    if (!capText) return
    for (const token of capText.trim().split(/\s+/)) {
      if (token) this.capabilities.add(token.toUpperCase())
    }
  }

  private async writeRaw(data: string | Buffer): Promise<void> {
    const sock = this.socket
    if (!sock || sock.destroyed || !sock.writable) {
      throw this.closedError ?? new ImapError('connection_closed', 'IMAP socket is not writable')
    }
    await new Promise<void>((resolve, reject) => {
      sock.write(data, (err) => {
        if (err) reject(new ImapError('connection_closed', sanitizeImapError(err.message)))
        else resolve()
      })
    })
  }

  private readNextFrame(timeoutMs: number, abortSignal?: AbortSignal): Promise<ParsedFrame> {
    if (this.frameQueue.length > 0) {
      return Promise.resolve(this.frameQueue.shift()!)
    }
    if (this.closedError) {
      return Promise.reject(this.closedError)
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
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk])
    this.drainFrames()
  }

  private readonly onSocketError = (err: Error) => {
    this.failAllWaiters(new ImapError('connection_closed', sanitizeImapError(err.message)))
  }

  private readonly onSocketClose = () => {
    this.failAllWaiters(new ImapError('connection_closed', 'IMAP connection closed by peer'))
  }

  private attachSocketListeners(sock: net.Socket | tls.TLSSocket): void {
    if (typeof sock.setKeepAlive === 'function') {
      sock.setKeepAlive(true, 60_000)
    }
    sock.on('data', this.onSocketData)
    sock.on('error', this.onSocketError)
    sock.on('close', this.onSocketClose)
  }

  private detachSocketListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.off('data', this.onSocketData)
    sock.off('error', this.onSocketError)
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
    const sock = this.socket
    this.socket = null
    if (sock) {
      this.detachSocketListeners(sock)
      sock.on('error', () => {})
      if (!sock.destroyed) sock.destroy()
    }
  }

  /** Byte-accurate CRLF line and `{N}` literal frame parser with hard resource bounds. */
  private drainFrames(): void {
    while (true) {
      if (this.pendingLiteralBytes !== null) {
        if (this.rxBuffer.length < this.pendingLiteralBytes) return
        const literalCopy = Uint8Array.from(this.rxBuffer.subarray(0, this.pendingLiteralBytes))
        this.rxBuffer = this.rxBuffer.subarray(this.pendingLiteralBytes)
        this.currentLiterals.push(literalCopy)
        this.currentSegments.push({
          kind: 'literal',
          declaredLength: this.pendingLiteralBytes,
          bytes: literalCopy
        })
        this.pendingLiteralBytes = null
        continue
      }

      const lfIdx = this.rxBuffer.indexOf(0x0a /* '\n' */)
      if (lfIdx < 0) {
        if (this.rxBuffer.length > MAX_LINE_BYTES) {
          this.abortForProtocolLimit(
            new ImapError('protocol_limit', `IMAP response line exceeded ${MAX_LINE_BYTES} bytes`)
          )
        }
        return
      }

      const lineEnd = lfIdx > 0 && this.rxBuffer[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx
      if (lineEnd > MAX_LINE_BYTES) {
        this.abortForProtocolLimit(
          new ImapError('protocol_limit', `IMAP response line exceeded ${MAX_LINE_BYTES} bytes`)
        )
        return
      }

      const lineStr = bytesToBinaryString(this.rxBuffer.subarray(0, lineEnd))
      this.rxBuffer = this.rxBuffer.subarray(lfIdx + 1)
      this.currentLineParts.push(lineStr)

      const litMatch = lineStr.match(/^(.*)\{(\d+)\}$/)
      if (litMatch) {
        const declaredLength = Number(litMatch[2])
        const maxLiteral = this.maxMessageBytes + 1024 * 1024
        if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > maxLiteral) {
          this.abortForProtocolLimit(
            new ImapMessageTooLargeError(declaredLength, this.maxMessageBytes)
          )
          return
        }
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

      const waiter = this.frameWaiters.shift()
      if (waiter) {
        waiter.resolve(frame)
      } else {
        this.frameQueue.push(frame)
      }
    }
  }
}
