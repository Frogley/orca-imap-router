/**
 * SPDX-License-Identifier: MIT
 *
 * Copyright (c) 2026 dengsixue-stack
 * Copyright (c) 2026 Frogley
 *
 * Adapted from dengsixue-stack/mail-trigger v0.3.3.
 * Original source: src/proxy.test.ts
 * See the repository LICENSE for the MIT license text.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { ImapClient } from './imap.ts'
import { connectViaProxy, parseProxyUrl, sanitizeProxyString } from './proxy.ts'

function startLocalEchoTarget() {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.write('* OK [CAPABILITY IMAP4rev1 IDLE] Mock Imap Behind Proxy\r\n')
    let rx = ''
    socket.on('data', (chunk) => {
      rx += chunk.toString('utf8')
      while (rx.includes('\r\n')) {
        const idx = rx.indexOf('\r\n')
        const line = rx.slice(0, idx)
        rx = rx.slice(idx + 2)
        const tag = line.split(' ')[0]
        const upper = line.slice(tag.length + 1).toUpperCase()
        if (upper.startsWith('LOGIN ')) {
          socket.write(`${tag} OK Logged in\r\n`)
        } else if (upper === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1 IDLE\r\n')
          socket.write(`${tag} OK CAPABILITY done\r\n`)
        } else if (upper.startsWith('EXAMINE ')) {
          socket.write('* 3 EXISTS\r\n* OK [UIDVALIDITY 77]\r\n* OK [UIDNEXT 12]\r\n')
          socket.write(`${tag} OK [READ-ONLY] EXAMINE done\r\n`)
        } else if (upper === 'LOGOUT') {
          socket.write(`${tag} OK bye\r\n`)
          socket.end()
        } else {
          socket.write(`${tag} OK done\r\n`)
        }
      }
    })
  })
  return new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({
        port: addr.port,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy()
            server.close(() => done())
          })
      })
    })
  })
}

function startMockSocks5Proxy(opts: {
  targetHost: string
  targetPort: number
  expectedUser?: string
  expectedPass?: string
}) {
  const observedTargets: string[] = []
  const sockets = new Set<net.Socket>()

  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})

    let state: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting'
    let buf = Buffer.alloc(0)
    let upstream: net.Socket | null = null

    const processBuf = () => {
      if (state === 'tunnel') {
        if (buf.length > 0 && upstream && !upstream.destroyed) {
          upstream.write(buf)
          buf = Buffer.alloc(0)
        }
        return
      }
      if (state === 'greeting') {
        if (buf.length < 2) return
        const nmethods = buf[1]
        if (buf.length < 2 + nmethods) return
        const methods = buf.subarray(2, 2 + nmethods)
        buf = buf.subarray(2 + nmethods)
        if (opts.expectedUser) {
          if (!methods.includes(0x02)) {
            client.write(Buffer.from([0x05, 0xff]))
            client.end()
            return
          }
          state = 'auth'
          client.write(Buffer.from([0x05, 0x02]))
        } else {
          state = 'connect'
          client.write(Buffer.from([0x05, 0x00]))
        }
      }
      if (state === 'auth') {
        if (buf.length < 2) return
        const ulen = buf[1]
        if (buf.length < 2 + ulen + 1) return
        const user = buf.subarray(2, 2 + ulen).toString('utf8')
        const plen = buf[2 + ulen]
        if (buf.length < 3 + ulen + plen) return
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8')
        buf = buf.subarray(3 + ulen + plen)
        if (user !== opts.expectedUser || pass !== opts.expectedPass) {
          client.write(Buffer.from([0x01, 0x01]))
          client.end()
          return
        }
        state = 'connect'
        client.write(Buffer.from([0x01, 0x00]))
      }
      if (state === 'connect') {
        if (buf.length < 4) return
        const atyp = buf[3]
        let addrLen = 0
        let host = ''
        let offset = 4
        if (atyp === 0x01) {
          if (buf.length < 10) return
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
          offset = 8
        } else if (atyp === 0x03) {
          addrLen = buf[4]
          if (buf.length < 5 + addrLen + 2) return
          host = buf.subarray(5, 5 + addrLen).toString('utf8')
          offset = 5 + addrLen
        } else {
          client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          client.end()
          return
        }
        const port = buf.readUInt16BE(offset)
        buf = buf.subarray(offset + 2)
        observedTargets.push(`${host}:${port}`)
        state = 'tunnel'

        upstream = net.connect({ host: opts.targetHost, port: opts.targetPort }, () => {
          sockets.add(upstream!)
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (buf.length > 0) {
            upstream!.write(buf)
            buf = Buffer.alloc(0)
          }
          upstream!.pipe(client)
        })
        upstream.on('error', () => client.destroy())
        upstream.on('close', () => {
          if (upstream) sockets.delete(upstream)
          client.destroy()
        })
        client.on('close', () => upstream?.destroy())
      }
    }

    client.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      processBuf()
    })
  })

  return new Promise<{ port: number; observedTargets: string[]; close: () => Promise<void> }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo
        resolve({
          port: addr.port,
          observedTargets,
          close: () =>
            new Promise<void>((done) => {
              for (const s of sockets) s.destroy()
              server.close(() => done())
            })
        })
      })
    }
  )
}

function startMockHttpConnectProxy(opts: {
  targetHost: string
  targetPort: number
  expectedAuthHeader?: string
}) {
  const observedAuthorities: string[] = []
  const sockets = new Set<net.Socket>()

  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})

    let buf = Buffer.alloc(0)
    let upstream: net.Socket | null = null

    client.on('data', (chunk) => {
      if (upstream) {
        upstream.write(chunk)
        return
      }
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx < 0) return

      const headerBlock = buf.subarray(0, idx).toString('utf8')
      const remainder = buf.subarray(idx + 4)
      const lines = headerBlock.split('\r\n')
      const match = lines[0]?.match(/^CONNECT\s+(\S+)\s+HTTP\/1\./i)
      if (!match) {
        client.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        client.end()
        return
      }

      if (opts.expectedAuthHeader) {
        const authLine = lines.find((l) => l.toLowerCase().startsWith('proxy-authorization:'))
        const token = authLine?.split(':')[1]?.trim()
        if (token !== opts.expectedAuthHeader) {
          client.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
          client.end()
          return
        }
      }

      observedAuthorities.push(match[1])
      upstream = net.connect({ host: opts.targetHost, port: opts.targetPort }, () => {
        sockets.add(upstream!)
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (remainder.length > 0) upstream!.write(remainder)
        upstream!.pipe(client)
      })
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => {
        if (upstream) sockets.delete(upstream)
        client.destroy()
      })
      client.on('close', () => upstream?.destroy())
    })
  })

  return new Promise<{
    port: number
    observedAuthorities: string[]
    close: () => Promise<void>
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({
        port: addr.port,
        observedAuthorities,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy()
            server.close(() => done())
          })
      })
    })
  })
}

test('parses, sanitizes, and validates explicit proxy URLs', () => {
  assert.equal(parseProxyUrl('   '), null)
  assert.equal(parseProxyUrl('socks5://127.0.0.1:7897')?.protocol, 'socks5')
  assert.equal(parseProxyUrl('127.0.0.1:7897')?.normalizedUrl, 'http://127.0.0.1:7897')

  const withAuth = parseProxyUrl('socks5h://demo:s3cr3t@proxy.example.invalid:1080')
  assert.equal(withAuth?.username, 'demo')
  assert.equal(withAuth?.password, 's3cr3t')
  assert.equal(
    sanitizeProxyString('failed via socks5h://demo:s3cr3t@proxy.example.invalid:1080'),
    'failed via socks5h://***@proxy.example.invalid:1080'
  )
  assert.equal(
    sanitizeProxyString('Proxy-Authorization: Basic dXNlcjpwYXNz'),
    'Proxy-Authorization: Basic ***'
  )

  assert.throws(() => parseProxyUrl('ftp://127.0.0.1:21'), /Unsupported proxy protocol/)
})

test('connects ImapClient end-to-end through SOCKS5 proxy with auth and remote hostname', async () => {
  const target = await startLocalEchoTarget()
  const socks = await startMockSocks5Proxy({
    targetHost: '127.0.0.1',
    targetPort: target.port,
    expectedUser: 'demo-user',
    expectedPass: 'demo-pass'
  })

  try {
    const client = new ImapClient({
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'plain',
      allowInsecurePlain: true,
      proxyUrl: `socks5://demo-user:demo-pass@127.0.0.1:${socks.port}`
    })
    await client.connect()
    await client.login('user@example.invalid', 'app-pwd', false)
    const ex = await client.examine('INBOX')
    await client.close()

    assert.deepEqual(socks.observedTargets, ['imap.example.invalid:993'])
    assert.equal(ex.exists, 3)
    assert.equal(ex.uidValidity, 77)
    assert.equal(ex.uidNext, 12)
  } finally {
    await socks.close()
    await target.close()
  }
})

test('connects ImapClient end-to-end through HTTP CONNECT proxy and rejects failed auth', async () => {
  const target = await startLocalEchoTarget()
  const expectedAuth = `Basic ${Buffer.from('u1:p1', 'utf8').toString('base64')}`
  const httpProxy = await startMockHttpConnectProxy({
    targetHost: '127.0.0.1',
    targetPort: target.port,
    expectedAuthHeader: expectedAuth
  })

  try {
    await assert.rejects(
      () =>
        connectViaProxy({
          proxyUrl: `http://wrong:creds@127.0.0.1:${httpProxy.port}`,
          targetHost: 'imap.example.invalid',
          targetPort: 993
        }),
      /407/
    )

    const client = new ImapClient({
      host: 'imap.example.invalid',
      port: 993,
      tlsMode: 'plain',
      allowInsecurePlain: true,
      proxyUrl: `http://u1:p1@127.0.0.1:${httpProxy.port}`
    })
    await client.connect()
    await client.login('user@example.invalid', 'app-pwd', false)
    const ex = await client.examine('INBOX')
    await client.close()

    assert.deepEqual(httpProxy.observedAuthorities, ['imap.example.invalid:993'])
    assert.equal(ex.exists, 3)
  } finally {
    await httpProxy.close()
    await target.close()
  }
})

test('rejects invalid proxy hosts, ports, and SOCKS5 credential mismatches', async () => {
  assert.throws(() => parseProxyUrl('http://127.0.0.1:99999'), /Invalid proxy/)
  await assert.rejects(
    () =>
      connectViaProxy({
        proxyUrl: 'http://127.0.0.1:8080',
        targetHost: 'bad\r\nhost',
        targetPort: 993
      }),
    /Invalid proxy target host/
  )

  const target = await startLocalEchoTarget()
  const socks = await startMockSocks5Proxy({
    targetHost: '127.0.0.1',
    targetPort: target.port,
    expectedUser: 'good',
    expectedPass: 'good'
  })
  try {
    await assert.rejects(
      () =>
        connectViaProxy({
          proxyUrl: `socks5://bad:bad@127.0.0.1:${socks.port}`,
          targetHost: 'imap.example.invalid',
          targetPort: 993
        }),
      /authentication failed/
    )
  } finally {
    await socks.close()
    await target.close()
  }
})

test('redacts schemeless proxy credentials, keeps explicit port 80, rejects oversized CONNECT headers, and aborts cleanly', async () => {
  assert.throws(
    () => parseProxyUrl('u:synthetic-pass@proxy.example.invalid:99999'),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      assert.equal(msg.includes('synthetic-pass'), false)
      assert.equal(msg.includes('proxy.example.invalid'), false)
      return true
    }
  )
  assert.equal(
    sanitizeProxyString('failed via u:synthetic-pass@proxy.example.invalid:8080'),
    'failed via ***@proxy.example.invalid:8080'
  )
  assert.equal(parseProxyUrl('http://example.invalid:80')?.port, 80)

  const hugeSockets = new Set<net.Socket>()
  const hugeHeaderServer = net.createServer((socket) => {
    hugeSockets.add(socket)
    socket.on('close', () => hugeSockets.delete(socket))
    socket.on('error', () => {})
    socket.once('data', () => {
      socket.write(`HTTP/1.1 200 Connection Established\r\nX-Pad: ${'A'.repeat(20_000)}\r\n\r\n`)
    })
  })
  await new Promise<void>((resolve) => hugeHeaderServer.listen(0, '127.0.0.1', () => resolve()))
  const hugePort = (hugeHeaderServer.address() as net.AddressInfo).port

  const hangSockets = new Set<net.Socket>()
  const hangingServer = net.createServer((socket) => {
    hangSockets.add(socket)
    socket.on('close', () => hangSockets.delete(socket))
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', () => resolve()))
  const hangPort = (hangingServer.address() as net.AddressInfo).port

  try {
    await assert.rejects(
      () =>
        connectViaProxy({
          proxyUrl: `http://127.0.0.1:${hugePort}`,
          targetHost: 'imap.example.invalid',
          targetPort: 993
        }),
      /headers too large/
    )

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 30)
    await assert.rejects(
      () =>
        connectViaProxy({
          proxyUrl: `http://127.0.0.1:${hangPort}`,
          targetHost: 'imap.example.invalid',
          targetPort: 993,
          timeoutMs: 5000,
          signal: ac.signal
        }),
      /aborted/
    )
  } finally {
    for (const s of hugeSockets) s.destroy()
    for (const s of hangSockets) s.destroy()
    await new Promise<void>((resolve) => hugeHeaderServer.close(() => resolve()))
    await new Promise<void>((resolve) => hangingServer.close(() => resolve()))
  }
})

test('encodes IPv4-mapped IPv6 targets over SOCKS5 without throwing', async () => {
  const received: Buffer[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    client.on('error', () => {})
    let stage = 0
    client.on('data', (chunk) => {
      if (stage === 0) {
        stage = 1
        client.write(Buffer.from([0x05, 0x00]))
      } else {
        received.push(Buffer.from(chunk))
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as net.AddressInfo).port
  try {
    const sock = await connectViaProxy({
      proxyUrl: `socks5://127.0.0.1:${port}`,
      targetHost: '::ffff:127.0.0.1',
      targetPort: 993
    })
    sock.destroy()
    const pkt = Buffer.concat(received)
    assert.equal(pkt[3], 0x04)
    assert.deepEqual(
      pkt.subarray(4, 20),
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1])
    )
  } finally {
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('normalizes bracketed IPv6 targets for HTTP CONNECT and SOCKS5', async () => {
  const connectLines: string[] = []
  const httpSockets = new Set<net.Socket>()
  const httpServer = net.createServer((client) => {
    httpSockets.add(client)
    client.on('close', () => httpSockets.delete(client))
    client.on('error', () => {})
    client.once('data', (chunk) => {
      connectLines.push(chunk.toString('utf8').split('\r\n')[0] ?? '')
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const httpPort = (httpServer.address() as net.AddressInfo).port

  const socksPackets: Buffer[] = []
  const socksSockets = new Set<net.Socket>()
  const socksServer = net.createServer((client) => {
    socksSockets.add(client)
    client.on('close', () => socksSockets.delete(client))
    client.on('error', () => {})
    let stage = 0
    client.on('data', (chunk) => {
      if (stage === 0) {
        stage = 1
        client.write(Buffer.from([0x05, 0x00]))
      } else {
        socksPackets.push(Buffer.from(chunk))
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
      }
    })
  })
  await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', () => resolve()))
  const socksPort = (socksServer.address() as net.AddressInfo).port

  try {
    const c1 = await connectViaProxy({
      proxyUrl: `http://127.0.0.1:${httpPort}`,
      targetHost: '[::1]',
      targetPort: 993
    })
    c1.destroy()
    assert.equal(connectLines[0], 'CONNECT [::1]:993 HTTP/1.1')

    const c2 = await connectViaProxy({
      proxyUrl: `socks5://127.0.0.1:${socksPort}`,
      targetHost: '[::1]',
      targetPort: 993
    })
    c2.destroy()
    const pkt = Buffer.concat(socksPackets)
    assert.equal(pkt[3], 0x04)
  } finally {
    for (const s of httpSockets) s.destroy()
    for (const s of socksSockets) s.destroy()
    await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    await new Promise<void>((resolve) => socksServer.close(() => resolve()))
  }
})
