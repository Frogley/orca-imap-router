import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import {
  DefaultOrcaCliClient,
  OrcaCliError,
  buildHandoffArgs,
  createSpawnProcessRunner,
  type ProcessRunRequest,
  type ProcessRunResult
} from './orca-cli.ts'

function makeOkResult(stdout: string): ProcessRunResult {
  return {
    exitCode: 0,
    signal: null,
    stdout,
    stderr: '',
    timedOut: false,
    outputLimitExceeded: false
  }
}

test('parses verified bot list and chat list envelopes, filters remote/closed items, and strips internal fields', async () => {
  const seenRequests: ProcessRunRequest[] = []
  const client = new DefaultOrcaCliClient({
    executable: 'orca',
    verifyTargetBeforeSend: false,
    runner: async (req) => {
      seenRequests.push(req)
      if (req.args[0] === 'bot' && req.args[1] === 'list') {
        return makeOkResult(
          JSON.stringify({
            id: 'req-1',
            ok: true,
            result: {
              bots: [
                {
                  id: 'b-local',
                  name: 'helper',
                  agent: 'demo',
                  paused: false,
                  linked: [],
                  specialty: 'secret-specialty',
                  chats: { count: 1, home: true }
                },
                {
                  id: 'b-linked-arr',
                  name: 'linked-local',
                  agent: 'demo',
                  paused: false,
                  linked: ['peer-a'],
                  specialty: 'hidden',
                  chats: { count: 2, home: false }
                },
                {
                  id: 'b-remote',
                  name: 'remote-bot',
                  agent: 'demo',
                  paused: false,
                  linked: [],
                  onClient: 'paired-host'
                },
                {
                  id: 'b-unreach',
                  name: 'offline-bot',
                  agent: 'demo',
                  paused: false,
                  linked: []
                },
                {
                  id: 'b-bad',
                  name: '',
                  paused: 'no'
                }
              ],
              unreachable: ['offline-bot']
            },
            _meta: { trace: 'hidden' }
          })
        )
      }
      return makeOkResult(
        JSON.stringify({
          id: 'req-2',
          ok: true,
          result: {
            bot: 'helper',
            chats: [
              {
                id: 'chat-open',
                title: 'Open Chat',
                lastActivityAt: '2026-12-26T00:00:00Z',
                lastAsked: 'sensitive-asked',
                lastSaid: 'sensitive-said',
                home: true,
                homeOf: 'helper',
                self: false,
                closed: false
              },
              {
                id: 'chat-closed',
                title: 'Closed Chat',
                home: false,
                self: false,
                closed: true
              }
            ]
          },
          _meta: { raw: true }
        })
      )
    }
  })

  const botRes = await client.listBotsWithWarnings()
  assert.deepEqual(botRes.bots, [
    { id: 'b-local', name: 'helper', paused: false, linked: false },
    { id: 'b-linked-arr', name: 'linked-local', paused: false, linked: true }
  ])
  assert.equal('specialty' in botRes.bots[0], false)
  assert.equal('chats' in botRes.bots[0], false)
  assert.ok(botRes.warnings.length >= 3)

  const chats = await client.listBotChats('helper')
  assert.deepEqual(chats, [
    { id: 'chat-open', title: 'Open Chat', home: true, self: false }
  ])
  assert.equal('lastAsked' in chats[0], false)
  assert.equal('lastSaid' in chats[0], false)
  assert.equal(seenRequests[1].args[2], '--bot')
  assert.equal(seenRequests[1].args[3], 'helper')
})

test('distinguishes empty arrays from malformed envelopes and schema mismatches', async () => {
  const emptyClient = new DefaultOrcaCliClient({
    runner: async () =>
      makeOkResult(JSON.stringify({ id: 'e-1', ok: true, result: { bots: [], unreachable: [] } }))
  })
  assert.deepEqual(await emptyClient.listBots(), [])

  const badJsonClient = new DefaultOrcaCliClient({
    runner: async () => makeOkResult('{not-json')
  })
  await assert.rejects(
    () => badJsonClient.listBots(),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'cli_invalid_json'
  )

  const badEnvelopeClient = new DefaultOrcaCliClient({
    runner: async () => makeOkResult(JSON.stringify({ ok: true, result: { bots: [] } }))
  })
  await assert.rejects(
    () => badEnvelopeClient.listBots(),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'cli_invalid_envelope'
  )

  const mismatchClient = new DefaultOrcaCliClient({
    runner: async () => makeOkResult(JSON.stringify({ id: 'e-2', ok: true, result: { items: [] } }))
  })
  await assert.rejects(
    () => mismatchClient.listBots(),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'cli_schema_mismatch'
  )
})

