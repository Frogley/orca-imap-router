import type { OrcaWorkerApi } from 'orca/worker'
import { runReadOnlyDiagnostic } from './diagnostics.ts'
import {
  PLUGIN_VERSION,
  PROTOCOL_VERSION,
  type ConnectionTestInput,
  type ConnectionTestResult,
  type RouterSnapshot,
  type SecretProtectionStatus
} from './types.ts'

let secretProtection: SecretProtectionStatus = 'unavailable'
let lastDiagnostic: ConnectionTestResult | null = null
let active = false
const activeDiagnostics = new Set<AbortController>()

function buildSnapshot(): RouterSnapshot {
  return {
    protocolVersion: PROTOCOL_VERSION,
    pluginVersion: PLUGIN_VERSION,
    secretProtection,
    configuredAccountsCount: 0,
    lastDiagnostic
  }
}

async function detectSecretProtection(orca: OrcaWorkerApi): Promise<SecretProtectionStatus> {
  try {
    const result = await orca.host.call('secrets.protection')
    secretProtection = result.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
  } catch (err) {
    secretProtection = 'unavailable'
    orca.log(
      `secrets.protection check unavailable: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  return secretProtection
}

export default function activate(orca: OrcaWorkerApi): void {
  active = true
  // Phase 1 performs no background network connections until a user explicitly runs diagnostics.
  void detectSecretProtection(orca).then(() => {
    if (active) {
      orca.panels.post('router.snapshotChanged', buildSnapshot())
    }
  })

  orca.panels.handle('router.getSnapshot', async () => {
    await detectSecretProtection(orca)
    return buildSnapshot()
  })

  orca.panels.handle('router.checkProtection', async () => {
    const status = await detectSecretProtection(orca)
    orca.panels.post('router.snapshotChanged', buildSnapshot())
    return { status }
  })

  orca.panels.handle('router.testConnection', async (input: ConnectionTestInput, context) => {
    const controller = new AbortController()
    activeDiagnostics.add(controller)

    const onCallerAbort = () => controller.abort()
    if (context.signal.aborted) {
      controller.abort()
    } else {
      context.signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    try {
      const result = await runReadOnlyDiagnostic(input, {}, controller.signal)
      lastDiagnostic = result
      orca.log(
        `diagnostic host=${result.host} port=${result.port} ok=${String(result.ok)} idle=${String(result.idleSupported)}`
      )
      orca.panels.post('router.snapshotChanged', buildSnapshot())
      return result
    } finally {
      context.signal.removeEventListener('abort', onCallerAbort)
      activeDiagnostics.delete(controller)
    }
  })
}

export async function deactivate(): Promise<void> {
  active = false
  const controllers = Array.from(activeDiagnostics)
  activeDiagnostics.clear()
  for (const controller of controllers) {
    controller.abort()
  }
  lastDiagnostic = null
  secretProtection = 'unavailable'
}
