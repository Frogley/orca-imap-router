/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/mime.ts
 * See the repository LICENSE for the MIT license text.
 */

export const MAX_MIME_DEPTH = 32
export const MAX_ATTACHMENT_COUNT = 64
export const MAX_INLINE_PART_COUNT = 64
export const DEFAULT_MAX_FILENAME_LENGTH = 120

export type MailHeader = {
  uid: number
  messageId: string
  subject: string
  fromName: string
  fromAddress: string
  date: string
  rawHeaders: Record<string, string>
}

export type MailBinaryPart = {
  partId: string
  originalFilename: string | null
  safeFilename: string
  contentType: string
  contentId: string | null
  sizeBytes: number
  content: Uint8Array
}

export type ParsedMail = {
  header: MailHeader
  plainText: string | null
  html: string | null
  searchableText: string
  inlineParts: MailBinaryPart[]
  attachments: MailBinaryPart[]
  warnings: string[]
  complete: boolean
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

/** Convert bytes to a 1:1 Latin-1 code-unit string without charset remapping. */
export function bytesToBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    chunks.push(String.fromCharCode(...slice))
  }
  return chunks.join('')
}

/** Convert a 1:1 binary string back into raw bytes (low 8 bits per code unit). */
export function binaryStringToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i) & 0xff
  }
  return out
}

/** Normalize common email charset aliases to labels accepted by TextDecoder. */
export function normalizeCharset(rawCharset: string | undefined): string {
  const cleaned = (rawCharset ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '')
  if (!cleaned) return 'utf-8'
  switch (cleaned) {
    case 'utf8':
    case 'utf-8':
    case 'us-ascii':
    case 'ascii':
    case 'ansi_x3.4-1968':
      return 'utf-8'
    case 'gb2312':
    case 'gb_2312-80':
    case 'csgb2312':
    case 'gbk':
    case 'x-gbk':
    case 'cp936':
    case 'ms936':
    case 'gb18030':
      return 'gb18030'
    case 'big5':
    case 'big-5':
    case 'csbig5':
      return 'big5'
    case 'latin1':
    case 'iso-8859-1':
    case 'iso8859-1':
      return 'iso-8859-1'
    default:
      return cleaned
  }
}

export function decodeBytesWithCharsetResult(
  bytes: Uint8Array,
  charset?: string
): { text: string; usedCharset: string; lossyFallback: boolean } {
  const hasExplicitCharset = Boolean(charset && charset.trim())
  const preferred = normalizeCharset(charset)
  const strictCandidates: string[] = []
  const pushUnique = (label: string) => {
    if (label && !strictCandidates.includes(label)) strictCandidates.push(label)
  }

  pushUnique(preferred)
  pushUnique('utf-8')
  pushUnique('gb18030')
  pushUnique('big5')
  if (hasExplicitCharset && preferred === 'iso-8859-1') {
    // Respect explicit single-byte latin1 directly unless invalid label.
    try {
      return {
        text: new TextDecoder('iso-8859-1', { fatal: true }).decode(bytes),
        usedCharset: 'iso-8859-1',
        lossyFallback: false
      }
    } catch {
      // fall through to generic loop
    }
  }

  for (const label of strictCandidates) {
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(bytes)
      return {
        text,
        usedCharset: label,
        lossyFallback: false
      }
    } catch {
      // Either unsupported label or invalid byte sequence for this charset; try next candidate.
    }
  }

  for (const label of [...strictCandidates, 'iso-8859-1']) {
    try {
      return {
        text: new TextDecoder(label, { fatal: false }).decode(bytes),
        usedCharset: label,
        lossyFallback: true
      }
    } catch {
      // Unsupported label; try next fallback.
    }
  }

  return {
    text: bytesToBinaryString(bytes),
    usedCharset: 'raw-binary',
    lossyFallback: true
  }
}

/** Decode raw bytes using strict charset probing before lossy fallback. */
export function decodeBytesWithCharset(bytes: Uint8Array, charset?: string): string {
  return decodeBytesWithCharsetResult(bytes, charset).text
}