test('builds non-shell argv for all Bot modes, Session target, and --retry-request', () => {
  const newArgs = buildHandoffArgs({
    kind: 'bot',
    botName: 'helper',
    chatMode: 'new',
    subject: 'line1\nline2',
    body: 'hello'
  })
  assert.deepEqual(newArgs, [
    'orchestration',
    'send',
    '--to',
    'bot:helper',
    '--type',
    'handoff',
    '--chat',
    'new',
    '--subject',
    'line1 line2',
    '--body-file',
    '-',
    '--json'
  ])

  const homeArgs = buildHandoffArgs({
    kind: 'bot',
    botName: 'helper',
    chatMode: 'home',
    subject: 'Home Note',
    body: 'hello'
  })
  assert.equal(homeArgs.includes('--chat'), false)

  const existingArgs = buildHandoffArgs({
    kind: 'bot',
    botName: 'helper',
    chatMode: 'existing',
    chatId: 'chat-42',
    subject: 'Existing',
    body: 'hello',
    retryRequestId: 'req-replay-99'
  })
  assert.ok(existingArgs.includes('chat-42'))
  assert.ok(existingArgs.includes('--retry-request'))
  assert.ok(existingArgs.includes('req-replay-99'))

  const sessionArgs = buildHandoffArgs({
    kind: 'session',
    sessionId: 'sess-123',
    subject: 'Session',
    body: 'hello'
  })
  assert.equal(sessionArgs[3], 'orca_session_id:sess-123')

  assert.throws(
    () =>
      buildHandoffArgs({
        kind: 'bot',
        botName: '--inject',
        chatMode: 'new',
        subject: 'Bad',
        body: 'x'
      }),
    OrcaCliError
  )
})

