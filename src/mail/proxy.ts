/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/proxy.ts
 * See the repository LICENSE for the MIT license text.
 */
import net from 'node:net'
import tls from 'node:tls'
import type { ProxyProtocol } from '../types.ts'

export type ParsedProxyConfig = {
  protocol: ProxyProtocol
  host: string
  port: number
  username: string
  password: string
  normalizedUrl: string
}

export type ProxyConnectOptions = {
  proxyUrl: string
  targetHost: string
  targetPort: number
  timeoutMs?: number
}

/** Mask credentials embedded inside proxy URLs before logging or throwing errors. */
export function sanitizeProxyString(text: string): string {
  return text
    .replace(/((?:https?|socks5h?|socks):\/\/)([^/@\s]+)@/gi, '$1***@')
    .replace(/(Proxy-Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***')
}

/** Parse and validate an explicit HTTP(S) CONNECT or SOCKS5 proxy URL. */
export function parseProxyUrl(raw: string): ParsedProxyConfig | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  const candidate = hasScheme ? trimmed : `http://${trimmed}`

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid proxy URL: ${sanitizeProxyString(trimmed)}`)
  }

  const scheme = parsed.protocol.toLowerCase()
  let protocol: ProxyProtocol
  if (scheme === 'http:') protocol = 'http'
  else if (scheme === 'https:') protocol = 'https'
  else if (scheme === 'socks5:' || scheme === 'socks5h:' || scheme === 'socks:') protocol = 'socks5'
  else {
    throw new Error(`Unsupported proxy protocol "${parsed.protocol}" (use http, https, or socks5)`)
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').trim()
  if (!host || /[\r\n\0\s]/.test(host)) {
    throw new Error('Proxy host is required')
  }

  const defaultPort = protocol === 'socks5' ? 1080 : protocol === 'https' ? 443 : 8080
  const port = parsed.port ? Number(parsed.port) : defaultPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid proxy port in URL: ${sanitizeProxyString(trimmed)}`)
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : ''
  const password = parsed.password ? decodeURIComponent(parsed.password) : ''
  const hostFormatted = host.includes(':') ? `[${host}]` : host

  return {
    protocol,
    host,
    port,
    username,
    password,
    normalizedUrl: `${protocol}://${hostFormatted}:${port}`
  }
}

class SocketChunkReader {
  private readonly socket: net.Socket | tls.TLSSocket
  private buf: Buffer = Buffer.alloc(0)
  private waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = []
  private endedError: Error | null = null
  private detached = false

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket
    this.onData = this.onData.bind(this)
    this.onError = this.onError.bind(this)
    this.onClose = this.onClose.bind(this)
    socket.on('data', this.onData)
    socket.on('error', this.onError)
    socket.on('close', this.onClose)
  }

  private onData(chunk: Buffer): void {
    if (this.detached) return
    this.buf = Buffer.concat([this.buf, chunk])
    const pending = this.waiters.splice(0, this.waiters.length)
    for (const waiter of pending) waiter.resolve()
  }

  private onError(err: Error): void {
    if (this.detached) return
    this.failAll(err)
  }

  private onClose(): void {
    if (this.detached) return
    this.failAll(new Error('Proxy connection closed unexpectedly'))
  }

  private failAll(err: Error): void {
    this.endedError = err
    const pending = this.waiters.splice(0, this.waiters.length)
    for (const waiter of pending) waiter.reject(err)
  }

  private waitForMoreData(): Promise<void> {
    if (this.endedError) return Promise.reject(this.endedError)
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  async readExact(count: number): Promise<Buffer> {
    while (this.buf.length < count) {
      await this.waitForMoreData()
    }
    const out = this.buf.subarray(0, count)
    this.buf = this.buf.subarray(count)
    return out
  }

  async readUntilHeaderEnd(maxBytes = 16_384): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf('\r\n\r\n')
      if (idx >= 0) {
        const headerText = this.buf.subarray(0, idx).toString('utf8')
        this.buf = this.buf.subarray(idx + 4)
        return headerText
      }
      if (this.buf.length > maxBytes) {
        throw new Error('Proxy HTTP CONNECT response headers too large')
      }
      await this.waitForMoreData()
    }
  }

  /** Pause the stream, detach listeners, and push any prefetched tunnel bytes back onto the socket. */
  detachAndRestoreRemainder(): void {
    if (this.detached) return
    this.detached = true
    this.socket.pause()
    this.socket.off('data', this.onData)
    this.socket.off('error', this.onError)
    this.socket.off('close', this.onClose)
    if (this.buf.length > 0) {
      const remainder = this.buf
      this.buf = Buffer.alloc(0)
      this.socket.unshift(remainder)
    }
  }
}

function socks5ReplyErrorMessage(code: number): string {
  switch (code) {
    case 0x01:
      return 'general SOCKS server failure'
    case 0x02:
      return 'connection not allowed by ruleset'
    case 0x03:
      return 'network unreachable'
    case 0x04:
      return 'host unreachable'
    case 0x05:
      return 'connection refused by destination'
    case 0x06:
      return 'TTL expired'
    case 0x07:
      return 'command not supported'
    case 0x08:
      return 'address type not supported'
    default:
      return `reply code 0x${code.toString(16)}`
  }
}

function encodeIpv4(ip: string): Buffer {
  return Buffer.from(ip.split('.').map((octet) => Number(octet)))
}

function encodeIpv6(ip: string): Buffer {
  const [leftRaw, rightRaw] = ip.split('::')
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
  const right = rightRaw !== undefined ? (rightRaw ? rightRaw.split(':').filter(Boolean) : []) : []
  const missing = rightRaw !== undefined ? Math.max(0, 8 - left.length - right.length) : 0
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) {
    out.writeUInt16BE(parseInt(groups[i] || '0', 16), i * 2)
  }
  return out
}