/** Pure JS Base64 decoder. */
export function decodeBase64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, '')
  if (!clean) return new Uint8Array(0)

  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i
  }

  const out: number[] = []
  let buffer = 0
  let bits = 0

  for (let i = 0; i < clean.length; i++) {
    const ch = clean.charCodeAt(i)
    if (ch === 61 /* '=' */) break
    const val = ch < 128 ? table[ch] : -1
    if (val < 0) continue
    buffer = (buffer << 6) | val
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 0xff)
    }
  }
  return new Uint8Array(out)
}

/** Pure JS Quoted-Printable decoder. */
export function decodeQuotedPrintableToBytes(input: string): Uint8Array {
  const unfolded = input.replace(/=\r?\n/g, '')
  const out: number[] = []
  for (let i = 0; i < unfolded.length; i++) {
    const code = unfolded.charCodeAt(i)
    if (code === 61 /* '=' */ && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3)
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out.push(parseInt(hex, 16))
        i += 2
        continue
      }
    }
    out.push(code & 0xff)
  }
  return new Uint8Array(out)
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function percentToBytes(text: string): Uint8Array {
  const bytes: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (
      text[i] === '%' &&
      i + 2 < text.length &&
      /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(text.charCodeAt(i) & 0xff)
    }
  }
  return new Uint8Array(bytes)
}

/**
 * Decode RFC 2047 encoded words, joining adjacent byte chunks with the same
 * normalized charset so split multi-byte characters decode intact.
 */
export function decodeMimeWords(value: string): string {
  if (!value || !value.includes('=?')) return value

  const tokenRe = /=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g
  const parts: string[] = []
  let lastIndex = 0
  let pendingCharset: string | null = null
  let pendingBytes: Uint8Array[] = []
  let sawEncodedWord = false

  const flushPending = () => {
    if (pendingCharset && pendingBytes.length > 0) {
      parts.push(decodeBytesWithCharset(concatUint8Arrays(pendingBytes), pendingCharset))
    }
    pendingCharset = null
    pendingBytes = []
  }

  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(value)) !== null) {
    const between = value.slice(lastIndex, match.index)
    if (between) {
      if (sawEncodedWord && /^[ \t\r\n]+$/.test(between)) {
        // RFC 2047 §6.2: collapse linear whitespace between encoded-words.
      } else {
        flushPending()
        parts.push(between)
      }
    }

    const charset = normalizeCharset(match[1])
    const encoding = match[2].toUpperCase()
    const payload = match[3]
    const decodedBytes =
      encoding === 'B'
        ? decodeBase64ToBytes(payload)
        : decodeQuotedPrintableToBytes(payload.replace(/_/g, ' '))

    if (pendingCharset && pendingCharset === charset) {
      pendingBytes.push(decodedBytes)
    } else {
      flushPending()
      pendingCharset = charset
      pendingBytes = [decodedBytes]
    }

    sawEncodedWord = true
    lastIndex = tokenRe.lastIndex
  }

  flushPending()
  if (lastIndex < value.length) {
    parts.push(value.slice(lastIndex))
  }
  return parts.join('')
}

/** Unfold and parse an RFC 5322 header block into lowercase keys. */
export function parseHeaderBlock(rawHeaderText: string): Record<string, string> {
  const normalized = rawHeaderText.replace(/\r\n/g, '\n')
  const unfoldedLines: string[] = []

  for (const line of normalized.split('\n')) {
    if (!line) continue
    if (/^[ \t]/.test(line) && unfoldedLines.length > 0) {
      unfoldedLines[unfoldedLines.length - 1] += ' ' + line.trim()
    } else {
      unfoldedLines.push(line)
    }
  }

  const headers: Record<string, string> = {}
  for (const line of unfoldedLines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const val = line.slice(colon + 1).trim()
    if (!key) continue
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val
  }
  return headers
}

