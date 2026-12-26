import type { OrcaWorkerApi } from 'orca/worker'
import { isValidHost } from './contracts.ts'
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
let generation = 0
let diagnosticSeq = 0
let latestCommittedSeq = 0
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

async function detectSecretProtection(
  orca: OrcaWorkerApi,
  runGen: number
): Promise<SecretProtectionStatus> {
  let detected: SecretProtectionStatus = 'unavailable'
  try {
    const result = await orca.host.call('secrets.protection')
    detected = result.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
  } catch (err) {
    detected = 'unavailable'
    orca.log(
      `secrets.protection check unavailable: ${err instanceof Error ? err.message : String(err)}`
    )
  }
  if (active && runGen === generation) {
    secretProtection = detected
  }
  return detected
}

export default function activate(orca: OrcaWorkerApi): void {
  active = true
  generation += 1
  const runGen = generation
  latestCommittedSeq = 0

  // Phase 1 performs no background network connections until a user explicitly runs diagnostics.
  void detectSecretProtection(orca, runGen).then(() => {
    if (active && runGen === generation) {
      orca.panels.post('router.snapshotChanged', buildSnapshot())
    }
  })

  orca.panels.handle('router.getSnapshot', async () => {
    await detectSecretProtection(orca, runGen)
    return buildSnapshot()
  })

  orca.panels.handle('router.checkProtection', async () => {
    const status = await detectSecretProtection(orca, runGen)
    if (active && runGen === generation) {
      orca.panels.post('router.snapshotChanged', buildSnapshot())
    }
    return { status }
  })

  orca.panels.handle('router.testConnection', async (input: ConnectionTestInput, context) => {
    const controller = new AbortController()
    activeDiagnostics.add(controller)
    diagnosticSeq += 1
    const seq = diagnosticSeq

    const onCallerAbort = () => controller.abort()
    if (context.signal.aborted) {
      controller.abort()
    } else {
      context.signal.addEventListener('abort', onCallerAbort, { once: true })
    }

    try {
      const result = await runReadOnlyDiagnostic(input, {}, controller.signal)
      const isCurrent = active && runGen === generation && !controller.signal.aborted && seq >= latestCommittedSeq
      if (isCurrent) {
        latestCommittedSeq = seq
        lastDiagnostic = result
        const loggedHost = isValidHost(result.host) ? result.host : '(invalid-host)'
        orca.log(
          `diagnostic host=${loggedHost} port=${result.port} ok=${String(result.ok)} idle=${String(result.idleSupported)}`
        )
        orca.panels.post('router.snapshotChanged', buildSnapshot())
      }
      return result
    } finally {
      context.signal.removeEventListener('abort', onCallerAbort)
      activeDiagnostics.delete(controller)
    }
  })
}

export async function deactivate(): Promise<void> {
  active = false
  generation += 1
  latestCommittedSeq = 0
  const controllers = Array.from(activeDiagnostics)
  activeDiagnostics.clear()
  for (const controller of controllers) {
    controller.abort()
  }
  lastDiagnostic = null
  secretProtection = 'unavailable'
}
