export const MAX_REGEX_LENGTH = 256
export const MAX_REGEX_AST_DEPTH = 16
export const MAX_REGEX_AST_NODES = 256
export const MAX_REGEXES_PER_RULE = 8
export const MAX_QUANTIFIER_BOUND = 64
export const MAX_NFA_STATES = 512

export const MAX_SUBJECT_MATCH_BYTES = 4 * 1024
export const MAX_ATTACHMENT_NAME_MATCH_BYTES = 1024
export const BODY_MATCH_CHUNK_BYTES = 16 * 1024
export const MAX_BODY_MATCH_BYTES = 256 * 1024
export const MAX_EMAIL_MATCH_STEPS = 1_000_000
export const MAX_EMAIL_MATCH_TIME_MS = 100

const MAX_UNICODE_CODE_POINT = 0x10ffff
const SUPPORTED_FLAGS = new Set(['i', 'u'])
const TIME_CHECK_INTERVAL = 256

export type RegexMatchResult = 'matched' | 'not_matched' | 'budget_exceeded'

export type MatchBudget = {
  maxSteps: number
  stepsUsed: number
  deadlineMs: number
  now?: () => number
}

type CodePointRange = {
  start: number
  end: number
}

type CharSetMatcher = {
  ranges: CodePointRange[]
  negated: boolean
  dot: boolean
}

type RegexAstNode =
  | { kind: 'empty' }
  | { kind: 'anchor'; anchor: 'start' | 'end' }
  | { kind: 'charset'; matcher: CharSetMatcher }
  | { kind: 'seq'; items: RegexAstNode[] }
  | { kind: 'alt'; branches: RegexAstNode[] }
  | { kind: 'repeat'; child: RegexAstNode; min: number; max: number | null }

type NfaState =
  | { kind: 'match' }
  | { kind: 'split'; out1: number; out2: number }
  | { kind: 'jump'; out: number }
  | { kind: 'anchor'; anchor: 'start' | 'end'; out: number }
  | { kind: 'consume'; matcher: CharSetMatcher; out: number }

export type SafeRegexPlan = {
  readonly pattern: string
  readonly flags: string
  readonly ignoreCase: boolean
  readonly unicode: boolean
  readonly startState: number
  readonly states: readonly NfaState[]
}

export type RegexValidation =
  | { ok: true; plan: SafeRegexPlan }
  | { ok: false; code: string; message: string }

class SafeRegexError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SafeRegexError'
    this.code = code
  }
}

export function createMatchBudget(overrides?: Partial<MatchBudget>): MatchBudget {
  const nowFn = overrides?.now ?? Date.now
  return {
    maxSteps: overrides?.maxSteps ?? MAX_EMAIL_MATCH_STEPS,
    stepsUsed: overrides?.stepsUsed ?? 0,
    deadlineMs: overrides?.deadlineMs ?? nowFn() + MAX_EMAIL_MATCH_TIME_MS,
    now: nowFn
  }
}

function normalizeFlags(rawFlags?: string): {
  flags: string
  ignoreCase: boolean
  unicode: boolean
} {
  if (rawFlags === undefined || rawFlags === '') {
    return { flags: '', ignoreCase: false, unicode: false }
  }
  if (typeof rawFlags !== 'string') {
    throw new SafeRegexError('invalid_flags', '正则标志必须是字符串。')
  }
  const seen = new Set<string>()
  for (const ch of rawFlags) {
    if (!SUPPORTED_FLAGS.has(ch)) {
      throw new SafeRegexError('unsupported_flag', `不支持的正则标志 "${ch}"。`)
    }
    if (seen.has(ch)) {
      throw new SafeRegexError('duplicate_flag', `重复的正则标志 "${ch}"。`)
    }
    seen.add(ch)
  }
  const ignoreCase = seen.has('i')
  const unicode = seen.has('u')
  const flags = `${ignoreCase ? 'i' : ''}${unicode ? 'u' : ''}`
  return { flags, ignoreCase, unicode }
}

function mergeRanges(raw: readonly CodePointRange[]): CodePointRange[] {
  if (raw.length === 0) return []
  const sorted = raw
    .filter((r) => r.start <= r.end)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  if (sorted.length === 0) return []
  const merged: CodePointRange[] = [sorted[0]]
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]
    const cur = sorted[i]
    if (cur.start <= prev.end + 1) {
      if (cur.end > prev.end) prev.end = cur.end
    } else {
      merged.push(cur)
    }
  }
  return merged
}

function invertRanges(raw: readonly CodePointRange[]): CodePointRange[] {
  const merged = mergeRanges(raw)
  const out: CodePointRange[] = []
  let cursor = 0
  for (const r of merged) {
    if (r.start > cursor) {
      out.push({ start: cursor, end: r.start - 1 })
    }
    cursor = r.end + 1
  }
  if (cursor <= MAX_UNICODE_CODE_POINT) {
    out.push({ start: cursor, end: MAX_UNICODE_CODE_POINT })
  }
  return out
}

const DIGIT_RANGES: readonly CodePointRange[] = [{ start: 0x30, end: 0x39 }]
const WORD_RANGES: readonly CodePointRange[] = [
  { start: 0x30, end: 0x39 },
  { start: 0x41, end: 0x5a },
  { start: 0x5f, end: 0x5f },
  { start: 0x61, end: 0x7a }
]
const SPACE_RANGES: readonly CodePointRange[] = [
  { start: 0x09, end: 0x0d },
  { start: 0x20, end: 0x20 },
  { start: 0xa0, end: 0xa0 },
  { start: 0x1680, end: 0x1680 },
  { start: 0x2000, end: 0x200a },
  { start: 0x2028, end: 0x2029 },
  { start: 0x202f, end: 0x202f },
  { start: 0x205f, end: 0x205f },
  { start: 0x3000, end: 0x3000 },
  { start: 0xfeff, end: 0xfeff }
]
const DOT_EXCLUDED_RANGES: readonly CodePointRange[] = [
  { start: 0x0a, end: 0x0a },
  { start: 0x0d, end: 0x0d },
  { start: 0x2028, end: 0x2029 }
]

