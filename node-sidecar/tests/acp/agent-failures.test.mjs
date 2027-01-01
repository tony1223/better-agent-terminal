// What a client is told when an agent that runs in its own program cannot start, cannot continue
// or fails in a turn, and that the session is usable afterwards.

import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { agents, call, closeAll, event, eventsOf, eventually, fake, mark, named, runtime, shown, started, state, turn, withoutAgent } from './harness.mjs'

after(closeAll)

const start = (agent, options = {}) => {
  const sessionId = randomUUID()
  return call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset, ...options } })
    .then((result) => ({ sessionId, result }))
}

// A session that did not start is not there: nothing answers for it, and its id is free.
async function assertNotStarted(sessionId) {
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(await call('acp:agents.controls', { sessionId }), null)
}

test('a program that is not installed is named', async () => {
  const agent = fake()
  const missing = join(agent.dir, 'no-such-program')
  agents.__setAgentLauncherForTests('agy', { command: missing, args: [] })

  const { sessionId, result } = await start(agent)
  assert.deepEqual(result, {
    ok: false,
    error: `Antigravity is not installed on this machine: the program "${missing}" was not found.`,
    code: 'agent_not_found',
  })
  await assertNotStarted(sessionId)
  const listed = (await call('acp:agents.list')).find((item) => item.id === 'agy')
  assert.equal(listed.available, false)
})

test('a folder that is not on this machine is named', async () => {
  const agent = fake()
  const cwd = join(agent.dir, 'not-here')
  const { sessionId, result } = await start(agent, { cwd })

  assert.deepEqual(result, { ok: false, error: `The folder of this session is not on this machine: ${cwd}`, code: 'folder_not_found' })
  await assertNotStarted(sessionId)
  assert.deepEqual(agent.entries(), [])
})

test('an agent that is not signed in says how to sign in', async () => {
  for (const [id, name, signIn] of [['agy', 'Antigravity', 'agy login'], ['grok', 'Grok', 'grok login']]) {
    const agent = fake({ FAKE_ACP_AUTH: '1' }, id)
    const { sessionId, result } = await start(agent)
    assert.deepEqual(result, {
      ok: false,
      error: `${name} is not signed in on this machine. Run "${signIn}" in a terminal and retry.`,
      code: 'sign_in_required',
      signIn,
      detail: 'Authentication required',
    })
    await assertNotStarted(sessionId)
    await eventually(() => agent.exited(agent.pids()[0]), 'the process of the session that did not start ends')
  }
})

test('an agent that speaks another version of the protocol is refused', async () => {
  const agent = fake({ FAKE_ACP_PROTOCOL: '2' })
  const { sessionId, result } = await start(agent)

  assert.deepEqual(result, { ok: false, error: 'Antigravity speaks version 2 of the agent protocol; version 1 is needed.', code: 'agent_failed' })
  await assertNotStarted(sessionId)
  assert.equal(agent.received('session/new').length, 0)
})

test('a program that ends instead of answering is reported with what it wrote', async () => {
  const agent = fake()
  agents.__setAgentLauncherForTests('agy', {
    command: process.execPath,
    args: ['-e', "require('fs').writeSync(2, 'license check failed\\n'); process.exit(7)"],
  })
  const { sessionId, result } = await start(agent)

  assert.deepEqual(result, { ok: false, error: 'Antigravity ended (code 7): license check failed', code: 'agent_failed' })
  await assertNotStarted(sessionId)
})

test('a process that cannot be created fails the start and nothing else', async () => {
  const agent = fake()
  // An argument longer than the system takes: the process is refused before it exists.
  agents.__setAgentLauncherForTests('agy', { command: process.execPath, args: ['x'.repeat(3_000_000)] })
  const { sessionId, result } = await start(agent)

  assert.deepEqual([result.ok, result.code], [false, 'agent_failed'])
  assert.match(result.error, /^Antigravity could not be started: spawn /)
  await assertNotStarted(sessionId)

  agents.__setAgentLauncherForTests('agy', agent.launcher)
  const next = await start(agent)
  assert.equal(next.result.ok, true)
  assert.equal((await turn(next.sessionId, 'say:started')).end.result, 'started')
})

test('an agent that does not answer is given up on and ended', async () => {
  const agent = fake({ FAKE_ACP_SLOW_START: '600000' })
  const restore = runtime.__setAcpTimeoutsForTests({ initialize: 300 })
  try {
    const { sessionId, result } = await start(agent)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'agent_failed')
    assert.match(result.error, /^Antigravity: no answer to initialize within \d+ s$/)
    await assertNotStarted(sessionId)
  } finally {
    restore()
  }
  await eventually(() => agent.exited(agent.pids()[0]), 'the process that did not answer ends')
})

test('lines of an agent that are not protocol frames are passed over', async () => {
  const agent = fake({ FAKE_ACP_NOISE: '1' })
  const sessionId = await started(agent)
  assert.equal((await turn(sessionId, 'say:clear')).end.result, 'clear')
})

