import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  isAbsoluteDirectoryPath,
  isSafeRelativePath,
  serializeMailMetaV1,
  validateArchiveProfileAbsolute,
  validateMailMetaV1
} from './contracts.ts'
import { extractMailLinks } from './links.ts'
import { deduplicateFilename, sanitizeFilename, type MailBinaryPart, type MailHeader, type ParsedMail } from './mail/mime.ts'
import {
  ARCHIVE_SCHEMA_VERSION,
  type ArchiveProfile,
  type MailMetaAttachment,
  type MailMetaInlinePart,
  type MailMetaLink,
  type MailMetaV1
} from './types.ts'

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

export type ArchiveErrorCode =
  | 'invalid_profile'
  | 'path_escape'
  | 'symlink_escape'
  | 'archive_exists_conflict'
  | 'archive_corrupt'
  | 'io_failed'

export class ArchiveError extends Error {
  readonly code: ArchiveErrorCode

  constructor(code: ArchiveErrorCode, message: string) {
    super(message)
    this.name = 'ArchiveError'
    this.code = code
  }
}

export type ArchiveSourceIdentity = {
  accountId: string
  folderId: string
  folder: string
  uidValidity: number
  uid: number
}

export type ArchiveFsHooks = {
  beforeWriteBody?: (filePath: string) => Promise<void>
  beforeWriteAttachment?: (filePath: string, index: number) => Promise<void>
  beforeWriteMeta?: (metaPath: string) => Promise<void>
  beforeRename?: (tmpDir: string, finalDir: string) => Promise<void>
  afterRename?: (finalDir: string) => Promise<void>
}

export type ArchiveMessageInput = {
  profile: ArchiveProfile
  source: ArchiveSourceIdentity
  matchedRuleId: string
  parsedMail?: ParsedMail | null
  header?: MailHeader
  plainText?: string | null
  html?: string | null
  internalDate?: string | null
  truncated?: boolean
  truncationReason?: string | null
  warnings?: readonly string[]
  now?: () => Date
  hooks?: ArchiveFsHooks
}

export type ArchiveMessageResult = {
  archiveId: string
  archiveDir: string
  metaPath: string
  meta: MailMetaV1
  reused: boolean
}

