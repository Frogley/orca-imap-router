import { hasEmptyConditions } from './contracts.ts'
import type { MailPartSummary } from './mail/bodystructure.ts'
import type { MailSummary } from './mail/imap.ts'
import { classifyMimePart, type ParsedMail } from './mail/mime.ts'
import {
  BODY_MATCH_CHUNK_BYTES,
  MAX_ATTACHMENT_NAME_MATCH_BYTES,
  MAX_BODY_MATCH_BYTES,
  MAX_EMAIL_MATCH_STEPS,
  MAX_EMAIL_MATCH_TIME_MS,
  MAX_REGEXES_PER_RULE,
  MAX_SUBJECT_MATCH_BYTES,
  compileSafeRegex,
  createMatchBudget,
  createSafeRegexMatcher,
  matchSafeRegex,
  type MatchBudget,
  type SafeRegexPlan
} from './safe-regex.ts'
import type { MatchCondition, RoutingRule } from './types.ts'

export { hasEmptyConditions }

export type MatchDecision = 'matched' | 'rejected' | 'needs_content' | 'incomplete'

export type RuleCompileError = {
  ruleId: string
  conditionIndex: number
  code: string
  message: string
}

export type CompiledCondition =
  | {
      kind: 'text_contains'
      field: 'subject' | 'body' | 'attachmentName'
      needleLower: string
    }
  | {
      kind: 'text_regex'
      field: 'subject' | 'body' | 'attachmentName'
      plan: SafeRegexPlan
    }
  | {
      kind: 'text_regex_error'
      field: 'subject' | 'body' | 'attachmentName'
      code: string
      message: string
    }
  | {
      kind: 'attachment_extension'
      extensions: ReadonlySet<string>
    }
  | {
      kind: 'has_attachment'
      expected: boolean
    }

export type CompiledRule = {
  rule: RoutingRule
  order: number
  allowedSenders: ReadonlySet<string>
  blockedSenders: ReadonlySet<string>
  folderIdSet: ReadonlySet<string>
  conditions: readonly CompiledCondition[]
  compileErrors: readonly RuleCompileError[]
}

export type CompiledRuleSet = {
  rules: readonly CompiledRule[]
  errors: readonly RuleCompileError[]
}

export type RuleEvaluationResult = {
  decision: MatchDecision
  warnings: string[]
  errorCode?: string
  reason?: string
}

export type RuleFullContent = {
  parsedMail: ParsedMail | null
  bodyTruncated?: boolean
  attachmentsComplete?: boolean
  fetchMode?: 'full' | 'bounded_parts'
  fetchLimitBytes?: number
  warnings?: readonly string[]
}

export type FirstMatchResult =
  | {
      outcome: 'matched'
      rule: RoutingRule
      usedFullContent: boolean
      loadedContent: RuleFullContent | null
      warnings: string[]
    }
  | {
      outcome: 'no_match'
      usedFullContent: boolean
      loadedContent: RuleFullContent | null
      warnings: string[]
    }
  | {
      outcome: 'incomplete'
      rule: RoutingRule
      usedFullContent: boolean
      loadedContent: RuleFullContent | null
      errorCode: string
      reason: string
      warnings: string[]
    }

/** Shared attachment classification reusing the exact MIME parser classifier. */
export function isAttachmentSummaryPart(part: MailPartSummary): boolean {
  return (
    classifyMimePart({
      contentType: part.contentType,
      disposition: part.disposition,
      contentId: part.contentId,
      filename: part.filename
    }) === 'attachment'
  )
}

function selectTopLevelAttachmentSummaryParts(summary: MailSummary): MailPartSummary[] | null {
  if (summary.structureStatus !== 'available') return null
  // Defer to full MIME parsing when nested message/rfc822 parts exist to avoid miscounting inner parts.
  if (summary.parts.some((p) => p.contentType.toLowerCase() === 'message/rfc822')) {
    return null
  }
  return summary.parts.filter(isAttachmentSummaryPart)
}

function normalizeSender(raw: string): string {
  return raw.trim().toLowerCase()
}

function normalizeExtension(raw: string): string {
  return raw.trim().replace(/^\.+/, '').toLowerCase()
}

