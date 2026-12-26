import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ImapError } from './imap.ts'
import {
  DEFAULT_BACKOFF_MS,
  ImapSessionManager,
  type ImapSessionClientLike,
  type ImapSessionSnapshot
} from './session.ts'

function createFakeClient(overrides: Partial<ImapSessionClientLike> = {}): ImapSessionClientLike {
  return {
    supportsIdle: false,
    async connect() {},
    async login() {},
    async examine(folder) {
      return { folder, exists: 0, uidValidity: 1, uidNext: 1 }
    },
    async idle() {
      return 'aborted'
    },
    async close() {},
    destroy() {},
    ...overrides
  }
}

test('auto mode falls back honestly to polling when server lacks IDLE capability', async () => {
  const controller = new AbortController()
  const sleeps: number[] = []
  const ticks: string[] = []
  const states: ImapSessionSnapshot[] = []
  const fixedNow = Date.parse('2026-12-15T10:00:00.000Z')

  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: true,
      syncMode: 'auto',
      pollIntervalMinutes: 7,
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      createClient: () => createFakeClient({ supportsIdle: false }),
      sleep: async (ms) => {
        sleeps.push(ms)
        if (sleeps.length >= 2) controller.abort()
      }
    },
    {
      onStateChange: (snap) => states.push(snap),
      onSyncTick: async ({ reason }) => {
        ticks.push(reason)
      }
    }
  )

  await manager.start(controller.signal)
  const final = manager.getSnapshot()
  assert.equal(final.state, 'stopped')
  assert.equal(final.idleSupported, false)
  assert.equal(final.effectiveMode, 'poll')
  assert.equal(final.effectiveModeReason, 'server_no_idle')
  assert.deepEqual(sleeps, [7 * 60 * 1000, 7 * 60 * 1000])
  assert.deepEqual(ticks, ['initial', 'poll'])
  assert.ok(states.some((s) => s.state === 'polling'))
})

test('auto mode uses IDLE when supported and downgrades to polling if IDLE is rejected', async () => {
  const controller = new AbortController()
  let sleepCount = 0
  const modes: string[] = []

  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: true,
      syncMode: 'auto',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () =>
        createFakeClient({
          supportsIdle: true,
          async idle() {
            throw new ImapError('command_rejected', 'IDLE rejected: NO disabled')
          }
        }),
      sleep: async () => {
        sleepCount += 1
        controller.abort()
      }
    },
    {
      onStateChange: (snap) => {
        if (snap.state === 'idling' || snap.state === 'polling') {
          modes.push(`${snap.state}:${snap.effectiveModeReason}`)
        }
      }
    }
  )

  await manager.start(controller.signal)
  assert.ok(modes.includes('idling:server_supports_idle'))
  assert.ok(modes.includes('polling:idle_rejected'))
  assert.equal(sleepCount, 1)
})

test('manual mode never opens background connections', async () => {
  let created = 0
  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'manual',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () => {
        created += 1
        return createFakeClient()
      }
    }
  )

  await manager.start()
  assert.equal(created, 0)
  assert.equal(manager.getSnapshot().effectiveMode, 'manual')
  assert.equal(manager.getSnapshot().effectiveModeReason, 'manual_only')
})

test('auth failure pauses loop in auth_failed state without infinite reconnect', async () => {
  let attempts = 0
  const sleeps: number[] = []
  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'bad',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () =>
        createFakeClient({
          async login() {
            attempts += 1
            throw new ImapError('auth_failed', 'LOGIN failed: invalid credentials')
          }
        }),
      sleep: async (ms) => {
        sleeps.push(ms)
      }
    }
  )

  await manager.start()
  assert.equal(attempts, 1)
  assert.equal(sleeps.length, 0)
  assert.equal(manager.getSnapshot().state, 'auth_failed')
})

test('retries transient disconnects with exponential backoff sequence and jitter', async () => {
  const controller = new AbortController()
  const delays: number[] = []
  let connects = 0

  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () =>
        createFakeClient({
          async connect() {
            connects += 1
            throw new ImapError('connection_closed', 'socket reset')
          }
        }),
      random: () => 0.5, // neutral jitter factor = 1.0
      sleep: async (ms) => {
        delays.push(ms)
        if (delays.length >= 6) controller.abort()
      }
    }
  )

  await manager.start(controller.signal)
  assert.equal(connects, 6)
  assert.deepEqual(delays, [
    ...DEFAULT_BACKOFF_MS,
    DEFAULT_BACKOFF_MS[DEFAULT_BACKOFF_MS.length - 1]
  ])
})

test('rejects pollIntervalMinutes outside 1..1440', () => {
  assert.throws(
    () =>
      new ImapSessionManager(
        {
          host: 'imap.example.invalid',
          port: 993,
          tlsMode: 'tls',
          username: 'user@example.invalid',
          password: 'secret',
          sendImapId: false,
          syncMode: 'poll',
          pollIntervalMinutes: 0,
          folders: ['INBOX']
        },
        { createClient: () => createFakeClient() }
      ),
    RangeError
  )
})

test('stop() aborts active IDLE wait and destroys client promptly', async () => {
  let destroyed = false
  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'auto',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () =>
        createFakeClient({
          supportsIdle: true,
          idle: (signal) =>
            new Promise((resolve) => {
              signal.addEventListener('abort', () => resolve('aborted'), { once: true })
            }),
          destroy: () => {
            destroyed = true
          }
        })
    }
  )

  const loop = manager.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await manager.stop(500)
  await loop
  assert.equal(destroyed, true)
  assert.equal(manager.getSnapshot().state, 'stopped')
})

