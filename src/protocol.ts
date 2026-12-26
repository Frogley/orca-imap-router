import type {
  AccountEditDto,
  AccountPageDto,
  ArchiveProfile,
  ArchiveProfileListDto,
  BotOption,
  ChatOption,
  ConnectionTestRequestInput,
  ConnectionTestResult,
  CopyArchivePathResult,
  DispatchStatus,
  JobSnapshotDto,
  RecordDetailDto,
  RecordPageDto,
  RecordsChangedEvent,
  RedispatchResult,
  RouterSnapshot,
  RulePageDto,
  SaveAccountRequest,
  SaveAccountResult,
  SaveRuleRequest,
  SaveRuleResult,
  SecretProtectionStatus,
  SimpleMutationResult
} from './types.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the sanitized global snapshot (no host, port, username, proxy, or credentials). */
    'router.getSnapshot': {
      output: RouterSnapshot
    }
    /** Checks whether OS keyring protection is available via `secrets.protection`. */
    'router.checkProtection': {
      output: {
        status: SecretProtectionStatus
      }
    }
    /** Runs a one-shot, strictly read-only IMAP diagnostic (by form credentials or saved accountId). */
    'router.testConnection': {
      input: ConnectionTestRequestInput
      output: ConnectionTestResult
    }
    /** Returns a sanitized, paged list of accounts (no host, port, username, proxy, or secrets). */
    'router.listAccounts': {
      input?: {
        cursor?: string
        limit?: number
      }
      output: AccountPageDto
    }
    /** Returns non-secret edit fields for a single explicitly requested account id. */
    'router.getAccount': {
      input: {
        accountId: string
      }
      output: {
        account: AccountEditDto | null
        configRevision: number
      }
    }
    /** Creates or updates an account with optimistic revision checking and reauthorization enforcement. */
    'router.saveAccount': {
      input: SaveAccountRequest
      output: SaveAccountResult
    }
    /** Deletes an account (and optionally its linked rules), preserving historical archives/records. */
    'router.deleteAccount': {
      input: {
        accountId: string
        expectedRevision: number
        removeLinkedRules?: boolean
      }
      output: SimpleMutationResult
    }
    /** Enables or disables an account without requiring credential re-entry. */
    'router.setAccountEnabled': {
      input: {
        accountId: string
        enabled: boolean
        expectedRevision: number
      }
      output: SimpleMutationResult
    }
    /** Submits an asynchronous incremental check job and returns its jobId immediately. */
    'router.checkNow': {
      input: {
        accountId: string
        folderIds?: string[]
      }
      output: {
        jobId: string
        status: 'queued'
      }
    }
    /** Submits an asynchronous date-range backfill job and returns its jobId immediately. */
    'router.backfill': {
      input: {
        accountId: string
        folderId: string
        dateSince: string
        dateUntil: string
        targetRuleId?: string
      }
      output: {
        jobId: string
        status: 'queued'
      }
    }
    /** Returns sanitized progress and result of a previously submitted job. */
    'router.getJob': {
      input: {
        jobId: string
      }
      output: JobSnapshotDto | null
    }
    /** Returns a paged list of Phase 2 routing rules ordered by ascending priority. */
    'router.listRules': {
      input?: {
        cursor?: string
        limit?: number
      }
      output: RulePageDto
    }
    /** Saves a routing rule; empty-condition rules return a digest-bound confirmation challenge. */
    'router.saveRule': {
      input: SaveRuleRequest
      output: SaveRuleResult
    }
    /** Deletes a routing rule without deleting archived bundles or history records. */
    'router.deleteRule': {
      input: {
        ruleId: string
        expectedRevision: number
      }
      output: SimpleMutationResult
    }
    /** Reorders routing rules persistently under the optimistic config revision check. */
    'router.reorderRules': {
      input: {
        expectedRevision: number
        orderedRuleIds: string[]
      }
      output: SimpleMutationResult
    }
    /** Moves a single rule up or down in the global effective priority order across all pages. */
    'router.moveRule': {
      input: {
        expectedRevision: number
        ruleId: string
        direction: 'up' | 'down'
      }
      output: SimpleMutationResult
    }
    /** Lists configured archive profiles. */
    'router.listArchiveProfiles': {
      output: ArchiveProfileListDto
    }
    /** Creates or updates an archive profile with absolute directory validation. */
    'router.saveArchiveProfile': {
      input: {
        expectedRevision: number
        profile: Omit<ArchiveProfile, 'schemaVersion'>
      }
      output: SimpleMutationResult
    }
    /** Deletes an archive profile when not referenced by any routing rule. */
    'router.deleteArchiveProfile': {
      input: {
        profileId: string
        expectedRevision: number
      }
      output: SimpleMutationResult
    }
    /** Lists reachable local Orca bots (remote/unreachable bots filtered out). */
    'router.listBots': {
      output: {
        bots: BotOption[]
        errorSummary: string | null
      }
    }
    /** Lists open chats for a given local Orca bot (closed chats excluded). */
    'router.listBotChats': {
      input: {
        botName: string
      }
      output: {
        chats: ChatOption[]
        errorSummary: string | null
      }
    }
    /** Returns a filtered, paged list of dispatch records with sanitized summaries. */
    'router.listRecords': {
      input?: {
        accountId?: string
        ruleId?: string
        status?: DispatchStatus
        cursor?: string
        limit?: number
      }
      output: RecordPageDto
    }
    /** Returns details for a single dispatch record including its stored archiveDir. */
    'router.getRecord': {
      input: {
        recordId: string
      }
      output: RecordDetailDto | null
    }
    /** Re-dispatches a single archived message locally without reconnecting to IMAP. */
    'router.redispatch': {
      input: {
        recordId: string
        confirmUncertain?: boolean
      }
      output: RedispatchResult
    }
    /** Copies the stored archiveDir for recordId via local pbcopy; never accepts arbitrary paths. */
    'router.copyArchivePath': {
      input: {
        recordId: string
      }
      output: CopyArchivePathResult
    }
  }

  interface PluginPanelEvents {
    /** Throttled global sanitized snapshot broadcast (<= 32 KiB, hard cap 200 KiB). */
    'router.snapshotChanged': RouterSnapshot
    /** Notification that dispatch records changed (triggers panel list refresh without full payload). */
    'router.recordsChanged': RecordsChangedEvent
    /** Throttled progress update for background checkNow/backfill jobs. */
    'router.jobChanged': JobSnapshotDto
  }
}