function extractExtension(filename: string | null): string {
  if (!filename) return ''
  const trimmed = filename.trim()
  const dot = trimmed.lastIndexOf('.')
  if (dot <= 0 || dot === trimmed.length - 1) return ''
  return trimmed.slice(dot + 1).toLowerCase()
}

function sliceToUtf8Bytes(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: input.length > 0 }
  let usedBytes = 0
  let i = 0
  while (i < input.length) {
    const cp = input.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    const byteLen =
      cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (usedBytes + byteLen > maxBytes) {
      return { text: input.slice(0, i), truncated: true }
    }
    usedBytes += byteLen
    i += step
  }
  return { text: input, truncated: false }
}

function* iterUtf8Chunks(
  input: string,
  chunkBytes: number,
  maxTotalBytes: number
): Generator<{ chunk: string; truncated: boolean }> {
  let totalBytes = 0
  let start = 0
  while (start < input.length) {
    let chunkUsed = 0
    let idx = start
    while (idx < input.length) {
      const cp = input.codePointAt(idx)!
      const step = cp > 0xffff ? 2 : 1
      const byteLen = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
      if (totalBytes + byteLen > maxTotalBytes) {
        if (idx > start) {
          yield { chunk: input.slice(start, idx), truncated: true }
        } else {
          yield { chunk: '', truncated: true }
        }
        return
      }
      if (chunkUsed + byteLen > chunkBytes && idx > start) {
        break
      }
      chunkUsed += byteLen
      totalBytes += byteLen
      idx += step
    }
    yield { chunk: input.slice(start, idx), truncated: false }
    start = idx
  }
}

function compileCondition(
  condition: MatchCondition,
  ruleId: string,
  index: number,
  regexFlags: string,
  errors: RuleCompileError[]
): CompiledCondition {
  if (condition.field === 'hasAttachment') {
    return { kind: 'has_attachment', expected: condition.value }
  }
  if (condition.field === 'attachmentExtension') {
    const extensions = new Set(
      condition.values.map(normalizeExtension).filter((v) => v.length > 0)
    )
    return { kind: 'attachment_extension', extensions }
  }
  if (condition.operator === 'contains') {
    return {
      kind: 'text_contains',
      field: condition.field,
      needleLower: condition.value.toLowerCase()
    }
  }
  const compiled = compileSafeRegex(condition.value, regexFlags)
  if (!compiled.ok) {
    const err: RuleCompileError = {
      ruleId,
      conditionIndex: index,
      code: compiled.code,
      message: compiled.message
    }
    errors.push(err)
    return {
      kind: 'text_regex_error',
      field: condition.field,
      code: compiled.code,
      message: compiled.message
    }
  }
  return {
    kind: 'text_regex',
    field: condition.field,
    plan: compiled.plan
  }
}

/**
 * Compile and sort routing rules by O1 semantics:
 * numeric ascending priority (smaller number wins), stable persisted order for ties.
 */
export function compileRules(
  rules: readonly RoutingRule[],
  options?: { regexFlags?: string }
): CompiledRuleSet {
  const regexFlags = options?.regexFlags ?? 'i'
  const allErrors: RuleCompileError[] = []
  const compiled: CompiledRule[] = rules.map((rule, order) => {
    const ruleErrors: RuleCompileError[] = []
    let regexCount = 0
    const conditions: CompiledCondition[] = []
    rule.conditions.forEach((cond, idx) => {
      if (
        (cond.field === 'subject' ||
          cond.field === 'body' ||
          cond.field === 'attachmentName') &&
        cond.operator === 'regex'
      ) {
        regexCount += 1
        if (regexCount > MAX_REGEXES_PER_RULE) {
          const err: RuleCompileError = {
            ruleId: rule.id,
            conditionIndex: idx,
            code: 'regex_count_limit',
            message: `单条规则正则数量超过上限 ${MAX_REGEXES_PER_RULE}。`
          }
          ruleErrors.push(err)
          conditions.push({
            kind: 'text_regex_error',
            field: cond.field,
            code: err.code,
            message: err.message
          })
          return
        }
      }
      conditions.push(compileCondition(cond, rule.id, idx, regexFlags, ruleErrors))
    })
    allErrors.push(...ruleErrors)
    return {
      rule,
      order,
      allowedSenders: new Set(
        rule.allowedSenders.map(normalizeSender).filter((s) => s.length > 0)
      ),
      blockedSenders: new Set(
        rule.blockedSenders.map(normalizeSender).filter((s) => s.length > 0)
      ),
      folderIdSet: new Set(rule.folderIds),
      conditions,
      compileErrors: ruleErrors
    }
  })

  compiled.sort((a, b) => a.rule.priority - b.rule.priority || a.order - b.order)
  return { rules: compiled, errors: allErrors }
}