/** Decode RFC 2231 single and continuation parameter entries into plain key/value pairs. */
export function decodeRfc2231Params(
  entries: ReadonlyArray<readonly [string, string]>
): Record<string, string> {
  const plainParams: Record<string, string> = {}
  const extSingles: Record<string, string> = {}
  const extContinuations = new Map<
    string,
    Array<{ index: number; encoded: boolean; raw: string }>
  >()

  for (const [rawKeyInput, rawVal] of entries) {
    const rawKey = rawKeyInput.trim().toLowerCase()
    if (!rawKey) continue

    const contMatch = rawKey.match(/^([^*]+)\*(\d+)(\*?)$/)
    if (contMatch) {
      const baseKey = contMatch[1]
      const index = parseInt(contMatch[2], 10)
      const encoded = contMatch[3] === '*'
      const list = extContinuations.get(baseKey) ?? []
      list.push({ index, encoded, raw: rawVal })
      extContinuations.set(baseKey, list)
      continue
    }

    if (rawKey.endsWith('*')) {
      const baseKey = rawKey.slice(0, -1)
      const firstQuote = rawVal.indexOf("'")
      const secondQuote = firstQuote >= 0 ? rawVal.indexOf("'", firstQuote + 1) : -1
      const charset = firstQuote >= 0 ? rawVal.slice(0, firstQuote) : 'utf-8'
      const encoded = secondQuote >= 0 ? rawVal.slice(secondQuote + 1) : rawVal
      extSingles[baseKey] = decodeBytesWithCharset(percentToBytes(encoded), charset)
      continue
    }

    plainParams[rawKey] = decodeMimeWords(rawVal)
  }

  const params: Record<string, string> = { ...plainParams }
  for (const [baseKey, items] of extContinuations.entries()) {
    items.sort((a, b) => a.index - b.index)
    let charset = 'utf-8'
    const byteChunks: Uint8Array[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item.encoded) {
        let payload = item.raw
        if (i === 0) {
          const firstQuote = payload.indexOf("'")
          const secondQuote = firstQuote >= 0 ? payload.indexOf("'", firstQuote + 1) : -1
          if (firstQuote >= 0) charset = payload.slice(0, firstQuote) || 'utf-8'
          if (secondQuote >= 0) payload = payload.slice(secondQuote + 1)
        }
        byteChunks.push(percentToBytes(payload))
      } else {
        byteChunks.push(binaryStringToBytes(decodeMimeWords(item.raw)))
      }
    }
    params[baseKey] = decodeBytesWithCharset(concatUint8Arrays(byteChunks), charset)
  }

  Object.assign(params, extSingles)
  return params
}

/** Parse Content-Type / Content-Disposition headers and semicolon parameters (including RFC 2231). */
export function parseHeaderParams(headerValue: string | undefined): {
  value: string
  params: Record<string, string>
} {
  if (!headerValue) return { value: '', params: {} }

  const segments: string[] = []
  let current = ''
  let inQuotes = false
  let escaped = false

  for (let i = 0; i < headerValue.length; i++) {
    const ch = headerValue[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (ch === ';' && !inQuotes) {
      segments.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())

  const mainValue = (segments[0] ?? '').toLowerCase()
  const entries: Array<readonly [string, string]> = []

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]
    const eq = seg.indexOf('=')
    if (eq <= 0) continue
    const rawKey = seg.slice(0, eq).trim().toLowerCase()
    let rawVal = seg.slice(eq + 1).trim()
    if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      rawVal = rawVal.slice(1, -1)
    }
    entries.push([rawKey, rawVal])
  }

  return { value: mainValue, params: decodeRfc2231Params(entries) }
}

const DEFAULT_MAX_FILENAME_BYTES = 240

function truncateUtf8Safe(text: string, maxChars: number, maxBytes: number): string {
  const codePoints = Array.from(text)
  let out = ''
  let usedChars = 0
  let usedBytes = 0
  for (const cp of codePoints) {
    const charUnits = cp.length
    const byteLen = new TextEncoder().encode(cp).length
    if (usedChars + charUnits > maxChars || usedBytes + byteLen > maxBytes) break
    out += cp
    usedChars += charUnits
    usedBytes += byteLen
  }
  return out
}

function stripRfc5322Comments(raw: string): { stripped: string; comments: string[] } {
  let out = ''
  const comments: string[] = []
  let inQuotes = false
  let escaped = false
  let commentDepth = 0
  let currentComment = ''

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (commentDepth > 0) {
      if (escaped) {
        currentComment += ch
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '(') {
        commentDepth += 1
        currentComment += ch
      } else if (ch === ')') {
        commentDepth -= 1
        if (commentDepth === 0) {
          const cleaned = currentComment.trim()
          if (cleaned) comments.push(cleaned)
          currentComment = ''
          out += ' '
        } else {
          currentComment += ch
        }
      } else {
        currentComment += ch
      }
      continue
    }

    if (inQuotes) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
      out += ch
      continue
    }
    if (ch === '(') {
      commentDepth = 1
      currentComment = ''
      continue
    }
    out += ch
  }

  return { stripped: out.trim(), comments }
}

