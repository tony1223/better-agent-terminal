// Ending a turn of an agent that runs in its own program: by the user, by a stop or a rest of
// the session, with messages queued behind it, and when the agent does not let go of the turn.

import * as assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { call, closeAll, event, eventsOf, eventually, fake, mark, named, runtime, shown, started, state, turn } from './harness.mjs'

after(closeAll)

// Sends a message and returns once the agent has answered with `chunks` pieces of text, which is
// when a script of the form "say:...\nwait" has reached its wait.
async function running(sessionId, prompt, chunks = 3) {
  const from = mark()
  const answer = await call('claude.sendMessage', { sessionId, prompt })
  await eventually(() => named(eventsOf(sessionId, from), 'claude:stream').length >= chunks, 'the agent answers before it waits')
  return { from, answer }
}

const ended = async (sessionId, from) => (await event(sessionId, 'claude:turn-end', { from })).payload

test('an interrupted turn ends where it is and the session goes on in the same process', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { sdkSessionId } = (await state(sessionId)).meta
  const { from } = await running(sessionId, 'say:working\nwait\nsay:never said')

  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
  const end = await ended(sessionId, from)
  assert.deepEqual(end, { reason: 'interrupted', sdkSessionId })
  assert.deepEqual(agent.received('session/cancel').map((frame) => frame.params), [{ sessionId: sdkSessionId }])
  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages), [{ user: 'say:working\nwait\nsay:never said' }, { assistant: 'working' }])
  assert.equal(current.isStreaming, false)
  assert.equal(current.meta.isStreaming, false)
  assert.equal(named(eventsOf(sessionId, from), 'claude:result').length, 0)
  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: false, error: 'no active turn to interrupt' })

  assert.equal((await turn(sessionId, 'say:next')).end.result, 'next')
  assert.equal(agent.pids().length, 1)
})

test('an aborted turn ends as aborted, and an abort without a turn still answers the client', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { sdkSessionId } = (await state(sessionId)).meta
  const { from } = await running(sessionId, 'say:working\nwait')

  assert.deepEqual(await call('claude.abortSession', { sessionId }), { ok: true })
  const end = await ended(sessionId, from)
  assert.deepEqual(end, { reason: 'aborted', sdkSessionId })

  const idle = mark()
  assert.deepEqual(await call('claude.abortSession', { sessionId }), { ok: true })
  assert.deepEqual(named(eventsOf(sessionId, idle), 'claude:turn-end'), [{ sessionId, payload: { reason: 'aborted' } }])
  assert.equal(agent.received('session/cancel').length, 1)
})

test('an agent that does not end a cancelled turn loses its process, and the next message loads the conversation', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { sdkSessionId } = (await state(sessionId)).meta
  const restore = runtime.__setAcpTimeoutsForTests({ cancelGrace: 200 })
  try {
    const { from } = await running(sessionId, 'say:stuck\nstubborn')
    assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
    const end = await ended(sessionId, from)
    assert.deepEqual(end, { reason: 'interrupted', sdkSessionId })
  } finally {
    restore()
  }
  await eventually(() => agent.exited(agent.pids()[0]), 'the process that kept the turn ends')

  const next = await turn(sessionId, 'say:free again')
  assert.equal(next.end.reason, 'completed')
  assert.equal(next.end.sdkSessionId, sdkSessionId)
  assert.equal(named(next.events, 'claude:status')[0].meta.runtimeStatus, 'starting')
  assert.equal(agent.received('session/load').length, 1)
  assert.equal(agent.pids().length, 2)
})

test('a second abort does not wait for the agent', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  // Only the second abort can end this turn: the time the agent is given is longer than the test.
  const restore = runtime.__setAcpTimeoutsForTests({ cancelGrace: 30 * 60_000 })
  try {
    const { from } = await running(sessionId, 'say:stuck\nstubborn')
    assert.deepEqual(await call('claude.abortSession', { sessionId }), { ok: true })
    await eventually(() => agent.received('session/cancel').length === 1, 'the agent is told to end the turn')
    assert.equal((await state(sessionId)).isStreaming, true)
    assert.equal(named(eventsOf(sessionId, from), 'claude:turn-end').length, 0)

    assert.deepEqual(await call('claude.abortSession', { sessionId }), { ok: true })
    assert.equal((await ended(sessionId, from)).reason, 'aborted')
  } finally {
    restore()
  }
  assert.equal((await turn(sessionId, 'say:free again')).end.reason, 'completed')
})

test('a message sent during a turn is shown at once and runs after it', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const from = mark()
  await call('claude.sendMessage', { sessionId, prompt: 'ask:p1:a.txt\nsay:first' })
  await event(sessionId, 'claude:permission-request', { from })

  const second = call('claude.sendMessage', { sessionId, prompt: 'say:second' })
  await event(sessionId, 'claude:message', { from, where: (item) => item.message.content === 'say:second' })
  assert.equal(agent.received('session/prompt').length, 1)

  await call('claude.resolvePermission', { sessionId, toolUseId: 'p1', result: { optionId: 'yes-once' } })
  assert.deepEqual(await second, { ok: true, accepted: true, queued: true })
  await event(sessionId, 'claude:turn-end', { from, where: (item) => item.payload.result === 'second' })
  const ends = named(eventsOf(sessionId, from), 'claude:turn-end').map((item) => item.payload)
  assert.deepEqual(ends.map((end) => end.result), ['first', 'second'])
  assert.deepEqual(agent.received('session/prompt').map((frame) => frame.params.prompt[0].text), ['ask:p1:a.txt\nsay:first', 'say:second'])
})

