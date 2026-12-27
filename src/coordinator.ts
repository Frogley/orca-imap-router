import {
  ImapSessionManager,
  type EffectiveModeReason,
  type ImapSessionConfig,
  type ImapSessionSnapshot,
  type SessionState
} from './mail/session.ts'
import type { LocalNotifyFn } from './dispatch.ts'
import type { OrcaCliClient } from './orca-cli.ts'
import { StoreError, type RouterStore } from './store.ts'
import {
  backfillFolder,
  syncFolder,
  type ArchiveIntentPort,
  type BackfillFolderResult,
  type SyncFolderResult,
  type SyncImapClientLike
} from './sync.ts'
import type {
  AccountConfig,
  EffectiveSyncMode,
  FolderConfig,
  RouterConfig,
  SyncMode
} from './types.ts'

export type CoordinatorAccountStatus = {
  accountId: string
  label: string
  enabled: boolean
  syncMode: SyncMode
  effectiveMode: EffectiveSyncMode
  effectiveModeReason: EffectiveModeReason | 'no_enabled_folders' | 'disabled'
  state: SessionState
  watchedFolderIds: string[]
  idleSupported: boolean | null
  attempt: number
  lastCheckAt: string | null
  lastSuccessAt: string | null
  nextRetryAt: string | null
  lastError: string | null
}

export type AccountCoordinatorDeps = {
  store: RouterStore
  cli: OrcaCliClient
  createClient: (config: ImapSessionConfig) => SyncImapClientLike
  notify?: LocalNotifyFn
  intents?: ArchiveIntentPort
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  random?: () => number
  now?: () => number
  idGenerator?: () => string
  regexFlags?: string
  onSnapshotChange?: (snapshots: CoordinatorAccountStatus[]) => void
}

type AccountRuntime = {
  account: AccountConfig
  configFingerprint: string
  enabledFolders: FolderConfig[]
  generation: number
  session: ImapSessionManager<SyncImapClientLike> | null
  startingPromise: Promise<void> | null
  controller: AbortController
  lastSnapshot: ImapSessionSnapshot | null
  lastSyncError: string | null
  lastStartError: StoreError | null
  lastCheckAt: string | null
  lastSuccessAt: string | null
}

function accountFingerprint(account: AccountConfig): string {
  return JSON.stringify({
    enabled: account.enabled,
    host: account.host,
    port: account.port,
    tlsMode: account.tlsMode,
    username: account.username,
    secretRef: account.secretRef,
    sendImapId: account.sendImapId,
    syncMode: account.syncMode,
    pollIntervalMinutes: account.pollIntervalMinutes,
    folders: account.folders,
    proxy: account.proxy ?? null
  })
}

function sanitizeCoordinatorError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.slice(0, 512)
}

/**
 * Multi-account lifecycle coordinator managing one serialized IMAP connection per account,
 * honest effective sync modes, manual command-boundary wakeups, short-lived manual connections,
 * and fast parallel shutdown within the host's 2-second deactivation budget.
 */
export class AccountCoordinator {
  private readonly deps: AccountCoordinatorDeps
  private readonly nowFn: () => number
  private readonly runtimes = new Map<string, AccountRuntime>()
  private config: RouterConfig | null = null
  private globalGeneration = 0
  private stopped = false

  constructor(deps: AccountCoordinatorDeps) {
    this.deps = deps
    this.nowFn = deps.now ?? Date.now
  }

