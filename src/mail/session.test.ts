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

test('retries queued manual task immediately with zero backoff when idle polling socket disconnected', async () => {
  const events: string[] = []
  const backoffSleeps: number[] = []
  const fixedNow = Date.parse('2026-12-27T02:00:00.000Z')
  let clientSeq = 0
  let taskAttempts = 0
  let wakePollSleep!: () => void
  const enteredPolling = new Promise<void>((resolve) => {
    wakePollSleep = resolve
  })
  let resolveSecondInitialSync!: () => void
  const secondInitialSyncDone = new Promise<void>((resolve) => {
    resolveSecondInitialSync = resolve
  })

  const manager = new ImapSessionManager<{ connId: number } & ImapSessionClientLike>(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: true,
      syncMode: 'poll',
      pollIntervalMinutes: 10,
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      createClient: () => {
        clientSeq += 1
        const connId = clientSeq
        return {
          connId,
          supportsIdle: false,
          async connect() {
            events.push(`connect:${connId}`)
          },
          async login() {
            events.push(`login:${connId}`)
          },
          async examine(folder) {
            events.push(`examine:${connId}:${folder}`)
            return { folder, exists: 0, uidValidity: 1, uidNext: 1 }
          },
          async idle() {
            return 'aborted'
          },
          async close() {},
          destroy() {
            events.push(`destroy:${connId}`)
          }
        }
      },
      sleep: async (ms, signal) => {
        if (ms === 10 * 60 * 1000) {
          events.push('poll-sleep-start')
          wakePollSleep()
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          events.push('poll-sleep-end')
          return
        }
        backoffSleeps.push(ms)
      }
    },
    {
      onSyncTick: async ({ client, reason }) => {
        events.push(`sync:${client.connId}:${reason}`)
        if (client.connId === 2 && reason === 'initial') {
          resolveSecondInitialSync()
        }
      }
    }
  )

  const loop = manager.start()
  await enteredPolling

  await manager.enqueueTask(async ({ client }) => {
    taskAttempts += 1
    events.push(`task-attempt:${taskAttempts}:conn:${client.connId}`)
    if (client.connId === 1) {
      throw new ImapError('connection_closed', 'IMAP connection closed by peer')
    }
  })

  await secondInitialSyncDone
  assert.equal(taskAttempts, 2)
  assert.deepEqual(backoffSleeps, [])
  assert.ok(events.indexOf('task-attempt:1:conn:1') < events.indexOf('destroy:1'))
  assert.ok(events.indexOf('destroy:1') < events.indexOf('connect:2'))
  // Retried manual task runs immediately on fresh connection before initial sync.
  assert.ok(events.indexOf('sync:2:initial') >= 0)
  assert.ok(events.indexOf('task-attempt:2:conn:2') < events.indexOf('sync:2:initial'))
  assert.equal(manager.getSnapshot().attempt, 0)

  await manager.stop(500)
  await loop
})

test('retries queued manual task immediately with zero backoff when IDLE DONE disconnects', async () => {
  const backoffSleeps: number[] = []
  const events: string[] = []
  const fixedNow = Date.parse('2026-12-27T02:00:00.000Z')
  let connSeq = 0
  let resolveIdleEntered!: () => void
  const idleEntered = new Promise<void>((resolve) => {
    resolveIdleEntered = resolve
  })

  const manager = new ImapSessionManager<{ connId: number } & ImapSessionClientLike>(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'auto',
      pollIntervalMinutes: 10,
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      createClient: () => {
        connSeq += 1
        const connId = connSeq
        return {
          connId,
          supportsIdle: true,
          supportsWakeSignal: true,
          async connect() {
            events.push(`connect:${connId}`)
          },
          async login() {},
          async examine(folder) {
            return { folder, exists: 0, uidValidity: 1, uidNext: 1 }
          },
          async idle(signal, _timeoutMs, wakeSignal) {
            if (connId === 1) {
              resolveIdleEntered()
              await new Promise<void>((resolve) => {
                const done = () => resolve()
                if (signal.aborted || wakeSignal?.aborted) return done()
                signal.addEventListener('abort', done, { once: true })
                wakeSignal?.addEventListener('abort', done, { once: true })
              })
              if (wakeSignal?.aborted) {
                throw new ImapError('connection_closed', 'socket dropped during IDLE DONE')
              }
              return 'aborted'
            }
            return new Promise((resolve) => {
              if (signal.aborted) return resolve('aborted')
              signal.addEventListener('abort', () => resolve('aborted'), { once: true })
            })
          },
          async close() {},
          destroy() {
            events.push(`destroy:${connId}`)
          }
        }
      },
      sleep: async (ms) => {
        backoffSleeps.push(ms)
      }
    }
  )

  const loop = manager.start()
  await idleEntered
  await manager.enqueueTask(async ({ client }) => {
    events.push(`task:conn:${client.connId}`)
  })

  assert.equal(connSeq, 2)
  assert.deepEqual(backoffSleeps, [])
  assert.ok(events.includes('task:conn:2'))
  await manager.stop(500)
  await loop
})

