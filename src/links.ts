import type { MailMetaLink } from './types.ts'

export const MAX_EXTRACTED_LINKS = 200
export const MAX_URL_LENGTH = 2048
export const MAX_LINK_SCAN_BYTES = 512 * 1024
const MAX_LABEL_CHARS = 120

export type ExtractMailLinksInput = {
  plainText?: string | null
  html?: string | null
  maxLinks?: number
  maxUrlLength?: number
  maxScanBytes?: number
}

export type ExtractMailLinksResult = {
  links: MailMetaLink[]
  warnings: string[]
}

const NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' ']
])

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.slice(2), 16)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    return NAMED_ENTITIES.get(entity.toLowerCase()) ?? full
  })
}

function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  let bytes = 0
  let i = 0
  while (i < input.length) {
    const cp = input.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    const len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + len > maxBytes) {
      return { text: input.slice(0, i), truncated: true }
    }
    bytes += len
    i += step
  }
  return { text: input, truncated: false }
}

const TRAILING_PUNCT_CHARS = new Set([
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  '"',
  "'",
  '。',
  '，',
  '；',
  '：',
  '！',
  '？',
  '）',
  '】',
  '》',
  '」',
  '』',
  '”',
  '’'
])

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length
  let opens = 0
  let closes = 0
  for (let i = 0; i < end; i++) {
    if (raw[i] === '(') opens += 1
    else if (raw[i] === ')') closes += 1
  }
  while (end > 0) {
    const last = raw[end - 1]
    if (TRAILING_PUNCT_CHARS.has(last)) {
      end -= 1
      continue
    }
    if (last === ')' && closes > opens) {
      closes -= 1
      end -= 1
      continue
    }
    break
  }
  return end === raw.length ? raw : raw.slice(0, end)
}

function normalizeHttpUrl(rawCandidate: string, maxUrlLength: number): {
  url: string | null
  tooLong: boolean
} {
  const trimmed = rawCandidate.trim()
  if (!trimmed) return { url: null, tooLong: false }
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return { url: null, tooLong: false }
  }
  // Bound candidate length before punctuation stripping to avoid quadratic scans.
  if (trimmed.length > maxUrlLength + 64) {
    return { url: null, tooLong: true }
  }
  const cleaned = trimTrailingPunctuation(trimmed).replace(/[\x00-\x1f\x7f]/g, '')
  if (!cleaned) return { url: null, tooLong: false }
  if (cleaned.length > maxUrlLength) {
    return { url: null, tooLong: true }
  }
  try {
    const parsed = new URL(cleaned)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { url: null, tooLong: false }
    }
    if (!parsed.hostname) return { url: null, tooLong: false }
    return { url: cleaned, tooLong: false }
  } catch {
    return { url: null, tooLong: false }
  }
}

const MAX_HTML_ATTR_SCAN_CHARS = 4096
const MAX_ANCHOR_TEXT_SCAN_CHARS = 512

function extractHrefFromAttrs(attrs: string): string | null {
  const m = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i)
  if (!m) return null
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '')
}

function asciiLowerAt(text: string, idx: number): string {
  const code = text.charCodeAt(idx)
  if (code >= 65 && code <= 90) return String.fromCharCode(code + 32)
  return text[idx]
}

function matchesAsciiInsensitive(text: string, offset: number, literalLower: string): boolean {
  if (offset + literalLower.length > text.length) return false
  for (let i = 0; i < literalLower.length; i++) {
    if (asciiLowerAt(text, offset + i) !== literalLower[i]) return false
  }
  return true
}

function findAsciiCloseTag(text: string, start: number, end: number, tagLower: string): number {
  const limit = end - tagLower.length
  let pos = start
  while (pos <= limit) {
    const lt = text.indexOf('<', pos)
    if (lt < 0 || lt > limit) return -1
    if (matchesAsciiInsensitive(text, lt, tagLower)) {
      return lt
    }
    pos = lt + 1
  }
  return -1
}

function isAsciiAnchorStart(text: string, lt: number): boolean {
  if (lt + 2 >= text.length) return false
  const ch = text.charCodeAt(lt + 1)
  if (ch !== 97 /* 'a' */ && ch !== 65 /* 'A' */) return false
  const next = text.charCodeAt(lt + 2)
  return (
    next === 62 /* '>' */ ||
    next === 47 /* '/' */ ||
    next === 32 ||
    next === 9 ||
    next === 10 ||
    next === 13
  )
}

/**
 * Finds the matching `</a>` within `[start, end)` without ever crossing another `<a` opening tag
 * (HTML forbids nested anchors), `<script>`, `<style>`, or comment start.
 * Because scans stop at the next `<a`, probes across sibling unclosed anchors are strictly disjoint.
 */
function findAnchorCloseTag(text: string, start: number, end: number): number {
  const limit = end - 4
  let pos = start
  while (pos <= limit) {
    const lt = text.indexOf('<', pos)
    if (lt < 0 || lt > limit) return -1
    if (matchesAsciiInsensitive(text, lt, '</a>')) {
      return lt
    }
    if (
      isAsciiAnchorStart(text, lt) ||
      text.startsWith('<!--', lt) ||
      matchesAsciiInsensitive(text, lt, '<script') ||
      matchesAsciiInsensitive(text, lt, '<style')
    ) {
      return -1
    }
    pos = lt + 1
  }
  return -1
}