  getSnapshots(): CoordinatorAccountStatus[] {
    const out: CoordinatorAccountStatus[] = []
    for (const rt of this.runtimes.values()) {
      const enabledIds = rt.enabledFolders.map((f) => f.id)
      if (!rt.account.enabled) {
        out.push({
          accountId: rt.account.id,
          label: rt.account.label,
          enabled: false,
          syncMode: rt.account.syncMode,
          effectiveMode: rt.account.syncMode === 'manual' ? 'manual' : 'poll',
          effectiveModeReason: 'disabled',
          state: 'stopped',
          watchedFolderIds: enabledIds,
          idleSupported: null,
          attempt: 0,
          lastCheckAt: rt.lastCheckAt,
          lastSuccessAt: rt.lastSuccessAt,
          nextRetryAt: null,
          lastError: null
        })
        continue
      }
      if (enabledIds.length === 0) {
        out.push({
          accountId: rt.account.id,
          label: rt.account.label,
          enabled: true,
          syncMode: rt.account.syncMode,
          effectiveMode: rt.account.syncMode === 'manual' ? 'manual' : 'poll',
          effectiveModeReason: 'no_enabled_folders',
          state: 'stopped',
          watchedFolderIds: [],
          idleSupported: null,
          attempt: 0,
          lastCheckAt: rt.lastCheckAt,
          lastSuccessAt: rt.lastSuccessAt,
          nextRetryAt: null,
          lastError: null
        })
        continue
      }
      const snap = rt.lastSnapshot
      out.push({
        accountId: rt.account.id,
        label: rt.account.label,
        enabled: true,
        syncMode: rt.account.syncMode,
        effectiveMode: snap?.effectiveMode ?? (rt.account.syncMode === 'manual' ? 'manual' : 'poll'),
        effectiveModeReason:
          snap?.effectiveModeReason ??
          (rt.account.syncMode === 'manual'
            ? 'manual_only'
            : rt.account.syncMode === 'poll'
              ? 'configured_poll'
              : enabledIds.length > 1
                ? 'multi_folder_poll'
                : 'server_no_idle'),
        state: snap?.state ?? 'stopped',
        watchedFolderIds: enabledIds,
        idleSupported: snap?.idleSupported ?? null,
        attempt: snap?.attempt ?? 0,
        lastCheckAt: snap?.lastCheckAt ?? rt.lastCheckAt,
        lastSuccessAt: snap?.lastSuccessAt ?? rt.lastSuccessAt,
        nextRetryAt: snap?.nextRetryAt ?? null,
        lastError: snap?.lastError ?? rt.lastSyncError
      })
    }
    return out
  }

  private emitSnapshots(): void {
    this.deps.onSnapshotChange?.(this.getSnapshots())
  }

  private async stopRuntime(runtime: AccountRuntime, timeoutMs: number): Promise<void> {
    runtime.generation += 1
    runtime.controller.abort()
    if (runtime.session) {
      await runtime.session.stop(timeoutMs).catch(() => {})
      runtime.session = null
    }
  }

  async reconcile(nextConfig: RouterConfig): Promise<void> {
    this.stopped = false
    this.config = nextConfig
    const nextIds = new Set(nextConfig.accounts.map((a) => a.id))

    const toStop: AccountRuntime[] = []
    for (const [id, rt] of this.runtimes.entries()) {
      if (!nextIds.has(id)) {
        toStop.push(rt)
        this.runtimes.delete(id)
      }
    }

    const toStart: AccountRuntime[] = []
    for (const account of nextConfig.accounts) {
      const fp = accountFingerprint(account)
      const existing = this.runtimes.get(account.id)
      if (existing && existing.configFingerprint === fp) {
        existing.account = account
        continue
      }
      if (existing) {
        toStop.push(existing)
      }
      const rt: AccountRuntime = {
        account,
        configFingerprint: fp,
        enabledFolders: account.folders.filter((f) => f.enabled),
        generation: ++this.globalGeneration,
        session: null,
        startingPromise: null,
        controller: new AbortController(),
        lastSnapshot: null,
        lastSyncError: null,
        lastStartError: null,
        lastCheckAt: existing?.lastCheckAt ?? null,
        lastSuccessAt: existing?.lastSuccessAt ?? null
      }
      this.runtimes.set(account.id, rt)
      toStart.push(rt)
    }

    if (toStop.length > 0) {
      await Promise.all(toStop.map((rt) => this.stopRuntime(rt, 1500)))
    }

    for (const rt of toStart) {
      if (this.stopped) break
      await this.startRuntime(rt)
    }
    this.emitSnapshots()
  }

  private startRuntime(runtime: AccountRuntime): Promise<void> {
    if (!runtime.account.enabled || runtime.enabledFolders.length === 0) {
      return Promise.resolve()
    }
    if (runtime.account.syncMode === 'manual') {
      // Manual accounts never spawn background sessions or polling timers.
      return Promise.resolve()
    }
    const p = this.doStartRuntime(runtime).finally(() => {
      if (runtime.startingPromise === p) {
        runtime.startingPromise = null
      }
    })
    runtime.startingPromise = p
    return p
  }

