/**
 * Password authentication over SSH, for hosts without a usable system-ssh
 * identity.
 *
 * The system-ssh transport (`transports.js`) deliberately runs with
 * `BatchMode=yes`: it never prompts and inherits whatever `~/.ssh/config` and
 * the ssh agent already provide. A server that only accepts a password cannot
 * be reached that way without an askpass helper, so this transport speaks SSH
 * directly (the `ssh2` package) and carries the password in memory only.
 *
 * Host keys are not taken on faith. The caller supplies the fingerprint it
 * already trusts; an unknown or changed key aborts the handshake and surfaces
 * as a `HostKeyError` with the fingerprint that was offered, so the UI can ask
 * the user to compare it with the server (the same trust-on-first-use shape the
 * dsh-go client uses). Nothing here writes the key anywhere — the desktop owns
 * that store.
 *
 * @module @dsh-ssh/core/ssh2-transport
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:net'

import ssh2 from 'ssh2'

const { Client } = ssh2

/** How long the TCP/SSH handshake may take. */
const READY_TIMEOUT_MS = 20_000

/** A command run only to prove authentication works. */
const CHECK_TIMEOUT_MS = 25_000

/**
 * OpenSSH-style fingerprint of a host key blob: `SHA256:` + unpadded base64.
 * @param {Buffer} key
 * @returns {string}
 */
