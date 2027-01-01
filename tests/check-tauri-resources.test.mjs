import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { collectTauriResourceStats } from '../scripts/check-tauri-resources.mjs'
import { extractNodeRuntime } from '../scripts/fetch-node-runtime.mjs'

const root = join(tmpdir(), `bat-tauri-resources-${process.pid}`)
await rm(root, { recursive: true, force: true })

try {
  const tauriDir = join(root, 'src-tauri')
  const resourcesDir = join(root, 'resources')
  await mkdir(join(resourcesDir, 'dir', 'nested'), { recursive: true })
  await writeFile(join(resourcesDir, 'one.txt'), '1234')
  await writeFile(join(resourcesDir, 'dir', 'two.txt'), '12')
  await writeFile(join(resourcesDir, 'dir', 'nested', 'three.txt'), '123')
  await mkdir(tauriDir, { recursive: true })

  const configPath = join(tauriDir, 'tauri.conf.json')
  await writeFile(configPath, JSON.stringify({
    bundle: {
      resources: {
        '../resources/one.txt': 'one.txt',
        '../resources/dir/': 'dir/',
        '../resources/missing.txt': 'missing.txt',
      },
    },
  }))

  const stats = await collectTauriResourceStats(configPath)
  assert.equal(stats.totalFiles, 3)
  assert.equal(stats.totalBytes, 9)
  assert.deepEqual(stats.missing, ['../resources/missing.txt'])
  assert.equal(stats.entries.find((entry) => entry.source === '../resources/dir/').files, 2)

  const extraConfigPath = join(tauriDir, 'tauri.all-in-one.conf.json')
  await writeFile(extraConfigPath, JSON.stringify({
    bundle: {
      resources: {
        '../resources/one.txt': 'one-copy.txt',
      },
    },
  }))
  const mergedStats = await collectTauriResourceStats(configPath, [extraConfigPath])
  assert.equal(mergedStats.entries.length, 3)
  assert.ok(mergedStats.entries.some((entry) => entry.target === 'one-copy.txt'))

  // Exercise the tar implementation on the host without downloading Node.
  for (const [name, exe, license] of [['unix', 'bin/node', 'LICENSE'], ['win', 'node.exe', 'LICENSE.txt']]) {
    const archive = join(root, name + '.tar.gz')
    const unpacked = join(root, name + '-runtime')
    await mkdir(join(root, name, 'bin'), { recursive: true })
    await writeFile(join(root, name, exe), 'binary')
    await writeFile(join(root, name, license), 'license')
    await writeFile(join(root, name, 'bin', 'npm'), 'unused')
    execFileSync('tar', ['-czf', archive, '-C', root, name])
    await extractNodeRuntime(archive, unpacked, name, exe)
    assert.equal(await readFile(join(unpacked, exe), 'utf8'), 'binary')
    assert.equal(await readFile(join(unpacked, 'LICENSE'), 'utf8'), 'license')
    assert.deepEqual((await readdir(unpacked)).sort(), ['LICENSE', exe.split('/')[0]])
    if (name === 'unix') assert.deepEqual(await readdir(join(unpacked, 'bin')), ['node'])
  }

  console.log('check-tauri-resources: passed')
} finally {
  await rm(root, { recursive: true, force: true })
}
