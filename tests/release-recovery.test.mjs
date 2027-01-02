import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { checkSource, verifyReleaseSource } from '../.github/actions/desktop/release-source.mjs'
import { desktopMatrix } from '../.github/actions/desktop/plan.mjs'
import { normalizeReleaseAssetNames } from '../scripts/normalize-release-asset-names.mjs'
import { stageUpdaterArtifacts } from '../scripts/stage-updater-artifacts.mjs'
import { generateUpdateManifests } from '../scripts/generate-update-manifest.mjs'
import { compareVersions, planPublication, publishManifests } from '../scripts/publish-update-manifests.mjs'

const tag = 'v3.2.24-pre.3'
const repo = 'owner/test'
const commit = '1'.repeat(40)
const workflowSha = '2'.repeat(40)
const original = {
  id: 42, display_title: `Release ${tag}`, head_sha: workflowSha, path: '.github/workflows/release.yml',
  head_branch: 'main', status: 'completed', event: 'workflow_dispatch',
  repository: { full_name: repo }, head_repository: { full_name: repo },
}
const expected = { repo, tag, commit, runId: '42' }
const proof = { ...expected, recovery: false, workflowSha }

test('recovery verifies the recorded tag checkout independently of the workflow SHA', () => {
  checkSource(original, proof, expected)
  checkSource({ ...original, head_sha: commit }, undefined, expected)
  assert.throws(() => checkSource(original, undefined, expected), /cannot prove/)
  for (const invalid of [{ workflowSha: commit }, { commit: workflowSha }, { tag: 'v3.2.23' },
    { runId: '1' }, { recovery: true }, { repo: 'elsewhere' }]) {
    assert.throws(() => checkSource(original, { ...proof, ...invalid }, expected))
  }
  for (const invalid of [{ id: 43 }, { path: '.github/workflows/other.yml' }, { head_branch: 'fork' },
    { status: 'in_progress' }, { event: 'pull_request' }, { head_repository: null }, { display_title: 'Release other' }]) {
    assert.throws(() => checkSource({ ...original, ...invalid }, proof, expected))
  }
})

test('do not allocate a recovery build for expired or absent original metadata', async () => {
  const env = { GH_REPO: repo, RELEASE_TAG: tag, RELEASE_SHA: commit, GITHUB_RUN_ID: '43',
    GITHUB_SHA: commit, SOURCE_RUN_ID: '42', MACOS_ONLY: 'true' }
  let calls = 0
  const artifacts = [{ name: 'bat-release-source' }]
  function cli(command, path, ...args) {
    if (command === 'run') {
      writeFileSync(join(args.at(-1), 'release-source.json'), JSON.stringify(proof))
      return ''
    }
    if (path.includes('/artifacts')) return JSON.stringify({ artifacts })
    return JSON.stringify(calls++ === 0 ? { ...original, status: 'queued' } : original)
  }
  const fake = { cli, wait: async () => {} }
  await assert.rejects(verifyReleaseSource(env, fake), /No original updater/)
  artifacts.push({ name: 'updater-meta-win', expired: true })
  await assert.rejects(verifyReleaseSource(env, fake), /No original updater/)
  artifacts[1].expired = false
  assert.deepEqual(await verifyReleaseSource(env, fake), { repo, tag, commit, runId: '43', workflowSha: commit, recovery: true })
})

const stable = 'latest-stable-all-in-one.json'
const pre = 'latest-pre-all-in-one.json'
const entry = { signature: 'signed', url: 'https://example.test/installer.exe' }
const mac = 'darwin-aarch64'
const windows = 'windows-x86_64'
const manifest = (version, platforms = { [windows]: entry }) => ({ version, platforms })

