// What an agent that runs in its own program lets the user choose (model, mode, other options),
// whichever of the protocol's ways the agent offers it in.

import * as assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { call, closeAll, eventsOf, fake, mark, named, started, state, turn } from './harness.mjs'

after(closeAll)

const valueOf = async (sessionId, id) => (await call('acp:agents.controls', { sessionId })).controls.find((control) => control.id === id)?.value

test('a model and a mode from the agent\'s lists are set through the session methods', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { sdkSessionId } = (await state(sessionId)).meta

  const from = mark()
  assert.equal(await call('claude.setModel', { sessionId, model: 'fake-small' }), true)
  assert.deepEqual(agent.received('session/set_model').map((frame) => frame.params), [{ sessionId: sdkSessionId, modelId: 'fake-small' }])
  assert.equal((await state(sessionId)).model, 'fake-small')
  assert.equal(named(eventsOf(sessionId, from), 'claude:status').at(-1).meta.model, 'fake-small')

  const changed = await call('acp:agents.setControl', { sessionId, id: 'mode', value: 'code' })
  assert.equal(changed.controls.find((control) => control.id === 'mode').value, 'code')
  assert.equal(changed.revision, 3)
  assert.deepEqual(agent.received('session/set_mode').map((frame) => frame.params), [{ sessionId: sdkSessionId, modeId: 'code' }])

  // These lists have no thinking level.
  assert.equal(await call('claude.setEffort', { sessionId, effort: 'high' }), false)
  assert.equal((await state(sessionId)).effort, undefined)
})

test('a value the agent does not offer is refused with the values it does offer', async () => {
  const agent = fake()
  const sessionId = await started(agent)

  await assert.rejects(call('claude.setModel', { sessionId, model: 'fake-huge' }),
    { message: 'Antigravity does not offer model "fake-huge". Offered: fake-large, fake-small' })
  await assert.rejects(call('acp:agents.setControl', { sessionId, id: 'mode', value: 'yolo' }),
    { message: 'Antigravity does not offer mode "yolo". Offered: ask, code' })
  await assert.rejects(call('acp:agents.setControl', { sessionId, id: 'colour', value: 'red' }), { message: 'unknown setting: colour' })
  await assert.rejects(call('acp:agents.setControl', { sessionId, id: 'mode', value: 7 }), { message: 'value must be one of the offered values' })
  await assert.rejects(call('acp:agents.setControl', { sessionId: 'no-such-session', id: 'mode', value: 'code' }), { message: 'Session not started' })
  assert.equal(await call('acp:agents.controls', { sessionId: 'no-such-session' }), null)
  assert.equal(agent.received('session/set_model').length, 0)
  assert.equal(agent.received('session/set_mode').length, 0)
  assert.equal((await state(sessionId)).model, 'fake-large')
})

test('configuration options are the choices of an agent that offers them', async () => {
  const agent = fake({ FAKE_ACP_CONFIG: '1' })
  const sessionId = await started(agent)
  const { sdkSessionId } = (await state(sessionId)).meta

  assert.deepEqual((await call('acp:agents.controls', { sessionId })).controls, [
    { id: 'config:model', kind: 'model', name: 'Model', description: '', value: 'fake-large', options: [
      { value: 'fake-large', name: 'Fake Large', description: 'The thorough one' },
      { value: 'fake-small', name: 'Fake Small', description: '' },
    ] },
    // Grouped values are offered as one list.
    { id: 'config:effort', kind: 'thought_level', name: 'Thinking', description: '', value: 'low', options: [
      { value: 'low', name: 'Low', description: '' },
      { value: 'high', name: 'High', description: '' },
    ] },
    { id: 'config:web', kind: 'other', name: 'Web search', description: 'Whether the agent may search', value: 'on', options: [
      { value: 'on', name: 'On', description: '' },
      { value: 'off', name: 'Off', description: '' },
    ] },
  ])
  const current = await state(sessionId)
  assert.equal(current.model, 'fake-large')
  assert.equal(current.effort, 'low')
  assert.deepEqual((await call('claude.getSupportedModels', { sessionId })).map((model) => model.value), ['fake-large', 'fake-small'])

  assert.equal(await call('claude.setEffort', { sessionId, effort: 'high' }), true)
  assert.equal(await call('claude.setModel', { sessionId, model: 'fake-small' }), true)
  await call('acp:agents.setControl', { sessionId, id: 'config:web', value: 'off' })
  assert.deepEqual(agent.received('session/set_config_option').map((frame) => frame.params), [
    { sessionId: sdkSessionId, configId: 'effort', value: 'high' },
    { sessionId: sdkSessionId, configId: 'model', value: 'fake-small' },
    { sessionId: sdkSessionId, configId: 'web', value: 'off' },
  ])
  const after = await state(sessionId)
  assert.equal(after.model, 'fake-small')
  assert.equal(after.effort, 'high')
  assert.equal(await valueOf(sessionId, 'config:web'), 'off')
  assert.equal(agent.received('session/set_model').length, 0)
})

test('a choice the agent changes by itself is shown', async () => {
  const agent = fake({ FAKE_ACP_CONFIG: '1' })
  const sessionId = await started(agent)
  const before = (await call('acp:agents.controls', { sessionId })).revision

  const { events } = await turn(sessionId, 'config:model=fake-small\nsay:switched')
  assert.equal((await state(sessionId)).model, 'fake-small')
  assert.ok(named(events, 'claude:status').some((item) => item.meta.model === 'fake-small'))
  assert.equal((await call('acp:agents.controls', { sessionId })).revision, before + 1)
})

test('the commands an agent published are told to a client that asks later', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  assert.deepEqual((await call('acp:agents.controls', { sessionId })).commands, [])

  const { events } = await turn(sessionId, 'commands\nsay:ok')
  const published = named(events, 'claude:commands').at(-1).commands
  assert.equal(published.length, 2)
  assert.deepEqual((await call('acp:agents.controls', { sessionId })).commands, published)
  // What a choice answers with is the same list.
  assert.deepEqual((await call('acp:agents.setControl', { sessionId, id: 'mode', value: 'code' })).commands, published)
})

test('the choices of a conversation that is loaded again are the ones it was left with', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await call('acp:agents.setControl', { sessionId, id: 'mode', value: 'code' })
  await call('claude.setModel', { sessionId, model: 'fake-small' })

  await call('claude.reloadSession', { sessionId })
  assert.equal(await valueOf(sessionId, 'mode'), 'code')
  assert.equal(await valueOf(sessionId, 'model'), 'fake-small')
  assert.equal((await state(sessionId)).model, 'fake-small')
})
