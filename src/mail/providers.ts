/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/types.ts
 * See the repository LICENSE for the MIT license text.
 */
import type { ProviderPresetId, TlsMode } from '../types.ts'

export type MailboxDiscoverySource = 'domain' | 'srv' | 'mx' | 'unknown'

export type ProviderPreset = {
  id: ProviderPresetId
  label: string
  host: string
  port: number
  tlsMode: TlsMode
  sendImapId: boolean
  hint: string
}

/** Public IMAP provider presets. All presets default to TLS on port 993. */
export const PROVIDER_PRESETS: Record<ProviderPresetId, ProviderPreset> = {
  '163': {
    id: '163',
    label: '网易 163 邮箱',
    host: 'imap.163.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需开启 IMAP 并使用客户端授权码，登录时默认发送 RFC 2971 ID（通常不支持 IDLE，将自动轮询）。'
  },
  '126': {
    id: '126',
    label: '网易 126 邮箱',
    host: 'imap.126.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需开启 IMAP 并使用客户端授权码，登录时默认发送 RFC 2971 ID（通常不支持 IDLE，将自动轮询）。'
  },
  qq: {
    id: 'qq',
    label: 'QQ 邮箱',
    host: 'imap.qq.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需在账户设置开启 IMAP 并使用授权码，登录时默认发送 RFC 2971 ID。'
  },
  exmail: {
    id: 'exmail',
    label: '腾讯企业邮',
    host: 'imap.exmail.qq.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需在安全设置中生成客户端专用密码。'
  },
  qiye163: {
    id: 'qiye163',
    label: '网易企业邮',
    host: 'imap.qiye.163.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需启用 IMAP 并使用客户端授权密码（通常不支持 IDLE，将自动轮询）。'
  },
  qiyealiyun: {
    id: 'qiyealiyun',
    label: '阿里企业邮箱',
    host: 'imap.qiye.aliyun.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需启用 IMAP 并使用第三方客户端安全密码。'
  },
  aliyun: {
    id: 'aliyun',
    label: '阿里云邮箱',
    host: 'imap.aliyun.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需启用 IMAP 并使用客户端授权密码。'
  },
  feishu: {
    id: 'feishu',
    label: '飞书企业邮箱',
    host: 'imap.feishu.cn',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '需启用第三方邮箱客户端登录并使用专用密码。'
  },
  gmail: {
    id: 'gmail',
    label: 'Gmail / Google Workspace',
    host: 'imap.gmail.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: false,
    hint: '需开启两步验证并使用应用专用密码（Phase 1 暂不承诺 OAuth2）。'
  },
  outlook: {
    id: 'outlook',
    label: 'Outlook / Microsoft 365',
    host: 'outlook.office365.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: false,
    hint: '需确认租户允许 IMAP 与应用专用密码（Phase 1 暂不承诺 OAuth2）。'
  },
  icloud: {
    id: 'icloud',
    label: 'iCloud 邮箱',
    host: 'imap.mail.me.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: false,
    hint: '需在账户安全设置生成 App 专用密码。'
  },
  fastmail: {
    id: 'fastmail',
    label: 'Fastmail',
    host: 'imap.fastmail.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: false,
    hint: '需生成应用专用密码（App Password）。'
  },
  zoho: {
    id: 'zoho',
    label: 'Zoho Mail',
    host: 'imap.zoho.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: false,
    hint: '需开启 IMAP 访问，启用两步验证时使用应用专用密码。'
  },
  yahoo: {
    id: 'yahoo',
    label: 'Yahoo Mail',
    host: 'imap.mail.yahoo.com',
    port: 993,
    tlsMode: 'tls',
    sendImapId: false,
    hint: '需在账户安全设置生成应用专用密码。'
  },
  custom: {
    id: 'custom',
    label: '自定义 IMAP',
    host: '',
    port: 993,
    tlsMode: 'tls',
    sendImapId: true,
    hint: '支持标准 RFC 3501 IMAP 服务器（993 SSL/TLS 或 143 STARTTLS）。'
  }
}