test('stable and preview advance independently, with numeric preview ordering', () => {
  assert.equal(compareVersions('3.2.24-pre.10', '3.2.24-pre.9'), 1)
  assert.equal(compareVersions('3.2.24', '3.2.24-pre.12'), 1)
  assert.equal(compareVersions('3.2.20', '3.2.21-pre.1'), -1)
  assert.equal(compareVersions('3.2.20', '3.2.20'), 0)
  const old = { [stable]: manifest('3.2.23'), [pre]: manifest('3.2.25-pre.1') }
  const incoming = manifest('3.2.24')
  assert.deepEqual(planPublication(old, { [stable]: incoming, [pre]: incoming }),
    { writes: { [stable]: incoming }, publish: { stable: true, pre: false } })
  assert.throws(() => planPublication(old, { [stable]: manifest('3.2.26-pre.1') }))
  assert.throws(() => planPublication({ [pre]: manifest('broken') }, { [pre]: incoming }))
  const recovery = manifest('3.2.25-pre.1', { [mac]: entry })
  assert.deepEqual(planPublication(old, { [pre]: recovery }).writes[pre].platforms, { [windows]: entry, [mac]: entry })
  assert.deepEqual(planPublication(old, { [pre]: { ...recovery, version: '3.2.25-pre.2' } }).writes[pre].platforms, { [mac]: entry })
  assert.deepEqual(planPublication(old, { 'latest-pre-lightweight.json': manifest('3.2.24-pre.8') }),
    { writes: {}, publish: { stable: false, pre: false } })
})

test('publisher uploads immutable payloads first, protects live assets, and restores failed pointer writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bat-publish-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tar = n => `bat-updater-pre-all-in-one-darwin-aarch64-v3.2.24-pre.${n}-${'a'.repeat(64)}.app.tar.gz`
  const file = n => manifest(`3.2.24-pre.${n}`, { [mac]: { signature: 'signed', url: `https://example.test/releases/download/manifests/${tar(n)}` } })
  const published = []
  const old = file(2)
  const assets = [pre, tar(1), tar(2), 'foreign.tar.gz'].map(name => ({ name, state: 'uploaded', created_at: '2026-01-01T00:00:00Z' }))
  const remote = {
    resolve: () => commit, list: () => assets, read: () => old,
    upload: async path => published.push(basename(path)), remove: item => published.push(`retire ${item.name}`),
  }
  const source = { tag, sha: commit, now: Date.parse('2026-07-01T00:00:00Z') }
  await writeFile(join(dir, pre), JSON.stringify(file(3)))
  await assert.rejects(publishManifests(dir, remote, { ...source, sha: 'moved' }), /tag moved/)
  await assert.rejects(publishManifests(dir, remote, source), /Missing updater bundle/)
  await writeFile(join(dir, tar(3)), 'test bytes')
  let checks = 0
  const uploads = []
  await assert.rejects(publishManifests(dir, {
    ...remote, resolve: () => ++checks === 1 ? commit : 'moved',
    upload: async path => uploads.push(basename(path)),
  }, source), /moved while uploading/)
  assert.deepEqual(uploads, [tar(3)])
  await assert.rejects(publishManifests(dir, {
    ...remote, list: () => [...assets, { name: tar(3), state: 'uploaded', digest: 'sha256:wrong' }],
  }, source), /Digest mismatch/)
  await assert.rejects(publishManifests(dir, { ...remote, upload: async () => { throw Error('offline') } }, source), /offline/)
  assert.deepEqual(published, [])
  await publishManifests(dir, remote, source)
  assert.deepEqual(published, [tar(3), pre, `retire ${tar(1)}`])
  published.length = 0
  await publishManifests(dir, { ...remote, read: () => file(4) }, source)
  assert.deepEqual(published, [])
  let restored
  await assert.rejects(publishManifests(dir, {
    ...remote, upload: async path => {
      if (basename(path) === pre) {
        if (path === join(dir, pre)) throw Error('pointer failed')
        restored = JSON.parse(await readFile(path, 'utf8'))
      }
    },
  }, source), /pointer failed/)
  assert.deepEqual(restored, old)
})