export function computeArchiveId(
  source: Pick<ArchiveSourceIdentity, 'accountId' | 'folderId' | 'uidValidity' | 'uid'>
): string {
  const canonical = JSON.stringify([
    source.accountId,
    source.folderId,
    source.uidValidity,
    source.uid
  ])
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function computeShortId(archiveId: string): string {
  return archiveId.slice(0, 8).toLowerCase()
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function parseIsoDateOrNull(raw: string | null | undefined): { iso: string | null; invalid: boolean } {
  if (!raw || !raw.trim()) return { iso: null, invalid: false }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return { iso: null, invalid: true }
  return { iso: new Date(ms).toISOString(), invalid: false }
}

function sanitizeSegment(raw: string, fallback: string, maxLen = 60): string {
  const cleaned = sanitizeFilename(raw, fallback).slice(0, maxLen).replace(/[. ]+$/g, '').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  const firstToken = cleaned.split('.', 1)[0]?.trim().toLowerCase() ?? ''
  if (WINDOWS_RESERVED_NAMES.has(firstToken)) return `_${cleaned}`
  return cleaned
}

function isSafeSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false
  if (/[\x00-\x1f\x7f<>:"|?*\\/]/.test(segment)) return false
  if (/[. ]$/.test(segment)) return false
  const firstToken = segment.split('.', 1)[0]?.trim().toLowerCase() ?? ''
  if (WINDOWS_RESERVED_NAMES.has(firstToken)) return false
  return true
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function renderSubdirectory(
  template: string,
  ctx: { date: Date; subject: string; archiveId: string }
): string {
  const year = String(ctx.date.getUTCFullYear()).padStart(4, '0')
  const month = pad2(ctx.date.getUTCMonth() + 1)
  const day = pad2(ctx.date.getUTCDate())
  const hour = pad2(ctx.date.getUTCHours())
  const minute = pad2(ctx.date.getUTCMinutes())
  const second = pad2(ctx.date.getUTCSeconds())
  const safeSubject = sanitizeSegment(ctx.subject, 'no-subject', 60)
  const safeArchiveId = ctx.archiveId.replace(/[^0-9a-f]/gi, '').toLowerCase() || 'archive'
  const shortId = computeShortId(safeArchiveId)

  const replacements = new Map<string, string>([
    ['YYYY', year],
    ['MM', month],
    ['DD', day],
    ['year', year],
    ['month', month],
    ['date', `${year}-${month}-${day}`],
    ['YYYY-MM', `${year}-${month}`],
    ['YYYYMMDD_HHMMSS', `${year}${month}${day}_${hour}${minute}${second}`],
    ['subject', safeSubject],
    ['shortId', shortId],
    ['archiveId', safeArchiveId]
  ])

  const rendered = template.replace(/\{([^}]*)\}/g, (full, token: string) => {
    const val = replacements.get(token)
    if (val === undefined) {
      throw new ArchiveError('invalid_profile', `Unsupported template token "${full}"`)
    }
    return val
  })

  if (!isSafeRelativePath(rendered)) {
    throw new ArchiveError('path_escape', 'Rendered archive subdirectory is not a safe relative path')
  }
  const segments = rendered.split('/')
  for (const seg of segments) {
    if (!isSafeSegment(seg)) {
      throw new ArchiveError('path_escape', `Unsafe path segment "${seg}" in rendered subdirectory`)
    }
  }
  return rendered
}

function isWithinDirectory(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function ensureRootDirectorySafe(rootDirectory: string): Promise<string> {
  if (!isAbsoluteDirectoryPath(rootDirectory)) {
    throw new ArchiveError(
      'invalid_profile',
      'Archive rootDirectory must be a safe absolute path without traversal segments'
    )
  }
  const resolvedRoot = path.resolve(rootDirectory)
  const parsed = path.parse(resolvedRoot)
  const relFromFsRoot = resolvedRoot.slice(parsed.root.length)
  const segments = relFromFsRoot.split(path.sep).filter(Boolean)

  // Walk every ancestor from filesystem root and reject any symlink component.
  let current = parsed.root
  for (const seg of segments) {
    current = path.join(current, seg)
    try {
      const st = await fs.lstat(current)
      if (st.isSymbolicLink()) {
        throw new ArchiveError(
          'symlink_escape',
          `Archive rootDirectory traverses symlink component "${seg}"`
        )
      }
      if (!st.isDirectory()) {
        throw new ArchiveError(
          'invalid_profile',
          `Archive rootDirectory component "${seg}" is not a directory`
        )
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        await fs.mkdir(resolvedRoot, { recursive: true })
        break
      }
      if (err instanceof ArchiveError) throw err
      throw new ArchiveError('io_failed', err instanceof Error ? err.message : String(err))
    }
  }
  return fs.realpath(resolvedRoot)
}

const MAX_MAIL_META_BYTES = 1024 * 1024

type DirIdentity = {
  dev: number | bigint
  ino: number | bigint
}

async function assertDirIdentity(
  realRoot: string,
  dirPath: string,
  expected: DirIdentity,
  label: string
): Promise<void> {
  await assertNoSymlinkInside(realRoot, dirPath)
  const st = await fs.lstat(dirPath).catch(() => null)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new ArchiveError('symlink_escape', `${label} is missing or replaced by a non-directory`)
  }
  if (st.dev !== expected.dev || st.ino !== expected.ino) {
    throw new ArchiveError('symlink_escape', `${label} identity (dev/ino) changed unexpectedly`)
  }
}

async function safeReadMailMetaJson(realRoot: string, metaPath: string): Promise<MailMetaV1> {
  await assertNoSymlinkInside(realRoot, metaPath)
  const st = await fs.lstat(metaPath).catch(() => null)
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new ArchiveError('archive_corrupt', 'mail-meta.json is missing or not a regular file')
  }
  if (st.size > MAX_MAIL_META_BYTES) {
    throw new ArchiveError('archive_corrupt', `mail-meta.json exceeded ${MAX_MAIL_META_BYTES} bytes limit`)
  }
  const raw = await fs.readFile(metaPath, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ArchiveError('archive_corrupt', 'mail-meta.json is not valid JSON')
  }
  const checked = validateMailMetaV1(parsed)
  if (!checked.ok) {
    throw new ArchiveError('archive_corrupt', `Invalid mail-meta.json: ${checked.errors.join('; ')}`)
  }
  return checked.value
}

async function verifyBundleContents(
  realRoot: string,
  archiveDir: string,
  meta: MailMetaV1,
  expectedBodies?: { plainText?: string | null; html?: string | null }
): Promise<void> {
  const verifyFile = async (
    rel: string | null,
    expected?: { sizeBytes: number; sha256: string },
    expectedText?: string | null
  ) => {
    if (!rel) return
    if (!isSafeRelativePath(rel)) {
      throw new ArchiveError('path_escape', `Unsafe relative path in mail-meta.json: ${rel}`)
    }
    const abs = path.join(archiveDir, ...rel.split('/'))
    await assertNoSymlinkInside(realRoot, abs)
    const st = await fs.lstat(abs).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new ArchiveError('archive_corrupt', `Referenced archive file missing or invalid: ${rel}`)
    }
    if (expected) {
      if (st.size !== expected.sizeBytes) {
        throw new ArchiveError('archive_corrupt', `Archive file size mismatch: ${rel}`)
      }
      const bytes = await fs.readFile(abs)
      if (sha256Hex(bytes) !== expected.sha256) {
        throw new ArchiveError('archive_corrupt', `Archive file SHA-256 mismatch: ${rel}`)
      }
    } else if (expectedText !== undefined && expectedText !== null) {
      const expectedBytes = Buffer.from(expectedText, 'utf8')
      if (st.size !== expectedBytes.byteLength) {
        throw new ArchiveError('archive_corrupt', `Archive body size mismatch: ${rel}`)
      }
      const actualBytes = await fs.readFile(abs)
      if (sha256Hex(actualBytes) !== sha256Hex(expectedBytes)) {
        throw new ArchiveError('archive_corrupt', `Archive body content mismatch: ${rel}`)
      }
    } else if (st.size === 0) {
      throw new ArchiveError('archive_corrupt', `Archive body file unexpectedly empty: ${rel}`)
    }
  }

  await verifyFile(meta.body.plainTextPath, undefined, expectedBodies?.plainText)
  await verifyFile(meta.body.htmlPath, undefined, expectedBodies?.html)
  for (const att of meta.attachments) {
    await verifyFile(att.relativePath, { sizeBytes: att.sizeBytes, sha256: att.sha256 })
  }
  for (const inl of meta.inlineParts) {
    await verifyFile(inl.relativePath, { sizeBytes: inl.sizeBytes, sha256: inl.sha256 })
  }
}

async function assertNoSymlinkInside(realRoot: string, targetPath: string): Promise<string> {
  const resolvedTarget = path.resolve(targetPath)
  if (!isWithinDirectory(realRoot, resolvedTarget)) {
    const rawRel = path.relative(path.resolve(realRoot), resolvedTarget)
    if (rawRel.startsWith('..') || path.isAbsolute(rawRel)) {
      throw new ArchiveError('path_escape', 'Target path escapes configured archive root directory')
    }
  }
  const rel = path.relative(realRoot, resolvedTarget)
  if (!rel) return realRoot
  const segments = rel.split(path.sep).filter(Boolean)
  let current = realRoot
  for (const seg of segments) {
    current = path.join(current, seg)
    try {
      const st = await fs.lstat(current)
      if (st.isSymbolicLink()) {
        throw new ArchiveError('symlink_escape', `Symlink detected inside archive path: ${seg}`)
      }
      const realCurrent = await fs.realpath(current)
      if (!isWithinDirectory(realRoot, realCurrent)) {
        throw new ArchiveError('symlink_escape', `Path resolves outside archive root: ${seg}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break
      }
      if (err instanceof ArchiveError) throw err
      throw new ArchiveError('io_failed', err instanceof Error ? err.message : String(err))
    }
  }
  return resolvedTarget
}

async function writeFileExclusiveSynced(filePath: string, data: Uint8Array | string): Promise<void> {
  const handle = await fs.open(filePath, 'wx', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function tryLoadExistingBundle(
  realRoot: string,
  candidateDir: string,
  expectedArchiveId: string,
  expectedSource: ArchiveSourceIdentity,
  expectedBodies?: { plainText?: string | null; html?: string | null }
): Promise<
  | { state: 'missing' }
  | { state: 'reuse'; meta: MailMetaV1; metaPath: string }
  | { state: 'different_archive' }
  | { state: 'corrupt'; reason: string }
> {
  await assertNoSymlinkInside(realRoot, candidateDir)
  let dirStat
  try {
    dirStat = await fs.lstat(candidateDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' }
    throw new ArchiveError('io_failed', err instanceof Error ? err.message : String(err))
  }
  if (dirStat.isSymbolicLink()) {
    throw new ArchiveError('symlink_escape', 'Existing archive directory is a symlink')
  }
  if (!dirStat.isDirectory()) {
    return { state: 'corrupt', reason: 'Target archive path exists and is not a directory' }
  }
  const metaPath = path.join(candidateDir, 'mail-meta.json')
  let existing: MailMetaV1
  try {
    existing = await safeReadMailMetaJson(realRoot, metaPath)
  } catch (err) {
    if (err instanceof ArchiveError && err.code === 'symlink_escape') throw err
    return {
      state: 'corrupt',
      reason: err instanceof Error ? err.message : 'Existing mail-meta.json unreadable'
    }
  }
  if (existing.archiveId === expectedArchiveId) {
    const sameSource =
      existing.source.accountId === expectedSource.accountId &&
      existing.source.folderId === expectedSource.folderId &&
      existing.source.uidValidity === expectedSource.uidValidity &&
      existing.source.uid === expectedSource.uid
    if (!sameSource) {
      return { state: 'corrupt', reason: 'Existing archiveId matches but source metadata differs' }
    }
    // Reuse only after full integrity verification (bodies, attachments, sizes, SHA-256, no symlinks).
    try {
      await verifyBundleContents(realRoot, candidateDir, existing, expectedBodies)
    } catch (err) {
      return {
        state: 'corrupt',
        reason: err instanceof Error ? err.message : 'Existing archive integrity check failed'
      }
    }
    return { state: 'reuse', meta: existing, metaPath }
  }
  return { state: 'different_archive' }
}

function appendSuffixToRelativeDir(relDir: string, suffix: number): string {
  const parts = relDir.split('/')
  const leaf = parts[parts.length - 1]
  parts[parts.length - 1] = `${leaf}-${suffix}`
  return parts.join('/')
}

async function resolveTargetDirectory(
  realRoot: string,
  baseRelDir: string,
  archiveId: string,
  source: ArchiveSourceIdentity,
  expectedBodies?: { plainText?: string | null; html?: string | null }
): Promise<
  | { kind: 'reuse'; archiveDir: string; metaPath: string; meta: MailMetaV1 }
  | { kind: 'create'; archiveDir: string; relDir: string }
> {
  // Perform case-insensitive sibling collision check on the parent directory once it exists.
  const baseAbs = path.join(realRoot, ...baseRelDir.split('/'))
  const existing = await tryLoadExistingBundle(realRoot, baseAbs, archiveId, source, expectedBodies)
  if (existing.state === 'reuse') {
    return { kind: 'reuse', archiveDir: baseAbs, metaPath: existing.metaPath, meta: existing.meta }
  }
  if (existing.state === 'corrupt') {
    throw new ArchiveError('archive_corrupt', existing.reason)
  }
  if (existing.state === 'missing') {
    // Also guard against case-insensitive collision on case-sensitive filesystems.
    const parentDir = path.dirname(baseAbs)
    const leafLower = path.basename(baseAbs).toLowerCase()
    try {
      const siblings = await fs.readdir(parentDir)
      const ciHit = siblings.find((name) => name.toLowerCase() === leafLower && name !== path.basename(baseAbs))
      if (!ciHit) {
        return { kind: 'create', archiveDir: baseAbs, relDir: baseRelDir }
      }
      const ciAbs = path.join(parentDir, ciHit)
      const ciCheck = await tryLoadExistingBundle(realRoot, ciAbs, archiveId, source, expectedBodies)
      if (ciCheck.state === 'reuse') {
        return { kind: 'reuse', archiveDir: ciAbs, metaPath: ciCheck.metaPath, meta: ciCheck.meta }
      }
      if (ciCheck.state === 'corrupt') {
        throw new ArchiveError('archive_corrupt', ciCheck.reason)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { kind: 'create', archiveDir: baseAbs, relDir: baseRelDir }
      }
      if (err instanceof ArchiveError) throw err
      throw new ArchiveError('io_failed', err instanceof Error ? err.message : String(err))
    }
  }

  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidateRel = appendSuffixToRelativeDir(baseRelDir, suffix)
    const candidateAbs = path.join(realRoot, ...candidateRel.split('/'))
    const checked = await tryLoadExistingBundle(realRoot, candidateAbs, archiveId, source, expectedBodies)
    if (checked.state === 'reuse') {
      return { kind: 'reuse', archiveDir: candidateAbs, metaPath: checked.metaPath, meta: checked.meta }
    }
    if (checked.state === 'corrupt') {
      throw new ArchiveError('archive_corrupt', checked.reason)
    }
    if (checked.state === 'missing') {
      const parentDir = path.dirname(candidateAbs)
      const leafLower = path.basename(candidateAbs).toLowerCase()
      try {
        const siblings = await fs.readdir(parentDir)
        if (siblings.some((name) => name.toLowerCase() === leafLower)) {
          continue
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new ArchiveError('io_failed', err instanceof Error ? err.message : String(err))
        }
      }
      return { kind: 'create', archiveDir: candidateAbs, relDir: candidateRel }
    }
  }

  throw new ArchiveError('archive_exists_conflict', 'Unable to allocate unique archive directory')
}

async function writeBinaryParts(
  tmpDir: string,
  subdir: 'attachments' | 'inline',
  parts: readonly MailBinaryPart[],
  includeContentId: boolean,
  beforeWrite?: (filePath: string, index: number) => Promise<void>
): Promise<Array<MailMetaAttachment | MailMetaInlinePart>> {
  if (parts.length === 0) return []
  const targetSubdir = path.join(tmpDir, subdir)
  await fs.mkdir(targetSubdir, { mode: 0o700 })
  const usedLower = new Set<string>()
  const output: Array<MailMetaAttachment | MailMetaInlinePart> = []

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const fallback = `${subdir === 'attachments' ? 'attachment' : 'inline'}-${i + 1}.bin`
    const safeName = deduplicateFilename(sanitizeFilename(part.originalFilename ?? part.safeFilename, fallback), usedLower)
    const relativePath = `${subdir}/${safeName}`
    if (!isSafeRelativePath(relativePath)) {
      throw new ArchiveError('path_escape', `Generated unsafe part path "${relativePath}"`)
    }
    const filePath = path.join(targetSubdir, safeName)
    if (beforeWrite) await beforeWrite(filePath, i)
    await writeFileExclusiveSynced(filePath, part.content)

    const base: MailMetaAttachment = {
      partId: part.partId,
      originalFilename: part.originalFilename,
      relativePath,
      contentType: part.contentType || 'application/octet-stream',
      sizeBytes: part.content.byteLength,
      sha256: sha256Hex(part.content)
    }
    if (includeContentId) {
      output.push({
        ...base,
        contentId: part.contentId
      })
    } else {
      output.push(base)
    }
  }

  return output
}

/**
 * Domain-agnostic atomic email archiver.
 * Never extracts ZIP archives, downloads external links, overwrites existing bundles,
 * or recursively deletes temporary artifacts on failure.
 */
export async function archiveMessage(input: ArchiveMessageInput): Promise<ArchiveMessageResult> {
  const checkedProfile = validateArchiveProfileAbsolute(input.profile)
  if (!checkedProfile.ok) {
    throw new ArchiveError(
      'invalid_profile',
      `Invalid archive profile: ${checkedProfile.errors.join('; ')}`
    )
  }
  const profile = checkedProfile.value
  const nowDate = (input.now ?? (() => new Date()))()
  const realRoot = await ensureRootDirectorySafe(profile.rootDirectory)
  const archiveId = computeArchiveId(input.source)

  const parsed = input.parsedMail ?? null
  const header = parsed?.header ?? input.header
  const subject = header?.subject ?? ''
  const fromName = header?.fromName ?? ''
  const fromAddress = header?.fromAddress ?? ''
  const messageId = header?.messageId ? header.messageId : null
  const plainText = parsed ? parsed.plainText : (input.plainText ?? null)
  const html = parsed ? parsed.html : (input.html ?? null)

  const warnings: string[] = [...(input.warnings ?? [])]
  if (parsed?.warnings) warnings.push(...parsed.warnings)

  const parsedHeaderDate = parseIsoDateOrNull(header?.date)
  if (parsedHeaderDate.invalid) warnings.push('invalid_header_date_coerced_to_null')
  const parsedInternalDate = parseIsoDateOrNull(input.internalDate)
  if (parsedInternalDate.invalid) warnings.push('invalid_internal_date_coerced_to_null')

  const dateForDir =
    (parsedInternalDate.iso ? new Date(parsedInternalDate.iso) : null) ??
    (parsedHeaderDate.iso ? new Date(parsedHeaderDate.iso) : null) ??
    nowDate

  const baseRelDir = renderSubdirectory(profile.subdirectoryTemplate, {
    date: dateForDir,
    subject,
    archiveId
  })

  const resolution = await resolveTargetDirectory(realRoot, baseRelDir, archiveId, input.source, {
    plainText,
    html
  })
  if (resolution.kind === 'reuse') {
    return {
      archiveId,
      archiveDir: resolution.archiveDir,
      metaPath: resolution.metaPath,
      meta: resolution.meta,
      reused: true
    }
  }

  const finalDir = resolution.archiveDir
  const finalParent = path.dirname(finalDir)
  await assertNoSymlinkInside(realRoot, finalDir)
  await fs.mkdir(finalParent, { recursive: true, mode: 0o700 })
  await assertNoSymlinkInside(realRoot, finalParent)

  const tmpName = `.tmp-${computeShortId(archiveId)}-${randomBytes(6).toString('hex')}`
  const tmpDir = path.join(realRoot, tmpName)
  await fs.mkdir(tmpDir, { mode: 0o700 })
  const tmpStat = await fs.lstat(tmpDir)
  if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) {
    throw new ArchiveError('symlink_escape', 'Created temporary archive directory failed validation')
  }
  const tmpIdentity: DirIdentity = { dev: tmpStat.dev, ino: tmpStat.ino }

  const hooks = input.hooks
  let plainTextPath: string | null = null
  let htmlPath: string | null = null

  if (plainText !== null && plainText.length > 0) {
    plainTextPath = 'body.txt'
    const filePath = path.join(tmpDir, plainTextPath)
    if (hooks?.beforeWriteBody) await hooks.beforeWriteBody(filePath)
    await assertDirIdentity(realRoot, tmpDir, tmpIdentity, 'Temporary archive directory')
    await writeFileExclusiveSynced(filePath, Buffer.from(plainText, 'utf8'))
  }
  if (html !== null && html.length > 0) {
    htmlPath = 'body.html'
    const filePath = path.join(tmpDir, htmlPath)
    if (hooks?.beforeWriteBody) await hooks.beforeWriteBody(filePath)
    await assertDirIdentity(realRoot, tmpDir, tmpIdentity, 'Temporary archive directory')
    await writeFileExclusiveSynced(filePath, Buffer.from(html, 'utf8'))
  }

  await assertDirIdentity(realRoot, tmpDir, tmpIdentity, 'Temporary archive directory')
  const attachmentMeta = parsed
    ? ((await writeBinaryParts(
        tmpDir,
        'attachments',
        parsed.attachments,
        false,
        hooks?.beforeWriteAttachment
      )) as MailMetaAttachment[])
    : []

  const inlineMeta =
    parsed && profile.saveInlineParts
      ? ((await writeBinaryParts(
          tmpDir,
          'inline',
          parsed.inlineParts,
          true,
          hooks?.beforeWriteAttachment
        )) as MailMetaInlinePart[])
      : []

  let links: MailMetaLink[] = []
  if (profile.extractLinks) {
    const extracted = extractMailLinks({ plainText, html })
    links = extracted.links
    warnings.push(...extracted.warnings)
  }

  const truncated = Boolean(input.truncated)
  const truncationReason = truncated
    ? (input.truncationReason && input.truncationReason.trim()
        ? input.truncationReason.trim()
        : 'Message exceeded configured size limit; attachments were omitted.')
    : null

  const meta: MailMetaV1 = {
    schemaVersion: ARCHIVE_SCHEMA_VERSION,
    archiveId,
    archivedAt: nowDate.toISOString(),
    truncated,
    truncationReason,
    source: {
      accountId: input.source.accountId,
      folderId: input.source.folderId,
      folder: input.source.folder,
      uidValidity: input.source.uidValidity,
      uid: input.source.uid
    },
    message: {
      messageId,
      subject,
      from: {
        name: fromName,
        address: fromAddress
      },
      headerDate: parsedHeaderDate.iso,
      internalDate: parsedInternalDate.iso
    },
    body: {
      plainTextPath,
      htmlPath
    },
    attachments: attachmentMeta,
    inlineParts: inlineMeta,
    links,
    matchedRuleId: input.matchedRuleId,
    warnings
  }

  const serializedMeta = serializeMailMetaV1(meta)
  const tmpMetaPath = path.join(tmpDir, 'mail-meta.json')
  if (hooks?.beforeWriteMeta) await hooks.beforeWriteMeta(tmpMetaPath)
  await assertDirIdentity(realRoot, tmpDir, tmpIdentity, 'Temporary archive directory')
  await writeFileExclusiveSynced(tmpMetaPath, serializedMeta)

  // Re-verify root, temporary dir identity (dev/ino), parent, and target safety right before rename.
  if (hooks?.beforeRename) await hooks.beforeRename(tmpDir, finalDir)
  const freshRealRoot = await ensureRootDirectorySafe(profile.rootDirectory)
  if (freshRealRoot !== realRoot) {
    throw new ArchiveError('symlink_escape', 'Archive rootDirectory changed during commit')
  }
  await assertDirIdentity(freshRealRoot, tmpDir, tmpIdentity, 'Temporary archive directory')
  await assertNoSymlinkInside(freshRealRoot, finalParent)
  await assertNoSymlinkInside(freshRealRoot, finalDir)

  try {
    await fs.rename(tmpDir, finalDir)
  } catch (err) {
    // Check whether another caller committed the same archiveId before failing; keep tmpDir intact.
    const existing = await tryLoadExistingBundle(freshRealRoot, finalDir, archiveId, input.source, {
      plainText,
      html
    })
    if (existing.state === 'reuse') {
      return {
        archiveId,
        archiveDir: finalDir,
        metaPath: existing.metaPath,
        meta: existing.meta,
        reused: true
      }
    }
    throw new ArchiveError(
      'io_failed',
      `Atomic archive rename failed (temporary directory preserved): ${err instanceof Error ? err.message : String(err)}`
    )
  }

  await assertDirIdentity(freshRealRoot, finalDir, tmpIdentity, 'Committed archive directory')
  if (hooks?.afterRename) await hooks.afterRename(finalDir)

  return {
    archiveId,
    archiveDir: finalDir,
    metaPath: path.join(finalDir, 'mail-meta.json'),
    meta,
    reused: false
  }
}

export async function readArchiveBundle(input: {
  archiveRoot: string
  archiveDir: string
  metaPath: string
  expectedArchiveId?: string
  expectedSource?: Pick<ArchiveSourceIdentity, 'accountId' | 'folderId' | 'uidValidity' | 'uid'>
}): Promise<{ archiveDir: string; metaPath: string; meta: MailMetaV1 }> {
  const realRoot = await ensureRootDirectorySafe(input.archiveRoot)
  const resolvedDir = path.resolve(input.archiveDir)
  const resolvedMeta = path.resolve(input.metaPath)
  await assertNoSymlinkInside(realRoot, resolvedDir)
  await assertNoSymlinkInside(realRoot, resolvedMeta)

  if (!isWithinDirectory(resolvedDir, resolvedMeta) || path.basename(resolvedMeta) !== 'mail-meta.json') {
    throw new ArchiveError('path_escape', 'metaPath must point to mail-meta.json inside archiveDir')
  }

  let dirStat
  try {
    dirStat = await fs.lstat(resolvedDir)
  } catch {
    throw new ArchiveError('archive_corrupt', 'Archive directory does not exist')
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ArchiveError('archive_corrupt', 'Archive directory is invalid or a symlink')
  }

  const meta = await safeReadMailMetaJson(realRoot, resolvedMeta)

  if (input.expectedArchiveId && meta.archiveId !== input.expectedArchiveId) {
    throw new ArchiveError('archive_corrupt', 'Archive ID does not match expected value')
  }
  if (input.expectedSource) {
    const s = input.expectedSource
    if (
      meta.source.accountId !== s.accountId ||
      meta.source.folderId !== s.folderId ||
      meta.source.uidValidity !== s.uidValidity ||
      meta.source.uid !== s.uid
    ) {
      throw new ArchiveError('archive_corrupt', 'Archive source metadata does not match expected value')
    }
  }

  await verifyBundleContents(realRoot, resolvedDir, meta)

  return { archiveDir: resolvedDir, metaPath: resolvedMeta, meta }
}
