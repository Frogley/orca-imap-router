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

function extractHrefFromAttrs(attrs: string): string | null {
  const m = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i)
  if (!m) return null
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? '')
}

function scanHtmlHrefsLinear(
  html: string,
  onLink: (href: string, label?: string) => boolean
): void {
  const lower = html.toLowerCase()
  let pos = 0
  while (pos < html.length) {
    const open = html.indexOf('<', pos)
    if (open < 0) break
    const nextChar = lower[open + 1]
    if (!nextChar || nextChar < 'a' || nextChar > 'z') {
      pos = open + 1
      continue
    }
    const gt = html.indexOf('>', open + 1)
    if (gt < 0) break
    const tagEnd = Math.min(gt, open + MAX_HTML_ATTR_SCAN_CHARS)
    if (gt - open > MAX_HTML_ATTR_SCAN_CHARS) {
      pos = gt + 1
      continue
    }
    const inner = html.slice(open + 1, tagEnd)
    const spaceIdx = inner.search(/[\s/]/)
    const tagName = (spaceIdx >= 0 ? inner.slice(0, spaceIdx) : inner).toLowerCase()
    const attrs = spaceIdx >= 0 ? inner.slice(spaceIdx) : ''
    const href = extractHrefFromAttrs(attrs)
    if (href) {
      if (tagName === 'a') {
        const closeIdx = lower.indexOf('</a>', gt + 1)
        if (closeIdx >= 0 && closeIdx - (gt + 1) <= MAX_HTML_ATTR_SCAN_CHARS) {
          const label = extractLabelText(html.slice(gt + 1, closeIdx))
          if (onLink(href, label)) return
          pos = closeIdx + 4
          continue
        }
      }
      if (onLink(href)) return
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
    const sanitized = sliced.text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')

    scanHtmlHrefsLinear(sanitized, (href, label) => pushLink(href, 'html', label))
  }

  return { links, warnings }
}