test('classifies sendHandoff outcomes without trusting exitCode=0 alone', async () => {
  const accepted = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () =>
      makeOkResult(
        JSON.stringify({
          id: 'env-1',
          ok: true,
          result: { receiptId: 'rcpt-1', retryRequestId: 'retry-1' }
        })
      )
  })
  assert.deepEqual(
    await accepted.sendHandoff({
      kind: 'bot',
      botName: 'helper',
      chatMode: 'home',
      subject: 'Sub',
      body: 'Body'
    }),
    { status: 'accepted', receiptId: 'rcpt-1', requestId: 'retry-1' }
  )

  // B04: contradictory/negative flags or statuses MUST override messageId/receiptId.
  for (const badPayload of [
    { sent: false, messageId: 'm-1' },
    { queued: false, receiptId: 'r-1' },
    { status: 'cancelled', messageId: 'm-2' }
  ]) {
    const c = new DefaultOrcaCliClient({
      verifyTargetBeforeSend: false,
      runner: async () => makeOkResult(JSON.stringify({ id: 'env-bad', ok: true, result: badPayload }))
    })
    const res = await c.sendHandoff({ kind: 'session', sessionId: 'sess-1', subject: 'Sub', body: 'Body' })
    assert.equal(res.status, 'failed', `Expected ${JSON.stringify(badPayload)} to be failed`)
  }

  // R05: error messages must be fixed/redacted without leaking raw stderr emails/tokens/paths.
  const leakyClient = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () => ({
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({ id: 'env-leak', ok: false, error: 'user@example.invalid token=abc123456' }),
      stderr: `${'sk'}-testredacted1234567890`,
      timedOut: false,
      outputLimitExceeded: false
    })
  })
  const leakRes = await leakyClient.sendHandoff({ kind: 'session', sessionId: 'sess-1', subject: 'Sub', body: 'Body' })
  assert.equal(leakRes.status, 'failed')
  if (leakRes.status === 'failed') {
    assert.equal(leakRes.error.includes('user@example.invalid'), false)
    assert.equal(leakRes.error.includes('abc123456'), false)
    assert.equal(leakRes.error.includes('testredacted1234567890'), false)
  }

  // M12: verifyTargetBeforeSend defaults to true and rejects unknown bot/closed chat before send.
  const calls: string[] = []
  const verifiedDefault = new DefaultOrcaCliClient({
    runner: async (req) => {
      calls.push(req.args.join(' '))
      if (req.args[0] === 'bot' && req.args[1] === 'list') {
        return makeOkResult(
          JSON.stringify({
            id: 'v-1',
            ok: true,
            result: { bots: [{ id: 'b1', name: 'local-bot', agent: 'demo', paused: false, linked: [] }], unreachable: [] }
          })
        )
      }
      if (req.args[0] === 'bot' && req.args[1] === 'chats') {
        return makeOkResult(
          JSON.stringify({
            id: 'v-2',
            ok: true,
            result: { bot: 'local-bot', chats: [{ id: 'c-open', title: 'Open', home: false, self: false, closed: false }] }
          })
        )
      }
      return makeOkResult(JSON.stringify({ id: 'v-3', ok: true, result: { accepted: true, receiptId: 'r-v' } }))
    }
  })
  const badBot = await verifiedDefault.sendHandoff({ kind: 'bot', botName: 'ghost', chatMode: 'home', subject: 's', body: 'b' })
  assert.equal(badBot.status, 'failed')
  const closedChat = await verifiedDefault.sendHandoff({ kind: 'bot', botName: 'local-bot', chatMode: 'existing', chatId: 'c-closed', subject: 's', body: 'b' })
  assert.equal(closedChat.status, 'failed')
  const okSend = await verifiedDefault.sendHandoff({ kind: 'bot', botName: 'local-bot', chatMode: 'existing', chatId: 'c-open', subject: 's', body: 'b' })
  assert.equal(okSend.status, 'accepted')
  assert.equal(calls.filter((c) => c.startsWith('orchestration send')).length, 1)

  // B04: exitCode 0 with empty object `{}` must be uncertain, NOT accepted.
  const emptyObjResult = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () => makeOkResult(JSON.stringify({ id: 'env-empty', ok: true, result: {} }))
  })
  assert.equal(
    (await emptyObjResult.sendHandoff({ kind: 'session', sessionId: 'sess-1', subject: 'Sub', body: 'Body' })).status,
    'uncertain'
  )

  // B04: `{ accepted: false }` must be failed, NOT accepted.
  const rejectedResult = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () => makeOkResult(JSON.stringify({ id: 'env-rej', ok: true, result: { accepted: false } }))
  })
  assert.equal(
    (await rejectedResult.sendHandoff({ kind: 'session', sessionId: 'sess-1', subject: 'Sub', body: 'Body' })).status,
    'failed'
  )

  // B04 + M15: `{ status: 'unknown', requestId: 'q' }` must be uncertain without guessing generic requestId is replayable.
  const unknownResult = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () =>
      makeOkResult(JSON.stringify({ id: 'env-unk', ok: true, result: { status: 'unknown', requestId: 'q' } }))
  })
  const unkRes = await unknownResult.sendHandoff({ kind: 'session', sessionId: 'sess-1', subject: 'Sub', body: 'Body' })
  assert.equal(unkRes.status, 'uncertain')
  if (unkRes.status === 'uncertain') {
    assert.equal(unkRes.requestId, undefined)
  }

  // M15: uncertain status with explicit retryRequestId preserves it for replay.
  const replayableUncertain = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () =>
      makeOkResult(
        JSON.stringify({
          id: 'env-rep',
          ok: true,
          result: { status: 'unknown', retryRequestId: 'retry-9' }
        })
      )
  })
  const repRes = await replayableUncertain.sendHandoff({ kind: 'session', sessionId: 'sess-1', subject: 'Sub', body: 'Body' })
  assert.equal(repRes.status, 'uncertain')
  if (repRes.status === 'uncertain') {
    assert.equal(repRes.requestId, 'retry-9')
  }

  // M13: custom env passed to client is filtered through the allowlist before hitting runner.
  let seenEnv: NodeJS.ProcessEnv | undefined
  const envClient = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    env: { PATH: '/usr/bin', SECRET_TOKEN: 'must-not-leak', ORCA_REMOTE_HOST: 'evil' },
    runner: async (req) => {
      seenEnv = req.env
      return makeOkResult(JSON.stringify({ id: 'env-e', ok: true, result: { accepted: true } }))
    }
  })
  await envClient.sendHandoff({ kind: 'session', sessionId: 's', subject: 'x', body: 'y' })
  assert.equal(seenEnv?.SECRET_TOKEN, undefined)
  assert.equal(seenEnv?.ORCA_REMOTE_HOST, undefined)
  assert.equal(seenEnv?.PATH, '/usr/bin')

  // exitCode 0 with missing result object must be uncertain, NOT accepted.
  const missingResult = new DefaultOrcaCliClient({
    runner: async () => makeOkResult(JSON.stringify({ id: 'env-2', ok: true }))
  })
  const mRes = await missingResult.sendHandoff({
    kind: 'session',
    sessionId: 'sess-1',
    subject: 'Sub',
    body: 'Body'
  })
  assert.equal(mRes.status, 'uncertain')
  if (mRes.status === 'uncertain') {
    assert.equal(mRes.errorCode, 'cli_schema_mismatch')
  }

  const timedOut = new DefaultOrcaCliClient({
    runner: async () => ({
      exitCode: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
      timedOut: true,
      outputLimitExceeded: false
    })
  })
  assert.equal(
    (await timedOut.sendHandoff({ kind: 'session', sessionId: 's', subject: 'x', body: 'y' })).status,
    'uncertain'
  )

  const targetClosed = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () => ({
      exitCode: 1,
      signal: null,
      stdout: JSON.stringify({ id: 'env-3', ok: false, error: 'chat is closed' }),
      stderr: '',
      timedOut: false,
      outputLimitExceeded: false
    })
  })
  const closedRes = await targetClosed.sendHandoff({
    kind: 'bot',
    botName: 'helper',
    chatMode: 'existing',
    chatId: 'c-1',
    subject: 'x',
    body: 'y'
  })
  assert.equal(closedRes.status, 'failed')
  if (closedRes.status === 'failed') {
    assert.equal(closedRes.errorCode, 'target_unavailable')
  }

  const outputLimit = new DefaultOrcaCliClient({
    runner: async () => ({
      exitCode: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
      timedOut: false,
      outputLimitExceeded: true
    })
  })
  const limitRes = await outputLimit.sendHandoff({
    kind: 'session',
    sessionId: 's',
    subject: 'x',
    body: 'y'
  })
  assert.equal(limitRes.status, 'uncertain')
  if (limitRes.status === 'uncertain') {
    assert.equal(limitRes.errorCode, 'cli_output_limit')
  }
})

