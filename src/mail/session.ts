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

export type ImapSessionClientLike = {
  readonly supportsIdle: boolean
  connect(): Promise<void>
  login(username: string, password: string, sendImapId: boolean): Promise<void>
  examine(folder: string): Promise<ImapExamineResult>
  idle(signal: AbortSignal, timeoutMs?: number): Promise<ImapIdleResult>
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
  idleSupported: boolean | null
  attempt: number
  lastError: string | null
  lastCheckAt: string | null
  lastSuccessAt: string | null
  nextRetryAt: string | null
}

export type ImapSessionHooks = {
  onStateChange?: (snapshot: ImapSessionSnapshot) => void
  onSyncTick?: (context: {
    client: ImapSessionClientLike
    folder: string
    reason: 'initial' | 'idle' | 'poll' | 'manual'
    signal: AbortSignal
  }) => Promise<void>
}

export type ImapSessionDeps = {
  createClient: (config: ImapSessionConfig) => ImapSessionClientLike
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  random?: () => number
  now?: () => number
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
  if (err instanceof ImapError && err.code === 'auth_failed') return true
  const message = err instanceof Error ? err.message : String(err)
  return /AUTHENTICATIONFAILED|INVALID CREDENTIALS|LOGIN FAILED|AUTH.*FAILED/i.test(message)
}

function isIdleRejectionError(err: unknown): boolean {
  if (err instanceof ImapError && err.code === 'command_rejected') {
    return /IDLE/i.test(err.message)
  }
  const message = err instanceof Error ? err.message : String(err)
  return /IDLE rejected/i.test(message)
}

function resolveInitialEffectiveMode(syncMode: SyncMode): {
  mode: EffectiveSyncMode
  reason: EffectiveModeReason
} {
  if (syncMode === 'manual') return { mode: 'manual', reason: 'manual_only' }
  if (syncMode === 'poll') return { mode: 'poll', reason: 'configured_poll' }
  return { mode: 'poll', reason: 'server_no_idle' }
}

/**
 * Manages the lifecycle of one IMAP account connection: connect, authenticate,
 * examine folders, choose IDLE vs polling honestly from CAPABILITY, exponential
 * backoff with jitter, auth failure pause, and fast AbortSignal teardown.
 */
export class ImapSessionManager {
  private readonly config: ImapSessionConfig
  private readonly pollIntervalMs: number
  private readonly idleRefreshMs: number
  private readonly backoffMs: readonly number[]
  private readonly deps: ImapSessionDeps
  private readonly hooks: ImapSessionHooks
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly randomFn: () => number
  private readonly nowFn: () => number

  private state: SessionState = 'stopped'
  private effectiveMode: EffectiveSyncMode
  private effectiveModeReason: EffectiveModeReason
  private idleSupported: boolean | null = null
  private attempt = 0
  private lastError: string | null = null
  private lastCheckAt: string | null = null
  private lastSuccessAt: string | null = null
  private nextRetryAt: string | null = null
  private idleRejected = false

  private runController: AbortController | null = null
  private loopPromise: Promise<void> | null = null
  private activeClient: ImapSessionClientLike | null = null

  constructor(
    config: ImapSessionConfig,
    deps: ImapSessionDeps,
    hooks: ImapSessionHooks = {}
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
    this.pollIntervalMs = minutes * 60 * 1000
    this.idleRefreshMs = config.idleRefreshMs ?? DEFAULT_IDLE_REFRESH_MS
    this.backoffMs = config.backoffMs ?? DEFAULT_BACKOFF_MS
    this.deps = deps
    this.hooks = hooks
    this.sleepFn = deps.sleep ?? defaultSleep
    this.randomFn = deps.random ?? Math.random
    this.nowFn = deps.now ?? Date.now

    const initial = resolveInitialEffectiveMode(config.syncMode)
    this.effectiveMode = initial.mode
    this.effectiveModeReason = initial.reason
  }