test('real release matrix stages 6 preview and 9 stable installers and recovers only Mac targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bat-release-matrix-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const assets = new Map()
  const remote = {
    resolve: () => commit,
    list: () => [...assets.keys()].map(name => ({ name, state: 'uploaded' })),
    read: asset => JSON.parse(assets.get(asset.name)),
    upload: async path => assets.set(basename(path), await readFile(path, 'utf8')),
  }
  const targets = (channel, mode) =>
    JSON.parse(assets.get(`latest-${channel}-${mode}.json`)).platforms

  async function run(version, recovery) {
    const preview = version.includes('-pre')
    const artifactsDir = join(dir, version, 'artifacts')
    const outDir = join(dir, version, recovery ? 'recovered' : 'initial')
    const { include } = desktopMatrix({ preview, cross: true, shared: true, macOnly: recovery })
    const installers = new Set()
    for (const leg of include) {
      if (preview && !recovery && leg.platform === 'mac') continue
      const { platform, arch } = leg
      for (const mode of leg.paired ? ['lightweight', 'all-in-one'] : [leg.bundle_mode]) {
        const key = mode === 'lightweight' ? leg.paired : leg.artifact
        const bundleDir = join(dir, version, key)
        const installer = 'BAT' + leg.release_exts
        const updater = platform === 'mac' ? 'BAT.app.tar.gz' : installer
        await mkdir(bundleDir, { recursive: true })
        await writeFile(join(bundleDir, installer), key)
        if (platform === 'mac') await writeFile(join(bundleDir, updater), key)
        await writeFile(join(bundleDir, updater + '.sig'), `signature-${key}`)
        const options = { version, platform, arch, mode }
        const renamed = await normalizeReleaseAssetNames({ ...options, releaseDir: bundleDir })
        installers.add(basename(renamed[0].to))
        await stageUpdaterArtifacts({ ...options, bundleDir, outDir: join(artifactsDir, 'updater-meta-' + key) })
      }
    }
    const tag = 'v' + version
    await generateUpdateManifests({ tag, artifactsDir, outDir })
    await publishManifests(outDir, remote, { tag, sha: commit })
    return installers
  }

  const initial = await run('3.2.24-pre.3', false)
  assert.equal(initial.size, 4)
  const original = targets('pre', 'all-in-one')
  assert.deepEqual(Object.keys(original).sort(), ['linux-aarch64', 'windows-x86_64'])
  const recovered = await run('3.2.24-pre.3', true)
  assert.equal(recovered.size, 2)
  for (const mode of ['all-in-one', 'lightweight']) {
    const now = targets('pre', mode)
    assert.equal(Object.keys(now).length, 3)
    assert.ok(assets.has(basename(now[mac].url)))
    assert.ok(initial.has(basename(now[windows].url)))
  }
  assert.deepEqual(targets('pre', 'all-in-one')[windows], original[windows])
  const release = await run('3.2.24', false)
  assert.equal(release.size, 9)
  assert.ok(release.has('BetterAgentTerminal.Setup.3.2.24.exe'))
  for (const mode of ['all-in-one', 'lightweight']) {
    assert.deepEqual(targets('stable', mode), targets('pre', mode))
    assert.equal(Object.keys(targets('stable', mode)).length, mode === 'lightweight' ? 4 : 5)
  }
  const meta = join(dir, '3.2.24', 'artifacts', 'updater-meta-release-win-all-in-one', 'updater-meta.json')
  const wrong = JSON.parse(await readFile(meta, 'utf8'))
  wrong.mode = 'lightweight'
  await writeFile(meta, JSON.stringify(wrong))
  await assert.rejects(generateUpdateManifests({
    tag: 'v3.2.24', artifactsDir: join(dir, '3.2.24', 'artifacts'), outDir: join(dir, 'bad'),
  }), /does not match/)
})
