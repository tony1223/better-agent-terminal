import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentById, agentForPreset } from '../../src/acp/agents.mjs'

test('Grok uses the same fixed ACP command for ordinary and worktree sessions', () => {
  const provider = agentById('grok')
  assert.deepEqual(provider, {
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    args: ['agent', 'stdio'],
    signIn: 'grok login',
    presets: ['grok-agent', 'grok-agent-worktree'],
    homeDirs: ['.grok/bin', '.local/bin'],
  })
  for (const preset of provider.presets) assert.equal(agentForPreset(preset), provider)
  assert.equal(agentForPreset('grok'), null)
})
