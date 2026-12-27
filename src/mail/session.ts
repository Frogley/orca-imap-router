import {
  DEFAULT_POLL_INTERVAL_MINUTES,
  MAX_POLL_INTERVAL_MINUTES,
  MIN_POLL_INTERVAL_MINUTES,
  type EffectiveSyncMode,
  type SyncMode,
  type TlsMode
} from '../types.ts'
import { ImapError, type ImapExamineResult, type ImapIdleResult } from './imap.ts'

export const DEFAULT_BACKOFF_MS: readonly number[] = [
  5_000,
  15_000,
  45_000,
  120_000,
  300_000
]

export const DEFAULT_IDLE_REFRESH_MS = 15 * 60 * 1000

export type SessionState =
  | 'stopped'
  | 'connecting'
  | 'authenticating'
  | 'examining'
  | 'ready'
  | 'idling'
  | 'polling'
  | 'reconnecting'
  | 'auth_failed'

export type EffectiveModeReason =
  | 'manual_only'
  | 'configured_poll'
  | 'server_supports_idle'
  | 'server_no_idle'
  | 'idle_rejected'
  | 'multi_folder_poll'

export type ImapSessionClientLike = {
  readonly supportsIdle: boolean
  readonly supportsWakeSignal?: boolean
  connect(signal?: AbortSignal): Promise<void>
  login(username: string, password: string, sendImapId: boolean): Promise<void>
  examine(folder: string): Promise<ImapExamineResult>
  idle(signal: AbortSignal, timeoutMs?: number, wakeSignal?: AbortSignal): Promise<ImapIdleResult>
  close(): Promise<void>
  destroy(): void
}

export type ImapSessionConfig = {
  host: string
  port: number
  tlsMode: TlsMode
  username: string
  password: string
  sendImapId: boolean
  syncMode: SyncMode
  pollIntervalMinutes?: number
  folders: readonly string[]
  proxyUrl?: string
  idleRefreshMs?: number
  backoffMs?: readonly number[]
}

export type ImapSessionSnapshot = {
  state: SessionState
  syncMode: SyncMode
  effectiveMode: EffectiveSyncMode
  effectiveModeReason: EffectiveModeReason
  watchedFolders: readonly string[]
  idleFolder: string | null
  idleSupported: boolean | null
  attempt: number
  lastError: string | null
  lastCheckAt: string | null
  lastSuccessAt: string | null
  nextRetryAt: string | null
}

export type ImapSessionHooks<
  TClient extends ImapSessionClientLike = ImapSessionClientLike
> = {
  onStateChange?: (snapshot: ImapSessionSnapshot) => void
  onSyncTick?: (context: {
    client: TClient
    folder: string
    reason: 'initial' | 'idle' | 'poll' | 'manual'
    signal: AbortSignal
  }) => Promise<void>
}

export type ImapSessionDeps<
  TClient extends ImapSessionClientLike = ImapSessionClientLike
> = {
  createClient: (config: ImapSessionConfig) => TClient
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  random?: () => number
  now?: () => number
}

type QueuedManualTask<TClient extends ImapSessionClientLike> = {
  run: (context: { client: TClient; signal: AbortSignal }) => Promise<void>
  resolve: () => void
  reject: (err: unknown) => void
  retriedOnReconnect?: boolean
}