  private async doStartRuntime(runtime: AccountRuntime): Promise<void> {
    let secrets: { password: string; proxyUrl?: string }
    try {
      secrets = await this.deps.store.resolveAccountSecrets(runtime.account.id)
      runtime.lastStartError = null
    } catch (err) {
      runtime.lastStartError = err instanceof StoreError ? err : null
      runtime.lastSyncError = sanitizeCoordinatorError(err)
      this.emitSnapshots()
      return
    }
    if (runtime.controller.signal.aborted || this.stopped) return

    const sessionConfig: ImapSessionConfig = {
      host: runtime.account.host,
      port: runtime.account.port,
      tlsMode: runtime.account.tlsMode,
      username: runtime.account.username,
      password: secrets.password,
      sendImapId: runtime.account.sendImapId,
      syncMode: runtime.account.syncMode,
      pollIntervalMinutes: runtime.account.pollIntervalMinutes,
      folders: runtime.enabledFolders.map((f) => f.name),
      ...(secrets.proxyUrl ? { proxyUrl: secrets.proxyUrl } : {})
    }

    const expectedGen = runtime.generation
    const manager = new ImapSessionManager<SyncImapClientLike>(
      sessionConfig,
      {
        createClient: this.deps.createClient,
        sleep: this.deps.sleep,
        random: this.deps.random,
        now: this.deps.now
      },
      {
        onStateChange: (snapshot) => {
          if (runtime.generation !== expectedGen) return
          runtime.lastSnapshot = snapshot
          this.emitSnapshots()
        },
        onSyncTick: async ({ client, folder, signal }) => {
          if (runtime.generation !== expectedGen || !this.config) return
          const folderCfg = runtime.enabledFolders.find((f) => f.name === folder)
          if (!folderCfg) return
          const activeConfig = this.config
          await this.deps.store.withAccountLock(runtime.account.id, async () => {
            const res = await syncFolder({
              config: activeConfig,
              accountId: runtime.account.id,
              folder: folderCfg,
              client,
              signal,
              deps: {
                store: this.deps.store,
                cli: this.deps.cli,
                notify: this.deps.notify,
                intents: this.deps.intents,
                now: this.deps.now,
                idGenerator: this.deps.idGenerator,
                regexFlags: this.deps.regexFlags,
                isStale: () => this.stopped || runtime.generation !== expectedGen
              }
            })
            if (res.status === 'incomplete' && res.error) {
              runtime.lastSyncError = res.error
            } else if (res.status === 'complete') {
              runtime.lastSyncError = null
            }
          })
        }
      }
    )

    runtime.session = manager
    void manager.start(runtime.controller.signal).catch(() => {})
  }