// Shared bidirectional case-equivalence groups (including cross-ASCII Unicode folds like Kelvin sign & long s).
const SPECIAL_CASE_GROUPS: readonly (readonly number[])[] = [
  [0x4b, 0x6b, 0x212a], // K, k, K (Kelvin sign)
  [0x53, 0x73, 0x017f]  // S, s, ſ (Latin small letter long s)
]

function expandSpecialCodePoint(cp: number, out: number[]): void {
  for (const group of SPECIAL_CASE_GROUPS) {
    if (group.includes(cp)) {
      for (const member of group) {
        if (!out.includes(member)) out.push(member)
      }
    }
  }
}

function getCaseEquivalents(cp: number): number[] {
  const eq = [cp]
  if (isAsciiLetter(cp)) {
    eq.push(cp >= 0x61 ? cp - 0x20 : cp + 0x20)
  } else if (cp > 0x7f) {
    const ch = String.fromCodePoint(cp)
    for (const variant of [ch.toLowerCase(), ch.toUpperCase()]) {
      if (variant !== ch) {
        const vcp = variant.codePointAt(0)
        if (vcp !== undefined && variant.length === String.fromCodePoint(vcp).length && !eq.includes(vcp)) {
          eq.push(vcp)
        }
      }
    }
  }
  expandSpecialCodePoint(cp, eq)
  return eq
}

function expandCaseRanges(raw: readonly CodePointRange[]): CodePointRange[] {
  const extra: CodePointRange[] = []
  for (const r of raw) {
    extra.push(r)
    const upperStart = Math.max(r.start, 0x41)
    const upperEnd = Math.min(r.end, 0x5a)
    if (upperStart <= upperEnd) {
      extra.push({ start: upperStart + 0x20, end: upperEnd + 0x20 })
    }
    const lowerStart = Math.max(r.start, 0x61)
    const lowerEnd = Math.min(r.end, 0x7a)
    if (lowerStart <= lowerEnd) {
      extra.push({ start: lowerStart - 0x20, end: lowerEnd - 0x20 })
    }
    // Always include cross-ASCII Unicode equivalence groups when any member overlaps the range.
    for (const group of SPECIAL_CASE_GROUPS) {
      if (group.some((member) => member >= r.start && member <= r.end)) {
        for (const member of group) {
          extra.push({ start: member, end: member })
        }
      }
    }
    // Fold non-ASCII single-code-point case mappings for bounded ranges so static checks match runtime `i`.
    if (r.end > 0x7f && r.end - r.start <= 1024) {
      for (let cp = Math.max(0x80, r.start); cp <= r.end; cp++) {
        for (const eq of getCaseEquivalents(cp)) {
          extra.push({ start: eq, end: eq })
        }
      }
    }
  }
  return mergeRanges(extra)
}

function effectiveRanges(matcher: CharSetMatcher, ignoreCase: boolean): CodePointRange[] {
  if (matcher.dot) {
    return invertRanges(DOT_EXCLUDED_RANGES)
  }
  const base = ignoreCase ? expandCaseRanges(matcher.ranges) : mergeRanges(matcher.ranges)
  return matcher.negated ? invertRanges(base) : base
}

function rangesOverlap(a: readonly CodePointRange[], b: readonly CodePointRange[]): boolean {
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i].end < b[j].start) {
      i += 1
    } else if (b[j].end < a[i].start) {
      j += 1
    } else {
      return true
    }
  }
  return false
}

function isRangeSubset(inner: readonly CodePointRange[], outer: readonly CodePointRange[]): boolean {
  let j = 0
  for (const r of inner) {
    while (j < outer.length && outer[j].end < r.start) {
      j += 1
    }
    if (j >= outer.length || outer[j].start > r.start || outer[j].end < r.end) {
      return false
    }
  }
  return true
}

function isAsciiLetter(cp: number): boolean {
  return (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)
}

function codePointInRanges(cp: number, ranges: readonly CodePointRange[]): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const r = ranges[mid]
    if (cp < r.start) hi = mid - 1
    else if (cp > r.end) lo = mid + 1
    else return true
  }
  return false
}

function matchesCodePoint(matcher: CharSetMatcher, cp: number, ignoreCase: boolean): boolean {
  if (matcher.dot) {
    return cp !== 0x0a && cp !== 0x0d && cp !== 0x2028 && cp !== 0x2029
  }
  let matched = codePointInRanges(cp, matcher.ranges)
  if (!matched && ignoreCase) {
    for (const eq of getCaseEquivalents(cp)) {
      if (eq !== cp && codePointInRanges(eq, matcher.ranges)) {
        matched = true
        break
      }
    }
  }
  return matcher.negated ? !matched : matched
}

function parseHexValue(text: string): number {
  let val = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    let digit = -1
    if (code >= 0x30 && code <= 0x39) digit = code - 0x30
    else if (code >= 0x41 && code <= 0x46) digit = code - 0x41 + 10
    else if (code >= 0x61 && code <= 0x66) digit = code - 0x61 + 10
    else throw new SafeRegexError('invalid_syntax', '非法的十六进制转义序列。')
    val = val * 16 + digit
  }
  return val
}

const SIMPLE_ESCAPES = new Map<string, number>([
  ['n', 0x0a],
  ['r', 0x0d],
  ['t', 0x09],
  ['f', 0x0c],
  ['v', 0x0b],
  ['0', 0x00]
])

const ESCAPABLE_META = new Set([
  '.',
  '*',
  '+',
  '?',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '|',
  '^',
  '$',
  '\\',
  '/',
  '-'
])

class RegexParser {
  private readonly pattern: string
  private readonly unicode: boolean
  private pos = 0
  private nodeCount = 0

  constructor(pattern: string, unicode: boolean) {
    this.pattern = pattern
    this.unicode = unicode
  }

  private bumpNodeCount(): void {
    this.nodeCount += 1
    if (this.nodeCount > MAX_REGEX_AST_NODES) {
      throw new SafeRegexError(
        'ast_node_limit',
        `正则语法节点数超过上限 ${MAX_REGEX_AST_NODES}。`
      )
    }
  }