function buildSocks5ConnectPacket(targetHost: string, targetPort: number): Buffer {
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(targetPort, 0)

  if (net.isIPv4(targetHost)) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), encodeIpv4(targetHost), portBuf])
  }
  if (net.isIPv6(targetHost)) {
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), encodeIpv6(targetHost), portBuf])
  }
  const hostBuf = Buffer.from(targetHost, 'utf8')
  if (hostBuf.length > 255) {
    throw new Error('Target hostname exceeds 255 bytes for SOCKS5')
  }
  return Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
    hostBuf,
    portBuf
  ])
}

async function openRawSocket(
  proxy: ParsedProxyConfig,
  timeoutMs: number
): Promise<net.Socket | tls.TLSSocket> {
  return await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      sock.destroy()
      reject(new Error(`Proxy connection to ${proxy.host}:${proxy.port} timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const onConnected = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(sock)
    }

    const sock =
      proxy.protocol === 'https'
        ? tls.connect(
            {
              host: proxy.host,
              port: proxy.port,
              servername: proxy.host,
              rejectUnauthorized: true
            },
            onConnected
          )
        : net.connect({ host: proxy.host, port: proxy.port }, onConnected)

    sock.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`Proxy connection failed (${proxy.host}:${proxy.port}): ${sanitizeProxyString(err.message)}`))
    })
  })
}

async function negotiateSocks5(
  socket: net.Socket,
  proxy: ParsedProxyConfig,
  targetHost: string,
  targetPort: number
): Promise<void> {
  const reader = new SocketChunkReader(socket)
  try {
    const hasAuth = proxy.username.length > 0 || proxy.password.length > 0
    const greeting = hasAuth
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00])
    socket.write(greeting)

    const methodReply = await reader.readExact(2)
    if (methodReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 greeting version: ${methodReply[0]}`)
    }
    const chosenMethod = methodReply[1]
    if (chosenMethod === 0xff) {
      throw new Error('SOCKS5 proxy rejected authentication methods')
    }
    if (chosenMethod === 0x02) {
      if (!hasAuth) {
        throw new Error('SOCKS5 proxy requires username/password authentication')
      }
      const userBuf = Buffer.from(proxy.username, 'utf8')
      const passBuf = Buffer.from(proxy.password, 'utf8')
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 proxy credentials exceed 255 bytes')
      }
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf
        ])
      )
      const authReply = await reader.readExact(2)
      if (authReply[1] !== 0x00) {
        throw new Error('SOCKS5 proxy authentication failed')
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${chosenMethod}`)
    }

    socket.write(buildSocks5ConnectPacket(targetHost, targetPort))
    const head = await reader.readExact(4)
    if (head[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 reply version: ${head[0]}`)
    }
    if (head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed: ${socks5ReplyErrorMessage(head[1])}`)
    }

    const atyp = head[3]
    if (atyp === 0x01) {
      await reader.readExact(6)
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1)
      await reader.readExact(lenBuf[0] + 2)
    } else if (atyp === 0x04) {
      await reader.readExact(18)
    } else {
      throw new Error(`Unsupported SOCKS5 bound address type: ${atyp}`)
    }

    reader.detachAndRestoreRemainder()
  } catch (err) {
    reader.detachAndRestoreRemainder()
    throw err
  }
}

async function negotiateHttpConnect(
  socket: net.Socket | tls.TLSSocket,
  proxy: ParsedProxyConfig,
  targetHost: string,
  targetPort: number
): Promise<void> {
  const reader = new SocketChunkReader(socket)
  try {
    const authority = targetHost.includes(':')
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: Keep-Alive'
    ]
    if (proxy.username || proxy.password) {
      const token = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64')
      lines.push(`Proxy-Authorization: Basic ${token}`)
    }
    lines.push('', '')
    socket.write(lines.join('\r\n'))

    const headers = await reader.readUntilHeaderEnd()
    const statusLine = headers.split('\r\n')[0] ?? ''
    const match = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s+(.*))?$/i)
    if (!match) {
      throw new Error(`Invalid proxy HTTP CONNECT response: ${sanitizeProxyString(statusLine)}`)
    }
    const statusCode = Number(match[1])
    if (statusCode !== 200) {
      const reason = match[2] ? ` ${match[2].trim()}` : ''
      throw new Error(`HTTP proxy CONNECT failed with ${statusCode}${reason}`)
    }

    reader.detachAndRestoreRemainder()
  } catch (err) {
    reader.detachAndRestoreRemainder()
    throw err
  }
}

/** Establish a tunnel socket through an explicit HTTP(S) CONNECT or SOCKS5 proxy. */
export async function connectViaProxy(
  options: ProxyConnectOptions
): Promise<net.Socket | tls.TLSSocket> {
  const proxy = parseProxyUrl(options.proxyUrl)
  if (!proxy) {
    throw new Error('Proxy URL is empty')
  }
  if (!options.targetHost || /[\r\n\0\s]/.test(options.targetHost)) {
    throw new Error('Invalid proxy target host')
  }
  if (!Number.isInteger(options.targetPort) || options.targetPort < 1 || options.targetPort > 65535) {
    throw new Error('Invalid proxy target port')
  }

  const timeoutMs = options.timeoutMs ?? 15_000
  const sock = await openRawSocket(proxy, timeoutMs)

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      proxy.protocol === 'socks5'
        ? negotiateSocks5(sock as net.Socket, proxy, options.targetHost, options.targetPort)
        : negotiateHttpConnect(sock, proxy, options.targetHost, options.targetPort),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Proxy handshake timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      })
    ])
    return sock
  } catch (err) {
    sock.destroy()
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}