function findAngleAddressesOutsideQuotes(rawFrom: string): Array<{
  openIdx: number
  closeIdx: number
}> {
  const candidates: Array<{ openIdx: number; closeIdx: number }> = []
  let inQuotes = false
  let escaped = false
  let openIdx = -1

  for (let i = 0; i < rawFrom.length; i++) {
    const ch = rawFrom[i]
    if (inQuotes) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inQuotes = false
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
      continue
    }
    if (ch === '<') {
      openIdx = i
      continue
    }
    if (ch === '>' && openIdx >= 0) {
      candidates.push({ openIdx, closeIdx: i })
      openIdx = -1
    }
  }

  return candidates
}

function hasCommaOutsideQuotes(text: string): boolean {
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inQuotes = false
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === ',') return true
  }
  return false
}

function unquoteDisplayName(rawName: string): string {
  const trimmed = rawName.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\])/g, '$1')
      .trim()
  }
  return trimmed
}

/**
 * Parse a single From address header into `{ name, address }`.
 * Strips nested RFC 5322 comments and scans angle brackets outside quotes before decoding RFC 2047
 * words so spoofed addresses in display names or comments never override the real sender mailbox.
 * Ambiguous multi-address headers return an empty `address`.
 */
export function parseAddressHeader(rawFrom: string | undefined): {
  name: string
  address: string
} {
  if (!rawFrom) return { name: '', address: '' }
  const { stripped, comments } = stripRfc5322Comments(rawFrom)
  const fallbackCommentName = comments.length > 0 ? decodeMimeWords(comments[0]).trim() : ''
  const angles = findAngleAddressesOutsideQuotes(stripped)

  if (angles.length > 1) {
    return { name: decodeMimeWords(stripped).trim(), address: '' }
  }

  if (angles.length === 1) {
    const { openIdx, closeIdx } = angles[0]
    const before = stripped.slice(0, openIdx).trim()
    const addr = stripped.slice(openIdx + 1, closeIdx).trim()
    const after = stripped.slice(closeIdx + 1).trim()
    const validAngleAddr = /^[^<>\s@]+@[^<>\s@]+$/.test(addr)
    const rawName = unquoteDisplayName(before || after)
    const decodedName = rawName ? decodeMimeWords(rawName).trim() : fallbackCommentName
    if (validAngleAddr && !hasCommaOutsideQuotes(before) && !hasCommaOutsideQuotes(after)) {
      return {
        name: decodedName,
        address: addr.toLowerCase()
      }
    }
    return { name: decodedName, address: '' }
  }

  // Quoted-only value (e.g. `"alias@example.invalid"`) has no mailbox address.
  if (stripped.startsWith('"') && stripped.endsWith('"')) {
    return {
      name: decodeMimeWords(unquoteDisplayName(stripped)).trim(),
      address: ''
    }
  }

  if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(stripped)) {
    return {
      name: fallbackCommentName,
      address: stripped.toLowerCase()
    }
  }

  return {
    name: decodeMimeWords(stripped).trim(),
    address: ''
  }
}

function splitExtension(name: string): { stem: string; ext: string } {
  const lastDot = name.lastIndexOf('.')
  if (lastDot <= 0 || lastDot === name.length - 1) {
    return { stem: name, ext: '' }
  }
  const ext = name.slice(lastDot)
  if (ext.length > 20) return { stem: name, ext: '' }
  return { stem: name.slice(0, lastDot), ext }
}

