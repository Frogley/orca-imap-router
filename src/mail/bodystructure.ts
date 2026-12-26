import {
  bytesToBinaryString,
  decodeMimeWords,
  decodeRfc2231Params
} from './mime.ts'

export const MAX_BODYSTRUCTURE_DEPTH = 32
export const MAX_BODYSTRUCTURE_PARTS = 256
const MAX_SKIP_DEPTH = 4096

export type MailPartSummary = {
  partId: string
  contentType: string
  disposition: 'attachment' | 'inline' | null
  filename: string | null
  sizeBytes: number | null
  contentId: string | null
  charset?: string | null
  encoding?: string | null
}

export type FetchBodySection = {
  section: string
  origin: number | null
  bytes: Uint8Array
}

export type BodyStructureResult = {
  structureStatus: 'available' | 'unknown'
  parts: MailPartSummary[]
}

export type ImapFrameSegment =
  | { kind: 'text'; text: string }
  | { kind: 'literal'; declaredLength: number; bytes: Uint8Array }

export type ParsedFetchAttributes = {
  uid: number | null
  internalDate: string | null
  sizeBytes: number | null
  flags: string[] | null
  bodyStructure: BodyStructureResult
  headerBytes: Uint8Array | null
  bodyBytes: Uint8Array | null
  bodySections?: FetchBodySection[]
}

type SexpNode =
  | { kind: 'nil' }
  | { kind: 'atom'; value: string }
  | { kind: 'string'; value: string; bytes?: Uint8Array }
  | { kind: 'list'; items: SexpNode[] }

type ParserCheckpoint = {
  segIndex: number
  offset: number
  nodeCount: number
}

class ParserState {
  readonly segments: readonly ImapFrameSegment[]
  segIndex = 0
  offset = 0
  nodeCount = 0

  constructor(segments: readonly ImapFrameSegment[]) {
    this.segments = segments
  }

  checkpoint(): ParserCheckpoint {
    return {
      segIndex: this.segIndex,
      offset: this.offset,
      nodeCount: this.nodeCount
    }
  }

  restore(cp: ParserCheckpoint): void {
    this.segIndex = cp.segIndex
    this.offset = cp.offset
    this.nodeCount = cp.nodeCount
  }

  peekSegment(): ImapFrameSegment | null {
    while (this.segIndex < this.segments.length) {
      const seg = this.segments[this.segIndex]
      if (seg.kind === 'literal') return seg
      if (this.offset < seg.text.length) return seg
      this.segIndex += 1
      this.offset = 0
    }
    return null
  }

  peekChar(): string | null {
    const seg = this.peekSegment()
    if (!seg || seg.kind !== 'text') return null
    return seg.text[this.offset] ?? null
  }

  readChar(): string | null {
    const seg = this.peekSegment()
    if (!seg || seg.kind !== 'text') return null
    const ch = seg.text[this.offset]
    this.offset += 1
    return ch
  }

