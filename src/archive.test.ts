import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import {
  ArchiveError,
  archiveMessage,
  computeArchiveId,
  readArchiveBundle,
  renderSubdirectory
} from './archive.ts'
import { validateMailMetaV1 } from './contracts.ts'
import type { ParsedMail } from './mail/mime.ts'
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_SUBDIRECTORY_TEMPLATE,
  STORAGE_SCHEMA_VERSION,
  type ArchiveProfile
} from './types.ts'

async function makeRunRoot(label: string): Promise<string> {
  const root = path.join(
    process.cwd(),
    '.test-artifacts',
    'phase2',
    `${label}-${Date.now()}-${randomUUID().slice(0, 8)}`
  )
  await fs.mkdir(root, { recursive: true })
  return root
}

function makeProfile(rootDirectory: string, overrides: Partial<ArchiveProfile> = {}): ArchiveProfile {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    id: 'prof-1',
    name: 'Test Archive',
    rootDirectory,
    subdirectoryTemplate: overrides.subdirectoryTemplate ?? DEFAULT_SUBDIRECTORY_TEMPLATE,
    extractLinks: overrides.extractLinks ?? true,
    saveInlineParts: overrides.saveInlineParts ?? false,
    maxMessageBytes: overrides.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
  }
}

function makeParsedMail(overrides: Partial<ParsedMail> = {}): ParsedMail {
  return {
    header: {
      uid: 42,
      messageId: '<msg-42@example.invalid>',
      subject: 'Sample Message',
      fromName: 'Sender',
      fromAddress: 'sender@example.invalid',
      date: '2026-12-26T08:00:00Z',
      rawHeaders: {}
    },
    plainText: 'Read more at https://example.com/resource',
    html: '<p><a href="https://example.org/info">Info</a></p>',
    searchableText: 'Read more at https://example.com/resource',
    inlineParts: [
      {
        partId: '3',
        originalFilename: 'logo.png',
        safeFilename: 'logo.png',
        contentType: 'image/png',
        contentId: 'logo-1',
        sizeBytes: 4,
        content: new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      }
    ],
    attachments: [
      {
        partId: '2',
        originalFilename: 'bundle.zip',
        safeFilename: 'bundle.zip',
        contentType: 'application/zip',
        contentId: null,
        sizeBytes: 5,
        content: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])
      }
    ],
    warnings: [],
    complete: true,
    ...overrides
  }
}

test('archives raw bodies, attachments without extracting zip, offline links, and validates MailMetaV1', async () => {
  const root = await makeRunRoot('archive-basic')
  const source = {
    accountId: 'acc-1',
    folderId: 'inbox',
    folder: 'INBOX',
    uidValidity: 1001,
    uid: 42
  }
  const result = await archiveMessage({
    profile: makeProfile(root),
    source,
    matchedRuleId: 'rule-1',
    parsedMail: makeParsedMail(),
    internalDate: '2026-12-26T08:01:00Z',
    now: () => new Date('2026-12-26T08:02:00Z')
  })

  assert.equal(result.reused, false)
  assert.equal(result.archiveId, computeArchiveId(source))
  const diskMeta = JSON.parse(await fs.readFile(result.metaPath, 'utf8'))
  assert.equal(validateMailMetaV1(diskMeta).ok, true)
  assert.equal(result.meta.inlineParts.length, 0)
  assert.equal(result.meta.attachments.length, 1)
  assert.equal(result.meta.attachments[0].relativePath, 'attachments/bundle.zip')
  const expectedSha = createHash('sha256')
    .update(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]))
    .digest('hex')
  assert.equal(result.meta.attachments[0].sha256, expectedSha)
  assert.equal(result.meta.links.length, 2)

  // Re-archiving the exact same source reuses the existing committed bundle.
  const reused = await archiveMessage({
    profile: makeProfile(root),
    source,
    matchedRuleId: 'rule-other',
    parsedMail: makeParsedMail(),
    internalDate: '2026-12-26T08:01:00Z',
    now: () => new Date('2026-12-26T09:00:00Z')
  })
  assert.equal(reused.reused, true)
  assert.equal(reused.archiveDir, result.archiveDir)

  const verified = await readArchiveBundle({
    archiveRoot: root,
    archiveDir: result.archiveDir,
    metaPath: result.metaPath,
    expectedArchiveId: result.archiveId,
    expectedSource: source
  })
  assert.equal(verified.meta.archiveId, result.archiveId)
})

test('sanitizes Windows reserved names, deduplicates case-insensitive collisions, and rejects traversal/symlinks', async () => {
  const rendered = renderSubdirectory('{YYYY-MM}/{subject}_{shortId}', {
    date: new Date('2026-12-26T08:00:00Z'),
    subject: 'CON.txt',
    archiveId: 'a1b2c3d4e5f6'
  })
  assert.equal(rendered, '2026-12/_CON.txt_a1b2c3d4')

  assert.throws(
    () =>
      renderSubdirectory('../escape/{subject}', {
        date: new Date('2026-12-26T08:00:00Z'),
        subject: 'ok',
        archiveId: 'a1b2c3d4'
      }),
    (err: unknown) => err instanceof ArchiveError
  )

  const root = await makeRunRoot('archive-collision')
  const collisionMail = makeParsedMail({
    attachments: [
      {
        partId: '2',
        originalFilename: 'Report.PDF',
        safeFilename: 'Report.PDF',
        contentType: 'application/pdf',
        contentId: null,
        sizeBytes: 3,
        content: new Uint8Array([1, 2, 3])
      },
      {
        partId: '3',
        originalFilename: 'report.pdf',
        safeFilename: 'report.pdf',
        contentType: 'application/pdf',
        contentId: null,
        sizeBytes: 3,
        content: new Uint8Array([4, 5, 6])
      }
    ]
  })
  const res = await archiveMessage({
    profile: makeProfile(root),
    source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 1 },
    matchedRuleId: 'rule-1',
    parsedMail: collisionMail,
    internalDate: '2026-12-26T08:01:00Z'
  })
  assert.equal(res.meta.attachments[0].relativePath, 'attachments/Report.PDF')
  assert.equal(res.meta.attachments[1].relativePath, 'attachments/report-2.pdf')

  // Reject symlink escape inside archive root.
  const outside = await makeRunRoot('archive-outside')
  const symlinkDir = path.join(root, '2026-12-link')
  await fs.symlink(outside, symlinkDir)
  await assert.rejects(
    () =>
      readArchiveBundle({
        archiveRoot: root,
        archiveDir: symlinkDir,
        metaPath: path.join(symlinkDir, 'mail-meta.json')
      }),
    (err: unknown) => err instanceof ArchiveError && err.code === 'symlink_escape'
  )
})

