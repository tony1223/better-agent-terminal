import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentById, agentForPreset } from '../../src/acp/agents.mjs'

test('Antigravity uses the same fixed ACP command for ordinary and worktree sessions', () => {
  const provider = agentById('agy')
  assert.deepEqual(provider, {
    id: 'agy',
    name: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    signIn: 'agy login',
    presets: ['agy-agent', 'agy-agent-worktree'],
    homeDirs: ['.local/bin'],
  })
  for (const preset of provider.presets) assert.equal(agentForPreset(preset), provider)
  assert.equal(agentForPreset('agy'), null)
})