  skipWhitespace(): void {
    while (true) {
      const ch = this.peekChar()
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        this.offset += 1
        continue
      }
      return
    }
  }

  readQuotedString(): string {
    const opening = this.readChar()
    if (opening !== '"') throw new Error('Expected opening quote')
    let out = ''
    while (true) {
      const ch = this.readChar()
      if (ch === null) throw new Error('Unterminated quoted string')
      if (ch === '\\') {
        const escaped = this.readChar()
        if (escaped === null) throw new Error('Unterminated escape sequence')
        out += escaped
        continue
      }
      if (ch === '"') return out
      out += ch
    }
  }

  readAtom(stopAtParen = true): string {
    let out = ''
    while (true) {
      const ch = this.peekChar()
      if (ch === null) break
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break
      if (stopAtParen && (ch === '(' || ch === ')')) break
      if (ch === '"') break
      out += ch
      this.offset += 1
    }
    return out
  }

  readSectionAtom(): string {
    let out = ''
    let bracketDepth = 0
    while (true) {
      const ch = this.peekChar()
      if (ch === null) break
      if (ch === '[') {
        bracketDepth += 1
        out += ch
        this.offset += 1
        continue
      }
      if (ch === ']' && bracketDepth > 0) {
        bracketDepth -= 1
        out += ch
        this.offset += 1
        continue
      }
      if (bracketDepth === 0 && (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ')')) {
        break
      }
      out += ch
      this.offset += 1
    }
    return out
  }

  /** Skip a balanced S-expression without allocating AST nodes (used for graceful degradation). */
  skipValue(): boolean {
    this.skipWhitespace()
    const seg = this.peekSegment()
    if (!seg) return false
    if (seg.kind === 'literal') {
      this.segIndex += 1
      this.offset = 0
      return true
    }
    const ch = seg.text[this.offset]
    if (ch === '"') {
      try {
        this.readQuotedString()
        return true
      } catch {
        return false
      }
    }
    if (ch !== '(') {
      return this.readAtom(true).length > 0
    }

    let depth = 0
    let inQuotes = false
    let escaped = false
    while (true) {
      const cur = this.peekSegment()
      if (!cur) return false
      if (cur.kind === 'literal') {
        if (inQuotes) return false
        this.segIndex += 1
        this.offset = 0
        continue
      }
      const c = cur.text[this.offset]
      this.offset += 1
      if (inQuotes) {
        if (escaped) {
          escaped = false
        } else if (c === '\\') {
          escaped = true
        } else if (c === '"') {
          inQuotes = false
        }
        continue
      }
      if (c === '"') {
        inQuotes = true
      } else if (c === '(') {
        depth += 1
        if (depth > MAX_SKIP_DEPTH) return false
      } else if (c === ')') {
        depth -= 1
        if (depth === 0) return true
      }
    }
  }

  readNode(depth: number): SexpNode {
    this.skipWhitespace()
    if (depth > MAX_BODYSTRUCTURE_DEPTH) {
      throw new Error(`S-expression depth exceeded ${MAX_BODYSTRUCTURE_DEPTH}`)
    }
    this.nodeCount += 1
    if (this.nodeCount > MAX_BODYSTRUCTURE_PARTS * 64) {
      throw new Error('S-expression node budget exceeded')
    }

    const seg = this.peekSegment()
    if (!seg) throw new Error('Unexpected end of IMAP response')

    if (seg.kind === 'literal') {
      this.segIndex += 1
      this.offset = 0
      return {
        kind: 'string',
        value: bytesToBinaryString(seg.bytes),
        bytes: seg.bytes
      }
    }

    const ch = seg.text[this.offset]
    if (ch === '(') {
      this.offset += 1
      const items: SexpNode[] = []
      while (true) {
        this.skipWhitespace()
        const nextSeg = this.peekSegment()
        if (!nextSeg) throw new Error('Unterminated parenthesized list')
        if (nextSeg.kind === 'text' && nextSeg.text[this.offset] === ')') {
          this.offset += 1
          return { kind: 'list', items }
        }
        items.push(this.readNode(depth + 1))
      }
    }

    if (ch === '"') {
      return { kind: 'string', value: this.readQuotedString() }
    }

    const atom = this.readAtom(true)
    if (!atom) throw new Error(`Unexpected token near "${ch}"`)
    if (atom.toUpperCase() === 'NIL') return { kind: 'nil' }
    return { kind: 'atom', value: atom }
  }
}

function nodeAsString(node: SexpNode | undefined): string | null {
  if (!node) return null
  if (node.kind === 'string' || node.kind === 'atom') return node.value
  return null
}

function nodeAsInt(node: SexpNode | undefined): number | null {
  const raw = nodeAsString(node)
  if (!raw || !/^\d+$/.test(raw)) return null
  const num = Number(raw)
  return Number.isSafeInteger(num) ? num : null
}

function parseParamList(node: SexpNode | undefined): Record<string, string> {
  if (!node || node.kind !== 'list') return {}
  const entries: Array<readonly [string, string]> = []
  for (let i = 0; i + 1 < node.items.length; i += 2) {
    const key = nodeAsString(node.items[i])
    const val = nodeAsString(node.items[i + 1])
    if (key !== null && val !== null) {
      entries.push([key, val])
    }
  }
  return decodeRfc2231Params(entries)
}

function parseDisposition(node: SexpNode | undefined): {
  kind: 'attachment' | 'inline' | null
  params: Record<string, string>
} {
  if (!node || node.kind !== 'list' || node.items.length === 0) {
    return { kind: null, params: {} }
  }
  const rawKind = (nodeAsString(node.items[0]) ?? '').toLowerCase()
  const kind = rawKind === 'attachment' ? 'attachment' : rawKind === 'inline' ? 'inline' : null
  const params = parseParamList(node.items[1])
  return { kind, params }
}

function normalizeContentId(raw: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/^<|>$/g, '').trim()
  return trimmed || null
}