function isRecoverableDisconnectError(err: unknown): boolean {
  return (
    err instanceof ImapError &&
    (err.code === 'connection_closed' || err.code === 'timeout')
  )
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isAuthenticationError(err: unknown): boolean {
  if (err instanceof ImapError) return err.code === 'auth_failed'
  const message = err instanceof Error ? err.message : String(err)
  return /AUTHENTICATIONFAILED|AUTHORIZATIONFAILED|INVALID CREDENTIALS|BAD PASSWORD|WRONG PASSWORD/i.test(
    message
  )
}

function isIdleRejectionError(err: unknown): boolean {
  if (err instanceof ImapError && err.code === 'command_rejected') {
    return /IDLE/i.test(err.message)
  }
  const message = err instanceof Error ? err.message : String(err)
  return /IDLE rejected/i.test(message)
}

function resolveInitialEffectiveMode(syncMode: SyncMode, folderCount: number): {
  mode: EffectiveSyncMode
  reason: EffectiveModeReason
} {
  if (syncMode === 'manual') return { mode: 'manual', reason: 'manual_only' }
  if (syncMode === 'poll') return { mode: 'poll', reason: 'configured_poll' }
  if (folderCount > 1) return { mode: 'poll', reason: 'multi_folder_poll' }
  return { mode: 'poll', reason: 'server_no_idle' }
}

/**
 * Manages the lifecycle of one IMAP account connection: connect, authenticate,
 * examine folders, choose IDLE vs polling honestly from CAPABILITY and folder count,
 * enforce configured fallback poll deadlines, reset backoff only after initial sync
 * succeeds, release failed sockets before sleeping, pause on definitive auth failures,
 * and tear down immediately on AbortSignal.
 */
export class ImapSessionManager<
  TClient extends ImapSessionClientLike = ImapSessionClientLike
> {
  private readonly config: ImapSessionConfig
  private readonly folders: readonly string[]
  private readonly pollIntervalMs: number
  private readonly idleRefreshMs: number
  private readonly backoffMs: readonly number[]
  private readonly deps: ImapSessionDeps<TClient>
  private readonly hooks: ImapSessionHooks<TClient>
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly randomFn: () => number
  private readonly nowFn: () => number

  private state: SessionState = 'stopped'
  private effectiveMode: EffectiveSyncMode
  private effectiveModeReason: EffectiveModeReason
  private idleFolder: string | null = null
  private idleSupported: boolean | null = null
  private attempt = 0
  private lastError: string | null = null
  private lastCheckAt: string | null = null
  private lastSuccessAt: string | null = null
  private nextRetryAt: string | null = null
  private idleRejected = false

  private runController: AbortController | null = null
  private loopPromise: Promise<void> | null = null
  private activeClient: TClient | null = null
  private taskQueue: Array<QueuedManualTask<TClient>> = []
  private waitWakeController: AbortController | null = null
  private immediateReconnectForManualTask = false

  constructor(
    config: ImapSessionConfig,
    deps: ImapSessionDeps<TClient>,
    hooks: ImapSessionHooks<TClient> = {}
  ) {
    const minutes = config.pollIntervalMinutes ?? DEFAULT_POLL_INTERVAL_MINUTES
    if (
      !Number.isInteger(minutes) ||
      minutes < MIN_POLL_INTERVAL_MINUTES ||
      minutes > MAX_POLL_INTERVAL_MINUTES
    ) {
      throw new RangeError(
        `pollIntervalMinutes must be an integer between ${MIN_POLL_INTERVAL_MINUTES} and ${MAX_POLL_INTERVAL_MINUTES}`
      )
    }
    this.config = config
    this.folders = config.folders.length > 0 ? [...config.folders] : ['INBOX']
    this.pollIntervalMs = minutes * 60 * 1000
    this.idleRefreshMs = config.idleRefreshMs ?? DEFAULT_IDLE_REFRESH_MS
    this.backoffMs = config.backoffMs ?? DEFAULT_BACKOFF_MS
    this.deps = deps
    this.hooks = hooks
    this.sleepFn = deps.sleep ?? defaultSleep
    this.randomFn = deps.random ?? Math.random
    this.nowFn = deps.now ?? Date.now

    const initial = resolveInitialEffectiveMode(config.syncMode, this.folders.length)
    this.effectiveMode = initial.mode
    this.effectiveModeReason = initial.reason
  }

  getSnapshot(): ImapSessionSnapshot {
    return {
      state: this.state,
      syncMode: this.config.syncMode,
      effectiveMode: this.effectiveMode,
      effectiveModeReason: this.effectiveModeReason,
      watchedFolders: [...this.folders],
      idleFolder: this.idleFolder,
      idleSupported: this.idleSupported,
      attempt: this.attempt,
      lastError: this.lastError,
      lastCheckAt: this.lastCheckAt,
      lastSuccessAt: this.lastSuccessAt,
      nextRetryAt: this.nextRetryAt
    }
  }

  private transition(next: SessionState): void {
    this.state = next
    this.hooks.onStateChange?.(this.getSnapshot())
  }

  private computeBackoffDelayMs(attemptIndex: number): number {
    const base =
      this.backoffMs[Math.min(Math.max(0, attemptIndex), this.backoffMs.length - 1)] ?? 5_000
    const jitterFactor = 0.8 + Math.max(0, Math.min(1, this.randomFn())) * 0.4
    return Math.round(base * jitterFactor)
  }

  /**
   * Queue a manual command-boundary task to run exclusively on the active session connection.
   * Cleanly exits IDLE (via DONE) or wakes polling sleep, executes queued tasks serially,
   * and re-EXAMINEs watched folders before resuming IDLE or polling.
   */
  enqueueTask(
    run: (context: { client: TClient; signal: AbortSignal }) => Promise<void>
  ): Promise<void> {
    if (!this.loopPromise || !this.runController || this.runController.signal.aborted) {
      return Promise.reject(new Error('Session is not active'))
    }
    return new Promise<void>((resolve, reject) => {
      this.taskQueue.push({ run, resolve, reject })
      this.waitWakeController?.abort()
    })
  }

  private rejectAllQueuedTasks(err: Error): void {
    const pending = this.taskQueue.splice(0, this.taskQueue.length)
    for (const task of pending) {
      task.reject(err)
    }
  }

  private rejectRetriedQueuedTasks(err: Error): void {
    const remaining: Array<QueuedManualTask<TClient>> = []
    const toReject: Array<QueuedManualTask<TClient>> = []
    for (const task of this.taskQueue) {
      if (task.retriedOnReconnect) {
        toReject.push(task)
      } else {
        remaining.push(task)
      }
    }
    this.taskQueue = remaining
    for (const task of toReject) {
      task.reject(err)
    }
  }

  private createWaitSignal(parent: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
    const wake = new AbortController()
    this.waitWakeController = wake
    const onParentAbort = () => wake.abort()
    if (parent.aborted) {
      wake.abort()
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true })
    }
    return {
      signal: wake.signal,
      cleanup: () => {
        parent.removeEventListener('abort', onParentAbort)
        if (this.waitWakeController === wake) {
          this.waitWakeController = null
        }
      }
    }
  }

  private async drainManualTasks(client: TClient, signal: AbortSignal): Promise<void> {
    if (this.taskQueue.length === 0) return
    while (this.taskQueue.length > 0 && !signal.aborted) {
      const task = this.taskQueue.shift()!
      try {
        await task.run({ client, signal })
        task.resolve()
      } catch (err) {
        if (isRecoverableDisconnectError(err) && !signal.aborted && !task.retriedOnReconnect) {
          task.retriedOnReconnect = true
          this.taskQueue.unshift(task)
          this.immediateReconnectForManualTask = true
          throw err
        }
        task.reject(err)
        if (
          err instanceof ImapError &&
          (err.code === 'connection_closed' ||
            err.code === 'timeout' ||
            err.code === 'protocol_limit')
        ) {
          throw err
        }
      }
    }
    if (!signal.aborted) {
      // Restore EXAMINE on the primary/last folder after manual tasks (e.g. backfill or markAsSeen).
      // All queued tasks above have already resolved; a disconnect here only triggers session reconnect.
      const restoreFolder = this.folders[0]
      if (restoreFolder) {
        await client.examine(restoreFolder)
      }
    }
  }

  private async releaseClient(client: TClient, forceDestroy: boolean): Promise<void> {
    if (this.activeClient === client) {
      this.activeClient = null
    }
    if (forceDestroy) {
      client.destroy()
      return
    }
    await client.close().catch(() => client.destroy())
  }

  /** Start the session loop until stopped, aborted, or auth_failed. */
  start(externalSignal?: AbortSignal): Promise<void> {
    if (this.loopPromise) return this.loopPromise
    const controller = new AbortController()
    this.runController = controller

    const onExternalAbort = () => {
      controller.abort()
      this.activeClient?.destroy()
    }
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort()
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const cleanupExternal = () => {
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }

    if (this.config.syncMode === 'manual') {
      this.effectiveMode = 'manual'
      this.effectiveModeReason = 'manual_only'
      this.idleFolder = null
      this.transition('stopped')
      cleanupExternal()
      this.runController = null
      return Promise.resolve()
    }

    this.loopPromise = this.runLoop(controller.signal).finally(() => {
      cleanupExternal()
      this.rejectAllQueuedTasks(new Error('Session stopped'))
      this.waitWakeController = null
      this.activeClient?.destroy()
      this.activeClient = null
      this.runController = null
      this.loopPromise = null
    })
    return this.loopPromise
  }

  /** Abort active waits, destroy the live socket, and await loop exit within a short deadline. */
  async stop(timeoutMs = 1_500): Promise<void> {
    const controller = this.runController
    const promise = this.loopPromise
    this.rejectAllQueuedTasks(new Error('Session stopping'))
    if (controller) controller.abort()
    this.waitWakeController?.abort()
    this.activeClient?.destroy()
    if (promise) {
      await Promise.race([
        promise.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
      ])
    }
    if (this.state !== 'auth_failed') {
      this.nextRetryAt = null
      this.idleFolder = null
      this.transition('stopped')
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const client = this.deps.createClient(this.config)
      this.activeClient = client
      let released = false
      try {
        this.nextRetryAt = null
        this.transition('connecting')
        await client.connect(signal)
        if (signal.aborted) break

        this.transition('authenticating')
        await client.login(this.config.username, this.config.password, this.config.sendImapId)
        if (signal.aborted) break

        this.idleSupported = client.supportsIdle
        this.updateEffectiveMode(client.supportsIdle)

        this.transition('examining')
        for (const folder of this.folders) {
          await client.examine(folder)
          if (signal.aborted) break
        }
        if (signal.aborted) break

        this.transition('ready')
        // Run queued/retried manual tasks immediately on the fresh connection before initial sync.
        if (this.taskQueue.length > 0) {
          await this.drainManualTasks(client, signal)
          if (signal.aborted) break
        }
        await this.syncFolders(client, 'initial', signal)
        if (signal.aborted) break

        // Reset backoff only after initial connect + examine + first sync all succeed.
        this.attempt = 0
        this.lastError = null
        let nextPollAt = this.nowFn() + this.pollIntervalMs

        while (!signal.aborted) {
          if (this.taskQueue.length > 0) {
            await this.drainManualTasks(client, signal)
            if (signal.aborted) break
            continue
          }

          if (this.effectiveMode === 'idle') {
            this.transition('idling')
            const msUntilPoll = Math.max(1, nextPollAt - this.nowFn())
            const idleWindowMs = Math.min(this.idleRefreshMs, msUntilPoll)
            const waitCtl = this.createWaitSignal(signal)
            try {
              const idleResult = client.supportsWakeSignal
                ? await client.idle(signal, idleWindowMs, waitCtl.signal)
                : await client.idle(waitCtl.signal, idleWindowMs)
              waitCtl.cleanup()
              if (signal.aborted) break
              if (this.taskQueue.length > 0) {
                await this.drainManualTasks(client, signal)
                if (signal.aborted) break
                continue
              }
              if (idleResult === 'aborted') break
              const now = this.nowFn()
              const syncReason = idleResult === 'new_mail' ? 'idle' : 'poll'
              if (idleResult === 'new_mail' || now >= nextPollAt) {
                await this.syncFolders(client, syncReason, signal)
                if (this.nowFn() >= nextPollAt) {
                  nextPollAt = this.nowFn() + this.pollIntervalMs
                }
              }
            } catch (err) {
              waitCtl.cleanup()
              if (signal.aborted) break
              if (isIdleRejectionError(err)) {
                this.idleRejected = true
                this.effectiveMode = 'poll'
                this.effectiveModeReason = 'idle_rejected'
                this.idleFolder = null
                this.transition('polling')
                continue
              }
              if (
                waitCtl.signal.aborted &&
                this.taskQueue.length > 0 &&
                isRecoverableDisconnectError(err)
              ) {
                const head = this.taskQueue[0]
                if (head && !head.retriedOnReconnect) {
                  head.retriedOnReconnect = true
                  this.immediateReconnectForManualTask = true
                }
              }
              throw err
            }
          } else {
            this.transition('polling')
            const waitMs = Math.max(0, nextPollAt - this.nowFn())
            const waitCtl = this.createWaitSignal(signal)
            try {
              await this.sleepFn(waitMs > 0 ? waitMs : this.pollIntervalMs, waitCtl.signal)
            } finally {
              waitCtl.cleanup()
            }
            if (signal.aborted) break
            if (this.taskQueue.length > 0) {
              await this.drainManualTasks(client, signal)
              if (signal.aborted) break
              continue
            }
            await this.syncFolders(client, 'poll', signal)
            nextPollAt = this.nowFn() + this.pollIntervalMs
          }
        }
      } catch (err) {
        if (signal.aborted) break
        this.lastError = err instanceof Error ? err.message : String(err)

        // Release failed connection before sleeping in backoff or stopping for auth_failed.
        released = true
        await this.releaseClient(client, true)

        const reconnectImmediately =
          this.immediateReconnectForManualTask &&
          this.taskQueue.length > 0 &&
          !isAuthenticationError(err)
        this.immediateReconnectForManualTask = false

        if (isAuthenticationError(err)) {
          this.rejectAllQueuedTasks(err instanceof Error ? err : new Error(String(err)))
          this.nextRetryAt = null
          this.idleFolder = null
          this.transition('auth_failed')
          return
        }

        if (reconnectImmediately) {
          this.nextRetryAt = null
          this.transition('reconnecting')
          continue
        }

        this.rejectRetriedQueuedTasks(err instanceof Error ? err : new Error(String(err)))
        const delayMs = this.computeBackoffDelayMs(this.attempt)
        this.attempt += 1
        this.nextRetryAt = new Date(this.nowFn() + delayMs).toISOString()
        this.transition('reconnecting')
        await this.sleepFn(delayMs, signal)
      } finally {
        if (!released) {
          await this.releaseClient(client, signal.aborted)
        }
      }
    }

    if (this.state !== 'auth_failed') {
      this.nextRetryAt = null
      this.idleFolder = null
      this.transition('stopped')
    }
  }

  private updateEffectiveMode(supportsIdle: boolean): void {
    if (this.config.syncMode === 'poll') {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'configured_poll'
      this.idleFolder = null
      return
    }
    if (this.idleRejected) {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'idle_rejected'
      this.idleFolder = null
      return
    }
    // RFC 2177 allows IDLE on only one selected mailbox per connection; be honest for multi-folder accounts.
    if (this.folders.length > 1) {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'multi_folder_poll'
      this.idleFolder = null
      return
    }
    if (supportsIdle) {
      this.effectiveMode = 'idle'
      this.effectiveModeReason = 'server_supports_idle'
      this.idleFolder = this.folders[0]
    } else {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'server_no_idle'
      this.idleFolder = null
    }
  }

  private async syncFolders(
    client: TClient,
    reason: 'initial' | 'idle' | 'poll',
    signal: AbortSignal
  ): Promise<void> {
    this.lastCheckAt = new Date(this.nowFn()).toISOString()
    for (const folder of this.folders) {
      if (signal.aborted) return
      if (this.folders.length > 1) {
        await client.examine(folder)
      }
      if (this.hooks.onSyncTick) {
        await this.hooks.onSyncTick({ client, folder, reason, signal })
      }
    }
    this.lastSuccessAt = new Date(this.nowFn()).toISOString()
  }
}
