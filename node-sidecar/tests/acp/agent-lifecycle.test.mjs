// A session of an agent that runs in its own program, from one process of the agent to the next:
// stopped, reset, resting, reloaded, continued later, and after the process is lost.

import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { agents, call, closeAll, event, eventsOf, eventually, fake, fakeAgentPath, mark, named, runtime, shown, started, state, turn } from './harness.mjs'
import { HISTORY_PAGE_MAX_BYTES, HISTORY_RESPONSE_MAX_BYTES } from '../../src/lib/history-page.mjs'

after(closeAll)

test('a message to a stopped session opens a new conversation in the same folder', async () => {
  const agent = fake()
  const sessionId = await started(agent, { permissionMode: 'acceptEdits' })
  await turn(sessionId, 'say:before')
  const earlier = (await state(sessionId)).meta.sdkSessionId
  const [firstProcess] = agent.pids()

  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: true })
  assert.equal(await state(sessionId), null)
  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: false })
  await eventually(() => agent.exited(firstProcess), 'the process of the stopped session ends')

  const { end, events } = await turn(sessionId, 'say:after')
  assert.equal(end.reason, 'completed')
  assert.notEqual(end.sdkSessionId, earlier)
  // The turn has to start a process first, and says so.
  assert.deepEqual(named(events, 'claude:status').map((item) => item.meta.runtimeStatus).slice(0, 2), ['starting', 'waiting_for_api'])
  assert.deepEqual(agent.received('session/new').map((frame) => frame.params.cwd), [agent.cwd, agent.cwd])
  assert.equal(agent.received('session/load').length, 0)
  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages), [{ user: 'say:after' }, { assistant: 'after' }])
  assert.equal(current.permissionMode, 'default')
})

test('a reset session tells its clients and starts over with the next message', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:before')
  const from = mark()

  assert.equal(await call('claude.resetSession', { sessionId }), true)
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:session-reset'), [{ sessionId }])
  assert.equal(await state(sessionId), null)
  assert.equal(await call('claude.resetSession', { sessionId }), false)

  const { end } = await turn(sessionId, 'fresh start')
  assert.equal(end.result, 'You said: fresh start')
  assert.equal(agent.received('session/new').length, 2)
})

test('a resting session keeps no process and loads its conversation with the next message', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:one')
  const { sdkSessionId } = (await state(sessionId)).meta
  const [firstProcess] = agent.pids()

  assert.equal(await call('claude.isResting', { sessionId }), false)
  assert.equal(await call('claude.restSession', { sessionId }), true)
  assert.equal(await call('claude.isResting', { sessionId }), true)
  await eventually(() => agent.exited(firstProcess), 'the process of the resting session ends')
  assert.equal(shown((await state(sessionId)).messages).at(-1).system, 'Session is resting. Send a message to wake it up.')

  const { end, events } = await turn(sessionId, 'say:two')
  assert.equal(end.reason, 'completed')
  assert.equal(end.sdkSessionId, sdkSessionId)
  assert.equal(named(events, 'claude:status')[0].meta.runtimeStatus, 'starting')
  assert.equal(await call('claude.isResting', { sessionId }), false)
  assert.deepEqual(agent.received('session/load').map((frame) => frame.params), [{ sessionId: sdkSessionId, cwd: agent.cwd, mcpServers: [] }])
  assert.equal(agent.pids().length, 2)
  // The timeline the session had is kept; what the agent repeats while loading is not added to it.
  assert.deepEqual(shown((await state(sessionId)).messages), [
    { user: 'say:one' }, { assistant: 'one' },
    { system: 'Session is resting. Send a message to wake it up.' },
    { user: 'say:two' }, { assistant: 'two' },
  ])

  assert.equal(await call('claude.restSession', { sessionId }), true)
  assert.equal(await call('claude.wakeSession', { sessionId }), true)
  assert.equal(await call('claude.isResting', { sessionId }), false)
})

test('a reloaded session gets a new process that loads the same conversation', async () => {
  const agent = fake({ FAKE_ACP_SLOW_EXIT: '300' })
  const sessionId = await started(agent)
  await turn(sessionId, 'say:kept')
  const { sdkSessionId } = (await state(sessionId)).meta
  const [firstProcess] = agent.pids()

  assert.deepEqual(await call('claude.reloadSession', { sessionId }), { ok: true, sessionId, sdkSessionId })
  const [, secondProcess] = agent.pids()
  assert.ok(secondProcess && secondProcess !== firstProcess)
  // Two processes never have the conversation at once: the new one is spoken to after the old one went.
  const log = agent.entries()
  const gone = log.findIndex((entry) => entry.pid === firstProcess && entry.exit)
  const spokenTo = log.findIndex((entry) => entry.pid === secondProcess)
  assert.ok(gone !== -1 && gone < spokenTo, JSON.stringify(log.map((entry) => [entry.pid, entry.frame?.method ?? 'exit'])))

  const { end } = await turn(sessionId, 'say:still here')
  assert.equal(end.sdkSessionId, sdkSessionId)
  assert.deepEqual(shown((await state(sessionId)).messages).map((item) => Object.values(item)[0]), ['say:kept', 'kept', 'say:still here', 'still here'])
})

