/** Transient, UI-only status for password SSH host-key confirmation. */
const STATES = new Set(['waiting', 'reconnecting', 'cancelled', 'connected', 'trust-error', 'reconnect-error'])

export class HostKeyFeedback {
  /** @param {(id: string) => void} [onChange] */
  constructor(onChange = () => {}) {
    this.states = new Map()
    this.onChange = onChange
  }

  /** @param {string} id @param {'waiting' | 'reconnecting' | 'cancelled' | 'connected' | 'trust-error' | 'reconnect-error' | null} state */
  set(id, state) {
    if (state !== null && !STATES.has(state)) throw new Error('invalid host-key feedback state')
    if (this.states.get(id) === state || (!this.states.has(id) && state === null)) return
    if (state === null) this.states.delete(id)
    else this.states.set(id, state)
    this.onChange(id)
  }

  /** @param {string} id */
  get(id) {
    return this.states.get(id) ?? null
  }

  /** @param {string} id */
  clear(id) {
    this.set(id, null)
  }
}

/**
 * Coordinate the visible states around a user decision without changing the
 * session's SSH phase or the trust store's ownership.
 * @param {{ id: string, ask: () => Promise<number>, trust: () => void, reconnect: () => Promise<boolean>, feedback: HostKeyFeedback }} options
 * @returns {Promise<'cancelled' | 'connected' | 'trust-error' | 'reconnect-error'>}
 */
export async function decideHostKey({ id, ask, trust, reconnect, feedback }) {
  feedback.set(id, 'waiting')
  let response
  try {
    response = await ask()
  } catch {
    response = 1
  }
  if (response !== 0) {
    feedback.set(id, 'cancelled')
    return 'cancelled'
  }

  feedback.set(id, 'reconnecting')
  try {
    trust()
  } catch {
    feedback.set(id, 'trust-error')
    return 'trust-error'
  }
  try {
    if (await reconnect()) {
      feedback.set(id, 'connected')
      return 'connected'
    }
  } catch { /* reported below as a reconnect failure */ }
  feedback.set(id, 'reconnect-error')
  return 'reconnect-error'
}