test('rejects retried manual task without infinite loop when second attempt or reconnect fails', async () => {
  const fixedNow = Date.parse('2026-12-27T02:00:00.000Z')

  // Case A: fresh reconnected session still throws connection_closed during task execution.
  const backoffDelaysA: number[] = []
  let taskAttemptsA = 0
  let resolvePollingA!: () => void
  const enteredPollingA = new Promise<void>((resolve) => {
    resolvePollingA = resolve
  })
  let resolveBackoffA!: () => void
  const sawBackoffA = new Promise<void>((resolve) => {
    resolveBackoffA = resolve
  })

  const managerA = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 10,
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      random: () => 0.5,
      createClient: () => createFakeClient({ supportsIdle: false }),
      sleep: async (ms, signal) => {
        if (ms === 10 * 60 * 1000) {
          resolvePollingA()
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return
        }
        backoffDelaysA.push(ms)
        resolveBackoffA()
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    }
  )

  const loopA = managerA.start()
  await enteredPollingA
  await assert.rejects(
    () =>
      managerA.enqueueTask(async () => {
        taskAttemptsA += 1
        throw new ImapError('connection_closed', 'still closed')
      }),
    (err: unknown) => err instanceof ImapError && err.code === 'connection_closed'
  )
  await sawBackoffA
  assert.equal(taskAttemptsA, 2)
  assert.deepEqual(backoffDelaysA, [5_000])
  await managerA.stop(500)
  await loopA

  // Case B: immediate zero-backoff reconnect itself fails at connect().
  const backoffDelaysB: number[] = []
  let connectsB = 0
  let resolvePollingB!: () => void
  const enteredPollingB = new Promise<void>((resolve) => {
    resolvePollingB = resolve
  })
  let resolveBackoffB!: () => void
  const sawBackoffB = new Promise<void>((resolve) => {
    resolveBackoffB = resolve
  })

  const managerB = new ImapSessionManager(
    {
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'tls',
      username: 'user@example.invalid',
      password: 'secret',
      sendImapId: false,
      syncMode: 'poll',
      pollIntervalMinutes: 10,
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      random: () => 0.5,
      createClient: () => {
        connectsB += 1
        const idx = connectsB
        return createFakeClient({
          supportsIdle: false,
          async connect() {
            if (idx >= 2) {
              throw new ImapError('timeout', 'reconnect timed out')
            }
          }
        })
      },
      sleep: async (ms, signal) => {
        if (ms === 10 * 60 * 1000) {
          resolvePollingB()
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return
        }
        backoffDelaysB.push(ms)
        resolveBackoffB()
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    }
  )

  const loopB = managerB.start()
  await enteredPollingB
  await assert.rejects(
    () =>
      managerB.enqueueTask(async () => {
        throw new ImapError('connection_closed', 'stale idle socket')
      }),
    (err: unknown) => err instanceof ImapError && err.code === 'timeout'
  )
  await sawBackoffB
  assert.equal(connectsB, 2)
  assert.deepEqual(backoffDelaysB, [5_000])
  await managerB.stop(500)
  await loopB
})

test('restore EXAMINE failure after manual task completes does not reject the resolved task', async () => {
  const fixedNow = Date.parse('2026-12-27T02:00:00.000Z')
  let examineCount = 0
  let taskCompleted = false
  let resolvePolling!: () => void
  const enteredPolling = new Promise<void>((resolve) => {
    resolvePolling = resolve
  })
  let resolveReconnectBackoff!: () => void
  const sawReconnectBackoff = new Promise<void>((resolve) => {
    resolveReconnectBackoff = resolve
  })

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
      folders: ['INBOX']
    },
    {
      now: () => fixedNow,
      random: () => 0.5,
      createClient: () =>
        createFakeClient({
          supportsIdle: false,
          async examine(folder) {
            examineCount += 1
            if (examineCount === 2) {
              throw new ImapError('connection_closed', 'dropped while restoring examine')
            }
            return { folder, exists: 0, uidValidity: 1, uidNext: 1 }
          }
        }),
      sleep: async (ms, signal) => {
        if (ms === 10 * 60 * 1000) {
          resolvePolling()
        } else {
          resolveReconnectBackoff()
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    }
  )

  const loop = manager.start()
  await enteredPolling
  await manager.enqueueTask(async () => {
    taskCompleted = true
  })
  await sawReconnectBackoff
  assert.equal(taskCompleted, true)
  assert.equal(examineCount, 2)
  assert.equal(manager.getSnapshot().state, 'reconnecting')
  await manager.stop(500)
  await loop
})