test('preserves temp artifacts on rename failure and persists truncated oversized metadata safely', async () => {
  const root = await makeRunRoot('archive-fault')
  let capturedTmp = ''
  await assert.rejects(
    () =>
      archiveMessage({
        profile: makeProfile(root),
        source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 9 },
        matchedRuleId: 'rule-1',
        parsedMail: makeParsedMail(),
        hooks: {
          beforeRename: async (tmpDir) => {
            capturedTmp = tmpDir
            throw new Error('simulated rename crash')
          }
        }
      }),
    /simulated rename crash/
  )
  // Temp directory is preserved (never recursively deleted).
  const tmpStat = await fs.stat(capturedTmp)
  assert.equal(tmpStat.isDirectory(), true)

  const truncated = await archiveMessage({
    profile: makeProfile(root),
    source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 10 },
    matchedRuleId: 'rule-1',
    header: {
      uid: 10,
      messageId: '<big@example.invalid>',
      subject: 'Huge Mail',
      fromName: 'Sender',
      fromAddress: 'sender@example.invalid',
      date: 'invalid-date',
      rawHeaders: {}
    },
    plainText: 'bounded body',
    truncated: true,
    truncationReason: 'Message exceeded configured size limit',
    warnings: ['body_part_truncated_1']
  })
  assert.equal(truncated.meta.truncated, true)
  assert.equal(truncated.meta.message.headerDate, null)
  assert.equal(truncated.meta.attachments.length, 0)
  assert.ok(truncated.meta.warnings.includes('invalid_header_date_coerced_to_null'))

  // M10: tampering with an archived attachment must prevent reuse.
  const goodSource = { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 15 }
  const good = await archiveMessage({
    profile: makeProfile(root),
    source: goodSource,
    matchedRuleId: 'rule-1',
    parsedMail: makeParsedMail(),
    internalDate: '2026-12-26T08:01:00Z'
  })
  await fs.writeFile(path.join(good.archiveDir, 'attachments', 'bundle.zip'), 'tampered')
  await assert.rejects(
    () =>
      archiveMessage({
        profile: makeProfile(root),
        source: goodSource,
        matchedRuleId: 'rule-1',
        parsedMail: makeParsedMail(),
        internalDate: '2026-12-26T08:01:00Z'
      }),
    (err: unknown) => err instanceof ArchiveError && err.code === 'archive_corrupt'
  )

  // M09: root directory traversing an ancestor symlink must be rejected.
  const realBase = await makeRunRoot('archive-real-base')
  const linkBase = path.join(realBase, 'sym-parent')
  await fs.symlink(realBase, linkBase)
  await assert.rejects(
    () =>
      archiveMessage({
        profile: makeProfile(path.join(linkBase, 'nested')),
        source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 16 },
        matchedRuleId: 'rule-1',
        parsedMail: makeParsedMail()
      }),
    (err: unknown) => err instanceof ArchiveError && err.code === 'symlink_escape'
  )

  // M09: swapping tmpDir for a symlink during beforeRename must be rejected by dev/ino check.
  const swapRoot = await makeRunRoot('archive-tmp-swap')
  const outsideDir = await makeRunRoot('archive-tmp-outside')
  await assert.rejects(
    () =>
      archiveMessage({
        profile: makeProfile(swapRoot),
        source: { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 17 },
        matchedRuleId: 'rule-1',
        parsedMail: makeParsedMail(),
        hooks: {
          beforeRename: async (tmpDir) => {
            await fs.rename(tmpDir, `${tmpDir}-orig`)
            await fs.symlink(outsideDir, tmpDir)
          }
        }
      }),
    (err: unknown) => err instanceof ArchiveError && err.code === 'symlink_escape'
  )

  // M10: emptying an archived body file must prevent reuse and readArchiveBundle.
  const bodyRoot = await makeRunRoot('archive-empty-body')
  const bodySrc = { accountId: 'acc-1', folderId: 'inbox', folder: 'INBOX', uidValidity: 1, uid: 18 }
  const created = await archiveMessage({
    profile: makeProfile(bodyRoot),
    source: bodySrc,
    matchedRuleId: 'rule-1',
    parsedMail: makeParsedMail(),
    internalDate: '2026-12-26T08:01:00Z'
  })
  await fs.writeFile(path.join(created.archiveDir, 'body.txt'), '')
  await assert.rejects(
    () =>
      readArchiveBundle({
        archiveRoot: bodyRoot,
        archiveDir: created.archiveDir,
        metaPath: created.metaPath
      }),
    (err: unknown) => err instanceof ArchiveError && err.code === 'archive_corrupt'
  )
})