  private peek(): string | null {
    return this.pos < this.pattern.length ? this.pattern[this.pos] : null
  }

  private readCodePoint(): number {
    const cp = this.pattern.codePointAt(this.pos)
    if (cp === undefined) {
      throw new SafeRegexError('invalid_syntax', '正则意外结束。')
    }
    this.pos += cp > 0xffff ? 2 : 1
    return cp
  }

  parse(): RegexAstNode {
    const node = this.parseAlternation(0)
    if (this.pos < this.pattern.length) {
      const ch = this.pattern[this.pos]
      if (ch === ')') {
        throw new SafeRegexError('invalid_syntax', '存在未匹配的右括号 ")"。')
      }
      throw new SafeRegexError('invalid_syntax', `意外字符 "${ch}"。`)
    }
    return node
  }

  private parseAlternation(depth: number): RegexAstNode {
    if (depth > MAX_REGEX_AST_DEPTH) {
      throw new SafeRegexError(
        'ast_depth_limit',
        `正则嵌套深度超过上限 ${MAX_REGEX_AST_DEPTH}。`
      )
    }
    const branches: RegexAstNode[] = [this.parseSequence(depth)]
    while (this.peek() === '|') {
      this.pos += 1
      branches.push(this.parseSequence(depth))
    }
    if (branches.length === 1) return branches[0]
    this.bumpNodeCount()
    return { kind: 'alt', branches }
  }

  private parseSequence(depth: number): RegexAstNode {
    const items: RegexAstNode[] = []
    while (this.pos < this.pattern.length) {
      const ch = this.pattern[this.pos]
      if (ch === '|' || ch === ')') break
      items.push(this.parseQuantified(depth))
    }
    if (items.length === 0) {
      this.bumpNodeCount()
      return { kind: 'empty' }
    }
    if (items.length === 1) return items[0]
    this.bumpNodeCount()
    return { kind: 'seq', items }
  }

  private parseQuantified(depth: number): RegexAstNode {
    const atom = this.parseAtom(depth)
    const ch = this.peek()
    if (ch === null) return atom

    let min: number | null = null
    let max: number | null = null
    let hasQuantifier = false

    if (ch === '?') {
      hasQuantifier = true
      min = 0
      max = 1
      this.pos += 1
    } else if (ch === '*') {
      hasQuantifier = true
      min = 0
      max = null
      this.pos += 1
    } else if (ch === '+') {
      hasQuantifier = true
      min = 1
      max = null
      this.pos += 1
    } else if (ch === '{') {
      const parsed = this.tryParseBracedQuantifier()
      if (parsed) {
        hasQuantifier = true
        min = parsed.min
        max = parsed.max
      }
    }

    if (!hasQuantifier || min === null) return atom

    const next = this.peek()
    if (next === '?' || next === '*' || next === '+' || next === '{') {
      if (next === '{') {
        const saved = this.pos
        const lookahead = this.tryParseBracedQuantifier()
        this.pos = saved
        if (lookahead) {
          throw new SafeRegexError('ambiguous_quantifier', '不支持连续或修饰性量词。')
        }
      } else {
        throw new SafeRegexError('ambiguous_quantifier', '不支持连续或惰性量词修饰符。')
      }
    }

    if (atom.kind === 'anchor' || atom.kind === 'empty') {
      throw new SafeRegexError('invalid_quantifier', '不允许对锚点或空表达式使用量词。')
    }

    this.bumpNodeCount()
    return { kind: 'repeat', child: atom, min, max }
  }

  private tryParseBracedQuantifier(): { min: number; max: number | null } | null {
    const saved = this.pos
    if (this.pattern[this.pos] !== '{') return null
    this.pos += 1

    const minStart = this.pos
    while (this.pos < this.pattern.length) {
      const code = this.pattern.charCodeAt(this.pos)
      if (code < 0x30 || code > 0x39) break
      this.pos += 1
    }
    if (this.pos === minStart) {
      this.pos = saved
      throw new SafeRegexError('invalid_syntax', '非法的计数量词语法。')
    }
    const minStr = this.pattern.slice(minStart, this.pos)
    let maxStr: string | null = minStr
    if (this.peek() === ',') {
      this.pos += 1
      const maxStart = this.pos
      while (this.pos < this.pattern.length) {
        const code = this.pattern.charCodeAt(this.pos)
        if (code < 0x30 || code > 0x39) break
        this.pos += 1
      }
      maxStr = this.pos === maxStart ? null : this.pattern.slice(maxStart, this.pos)
    }
    if (this.peek() !== '}') {
      this.pos = saved
      throw new SafeRegexError('invalid_syntax', '未闭合的计数量词 "{"。')
    }
    this.pos += 1

    const min = Number(minStr)
    const max = maxStr === null ? null : Number(maxStr)
    if (!Number.isSafeInteger(min) || (max !== null && !Number.isSafeInteger(max))) {
      throw new SafeRegexError('quantifier_too_large', '计数量词超出安全上限。')
    }
    if (min > MAX_QUANTIFIER_BOUND || (max !== null && max > MAX_QUANTIFIER_BOUND)) {
      throw new SafeRegexError(
        'quantifier_too_large',
        `计数量词不得超过上限 ${MAX_QUANTIFIER_BOUND}。`
      )
    }
    if (max !== null && max < min) {
      throw new SafeRegexError('invalid_quantifier', '计数量词最大值不能小于最小值。')
    }
    return { min, max }
  }

