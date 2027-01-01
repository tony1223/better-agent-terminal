import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAgentPreset, getVisiblePresets } from '../../renderer/src/types/agent-presets'
import { groupAgentPresetsForMenu } from '../../renderer/src/utils/agent-preset-menu'

test('saved ACP tabs keep their identity while discovery is pending or unavailable', () => {
  for (const id of ['agy-agent', 'grok-agent']) {
    assert.equal(getAgentPreset(id)?.backend, 'sdk')
    for (const supported of [undefined, null, [], ['claude-code']]) {
      assert.ok(!getVisiblePresets(true, supported).some(item => item.id === id))
    }
  }
  assert.ok(getVisiblePresets(false, null).some(item => item.id === 'claude-code'))
})

test('only the discovered provider appears in the standard and worktree menus', () => {
  for (const id of ['agy-agent', 'grok-agent']) {
    const presets = getVisiblePresets(false, [id, `${id}-worktree`])
    const groups = groupAgentPresetsForMenu(presets)
    assert.deepEqual(groups.standardAgents.map(item => item.id), [id])
    assert.deepEqual(groups.worktreeAgents.map(item => item.id), [`${id}-worktree`])
    assert.equal(groups.worktreeAgents[0].needsGitRepo, true)
  }
})
