import * as assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { call, closeAll, event, eventsOf, eventually, fake, mark, named, shown, started, state } from './harness.mjs'

after(closeAll)

const EVERY_ANSWER = [
  { optionId: 'yes-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'yes-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no-once', name: 'Reject', kind: 'reject_once' },
]

// Sends a message that makes the agent ask, and returns the prompt the client is shown.
async function asked(sessionId, prompt) {
  const from = mark()
  await call('claude.sendMessage', { sessionId, prompt })
  const { data } = await event(sessionId, 'claude:permission-request', { from })
  return { from, data }
}

const answer = (sessionId, toolUseId, result) => call('claude.resolvePermission', { sessionId, toolUseId, result })
const ended = async (sessionId, from) => (await event(sessionId, 'claude:turn-end', { from })).payload
const outcomes = (events) => named(events, 'claude:tool-result').map((item) => item.result.result)
test('a prompt is shown with the answers the agent offers, and the answer reaches the agent', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from, data } = await asked(sessionId, 'ask:p1:notes.txt\nsay:after')

  assert.deepEqual(data, {
    toolUseId: 'p1',
    toolName: 'edit',
    title: 'notes.txt',
    input: { path: 'notes.txt' },
    options: EVERY_ANSWER,
  })
  const waiting = await state(sessionId)
  assert.deepEqual(waiting.pendingPermission, data)
  assert.equal(waiting.isStreaming, true)

  assert.equal(await answer(sessionId, 'p1', { optionId: 'yes-once' }), true)
  assert.equal((await ended(sessionId, from)).reason, 'completed')
  const events = eventsOf(sessionId, from)
  assert.deepEqual(named(events, 'claude:permission-resolved'), [{ sessionId, toolUseId: 'p1' }])
  // The call was reported before the agent asked: the prompt belongs to that row.
  assert.equal(named(events, 'claude:tool-use').length, 1)
  assert.deepEqual(named(events, 'claude:tool-result').map((item) => item.result), [{ id: 'p1', result: 'allowed by yes-once', status: 'completed' }])
  assert.deepEqual(agent.answers(), [{ outcome: { outcome: 'selected', optionId: 'yes-once' } }])
  assert.equal((await state(sessionId)).pendingPermission, null)
  assert.equal(shown((await state(sessionId)).messages).at(-1).assistant, 'after')
})

test('every kind of answer selects the option it stands for', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const cases = [
    [{ optionId: 'yes-once' }, 'allowed by yes-once'],
    [{ behavior: 'deny', message: 'not this one' }, 'refused by no-once'],
    [{ optionId: 'yes-always' }, 'allowed by yes-always'],
    [{ optionId: 'no-once' }, 'refused by no-once'],
  ]
  for (const [index, [result, expected]] of cases.entries()) {
    const id = `p${index}`
    const { from } = await asked(sessionId, `ask:${id}:file-${index}.txt`)
    assert.equal(await answer(sessionId, id, result), true)
    const end = await ended(sessionId, from)
    const denied = expected.startsWith('refused')
    assert.equal(end.reason, denied ? 'interrupted' : 'completed')
    if (denied) {
      assert.deepEqual(named(eventsOf(sessionId, from), 'claude:result'), [])
    }
    assert.deepEqual(outcomes(eventsOf(sessionId, from)), [expected], JSON.stringify(result))
  }
})

test('an answer that stands for none of the offered options is refused and the prompt stays', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from, data } = await asked(sessionId, 'ask:p1:notes.txt')

  for (const result of [{ behavior: 'allow' }, { optionId: 'made-up' }, {}, { behavior: 'maybe' }, undefined]) {
    await assert.rejects(answer(sessionId, 'p1', result), /stands for none of the offered options/)
  }
  assert.deepEqual((await state(sessionId)).pendingPermission, data)
  assert.deepEqual(agent.answers(), [])
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:permission-resolved'), [])

  assert.equal(await answer(sessionId, 'p1', { optionId: 'yes-once' }), true)
  assert.equal((await ended(sessionId, from)).reason, 'completed')
  // An answer to a prompt that is not there changes nothing.
  assert.equal(await answer(sessionId, 'p1', { optionId: 'yes-once' }), false)
  assert.equal(agent.answers().length, 1)
})