  private parseAtom(depth: number): RegexAstNode {
    const ch = this.peek()
    if (ch === null) {
      throw new SafeRegexError('invalid_syntax', '正则意外结束。')
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      throw new SafeRegexError('invalid_syntax', `孤立量词 "${ch}" 无修饰目标。`)
    }
    if (ch === '^') {
      this.pos += 1
      this.bumpNodeCount()
      return { kind: 'anchor', anchor: 'start' }
    }
    if (ch === '$') {
      this.pos += 1
      this.bumpNodeCount()
      return { kind: 'anchor', anchor: 'end' }
    }
    if (ch === '.') {
      this.pos += 1
      this.bumpNodeCount()
      return {
        kind: 'charset',
        matcher: { ranges: [], negated: false, dot: true }
      }
    }
    if (ch === '(') {
      return this.parseGroup(depth + 1)
    }
    if (ch === '[') {
      return this.parseCharClass()
    }
    if (ch === '\\') {
      const matcher = this.parseEscape(false)
      this.bumpNodeCount()
      return { kind: 'charset', matcher }
    }
    if (ch === '{') {
      throw new SafeRegexError('invalid_syntax', '意外的 "{"，字面量请转义为 "\\{"。')
    }
    if (ch === '}') {
      throw new SafeRegexError('invalid_syntax', '意外的 "}"，字面量请转义为 "\\}"。')
    }
    const cp = this.readCodePoint()
    this.bumpNodeCount()
    return {
      kind: 'charset',
      matcher: { ranges: [{ start: cp, end: cp }], negated: false, dot: false }
    }
  }

  private parseGroup(depth: number): RegexAstNode {
    if (depth > MAX_REGEX_AST_DEPTH) {
      throw new SafeRegexError(
        'ast_depth_limit',
        `正则嵌套深度超过上限 ${MAX_REGEX_AST_DEPTH}。`
      )
    }
    this.pos += 1 // consume '('
    if (this.peek() === '?') {
      const next = this.pattern[this.pos + 1]
      if (next === ':') {
        this.pos += 2
      } else if (next === '=' || next === '!') {
        throw new SafeRegexError('forbidden_lookaround', '禁止使用正向或负向前瞻环视。')
      } else if (next === '<') {
        const after = this.pattern[this.pos + 2]
        if (after === '=' || after === '!') {
          throw new SafeRegexError('forbidden_lookaround', '禁止使用后瞻环视。')
        }
        throw new SafeRegexError('forbidden_named_group', '禁止使用命名捕获组。')
      } else {
        throw new SafeRegexError('unsupported_group', '不支持的扩展分组语法。')
      }
    }
    const inner = this.parseAlternation(depth)
    if (this.peek() !== ')') {
      throw new SafeRegexError('invalid_syntax', '存在未闭合的分组 "("。')
    }
    this.pos += 1
    return inner
  }

  private parseCharClass(): RegexAstNode {
    this.pos += 1 // consume '['
    let negated = false
    if (this.peek() === '^') {
      negated = true
      this.pos += 1
    }
    const ranges: CodePointRange[] = []
    let sawToken = false

    while (this.pos < this.pattern.length) {
      if (this.peek() === ']') {
        if (!sawToken) {
          throw new SafeRegexError('invalid_syntax', '不允许空字符类 "[]"。')
        }
        this.pos += 1
        this.bumpNodeCount()
        return {
          kind: 'charset',
          matcher: {
            ranges: mergeRanges(ranges),
            negated,
            dot: false
          }
        }
      }
      sawToken = true
      const startToken = this.parseClassAtom()
      if (
        this.peek() === '-' &&
        this.pos + 1 < this.pattern.length &&
        this.pattern[this.pos + 1] !== ']'
      ) {
        if (startToken.single === null) {
          throw new SafeRegexError('invalid_syntax', '字符类范围起点不能是简写字符类。')
        }
        this.pos += 1 // consume '-'
        const endToken = this.parseClassAtom()
        if (endToken.single === null) {
          throw new SafeRegexError('invalid_syntax', '字符类范围终点不能是简写字符类。')
        }
        if (startToken.single > endToken.single) {
          throw new SafeRegexError('invalid_syntax', '字符类范围顺序无效（起点大于终点）。')
        }
        ranges.push({ start: startToken.single, end: endToken.single })
      } else {
        ranges.push(...startToken.ranges)
      }
    }

    throw new SafeRegexError('invalid_syntax', '存在未闭合的字符类 "["。')
  }

  private parseClassAtom(): { single: number | null; ranges: CodePointRange[] } {
    const ch = this.peek()
    if (ch === null) {
      throw new SafeRegexError('invalid_syntax', '存在未闭合的字符类 "["。')
    }
    if (ch === '\\') {
      const escaped = this.parseEscape(true)
      if (!escaped.negated && escaped.ranges.length === 1 && escaped.ranges[0].start === escaped.ranges[0].end) {
        return { single: escaped.ranges[0].start, ranges: escaped.ranges }
      }
      if (escaped.negated) {
        return { single: null, ranges: invertRanges(escaped.ranges) }
      }
      return { single: null, ranges: escaped.ranges }
    }
    const cp = this.readCodePoint()
    return { single: cp, ranges: [{ start: cp, end: cp }] }
  }

