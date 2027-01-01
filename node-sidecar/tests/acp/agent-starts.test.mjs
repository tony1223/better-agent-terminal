// Starts of one session that arrive while another start of it is still on its way, as when two
// clients of the same host open the session at once: each is answered as if it had come after the
// one before it had finished. The scripted agent holds chosen requests until the test lets them go.

import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'

import { PATIENCE_MS, call, closeAll, eventually, fake, runtime, shown, started, state, turn } from './harness.mjs'
import { sessions } from '../../src/lib/state.mjs'

after(closeAll)

// The other end of the scripted agent's held requests (FAKE_ACP_HOLD). Nothing held is let go
// until the test lets that request go, or until go() or fail(); from then on every held request,
// and every later one, gets that word.
async function openGate(t) {
  const requests = [] // { method, pid, go(), answer(word) }, in the order they arrived
  const waiters = []
  const sockets = new Set()
  let word = null
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    createInterface({ input: socket }).on('error', () => {}).on('line', (line) => {
      const { hold, pid, method } = JSON.parse(line)
      let answered = false
      const request = {
        method,
        pid,
        answer(given) {
          if (answered) return
          answered = true
          if (!socket.destroyed) socket.write(JSON.stringify({ hold, ...given }) + '\n')
        },
        go: () => request.answer({}),
      }
      requests.push(request)
      if (word) request.answer(word)
      for (const waiter of waiters.splice(0)) waiter()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const answerAll = (given) => {
    word = given
    for (const request of requests) request.answer(given)
  }
  const gate = {
    env: { FAKE_ACP_GATE: String(server.address().port) },
    // The nth request with this method that the agent's processes held; waits for it.
    async reached(method, nth = 1) {
      const deadline = Date.now() + PATIENCE_MS
      for (;;) {
        const found = requests.filter((request) => request.method === method)[nth - 1]
        if (found) return found
        const left = deadline - Date.now()
        if (left <= 0) throw new Error(`the agent held no request number ${nth} of ${method} within ${PATIENCE_MS} ms`)
        await new Promise((resolve) => {
          waiters.push(resolve)
          setTimeout(resolve, left).unref()
        })
      }
    },
    go: () => answerAll({}),
    fail: (message) => answerAll({ fail: message }),
  }
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise((resolve) => server.close(resolve))
  })
  return gate
}

const startCall = (sessionId, options) => call('claude.startSession', { sessionId, options })
const pending = () => runtime.__sessionsForTests().starting
// What a start answers when its session was stopped before it began.
const STOPPED = { ok: false, error: 'The session was stopped while it started.', code: 'agent_failed' }

// No session runs, and no process of the agent is left.
async function assertNothingRuns(agent, sessionId) {
  assert.equal(runtime.__sessionsForTests().records.has(sessionId), false)
  assert.equal(await state(sessionId), null)
  await eventually(() => agent.pids().every((pid) => agent.exited(pid)), 'every process of the agent ends')
}

test('a second start while the first one fails at the model choice fails the same way', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset, model: 'fake-huge' }

  const first = startCall(sessionId, options)
  await gate.reached('session/new')
  const second = startCall(sessionId, options)
  gate.go()
  const [one, two] = await Promise.all([first, second])

  assert.deepEqual([one.ok, one.code], [false, 'model_not_offered'], JSON.stringify(one))
  // Not "already live": the session the second client would look at never came to run.
  assert.deepEqual(two, one)
  assert.equal(runtime.ownsSession(sessionId), false)
  await assertNothingRuns(agent, sessionId)
  assert.equal(pending().size, 0)
})

test('a third start that comes while the second one runs waits for the second one', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset, model: 'fake-huge' }

  const first = startCall(sessionId, options)
  const held = await gate.reached('session/new')
  const second = startCall(sessionId, options)
  held.go()
  // The first start has failed; the second one starts its own process.
  await gate.reached('session/new', 2)
  const third = startCall(sessionId, options)
  gate.go()
  const answers = await Promise.all([first, second, third])

  assert.deepEqual(answers.map((answer) => [answer.ok, answer.code]), Array(3).fill([false, 'model_not_offered']), JSON.stringify(answers))
  assert.equal(agent.pids().length, 3)
  await assertNothingRuns(agent, sessionId)
  assert.equal(pending().size, 0)
})

test('a second start while the first one waits for its model to change gets the answer of its own start', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/set_model', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset, model: 'fake-small' }

  const first = startCall(sessionId, options)
  await gate.reached('session/set_model')
  const second = startCall(sessionId, options)
  gate.fail('the model could not be changed')
  const [one, two] = await Promise.all([first, second])

  assert.deepEqual(one, { ok: false, error: 'Antigravity: the model could not be changed', code: 'agent_failed' })
  assert.deepEqual(two, one)
  assert.equal(runtime.ownsSession(sessionId), false)
  await assertNothingRuns(agent, sessionId)
  assert.equal(pending().size, 0)
})