test('a stopped agent that runs under a launcher of its own goes with it, before its conversation is opened again', { skip: process.platform === 'win32' }, async () => {
  // Installed agents are often a launcher that runs the program as its child. This launcher stays
  // until the program ends, and the program takes its time to go when it is told to.
  const agent = fake({ FAKE_ACP_SLOW_EXIT: '1200' })
  const launcher = join(agent.dir, 'launcher.sh')
  writeFileSync(launcher, '#!/bin/sh\n"$FAKE_NODE" "$FAKE_AGENT"\nstatus=$?\nexit $status\n', { mode: 0o755 })
  agents.__setAgentLauncherForTests(agent.id, { command: launcher, args: [], env: { ...agent.launcher.env, FAKE_NODE: process.execPath, FAKE_AGENT: fakeAgentPath } })
  const first = await started(agent)
  await turn(first, 'say:kept')
  const { sdkSessionId } = (await state(first)).meta
  const [program] = agent.pids()

  assert.deepEqual(await call('claude.stopSession', { sessionId: first }), { ok: true, existed: true })
  const sessionId = randomUUID()
  const resumed = await call('claude.resumeSession', { sessionId, sdkSessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  assert.equal(resumed.found, true)
  const [, next] = agent.pids()
  // The program of the stopped session was gone before the next one was spoken to.
  const log = agent.entries()
  const gone = log.findIndex((entry) => entry.pid === program && entry.exit)
  const spokenTo = log.findIndex((entry) => entry.pid === next)
  assert.ok(gone !== -1 && gone < spokenTo, JSON.stringify(log.map((entry) => [entry.pid, entry.frame?.method ?? 'exit'])))
  assert.throws(() => process.kill(program, 0), { code: 'ESRCH' })

  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: true })
  await eventually(() => runtime.__sessionsForTests().leaving.size === 0, 'the stopped session lets go of its conversation')
  assert.throws(() => process.kill(next, 0), { code: 'ESRCH' })
})

test('an earlier conversation is continued in a new session with its timeline', async () => {
  const agent = fake()
  const first = await started(agent)
  await turn(first, 'tool:t1:look\nsay:found it')
  const { sdkSessionId } = (await state(first)).meta
  await call('claude.stopSession', { sessionId: first })

  const sessionId = randomUUID()
  const from = mark()
  const resumed = await call('claude.resumeSession', { sessionId, sdkSessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.sdkSessionId, sdkSessionId)
  assert.equal(resumed.stale, undefined)
  assert.equal(resumed.found, true)
  assert.equal(resumed.hasMore, false)
  assert.equal(resumed.itemCount, 3)
  assert.deepEqual(shown(resumed.items), [
    { user: 'tool:t1:look\nsay:found it' },
    { tool: 'execute', title: 'look', status: 'completed', result: 'ran look' },
    { assistant: 'found it' },
  ])
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:history'), [{ sessionId, items: resumed.items }])
  // Loading tells the timeline only once, as history: none of it is sent as if it happened now.
  assert.deepEqual(eventsOf(sessionId, from).map((item) => item.name).filter((name) => /message|stream|tool/.test(name)), [])
  // Every prompt is asked again unless the client says otherwise.
  assert.equal((await state(sessionId)).permissionMode, 'default')

  const { end } = await turn(sessionId, 'say:and on')
  assert.equal(end.sdkSessionId, sdkSessionId)
  assert.equal((await state(sessionId)).messages.length, 5)
})

test('a conversation the agent no longer has continues as a new one and says so to the client', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  const from = mark()
  const resumed = await call('claude.resumeSession', {
    sessionId, sdkSessionId: 'fake-0-404', options: { cwd: agent.cwd, agentPreset: agent.preset },
  })

  assert.equal(resumed.ok, true)
  assert.equal(resumed.stale, true)
  assert.equal(resumed.requestedSdkSessionId, 'fake-0-404')
  assert.notEqual(resumed.sdkSessionId, 'fake-0-404')
  assert.equal(resumed.items, undefined)
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:history'), [])
  assert.equal((await turn(sessionId, 'say:new one')).end.sdkSessionId, resumed.sdkSessionId)
})

