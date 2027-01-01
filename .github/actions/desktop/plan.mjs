import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Preserve the published artifact names, including the historical unsuffixed
// mac-x64 and Linux all-in-one names. Linux x64 has no lightweight release.
const platforms = [
  ['win',   'x64',   'windows-2025',    'release-win-all-in-one',       'release-win-lightweight'],
  ['mac',   'x64',   'macos-15-intel',  'release-mac-x64',              'release-mac-x64-lightweight'],
  ['mac',   'arm64', 'macos-15',        'release-mac-arm64-all-in-one', 'release-mac-arm64-lightweight'],
  ['linux', 'x64',   'ubuntu-22.04',    'release-linux'],
  ['linux', 'arm64', 'ubuntu-22.04-arm','release-linux-arm64',          'release-linux-arm64-lightweight'],
]

export function desktopMatrix({ preview, macOnly, cross, shared, warm }) {
  const include = []
  for (const [platform, arch, native, artifact, lightweight] of platforms) {
    const stableOnly = platform !== 'win' && arch === 'x64'
    if (warm ? !stableOnly : (preview && stableOnly) || (macOnly && platform !== 'mac')) continue
    const intelOnArm = cross && platform === 'mac' && arch === 'x64'
    const target = intelOnArm ? 'x86_64-apple-darwin' : ''
    const common = {
      platform, arch, os: intelOnArm ? 'macos-15' : native, target,
      bundle: { win: 'nsis', mac: 'dmg,app', linux: 'appimage' }[platform],
      release_exts: { win: '.exe', mac: '.dmg', linux: '.AppImage' }[platform],
      release_dir: `src-tauri/target/${target ? target + '/' : ''}release`,
    }
    if (warm) {
      include.push(common)
      continue
    }
    include.push({ ...common, artifact, bundle_mode: 'all-in-one', paired: shared ? lightweight ?? '' : '' })
    if (!shared && lightweight) {
      include.push({ ...common, artifact: lightweight, bundle_mode: 'lightweight', paired: '' })
    }
  }
  return { include }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const matrix = desktopMatrix({
    preview: process.env.RELEASE_TAG?.includes('-pre'),
    macOnly: process.env.MACOS_ONLY === 'true',
    cross: process.env.BAT_MAC_X64_CROSS !== 'false',
    shared: process.env.BAT_SHARED_BUILD !== 'false',
    warm: process.argv[2] === 'warm',
  })
  console.log(JSON.stringify(matrix, null, 2))
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\n`)
}
