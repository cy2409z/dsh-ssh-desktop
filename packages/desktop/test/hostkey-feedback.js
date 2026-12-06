/**
 * The host-key decision flow: which transient state the manager page sees while
 * the user is deciding, and after the decision, without touching the session's
 * SSH phase or the trust store.
 *
 * Run: node test/hostkey-feedback.js
 */
import { strict as assert } from 'node:assert'

import { HostKeyFeedback, decideHostKey } from '../src/main/host-key-feedback.js'

let failures = 0
const check = async (label, fn) => {
  try {
    await fn()
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}\n     ${error instanceof Error ? error.stack : error}`)
  }
}

/** A feedback table for one test. */
function recorder() {
  return { feedback: new HostKeyFeedback() }
}

await check('an offer reads as "waiting" until the user answers', async () => {
  const { feedback } = recorder()
  /** @type {string[]} */
  const states = []
  const result = await decideHostKey({
    id: 'devbox',
    ask: async () => { states.push(feedback.get('devbox') ?? 'none'); return 0 },
    trust: () => { states.push('trust') },
    reconnect: async () => { states.push(feedback.get('devbox') ?? 'none'); return true },
    feedback,
  })
  assert.equal(result, 'connected')
  assert.deepEqual(states, ['waiting', 'trust', 'reconnecting'])
  assert.equal(feedback.get('devbox'), 'connected')
})

await check('cancelling never stores the key and never reconnects', async () => {
  const { feedback } = recorder()
  let trusted = false
  let reconnected = false
  const result = await decideHostKey({
    id: 'devbox',
    ask: async () => 1,
    trust: () => { trusted = true },
    reconnect: async () => { reconnected = true; return true },
    feedback,
  })
  assert.equal(result, 'cancelled')
  assert.equal(trusted, false)
  assert.equal(reconnected, false)
  assert.equal(feedback.get('devbox'), 'cancelled')
})

await check('a dialog that throws counts as cancel, not as acceptance', async () => {
  const { feedback } = recorder()
  let trusted = false
  const result = await decideHostKey({
    id: 'devbox',
    ask: async () => { throw new Error('no answerer') },
    trust: () => { trusted = true },
    reconnect: async () => true,
    feedback,
  })
  assert.equal(result, 'cancelled')
  assert.equal(trusted, false)
  assert.equal(feedback.get('devbox'), 'cancelled')
})

await check('an accepted key that cannot be stored is its own outcome', async () => {
  const { feedback } = recorder()
  let reconnected = false
  const result = await decideHostKey({
    id: 'devbox',
    ask: async () => 0,
    trust: () => { throw new Error('EACCES') },
    reconnect: async () => { reconnected = true; return true },
    feedback,
  })
  assert.equal(result, 'trust-error')
  assert.equal(reconnected, false, 'no reconnect without a stored key')
  assert.equal(feedback.get('devbox'), 'trust-error')
})

await check('a reconnect that reports failure or throws lands on "reconnect-error"', async () => {
  for (const reconnect of [async () => false, async () => { throw new Error('ssh refused') }]) {
    const { feedback } = recorder()
    const result = await decideHostKey({
      id: 'devbox',
      ask: async () => 0,
      trust: () => {},
      reconnect,
      feedback,
    })
    assert.equal(result, 'reconnect-error')
    assert.equal(feedback.get('devbox'), 'reconnect-error')
  }
})

await check('the feedback table notifies once per real change and clears to null', async () => {
  const ids = []
  const feedback = new HostKeyFeedback((id) => { ids.push(id) })
  feedback.set('devbox', 'waiting')
  feedback.set('devbox', 'waiting')
  feedback.set('devbox', 'reconnecting')
  feedback.clear('devbox')
  feedback.clear('devbox')
  assert.deepEqual(ids, ['devbox', 'devbox', 'devbox'], 'no notification for a no-op set')
  assert.equal(feedback.get('devbox'), null)
  assert.throws(() => feedback.set('devbox', 'bogus'), /invalid host-key feedback state/)
})

if (failures > 0) {
  console.error(`\n${String(failures)} host-key feedback test(s) failed`)
  process.exit(1)
}
console.log('\nall host-key feedback tests passed')