test('configured poll mode ignores server IDLE capability honestly', async () => {
  const controller = new AbortController()
  let idleCalls = 0
  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 10,
      folders: ['INBOX', 'Reports']
    },
    {
      createClient: () =>
        createFakeClient({
          supportsIdle: true,
          async idle() {
            idleCalls += 1
            return 'new_mail'
          }
        }),
      sleep: async () => {
        controller.abort()
      }
    }
  )

  await manager.start(controller.signal)
  assert.equal(idleCalls, 0)
  assert.equal(manager.getSnapshot().effectiveMode, 'poll')
  assert.equal(manager.getSnapshot().effectiveModeReason, 'configured_poll')
})

test('does not reset backoff until initial sync succeeds and releases failed client before sleeping', async () => {
  const controller = new AbortController()
  const events: string[] = []
  const delays: number[] = []

  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () =>
        createFakeClient({
          destroy: () => {
            events.push('destroy')
          }
        }),
      random: () => 0.5,
      sleep: async (ms) => {
        events.push(`sleep:${ms}`)
        delays.push(ms)
        if (delays.length >= 3) controller.abort()
      }
    },
    {
      onSyncTick: async () => {
        events.push('sync-fail')
        throw new Error('transient sync error')
      }
    }
  )

  await manager.start(controller.signal)
  assert.deepEqual(delays, [5_000, 15_000, 45_000])
  assert.ok(events.indexOf('destroy') < events.indexOf('sleep:5000'))
})

test('retries temporary LOGIN command_rejected failures instead of entering auth_failed', async () => {
  const controller = new AbortController()
  let attempts = 0
  const manager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () =>
        createFakeClient({
          async login() {
            attempts += 1
            throw new ImapError('command_rejected', 'NO [UNAVAILABLE] busy')
          }
        }),
      sleep: async () => {
        controller.abort()
      }
    }
  )

  await manager.start(controller.signal)
  assert.equal(attempts, 1)
  assert.equal(manager.getSnapshot().state, 'stopped')
})

test('bounds single-folder IDLE by pollIntervalMinutes and switches multi-folder auto mode to polling', async () => {
  const singleAbort = new AbortController()
  const idleTimeouts: number[] = []
  const fixedNow = Date.parse('2026-12-15T10:00:00.000Z')

  const singleManager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'auto',
      pollIntervalMinutes: 1,
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      createClient: () =>
        createFakeClient({
          supportsIdle: true,
          async idle(_signal, timeoutMs) {
            idleTimeouts.push(timeoutMs ?? -1)
            singleAbort.abort()
            return 'aborted'
          }
        })
    }
  )

  await singleManager.start(singleAbort.signal)
  assert.deepEqual(idleTimeouts, [60_000])

  const multiAbort = new AbortController()
  let multiIdleCalls = 0
  const multiManager = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'auto',
      pollIntervalMinutes: 2,
      folders: ['INBOX', 'Archive']
    },
    {
      createClient: () =>
        createFakeClient({
          supportsIdle: true,
          async idle() {
            multiIdleCalls += 1
            return 'new_mail'
          }
        }),
      sleep: async () => {
        multiAbort.abort()
      }
    }
  )

  await multiManager.start(multiAbort.signal)
  assert.equal(multiIdleCalls, 0)
  assert.equal(multiManager.getSnapshot().effectiveMode, 'poll')
  assert.equal(multiManager.getSnapshot().effectiveModeReason, 'multi_folder_poll')
  assert.equal(multiManager.getSnapshot().idleFolder, null)
})

test('enqueueTask interrupts IDLE cleanly, runs serially with generic client, and re-EXAMINEs before resuming', async () => {
  const events: string[] = []
  let enterCount = 0
  let resolveSecondIdle!: () => void
  const secondIdleEntered = new Promise<void>((resolve) => {
    resolveSecondIdle = resolve
  })

  type CustomClient = ImapSessionClientLike & { customTag: string }
  const manager = new ImapSessionManager<CustomClient>(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'auto',
      pollIntervalMinutes: 5,
      folders: ['INBOX']
    },
    {
      createClient: () => ({
        customTag: 'ok',
        supportsIdle: true,
        async connect() {},
        async login() {},
        async examine(folder) {
          events.push(`examine:${folder}`)
          return { folder, exists: 0, uidValidity: 1, uidNext: 1 }
        },
        async idle(signal) {
          enterCount += 1
          events.push(`idle:${enterCount}`)
          if (enterCount === 2) resolveSecondIdle()
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve('aborted'), { once: true })
          })
        },
        async close() {},
        destroy() {}
      })
    }
  )

  const loop = manager.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await manager.enqueueTask(async ({ client }) => {
    events.push(`task:${client.customTag}`)
  })
  await secondIdleEntered
  await manager.stop(500)
  await loop

  assert.ok(events.includes('idle:1'))
  assert.ok(events.includes('task:ok'))
  assert.ok(events.indexOf('task:ok') < events.indexOf('idle:2'))
  assert.ok(events.lastIndexOf('examine:INBOX') < events.indexOf('idle:2'))
})