test('spawns real executable via ORCA_CLI_COMMAND with shell:false and transfers UTF-8 stdin cleanly', async () => {
  const dir = path.join(process.cwd(), '.test-artifacts', 'phase2', `cli-spawn-${Date.now()}`)
  await fs.mkdir(dir, { recursive: true })
  const fakeCliPath = path.join(dir, 'fake orca cli.mjs')
  await fs.writeFile(
    fakeCliPath,
    [
      '#!/usr/bin/env node',
      'let body = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => body += c);',
      'process.stdin.on("end", () => {',
      '  const out = { id: "spawn-1", ok: true, result: { receiptId: "r-ok", len: body.length, args: process.argv.slice(2) } };',
      '  process.stdout.write(JSON.stringify(out));',
      '});'
    ].join('\n'),
    { mode: 0o755 }
  )

  const prev = process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND = fakeCliPath
  try {
    const client = new DefaultOrcaCliClient({ sendTimeoutMs: 5000, verifyTargetBeforeSend: false })
    const res = await client.sendHandoff({
      kind: 'bot',
      botName: 'demo',
      chatMode: 'new',
      subject: '中文主题 $(echo nope)',
      body: '你好，这是通过 stdin 传递的长正文 $(touch /tmp/nope)'
    })
    assert.equal(res.status, 'accepted')
    if (res.status === 'accepted') {
      assert.equal(res.receiptId, 'r-ok')
    }
  } finally {
    if (prev === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prev
  }
})

test('M14 settles runner promptly even when grandchild keeps inherited stdout pipe open after exit', async () => {
  const dir = path.join(process.cwd(), '.test-artifacts', 'phase2', `cli-pipe-${Date.now()}`)
  await fs.mkdir(dir, { recursive: true })
  const scriptPath = path.join(dir, 'hold-pipe.mjs')
  await fs.writeFile(
    scriptPath,
    [
      '#!/usr/bin/env node',
      'import { spawn } from "node:child_process";',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });',
      'child.unref();',
      'process.exit(0);'
    ].join('\n'),
    { mode: 0o755 }
  )
  const runner = createSpawnProcessRunner({ postExitGraceMs: 100 })
  const started = Date.now()
  const res = await runner({
    executable: scriptPath,
    args: [],
    timeoutMs: 2000,
    maxStdoutBytes: 64 * 1024,
    maxStderrBytes: 64 * 1024
  })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 800, `Expected prompt settlement (<800ms), got ${elapsed}ms`)
  assert.equal(res.timedOut, false)
  assert.equal(res.exitCode, 0)
})

test('bounds receiptId length to 256 characters and strips control characters', async () => {
  const giantReceipt = `rcpt-\n\r\t-${'x'.repeat(500)}`
  const client = new DefaultOrcaCliClient({
    verifyTargetBeforeSend: false,
    runner: async () =>
      makeOkResult(
        JSON.stringify({
          id: 'env-rcpt',
          ok: true,
          result: { accepted: true, receiptId: giantReceipt }
        })
      )
  })
  const res = await client.sendHandoff({
    kind: 'session',
    sessionId: 'sess-1',
    subject: 'Sub',
    body: 'Body'
  })
  assert.equal(res.status, 'accepted')
  if (res.status === 'accepted') {
    assert.ok(res.receiptId)
    assert.ok(res.receiptId.length <= 256)
    assert.equal(/[\x00-\x1f\x7f]/.test(res.receiptId), false)
  }
})