test('an agent that cannot load conversations is not asked to', async () => {
  const agent = fake({ FAKE_ACP_NO_LOAD: '1' })
  const first = await started(agent)
  await turn(first, 'say:kept by the agent only')
  const { sdkSessionId } = (await state(first)).meta
  await call('claude.stopSession', { sessionId: first })

  const resumed = await call('claude.resumeSession', {
    sessionId: randomUUID(), sdkSessionId, options: { cwd: agent.cwd, agentPreset: agent.preset },
  })
  assert.equal(resumed.stale, true)
  assert.equal(agent.received('session/load').length, 0)
})

test('starting or resuming a session that is there does not disturb it', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:so far')
  const { sdkSessionId } = (await state(sessionId)).meta
  const options = { cwd: agent.cwd, agentPreset: agent.preset }

  assert.deepEqual(await call('claude.startSession', { sessionId, options }), { ok: true, sessionId, sdkSessionId, alreadyLive: true })
  const from = mark()
  const resumed = await call('claude.resumeSession', { sessionId, sdkSessionId, options: { ...options, permissionMode: 'bypassPermissions' } })
  assert.equal(resumed.alreadyLive, true)
  assert.deepEqual(shown(resumed.items), [{ user: 'say:so far' }, { assistant: 'so far' }])
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:history'), [{ sessionId, items: resumed.items }])
  assert.equal((await state(sessionId)).permissionMode, 'default')
  // A resume without options is the same session too: its folder is known.
  assert.equal((await call('claude.resumeSession', { sessionId, sdkSessionId })).alreadyLive, true)
  assert.equal(agent.pids().length, 1)
  assert.equal(agent.received('session/new').length, 1)

  // There is no earlier page: the agent hands over a conversation whole.
  assert.deepEqual(await call('claude.resumeSession', { sessionId, sdkSessionId, options: { historyBefore: 10 } }),
    { ok: true, sessionId, items: [], hasMore: false })
})

test('a client that opens its view gets the timeline again', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:shown again')
  const { sdkSessionId } = (await state(sessionId)).meta
  const from = mark()

  const view = await call('claude.clientResume', { sessionId, sdkSessionId })
  assert.deepEqual({ ...view, items: shown(view.items) }, {
    ok: true,
    found: true,
    itemCount: 2,
    items: [{ user: 'say:shown again' }, { assistant: 'shown again' }],
    hasMore: false,
    sessionId,
    sdkSessionId,
    existed: true,
    alreadyLive: false,
  })
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:history'), [{ sessionId, items: view.items }])
  assert.deepEqual(await call('claude.clientResume', { sessionId, sdkSessionId, options: { historyBefore: 1 } }),
    { ok: true, sessionId, items: [], hasMore: false, existed: true })
  assert.equal(agent.pids().length, 1)

  // Opened for a session that is not there, it continues the conversation like a resume.
  await call('claude.stopSession', { sessionId })
  const other = randomUUID()
  const again = await call('claude.clientResume', { sessionId: other, sdkSessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  assert.equal(again.sdkSessionId, sdkSessionId)
  assert.deepEqual(shown(again.items), [{ user: 'say:shown again' }, { assistant: 'shown again' }])
})

test('a session started again in another folder is a new session there', async () => {
  const agent = fake()
  const elsewhere = join(agent.dir, 'elsewhere')
  mkdirSync(elsewhere)
  const sessionId = await started(agent)
  await turn(sessionId, 'say:here')
  const before = (await state(sessionId)).meta.sdkSessionId

  const moved = await call('claude.startSession', { sessionId, options: { cwd: elsewhere, agentPreset: agent.preset } })
  assert.equal(moved.ok, true)
  assert.equal(moved.alreadyLive, undefined)
  assert.notEqual(moved.sdkSessionId, before)
  const current = await state(sessionId)
  assert.equal(current.meta.cwd, elsewhere)
  assert.deepEqual(current.messages, [])
})

test('a session whose start in another place fails keeps its original folder', async () => {
  const agent = fake()
  const sessionId = await started(agent, { permissionMode: 'acceptEdits' })
  await turn(sessionId, 'say:here')

  // The agent of the other folder is not signed in.
  const locked = fake({ FAKE_ACP_AUTH: '1' })
  const moved = await call('claude.startSession', { sessionId, options: { cwd: locked.cwd, agentPreset: agent.preset } })
  assert.equal(moved.code, 'sign_in_required')
  assert.equal(runtime.ownsSession(sessionId), true)

  // As after a stop, a message opens a new conversation in the folder it had, with the mode it had.
  agents.__setAgentLauncherForTests(agent.id, agent.launcher)
  const next = await turn(sessionId, 'say:still mine')
  assert.equal(next.end.result, 'still mine')
  const current = await state(sessionId)
  assert.equal(current.meta.cwd, agent.cwd)
  assert.equal(current.permissionMode, 'default')
})

test('a timeline too large for one history event keeps its newest part', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const rows = 24
  const { events } = await turn(sessionId, Array.from({ length: rows }, (_, index) => `big:b${index}:120000`).join('\n'))
  assert.equal(named(events, 'claude:tool-result').length, rows)

  const view = await call('claude.clientResume', { sessionId })
  const size = Buffer.byteLength(JSON.stringify(view.items))
  assert.ok(size <= HISTORY_PAGE_MAX_BYTES, `${size} bytes`)
  assert.equal(view.items[0].historyGap.id, 'hist-memory-gap')
  assert.ok(view.items[0].historyGap.sizeBytes > 0)
  assert.equal(view.items.at(-1).id, `b${rows - 1}`)
  assert.ok(view.items.length > rows / 2 && view.items.length < rows + 1)
  assert.equal(view.itemCount, view.items.length)

  // The state of the session is one reply, which a host passes on to a remote client only
  // below the same limit: it holds the same rows.
  assert.deepEqual((await state(sessionId)).messages, view.items)
})