  private parseEscape(inCharClass: boolean): CharSetMatcher {
    this.pos += 1 // consume '\\'
    const ch = this.peek()
    if (ch === null) {
      throw new SafeRegexError('invalid_syntax', '末尾存在悬空的反斜杠 "\\" 。')
    }
    if (ch >= '1' && ch <= '9') {
      throw new SafeRegexError('forbidden_backreference', '禁止使用数字反向引用。')
    }
    if (ch === 'k') {
      throw new SafeRegexError('forbidden_backreference', '禁止使用命名反向引用。')
    }
    if (ch === 'b' || ch === 'B') {
      throw new SafeRegexError('unsupported_escape', '当前安全正则子集不支持单词边界 "\\b/\\B"。')
    }
    if (ch === 'd') {
      this.pos += 1
      return { ranges: DIGIT_RANGES.map((r) => ({ ...r })), negated: false, dot: false }
    }
    if (ch === 'D') {
      this.pos += 1
      return { ranges: DIGIT_RANGES.map((r) => ({ ...r })), negated: true, dot: false }
    }
    if (ch === 'w') {
      this.pos += 1
      return { ranges: WORD_RANGES.map((r) => ({ ...r })), negated: false, dot: false }
    }
    if (ch === 'W') {
      this.pos += 1
      return { ranges: WORD_RANGES.map((r) => ({ ...r })), negated: true, dot: false }
    }
    if (ch === 's') {
      this.pos += 1
      return { ranges: SPACE_RANGES.map((r) => ({ ...r })), negated: false, dot: false }
    }
    if (ch === 'S') {
      this.pos += 1
      return { ranges: SPACE_RANGES.map((r) => ({ ...r })), negated: true, dot: false }
    }
    if (ch === 'x') {
      this.pos += 1
      const hex = this.pattern.slice(this.pos, this.pos + 2)
      if (hex.length !== 2) {
        throw new SafeRegexError('invalid_syntax', '非法的 \\x 十六进制转义。')
      }
      this.pos += 2
      const cp = parseHexValue(hex)
      return { ranges: [{ start: cp, end: cp }], negated: false, dot: false }
    }
    if (ch === 'u') {
      this.pos += 1
      if (this.peek() === '{') {
        if (!this.unicode) {
          throw new SafeRegexError('invalid_syntax', '使用 \\u{...} 时必须启用 "u" 标志。')
        }
        this.pos += 1
        const close = this.pattern.indexOf('}', this.pos)
        if (close < 0 || close === this.pos) {
          throw new SafeRegexError('invalid_syntax', '非法的 \\u{...} 转义。')
        }
        const hex = this.pattern.slice(this.pos, close)
        this.pos = close + 1
        const cp = parseHexValue(hex)
        if (cp > MAX_UNICODE_CODE_POINT) {
          throw new SafeRegexError('invalid_syntax', 'Unicode 码点超出范围。')
        }
        return { ranges: [{ start: cp, end: cp }], negated: false, dot: false }
      }
      const hex = this.pattern.slice(this.pos, this.pos + 4)
      if (hex.length !== 4) {
        throw new SafeRegexError('invalid_syntax', '非法的 \\u 四位十六进制转义。')
      }
      this.pos += 4
      let cp = parseHexValue(hex)
      if (this.unicode && cp >= 0xd800 && cp <= 0xdbff) {
        // Combine UTF-16 surrogate pair escapes in unicode mode (e.g. \uD83D\uDE80).
        if (this.pattern.slice(this.pos, this.pos + 2) === '\\u') {
          const lowHex = this.pattern.slice(this.pos + 2, this.pos + 6)
          if (lowHex.length === 4) {
            const lowCp = parseHexValue(lowHex)
            if (lowCp >= 0xdc00 && lowCp <= 0xdfff) {
              this.pos += 6
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lowCp - 0xdc00)
              return { ranges: [{ start: cp, end: cp }], negated: false, dot: false }
            }
          }
        }
        throw new SafeRegexError('invalid_syntax', 'Unicode 模式下不支持孤立的高代理转义。')
      }
      if (this.unicode && cp >= 0xdc00 && cp <= 0xdfff) {
        throw new SafeRegexError('invalid_syntax', 'Unicode 模式下不支持孤立的低代理转义。')
      }
      return { ranges: [{ start: cp, end: cp }], negated: false, dot: false }
    }

    const simple = SIMPLE_ESCAPES.get(ch)
    if (simple !== undefined) {
      this.pos += 1
      return { ranges: [{ start: simple, end: simple }], negated: false, dot: false }
    }

    if (ESCAPABLE_META.has(ch) || (inCharClass && ch === ']')) {
      this.pos += 1
      const cp = ch.codePointAt(0)!
      return { ranges: [{ start: cp, end: cp }], negated: false, dot: false }
    }

    throw new SafeRegexError('unsupported_escape', `不支持的转义序列 "\\${ch}"。`)
  }
}

function isNullable(node: RegexAstNode): boolean {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
      return true
    case 'charset':
      return false
    case 'seq':
      return node.items.every((item) => isNullable(item))
    case 'alt':
      return node.branches.some((branch) => isNullable(branch))
    case 'repeat':
      return node.min === 0 || isNullable(node.child)
  }
}

function containsRepeatable(node: RegexAstNode): boolean {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
    case 'charset':
      return false
    case 'seq':
      return node.items.some((item) => containsRepeatable(item))
    case 'alt':
      return node.branches.some((branch) => containsRepeatable(branch))
    case 'repeat':
      return node.max === null || node.max > 1 || containsRepeatable(node.child)
  }
}

function collectFirstRanges(node: RegexAstNode, ignoreCase: boolean): CodePointRange[] {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
      return []
    case 'charset':
      return effectiveRanges(node.matcher, ignoreCase)
    case 'alt': {
      const all: CodePointRange[] = []
      for (const b of node.branches) {
        all.push(...collectFirstRanges(b, ignoreCase))
      }
      return mergeRanges(all)
    }
    case 'seq': {
      const all: CodePointRange[] = []
      for (const item of node.items) {
        all.push(...collectFirstRanges(item, ignoreCase))
        if (!isNullable(item)) break
      }
      return mergeRanges(all)
    }
    case 'repeat':
      return collectFirstRanges(node.child, ignoreCase)
  }
}

function collectAllRanges(node: RegexAstNode, ignoreCase: boolean): CodePointRange[] {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
      return []
    case 'charset':
      return effectiveRanges(node.matcher, ignoreCase)
    case 'alt':
      return mergeRanges(node.branches.flatMap((b) => collectAllRanges(b, ignoreCase)))
    case 'seq':
      return mergeRanges(node.items.flatMap((item) => collectAllRanges(item, ignoreCase)))
    case 'repeat':
      return collectAllRanges(node.child, ignoreCase)
  }
}

function isRepeatableNode(node: RegexAstNode): boolean {
  return node.kind === 'repeat' && (node.max === null || node.max > 1)
}

function analyzeAlternationOverlap(branches: readonly RegexAstNode[], ignoreCase: boolean): boolean {
  const firstSets = branches.map((b) => collectFirstRanges(b, ignoreCase))
  for (let i = 0; i < branches.length; i++) {
    for (let j = i + 1; j < branches.length; j++) {
      if (rangesOverlap(firstSets[i], firstSets[j])) {
        return true
      }
      if (isNullable(branches[i]) && isNullable(branches[j])) {
        return true
      }
    }
  }
  return false
}