/**
 * Single-pass linear HTML href scanner directly on the raw string (zero full-string toLowerCase()
 * so Unicode expansion like `İ` never shifts indices, and disjoint closing-tag scans prevent re-scanning).
 */
function scanHtmlHrefsLinear(
  html: string,
  onLink: (href: string, label?: string) => boolean
): void {
  const len = html.length
  let pos = 0
  while (pos < len) {
    const open = html.indexOf('<', pos)
    if (open < 0) break

    // Skip HTML comments linearly in one pass.
    if (html.startsWith('<!--', open)) {
      const endComment = html.indexOf('-->', open + 4)
      if (endComment < 0) break
      pos = endComment + 3
      continue
    }

    const ch = html.charCodeAt(open + 1)
    const isAsciiAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)
    if (!isAsciiAlpha) {
      pos = open + 1
      continue
    }

    const gt = html.indexOf('>', open + 1)
    if (gt < 0) break
    if (gt - open > MAX_HTML_ATTR_SCAN_CHARS) {
      pos = gt + 1
      continue
    }

    let nameEnd = open + 1
    while (nameEnd < gt) {
      const c = html.charCodeAt(nameEnd)
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 47 /* '/' */) break
      nameEnd += 1
    }
    const tagName = html.slice(open + 1, nameEnd).toLowerCase()

    // Skip <script> and <style> bodies linearly without backtracking.
    if (tagName === 'script' || tagName === 'style') {
      const closeTag = `</${tagName}>`
      const closeIdx = findAsciiCloseTag(html, gt + 1, len, closeTag)
      if (closeIdx < 0) break
      pos = closeIdx + closeTag.length
      continue
    }

    const attrs = html.slice(nameEnd, gt)
    const href = extractHrefFromAttrs(attrs)
    if (href) {
      const trimmedHref = href.trim()
      const isCandidateHttp = trimmedHref.startsWith('http://') || trimmedHref.startsWith('https://')
      if (isCandidateHttp && tagName === 'a') {
        const searchEnd = Math.min(len, gt + 1 + MAX_ANCHOR_TEXT_SCAN_CHARS)
        const closeIdx = findAnchorCloseTag(html, gt + 1, searchEnd)
        if (closeIdx >= 0) {
          const label = extractLabelText(html.slice(gt + 1, closeIdx))
          if (onLink(href, label)) return
          pos = closeIdx + 4
          continue
        }
      }
      if (isCandidateHttp && onLink(href)) return
    }
    pos = gt + 1
  }
}

function extractLabelText(innerHtml: string): string | undefined {
  const stripped = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
  if (!stripped) return undefined
  return stripped.length > MAX_LABEL_CHARS
    ? `${stripped.slice(0, MAX_LABEL_CHARS - 1)}…`
    : stripped
}

/**
 * Pure offline extractor for lowercase http(s) URLs from plain text and HTML href attributes.
 * Never performs network requests, DNS queries, HTML execution, or remote redirects.
 */
export function extractMailLinks(input: ExtractMailLinksInput): ExtractMailLinksResult {
  const maxLinks = Math.max(1, input.maxLinks ?? MAX_EXTRACTED_LINKS)
  const maxUrlLength = Math.max(16, input.maxUrlLength ?? MAX_URL_LENGTH)
  const maxScanBytes = Math.max(64, input.maxScanBytes ?? MAX_LINK_SCAN_BYTES)
  const links: MailMetaLink[] = []
  const seen = new Set<string>()
  const warnings: string[] = []
  let warnedLimit = false
  let warnedTooLong = false
  let budgetLeft = maxScanBytes

  const addWarningOnce = (tag: string) => {
    if (!warnings.includes(tag)) warnings.push(tag)
  }

  const pushLink = (rawCandidate: string, source: 'plain' | 'html', label?: string): boolean => {
    const checked = normalizeHttpUrl(rawCandidate, maxUrlLength)
    if (checked.tooLong) {
      if (!warnedTooLong) {
        warnedTooLong = true
        addWarningOnce(`link_too_long_skipped: exceeded ${maxUrlLength} chars`)
      }
      return false
    }
    if (!checked.url || seen.has(checked.url)) return false
    if (links.length >= maxLinks) {
      if (!warnedLimit) {
        warnedLimit = true
        addWarningOnce(`links_limit_exceeded: capped at ${maxLinks}`)
      }
      return true
    }
    seen.add(checked.url)
    links.push(label ? { url: checked.url, source, label } : { url: checked.url, source })
    return false
  }

  let limitReached = false
  if (typeof input.plainText === 'string' && input.plainText.length > 0 && budgetLeft > 0) {
    const sliced = truncateUtf8(input.plainText, budgetLeft)
    budgetLeft -= Buffer.byteLength(sliced.text, 'utf8')
    if (sliced.truncated) addWarningOnce('links_plain_scan_truncated')
    const plainRe = /https?:\/\/[^\s<>"'`]+/g
    let match: RegExpExecArray | null
    while ((match = plainRe.exec(sliced.text)) !== null) {
      if (pushLink(match[0], 'plain')) {
        limitReached = true
        break
      }
    }
  }

  if (typeof input.html === 'string' && input.html.length > 0 && budgetLeft > 0 && !limitReached) {
    const sliced = truncateUtf8(input.html, budgetLeft)
    if (sliced.truncated) addWarningOnce('links_html_scan_truncated')
    scanHtmlHrefsLinear(sliced.text, (href, label) => pushLink(href, 'html', label))
  }

  return { links, warnings }
}
