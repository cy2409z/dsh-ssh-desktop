/** Copy installed runtime dependencies out of pnpm's links into a plain tree. */
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, sep } from 'node:path'

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

/**
 * Resolve the package directory, including packages that do not export their
 * package.json. Starting at the real source path follows pnpm's dependency tree,
 * not a possibly different version hoisted beside the staging directory.
 */
function resolvePackage(name, source) {
  const require = createRequire(join(source, 'package.json'))
  for (const directory of require.resolve.paths(name) ?? []) {
    const candidate = join(directory, name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
  }
  return undefined
}

/**
 * Copy dependencies (and installed optional dependencies), never devDependencies.
 * Each package gets its own node_modules so different versions cannot collide.
 * Ancestor packages satisfy cycles through ordinary Node module lookup.
 *
 * The caller stages the root package itself. All copies are regular files, not
 * pnpm links; no install scripts or network requests are run here.
 *
 * @param {string} source root package in the source tree
 * @param {string} target corresponding staged package
 * @returns {string[]} copied package names and versions
 */
export function copyProductionDependencies(source, target) {
  const copied = []

  function visit(sourceDir, targetDir, ancestors) {
    const manifest = readJson(join(sourceDir, 'package.json'))
    const optional = manifest.optionalDependencies ?? {}
    const dependencies = { ...manifest.dependencies, ...optional }
    const nextAncestors = new Set([...ancestors, sourceDir])
    for (const name of Object.keys(dependencies)) {
      const dependency = resolvePackage(name, sourceDir)
      if (dependency === undefined) {
        if (Object.hasOwn(optional, name)) continue
        throw new Error(`Missing production dependency ${name} required by ${manifest.name}; run pnpm install before packaging`)
      }
      if (nextAncestors.has(dependency)) continue
      const destination = join(targetDir, 'node_modules', name)
      mkdirSync(destination, { recursive: true })
      cpSync(dependency, destination, {
        recursive: true,
        dereference: true,
        filter: (file) => !relative(dependency, file).split(sep).some((part) => part === 'node_modules' || part === '.git'),
      })
      const dependencyManifest = readJson(join(dependency, 'package.json'))
      copied.push(`${name}@${dependencyManifest.version}`)
      visit(dependency, destination, nextAncestors)
    }
  }

  visit(realpathSync(source), target, new Set())
  return copied
}