function hasNestedOverlappingAlt(node: RegexAstNode, ignoreCase: boolean): boolean {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
    case 'charset':
      return false
    case 'alt':
      if (analyzeAlternationOverlap(node.branches, ignoreCase)) return true
      return node.branches.some((b) => hasNestedOverlappingAlt(b, ignoreCase))
    case 'seq':
      return node.items.some((item) => hasNestedOverlappingAlt(item, ignoreCase))
    case 'repeat':
      return hasNestedOverlappingAlt(node.child, ignoreCase)
  }
}

function collectLastRanges(node: RegexAstNode, ignoreCase: boolean): CodePointRange[] {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
      return []
    case 'charset':
      return effectiveRanges(node.matcher, ignoreCase)
    case 'alt':
      return mergeRanges(node.branches.flatMap((b) => collectLastRanges(b, ignoreCase)))
    case 'seq': {
      const all: CodePointRange[] = []
      for (let i = node.items.length - 1; i >= 0; i--) {
        all.push(...collectLastRanges(node.items[i], ignoreCase))
        if (!isNullable(node.items[i])) break
      }
      return mergeRanges(all)
    }
    case 'repeat':
      return collectLastRanges(node.child, ignoreCase)
  }
}

function hasAmbiguousRepeatSequence(node: RegexAstNode, ignoreCase: boolean): boolean {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
    case 'charset':
      return false
    case 'alt':
      // Recursively inspect every alternation branch (catches `(aa?|b)+`).
      return node.branches.some((branch) => hasAmbiguousRepeatSequence(branch, ignoreCase))
    case 'repeat':
      return hasAmbiguousRepeatSequence(node.child, ignoreCase)
    case 'seq': {
      if (node.items.some((item) => hasAmbiguousRepeatSequence(item, ignoreCase))) {
        return true
      }
      if (node.items.length < 2) return false
      // Reject adjacent (or nullable-separated) nullable elements with overlapping character sets (e.g. `(ab?b?c)+`).
      for (let i = 0; i < node.items.length; i++) {
        const left = node.items[i]
        if (!isNullable(left)) continue
        const leftFirst = collectFirstRanges(left, ignoreCase)
        for (let j = i + 1; j < node.items.length; j++) {
          const right = node.items[j]
          if (right.kind === 'empty' || right.kind === 'anchor') continue
          if (isNullable(right) && rangesOverlap(leftFirst, collectFirstRanges(right, ignoreCase))) {
            return true
          }
          if (!isNullable(right)) break
        }
      }
      for (let k = 1; k < node.items.length; k++) {
        const prefix: RegexAstNode = { kind: 'seq', items: node.items.slice(0, k) }
        const suffix: RegexAstNode = { kind: 'seq', items: node.items.slice(k) }
        const prefixFirst = collectFirstRanges(prefix, ignoreCase)
        const suffixFirst = collectFirstRanges(suffix, ignoreCase)
        if (isNullable(prefix) && rangesOverlap(prefixFirst, suffixFirst)) {
          return true
        }
        // Reject nullable suffixes overlapping the loop head (e.g. `(aa?)+`).
        if (isNullable(suffix) && rangesOverlap(collectLastRanges(prefix, ignoreCase), suffixFirst)) {
          return true
        }
        if (isNullable(suffix) && rangesOverlap(prefixFirst, suffixFirst)) {
          return true
        }
      }
      return false
    }
  }
}

function validateAstSafety(node: RegexAstNode, ignoreCase: boolean): void {
  switch (node.kind) {
    case 'empty':
    case 'anchor':
    case 'charset':
      return
    case 'alt':
      for (const branch of node.branches) {
        validateAstSafety(branch, ignoreCase)
      }
      return
    case 'seq': {
      for (const item of node.items) {
        validateAstSafety(item, ignoreCase)
      }
      // Reject adjacent overlapping repeatable structures such as `a*a*a*b` or `[a-z]*\w*`.
      for (let i = 0; i < node.items.length; i++) {
        const left = node.items[i]
        if (!isRepeatableNode(left)) continue
        const leftRanges = collectAllRanges(left, ignoreCase)
        for (let j = i + 1; j < node.items.length; j++) {
          const right = node.items[j]
          if (right.kind === 'empty') continue
          if (isRepeatableNode(right)) {
            const rightRanges = collectAllRanges(right, ignoreCase)
            if (
              rangesOverlap(leftRanges, rightRanges) ||
              isRangeSubset(leftRanges, rightRanges) ||
              isRangeSubset(rightRanges, leftRanges)
            ) {
              throw new SafeRegexError(
                'overlapping_adjacent_quantifiers',
                '禁止相邻且字符集重叠的重复结构（防 ReDoS）。'
              )
            }
          }
          if (!isNullable(right)) break
        }
      }
      return
    }
    case 'repeat': {
      const unboundedOrMulti = node.max === null || node.max > 1
      if (unboundedOrMulti) {
        if (isNullable(node.child)) {
          throw new SafeRegexError(
            'nullable_quantifier',
            '禁止量词包裹可空子表达式（防 ReDoS）。'
          )
        }
        if (containsRepeatable(node.child)) {
          throw new SafeRegexError(
            'nested_quantifier',
            '禁止嵌套重复量词（星高大于 1，防 ReDoS）。'
          )
        }
        if (hasNestedOverlappingAlt(node.child, ignoreCase)) {
          throw new SafeRegexError(
            'overlapping_alternation',
            '禁止重复包裹首字符集重叠的交替分支（防 ReDoS）。'
          )
        }
        if (hasAmbiguousRepeatSequence(node.child, ignoreCase)) {
          throw new SafeRegexError(
            'ambiguous_repetition',
            '禁止存在歧义重叠的重复序列（防 ReDoS）。'
          )
        }
      }
      validateAstSafety(node.child, ignoreCase)
    }
  }
}

type Frag = {
  start: number
  outs: Array<() => number>
  outSetters: Array<(target: number) => void>
}

class NfaBuilder {
  readonly states: NfaState[] = []

  private addState(state: NfaState): number {
    if (this.states.length >= MAX_NFA_STATES) {
      throw new SafeRegexError(
        'nfa_state_limit',
        `编译后的自动机状态数超过上限 ${MAX_NFA_STATES}。`
      )
    }
    const id = this.states.length
    this.states.push(state)
    return id
  }

