// Use the checked-out tag's resource layout, even during a recovery run.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const script = name => import(pathToFileURL(resolve('scripts', name)).href)

export async function prepareResources({ arch, platform, sidecarHit, codexHit }) {
  const target = { platform, arch }
  const { collectTauriPreviewReadiness } = await script('check-tauri-preview-readiness.mjs')
  const { prepareTauriSidecarNodeModules } = await script('prepare-tauri-sidecar-node-modules.mjs')
  const { prepareTauriCodexRuntime } = await script('prepare-tauri-codex-runtime.mjs')
  const { pruneNodeSidecarModules } = await script('prune-node-sidecar-modules.mjs')
  const nodeArgs = platform === 'darwin' && arch === 'x64' ? ['--target=darwin-x86_64'] : []
  execFileSync(process.execPath, ['scripts/fetch-node-runtime.mjs', ...nodeArgs], { stdio: 'inherit' })
  if (!sidecarHit) {
    await pruneNodeSidecarModules(target)
    await prepareTauriSidecarNodeModules(target)
  }
  if (!codexHit) await prepareTauriCodexRuntime(target)
  const { ok, checks } = await collectTauriPreviewReadiness({ ...target, mode: 'all-in-one' })
  for (const check of checks) console.log(check.ok ? 'ok' : 'fail', check.name, check.detail)
  if (!ok) throw new Error('Incomplete all-in-one resources')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await prepareResources({
    arch: process.env.BAT_RELEASE_ARCH || process.arch,
    platform: process.platform,
    sidecarHit: process.env.SIDECAR_HIT === 'true',
    codexHit: process.env.CODEX_HIT === 'true',
  })
}
