/** Same os/cpu/libc check as npm-install-checks, never --force. */

export function parseTarget(value) {
  if (value === 'darwin' || value === 'linux' || value === 'win32') return { os: value }
  const match = /^(darwin|linux|win32)-(x64|arm64|ia32|arm|ppc64|s390x)$/u.exec(value ?? '')
  if (!match) throw new Error('--target must be win32-x64, linux-x64, or darwin')
  return { os: match[1], cpu: match[2] }
}

export function formatTarget(target) {
  return target.cpu ? `${target.os}-${target.cpu}` : target.os
}

/** @returns {'EBADPLATFORM' | null} */
export function platformError(manifest, target) {
  const osOk = manifest.os ? checkList(target.os, manifest.os) : true
  const cpuOk = manifest.cpu ? (target.cpu ? checkList(target.cpu, manifest.cpu) : true) : true
  let libcOk = true
  if (manifest.libc) libcOk = target.libc ? checkList(target.libc, manifest.libc) : false
  return osOk && cpuOk && libcOk ? null : 'EBADPLATFORM'
}

export function assertPlatformInstall(manifests, target) {
  for (const manifest of manifests) {
    const code = platformError(manifest, target)
    if (code) throw Object.assign(new Error(`${manifest.name} ${code}`), { code })
  }
}

/**
 * Split workspace packages for one install target.
 * A package only referenced from optionalDependencies stays optional.
 * An incompatible package with a hard edge from a package this target installs is refused.
 * An incompatible package with no such edge is omitted from the root manifest.
 */
export function selectPlatformPackages(manifests, target) {
  const byName = new Map(manifests.map(manifest => [manifest.name, manifest]))
  const hard = new Map()
  const optional = new Map()
  for (const manifest of manifests) {
    if (platformError(manifest, target)) continue
    for (const name of Object.keys(manifest.dependencies ?? {})) add(hard, name, manifest.name)
    for (const name of Object.keys(manifest.peerDependencies ?? {})) add(hard, name, manifest.name)
    for (const name of Object.keys(manifest.optionalDependencies ?? {})) add(optional, name, manifest.name)
  }
  const dependencies = []
  const optionalDependencies = []
  const omitted = []
  for (const manifest of [...byName.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const bad = platformError(manifest, target)
    const hardParents = (hard.get(manifest.name) ?? []).filter(parent => !optional.get(manifest.name)?.includes(parent))
    if (bad && hardParents.length > 0) {
      throw new Error(`required package ${manifest.name} (${hardParents.join(', ')}) cannot be installed on ${formatTarget(target)}`)
    }
    if (bad) { omitted.push(manifest.name); continue }
    const onlyOptional = (optional.get(manifest.name) ?? []).length > 0 && hardParents.length === 0
    if (onlyOptional) optionalDependencies.push(manifest.name)
    else dependencies.push(manifest.name)
  }
  return { dependencies, optionalDependencies, omitted }
}

function checkList(value, list) {
  const entries = typeof list === 'string' ? [list] : list
  if (entries.length === 1 && entries[0] === 'any') return true
  let negated = 0
  let match = false
  for (const entry of entries) {
    const deny = entry.charAt(0) === '!'
    const test = deny ? entry.slice(1) : entry
    if (deny) {
      negated += 1
      if (value === test) return false
    } else match = match || value === test
  }
  return match || negated === entries.length
}

function add(map, name, parent) {
  const list = map.get(name) ?? []
  list.push(parent)
  map.set(name, list)
}