test('a refusal the agent has no answer for ends the turn', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from } = await asked(sessionId, 'askallow:p1:secrets.txt\nsay:never said')

  assert.equal(await answer(sessionId, 'p1', { behavior: 'deny' }), true)
  assert.equal((await ended(sessionId, from)).reason, 'interrupted')
  assert.deepEqual(agent.answers(), [{ outcome: { outcome: 'cancelled' } }])
  await eventually(() => agent.received('session/cancel').length === 1, 'the agent is told that the turn is cancelled')
  assert.deepEqual(shown((await state(sessionId)).messages), [
    { user: 'askallow:p1:secrets.txt\nsay:never said' },
    { tool: 'edit', title: 'secrets.txt', status: 'error' },
  ])
})

test('a turn that is ended leaves no prompt waiting', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from } = await asked(sessionId, 'ask:p1:notes.txt\nsay:never said')

  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
  assert.equal((await ended(sessionId, from)).reason, 'interrupted')
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:permission-resolved'), [{ sessionId, toolUseId: 'p1' }])
  assert.deepEqual(agent.answers(), [{ outcome: { outcome: 'cancelled' } }])
  const current = await state(sessionId)
  assert.equal(current.pendingPermission, null)
  assert.equal(current.isStreaming, false)
  assert.equal(await answer(sessionId, 'p1', { optionId: 'yes-once' }), false)
})

test('the prompts of one turn are asked one after the other', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const first = await asked(sessionId, 'ask:p1:a.txt\nask:p2:b.txt\nsay:both done')
  assert.equal(first.data.toolUseId, 'p1')

  const from = mark()
  await answer(sessionId, 'p1', { optionId: 'yes-once' })
  const second = await event(sessionId, 'claude:permission-request', { from })
  assert.equal(second.data.toolUseId, 'p2')
  assert.deepEqual((await state(sessionId)).pendingPermission, second.data)
  await answer(sessionId, 'p2', { behavior: 'deny' })
  assert.equal((await ended(sessionId, first.from)).result, 'both done')
  assert.deepEqual(outcomes(eventsOf(sessionId, first.from)), ['allowed by yes-once', 'refused by no-once'])
})

test('a prompt for a call the agent did not report makes the row for it', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from, data } = await asked(sessionId, 'askbare:p1:new.txt')

  const before = eventsOf(sessionId, from).map((item) => item.name)
  assert.ok(before.indexOf('claude:tool-use') !== -1 && before.indexOf('claude:tool-use') < before.indexOf('claude:permission-request'))
  const [row] = named(eventsOf(sessionId, from), 'claude:tool-use').map((item) => item.toolCall)
  assert.deepEqual([row.id, row.toolName, row.title, row.input, row.status], ['p1', 'edit', 'new.txt', { path: 'new.txt' }, 'running'])
  assert.equal(data.title, 'new.txt')
  await answer(sessionId, 'p1', { optionId: 'yes-once' })
  await ended(sessionId, from)
  assert.equal(named(eventsOf(sessionId, from), 'claude:tool-use').length, 1)
})

for (const id of ['agy', 'grok']) {
  test(id + ': a Claude permission mode cannot approve ACP requests, even on reattach', async () => {
    const agent = fake({}, id)
    const options = { cwd: agent.cwd, agentPreset: agent.preset, permissionMode: 'bypassPermissions' }
    const sessionId = await started(agent, options)
    const { from } = await asked(sessionId, 'askpair')
    await eventually(async () => (await state(sessionId)).pendingPermissions?.length === 2, 'two prompts are waiting')
    assert.equal((await call('claude.startSession', { sessionId, options })).alreadyLive, true)
    assert.equal(await call('claude.setPermissionMode', { sessionId, mode: 'acceptEdits' }), false)
    const waiting = await state(sessionId)
    assert.equal(waiting.permissionMode, 'default')
    assert.deepEqual(waiting.pendingPermissions.map(row => row.toolUseId), ['edit', 'execute'])
    assert.equal(waiting.pendingPermission.toolUseId, 'edit')
    assert.deepEqual(agent.answers(), [])
    assert.equal(await answer(sessionId, 'edit', { optionId: 'yes-once' }), true)
    assert.equal((await state(sessionId)).pendingPermission.toolUseId, 'execute')
    assert.equal(await answer(sessionId, 'execute', { behavior: 'deny' }), true)
    assert.equal((await ended(sessionId, from)).result, 'yes-once,no-once')
    assert.equal((await state(sessionId)).pendingPermission, null)
  })
}