function walkBodyStructure(
  node: SexpNode,
  partId: string,
  depth: number,
  parts: MailPartSummary[]
): void {
  if (depth > MAX_BODYSTRUCTURE_DEPTH) {
    throw new Error(`BODYSTRUCTURE nesting exceeded ${MAX_BODYSTRUCTURE_DEPTH}`)
  }
  if (node.kind !== 'list' || node.items.length === 0) {
    throw new Error('Invalid BODYSTRUCTURE node')
  }

  // Multipart form: (part1 part2 ... subtype [params] [disposition] [lang] [loc] [extensions...])
  if (node.items[0].kind === 'list') {
    let idx = 0
    while (idx < node.items.length && node.items[idx].kind === 'list') {
      const childId = partId ? `${partId}.${idx + 1}` : String(idx + 1)
      walkBodyStructure(node.items[idx], childId, depth + 1, parts)
      idx += 1
    }
    return
  }

  if (parts.length >= MAX_BODYSTRUCTURE_PARTS) {
    throw new Error(`BODYSTRUCTURE part count exceeded ${MAX_BODYSTRUCTURE_PARTS}`)
  }

  const primaryType = (nodeAsString(node.items[0]) ?? '').toLowerCase()
  const subType = (nodeAsString(node.items[1]) ?? '').toLowerCase()
  if (!primaryType || !subType) {
    throw new Error('Missing MIME type in BODYSTRUCTURE')
  }

  const contentType = `${primaryType}/${subType}`
  const bodyParams = parseParamList(node.items[2])
  const contentId = normalizeContentId(nodeAsString(node.items[3]))
  const rawEncoding = nodeAsString(node.items[5])
  const encoding = rawEncoding ? rawEncoding.trim().toLowerCase() : null
  const charset = bodyParams.charset ? bodyParams.charset.trim() : null
  const sizeBytes = nodeAsInt(node.items[6])

  let extOffset = 7
  if (contentType === 'message/rfc822') {
    extOffset = 10
  } else if (primaryType === 'text') {
    extOffset = 8
  }

  const dispNode = node.items[extOffset + 1]
  const dispositionInfo = parseDisposition(dispNode)

  const rawFilename = dispositionInfo.params.filename ?? bodyParams.name ?? null
  const decodedFilename = rawFilename ? decodeMimeWords(rawFilename).trim() : ''
  const resolvedPartId = partId || '1'

  parts.push({
    partId: resolvedPartId,
    contentType,
    disposition: dispositionInfo.kind,
    filename: decodedFilename || null,
    sizeBytes,
    contentId,
    charset,
    encoding
  })

  if (contentType === 'message/rfc822' && node.items[8]?.kind === 'list') {
    const nestedBody = node.items[8]
    const nestedIsMultipart = nestedBody.items[0]?.kind === 'list'
    // Multipart children append `.1`, `.2`, ... directly onto `partId`, avoiding an extra `.1` segment.
    const nestedBaseId = nestedIsMultipart ? resolvedPartId : `${resolvedPartId}.1`
    walkBodyStructure(nestedBody, nestedBaseId, depth + 1, parts)
  }
}

function parseBodyStructureSexp(node: SexpNode): BodyStructureResult {
  try {
    const parts: MailPartSummary[] = []
    walkBodyStructure(node, '', 0, parts)
    return {
      structureStatus: 'available',
      parts
    }
  } catch {
    return {
      structureStatus: 'unknown',
      parts: []
    }
  }
}

/** Parse a standalone BODYSTRUCTURE string or literal-segmented stream with strict bounds. */
export function parseBodyStructure(
  input: string | readonly ImapFrameSegment[]
): BodyStructureResult {
  const segments: readonly ImapFrameSegment[] =
    typeof input === 'string' ? [{ kind: 'text', text: input }] : input
  try {
    const parser = new ParserState(segments)
    const root = parser.readNode(0)
    return parseBodyStructureSexp(root)
  } catch {
    return {
      structureStatus: 'unknown',
      parts: []
    }
  }
}

/**
 * Parse an untagged `* <seq> FETCH (...)` response using exact literal binding.
 * - Preserves `<origin>` partial offsets so `BODY[]<15>` is never treated as a full `BODY[]`.
 * - Rejects duplicate/conflicting UID, BODY[], or header literals.
 * - Degrades oversized BODYSTRUCTURE values to `structureStatus: 'unknown'` without dropping the frame.
 */
