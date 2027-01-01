#!/usr/bin/env node
// Download a portable Node binary into node-sidecar/runtime/<plat>-<arch>/
// so the Tauri release bundle ships a self-contained Node interpreter.
//
// Defaults to Node v24.24.0 (LTS) and the current host platform/arch.
// Pass --version=v24.18.0 or --target=darwin-aarch64 to override; --all fetches
// every supported triple in one go. By default the script prunes other known
// runtime triples so stale cross-platform runtimes are not bundled by Tauri;
// pass --keep-other-targets to preserve them.
//
// Layout it produces, matching Node.org portable archives:
//   windows-x86_64/node.exe
//   darwin-aarch64/bin/node
//   darwin-x86_64/bin/node
//   linux-x86_64/bin/node
//
// The Rust resolver (src-tauri/crates/bat-agent-bridge/src/lib.rs::find_bundled_node) probes
// these locations in order. Re-running this script is idempotent — if the
// target binary already exists it short-circuits.

import { mkdir, rm, writeFile, access, readFile, rename } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pipeline } from 'node:stream/promises'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const runtimeRoot = join(repoRoot, 'node-sidecar', 'runtime')

export const DEFAULT_VERSION = 'v24.24.0'

// Map our internal triple (platform-arch, using Rust-style arch names that
// match std::env::consts::ARCH on the Rust side) to Node.org distribution
// triples. We use Rust arch names so the Rust resolver and this script
// agree on directory naming without translation.
const TARGETS = {
  'windows-x86_64':  { nodePlat: 'win',    nodeArch: 'x64',    ext: 'zip',    exePath: 'node.exe' },
  'darwin-x86_64':   { nodePlat: 'darwin', nodeArch: 'x64',    ext: 'tar.gz', exePath: 'bin/node' },
  'darwin-aarch64':  { nodePlat: 'darwin', nodeArch: 'arm64',  ext: 'tar.gz', exePath: 'bin/node' },
  'linux-x86_64':    { nodePlat: 'linux',  nodeArch: 'x64',    ext: 'tar.xz', exePath: 'bin/node' },
  'linux-aarch64':   { nodePlat: 'linux',  nodeArch: 'arm64',  ext: 'tar.xz', exePath: 'bin/node' },
}

function detectHostTarget() {
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch] ?? process.arch
  const plat = process.platform === 'win32' ? 'windows' : process.platform
  return `${plat}-${arch}`
}

function parseArgs(argv) {
  const out = { version: DEFAULT_VERSION, targets: null, force: false, keepOtherTargets: false }
  for (const a of argv) {
    if (a === '--all') out.targets = Object.keys(TARGETS)
    else if (a === '--force') out.force = true
    else if (a === '--keep-other-targets') out.keepOtherTargets = true
    else if (a.startsWith('--version=')) out.version = a.slice('--version='.length)
    else if (a.startsWith('--target=')) out.targets = [a.slice('--target='.length)]
  }
  if (!out.targets) out.targets = [detectHostTarget()]
  return out
}

async function pathExists(p) {
  try { await access(p); return true } catch { return false }
}

async function runtimeIsCurrent(targetExe, meta, version) {
  if (!await pathExists(targetExe)) return false
  try {
    return (await readFile(meta, 'utf8')).trim() === version
  } catch {
    return false
  }
}

async function download(url, dest) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`download failed: ${url} -> HTTP ${res.status}`)
  await mkdir(dirname(dest), { recursive: true })
  await pipeline(res.body, createWriteStream(dest))
}

export async function extractNodeRuntime(archivePath, destDir, root, exePath) {
  await mkdir(destDir, { recursive: true })
  // Windows 10+ ships bsdtar at System32\tar.exe which handles .zip natively;
  // we prefer that over PowerShell Expand-Archive (which has flaky path
  // parsing on some Node.org zip layouts). On unix `tar` handles .tar.gz
  // and .tar.xz transparently.
  const tarBin = process.platform === 'win32'
    ? 'C:\\Windows\\System32\\tar.exe'
    : 'tar'
  // Only unpack the two files we ship. Writing the entire npm tree is costly
  // on Windows, where creating Unix npm symlinks can also fail.
  const args = ['-xf', archivePath, '-C', destDir, '--strip-components=1']
  const result = spawnSync(tarBin, [...args, `${root}/${exePath}`, `${root}/LICENSE`])
  if (result.status !== 0) {
    // Some distributions use LICENSE.txt. Never accept a partial extraction.
    const retry = spawnSync(tarBin, [...args, `${root}/${exePath}`, `${root}/LICENSE.txt`])
    if (retry.status !== 0) throw result.error || new Error(`${tarBin} -xf failed: ${result.stderr}`)
    await rename(join(destDir, 'LICENSE.txt'), join(destDir, 'LICENSE'))
  }
}

async function fetchOne(triple, version) {
  const spec = TARGETS[triple]
  if (!spec) throw new Error(`unknown target: ${triple} (known: ${Object.keys(TARGETS).join(', ')})`)
  const root = `node-${version}-${spec.nodePlat}-${spec.nodeArch}`
  const archiveName = `${root}.${spec.ext}`
  const url = `https://nodejs.org/dist/${version}/${archiveName}`
  const targetDir = join(runtimeRoot, triple)
  const targetExe = join(targetDir, spec.exePath)
  const meta = join(targetDir, '.node-version')

  console.log(`[fetch-node-runtime] ${triple}: ${url}`)
  await rm(targetDir, { recursive: true, force: true })
  const work = await mkdir(join(tmpdir(), `bat-node-fetch-${triple}-${process.pid}`), { recursive: true })
  const archivePath = join(work, archiveName)
  try {
    await download(url, archivePath)
    await extractNodeRuntime(archivePath, targetDir, root, spec.exePath)
    if (!await pathExists(targetExe)) {
      throw new Error(`extracted but expected exe missing: ${targetExe}`)
    }
    await writeFile(meta, `${version}\n`)
    console.log(`[fetch-node-runtime] ${triple}: ok -> ${targetExe}`)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function pruneUnselectedTargets(selectedTargets) {
  const selected = new Set(selectedTargets)
  for (const triple of Object.keys(TARGETS)) {
    if (selected.has(triple)) continue
    const staleDir = join(runtimeRoot, triple)
    if (await pathExists(staleDir)) {
      await rm(staleDir, { recursive: true, force: true })
      console.log(`[fetch-node-runtime] ${triple}: pruned stale runtime`)
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  await mkdir(runtimeRoot, { recursive: true })
  if (!args.keepOtherTargets) {
    await pruneUnselectedTargets(args.targets)
  }
  for (const t of args.targets) {
    const expected = join(runtimeRoot, t, TARGETS[t]?.exePath ?? '')
    const meta = join(runtimeRoot, t, '.node-version')
    if (!args.force && TARGETS[t] && await runtimeIsCurrent(expected, meta, args.version)) {
      console.log(`[fetch-node-runtime] ${t}: already present at ${expected} (use --force to refetch)`)
      continue
    }
    await fetchOne(t, args.version)
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  main().catch(err => {
    console.error('[fetch-node-runtime] failed:', err)
    process.exit(1)
  })
}