function checkSenderPreconditions(compiledRule: CompiledRule, fromAddress: string): boolean {
  const sender = normalizeSender(fromAddress)
  // O1: blockedSenders always exclude first; non-empty allowedSenders is a mandatory precondition.
  if (sender && compiledRule.blockedSenders.has(sender)) {
    return false
  }
  if (compiledRule.allowedSenders.size > 0 && (!sender || !compiledRule.allowedSenders.has(sender))) {
    return false
  }
  return true
}

function withActiveMatchClock<T>(
  budget: MatchBudget,
  elapsedRef: { elapsedMs: number; maxTimeMs: number },
  nowFn: () => number,
  run: () => T
): T {
  const segStart = nowFn()
  budget.now = nowFn
  budget.deadlineMs = segStart + Math.max(0, elapsedRef.maxTimeMs - elapsedRef.elapsedMs)
  try {
    return run()
  } finally {
    elapsedRef.elapsedMs += Math.max(0, nowFn() - segStart)
  }
}

function matchSingleTextWithBudget(
  text: string,
  condition: Extract<CompiledCondition, { kind: 'text_contains' | 'text_regex' }>,
  maxBytes: number,
  budget: MatchBudget,
  warnings: string[],
  warningTag: string
): { decision: 'matched' | 'rejected' | 'incomplete'; errorCode?: string; reason?: string } {
  const { text: bounded, truncated } = sliceToUtf8Bytes(text, maxBytes)
  if (truncated) warnings.push(warningTag)

  if (condition.kind === 'text_contains') {
    const hit = bounded.toLowerCase().includes(condition.needleLower)
    if (hit) return { decision: 'matched' }
    if (truncated) {
      return {
        decision: 'incomplete',
        errorCode: 'input_budget_exceeded',
        reason: `Input exceeded ${maxBytes} bytes before matching`
      }
    }
    return { decision: 'rejected' }
  }

  // When input is truncated, NEVER call finish() so `$` end-anchors cannot false-match the cut boundary.
  let res: 'matched' | 'not_matched' | 'budget_exceeded'
  if (truncated) {
    const matcher = createSafeRegexMatcher(condition.plan, budget)
    res = matcher.feed(bounded)
  } else {
    res = matchSafeRegex(condition.plan, bounded, budget)
  }
  if (res === 'budget_exceeded') {
    return {
      decision: 'incomplete',
      errorCode: 'regex_budget_exceeded',
      reason: 'Regex matching exceeded step or time budget'
    }
  }
  if (res === 'matched') return { decision: 'matched' }
  if (truncated) {
    return {
      decision: 'incomplete',
      errorCode: 'input_budget_exceeded',
      reason: `Input exceeded ${maxBytes} bytes before matching`
    }
  }
  return { decision: 'rejected' }
}