  getSnapshot(): ImapSessionSnapshot {
    return {
      state: this.state,
      syncMode: this.config.syncMode,
      effectiveMode: this.effectiveMode,
      effectiveModeReason: this.effectiveModeReason,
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
      this.transition('stopped')
      cleanupExternal()
      this.runController = null
      return Promise.resolve()
    }

    this.loopPromise = this.runLoop(controller.signal).finally(() => {
      cleanupExternal()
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
    if (controller) controller.abort()
    this.activeClient?.destroy()
    if (promise) {
      await Promise.race([
        promise.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
      ])
    }
    if (this.state !== 'auth_failed') {
      this.nextRetryAt = null
      this.transition('stopped')
    }
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    const folders = this.config.folders.length > 0 ? this.config.folders : ['INBOX']

    while (!signal.aborted) {
      const client = this.deps.createClient(this.config)
      this.activeClient = client
      try {
        this.nextRetryAt = null
        this.transition('connecting')
        await client.connect()
        if (signal.aborted) break

        this.transition('authenticating')
        await client.login(this.config.username, this.config.password, this.config.sendImapId)
        if (signal.aborted) break

        this.idleSupported = client.supportsIdle
        this.updateEffectiveMode(client.supportsIdle)

        this.transition('examining')
        for (const folder of folders) {
          await client.examine(folder)
          if (signal.aborted) break
        }
        if (signal.aborted) break

        this.attempt = 0
        this.lastError = null
        this.transition('ready')

        await this.syncFolders(client, folders, 'initial', signal)
        if (signal.aborted) break

        while (!signal.aborted) {
          if (this.effectiveMode === 'idle') {
            this.transition('idling')
            try {
              const idleResult = await client.idle(signal, this.idleRefreshMs)
              if (signal.aborted || idleResult === 'aborted') break
              await this.syncFolders(
                client,
                folders,
                idleResult === 'new_mail' ? 'idle' : 'poll',
                signal
              )
            } catch (err) {
              if (signal.aborted) break
              if (isIdleRejectionError(err)) {
                this.idleRejected = true
                this.effectiveMode = 'poll'
                this.effectiveModeReason = 'idle_rejected'
                this.transition('polling')
                continue
              }
              throw err
            }
          } else {
            this.transition('polling')
            await this.sleepFn(this.pollIntervalMs, signal)
            if (signal.aborted) break
            await this.syncFolders(client, folders, 'poll', signal)
          }
        }
      } catch (err) {
        if (signal.aborted) break
        this.lastError = err instanceof Error ? err.message : String(err)

        if (isAuthenticationError(err)) {
          this.nextRetryAt = null
          this.transition('auth_failed')
          return
        }

        const delayMs = this.computeBackoffDelayMs(this.attempt)
        this.attempt += 1
        this.nextRetryAt = new Date(this.nowFn() + delayMs).toISOString()
        this.transition('reconnecting')
        await this.sleepFn(delayMs, signal)
      } finally {
        this.activeClient = null
        if (signal.aborted) {
          client.destroy()
        } else {
          await client.close().catch(() => client.destroy())
        }
      }
    }

    if (this.state !== 'auth_failed') {
      this.nextRetryAt = null
      this.transition('stopped')
    }
  }

  private updateEffectiveMode(supportsIdle: boolean): void {
    if (this.config.syncMode === 'poll') {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'configured_poll'
      return
    }
    if (this.idleRejected) {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'idle_rejected'
      return
    }
    if (supportsIdle) {
      this.effectiveMode = 'idle'
      this.effectiveModeReason = 'server_supports_idle'
    } else {
      this.effectiveMode = 'poll'
      this.effectiveModeReason = 'server_no_idle'
    }
  }

  private async syncFolders(
    client: ImapSessionClientLike,
    folders: readonly string[],
    reason: 'initial' | 'idle' | 'poll',
    signal: AbortSignal
  ): Promise<void> {
    this.lastCheckAt = new Date(this.nowFn()).toISOString()
    for (const folder of folders) {
      if (signal.aborted) return
      if (folders.length > 1) {
        await client.examine(folder)
      }
      if (this.hooks.onSyncTick) {
        await this.hooks.onSyncTick({ client, folder, reason, signal })
      }
    }
    this.lastSuccessAt = new Date(this.nowFn()).toISOString()
  }
}