/** Cross-platform filename sanitizer guarding against traversal, control chars, UTF-8 byte limits, and reserved device names. */
export function sanitizeFilename(rawName: string | undefined, fallback = 'attachment.bin'): string {
  const decoded = decodeMimeWords(rawName ?? '').trim()
  const base = decoded.split(/[\\/]/).pop() ?? ''
  let cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .replace(/^[. ]+/, (leading) => (leading.trim() === '' ? '' : leading.replace(/\.+/g, '')))
    .trim()

  if (!cleaned || /^\.+$/.test(cleaned)) return fallback

  let { stem, ext } = splitExtension(cleaned)
  stem = stem.replace(/[. ]+$/g, '').trim()
  if (!stem) {
    return fallback
  }

  // Windows reserves device names before the first dot (e.g. `CON.backup.txt`).
  const firstSegment = stem.split('.', 1)[0]?.trim().toLowerCase() ?? ''
  if (WINDOWS_RESERVED_NAMES.has(firstSegment)) {
    stem = `_${stem}`
  }

  const extBytes = new TextEncoder().encode(ext).length
  const maxStemChars = Math.max(1, DEFAULT_MAX_FILENAME_LENGTH - ext.length)
  const maxStemBytes = Math.max(1, DEFAULT_MAX_FILENAME_BYTES - extBytes)
  stem = truncateUtf8Safe(stem, maxStemChars, maxStemBytes).replace(/[. ]+$/g, '') || 'file'
  cleaned = `${stem}${ext}`
  return cleaned || fallback
}

/** Ensure uniqueness inside a single email archive directory (case-insensitive collision check). */
export function deduplicateFilename(safeName: string, usedLower: Set<string>): string {
  const lower = safeName.toLowerCase()
  if (!usedLower.has(lower)) {
    usedLower.add(lower)
    return safeName
  }
  const { stem, ext } = splitExtension(safeName)
  const extBytes = new TextEncoder().encode(ext).length
  let counter = 2
  while (counter < 10_000) {
    const suffix = `-${counter}`
    const maxStemChars = Math.max(1, DEFAULT_MAX_FILENAME_LENGTH - ext.length - suffix.length)
    const maxStemBytes = Math.max(1, DEFAULT_MAX_FILENAME_BYTES - extBytes - suffix.length)
    const candidate = `${truncateUtf8Safe(stem, maxStemChars, maxStemBytes)}${suffix}${ext}`
    const candLower = candidate.toLowerCase()
    if (!usedLower.has(candLower)) {
      usedLower.add(candLower)
      return candidate
    }
    counter += 1
  }
  const fallback = `file-${Date.now()}${ext}`
  usedLower.add(fallback.toLowerCase())
  return fallback
}

/** Convert HTML email body into readable plain text. */
export function htmlToPlainText(html: string): string {
  if (!html) return ''
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')

  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ''
    })

  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array, fromIndex = 0): number {
  if (needle.length === 0) return fromIndex
  const limit = haystack.length - needle.length
  for (let i = Math.max(0, fromIndex); i <= limit; i++) {
    if (haystack[i] !== needle[0]) continue
    let matched = true
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false
        break
      }
    }
    if (matched) return i
  }
  return -1
}

const CRLF_CRLF = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a])
const LF_LF = new Uint8Array([0x0a, 0x0a])

function looksLikeHeaderStart(rawBytes: Uint8Array): boolean {
  const sampleEnd = Math.min(rawBytes.length, 256)
  const firstLineLf = rawBytes.subarray(0, sampleEnd).indexOf(0x0a)
  const firstLine = bytesToBinaryString(
    rawBytes.subarray(0, firstLineLf >= 0 ? firstLineLf : sampleEnd)
  ).replace(/\r$/, '')
  return /^[A-Za-z0-9-]+:/.test(firstLine)
}

function splitHeaderAndBodyBytes(
  rawBytes: Uint8Array,
  allowHeaderless = false
): {
  headerBytes: Uint8Array
  bodyBytes: Uint8Array
  headerless: boolean
} {
  if (allowHeaderless) {
    if (rawBytes.length >= 2 && rawBytes[0] === 0x0d && rawBytes[1] === 0x0a) {
      return {
        headerBytes: new Uint8Array(0),
        bodyBytes: rawBytes.subarray(2),
        headerless: true
      }
    }
    if (rawBytes.length >= 1 && rawBytes[0] === 0x0a) {
      return {
        headerBytes: new Uint8Array(0),
        bodyBytes: rawBytes.subarray(1),
        headerless: true
      }
    }
  }

  const crlf = indexOfSubarray(rawBytes, CRLF_CRLF)
  const lf = indexOfSubarray(rawBytes, LF_LF)
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    return {
      headerBytes: rawBytes.subarray(0, crlf),
      bodyBytes: rawBytes.subarray(crlf + 4),
      headerless: false
    }
  }
  if (lf >= 0) {
    return {
      headerBytes: rawBytes.subarray(0, lf),
      bodyBytes: rawBytes.subarray(lf + 2),
      headerless: false
    }
  }
  if (allowHeaderless && !looksLikeHeaderStart(rawBytes)) {
    return {
      headerBytes: new Uint8Array(0),
      bodyBytes: rawBytes,
      headerless: true
    }
  }
  return {
    headerBytes: rawBytes,
    bodyBytes: new Uint8Array(0),
    headerless: false
  }
}