function matchBodyWithChunks(
  bodyText: string,
  cachedLower: string | null,
  condition: Extract<CompiledCondition, { kind: 'text_contains' | 'text_regex' }>,
  budget: MatchBudget,
  bodyTruncated: boolean,
  warnings: string[]
): { decision: 'matched' | 'rejected' | 'incomplete'; errorCode?: string; reason?: string } {
  const nowFn = budget.now ?? Date.now
  if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
    return {
      decision: 'incomplete',
      errorCode: 'regex_budget_exceeded',
      reason: 'Per-message match budget exhausted'
    }
  }
  budget.stepsUsed += 1
  if (condition.kind === 'text_contains') {
    if (cachedLower !== null) {
      if (cachedLower.includes(condition.needleLower)) {
        return { decision: 'matched' }
      }
      const truncated = Buffer.byteLength(bodyText, 'utf8') > MAX_BODY_MATCH_BYTES
      if (truncated || bodyTruncated) {
        return {
          decision: 'incomplete',
          errorCode: truncated ? 'body_budget_exceeded' : 'body_truncated',
          reason: truncated
            ? `Body exceeded ${MAX_BODY_MATCH_BYTES} bytes match budget`
            : 'Body was truncated before full rule evaluation'
        }
      }
      return { decision: 'rejected' }
    }
    const { text: bounded, truncated } = sliceToUtf8Bytes(bodyText, MAX_BODY_MATCH_BYTES)
    if (truncated) warnings.push('body_match_budget_truncated')
    if (bounded.toLowerCase().includes(condition.needleLower)) {
      return { decision: 'matched' }
    }
    if (truncated || bodyTruncated) {
      return {
        decision: 'incomplete',
        errorCode: truncated ? 'body_budget_exceeded' : 'body_truncated',
        reason: truncated
          ? `Body exceeded ${MAX_BODY_MATCH_BYTES} bytes match budget`
          : 'Body was truncated before full rule evaluation'
      }
    }
    return { decision: 'rejected' }
  }

  const matcher = createSafeRegexMatcher(condition.plan, budget)
  let truncated = false
  for (const part of iterUtf8Chunks(bodyText, BODY_MATCH_CHUNK_BYTES, MAX_BODY_MATCH_BYTES)) {
    if (part.chunk.length > 0) {
      const res = matcher.feed(part.chunk)
      if (res === 'budget_exceeded') {
        return {
          decision: 'incomplete',
          errorCode: 'regex_budget_exceeded',
          reason: 'Regex matching exceeded step or time budget on body'
        }
      }
      if (res === 'matched') return { decision: 'matched' }
    }
    if (part.truncated) {
      truncated = true
      warnings.push('body_match_budget_truncated')
      break
    }
  }
  // Never confirm end-of-input anchors (`$`) when body text was truncated.
  if (truncated || bodyTruncated) {
    return {
      decision: 'incomplete',
      errorCode: truncated ? 'body_budget_exceeded' : 'body_truncated',
      reason: truncated
        ? `Body exceeded ${MAX_BODY_MATCH_BYTES} bytes match budget`
        : 'Body was truncated before full rule evaluation'
    }
  }
  const finishRes = matcher.finish()
  if (finishRes === 'budget_exceeded') {
    return {
      decision: 'incomplete',
      errorCode: 'regex_budget_exceeded',
      reason: 'Regex matching exceeded step or time budget on body'
    }
  }
  if (finishRes === 'matched') return { decision: 'matched' }
  return { decision: 'rejected' }
}

function combineDecisions(
  matchMode: 'all' | 'any',
  decisions: readonly MatchDecision[]
): MatchDecision {
  if (decisions.length === 0) return 'matched'
  if (matchMode === 'all') {
    if (decisions.includes('rejected')) return 'rejected'
    if (decisions.includes('incomplete')) return 'incomplete'
    if (decisions.includes('needs_content')) return 'needs_content'
    return 'matched'
  }
  if (decisions.includes('matched')) return 'matched'
  if (decisions.includes('incomplete')) return 'incomplete'
  if (decisions.includes('needs_content')) return 'needs_content'
  return 'rejected'
}

