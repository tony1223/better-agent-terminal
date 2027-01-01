// Limit optional native packages to the CPUs used by this CI job. Keep local
// multi-architecture installs and the manifests shipped in bundles unchanged.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function installCpus(host, target, sidecar) {
  if (host === target) return ['current']
  if (host !== 'arm64' || target !== 'x64') throw new Error(`Unsupported CPU pair ${host} -> ${target}`)
  // Vite, esbuild and Tauri run on the host. The sidecar only ships the
  // target Claude package, and uses the root esbuild to compile its JS.
  return sidecar ? [target] : ['current', target]
}

export function install(directory, target, run = execFileSync) {
  if (!['.', 'node-sidecar'].includes(directory)) throw new Error('Invalid install directory')
  const file = resolve(directory, 'package.json')
  const original = readFileSync(file)
  const pkg = JSON.parse(original)
  pkg.pnpm ??= {}
  pkg.pnpm.supportedArchitectures ??= {}
  pkg.pnpm.supportedArchitectures.cpu = installCpus(process.arch, target, directory === 'node-sidecar')
  try {
    writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
    run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], {
      cwd: directory, stdio: 'inherit', shell: process.platform === 'win32',
    })
  } finally {
    writeFileSync(file, original)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  install(process.argv[2] || '.', process.env.BAT_RELEASE_ARCH || process.arch)
}