/**
 * Split a multipart body by raw byte boundaries without normalizing CRLF to LF inside parts.
 * Only the single line terminator preceding a boundary marker is excluded from the part payload.
 */
function splitMultipartPartsBytes(
  bodyBytes: Uint8Array,
  boundary: string
): { parts: Uint8Array[]; sawClosingBoundary: boolean } {
  const markerBytes = binaryStringToBytes(`--${boundary}`)
  const matches: Array<{ lineStart: number; payloadStart: number; isClosing: boolean }> = []
  let searchFrom = 0

  while (searchFrom <= bodyBytes.length - markerBytes.length) {
    const idx = indexOfSubarray(bodyBytes, markerBytes, searchFrom)
    if (idx < 0) break

    let lineStart = -1
    if (idx === 0) {
      lineStart = 0
    } else if (idx >= 2 && bodyBytes[idx - 2] === 0x0d && bodyBytes[idx - 1] === 0x0a) {
      lineStart = idx - 2
    } else if (bodyBytes[idx - 1] === 0x0a) {
      lineStart = idx - 1
    } else {
      searchFrom = idx + 1
      continue
    }

    let cursor = idx + markerBytes.length
    let isClosing = false
    if (
      cursor + 1 < bodyBytes.length &&
      bodyBytes[cursor] === 0x2d /* '-' */ &&
      bodyBytes[cursor + 1] === 0x2d /* '-' */
    ) {
      isClosing = true
      cursor += 2
    }

    // Optional transport padding (SP / HTAB) before CRLF / LF / EOF.
    while (cursor < bodyBytes.length && (bodyBytes[cursor] === 0x20 || bodyBytes[cursor] === 0x09)) {
      cursor += 1
    }

    let payloadStart = -1
    if (cursor === bodyBytes.length) {
      payloadStart = cursor
    } else if (bodyBytes[cursor] === 0x0d && bodyBytes[cursor + 1] === 0x0a) {
      payloadStart = cursor + 2
    } else if (bodyBytes[cursor] === 0x0a) {
      payloadStart = cursor + 1
    } else {
      searchFrom = idx + 1
      continue
    }

    matches.push({ lineStart, payloadStart, isClosing })
    searchFrom = payloadStart
    if (isClosing) break
  }

  const parts: Uint8Array[] = []
  let sawClosingBoundary = false
  for (let i = 0; i < matches.length; i++) {
    const current = matches[i]
    if (current.isClosing) {
      sawClosingBoundary = true
      break
    }
    const next = matches[i + 1]
    if (!next) {
      // Unterminated trailing part: keep raw bytes up to EOF.
      parts.push(bodyBytes.subarray(current.payloadStart))
      break
    }
    parts.push(bodyBytes.subarray(current.payloadStart, next.lineStart))
  }

  return { parts, sawClosingBoundary }
}

