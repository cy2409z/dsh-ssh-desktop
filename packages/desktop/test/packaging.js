/** Offline regression tests for the installer's plain-file dependency tree. */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { copyProductionDependencies } from '../scripts/copy-production-dependencies.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-packaging-'))
let failures = 0
const check = (label, fn) => {
  try {
    fn()
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}\n     ${error instanceof Error ? error.stack : error}`)
  }
}

function fixture(directory, manifest, code = 'module.exports = true') {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', ...manifest }))
  writeFileSync(join(directory, 'index.js'), code)
  return directory
}

function assertPlainTree(directory) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    const stat = lstatSync(path)
    assert.equal(stat.isSymbolicLink(), false, `unexpected link: ${path}`)
    if (stat.isDirectory()) assertPlainTree(path)
  }
}

try {
  check('copies transitive production dependencies, skips missing optional and dev packages, handles cycles', () => {
    const source = fixture(join(scratch, 'cycle-source'), { dependencies: { a: '1.0.0' }, optionalDependencies: { absent: '*' }, devDependencies: { unused: '*' } })
    fixture(join(source, 'node_modules', 'a'), { name: 'a', dependencies: { b: '1.0.0' } }, "module.exports = require('b')")
    fixture(join(source, 'node_modules', 'b'), { name: 'b', dependencies: { a: '1.0.0' } })
    const target = fixture(join(scratch, 'cycle-target'), { dependencies: { a: '1.0.0' } })
    const copied = copyProductionDependencies(source, target)
    assert.deepEqual(copied.sort(), ['a@1.0.0', 'b@1.0.0'])
    const require = createRequire(join(target, 'package.json'))
    assert.equal(require('a'), true)
    assert.equal(existsSync(join(target, 'node_modules', 'unused')), false)
    assertPlainTree(target)
  })

  check('keeps conflicting transitive versions separate, including packages with restricted exports', () => {
    const source = fixture(join(scratch, 'versions-source'), { dependencies: { a: '*', b: '*' } })
    for (const [name, version] of [['a', '1.0.0'], ['b', '2.0.0']]) {
      const parent = fixture(join(source, 'node_modules', name), { name, dependencies: { shared: version } }, "module.exports = require('shared')")
      fixture(join(parent, 'node_modules', 'shared'), { name: 'shared', version, exports: './index.js' }, `module.exports = '${version}'`)
    }
    const target = fixture(join(scratch, 'versions-target'), {})
    copyProductionDependencies(source, target)
    const require = createRequire(join(target, 'package.json'))
    assert.equal(require('a'), '1.0.0')
    assert.equal(require('b'), '2.0.0')
  })

  check('fails early when a required production dependency is missing', () => {
    const source = fixture(join(scratch, 'missing-source'), { dependencies: { 'dsh-test-missing-package': '*' } })
    assert.throws(() => copyProductionDependencies(source, join(scratch, 'missing-target')), /Missing production dependency dsh-test-missing-package/)
  })

  check('the real core and ssh2 load in a separate process outside the repository without pnpm links', () => {
    const core = resolve(here, '..', '..', 'core')
    const target = join(scratch, 'isolated-app', 'node_modules', '@dsh-ssh', 'core')
    mkdirSync(target, { recursive: true })
    cpSync(join(core, 'lib'), join(target, 'lib'), { recursive: true })
    cpSync(join(core, 'package.json'), join(target, 'package.json'))
    const copied = copyProductionDependencies(core, target)
    for (const name of ['ssh2', 'asn1', 'bcrypt-pbkdf', 'safer-buffer', 'tweetnacl']) {
      assert.ok(copied.some((entry) => entry.startsWith(`${name}@`)), `${name} was not staged`)
    }
    const outside = relative(resolve(here, '..', '..', '..'), target)
    assert.ok(outside.startsWith('..') || isAbsolute(outside), 'test tree must be outside the repository')
    assertPlainTree(join(scratch, 'isolated-app'))
    const script = join(scratch, 'isolated-app', 'verify.mjs')
    writeFileSync(script, `
      import { strict as assert } from 'node:assert'
      import { createRequire } from 'node:module'
      import { dirname, relative, isAbsolute } from 'node:path'
      import { fileURLToPath } from 'node:url'
      import { RemoteSession, PasswordTransport } from '@dsh-ssh/core'
      const coreRequire = createRequire(import.meta.resolve('@dsh-ssh/core'))
      const resolved = coreRequire.resolve('ssh2')
      const local = relative(dirname(fileURLToPath(import.meta.url)), resolved)
      assert.ok(!local.startsWith('..') && !isAbsolute(local), resolved)
      const { Client, Server } = coreRequire('ssh2')
      assert.equal(typeof RemoteSession, 'function')
      assert.equal(typeof PasswordTransport, 'function')
      assert.ok(new Client())
      assert.equal(typeof Server, 'function')
      const { privateKey } = (await import('node:crypto')).generateKeyPairSync('rsa', { modulusLength: 2048 })
      const parsed = coreRequire('ssh2').utils.parseKey(privateKey.export({ format: 'pem', type: 'pkcs1' }))
      assert.ok(!(parsed instanceof Error), String(parsed))
      console.log('isolated core + ssh2 import passed')
    `)
    const result = spawnSync(process.execPath, [script], {
      cwd: dirname(script),
      env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
      stdio: 'inherit',
      timeout: 30_000,
    })
    if (result.error) throw result.error
    assert.equal(result.status, 0, 'isolated runtime import failed')
  })
} finally {
  // scratch is the exact directory returned by mkdtempSync above, never user data.
  rmSync(scratch, { recursive: true, force: true })
}

if (failures > 0) process.exit(1)
console.log('\nall packaging tests passed')