  private async runWithManualShortConnection<T>(
    runtime: AccountRuntime,
    foldersToExamine: readonly FolderConfig[],
    work: (client: SyncImapClientLike, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    // Hold the per-account lock across the entire connect -> login -> work -> close lifecycle.
    return this.deps.store.withAccountLock(runtime.account.id, async () => {
      if (!runtime.account.enabled || runtime.controller.signal.aborted || this.stopped) {
        throw new Error(`Account "${runtime.account.id}" is disabled or stopping`)
      }
      const secrets = await this.deps.store.resolveAccountSecrets(runtime.account.id)
      const sessionConfig: ImapSessionConfig = {
        host: runtime.account.host,
        port: runtime.account.port,
        tlsMode: runtime.account.tlsMode,
        username: runtime.account.username,
        password: secrets.password,
        sendImapId: runtime.account.sendImapId,
        syncMode: 'manual',
        pollIntervalMinutes: runtime.account.pollIntervalMinutes,
        folders: foldersToExamine.map((f) => f.name),
        ...(secrets.proxyUrl ? { proxyUrl: secrets.proxyUrl } : {})
      }
      const client = this.deps.createClient(sessionConfig)
      const signal = runtime.controller.signal
      const onAbort = () => client.destroy()
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        await client.connect(signal)
        await client.login(sessionConfig.username, sessionConfig.password, sessionConfig.sendImapId)
        return await work(client, signal)
      } finally {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted) {
          client.destroy()
        } else {
          await client.close().catch(() => client.destroy())
        }
      }
    })
  }

  async triggerCheckNow(
    accountId: string,
    folderIds?: readonly string[]
  ): Promise<SyncFolderResult[]> {
    const runtime = this.runtimes.get(accountId)
    if (!runtime || !this.config) {
      throw new Error(`Account "${accountId}" is not registered`)
    }
    if (!runtime.account.enabled) {
      throw new Error(`Account "${accountId}" is disabled`)
    }
    const targetFolders =
      folderIds && folderIds.length > 0
        ? runtime.enabledFolders.filter((f) => folderIds.includes(f.id))
        : runtime.enabledFolders
    if (targetFolders.length === 0) {
      return []
    }
    const expectedGen = runtime.generation
    const activeConfig = this.config
    const resultsByFolder = new Map<string, SyncFolderResult>()

    const exec = async (client: SyncImapClientLike, signal: AbortSignal) => {
      runtime.lastCheckAt = new Date(this.nowFn()).toISOString()
      await this.deps.store.withAccountLock(accountId, async () => {
        for (const folder of targetFolders) {
          if (resultsByFolder.get(folder.id)?.status === 'complete') {
            continue
          }
          const res = await syncFolder({
            config: activeConfig,
            accountId,
            folder,
            client,
            signal,
            deps: {
              store: this.deps.store,
              cli: this.deps.cli,
              notify: this.deps.notify,
              intents: this.deps.intents,
              now: this.deps.now,
              idGenerator: this.deps.idGenerator,
              regexFlags: this.deps.regexFlags,
              isStale: () => this.stopped || runtime.generation !== expectedGen
            }
          })
          resultsByFolder.set(folder.id, res)
        }
      })
      runtime.lastSuccessAt = new Date(this.nowFn()).toISOString()
      this.emitSnapshots()
    }

    if (runtime.account.syncMode === 'manual') {
      await this.runWithManualShortConnection(runtime, targetFolders, exec)
    } else {
      // M22: non-manual accounts MUST reuse their single managed session; never spawn a second short connection.
      if (runtime.startingPromise) {
        await runtime.startingPromise
      }
      if (!runtime.session) {
        if (runtime.lastStartError) {
          throw new StoreError(runtime.lastStartError.code, 'Account credential unavailable')
        }
        throw new Error(
          runtime.lastSyncError ?? `Account "${accountId}" session is not ready`
        )
      }
      await runtime.session.enqueueTask(async ({ client, signal }) => {
        await exec(client, signal)
      })
    }
    return targetFolders
      .map((f) => resultsByFolder.get(f.id))
      .filter((r): r is SyncFolderResult => Boolean(r))
  }

  async triggerBackfill(input: {
    accountId: string
    folderId: string
    dateSince: string
    dateUntil: string
    targetRuleId?: string
    budgetMs?: number
  }): Promise<BackfillFolderResult> {
    const runtime = this.runtimes.get(input.accountId)
    if (!runtime || !this.config) {
      throw new Error(`Account "${input.accountId}" is not registered`)
    }
    if (!runtime.account.enabled) {
      throw new Error(`Account "${input.accountId}" is disabled`)
    }
    const folder = runtime.account.folders.find((f) => f.id === input.folderId)
    if (!folder) {
      throw new Error(`Folder "${input.folderId}" not found on account "${input.accountId}"`)
    }
    const expectedGen = runtime.generation
    const activeConfig = this.config
    let result: BackfillFolderResult | null = null

    const exec = async (client: SyncImapClientLike, signal: AbortSignal) => {
      await this.deps.store.withAccountLock(input.accountId, async () => {
        result = await backfillFolder(
          {
            config: activeConfig,
            accountId: input.accountId,
            folder,
            client,
            dateSince: input.dateSince,
            dateUntil: input.dateUntil,
            targetRuleId: input.targetRuleId,
            budgetMs: input.budgetMs,
            signal
          },
          {
            store: this.deps.store,
            cli: this.deps.cli,
            notify: this.deps.notify,
            intents: this.deps.intents,
            now: this.deps.now,
            idGenerator: this.deps.idGenerator,
            regexFlags: this.deps.regexFlags,
            isStale: () => this.stopped || runtime.generation !== expectedGen
          }
        )
      })
    }

    if (runtime.account.syncMode === 'manual') {
      await this.runWithManualShortConnection(runtime, [folder], exec)
    } else {
      // M22: non-manual accounts MUST reuse their single managed session; never spawn a second short connection.
      if (runtime.startingPromise) {
        await runtime.startingPromise
      }
      if (!runtime.session) {
        if (runtime.lastStartError) {
          throw new StoreError(runtime.lastStartError.code, 'Account credential unavailable')
        }
        throw new Error(
          runtime.lastSyncError ?? `Account "${input.accountId}" session is not ready`
        )
      }
      await runtime.session.enqueueTask(async ({ client, signal }) => {
        await exec(client, signal)
      })
    }

    if (!result) {
      throw new Error('Backfill task did not produce a result')
    }
    return result
  }

  /** Stop all accounts concurrently within the provided deadline (default 1500ms). */
  async stopAll(timeoutMs = 1_500): Promise<void> {
    this.stopped = true
    const runtimes = Array.from(this.runtimes.values())
    await Promise.race([
      Promise.all(runtimes.map((rt) => this.stopRuntime(rt, timeoutMs))),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ])
    this.emitSnapshots()
  }
}