/** Parse only envelope headers (used for pre-screening before full download). */
export function parseEmailHeader(rawHeader: Uint8Array | string, uid: number): MailHeader {
  const rawBytes = typeof rawHeader === 'string' ? binaryStringToBytes(rawHeader) : rawHeader
  const { headerBytes } = splitHeaderAndBodyBytes(rawBytes)
  const rawHeaders = parseHeaderBlock(bytesToBinaryString(headerBytes))

  const ensureDecodedHeader = (raw: string | undefined): string => {
    if (!raw) return ''
    const hasHighBytes = /[\x80-\xff]/.test(raw) && typeof rawHeader !== 'string'
    const base = hasHighBytes ? decodeBytesWithCharset(binaryStringToBytes(raw), undefined) : raw
    return decodeMimeWords(base).trim()
  }

  const subject = ensureDecodedHeader(rawHeaders.subject)
  // Keep quoted structure intact while locating the From mailbox address.
  const rawFromField = rawHeaders.from ?? ''
  const fromHasHighBytes = /[\x80-\xff]/.test(rawFromField) && typeof rawHeader !== 'string'
  const fromPrepared = fromHasHighBytes
    ? decodeBytesWithCharset(binaryStringToBytes(rawFromField), undefined)
    : rawFromField
  const from = parseAddressHeader(fromPrepared)
  const messageId = (rawHeaders['message-id'] ?? '').trim()
  const date = (rawHeaders.date ?? '').trim()

  return {
    uid,
    messageId,
    subject,
    fromName: from.name,
    fromAddress: from.address,
    date,
    rawHeaders
  }
}

/** Shared MIME part classifier used identically by summary pre-screening and full MIME parsing. */
export function classifyMimePart(input: {
  contentType: string
  disposition: string | null
  contentId: string | null
  filename: string | null
}): 'body' | 'inline' | 'attachment' {
  const mimeType = input.contentType.trim().toLowerCase() || 'text/plain'
  const disp = (input.disposition ?? '').trim().toLowerCase()
  const hasContentId = Boolean(input.contentId && input.contentId.trim())
  const hasFilename = Boolean(input.filename && input.filename.trim())
  const isTextBodyCandidate = mimeType === 'text/plain' || mimeType === 'text/html'

  if (disp === 'attachment') return 'attachment'
  if (disp === 'inline' && (!isTextBodyCandidate || hasContentId || hasFilename)) return 'inline'
  if (hasContentId && !isTextBodyCandidate) return 'inline'
  if (hasFilename && !isTextBodyCandidate) return 'attachment'
  if (isTextBodyCandidate || mimeType.startsWith('text/')) {
    if (hasFilename && !isTextBodyCandidate) return 'attachment'
    return 'body'
  }
  return 'attachment'
}

export function decodeTransferEncodingBytes(
  bodyBytes: Uint8Array,
  encodingRaw: string | undefined
): Uint8Array {
  const encoding = (encodingRaw ?? '').trim().toLowerCase()
  if (encoding === 'base64') {
    return decodeBase64ToBytes(bytesToBinaryString(bodyBytes))
  }
  if (encoding === 'quoted-printable') {
    return decodeQuotedPrintableToBytes(bytesToBinaryString(bodyBytes))
  }
  return Uint8Array.from(bodyBytes)
}

/** Decode a fetched MIME text body part using its transfer encoding and charset. */
export function decodeBodyPartBytes(
  bodyBytes: Uint8Array,
  encodingRaw?: string | null,
  charsetRaw?: string | null
): { text: string; usedCharset: string; lossyFallback: boolean } {
  const decodedBytes = decodeTransferEncodingBytes(bodyBytes, encodingRaw ?? undefined)
  return decodeBytesWithCharsetResult(decodedBytes, charsetRaw ?? undefined)
}

function normalizeContentId(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/^<|>$/g, '').trim()
  return trimmed || null
}

function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case 'text/plain':
      return '.txt'
    case 'text/html':
      return '.html'
    case 'application/pdf':
      return '.pdf'
    case 'image/png':
      return '.png'
    case 'image/jpeg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    default:
      return '.bin'
  }
}

