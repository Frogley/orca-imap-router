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
  let out = raw
  while (out.length > 0) {
    const last = out[out.length - 1]
    if (TRAILING_PUNCT_CHARS.has(last)) {
      out = out.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (out.match(/\(/g) ?? []).length
      const closes = (out.match(/\)/g) ?? []).length
      if (closes > opens) {
        out = out.slice(0, -1)
        continue
      }
    }
    break
  }
  return out
}

function normalizeHttpUrl(rawCandidate: string, maxUrlLength: number): {
  url: string | null
  tooLong: boolean
} {
  const cleaned = trimTrailingPunctuation(rawCandidate.trim()).replace(/[\x00-\x1f\x7f]/g, '')
  if (!cleaned) return { url: null, tooLong: false }
  // Only accept lowercase http:// or https:// schemes; reject uppercase or non-http schemes.
  if (!cleaned.startsWith('http://') && !cleaned.startsWith('https://')) {
    return { url: null, tooLong: false }
  }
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
    const sanitized = sliced.text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')

    // Extract anchor tags first so visible link text can be kept as an optional label.
    const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
    const extractHref = (attrs: string): string | null => {
      const m = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i)
      if (!m) return null
      return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '')
    }
    let anchorMatch: RegExpExecArray | null
    while ((anchorMatch = anchorRe.exec(sanitized)) !== null) {
      const href = extractHref(anchorMatch[1])
      if (href && pushLink(href, 'html', extractLabelText(anchorMatch[2]))) {
        limitReached = true
        break
      }
    }

    // Also scan non-anchor href attributes (e.g. area tags) while ignoring img src / scripts.
    if (!limitReached) {
      const hrefAttrRe = /<[a-zA-Z][a-zA-Z0-9-]*\b([^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*)>/gi
      let attrMatch: RegExpExecArray | null
      while ((attrMatch = hrefAttrRe.exec(sanitized)) !== null) {
        const rawHref = decodeHtmlEntities(attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '')
        if (rawHref && pushLink(rawHref, 'html')) {
          break
        }
      }
    }
  }

  return { links, warnings }
}
