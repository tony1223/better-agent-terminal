// Release runs use main for tooling and the release tag for the application.
// A workflow's head_sha identifies the tools, not necessarily the source.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8' }).trim()
}

export function checkOriginalRun(run, { repo, tag, runId }) {
  if (String(run.id) !== runId || run.repository?.full_name !== repo ||
      run.head_repository?.full_name !== repo || run.event !== 'workflow_dispatch' ||
      run.head_branch !== 'main' || run.path !== '.github/workflows/release.yml' ||
      run.display_title !== `Release ${tag}`) {
    throw new Error('Expected an original Release run on main for this repository and tag')
  }
}

export function checkSource(run, source, expected) {
  checkOriginalRun(run, expected)
  const { repo, tag, runId, commit } = expected
  if (run.status !== 'completed') throw new Error('Original release is still running')
  if (!source) {
    // Legacy releases have no record. Keep their previous strict check.
    if (run.head_sha !== commit) throw new Error('Legacy run cannot prove the tag commit. Run a full release.')
    return
  }
  if (source.repo !== repo || source.tag !== tag || source.runId !== runId ||
      source.workflowSha !== run.head_sha || source.commit !== commit || source.recovery !== false) {
    throw new Error('Unexpected recovery source or release tag commit')
  }
}

export async function verifyReleaseSource(env, { cli = gh, wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const { GH_REPO: repo, RELEASE_TAG: tag, RELEASE_SHA: commit, SOURCE_RUN_ID: original,
    GITHUB_RUN_ID: runId, GITHUB_SHA: workflowSha } = env
  const recovery = env.MACOS_ONLY === 'true'
  if (!repo || !tag || !/^[0-9a-f]{40}$/.test(commit) || !runId || !workflowSha) {
    throw new Error('Incomplete release source')
  }
  if (recovery) {
    if (!/^\d+$/.test(original) || original === runId) throw new Error('Invalid original run ID')
    const expected = { repo, tag, commit, runId: original }
    const endpoint = `repos/${repo}/actions/runs/${original}`
    // Do not wait while holding the manifest publication lock or a Mac runner.
    let run
    for (let i = 0; i < 45; i++) {
      run = JSON.parse(cli('api', endpoint))
      checkOriginalRun(run, expected)
      if (run.status === 'completed') break
      if (i < 44) await wait(20_000)
    }
    if (run.status !== 'completed') throw new Error('Original run did not finish in time')
    const artifacts = JSON.parse(cli('api', `${endpoint}/artifacts?per_page=100`)).artifacts
    if (!artifacts.some(a => !a.expired && a.name.startsWith('updater-meta-'))) {
      throw new Error('No original updater metadata available for recovery')
    }
    const record = artifacts.find(a => a.name === 'bat-release-source')
    let source
    if (record) {
      if (record.expired) throw new Error('Original source record expired')
      const dir = mkdtempSync(join(tmpdir(), 'bat-release-source-'))
      try {
        cli('run', 'download', original, '--name', record.name, '--dir', dir)
        source = JSON.parse(readFileSync(join(dir, 'release-source.json'), 'utf8'))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
      if (!source) throw new Error('Invalid original source record')
    }
    checkSource(run, source, expected)
  }
  return { repo, tag, commit, runId, workflowSha, recovery }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = await verifyReleaseSource(process.env)
  writeFileSync('release-source.json', JSON.stringify(source) + '\n')
}