test('a start and a resume of the same conversation at once load it once and both answer with it', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/load', ...gate.env })
  const earlier = await started(agent)
  await turn(earlier, 'say:kept')
  const { sdkSessionId } = (await state(earlier)).meta
  await call('claude.stopSession', { sessionId: earlier })
  const before = new Set(agent.pids())

  const sessionId = randomUUID()
  const first = startCall(sessionId, { cwd: agent.cwd, agentPreset: agent.preset, sdkSessionId })
  await gate.reached('session/load')
  const second = call('claude.resumeSession', { sessionId, sdkSessionId })
  gate.go()
  const [one, two] = await Promise.all([first, second])

  // The first client is not told that its start failed, and the conversation is not loaded twice.
  assert.equal(one.ok, true, JSON.stringify(one))
  assert.equal(one.sdkSessionId, sdkSessionId)
  assert.deepEqual(shown(one.items), [{ user: 'say:kept' }, { assistant: 'kept' }])
  assert.equal(two.ok, true, JSON.stringify(two))
  assert.equal(two.alreadyLive, true)
  assert.equal(two.sdkSessionId, sdkSessionId)
  assert.deepEqual(two.items, one.items)
  assert.equal(agent.pids().filter((pid) => !before.has(pid)).length, 1)
  assert.equal(agent.received('session/load').length, 1)
  assert.equal((await turn(sessionId, 'say:after both')).end.result, 'after both')
  assert.equal(pending().size, 0)
})

test('a start in another folder while the first start is on its way replaces the session after it started', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const elsewhere = join(agent.dir, 'elsewhere')
  mkdirSync(elsewhere)
  const sessionId = randomUUID()

  const first = startCall(sessionId, { cwd: agent.cwd, agentPreset: agent.preset })
  const held = await gate.reached('session/new')
  const second = startCall(sessionId, { cwd: elsewhere, agentPreset: agent.preset })
  gate.go()
  const [one, two] = await Promise.all([first, second])

  // As when the second start comes after the first one finished: both started, the second one is
  // the session now.
  assert.equal(one.ok, true, JSON.stringify(one))
  assert.equal(two.ok, true, JSON.stringify(two))
  assert.equal(two.alreadyLive, undefined)
  assert.notEqual(two.sdkSessionId, one.sdkSessionId)
  assert.equal((await state(sessionId)).meta.cwd, elsewhere)
  await eventually(() => agent.exited(held.pid), 'the process of the replaced session ends')
  assert.equal(agent.pids().length, 2)
  assert.equal(pending().size, 0)
})

test('a stop while a start is on its way answers at once and ends that start', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset }

  const first = startCall(sessionId, options)
  await gate.reached('session/new')
  let stopped = null
  call('claude.stopSession', { sessionId }).then((answer) => { stopped = answer })
  // The agent still holds the start: the stop does not wait for it.
  assert.deepEqual(await eventually(() => stopped, 'the stop is answered while the agent holds the start'), { ok: true, existed: true })
  const one = await first
  assert.deepEqual([one.ok, one.code], [false, 'agent_failed'], JSON.stringify(one))
  await assertNothingRuns(agent, sessionId)
  assert.equal(pending().size, 0)

  gate.go()
  assert.equal((await startCall(sessionId, options)).ok, true)
  assert.equal(pending().size, 0)
})

test('a stop also ends the starts that wait behind another start of the session', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset }

  const first = startCall(sessionId, options)
  await gate.reached('session/new')
  const second = startCall(sessionId, options)
  // Both starts came before the stop: the session ends stopped.
  const stopping = call('claude.stopSession', { sessionId })
  gate.go()
  const [one, two, stopped] = await Promise.all([first, second, stopping])

  assert.deepEqual(stopped, { ok: true, existed: true })
  assert.deepEqual([one.ok, one.code], [false, 'agent_failed'], JSON.stringify(one))
  assert.deepEqual(two, STOPPED)
  assert.equal(agent.pids().length, 1)
  await assertNothingRuns(agent, sessionId)
  assert.equal(pending().size, 0)
})

test('a session handed to another kind of agent is not started again by a start that waited', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset }

  const first = startCall(sessionId, options)
  await gate.reached('session/new')
  const second = startCall(sessionId, options)
  const handed = startCall(sessionId, { cwd: agent.cwd, agentPreset: 'claude-code' })
  gate.go()
  const [one, two, given] = await Promise.all([first, second, handed])

  assert.equal(given.ok, true, JSON.stringify(given))
  assert.deepEqual([one.ok, one.code], [false, 'agent_failed'], JSON.stringify(one))
  assert.deepEqual(two, STOPPED)
  // The session is the other agent's alone: nothing of it runs here.
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(sessions.has(sessionId), true)
  assert.equal((await state(sessionId)).agent, undefined)
  assert.equal(agent.pids().length, 1)
  await eventually(() => agent.exited(agent.pids()[0]), 'the process of the first start ends')
  assert.equal(pending().size, 0)
  await call('claude.stopSession', { sessionId })
})

test('a start that comes after a stop runs, even while the start the stop ended is still on its way', async (t) => {
  const gate = await openGate(t)
  const agent = fake({ FAKE_ACP_HOLD: 'session/new', ...gate.env })
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: agent.preset }

  const first = startCall(sessionId, options)
  await gate.reached('session/new')
  // In one turn, as the lines of one read: the stop, then a new start that has to wait for the
  // first start to finish.
  const stopping = call('claude.stopSession', { sessionId })
  const second = startCall(sessionId, options)
  assert.equal(pending().has(sessionId), true)
  gate.go()
  const [one, two, stopped] = await Promise.all([first, second, stopping])

  assert.deepEqual(stopped, { ok: true, existed: true })
  assert.deepEqual([one.ok, one.code], [false, 'agent_failed'], JSON.stringify(one))
  assert.equal(two.ok, true, JSON.stringify(two))
  assert.equal(two.alreadyLive, undefined)
  assert.equal(agent.pids().length, 2)
  assert.equal((await turn(sessionId, 'say:after the stop')).end.result, 'after the stop')
  assert.equal(pending().size, 0)
})