test('a session is started on the model that was asked for, or not at all', async () => {
  const agent = fake()
  const small = await start(agent, { model: 'fake-small' })
  assert.equal(small.result.ok, true)
  assert.equal((await state(small.sessionId)).model, 'fake-small')
  assert.deepEqual(agent.received('session/set_model').map((frame) => frame.params),
    [{ sessionId: small.result.sdkSessionId, modelId: 'fake-small' }])

  // The model the agent starts on needs no change.
  const large = await start(agent, { model: 'fake-large' })
  assert.equal(large.result.ok, true)
  assert.equal(agent.received('session/set_model').length, 1)

  const other = await start(agent, { model: 'fake-huge' })
  assert.deepEqual(other.result, {
    ok: false,
    error: 'Antigravity does not offer model "fake-huge". Offered: fake-large, fake-small',
    code: 'model_not_offered',
  })
  await assertNotStarted(other.sessionId)
  assert.equal(agent.received('session/set_model').length, 1)
  await eventually(() => agent.pids().length === 3 && agent.exited(agent.pids()[2]), 'the process of the session that did not start ends')
})

test('a turn the agent fails is shown as an error and the session goes on', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const failed = await turn(sessionId, 'say:partly\nerror:the model is overloaded')

  assert.deepEqual(failed.answer, { ok: true, accepted: true, queued: false })
  assert.deepEqual(failed.end, { reason: 'error' })
  assert.deepEqual(named(failed.events, 'claude:error'), [{ sessionId, error: 'Antigravity: the model is overloaded' }])
  assert.equal(named(failed.events, 'claude:result').length, 0)
  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages).slice(-2), [{ assistant: 'partly' }, { system: 'Error: Antigravity: the model is overloaded' }])
  assert.equal(current.isStreaming, false)
  assert.equal(current.meta.isStreaming, false)

  assert.equal((await turn(sessionId, 'say:better')).end.result, 'better')
  assert.equal(agent.pids().length, 1)
})

test('an agent that loses its sign-in during a session says how to sign in', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const failed = await turn(sessionId, 'error:Authentication required')

  assert.deepEqual(named(failed.events, 'claude:error'), [{
    sessionId,
    error: 'Antigravity is not signed in on this machine. Run "agy login" in a terminal and retry.',
  }])
})

test('an error that only mentions an account, a sign-in page or a credential keeps the agent\'s words', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  for (const words of [
    'Your organization is not authorized to use model X',
    'quota exceeded; see https://x/login for billing',
    'git credential helper crashed',
  ]) {
    const failed = await turn(sessionId, `error:${words}`)
    assert.deepEqual(named(failed.events, 'claude:error'), [{ sessionId, error: `Antigravity: ${words}` }])
    assert.deepEqual(shown((await state(sessionId)).messages).at(-1), { system: `Error: Antigravity: ${words}` })
  }
  assert.equal((await turn(sessionId, 'say:still here')).end.result, 'still here')
})

test('a start that fails with words about a credential keeps them', async () => {
  const agent = fake()
  agents.__setAgentLauncherForTests('agy', {
    command: process.execPath,
    args: ['-e', "require('fs').writeSync(2, 'git credential helper crashed\\n'); process.exit(7)"],
  })
  const { sessionId, result } = await start(agent)

  assert.deepEqual(result, { ok: false, error: 'Antigravity ended (code 7): git credential helper crashed', code: 'agent_failed' })
  await assertNotStarted(sessionId)
})

test('a missing program ends the turn before submitting a prompt', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await call('claude.restSession', { sessionId })
  withoutAgent(agent.id)

  const { answer, end } = await turn(sessionId, 'never sent')
  assert.equal(answer.code, 'agent_not_found')
  assert.deepEqual(end, { reason: 'error' })
  assert.equal(agent.received('session/prompt').length, 0)
})

test('a failed load ends the turn before submitting a prompt', async () => {
  const sessionId = await started(fake())
  await call('claude.restSession', { sessionId })
  const locked = fake({ FAKE_ACP_AUTH: '1' })
  const loadFailure = await turn(sessionId, 'still not sent')
  assert.equal(loadFailure.answer.code, 'sign_in_required')
  assert.deepEqual(loadFailure.end, { reason: 'error' })
  assert.equal(locked.received('session/load').length, 1)
  assert.equal(locked.received('session/prompt').length, 0)
})

test('pictures for an agent that takes none are refused before anything is sent', async () => {
  const agent = fake({ FAKE_ACP_NO_IMAGES: '1' })
  const sessionId = await started(agent)
  assert.equal((await call('acp:agents.controls', { sessionId })).images, false)

  const from = mark()
  const answer = await call('claude.sendMessage', { sessionId, prompt: 'look', images: ['data:image/png;base64,AAAA'] })
  assert.deepEqual(answer, { ok: false, error: 'Antigravity does not take images.', code: 'agent_failed' })
  assert.deepEqual((await event(sessionId, 'claude:turn-end', { from })).payload, { reason: 'error' })
  assert.equal(agent.received('session/prompt').length, 0)
  assert.equal((await turn(sessionId, 'say:words only')).end.result, 'words only')
})

test('a session whose folder went away says so when a message needs the agent again', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await call('claude.restSession', { sessionId })
  rmSync(agent.cwd, { recursive: true })

  const from = mark()
  const answer = await call('claude.sendMessage', { sessionId, prompt: 'say:anyone there' })
  assert.deepEqual(answer, { ok: false, error: `The folder of this session is not on this machine: ${agent.cwd}`, code: 'folder_not_found' })
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:turn-end').map((item) => item.payload), [{ reason: 'error' }])
  const current = await state(sessionId)
  assert.equal(current.isStreaming, false)
  assert.equal(current.meta.runtimeStatus, null)
})
