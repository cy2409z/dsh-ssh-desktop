/**
 * Password authentication and link-only mode, end to end but offline.
 *
 * An in-process `ssh2` server plays the machine: it accepts one password, runs
 * `echo ok`, and forwards TCP channels to a fake DSH that answers 401 on the
 * clean root and 303 for a launch token. That covers the parts a live server
 * would otherwise be needed for: host-key trust on first use, password auth,
 * the local forward, and a link-only session that never starts or stops anything.
 *
 * Run: node test/ssh2-transport.js
 */
import { strict as assert } from 'node:assert'
import { generateKeyPairSync } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer, connect as connectTcp } from 'node:net'

import ssh2 from 'ssh2'

import { normalize } from '../lib/config.js'
import { RemoteSession } from '../lib/session.js'
import { HostKeyError, PasswordTransport } from '../lib/ssh2-transport.js'

const { Server } = ssh2

let failures = 0
const check = async (label, fn, timeoutMs = 30_000) => {
  let timer
  try {
    await Promise.race([
      fn(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error(`timed out after ${String(timeoutMs)}ms`)) }, timeoutMs)
      }),
    ])
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}\n     ${error instanceof Error ? error.stack : error}`)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** A free loopback port. */
async function freePort() {
  const server = createNetServer()
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  await new Promise((resolve) => { server.close(resolve) })
  return address.port
}

/**
 * A minimal SSH server: one password, `echo ok`, and tcpip forwarding to
 * loopback. Records every command it is asked to run.
 */
async function startFakeSsh({ user = 'dev', password = 'secret', forwardTo } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
  /** @type {string[]} */
  const commands = []
  const ssh = new Server({ hostKeys: [privateKey] }, (client) => {
    // A client that rejects the host key aborts the key exchange; that is an
    // expected outcome here, not an unhandled error.
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) ctx.accept()
      else ctx.reject()
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _reject, info) => {
          commands.push(info.command)
          const stream = acceptExec()
          if (info.command === 'echo ok') stream.write('ok\n')
          stream.exit(0)
          stream.end()
        })
      })
      client.on('tcpip', (accept, reject, info) => {
        if (info.destPort === 0) {
          reject()
          return
        }
        const stream = accept()
        // Link-only tests need the harness reachable on one port while the
        // tunnel binds another: the fake machine routes to `forwardTo` when set.
        const socket = connectTcp(forwardTo ?? info.destPort, '127.0.0.1')
        socket.on('error', () => { stream.close() })
        stream.on('error', () => { socket.destroy() })
        socket.pipe(stream).pipe(socket)
      })
    })
  })
  await new Promise((resolve) => { ssh.listen(0, '127.0.0.1', resolve) })
  const address = /** @type {import('node:net').AddressInfo} */ (ssh.address())
  return {
    port: address.port,
    commands,
    close: () => { ssh.close() },
  }
}

/** A fake DSH: 401 without a token, 303 with the right one, 200 after that. */
async function startFakeDsh(token = 'tok_attach') {
  const server = createHttpServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://x')
    const presented = url.searchParams.get('token')
    if (presented === null) {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('login required')
      return
    }
    if (presented !== token) {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('bad token')
      return
    }
    response.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth=fake; Path=/' })
    response.end()
  })
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = /** @type {import('node:net').AddressInfo} */ (server.address())
  return { port: address.port, close: () => { server.close() } }
}

/** Config for a password login against the fake machine. */
function passwordConfig(sshPort, extra = {}) {
  return normalize({
    id: 'attach1',
    name: 'attach',
    mode: 'attach',
    auth: 'password',
    host: '127.0.0.1',
    sshPort,
    sshUser: 'dev',
    remotePort: 3080,
    ...extra,
  })
}

await check('an unknown host key is reported with its fingerprint, not trusted silently', async () => {
  const machine = await startFakeSsh()
  try {
    const transport = new PasswordTransport(passwordConfig(machine.port), { password: 'secret' })
    let failure
    try {
      await transport.connect()
    } catch (error) {
      failure = error
    }
    assert.ok(failure instanceof HostKeyError, 'HostKeyError expected')
    assert.match(failure.offer.fingerprint, /^SHA256:[A-Za-z0-9+/]+$/)
    assert.equal(failure.offer.mismatch, false)
    transport.dispose()
  } finally {
    machine.close()
  }
})

await check('a wrong password fails with the server\'s own answer', async () => {
  const machine = await startFakeSsh()
  try {
    const config = passwordConfig(machine.port)
    const probe = new PasswordTransport(config, { password: 'secret' })
    let offer
    try { await probe.connect() } catch (error) { offer = error }
    probe.dispose()
    const wrong = new PasswordTransport(config, { password: 'not-the-password', knownHostKey: offer.offer.fingerprint })
    await assert.rejects(wrong.connect(), /SSH authentication failed/)
    wrong.dispose()
  } finally {
    machine.close()
  }
})

await check('the tunnel forwards a loopback port to the remote DSH', async () => {
  const machine = await startFakeSsh()
  const dsh = await startFakeDsh()
  try {
    const config = passwordConfig(machine.port, { remotePort: dsh.port })
    const probe = new PasswordTransport(config, { password: 'secret' })
    let offer
    try { await probe.connect() } catch (error) { offer = error }
    probe.dispose()
    const transport = new PasswordTransport(config, { password: 'secret', knownHostKey: offer.offer.fingerprint })
    await transport.connect()
    const localPort = await freePort()
    const bound = await transport.startTunnel(dsh.port, localPort)
    assert.equal(bound.localPort, localPort)
    const clean = await fetch(`http://127.0.0.1:${String(localPort)}/`)
    assert.equal(clean.status, 401, 'the DSH is reachable through the tunnel')
    const login = await fetch(`http://127.0.0.1:${String(localPort)}/?token=tok_attach`, { redirect: 'manual' })
    assert.equal(login.status, 303)
    transport.dispose()
  } finally {
    machine.close()
    dsh.close()
  }
})

