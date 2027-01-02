#!/usr/bin/env node
// Executed under the release job's shared stable/preview publication lock.
// Only latest-*.json is mutable. Keep old payloads until readers can switch.
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { uploadReleaseAsset } from './upload-release-asset.mjs'

const pointer = /^latest-(stable|pre)-(all-in-one|lightweight)\.json$/
const payload = /^bat-updater-(?:stable|pre)-(?:all-in-one|lightweight)-(?:linux|darwin)-(?:aarch64|x86_64)-v\d+\.\d+\.\d+(?:-pre\.\d+)?-([a-f0-9]{64})\.(?:app|AppImage)\.tar\.gz$/

// BAT has exactly two tag formats. Compare the preview sequence numerically,
// with a stable tag after all previews of that same patch.
function parts(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-pre\.(\d+))?$/.exec(version)
  if (!m) throw new Error(`Unrecognized BAT version: ${version}`)
  return m.slice(1).map(v => v === undefined ? Infinity : Number(v))
}

export function compareVersions(a, b) {
  const x = parts(a), y = parts(b)
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1
  }
  return 0
}

function validate(name, manifest) {
  if (!pointer.test(name) || !manifest?.platforms || !Object.keys(manifest.platforms).length) {
    throw new Error(`Invalid or empty updater manifest: ${name}`)
  }
  parts(manifest.version)
  if (name.startsWith('latest-stable-') && manifest.version.includes('-pre')) {
    throw new Error('Preview build cannot update the stable channel')
  }
  for (const [target, entry] of Object.entries(manifest.platforms)) {
    if (!/^(windows|linux|darwin)-(x86_64|aarch64)$/.test(target) ||
        !entry?.url?.startsWith('https://') || !entry.signature?.trim()) {
      throw new Error(`Invalid updater entry: ${name}/${target}`)
    }
  }
}

function bundles(manifests) {
  const names = new Set()
  for (const manifest of Object.values(manifests)) {
    for (const { url } of Object.values(manifest.platforms)) {
      if (url.includes('/releases/download/manifests/')) names.add(url.split('/').pop())
    }
  }
  return names
}

export function planPublication(current, incoming) {
  const writes = {}
  const publish = { stable: false, pre: false }
  const latest = new Map()
  for (const [name, manifest] of Object.entries(current)) {
    validate(name, manifest)
    const [, channel] = pointer.exec(name)
    if (!latest.has(channel) || compareVersions(manifest.version, latest.get(channel)) > 0) {
      latest.set(channel, manifest.version)
    }
  }
  for (const [name, next] of Object.entries(incoming)) {
    validate(name, next)
    const [, channel] = pointer.exec(name)
    // A partial newer release may only have one mode. An older run must
    // not advance the other mode and trigger an older tap or package push.
    if (latest.has(channel) && compareVersions(next.version, latest.get(channel)) < 0) continue
    const previous = current[name]
    publish[channel] = true
    // A partial retry of this version may add or replace targets. Never
    // carry a different version's signatures under the new version number.
    writes[name] = previous?.version === next.version
      ? { ...next, platforms: { ...previous.platforms, ...next.platforms } }
      : next
  }
  return { writes, publish }
}

export async function publishManifests(dir, remote, { tag, sha, now = Date.now() }) {
  const incoming = {}
  const files = await readdir(dir)
  for (const name of files.filter(name => name.endsWith('.json'))) {
    const item = JSON.parse(await readFile(join(dir, name), 'utf8'))
    if (`v${item.version}` !== tag) throw new Error(`Tag mismatch in ${name}`)
    incoming[name] = item
  }
  if (!Object.keys(incoming).length) throw new Error('No updater manifests')
  if (!sha || await remote.resolve(tag) !== sha) throw new Error('Release tag moved since verification')
  const assets = await remote.list()
  const current = {}
  for (const asset of assets) {
    if (pointer.test(asset.name)) current[asset.name] = await remote.read(asset)
  }
  const { writes, publish } = planPublication(current, incoming)
  const toUpload = new Set()
  for (const name of bundles(writes)) {
    const existing = assets.find(item => item.name === name)
    const match = payload.exec(name)
    if (existing?.state === 'uploaded') {
      if (match && existing.digest && existing.digest !== `sha256:${match[1]}`) {
        throw new Error(`Digest mismatch on published bundle ${name}`)
      }
      continue
    }
    if (!match || !files.includes(name)) throw new Error(`Missing updater bundle ${name}`)
    toUpload.add(name)
  }
  // No pointer moves until every newly referenced bundle has landed.
  for (const name of toUpload) await remote.upload(join(dir, name))
  if (toUpload.size && await remote.resolve(tag) !== sha) {
    throw new Error('Release tag moved while uploading updater bundles')
  }
  for (const [name, manifest] of Object.entries(writes)) {
    const file = join(dir, name)
    await writeFile(file, JSON.stringify(manifest, null, 2) + '\n')
    try {
      await remote.upload(file)
    } catch (error) {
      // gh --clobber may have removed the old pointer before upload failed.
      if (current[name]) {
        const backup = join(dir, 'previous')
        await mkdir(backup, { recursive: true })
        await writeFile(join(backup, name), JSON.stringify(current[name]))
        await remote.upload(join(backup, name))
      }
      throw error
    }
  }
  // Keep every pointer's current AND just-replaced payloads, including
  // stable payloads used by preview. Scope GC to our immutable filenames.
  if (Object.keys(writes).length) {
    const keep = new Set([...bundles(current), ...bundles(writes)])
    for (const asset of assets) {
      if (payload.test(asset.name) && !keep.has(asset.name) &&
          Date.parse(asset.created_at) < now - 72 * 60 * 60 * 1000) {
        try { await remote.remove(asset) }
        catch { console.warn(`::warning::Could not retire ${asset.name}`) }
      }
    }
  }
  return publish
}

function github(repo) {
  const api = (path, ...args) => execFileSync('gh', ['api', `repos/${repo}/${path}`, ...args],
    { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  return {
    resolve: tag => api(`commits/refs%2Ftags%2F${tag}`, '--jq', '.sha').trim(),
    list: () => {
      const id = api('releases/tags/manifests', '--jq', '.id').trim()
      const pages = api(`releases/${id}/assets?per_page=100`, '--paginate', '--slurp')
      return JSON.parse(pages).flat()
    },
    read: asset => JSON.parse(api(`releases/assets/${asset.id}`, '-H', 'Accept: application/octet-stream')),
    upload: file => uploadReleaseAsset('manifests', file),
    remove: asset => api(`releases/assets/${asset.id}`, '-X', 'DELETE'),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GH_REPO, RELEASE_TAG, RELEASE_SHA, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env
  const posted = await publishManifests(process.argv[2], github(GH_REPO), { tag: RELEASE_TAG, sha: RELEASE_SHA })
  for (const [channel, updated] of Object.entries(posted)) {
    await appendFile(GITHUB_OUTPUT, `${channel}=${updated}\n`)
    await appendFile(GITHUB_STEP_SUMMARY, `- ${channel} channel: ${updated ? RELEASE_TAG : 'unchanged'}\n`)
  }
}
