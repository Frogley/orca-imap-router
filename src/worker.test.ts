import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('reports os-keyring protection and makes zero external connections when idle', async () => {
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })
  const worker = await mountWorker(main, { host })
  const snapshot = await worker.request('router.getSnapshot')
  assert.equal(snapshot.protocolVersion, 1)
  assert.equal(snapshot.pluginVersion, '0.1.1')
  assert.equal(snapshot.secretProtection, 'os-keyring')
  assert.equal(snapshot.configuredAccountsCount, 0)
  assert.equal(snapshot.lastDiagnostic, null)
  assert.deepEqual(await worker.request('router.checkProtection'), { status: 'os-keyring' })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('degrades cleanly to unavailable when secrets.protection fails or is unavailable', async () => {
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'unavailable' }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('router.checkProtection'), { status: 'unavailable' })
  const snapshot = await worker.request('router.getSnapshot')
  assert.equal(snapshot.secretProtection, 'unavailable')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('validates router.testConnection input without leaking secrets or touching storage', async () => {
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('router.testConnection', {
    preset: '163',
    host: 'imap.example.invalid',
    port: 993,
    tlsMode: 'tls',
    username: 'user@example.invalid',
    password: 'super-secret-password',
    folder: 'INBOX',
    sendImapId: true,
    dateSince: '2026-02-29'
  })
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'invalid_input')
  assert.equal(JSON.stringify(result).includes('super-secret-password'), false)
  assert.equal(JSON.stringify(worker.posts).includes('super-secret-password'), false)
  assert.equal(JSON.stringify(worker.logs).includes('super-secret-password'), false)
  assert.deepEqual(host.data().storage, {})
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('does not leak schemeless proxy credentials in diagnostic snapshot or posts', async () => {
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('router.testConnection', {
    preset: '163',
    host: 'imap.example.invalid',
    port: 993,
    tlsMode: 'tls',
    username: 'user@example.invalid',
    password: 'super-secret-password',
    folder: 'INBOX',
    sendImapId: true,
    proxyUrl: 'u:synthetic-proxy-secret@proxy.example.invalid:99999'
  })
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'invalid_input')
  assert.equal(JSON.stringify(result).includes('synthetic-proxy-secret'), false)
  assert.equal(JSON.stringify(worker.posts).includes('synthetic-proxy-secret'), false)
  assert.equal(JSON.stringify(worker.logs).includes('synthetic-proxy-secret'), false)
  await worker.deactivate()
})

test('does not leak credential-bearing host URLs in logs, snapshots, or posts', async () => {
  const host = mockHost({
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('router.testConnection', {
    preset: '163',
    host: 'imaps://u:synthetic-host-secret@imap.example.invalid',
    port: 993,
    tlsMode: 'tls',
    username: 'user@example.invalid',
    password: 'super-secret-password',
    folder: 'INBOX',
    sendImapId: true,
    dateSince: '2026-02-29'
  })
  assert.equal(result.ok, false)
  assert.equal(result.host, '(invalid-host)')
  assert.equal(JSON.stringify(result).includes('synthetic-host-secret'), false)
  assert.equal(JSON.stringify(worker.posts).includes('synthetic-host-secret'), false)
  assert.equal(JSON.stringify(worker.logs).includes('synthetic-host-secret'), false)
  await worker.deactivate()
})