test('the state of a session with more than a host passes on in one reply is still one reply', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const rows = 48
  const { events } = await turn(sessionId, Array.from({ length: rows }, (_, index) => `big:b${index}:120000`).join('\n'))
  const whole = named(events, 'claude:tool-result').reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0)
  assert.ok(whole > HISTORY_RESPONSE_MAX_BYTES, `${whole} bytes of results`)

  const current = await state(sessionId)
  const size = Buffer.byteLength(JSON.stringify(current))
  assert.ok(size < HISTORY_RESPONSE_MAX_BYTES, `a state of ${size} bytes`)
  assert.equal(current.messages[0].historyGap.id, 'hist-memory-gap')
  assert.equal(current.messages.at(-1).id, `b${rows - 1}`)
  assert.equal(current.active, true)
})

test('a session whose agent stopped between turns says so and continues with the next message', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:one')
  const { sdkSessionId } = (await state(sessionId)).meta
  const from = mark()

  process.kill(agent.pids()[0], 'SIGKILL')
  const stopped = await event(sessionId, 'claude:message', { from })
  assert.equal(stopped.message.role, 'system')
  assert.equal(stopped.message.content, 'Antigravity stopped. It starts again with the next message.')

  const { end } = await turn(sessionId, 'say:two')
  assert.equal(end.reason, 'completed')
  assert.equal(end.sdkSessionId, sdkSessionId)
  assert.equal(agent.received('session/load').length, 1)
})

test('a turn whose agent is lost ends with an error, and the next message loads the conversation', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:saved')
  const { sdkSessionId } = (await state(sessionId)).meta

  const lost = await turn(sessionId, 'say:half\ncrash')
  assert.deepEqual(lost.answer, { ok: true, accepted: true, queued: false })
  assert.deepEqual(lost.end, { reason: 'error' })
  assert.deepEqual(named(lost.events, 'claude:error'), [{ sessionId, error: 'Antigravity ended (code 3)' }])
  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages).slice(-2), [{ assistant: 'half' }, { system: 'Error: Antigravity ended (code 3)' }])
  assert.equal(current.isStreaming, false)
  assert.equal(current.meta.isStreaming, false)

  const next = await turn(sessionId, 'say:back')
  assert.equal(next.end.reason, 'completed')
  assert.equal(next.end.sdkSessionId, sdkSessionId)
  assert.equal(agent.pids().length, 2)
})

test('a conversation that cannot be loaded again continues in a new one and tells the user', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'say:one')
  const { sdkSessionId } = (await state(sessionId)).meta
  await call('claude.restSession', { sessionId })

  // The agent loses its sessions while the session rests.
  const emptied = fake()
  const { end } = await turn(sessionId, 'say:two')
  assert.equal(end.reason, 'completed')
  assert.notEqual(end.sdkSessionId, sdkSessionId)
  assert.equal(emptied.received('session/load').length, 1)
  assert.ok(shown((await state(sessionId)).messages)
    .some((item) => item.system === 'Antigravity could not load the earlier conversation and continues in a new one.'))
})