  compile(root: RegexAstNode): { startState: number; states: NfaState[] } {
    const matchId = this.addState({ kind: 'match' })
    const frag = this.build(root)
    for (const patch of frag.outSetters) patch(matchId)
    // Add an unanchored prefix `[\s\S]*?` loop so match searches anywhere in input while anchors still work.
    const anyConsume = this.addState({
      kind: 'consume',
      matcher: { ranges: [{ start: 0, end: MAX_UNICODE_CODE_POINT }], negated: false, dot: false },
      out: -1
    })
    const prefixSplit = this.addState({ kind: 'split', out1: frag.start, out2: anyConsume })
    const consumeState = this.states[anyConsume]
    if (consumeState.kind === 'consume') {
      consumeState.out = prefixSplit
    }
    return { startState: prefixSplit, states: this.states }
  }

  private build(node: RegexAstNode): Frag {
    switch (node.kind) {
      case 'empty': {
        const id = this.addState({ kind: 'jump', out: -1 })
        return {
          start: id,
          outs: [() => id],
          outSetters: [
            (target) => {
              const s = this.states[id]
              if (s.kind === 'jump') s.out = target
            }
          ]
        }
      }
      case 'anchor': {
        const id = this.addState({ kind: 'anchor', anchor: node.anchor, out: -1 })
        return {
          start: id,
          outs: [() => id],
          outSetters: [
            (target) => {
              const s = this.states[id]
              if (s.kind === 'anchor') s.out = target
            }
          ]
        }
      }
      case 'charset': {
        const id = this.addState({ kind: 'consume', matcher: node.matcher, out: -1 })
        return {
          start: id,
          outs: [() => id],
          outSetters: [
            (target) => {
              const s = this.states[id]
              if (s.kind === 'consume') s.out = target
            }
          ]
        }
      }
      case 'seq': {
        let acc = this.build(node.items[0])
        for (let i = 1; i < node.items.length; i++) {
          const next = this.build(node.items[i])
          for (const patch of acc.outSetters) patch(next.start)
          acc = {
            start: acc.start,
            outs: next.outs,
            outSetters: next.outSetters
          }
        }
        return acc
      }
      case 'alt': {
        const built = node.branches.map((b) => this.build(b))
        let acc = built[built.length - 1]
        for (let i = built.length - 2; i >= 0; i--) {
          const left = built[i]
          const splitId = this.addState({ kind: 'split', out1: left.start, out2: acc.start })
          acc = {
            start: splitId,
            outs: [...left.outs, ...acc.outs],
            outSetters: [...left.outSetters, ...acc.outSetters]
          }
        }
        return acc
      }
      case 'repeat': {
        const parts: Frag[] = []
        for (let i = 0; i < node.min; i++) {
          parts.push(this.build(node.child))
        }
        if (node.max === null) {
          const body = this.build(node.child)
          const splitId = this.addState({ kind: 'split', out1: body.start, out2: -1 })
          for (const patch of body.outSetters) patch(splitId)
          parts.push({
            start: splitId,
            outs: [() => splitId],
            outSetters: [
              (target) => {
                const s = this.states[splitId]
                if (s.kind === 'split') s.out2 = target
              }
            ]
          })
        } else {
          const optionalCount = node.max - node.min
          for (let i = 0; i < optionalCount; i++) {
            const body = this.build(node.child)
            const splitId = this.addState({ kind: 'split', out1: body.start, out2: -1 })
            parts.push({
              start: splitId,
              outs: [...body.outs, () => splitId],
              outSetters: [
                ...body.outSetters,
                (target) => {
                  const s = this.states[splitId]
                  if (s.kind === 'split') s.out2 = target
                }
              ]
            })
          }
        }
        if (parts.length === 0) {
          return this.build({ kind: 'empty' })
        }
        let acc = parts[0]
        for (let i = 1; i < parts.length; i++) {
          const next = parts[i]
          for (const patch of acc.outSetters) patch(next.start)
          acc = {
            start: acc.start,
            outs: next.outs,
            outSetters: next.outSetters
          }
        }
        return acc
      }
    }
  }
}

export function compileSafeRegex(pattern: string, rawFlags?: string): RegexValidation {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, code: 'empty_pattern', message: '正则表达式不能为空。' }
  }
  if (pattern.length > MAX_REGEX_LENGTH) {
    return {
      ok: false,
      code: 'pattern_too_long',
      message: `正则表达式长度不能超过 ${MAX_REGEX_LENGTH} 字符。`
    }
  }

  try {
    const { flags, ignoreCase, unicode } = normalizeFlags(rawFlags)
    const parser = new RegexParser(pattern, unicode)
    const ast = parser.parse()
    validateAstSafety(ast, ignoreCase)
    const builder = new NfaBuilder()
    const { startState, states } = builder.compile(ast)
    return {
      ok: true,
      plan: {
        pattern,
        flags,
        ignoreCase,
        unicode,
        startState,
        states
      }
    }
  } catch (err) {
    if (err instanceof SafeRegexError) {
      return { ok: false, code: err.code, message: err.message }
    }
    return {
      ok: false,
      code: 'invalid_syntax',
      message: err instanceof Error ? err.message : '正则表达式语法无效。'
    }
  }
}

function chargeStep(budget: MatchBudget, count = 1): boolean {
  budget.stepsUsed += count
  if (budget.stepsUsed > budget.maxSteps) return false
  if (budget.stepsUsed % TIME_CHECK_INTERVAL === 0 || count >= TIME_CHECK_INTERVAL) {
    const nowFn = budget.now ?? Date.now
    if (nowFn() >= budget.deadlineMs) return false
  }
  return true
}