test('ending a turn also drops the message that waits behind it', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from } = await running(sessionId, 'say:working\nwait')
  const second = call('claude.sendMessage', { sessionId, prompt: 'say:second' })
  await event(sessionId, 'claude:message', { from, where: (item) => item.message.content === 'say:second' })

  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
  assert.deepEqual(await second, { ok: false, cancelled: true })
  assert.equal((await ended(sessionId, from)).reason, 'interrupted')
  assert.equal(named(eventsOf(sessionId, from), 'claude:turn-end').length, 1)
  assert.equal(agent.received('session/prompt').length, 1)
  assert.equal((await state(sessionId)).isStreaming, false)
})

test('a dropped message that waited behind a turn leaves the timeline and is told as not sent', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from } = await running(sessionId, 'say:working\nwait')
  const second = call('claude.sendMessage', { sessionId, prompt: 'say:second', clientMessageId: 'msg-second' })
  const shownAtOnce = await event(sessionId, 'claude:message', { from, where: (item) => item.message.id === 'msg-second' })
  assert.equal(shownAtOnce.message.status, undefined)

  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
  assert.deepEqual(await second, { ok: false, cancelled: true })
  const told = await event(sessionId, 'claude:message', { from, where: (item) => item.message.id === 'msg-second' && item.message.status === 'failed' })
  assert.deepEqual(told.message, { ...shownAtOnce.message, status: 'failed' })
  await ended(sessionId, from)
  assert.deepEqual(shown((await state(sessionId)).messages), [{ user: 'say:working\nwait' }, { assistant: 'working' }])
  const again = await call('claude.clientResume', { sessionId })
  assert.equal(again.items.some((item) => item.id === 'msg-second'), false)
  assert.equal(agent.received('session/prompt').length, 1)

  // A message dropped because its session was stopped tells nothing more: the clients let go of
  // that session, and its id may soon belong to a new conversation.
  await running(sessionId, 'say:again\nwait')
  const third = call('claude.sendMessage', { sessionId, prompt: 'say:third', clientMessageId: 'msg-third' })
  await event(sessionId, 'claude:message', { from, where: (item) => item.message.id === 'msg-third' })
  const stopped = mark()
  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: true })
  assert.deepEqual(await third, { ok: false, error: 'session stopped' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(eventsOf(sessionId, stopped), [])
})

test('a turn cancelled while the agent still starts ends without waiting for the agent', async () => {
  const agent = fake({ FAKE_ACP_SLOW_START: '1500' })
  const sessionId = await started(agent)
  await call('claude.restSession', { sessionId })

  const from = mark()
  const sending = call('claude.sendMessage', { sessionId, prompt: 'say:never sent' })
  await event(sessionId, 'claude:status', { from, where: (item) => item.meta.runtimeStatus === 'starting' })
  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
  assert.deepEqual(await sending, { ok: true, aborted: true })
  const end = await ended(sessionId, from)
  assert.equal(end.reason, 'interrupted')
  assert.equal(agent.received('session/prompt').length, 0)
  const current = await state(sessionId)
  assert.equal(current.isStreaming, false)
  assert.equal(current.meta.runtimeStatus, null)

  // The process that was starting serves the next message.
  assert.equal((await turn(sessionId, 'say:now')).end.result, 'now')
  assert.equal(agent.pids().length, 2)
  assert.equal(agent.received('session/cancel').length, 0)
  assert.deepEqual(agent.received('session/prompt').map((frame) => frame.params.prompt[0].text), ['say:now'])
})

test('a stopped session ends its running turn without another event', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await running(sessionId, 'say:working\nwait')

  const from = mark()
  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: true })
  await eventually(() => agent.exited(agent.pids()[0]) && runtime.__sessionsForTests().leaving.size === 0, 'the process of the stopped session ends')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(eventsOf(sessionId, from), [])

  // The id is free for a new conversation.
  const next = await turn(sessionId, 'say:new')
  assert.equal(next.end.result, 'new')
  assert.deepEqual(shown((await state(sessionId)).messages), [{ user: 'say:new' }, { assistant: 'new' }])
})

test('a session that is put to rest ends its running turn', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { from } = await running(sessionId, 'say:working\nwait')

  assert.equal(await call('claude.restSession', { sessionId }), true)
  assert.equal((await ended(sessionId, from)).reason, 'aborted')
  assert.equal(await call('claude.isResting', { sessionId }), true)
  const current = await state(sessionId)
  assert.equal(current.isStreaming, false)
  assert.ok(shown(current.messages).some((item) => item.system === 'Session is resting. Send a message to wake it up.'))
})