/** Parse a complete RFC 5322 / MIME message into separated bodies, inline parts, and attachments. */
export function parseEmail(raw: Uint8Array | string, uid: number): ParsedMail {
  const rawBytes = typeof raw === 'string' ? binaryStringToBytes(raw) : raw
  const header = parseEmailHeader(raw, uid)

  const textParts: string[] = []
  const htmlParts: string[] = []
  const inlineParts: MailBinaryPart[] = []
  const attachments: MailBinaryPart[] = []
  const warnings: string[] = []
  const usedAttachmentNames = new Set<string>()
  const usedInlineNames = new Set<string>()
  let complete = true

  const recordBinaryPart = (
    bucket: 'attachment' | 'inline',
    partId: string,
    originalFilename: string | null,
    contentType: string,
    contentId: string | null,
    content: Uint8Array
  ) => {
    const isAttachment = bucket === 'attachment'
    const limit = isAttachment ? MAX_ATTACHMENT_COUNT : MAX_INLINE_PART_COUNT
    const targetList = isAttachment ? attachments : inlineParts
    const usedSet = isAttachment ? usedAttachmentNames : usedInlineNames

    if (targetList.length >= limit) {
      complete = false
      const warning = isAttachment
        ? `attachment_limit_exceeded: part ${partId} omitted past ${limit}`
        : `inline_limit_exceeded: part ${partId} omitted past ${limit}`
      if (!warnings.includes(warning)) warnings.push(warning)
      return
    }

    const fallbackPrefix = isAttachment ? 'attachment' : 'inline'
    const fallback = `${fallbackPrefix}-${targetList.length + 1}${extensionForMime(contentType)}`
    const baseSafe = sanitizeFilename(originalFilename ?? undefined, fallback)
    const safeFilename = deduplicateFilename(baseSafe, usedSet)

    targetList.push({
      partId,
      originalFilename,
      safeFilename,
      contentType,
      contentId,
      sizeBytes: content.length,
      content
    })
  }

  const walk = (partBytes: Uint8Array, depth: number, partId: string): void => {
    if (depth > MAX_MIME_DEPTH) {
      complete = false
      warnings.push(`mime_depth_exceeded: part ${partId} exceeded depth ${MAX_MIME_DEPTH}`)
      return
    }

    const { headerBytes, bodyBytes } = splitHeaderAndBodyBytes(partBytes, depth > 0)
    const headers = headerBytes.length > 0 ? parseHeaderBlock(bytesToBinaryString(headerBytes)) : {}
    const ct = parseHeaderParams(headers['content-type'] ?? 'text/plain; charset=utf-8')
    const cd = parseHeaderParams(headers['content-disposition'])
    const mimeType = ct.value || 'text/plain'
    const contentId = normalizeContentId(headers['content-id'])
    const rawFilename = cd.params.filename ?? ct.params.name ?? null
    const originalFilename = rawFilename !== null && rawFilename.trim() ? rawFilename.trim() : null

    if (mimeType.startsWith('multipart/')) {
      const boundary = ct.params.boundary
      if (!boundary) {
        complete = false
        warnings.push(`missing_multipart_boundary: part ${partId} (${mimeType})`)
        return
      }
      const { parts, sawClosingBoundary } = splitMultipartPartsBytes(bodyBytes, boundary)
      if (!sawClosingBoundary) {
        complete = false
        warnings.push(`missing_closing_boundary: part ${partId}`)
      }
      parts.forEach((subPart, index) => {
        const childId = partId === 'root' ? String(index + 1) : `${partId}.${index + 1}`
        walk(subPart, depth + 1, childId)
      })
      return
    }

    const bytes = decodeTransferEncodingBytes(bodyBytes, headers['content-transfer-encoding'])

    const kind = classifyMimePart({
      contentType: mimeType,
      disposition: cd.value || null,
      contentId,
      filename: originalFilename
    })
    if (kind === 'attachment') {
      recordBinaryPart('attachment', partId, originalFilename, mimeType, contentId, bytes)
      return
    }
    if (kind === 'inline') {
      recordBinaryPart('inline', partId, originalFilename, mimeType, contentId, bytes)
      return
    }
    const decoded = decodeBytesWithCharsetResult(bytes, ct.params.charset)
    if (decoded.lossyFallback) {
      warnings.push(`charset_lossy_fallback: part ${partId} used ${decoded.usedCharset}`)
    }
    if (mimeType === 'text/html') {
      htmlParts.push(decoded.text)
    } else {
      textParts.push(decoded.text)
    }
  }

  walk(rawBytes, 0, 'root')

  const plainJoined = textParts.join('\n\n').replace(/\r\n/g, '\n').trim()
  const htmlJoined = htmlParts.join('\n\n').trim()
  const plainText = textParts.length > 0 ? plainJoined : null
  const html = htmlParts.length > 0 ? htmlJoined : null
  const searchableText = plainText !== null && plainText.length > 0
    ? plainText
    : html !== null
      ? htmlToPlainText(html)
      : ''

  return {
    header,
    plainText,
    html,
    searchableText,
    inlineParts,
    attachments,
    warnings,
    complete
  }
}