function addClosure(
  states: readonly NfaState[],
  seedList: readonly number[],
  target: number[],
  visited: Uint32Array,
  gen: number,
  atStart: boolean,
  atEnd: boolean,
  budget: MatchBudget
): 'ok' | 'matched' | 'budget_exceeded' {
  const stack: number[] = []
  for (let i = seedList.length - 1; i >= 0; i--) {
    stack.push(seedList[i])
  }
  while (stack.length > 0) {
    if (!chargeStep(budget, 1)) return 'budget_exceeded'
    const id = stack.pop()!
    if (visited[id] === gen) continue
    visited[id] = gen
    const state = states[id]
    if (state.kind === 'match') {
      return 'matched'
    }
    if (state.kind === 'jump') {
      stack.push(state.out)
      continue
    }
    if (state.kind === 'split') {
      stack.push(state.out2, state.out1)
      continue
    }
    if (state.kind === 'anchor') {
      if ((state.anchor === 'start' && atStart) || (state.anchor === 'end' && atEnd)) {
        stack.push(state.out)
      } else if (state.anchor === 'end' && !atEnd) {
        // Keep end-anchor states alive until finish() confirms end of input.
        target.push(id)
      }
      continue
    }
    target.push(id)
  }
  return 'ok'
}

export type SafeRegexStreamMatcher = {
  feed(chunk: string): RegexMatchResult
  finish(): RegexMatchResult
}

/**
 * Create a streaming Thompson NFA matcher that preserves state across chunk boundaries
 * and strictly enforces step and wall-clock budgets.
 */
export function createSafeRegexMatcher(
  plan: SafeRegexPlan,
  budget: MatchBudget
): SafeRegexStreamMatcher {
  const stateCount = plan.states.length
  const visited = new Uint32Array(stateCount)
  let gen = 1
  let current: number[] = []
  let initialized = false
  let done: RegexMatchResult | null = null
  let pendingHighSurrogate = ''

  const nextGen = (): number => {
    gen += 1
    if (gen === 0xffffffff) {
      visited.fill(0)
      gen = 1
    }
    return gen
  }

  const ensureStart = (): RegexMatchResult | null => {
    if (initialized) return null
    initialized = true
    const closure = addClosure(
      plan.states,
      [plan.startState],
      current,
      visited,
      nextGen(),
      true,
      false,
      budget
    )
    if (closure === 'matched') {
      done = 'matched'
      return 'matched'
    }
    if (closure === 'budget_exceeded') {
      done = 'budget_exceeded'
      return 'budget_exceeded'
    }
    return null
  }

  const stepCodePoint = (cp: number): RegexMatchResult | null => {
    const nextSeeds: number[] = []
    for (let i = 0; i < current.length; i++) {
      if (!chargeStep(budget, 1)) {
        done = 'budget_exceeded'
        return 'budget_exceeded'
      }
      const state = plan.states[current[i]]
      if (state.kind === 'consume' && matchesCodePoint(state.matcher, cp, plan.ignoreCase)) {
        nextSeeds.push(state.out)
      }
    }
    current = []
    if (nextSeeds.length === 0) return null
    const closure = addClosure(
      plan.states,
      nextSeeds,
      current,
      visited,
      nextGen(),
      false,
      false,
      budget
    )
    if (closure === 'matched') {
      done = 'matched'
      return 'matched'
    }
    if (closure === 'budget_exceeded') {
      done = 'budget_exceeded'
      return 'budget_exceeded'
    }
    return null
  }

  return {
    feed(chunk: string): RegexMatchResult {
      if (done !== null) return done
      const nowFn = budget.now ?? Date.now
      if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
        done = 'budget_exceeded'
        return 'budget_exceeded'
      }
      if (chunk.length === 0) return 'not_matched'

      const initRes = ensureStart()
      if (initRes !== null) return initRes

      const text = pendingHighSurrogate + chunk
      pendingHighSurrogate = ''
      let idx = 0
      while (idx < text.length) {
        const unit = text.charCodeAt(idx)
        // Hold trailing high surrogate so multi-chunk UTF-16 surrogate pairs stay intact.
        if (unit >= 0xd800 && unit <= 0xdbff && idx + 1 === text.length) {
          pendingHighSurrogate = text[idx]
          break
        }
        const cp = text.codePointAt(idx)!
        const stepRes = stepCodePoint(cp)
        if (stepRes !== null) return stepRes
        idx += cp > 0xffff ? 2 : 1
      }
      return 'not_matched'
    },
    finish(): RegexMatchResult {
      if (done !== null) return done
      const nowFn = budget.now ?? Date.now
      if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
        done = 'budget_exceeded'
        return 'budget_exceeded'
      }
      const hadInput = initialized
      if (!hadInput) {
        const closure = addClosure(
          plan.states,
          [plan.startState],
          current,
          visited,
          nextGen(),
          true,
          true,
          budget
        )
        if (closure === 'matched') {
          done = 'matched'
          return 'matched'
        }
        if (closure === 'budget_exceeded') {
          done = 'budget_exceeded'
          return 'budget_exceeded'
        }
        done = 'not_matched'
        return 'not_matched'
      }

      if (pendingHighSurrogate) {
        const cp = pendingHighSurrogate.codePointAt(0)!
        pendingHighSurrogate = ''
        const stepRes = stepCodePoint(cp)
        if (stepRes !== null) return stepRes
      }

      const endClosure = addClosure(
        plan.states,
        current,
        [],
        visited,
        nextGen(),
        false,
        true,
        budget
      )
      if (endClosure === 'matched') {
        done = 'matched'
        return 'matched'
      }
      if (endClosure === 'budget_exceeded') {
        done = 'budget_exceeded'
        return 'budget_exceeded'
      }
      done = 'not_matched'
      return 'not_matched'
    }
  }
}

export function matchSafeRegex(
  plan: SafeRegexPlan,
  input: string,
  budget: MatchBudget
): RegexMatchResult {
  const matcher = createSafeRegexMatcher(plan, budget)
  const feedRes = matcher.feed(input)
  if (feedRes !== 'not_matched') return feedRes
  return matcher.finish()
}

export function matchSafeRegexChunks(
  plan: SafeRegexPlan,
  chunks: Iterable<string>,
  budget: MatchBudget
): RegexMatchResult {
  const matcher = createSafeRegexMatcher(plan, budget)
  for (const chunk of chunks) {
    const feedRes = matcher.feed(chunk)
    if (feedRes !== 'not_matched') return feedRes
  }
  return matcher.finish()
}
