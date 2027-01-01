import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export function tauriArgs({ shared, mode, bundles, target, debug }) {
  if (!['lightweight', 'all-in-one'].includes(mode)) throw new Error('Invalid bundle mode')
  if (!['nsis', 'appimage', 'dmg,app'].includes(bundles)) throw new Error('Invalid bundle format')
  if (target && target !== 'x86_64-apple-darwin') throw new Error('Unexpected cross target')
  return [
    'exec', 'tauri', shared ? 'bundle' : 'build', '--ci', '--bundles', bundles,
    ...(debug ? ['--debug'] : []),
    ...(target ? ['--target', target] : []),
    ...(mode === 'all-in-one' ? ['--config', 'src-tauri/tauri.all-in-one.conf.json'] : []),
    ...(bundles === 'nsis' ? [] : ['--verbose']),
  ]
}

// Each invocation must see only its own installer, updater signature and
// resources. Move aside the previous mode or incomplete DMG before retrying.
export async function isolateBundle(releaseDir, staging = 'release') {
  const source = join(releaseDir, 'bundle')
  await mkdir(staging, { recursive: true })
  const dest = await mkdtemp(join(staging, 'previous-'))
  try {
    await rename(source, join(dest, 'bundle'))
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
}

// Tauri patches the main executable in place. Preserve the original Cargo
// outputs (which may be hard links) and use private copies for every bundle.
export async function sharedBinaries(releaseDir, snapshot, save, platform = process.platform) {
  if (save) await mkdir(snapshot, { recursive: true })
  for (const name of ['BetterAgentTerminal', 'bat-server']) {
    const file = platform === 'win32' ? name + '.exe' : name
    const binary = join(releaseDir, file)
    const original = join(snapshot, file)
    if (save) {
      await rename(binary, original)
    } else {
      await copyFile(original, binary)
    }
  }
}

export async function packageDesktop(options) {
  const args = tauriArgs(options)
  const { prepareTauriBundleMode } = await import(pathToFileURL(resolve('scripts/prepare-tauri-bundle-mode.mjs')).href)
  const releaseDir = join('src-tauri', 'target', options.target || '', options.debug ? 'debug' : 'release')
  const snapshot = join('release', 'compiled')
  if (options.snapshot) return sharedBinaries(releaseDir, snapshot, true)
  await prepareTauriBundleMode(options.mode)
  const attempts = options.bundles === 'dmg,app' ? 2 : 1
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await isolateBundle(releaseDir)
    if (options.shared) await sharedBinaries(releaseDir, snapshot, false)
    console.log(`[${options.mode}] pnpm ${args.join(' ')}`)
    try {
      execFileSync('pnpm', args, { stdio: 'inherit', shell: process.platform === 'win32' })
      return
    } catch (err) {
      if (attempt === attempts) throw err
      await delay(10_000)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await packageDesktop({
    mode: process.argv.includes('--snapshot') ? 'lightweight' : process.env.BAT_BUNDLE_MODE,
    snapshot: process.argv.includes('--snapshot'),
    bundles: process.env.BAT_BUNDLES,
    shared: process.env.BAT_SHARED_BUILD === 'true',
    target: process.env.BAT_RUST_TARGET,
    debug: process.argv.includes('--debug'),
  })
}