/** Stage 1 evaluation using only MailSummary (header + BODYSTRUCTURE). */
export function evaluateSummary(
  compiledRule: CompiledRule,
  summary: MailSummary,
  budget: MatchBudget = createMatchBudget()
): RuleEvaluationResult {
  const warnings: string[] = []
  const nowFn = budget.now ?? Date.now
  if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
    return {
      decision: 'incomplete',
      warnings,
      errorCode: 'regex_budget_exceeded',
      reason: 'Per-message match budget exhausted'
    }
  }
  const hasSenderFilters =
    compiledRule.blockedSenders.size > 0 || compiledRule.allowedSenders.size > 0
  // R01: Missing summary headers must NEVER bypass sender blacklist/whitelist as empty address.
  if (summary.headersPresent === false && hasSenderFilters) {
    return { decision: 'needs_content', warnings }
  }
  if (!checkSenderPreconditions(compiledRule, summary.fromAddress)) {
    return { decision: 'rejected', warnings }
  }
  if (compiledRule.conditions.length === 0) {
    return { decision: 'matched', warnings }
  }

  const attachmentParts = selectTopLevelAttachmentSummaryParts(summary)

  const decisions: MatchDecision[] = []
  let firstIncomplete: { errorCode: string; reason: string } | null = null

  for (const condition of compiledRule.conditions) {
    if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
      decisions.push('incomplete')
      firstIncomplete ??= {
        errorCode: 'regex_budget_exceeded',
        reason: 'Per-message match budget exhausted'
      }
      break
    }
    if (condition.kind === 'text_regex_error') {
      decisions.push('incomplete')
      firstIncomplete ??= { errorCode: condition.code, reason: condition.message }
      continue
    }

    if (condition.kind === 'has_attachment') {
      if (attachmentParts === null) {
        decisions.push('needs_content')
      } else {
        const hasAny = attachmentParts.length > 0
        decisions.push(hasAny === condition.expected ? 'matched' : 'rejected')
      }
      continue
    }

    if (condition.kind === 'attachment_extension') {
      if (attachmentParts === null) {
        decisions.push('needs_content')
      } else {
        const hit = attachmentParts.some((part) => {
          const ext = extractExtension(part.filename)
          return ext.length > 0 && condition.extensions.has(ext)
        })
        decisions.push(hit ? 'matched' : 'rejected')
      }
      continue
    }

    if (condition.field === 'body') {
      decisions.push('needs_content')
      continue
    }

    if (condition.field === 'subject') {
      if (summary.headersPresent === false) {
        decisions.push('needs_content')
        continue
      }
      budget.stepsUsed += 1
      const res = matchSingleTextWithBudget(
        summary.subject,
        condition,
        MAX_SUBJECT_MATCH_BYTES,
        budget,
        warnings,
        'subject_match_budget_truncated'
      )
      decisions.push(res.decision)
      if (res.decision === 'incomplete' && !firstIncomplete) {
        firstIncomplete = {
          errorCode: res.errorCode ?? 'match_incomplete',
          reason: res.reason ?? 'Subject match incomplete'
        }
      }
      continue
    }

    // attachmentName
    if (attachmentParts === null) {
      decisions.push('needs_content')
      continue
    }
    let anyMatched = false
    let anyIncomplete: { errorCode: string; reason: string } | null = null
    for (const part of attachmentParts) {
      if (!part.filename) continue
      const res = matchSingleTextWithBudget(
        part.filename,
        condition,
        MAX_ATTACHMENT_NAME_MATCH_BYTES,
        budget,
        warnings,
        'attachment_name_match_budget_truncated'
      )
      if (res.decision === 'matched') {
        anyMatched = true
        break
      }
      if (res.decision === 'incomplete' && !anyIncomplete) {
        anyIncomplete = {
          errorCode: res.errorCode ?? 'match_incomplete',
          reason: res.reason ?? 'Attachment name match incomplete'
        }
      }
    }
    if (anyMatched) {
      decisions.push('matched')
    } else if (anyIncomplete) {
      decisions.push('incomplete')
      firstIncomplete ??= anyIncomplete
    } else {
      decisions.push('rejected')
    }
  }

  const combined = combineDecisions(compiledRule.rule.matchMode, decisions)
  if (combined === 'incomplete') {
    return {
      decision: 'incomplete',
      warnings,
      errorCode: firstIncomplete?.errorCode ?? 'match_incomplete',
      reason: firstIncomplete?.reason ?? 'Rule could not be completely evaluated from summary'
    }
  }
  return { decision: combined, warnings }
}

