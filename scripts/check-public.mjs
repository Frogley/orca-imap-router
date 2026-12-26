import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const EXPECTED_CAPABILITIES = ['notifications:show', 'secrets:own', 'storage:own']
const EXPECTED_PLUGIN_ID = 'imap-router'
const EXPECTED_STATUS_BAR_ID = 'imap-status'
const MIN_ORCA_ENGINE_VERSION = '1.4.248'
const ALLOWED_EMAIL_DOMAINS = [
  'example.com',
  'example.org',
  'example.net',
  'example.invalid'
]

function isAllowedEmailDomain(domain) {
  return ALLOWED_EMAIL_DOMAINS.some(
    (allowed) => domain === allowed || domain.endsWith(`.${allowed}`)
  )
}
const ADAPTED_MAIL_FILES = [
  'src/mail/providers.ts',
  'src/mail/imap.ts',
  'src/mail/imap.test.ts',
  'src/mail/mime.ts',
  'src/mail/mime.test.ts',
  'src/mail/discover.ts',
  'src/mail/discover.test.ts',
  'src/mail/proxy.ts',
  'src/mail/proxy.test.ts'
]
const ALLOWED_ORCA_IMPORTS = new Set(['orca', 'orca/worker', 'orca/testing', 'orca/host'])
const FORBIDDEN_COUPLED_IDENTIFIERS = [
  'extract' + 'Zip',
  'extracted' + 'Files',
  'download' + 'Links',
  'downloadExternal' + 'Links',
  'fall' + 'through'
]
const SKIP_DIRS = new Set(['.git', '.orca', '.test-artifacts', 'node_modules'])
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.eml',
  '.mbox',
  '.msg',
  '.txt'
])

const errors = []

function fail(message) {
  errors.push(message)
}