export function parseFetchFrame(segments: readonly ImapFrameSegment[]): ParsedFetchAttributes | null {
  const parser = new ParserState(segments)
  parser.skipWhitespace()
  if (parser.readChar() !== '*') return null
  parser.skipWhitespace()
  const seq = parser.readAtom(true)
  if (!/^\d+$/.test(seq)) return null
  parser.skipWhitespace()
  const verb = parser.readAtom(true).toUpperCase()
  if (verb !== 'FETCH') return null
  parser.skipWhitespace()
  if (parser.readChar() !== '(') return null

  let uid: number | null = null
  let internalDate: string | null = null
  let sizeBytes: number | null = null
  let flags: string[] | null = null
  let bodyStructure: BodyStructureResult = { structureStatus: 'unknown', parts: [] }
  let headerBytes: Uint8Array | null = null
  let bodyBytes: Uint8Array | null = null
  const bodySections: FetchBodySection[] = []
  let sawHeaderAttr = false
  let sawBodyAttr = false

  while (true) {
    parser.skipWhitespace()
    const ch = parser.peekChar()
    if (ch === null) return null
    if (ch === ')') {
      parser.readChar()
      break
    }

    const attrNameRaw = parser.readSectionAtom()
    if (!attrNameRaw) return null
    const attrName = attrNameRaw.toUpperCase()
    parser.skipWhitespace()

    if (attrName === 'UID') {
      const val = parser.readNode(0)
      const parsed = nodeAsInt(val)
      if (parsed === null || parsed < 1 || parsed > 0xffffffff) return null
      if (uid !== null && uid !== parsed) return null
      uid = parsed
      continue
    }

    if (attrName === 'RFC822.SIZE') {
      const val = parser.readNode(0)
      sizeBytes = nodeAsInt(val)
      continue
    }

    if (attrName === 'INTERNALDATE') {
      const val = parser.readNode(0)
      internalDate = nodeAsString(val)
      continue
    }

    if (attrName === 'FLAGS') {
      const val = parser.readNode(0)
      if (val.kind === 'list') {
        flags = val.items
          .map((item) => nodeAsString(item))
          .filter((item): item is string => item !== null)
      } else {
        flags = []
      }
      continue
    }

    if (attrName === 'BODYSTRUCTURE' || attrName === 'BODY') {
      const cp = parser.checkpoint()
      try {
        const val = parser.readNode(0)
        bodyStructure = parseBodyStructureSexp(val)
      } catch {
        // Degrade oversized BODYSTRUCTURE to unknown while preserving UID and headers.
        parser.restore(cp)
        if (!parser.skipValue()) return null
        bodyStructure = { structureStatus: 'unknown', parts: [] }
      }
      continue
    }

    if (attrName.startsWith('BODY[')) {
      const cp = parser.checkpoint()
      let bytes: Uint8Array | null = null
      try {
        const val = parser.readNode(0)
        bytes = val.kind === 'string' ? (val.bytes ?? null) : null
      } catch {
        parser.restore(cp)
        if (!parser.skipValue()) return null
      }
      const sectionMatch = attrName.match(/^BODY\[([^\]]*)\](?:<([^>]*)>)?$/)
      if (sectionMatch) {
        const section = sectionMatch[1]
        const rawOrigin = sectionMatch[2]
        if (rawOrigin !== undefined) {
          // Reject malformed or non-safe-integer partial origins instead of coercing them to null.
          if (!/^\d+$/.test(rawOrigin)) return null
          const parsedOrigin = Number(rawOrigin)
          if (!Number.isSafeInteger(parsedOrigin) || parsedOrigin < 0) return null
          if (bytes !== null) {
            bodySections.push({ section, origin: parsedOrigin, bytes })
          }
          continue
        }
        if (section === '') {
          if (sawBodyAttr) return null
          sawBodyAttr = true
          bodyBytes = bytes
        } else if (section.startsWith('HEADER.FIELDS')) {
          if (sawHeaderAttr) return null
          sawHeaderAttr = true
          headerBytes = bytes
        } else if (bytes !== null) {
          bodySections.push({ section, origin: null, bytes })
        }
      }
      continue
    }

    const cp = parser.checkpoint()
    try {
      parser.readNode(0)
    } catch {
      parser.restore(cp)
      if (!parser.skipValue()) return null
    }
  }

  return {
    uid,
    internalDate,
    sizeBytes,
    flags,
    bodyStructure,
    headerBytes,
    bodyBytes,
    bodySections
  }
}