/** Stage 2 evaluation using MailSummary plus fetched full/bounded content. */
export function evaluateFull(
  compiledRule: CompiledRule,
  summary: MailSummary,
  content: RuleFullContent,
  budget: MatchBudget = createMatchBudget(),
  cachedBodyLower?: string | null
): RuleEvaluationResult {
  const warnings: string[] = [...(content.warnings ?? [])]
  const nowFn = budget.now ?? Date.now
  if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
    return {
      decision: 'incomplete',
      warnings,
      errorCode: 'regex_budget_exceeded',
      reason: 'Per-message match budget exhausted'
    }
  }
  if (!content.parsedMail) {
    return {
      decision: 'incomplete',
      warnings,
      errorCode: 'content_unavailable',
      reason: 'Message content could not be loaded for rule evaluation'
    }
  }
  const parsed = content.parsedMail
  // R01: Always re-verify sender preconditions against full MIME header when available.
  const effectiveSender = parsed.header.fromAddress || summary.fromAddress
  if (!checkSenderPreconditions(compiledRule, effectiveSender)) {
    return { decision: 'rejected', warnings }
  }
  if (compiledRule.conditions.length === 0) {
    return { decision: 'matched', warnings }
  }

  const bodyTruncated = Boolean(content.bodyTruncated)
  const attachmentsKnown =
    content.attachmentsComplete !== undefined
      ? content.attachmentsComplete
      : summary.structureStatus === 'available' || parsed.complete

  const attachmentLimitHit = parsed.warnings.some((w) => w.startsWith('attachment_limit_exceeded'))
  const fallbackSummaryAttachments = selectTopLevelAttachmentSummaryParts(summary)

  const decisions: MatchDecision[] = []
  let firstIncomplete: { errorCode: string; reason: string } | null = null

  let sharedBodyLower: string | null = cachedBodyLower ?? null
  const ensureBodyLower = (): string => {
    if (sharedBodyLower !== null) return sharedBodyLower
    const sliced = sliceToUtf8Bytes(parsed.searchableText, MAX_BODY_MATCH_BYTES)
    if (sliced.truncated && !warnings.includes('body_match_budget_truncated')) {
      warnings.push('body_match_budget_truncated')
    }
    sharedBodyLower = sliced.text.toLowerCase()
    return sharedBodyLower
  }

  for (const condition of compiledRule.conditions) {
    if (nowFn() >= budget.deadlineMs || budget.stepsUsed >= budget.maxSteps) {
      decisions.push('incomplete')
      firstIncomplete ??= {
        errorCode: 'regex_budget_exceeded',
        reason: 'Per-message match budget exhausted'
      }
      break
    }
    if (condition.kind === 'text_regex_error') {
      decisions.push('incomplete')
      firstIncomplete ??= { errorCode: condition.code, reason: condition.message }
      continue
    }

    if ((condition.kind === 'text_contains' || condition.kind === 'text_regex') && condition.field === 'subject') {
      budget.stepsUsed += 1
      const res = matchSingleTextWithBudget(
        parsed.header.subject || summary.subject,
        condition,
        MAX_SUBJECT_MATCH_BYTES,
        budget,
        warnings,
        'subject_match_budget_truncated'
      )
      decisions.push(res.decision)
      if (res.decision === 'incomplete' && !firstIncomplete) {
        firstIncomplete = {
          errorCode: res.errorCode ?? 'match_incomplete',
          reason: res.reason ?? 'Subject match incomplete'
        }
      }
      continue
    }

    if (condition.kind === 'has_attachment') {
      if (!attachmentsKnown && fallbackSummaryAttachments === null) {
        decisions.push('incomplete')
        firstIncomplete ??= {
          errorCode: 'attachments_unknown',
          reason: 'Attachment structure is unavailable for truncated message'
        }
      } else {
        const hasAny =
          parsed.attachments.length > 0 ||
          (fallbackSummaryAttachments !== null && fallbackSummaryAttachments.length > 0)
        if (hasAny === condition.expected) {
          decisions.push('matched')
        } else if (!attachmentsKnown && condition.expected === true) {
          decisions.push('incomplete')
          firstIncomplete ??= {
            errorCode: 'attachments_unknown',
            reason: 'Attachments were not completely inspected'
          }
        } else {
          decisions.push('rejected')
        }
      }
      continue
    }

    if (condition.kind === 'attachment_extension') {
      const candidateNames: string[] = [
        ...parsed.attachments.map((a) => a.originalFilename ?? a.safeFilename),
        ...(fallbackSummaryAttachments ?? [])
          .map((p) => p.filename)
          .filter((name): name is string => Boolean(name))
      ]
      const hit = candidateNames.some((name) => {
        const ext = extractExtension(name)
        return ext.length > 0 && condition.extensions.has(ext)
      })
      if (hit) {
        decisions.push('matched')
      } else if ((!attachmentsKnown && fallbackSummaryAttachments === null) || attachmentLimitHit) {
        decisions.push('incomplete')
        firstIncomplete ??= {
          errorCode: 'attachments_incomplete',
          reason: 'Attachment list is incomplete; cannot confirm extension mismatch'
        }
      } else {
        decisions.push('rejected')
      }
      continue
    }

    if (condition.field === 'body') {
      const res = matchBodyWithChunks(
        parsed.searchableText,
        condition.kind === 'text_contains' ? ensureBodyLower() : null,
        condition,
        budget,
        bodyTruncated,
        warnings
      )
      decisions.push(res.decision)
      if (res.decision === 'incomplete' && !firstIncomplete) {
        firstIncomplete = {
          errorCode: res.errorCode ?? 'match_incomplete',
          reason: res.reason ?? 'Body match incomplete'
        }
      }
      continue
    }

    // attachmentName
    const candidateNames = [
      ...parsed.attachments
        .map((a) => a.originalFilename ?? '')
        .filter((name) => name.length > 0),
      ...(fallbackSummaryAttachments ?? [])
        .map((p) => p.filename ?? '')
        .filter((name) => name.length > 0)
    ]
    let anyMatched = false
    let anyIncomplete: { errorCode: string; reason: string } | null = null
    for (const name of candidateNames) {
      const res = matchSingleTextWithBudget(
        name,
        condition,
        MAX_ATTACHMENT_NAME_MATCH_BYTES,
        budget,
        warnings,
        'attachment_name_match_budget_truncated'
      )
      if (res.decision === 'matched') {
        anyMatched = true
        break
      }
      if (res.decision === 'incomplete' && !anyIncomplete) {
        anyIncomplete = {
          errorCode: res.errorCode ?? 'match_incomplete',
          reason: res.reason ?? 'Attachment name match incomplete'
        }
      }
    }
    if (anyMatched) {
      decisions.push('matched')
    } else if (anyIncomplete) {
      decisions.push('incomplete')
      firstIncomplete ??= anyIncomplete
    } else if ((!attachmentsKnown && fallbackSummaryAttachments === null) || attachmentLimitHit) {
      decisions.push('incomplete')
      firstIncomplete ??= {
        errorCode: 'attachments_incomplete',
        reason: 'Attachment list is incomplete; cannot confirm filename mismatch'
      }
    } else {
      decisions.push('rejected')
    }
  }

  const combined = combineDecisions(compiledRule.rule.matchMode, decisions)
  if (combined === 'incomplete') {
    return {
      decision: 'incomplete',
      warnings,
      errorCode: firstIncomplete?.errorCode ?? 'match_incomplete',
      reason: firstIncomplete?.reason ?? 'Rule could not be completely evaluated from message content'
    }
  }
  return { decision: combined, warnings }
}

