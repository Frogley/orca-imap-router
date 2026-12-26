import type {
  ConnectionTestInput,
  ConnectionTestResult,
  RouterSnapshot,
  SecretProtectionStatus
} from './types.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the sanitized Phase 1 router snapshot (no credentials). */
    'router.getSnapshot': {
      output: RouterSnapshot
    }
    /** Checks whether OS keyring protection is available via `secrets.protection`. */
    'router.checkProtection': {
      output: {
        status: SecretProtectionStatus
      }
    }
    /** Runs a one-shot, strictly read-only IMAP diagnostic without persisting credentials. */
    'router.testConnection': {
      input: ConnectionTestInput
      output: ConnectionTestResult
    }
  }

  interface PluginPanelEvents {
    /** Broadcast to open panels when snapshot state changes. */
    'router.snapshotChanged': RouterSnapshot
  }
}