await check('a link-only session links with a password and never manages the remote', async () => {
  const dsh = await startFakeDsh()
  // The tunnel binds the port the remote harness is *said* to listen on; the
  // fake machine routes that channel to the local DSH, standing in for a server
  // whose 3080 is not reachable from here.
  const tunnelPort = await freePort()
  const machine = await startFakeSsh({ forwardTo: dsh.port })
  try {
    const session = new RemoteSession(passwordConfig(machine.port, { remotePort: tunnelPort }))
    session.setCredentials({ password: 'secret', attachToken: 'tok_attach' })
    await session.connect()
    assert.equal(session.phase, 'error', 'the first connect stops on the unknown host key')
    assert.ok(session.hostKeyOffer !== undefined)
    session.setCredentials({
      password: 'secret',
      attachToken: 'tok_attach',
      knownHostKey: session.hostKeyOffer.fingerprint,
    })
    await session.connect()
    assert.equal(session.phase, 'ready')
    assert.equal(session.link.status, 'unavailable', 'the server plugin is not used')
    const page = await fetch(`http://127.0.0.1:${String(session.boundLocalPort)}/`)
    assert.equal(page.status, 401)
    const snapshot = session.snapshot()
    assert.equal(snapshot.url, null, 'the launch token never reaches the page')
    assert.equal(JSON.stringify(snapshot).includes('tok_attach'), false)
    await session.stop()
    assert.equal(session.phase, 'stopped')
    // Only the transport's authentication probe ran; no start/stop script did.
    assert.deepEqual(machine.commands, ['echo ok'], 'no remote management command was issued')
  } finally {
    machine.close()
    dsh.close()
  }
})

if (failures > 0) {
  console.error(`\n${String(failures)} ssh2 test(s) failed`)
  process.exit(1)
}
console.log('\nall ssh2 transport tests passed')