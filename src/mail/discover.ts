/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/discover.ts
 * See the repository LICENSE for the MIT license text.
 */
import dns from 'node:dns/promises'
import {
  matchConsumerDomain,
  PROVIDER_PRESETS,
  type MailboxDiscoveryResult
} from './providers.ts'
import type { ProviderPresetId } from '../types.ts'

const DNS_TIMEOUT_MS = 3_000

export type DnsResolverLike = {
  resolveSrv(
    hostname: string
  ): Promise<Array<{ name: string; port: number; priority: number; weight: number }>>
  resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>>
}

const defaultResolver: DnsResolverLike = {
  resolveSrv: (hostname) => dns.resolveSrv(hostname),
  resolveMx: (hostname) => dns.resolveMx(hostname)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, timeoutMs)

    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      }
    )
  })
}

function findPresetByImapHost(imapHost: string): ProviderPresetId | null {
  const host = imapHost.trim().toLowerCase().replace(/\.$/, '')
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    if (preset.host && preset.host.toLowerCase() === host) {
      return preset.id
    }
  }
  return null
}

function matchMxExchange(exchange: string): ProviderPresetId | null {
  const mx = exchange.trim().toLowerCase().replace(/\.$/, '')
  if (!mx) return null

  if (mx.endsWith('.qiye.aliyun.com') || mx === 'qiye.aliyun.com' || mx.endsWith('.mxhichina.com')) {
    return 'qiyealiyun'
  }
  if (
    mx.endsWith('.exmail.qq.com') ||
    /^mxbiz\d*\.qq\.com$/.test(mx) ||
    mx.endsWith('.qq.com')
  ) {
    return 'exmail'
  }
  if (mx.endsWith('.feishu.cn') || mx.endsWith('.larksuite.com')) {
    return 'feishu'
  }
  if (
    mx.endsWith('.mxmail.netease.com') ||
    mx.endsWith('ym.163.com') ||
    mx.endsWith('.qiye.163.com') ||
    mx.endsWith('.netease.com')
  ) {
    return 'qiye163'
  }
  if (mx.endsWith('.google.com') || mx.endsWith('.googlemail.com')) {
    return 'gmail'
  }
  if (mx.endsWith('.protection.outlook.com') || mx.endsWith('.outlook.com')) {
    return 'outlook'
  }
  if (mx.endsWith('.zoho.com') || mx.endsWith('.zohomail.com') || mx.endsWith('.zoho.eu')) {
    return 'zoho'
  }
  if (mx.endsWith('.messagingengine.com') || mx.endsWith('.fastmail.com')) {
    return 'fastmail'
  }
  return null
}

function makeUnknownResult(domain: string, mxExchange: string | null = null): MailboxDiscoveryResult {
  return {
    found: false,
    source: 'unknown',
    domain,
    preset: 'custom',
    providerName: PROVIDER_PRESETS.custom.label,
    host: '',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    mxExchange,
    hint: PROVIDER_PRESETS.custom.hint
  }
}

/**
 * Discover suggested IMAP settings from an email address using only its domain name.
 * Results are suggestions only; credentials must never be submitted without confirmation.
 */
export async function discoverMailboxByEmail(
  email: string,
  resolver: DnsResolverLike = defaultResolver
): Promise<MailboxDiscoveryResult> {
  const cleaned = email.trim().toLowerCase()
  const at = cleaned.lastIndexOf('@')
  if (at <= 0 || at === cleaned.length - 1) {
    return makeUnknownResult('')
  }
  const domain = cleaned.slice(at + 1)

  const direct = matchConsumerDomain(cleaned)
  if (direct) return direct

  const imapsSrv = await withTimeout(resolver.resolveSrv(`_imaps._tcp.${domain}`), DNS_TIMEOUT_MS)
  if (imapsSrv && imapsSrv.length > 0) {
    const valid = imapsSrv
      .filter((r) => r.name && r.name !== '.' && r.port > 0)
      .sort((a, b) => a.priority - b.priority || b.weight - a.weight)
    if (valid.length > 0) {
      const target = valid[0]
      const host = target.name.replace(/\.$/, '')
      const knownId = findPresetByImapHost(host)
      const preset = knownId ? PROVIDER_PRESETS[knownId] : null
      return {
        found: true,
        source: 'srv',
        domain,
        preset: knownId ?? 'custom',
        providerName: preset ? preset.label : `RFC 6186 SRV (${host})`,
        host,
        port: target.port,
        tlsMode: 'tls',
        sendImapId: preset ? preset.sendImapId : true,
        mxExchange: null,
        hint: preset ? preset.hint : `通过 DNS SRV 识别为 ${host}:${target.port} (SSL/TLS)`
      }
    }
  }

  const imapSrv = await withTimeout(resolver.resolveSrv(`_imap._tcp.${domain}`), DNS_TIMEOUT_MS)
  if (imapSrv && imapSrv.length > 0) {
    const valid = imapSrv
      .filter((r) => r.name && r.name !== '.' && r.port > 0)
      .sort((a, b) => a.priority - b.priority || b.weight - a.weight)
    if (valid.length > 0) {
      const target = valid[0]
      const host = target.name.replace(/\.$/, '')
      const knownId = findPresetByImapHost(host)
      const preset = knownId ? PROVIDER_PRESETS[knownId] : null
      const tlsMode = target.port === 993 ? 'tls' : 'starttls'
      return {
        found: true,
        source: 'srv',
        domain,
        preset: knownId ?? 'custom',
        providerName: preset ? preset.label : `RFC 6186 SRV (${host})`,
        host,
        port: target.port,
        tlsMode,
        sendImapId: preset ? preset.sendImapId : true,
        mxExchange: null,
        hint: preset
          ? preset.hint
          : `通过 DNS SRV 识别为 ${host}:${target.port} (${tlsMode.toUpperCase()})`
      }
    }
  }

  const mxRecords = await withTimeout(resolver.resolveMx(domain), DNS_TIMEOUT_MS)
  if (mxRecords && mxRecords.length > 0) {
    const sorted = [...mxRecords].sort((a, b) => a.priority - b.priority)
    for (const rec of sorted) {
      const matchedPresetId = matchMxExchange(rec.exchange)
      if (matchedPresetId) {
        const preset = PROVIDER_PRESETS[matchedPresetId]
        return {
          found: true,
          source: 'mx',
          domain,
          preset: matchedPresetId,
          providerName: preset.label,
          host: preset.host,
          port: preset.port,
          tlsMode: preset.tlsMode,
          sendImapId: preset.sendImapId,
          mxExchange: rec.exchange.replace(/\.$/, ''),
          hint: preset.hint
        }
      }
    }
    return makeUnknownResult(domain, sorted[0]?.exchange?.replace(/\.$/, '') ?? null)
  }

  return makeUnknownResult(domain, null)
}