export function hostKeyFingerprint(key) {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

/**
 * A host key the caller has not accepted yet (or one that changed).
 *
 * `offer` is UI-facing and carries no secret: the UI shows the fingerprint, the
 * user compares it with the server, and the desktop stores it on confirmation.
 */
export class HostKeyError extends Error {
  /**
   * @param {{ code: 'HOST_KEY_UNKNOWN' | 'HOST_KEY_MISMATCH', fingerprint: string, previous?: string, host: string, port: number }} details
   */
  constructor(details) {
    super(
      details.code === 'HOST_KEY_MISMATCH'
        ? `the host key of ${details.host}:${String(details.port)} changed`
        : `the host key of ${details.host}:${String(details.port)} is not trusted yet`,
    )
    this.name = 'HostKeyError'
    this.code = details.code
    /** @type {{ fingerprint: string, previous?: string, host: string, port: number, mismatch: boolean }} */
    this.offer = {
      fingerprint: details.fingerprint,
      previous: details.previous,
      host: details.host,
      port: details.port,
      mismatch: details.code === 'HOST_KEY_MISMATCH',
    }
  }
}

/**
 * One ssh2 connection per session, reused for commands and the local forward.
 *
 * Interface matches `SystemSshTransport` (`connect`/`exec`/`startTunnel`/
 * `dispose`/`forward`), so the session orchestrator does not care which one it
 * holds.
 */
export class PasswordTransport {
  /**
   * @param {import('./config.js').ConnectionConfig} config
   * @param {{ password?: string, knownHostKey?: string }} [options]
   */
  constructor(config, options = {}) {
    this.config = config
    /** Kept in memory only; never logged, never in `snapshot()`. */
    this.password = options.password
    /** The fingerprint the caller already trusts, if any. */
    this.knownHostKey = options.knownHostKey
    /** @type {import('ssh2').Client | undefined} */
    this.client = undefined
    /** @type {import('node:net').Server | undefined} */
    this.server = undefined
    /** @type {number | undefined} */
    this.boundPort = undefined
    /** @type {((error: unknown) => void) | undefined} */
    this.onDrop = undefined
    this.disposed = false
  }

  /** `user@host:port`, for error messages only (never a secret). */
  get target() {
    return `${this.config.sshUser}@${this.config.host}:${String(this.config.sshPort)}`
  }

  /**
   * Open the SSH connection, verify the host key and prove a command runs.
   * @param {(error: unknown) => void} [onDrop]
   */
  async connect(onDrop) {
    this.onDrop = onDrop
    if (typeof this.password !== 'string' || this.password === '') {
      throw new Error(`a password is required to log in to ${this.target}`)
    }
    const client = new Client()
    this.client = client
    /** @type {string | undefined} */
    let offered
    let settled = false
    await new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        fn(value)
      }
      client.once('ready', () => { finish(resolve) })
      client.once('error', (error) => {
        if (offered !== undefined) {
          const mismatch = this.knownHostKey !== undefined && this.knownHostKey !== '' && offered !== this.knownHostKey
          finish(
            reject,
            new HostKeyError({
              code: mismatch ? 'HOST_KEY_MISMATCH' : 'HOST_KEY_UNKNOWN',
              fingerprint: offered,
              previous: mismatch ? this.knownHostKey : undefined,
              host: this.config.host,
              port: this.config.sshPort,
            }),
          )
          return
        }
        finish(reject, new Error(`SSH authentication failed for ${this.target}: ${error.message}`))
      })
      client.on('close', () => {
        if (this.disposed || this.client !== client) return
        this.onDrop?.(new Error('the SSH connection closed'))
      })
      try {
        client.connect({
          host: this.config.host,
          port: this.config.sshPort,
          username: this.config.sshUser,
          password: this.password,
          readyTimeout: READY_TIMEOUT_MS,
          keepaliveInterval: 15_000,
          keepaliveCountMax: 4,
          hostVerifier: (key) => {
            const fingerprint = hostKeyFingerprint(key)
            if (this.knownHostKey === undefined || this.knownHostKey === '') {
              offered = fingerprint
              return false
            }
            if (fingerprint !== this.knownHostKey) {
              offered = fingerprint
              return false
            }
            return true
          },
        })
      } catch (error) {
        finish(reject, error)
      }
    }).catch((error) => {
      this.dispose()
      throw error
    })

    const check = await this.exec('echo ok', { timeoutMs: CHECK_TIMEOUT_MS })
    if (check.code !== 0) {
      this.dispose()
      throw new Error(
        `SSH authentication failed for ${this.target}: ${(check.stderr || check.stdout).trim() || `exit ${String(check.code)}`}`,
      )
    }
  }

  /**
   * @param {string} command
   * @param {{ timeoutMs?: number, input?: string }} [options]
   * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean }>}
   */
  exec(command, options = {}) {
    const client = this.client
    if (client === undefined) return Promise.reject(new Error('not connected'))
    return new Promise((resolve, reject) => {
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        fn(value)
      }
      client.exec(command, (error, stream) => {
        if (error !== undefined && error !== null) {
          finish(reject, error)
          return
        }
        let stdout = ''
        let stderr = ''
        let timedOut = false
        if (options.timeoutMs !== undefined) {
          timer = setTimeout(() => {
            timedOut = true
            stream.close()
          }, options.timeoutMs)
        }
        stream.on('data', (chunk) => { stdout += chunk })
        stream.stderr.on('data', (chunk) => { stderr += chunk })
        stream.on('close', (code) => { finish(resolve, { code: code ?? null, stdout, stderr, timedOut }) })
        stream.on('error', (streamError) => { finish(reject, streamError) })
        if (options.input !== undefined) stream.end(options.input)
        else stream.end()
      })
    })
  }

  /**
   * Bind a loopback listener and forward each connection to the remote port.
   * Opens one forwarded channel first, so a closed remote port is reported
   * before the UI is told the forward is up.
   * @param {number} remotePort
   * @param {number} localPort
   * @param {(line: string) => void} [onEvent]
   * @returns {Promise<{ localPort: number }>}
   */
  async startTunnel(remotePort, localPort, onEvent) {
    const client = this.client
    if (client === undefined) throw new Error('not connected')
    const actualLocal = localPort === 0 ? remotePort : localPort
    const target = this.target

    await new Promise((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', remotePort, (error, stream) => {
        if (error !== undefined && error !== null) {
          reject(
            new Error(
              `the remote harness is not reachable on 127.0.0.1:${String(remotePort)} over ${target}: ${error.message}`,
            ),
          )
          return
        }
        stream.destroy()
        resolve(undefined)
      })
    })

    /** @type {import('node:net').Server} */
    const server = createServer((socket) => {
      client.forwardOut('127.0.0.1', actualLocal, '127.0.0.1', remotePort, (error, stream) => {
        if (error !== undefined && error !== null) {
          socket.destroy()
          return
        }
        stream.on('error', () => { socket.destroy() })
        socket.on('error', () => { stream.destroy() })
        socket.pipe(stream).pipe(socket)
      })
    })
    this.server = server
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve(undefined)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(actualLocal, '127.0.0.1')
    }).catch((error) => {
      this.server = undefined
      try { server.close() } catch { /* never listened */ }
      const code = /** @type {any} */ (error)?.code
      const reason = code === 'EADDRINUSE' ? 'the port is already in use on this machine' : String(error?.message ?? error)
      throw new Error(`the local forward on 127.0.0.1:${String(actualLocal)} could not start: ${reason}`)
    })

    const address = server.address()
    this.boundPort = typeof address === 'object' && address !== null ? address.port : actualLocal
    onEvent?.(
      `listening on 127.0.0.1:${String(this.boundPort)} -> remote 127.0.0.1:${String(remotePort)} (ssh2, ${target})`,
    )
    return { localPort: this.boundPort }
  }

  /** Whether the forward is still bound. */
  get forward() {
    if (this.server === undefined || this.boundPort === undefined || !this.server.listening) return null
    return { localPort: this.boundPort, active: 1, total: 0 }
  }

  dispose() {
    this.disposed = true
    const server = this.server
    this.server = undefined
    this.boundPort = undefined
    try { server?.close() } catch { /* already closed */ }
    const client = this.client
    this.client = undefined
    try { client?.end() } catch { /* already gone */ }
  }
}