function readUtf8(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

function walkFiles(dirRel = '') {
  const fullDir = path.join(ROOT, dirRel)
  const entries = fs.readdirSync(fullDir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const rel = dirRel ? path.posix.join(dirRel, entry.name) : entry.name
    if (entry.isDirectory()) {
      out.push(...walkFiles(rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

function compareSemver(left, right) {
  const parse = (raw) => {
    const m = raw.trim().match(/^(\d+)\.(\d+)\.(\d+)$/)
    if (!m) return null
    return [Number(m[1]), Number(m[2]), Number(m[3])]
  }
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return -1
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

function checkManifest() {
  const manifestPath = path.join(ROOT, 'orca-plugin.json')
  if (!fs.existsSync(manifestPath)) {
    fail('Missing orca-plugin.json')
    return
  }
  let manifest
  try {
    manifest = JSON.parse(readUtf8('orca-plugin.json'))
  } catch (err) {
    fail(`Invalid orca-plugin.json: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  if (manifest.id !== EXPECTED_PLUGIN_ID) {
    fail(`Manifest id must be "${EXPECTED_PLUGIN_ID}", got "${String(manifest.id)}"`)
  }
  if (String(manifest.id ?? '').startsWith('orca-')) {
    fail('Manifest id must not use the reserved "orca-" prefix')
  }
  const caps = Array.isArray(manifest.capabilities)
    ? manifest.capabilities.map((item) => item?.kind).filter((item) => typeof item === 'string').sort()
    : []
  if (JSON.stringify(caps) !== JSON.stringify(EXPECTED_CAPABILITIES)) {
    fail(`Manifest capabilities mismatch: expected ${JSON.stringify(EXPECTED_CAPABILITIES)}, got ${JSON.stringify(caps)}`)
  }
  const panels = Array.isArray(manifest.contributes?.panels) ? manifest.contributes.panels : []
  if (panels.length !== 1 || panels[0]?.id !== EXPECTED_PLUGIN_ID) {
    fail(`Manifest panel id must be "${EXPECTED_PLUGIN_ID}"`)
  }
  const typesPath = path.join(ROOT, 'src/types.ts')
  if (fs.existsSync(typesPath)) {
    const typesContent = readUtf8('src/types.ts')
    const match = typesContent.match(/export const PLUGIN_VERSION = '([^']+)'/)
    if (!match) {
      fail('src/types.ts is missing PLUGIN_VERSION constant')
    } else if (manifest.version !== match[1]) {
      fail(`Manifest version "${String(manifest.version)}" does not match PLUGIN_VERSION "${match[1]}"`)
    }
  }
  const engineSpec = String(manifest.engines?.orca ?? '')
  if (!engineSpec.startsWith('>=') || compareSemver(engineSpec.slice(2), MIN_ORCA_ENGINE_VERSION) < 0) {
    fail(`Manifest engines.orca must be >=${MIN_ORCA_ENGINE_VERSION}, got "${engineSpec}"`)
  }
  const statusItems = Array.isArray(manifest.contributes?.statusBarItems)
    ? manifest.contributes.statusBarItems
    : []
  if (statusItems.length !== 1 || statusItems[0]?.id !== EXPECTED_STATUS_BAR_ID) {
    fail(`Manifest contributes.statusBarItems must declare only minimal item "${EXPECTED_STATUS_BAR_ID}"`)
  } else {
    const item = statusItems[0]
    if ('command' in item) {
      fail('Minimal statusBarItems entry must not declare "command" in Phase 2')
    }
    if ('alignment' in item) {
      fail('Minimal statusBarItems entry must not declare "alignment" in Phase 2')
    }
  }
}

function checkLicenseAndAttribution() {
  const licensePath = path.join(ROOT, 'LICENSE')
  if (!fs.existsSync(licensePath)) {
    fail('Missing root LICENSE file')
  } else {
    const licenseText = readUtf8('LICENSE')
    for (const token of ['MIT License', 'Frogley', 'dengsixue-stack']) {
      if (!licenseText.includes(token)) {
        fail(`Root LICENSE is missing required text: ${token}`)
      }
    }
  }

  for (const relPath of ADAPTED_MAIL_FILES) {
    const full = path.join(ROOT, relPath)
    if (!fs.existsSync(full)) {
      fail(`Missing adapted MIT file: ${relPath}`)
      continue
    }
    const header = readUtf8(relPath).slice(0, 800)
    if (!header.includes('SPDX-License-Identifier: MIT')) {
      fail(`${relPath} is missing SPDX-License-Identifier: MIT header`)
    }
    if (!header.includes('dengsixue-stack')) {
      fail(`${relPath} is missing upstream MIT copyright attribution`)
    }
  }
}

function checkNoPackageManifest() {
  for (const forbidden of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']) {
    if (fs.existsSync(path.join(ROOT, forbidden))) {
      fail(`Repository must remain zero-dependency without ${forbidden}`)
    }
  }
}

function checkGitTrackedFiles() {
  try {
    const raw = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    const tracked = raw.split('\0').filter(Boolean)
    for (const file of tracked) {
      if (file.startsWith('.orca/') || file.startsWith('.test-artifacts/')) {
        fail(`Forbidden path tracked by git: ${file}`)
      }
      if (
        file === '.env' ||
        file.startsWith('.env.') ||
        file.endsWith('.local.json') ||
        file.endsWith('.secret') ||
        file.includes('.secret.') ||
        file.endsWith('.pem') ||
        file.endsWith('.key')
      ) {
        fail(`Sensitive file pattern tracked by git: ${file}`)
      }
    }
  } catch {
    fail('Unable to inspect tracked files via git ls-files')
  }
}

function checkImports(relPath, content) {
  if (!relPath.startsWith('src/') && !relPath.startsWith('scripts/')) return
  const importPatterns = [
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ]
  const isCoreFile =
    relPath === 'src/types.ts' ||
    relPath === 'src/contracts.ts' ||
    relPath === 'src/contracts.test.ts' ||
    relPath === 'src/diagnostics.ts' ||
    relPath === 'src/diagnostics.test.ts' ||
    relPath === 'src/store.ts' ||
    relPath === 'src/store.test.ts' ||
    relPath === 'src/safe-regex.ts' ||
    relPath === 'src/safe-regex.test.ts' ||
    relPath === 'src/rules.ts' ||
    relPath === 'src/rules.test.ts' ||
    relPath === 'src/links.ts' ||
    relPath === 'src/links.test.ts' ||
    relPath === 'src/archive.ts' ||
    relPath === 'src/archive.test.ts' ||
    relPath === 'src/orca-cli.ts' ||
    relPath === 'src/orca-cli.test.ts' ||
    relPath === 'src/dispatch.ts' ||
    relPath === 'src/dispatch.test.ts' ||
    relPath === 'src/sync.ts' ||
    relPath === 'src/sync.test.ts' ||
    relPath === 'src/coordinator.ts' ||
    relPath === 'src/coordinator.test.ts' ||
    relPath === 'src/snapshot.ts' ||
    relPath === 'src/snapshot.test.ts' ||
    relPath.startsWith('src/mail/')

  const isNoNetworkFile =
    relPath === 'src/archive.ts' ||
    relPath === 'src/links.ts' ||
    relPath === 'src/safe-regex.ts'
  const forbiddenNetworkSpecs = new Set([
    'node:http',
    'node:https',
    'node:net',
    'node:tls',
    'node:dns',
    'node:dgram',
    'node:http2',
    'node:worker_threads',
    'worker_threads'
  ])

  for (const importRe of importPatterns) {
    let match
    while ((match = importRe.exec(content)) !== null) {
      const spec = match[1]
      if (isCoreFile && (spec === 'node:worker_threads' || spec === 'worker_threads')) {
        fail(`${relPath} must not import "${spec}"`)
        continue
      }
      if (isNoNetworkFile && forbiddenNetworkSpecs.has(spec)) {
        fail(`${relPath} must remain offline/isolated and must not import "${spec}"`)
        continue
      }
      if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('node:')) {
        continue
      }
      if (ALLOWED_ORCA_IMPORTS.has(spec)) {
        if (isCoreFile) {
          fail(`${relPath} is a pure core module and must not import "${spec}"`)
        }
        continue
      }
      fail(`${relPath} imports disallowed external package "${spec}"`)
    }
  }
}

function checkContent(relPath, content) {
  const isSelf = relPath === 'scripts/check-public.mjs'
  const isCodeOrSchema =
    relPath.startsWith('src/') ||
    relPath.startsWith('schemas/') ||
    relPath.startsWith('.github/') ||
    relPath === 'orca-plugin.json'

  if (!isSelf) {
    const localPathPatterns = [
      new RegExp('/' + 'Users/[^\\s"\'`)]+'),
      new RegExp('/' + 'home/[^\\s"\'`)]+'),
      new RegExp('[A-Za-z]:\\\\' + 'Users\\\\[^\\s"\'`)]+')
    ]
    for (const pattern of localPathPatterns) {
      if (pattern.test(content)) {
        fail(`${relPath} contains a forbidden local user path`)
      }
    }

    const secretPatterns = [
      new RegExp('-----BEGIN [A-Z0-9 ]*' + 'PRIVATE KEY-----'),
      new RegExp('\\bgh' + 'p_[A-Za-z0-9]{20,}'),
      new RegExp('\\bgithub_p' + 'at_[A-Za-z0-9_]{20,}'),
      new RegExp('\\bs' + 'k-[A-Za-z0-9_-]{20,}')
    ]
    for (const pattern of secretPatterns) {
      if (pattern.test(content)) {
        fail(`${relPath} contains a potential secret or private key literal`)
      }
    }

    const emailRe = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
    let match
    while ((match = emailRe.exec(content)) !== null) {
      const domain = match[1].toLowerCase()
      if (!isAllowedEmailDomain(domain)) {
        fail(`${relPath} contains non-example email address domain "${domain}"`)
      }
    }
  }

  if (isCodeOrSchema) {
    const isContractGuard = relPath === 'src/contracts.ts' || relPath === 'src/contracts.test.ts'
    if (!isContractGuard) {
      for (const word of FORBIDDEN_COUPLED_IDENTIFIERS) {
        if (new RegExp(`\\b${word}\\b`, 'i').test(content)) {
          fail(`${relPath} contains removed feature identifier "${word}"`)
        }
      }
    }

    const recursiveDeletePatterns = [
      new RegExp('\\brm\\s+-[A-Za-z]*r[A-Za-z]*f'),
      new RegExp('\\brm\\s+-[A-Za-z]*f[A-Za-z]*r'),
      new RegExp('rmSync\\s*\\([^)]*recursive\\s*:\\s*true'),
      new RegExp('\\.rm\\s*\\([^)]*recursive\\s*:\\s*true')
    ]
    for (const pattern of recursiveDeletePatterns) {
      if (pattern.test(content)) {
        fail(`${relPath} contains a forbidden recursive delete call`)
      }
    }

    if (relPath.startsWith('src/') && !relPath.endsWith('.test.ts') && !relPath.endsWith('.test.tsx')) {
      if (/\bshell\s*:\s*true\b/.test(content)) {
        fail(`${relPath} must not spawn commands with shell: true`)
      }
      if (
        /from\s+['"](?:node:)?child_process['"]/.test(content) &&
        /\bimport\s*\{[^}]*\bexec(?:Sync)?\b(?:\s+as\s+\w+)?[^}]*\}\s*from\s+['"](?:node:)?child_process['"]/.test(content)
      ) {
        fail(`${relPath} must not import shell-based exec()/execSync() from child_process`)
      }
      if (/\b(?:child_process|cp)\.exec(?:Sync)?\s*\(/.test(content) || /\bexecSync\s*\(/.test(content)) {
        fail(`${relPath} must not call shell-based exec()/execSync()`)
      }
      if (/\bautomation\.(?:create|update|delete|list)\b/.test(content)) {
        fail(`${relPath} must not invoke Phase 3 automation host APIs`)
      }
      if (
        (relPath === 'src/worker.ts' || relPath === 'src/panel.tsx') &&
        /clipboard\.writeText/.test(content)
      ) {
        fail(`${relPath} must not reference non-existent clipboard.writeText host API`)
      }
    }
    if ((relPath === 'src/archive.ts' || relPath === 'src/links.ts') && /\bfetch\s*\(/.test(content)) {
      fail(`${relPath} must not perform network fetch() calls`)
    }
  }

  checkImports(relPath, content)
}

function checkHistoryRange(range) {
  let diffText = ''
  try {
    diffText = execFileSync(
      'git',
      ['log', '-p', '--no-color', '--format=@@COMMIT:%H@@%n%B%n@@ENDMETA@@', range],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    )
  } catch (err) {
    fail(`Unable to inspect git history range "${range}": ${err instanceof Error ? err.message : String(err)}`)
    return
  }

  let inMeta = false
  let currentFile = '(history)'
  const linesToScan = []
  for (const line of diffText.split('\n')) {
    if (line.startsWith('@@COMMIT:')) {
      inMeta = true
      currentFile = `(commit ${line.slice(9, 16)} message)`
      continue
    }
    if (line === '@@ENDMETA@@') {
      inMeta = false
      continue
    }
    if (inMeta) {
      if (line) linesToScan.push({ file: currentFile, text: line })
      continue
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6)
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      linesToScan.push({ file: currentFile, text: line.slice(1) })
    }
  }

  const localPathPatterns = [
    new RegExp('/' + 'Users/[^\\s"\'`)]+'),
    new RegExp('/' + 'home/[^\\s"\'`)]+'),
    new RegExp('[A-Za-z]:\\\\' + 'Users\\\\[^\\s"\'`)]+')
  ]
  const secretPatterns = [
    new RegExp('-----BEGIN [A-Z0-9 ]*' + 'PRIVATE KEY-----'),
    new RegExp('\\bgh' + 'p_[A-Za-z0-9]{20,}'),
    new RegExp('\\bgithub_p' + 'at_[A-Za-z0-9_]{20,}'),
    new RegExp('\\bs' + 'k-[A-Za-z0-9_-]{20,}')
  ]
  const emailRe = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g

  for (const entry of linesToScan) {
    if (entry.file === 'scripts/check-public.mjs') continue
    for (const pattern of localPathPatterns) {
      if (pattern.test(entry.text)) {
        fail(`History (${range}) ${entry.file} contains a forbidden local user path`)
      }
    }
    for (const pattern of secretPatterns) {
      if (pattern.test(entry.text)) {
        fail(`History (${range}) ${entry.file} contains a potential secret literal`)
      }
    }
    emailRe.lastIndex = 0
    let match
    while ((match = emailRe.exec(entry.text)) !== null) {
      const domain = match[1].toLowerCase()
      if (!isAllowedEmailDomain(domain)) {
        fail(`History (${range}) ${entry.file} contains non-example email domain "${domain}"`)
      }
    }
  }
}

const historyFlagIdx = process.argv.indexOf('--history')
const historyRange =
  historyFlagIdx >= 0 && process.argv[historyFlagIdx + 1]
    ? process.argv[historyFlagIdx + 1]
    : null

checkManifest()
checkLicenseAndAttribution()
checkNoPackageManifest()
checkGitTrackedFiles()
if (historyRange) {
  checkHistoryRange(historyRange)
}

for (const relPath of walkFiles()) {
  const ext = path.extname(relPath)
  if (!TEXT_EXTENSIONS.has(ext) && path.basename(relPath) !== 'LICENSE') continue
  checkContent(relPath, readUtf8(relPath))
}

if (errors.length > 0) {
  console.error('Public repository check failed:')
  for (const err of errors) {
    console.error(`- ${err}`)
  }
  process.exit(1)
}

console.log('Public repository check passed.')