/**
 * Evaluate all enabled rules for `(accountId, folderId)` with strict exclusive priority.
 * A higher-priority rule returning `needs_content` or `incomplete` blocks lower-priority rules
 * from preempting it. Full content is fetched at most once and returned for archive reuse.
 */
export async function matchFirstRule(input: {
  compiled: CompiledRuleSet
  accountId: string
  folderId: string
  summary: MailSummary
  loadFullContent?: (
    rule: RoutingRule,
    existing: RuleFullContent | null
  ) => Promise<RuleFullContent | null>
  budget?: MatchBudget
  now?: () => number
}): Promise<FirstMatchResult> {
  const nowFn = input.now ?? input.budget?.now ?? Date.now
  const budget =
    input.budget ??
    createMatchBudget({
      maxSteps: MAX_EMAIL_MATCH_STEPS,
      deadlineMs: nowFn() + MAX_EMAIL_MATCH_TIME_MS,
      now: nowFn
    })
  // Track only active matching time so async IMAP fetch latency never trips regex_budget_exceeded.
  const elapsedRef = {
    elapsedMs: 0,
    maxTimeMs: Math.max(0, budget.deadlineMs - nowFn())
  }
  const warnings: string[] = []
  let usedFullContent = false
  let loadedContent: RuleFullContent | null = null
  let cachedBodyLower: string | null = null
  let cachedBodySourceRef: string | null = null

  const getSharedBodyLower = (content: RuleFullContent): string | null => {
    const raw = content.parsedMail?.searchableText ?? null
    if (raw === null) return null
    if (cachedBodySourceRef === raw && cachedBodyLower !== null) return cachedBodyLower
    const sliced = sliceToUtf8Bytes(raw, MAX_BODY_MATCH_BYTES)
    if (sliced.truncated && !warnings.includes('body_match_budget_truncated')) {
      warnings.push('body_match_budget_truncated')
    }
    cachedBodySourceRef = raw
    cachedBodyLower = sliced.text.toLowerCase()
    return cachedBodyLower
  }

  const candidates = input.compiled.rules.filter((item) => {
    if (!item.rule.enabled) return false
    if (item.rule.accountId !== input.accountId) return false
    if (item.folderIdSet.size > 0 && !item.folderIdSet.has(input.folderId)) return false
    return true
  })

  for (const candidate of candidates) {
    if (elapsedRef.elapsedMs >= elapsedRef.maxTimeMs || budget.stepsUsed >= budget.maxSteps) {
      return {
        outcome: 'incomplete',
        rule: candidate.rule,
        usedFullContent,
        loadedContent,
        errorCode: 'regex_budget_exceeded',
        reason: 'Per-message match budget exhausted',
        warnings
      }
    }
    const stage1 = withActiveMatchClock(budget, elapsedRef, nowFn, () =>
      evaluateSummary(candidate, input.summary, budget)
    )
    warnings.push(...stage1.warnings)
    if (stage1.decision === 'rejected') continue
    if (stage1.decision === 'matched') {
      return {
        outcome: 'matched',
        rule: candidate.rule,
        usedFullContent,
        loadedContent,
        warnings
      }
    }
    if (stage1.decision === 'incomplete') {
      return {
        outcome: 'incomplete',
        rule: candidate.rule,
        usedFullContent,
        loadedContent,
        errorCode: stage1.errorCode ?? 'match_incomplete',
        reason: stage1.reason ?? 'Summary evaluation incomplete',
        warnings
      }
    }

    // Fetch content on demand; allow upgrading a prior bounded_parts cache when a later rule permits larger full fetch.
    const needsLoadOrUpgrade = !usedFullContent || loadedContent?.fetchMode === 'bounded_parts'
    if (needsLoadOrUpgrade) {
      if (!input.loadFullContent) {
        if (!usedFullContent) {
          return {
            outcome: 'incomplete',
            rule: candidate.rule,
            usedFullContent: true,
            loadedContent,
            errorCode: 'content_loader_missing',
            reason: 'Full content is required to evaluate higher-priority rule',
            warnings
          }
        }
      } else {
        try {
          const nextContent = await input.loadFullContent(candidate.rule, loadedContent)
          usedFullContent = true
          if (nextContent !== loadedContent) {
            loadedContent = nextContent
            cachedBodyLower = null
            cachedBodySourceRef = null
          }
        } catch (err) {
          return {
            outcome: 'incomplete',
            rule: candidate.rule,
            usedFullContent: true,
            loadedContent: null,
            errorCode: 'content_load_failed',
            reason: err instanceof Error ? err.message : String(err),
            warnings
          }
        }
      }
    }

    if (!loadedContent || !loadedContent.parsedMail) {
      return {
        outcome: 'incomplete',
        rule: candidate.rule,
        usedFullContent,
        loadedContent,
        errorCode: 'content_unavailable',
        reason: 'Message content unavailable; refusing lower-priority fallback',
        warnings
      }
    }

    const bodyLower = getSharedBodyLower(loadedContent)
    const stage2 = withActiveMatchClock(budget, elapsedRef, nowFn, () =>
      evaluateFull(candidate, input.summary, loadedContent!, budget, bodyLower)
    )
    warnings.push(...stage2.warnings)
    if (stage2.decision === 'rejected') continue
    if (stage2.decision === 'matched') {
      return {
        outcome: 'matched',
        rule: candidate.rule,
        usedFullContent,
        loadedContent,
        warnings
      }
    }
    return {
      outcome: 'incomplete',
      rule: candidate.rule,
      usedFullContent,
      loadedContent,
      errorCode: stage2.errorCode ?? 'match_incomplete',
      reason: stage2.reason ?? 'Full content evaluation incomplete',
      warnings
    }
  }

  return {
    outcome: 'no_match',
    usedFullContent,
    loadedContent,
    warnings
  }
}
