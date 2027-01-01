// Exercise the production catalog separately from the scripted two-agent suite.
// Only a temporary, deliberately missing executable can be resolved here.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { AGENTS, __setAgentLauncherForTests } from '../../src/acp/agents.mjs'

test('a saved preset cannot start Claude when its provider or CLI is absent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-provider-'))
  process.env.BAT_SIDECAR_DATA_DIR = dir
  const { dispatch } = await import('../../src/server.mjs')
  for (const { id } of AGENTS) __setAgentLauncherForTests(id, { command: join(dir, id), args: [] })
  t.after(() => {
    for (const { id } of AGENTS) __setAgentLauncherForTests(id, null)
    rmSync(dir, { recursive: true, force: true })
  })

  const call = (method, params) => dispatch({ jsonrpc: '2.0', id: 1, method, params })
  const { result } = await call('acp:agents.list', {})
  assert.deepEqual(result.map(agent => agent.id), AGENTS.map(agent => agent.id))
  assert.ok(result.every(agent => !agent.available))
  for (const id of ['agy', 'grok']) {
    const options = { agentPreset: id + '-agent', cwd: dir }
    const reply = await call('claude.startSession', { sessionId: id, options })
    if (AGENTS.some(agent => agent.id === id)) {
      assert.equal(reply.result?.code, 'agent_not_found')
    } else {
      assert.match(reply.error?.message, /ACP provider is not available/)
    }
  }
})