export const PROVIDER_PRESET_LIST: readonly ProviderPreset[] = [
  PROVIDER_PRESETS['163'],
  PROVIDER_PRESETS['126'],
  PROVIDER_PRESETS.qq,
  PROVIDER_PRESETS.exmail,
  PROVIDER_PRESETS.qiye163,
  PROVIDER_PRESETS.qiyealiyun,
  PROVIDER_PRESETS.aliyun,
  PROVIDER_PRESETS.feishu,
  PROVIDER_PRESETS.gmail,
  PROVIDER_PRESETS.outlook,
  PROVIDER_PRESETS.icloud,
  PROVIDER_PRESETS.fastmail,
  PROVIDER_PRESETS.zoho,
  PROVIDER_PRESETS.yahoo,
  PROVIDER_PRESETS.custom
]

export type MailboxDiscoveryResult = {
  found: boolean
  source: MailboxDiscoverySource
  domain: string
  preset: ProviderPresetId
  providerName: string
  host: string
  port: number
  tlsMode: TlsMode
  sendImapId: boolean
  mxExchange: string | null
  hint: string
}

function buildFromPreset(
  domain: string,
  presetId: ProviderPresetId,
  overrides?: Partial<Pick<MailboxDiscoveryResult, 'host' | 'providerName'>>
): MailboxDiscoveryResult {
  const preset = PROVIDER_PRESETS[presetId]
  return {
    found: true,
    source: 'domain',
    domain,
    preset: presetId,
    providerName: overrides?.providerName ?? preset.label,
    host: overrides?.host ?? preset.host,
    port: preset.port,
    tlsMode: preset.tlsMode,
    sendImapId: preset.sendImapId,
    mxExchange: null,
    hint: preset.hint
  }
}

/** Synchronous domain-to-preset lookup without network calls. */
export function matchConsumerDomain(email: string): MailboxDiscoveryResult | null {
  const cleaned = email.trim().toLowerCase()
  const at = cleaned.lastIndexOf('@')
  if (at <= 0 || at === cleaned.length - 1) return null
  const domain = cleaned.slice(at + 1)

  if (domain === '163.com' || domain === 'vip.163.com') return buildFromPreset(domain, '163')
  if (domain === '126.com' || domain === 'vip.126.com') return buildFromPreset(domain, '126')
  if (domain === 'yeah.net') {
    return buildFromPreset(domain, '163', {
      host: 'imap.yeah.net',
      providerName: '网易 yeah.net 邮箱'
    })
  }
  if (domain === 'qq.com' || domain === 'foxmail.com' || domain === 'vip.qq.com') {
    return buildFromPreset(domain, 'qq')
  }
  if (domain === 'aliyun.com') return buildFromPreset(domain, 'aliyun')
  if (domain === 'gmail.com' || domain === 'googlemail.com') return buildFromPreset(domain, 'gmail')
  if (
    domain === 'outlook.com' ||
    domain === 'hotmail.com' ||
    domain === 'live.com' ||
    domain === 'msn.com' ||
    domain === 'live.cn' ||
    domain === 'outlook.cn' ||
    domain === 'hotmail.co.uk'
  ) {
    return buildFromPreset(domain, 'outlook')
  }
  if (domain === 'icloud.com' || domain === 'me.com' || domain === 'mac.com') {
    return buildFromPreset(domain, 'icloud')
  }
  if (domain === 'fastmail.com' || domain === 'fastmail.fm') {
    return buildFromPreset(domain, 'fastmail')
  }
  if (domain === 'zoho.com' || domain === 'zohomail.com') return buildFromPreset(domain, 'zoho')
  if (
    domain === 'yahoo.com' ||
    domain === 'yahoo.co.jp' ||
    domain === 'yahoo.co.uk' ||
    domain === 'ymail.com'
  ) {
    return buildFromPreset(domain, 'yahoo')
  }
  return null
}
