/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/discover.test.ts
 * See the repository LICENSE for the MIT license text.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discoverMailboxByEmail, type DnsResolverLike } from './discover.ts'
import { matchConsumerDomain, PROVIDER_PRESETS } from './providers.ts'

function mockDns(opts: {
  imapsSrv?: Array<{ name: string; port: number; priority: number; weight: number }>
  imapSrv?: Array<{ name: string; port: number; priority: number; weight: number }>
  mx?: Array<{ exchange: string; priority: number }>
}): DnsResolverLike {
  return {
    async resolveSrv(hostname) {
      if (hostname.startsWith('_imaps._tcp.')) {
        if (opts.imapsSrv) return opts.imapsSrv
        throw new Error('ENODATA')
      }
      if (hostname.startsWith('_imap._tcp.')) {
        if (opts.imapSrv) return opts.imapSrv
        throw new Error('ENODATA')
      }
      throw new Error('ENODATA')
    },
    async resolveMx() {
      if (opts.mx) return opts.mx
      throw new Error('ENODATA')
    }
  }
}

test('keeps provider presets TLS-only and enables RFC 2971 ID for domestic providers', () => {
  assert.equal(PROVIDER_PRESETS['163'].host, 'imap.163.com')
  assert.equal(PROVIDER_PRESETS['163'].sendImapId, true)
  assert.equal(PROVIDER_PRESETS['126'].sendImapId, true)
  assert.equal(PROVIDER_PRESETS.qq.sendImapId, true)
  assert.equal(PROVIDER_PRESETS.gmail.sendImapId, false)
  assert.equal(PROVIDER_PRESETS.outlook.sendImapId, false)

  for (const preset of Object.values(PROVIDER_PRESETS)) {
    assert.equal(preset.tlsMode, 'tls')
    assert.equal(preset.port, 993)
  }
})

test('matches consumer domains synchronously without DNS calls', async () => {
  const qq = matchConsumerDomain('user@' + 'foxmail.com')
  assert.ok(qq)
  assert.equal(qq.preset, 'qq')
  assert.equal(qq.host, 'imap.qq.com')
  assert.equal(qq.sendImapId, true)

  const yeah = matchConsumerDomain('user@' + 'yeah.net')
  assert.ok(yeah)
  assert.equal(yeah.host, 'imap.yeah.net')

  const corp = await discoverMailboxByEmail(
    'user@' + 'gmail.com',
    mockDns({ mx: [{ exchange: 'ignored.example.invalid', priority: 1 }] })
  )
  assert.equal(corp.source, 'domain')
  assert.equal(corp.host, 'imap.gmail.com')
})

test('discovers custom domain via RFC 6186 SRV records before MX', async () => {
  const res = await discoverMailboxByEmail(
    'user@example.org',
    mockDns({
      imapsSrv: [{ name: 'mail.example.org.', port: 1993, priority: 10, weight: 5 }],
      mx: [{ exchange: 'mx1.feishu.cn', priority: 1 }]
    })
  )
  assert.equal(res.found, true)
  assert.equal(res.source, 'srv')
  assert.equal(res.host, 'mail.example.org')
  assert.equal(res.port, 1993)
  assert.equal(res.tlsMode, 'tls')
})

test('falls back to _imap._tcp SRV with STARTTLS when _imaps._tcp is absent', async () => {
  const res = await discoverMailboxByEmail(
    'user@example.net',
    mockDns({
      imapSrv: [{ name: 'imap.example.net.', port: 143, priority: 5, weight: 10 }]
    })
  )
  assert.equal(res.found, true)
  assert.equal(res.source, 'srv')
  assert.equal(res.host, 'imap.example.net')
  assert.equal(res.port, 143)
  assert.equal(res.tlsMode, 'starttls')
})

test('discovers enterprise presets from MX records using RFC 2606 domains', async () => {
  const aliyun = await discoverMailboxByEmail(
    'user@example.com',
    mockDns({
      mx: [
        { exchange: 'mx3.qiye.aliyun.com', priority: 15 },
        { exchange: 'mx1.qiye.aliyun.com', priority: 5 }
      ]
    })
  )
  assert.equal(aliyun.preset, 'qiyealiyun')
  assert.equal(aliyun.mxExchange, 'mx1.qiye.aliyun.com')

  const feishu = await discoverMailboxByEmail(
    'user@example.org',
    mockDns({ mx: [{ exchange: 'mx1.feishu.cn', priority: 10 }] })
  )
  assert.equal(feishu.preset, 'feishu')

  const exmail = await discoverMailboxByEmail(
    'user@example.net',
    mockDns({ mx: [{ exchange: 'mxbiz1.qq.com', priority: 5 }] })
  )
  assert.equal(exmail.preset, 'exmail')

  const qiye163 = await discoverMailboxByEmail(
    'user@example.invalid',
    mockDns({ mx: [{ exchange: 'hzmx01.mxmail.netease.com', priority: 5 }] })
  )
  assert.equal(qiye163.preset, 'qiye163')

  const gws = await discoverMailboxByEmail(
    'user@example.com',
    mockDns({ mx: [{ exchange: 'aspmx.l.google.com', priority: 1 }] })
  )
  assert.equal(gws.preset, 'gmail')

  const m365 = await discoverMailboxByEmail(
    'user@example.org',
    mockDns({ mx: [{ exchange: 'example-org.mail.protection.outlook.com', priority: 0 }] })
  )
  assert.equal(m365.preset, 'outlook')
})

test('returns unknown fallback cleanly when domain cannot be resolved or input is invalid', async () => {
  const unknown = await discoverMailboxByEmail(
    'admin@example.invalid',
    mockDns({ mx: [{ exchange: 'mail.example.invalid', priority: 10 }] })
  )
  assert.equal(unknown.found, false)
  assert.equal(unknown.source, 'unknown')
  assert.equal(unknown.preset, 'custom')
  assert.equal(unknown.mxExchange, 'mail.example.invalid')

  const invalid = await discoverMailboxByEmail('not-an-email', mockDns({}))
  assert.equal(invalid.found, false)
  assert.equal(invalid.domain, '')
})
