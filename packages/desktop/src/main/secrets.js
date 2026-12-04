/**
 * The desktop's secret store: SSH passwords and link-only launch tokens, plus
 * the host keys the user has accepted.
 *
 * Secrets are encrypted with Electron's `safeStorage` (DPAPI on Windows) and
 * written to `secrets.json` under the app's userData directory. They never go
 * into `connections.json`, the diagnostic log, `snapshot()`, or a page: the
 * renderer only ever learns whether one is set.
 *
 * Host keys are not secrets; they live in `hostkeys.json` so the user can see
 * (and delete) what this app trusts.
 *
 * Writes are atomic (temp file + rename) like the connection store, so a crash
 * cannot leave a half-written vault behind. A vault that cannot be decrypted
 * (another Windows account, a copied profile) degrades to "no secret": the
 * connection then reports that a password or token is needed instead of
 * crashing.
 *
 * @module dsh-ssh-desktop/secrets
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { safeStorage } from 'electron'

const VAULT_VERSION = 1

/** @param {string} value */
function encrypt(value) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('the operating system credential store is unavailable, so secrets cannot be saved')
  }
  return safeStorage.encryptString(value).toString('base64')
}

/** @param {unknown} encoded */
function decrypt(encoded) {
  if (typeof encoded !== 'string' || encoded === '') return undefined
  if (!safeStorage.isEncryptionAvailable()) return undefined
  try {
    return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
  } catch {
    return undefined
  }
}

export class SecretVault {
  /** @param {string} dir the app's userData directory */
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'secrets.json')
    this.hostKeysFile = join(dir, 'hostkeys.json')
  }

  /** @param {string} file @param {any} fallback */
  #read(file, fallback) {
    if (!existsSync(file)) return fallback
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return fallback
      return parsed
    } catch {
      return fallback
    }
  }

  /** @param {string} file @param {unknown} data */
  #write(file, data) {
    mkdirSync(this.dir, { recursive: true })
    // Keep the plaintext-looking temp name out of the store: the file is either
    // the vault or the temp, never both.
    const temp = `${file}.${String(process.pid)}.tmp`
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, file)
  }

  /** @returns {{ version: number, tokens: Record<string, string>, passwords: Record<string, string> }} */
  #vault() {
    const raw = this.#read(this.file, {})
    return {
      version: VAULT_VERSION,
      tokens: typeof raw.tokens === 'object' && raw.tokens !== null ? raw.tokens : {},
      passwords: typeof raw.passwords === 'object' && raw.passwords !== null ? raw.passwords : {},
    }
  }

  /** Throw unless secrets can actually be encrypted on this machine. */
  assertAvailable() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('the operating system credential store is unavailable, so secrets cannot be saved')
    }
  }

  /** @param {string} id */
  getToken(id) {
    return decrypt(this.#vault().tokens[id])
  }

  /** @param {string} id */
  hasToken(id) {
    return typeof this.#vault().tokens[id] === 'string'
  }

  /** @param {string} id @param {string} token */
  setToken(id, token) {
    const vault = this.#vault()
    vault.tokens[id] = encrypt(token)
    this.#write(this.file, vault)
  }

  /** @param {string} id */
  clearToken(id) {
    const vault = this.#vault()
    if (!(id in vault.tokens)) return
    delete vault.tokens[id]
    this.#write(this.file, vault)
  }

  /** @param {string} id */
  getPassword(id) {
    return decrypt(this.#vault().passwords[id])
  }

  /** @param {string} id */
  hasPassword(id) {
    return typeof this.#vault().passwords[id] === 'string'
  }

  /** @param {string} id @param {string} password */
  setPassword(id, password) {
    const vault = this.#vault()
    vault.passwords[id] = encrypt(password)
    this.#write(this.file, vault)
  }

  /** @param {string} id */
  clearPassword(id) {
    const vault = this.#vault()
    if (!(id in vault.passwords)) return
    delete vault.passwords[id]
    this.#write(this.file, vault)
  }

  /** @param {string} id forget both secrets of a removed connection */
  forget(id) {
    const vault = this.#vault()
    let changed = false
    for (const table of [vault.tokens, vault.passwords]) {
      if (id in table) {
        delete table[id]
        changed = true
      }
    }
    if (changed) this.#write(this.file, vault)
  }

  /** @param {string} host @param {number} port */
  #hostKeyId(host, port) {
    return `${host}:${String(port)}`
  }

  /** @param {string} host @param {number} port */
  getHostKey(host, port) {
    if (host === '') return undefined
    const raw = this.#read(this.hostKeysFile, {})
    const keys = typeof raw.keys === 'object' && raw.keys !== null ? raw.keys : {}
    const value = keys[this.#hostKeyId(host, port)]
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  /** @param {string} host @param {number} port @param {string} fingerprint */
  setHostKey(host, port, fingerprint) {
    const raw = this.#read(this.hostKeysFile, {})
    const keys = typeof raw.keys === 'object' && raw.keys !== null ? raw.keys : {}
    keys[this.#hostKeyId(host, port)] = fingerprint
    this.#write(this.hostKeysFile, { version: VAULT_VERSION, keys })
  }

  /** @param {string} host @param {number} port */
  forgetHostKey(host, port) {
    const raw = this.#read(this.hostKeysFile, {})
    const keys = typeof raw.keys === 'object' && raw.keys !== null ? raw.keys : {}
    if (!(this.#hostKeyId(host, port) in keys)) return
    delete keys[this.#hostKeyId(host, port)]
    this.#write(this.hostKeysFile, { version: VAULT_VERSION, keys })
  }
}