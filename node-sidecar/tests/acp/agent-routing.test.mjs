import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  agents, call, closeAll, eventsOf, eventually, fake, root, runtime, started, state, turn,
} from './harness.mjs'
import { routed } from '../../src/acp/install.mjs'
import { handlers } from '../../src/lib/protocol.mjs'
import { ensureSession, sessionConfigs, sessions } from '../../src/lib/state.mjs'

after(closeAll)

test('sessions of the other agents are answered as before', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  const other = ensureSession(sessionId)
  other.options = { cwd: agent.cwd }
  other.messages = [{ id: 'm1', sessionId, role: 'user', content: 'for the other agent', timestamp: 1 }]

  const current = await state(sessionId)
  assert.deepEqual(current.messages.map((message) => message.content), ['for the other agent'])
  assert.equal(current.agent, undefined)
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(await call('acp:agents.controls', { sessionId }), null)
  assert.equal(await call('claude.setPermissionMode', { sessionId, mode: 'acceptEdits' }), true)
  assert.equal(other.permissionMode, 'acceptEdits')
  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: true })
  assert.equal(sessions.has(sessionId), false)
  assert.deepEqual(agent.entries(), [])
})

test('a call that is not for a session run here reaches the other handler at once and unchanged', async () => {
  const calls = []
  const theirs = Promise.resolve('theirs')
  const elsewhere = (params) => { calls.push(['elsewhere', params]); return theirs }
  const here = (params) => { calls.push(['here', params]); return 'ours' }
  const params = { sessionId: 'any' }

  // The other handler has been called when the call returns, and its own answer comes back.
  assert.equal(routed(here, elsewhere, () => false)(params), theirs)
  assert.deepEqual(calls, [['elsewhere', params]])

  // What is answered here is a promise, whatever the answer is made of.
  assert.equal(await routed(here, elsewhere, () => true)(params), 'ours')
  await assert.rejects(routed(() => { throw new Error('not here') }, elsewhere, () => true)(params), /not here/)

  // A decision that has to wait decides the same way afterwards.
  assert.equal(await routed(here, elsewhere, async () => false)(params), 'theirs')
  assert.equal(await routed(here, elsewhere, async () => true)(params), 'ours')
  assert.deepEqual(calls.map(([side]) => side), ['elsewhere', 'here', 'elsewhere', 'here'])
})

test('a session id belongs to the agent it was last started with', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  ensureSession(sessionId).options = { cwd: agent.cwd }

  // Started with a preset of these agents, the session leaves the other agents' sessions ...
  const taken = await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  assert.equal(taken.ok, true)
  assert.equal(sessions.has(sessionId), false)
  assert.equal(runtime.ownsSession(sessionId), true)
  assert.equal((await turn(sessionId, 'say:here now')).end.result, 'here now')

  // ... and started with another agent's preset it leaves these, with its process.
  const given = await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: 'claude-code' } })
  assert.equal(given.ok, true)
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(sessions.has(sessionId), true)
  assert.equal((await state(sessionId)).agent, undefined)
  await eventually(() => agent.exited(agent.pids()[0]), 'the process of the session that left ends')
  await call('claude.stopSession', { sessionId })

  // A conversation continued with a preset of these agents is theirs as well.
  ensureSession(sessionId).options = { cwd: agent.cwd }
  const resumed = await call('claude.resumeSession', {
    sessionId, sdkSessionId: taken.sdkSessionId, options: { cwd: agent.cwd, agentPreset: agent.preset },
  })
  assert.equal(resumed.sdkSessionId, taken.sdkSessionId)
  assert.equal(sessions.has(sessionId), false)
  assert.equal(runtime.ownsSession(sessionId), true)
})

test('a stop that comes while a start waits for the other agents to let go is the stop of that start', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  // The sidecar answers the lines of one read in the same turn of the event loop: here the start
  // of a terminal and its stop, as when the terminal is closed right after it was opened.
  const starting = call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  const stopping = call('claude.stopSession', { sessionId })
  const [start, stop] = await Promise.all([starting, stopping])

  // The start began here, so the stop ended it: its process is gone (the start answers only
  // after the process ended) and no session is left running.
  assert.deepEqual([start.ok, start.code], [false, 'agent_failed'], JSON.stringify(start))
  assert.deepEqual(stop, { ok: true, existed: true })
  assert.equal(runtime.__sessionsForTests().records.has(sessionId), false)
  assert.equal(await state(sessionId), null)

  // The terminal can still be started again.
  assert.equal((await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })).ok, true)
  assert.equal((await turn(sessionId, 'say:after the stop')).end.result, 'after the stop')
})

test('what these agents do not have is answered as not available', async () => {
  const agent = fake()
  const sessionId = await started(agent)

  assert.deepEqual(await call('claude.stopTask', { sessionId, taskId: 't' }), { ok: false, error: 'no active query for session' })
  assert.equal(await call('claude.resolveAskUser', { sessionId, toolUseId: 't', answers: {} }), false)
  assert.equal(await call('claude.setAutoContinue', { sessionId, enabled: true }), false)
  assert.equal(await call('claude.getAutoContinue', { sessionId }), null)
  assert.equal(await call('claude.setCodexSandboxMode', { sessionId, mode: 'read-only' }), false)
  assert.equal(await call('claude.setCodexApprovalPolicy', { sessionId, policy: 'never' }), false)
  assert.deepEqual(await call('claude.getSupportedAgents', { sessionId }), [])
  assert.equal(await call('claude.getAccountInfo', { sessionId }), null)
  await assert.rejects(call('claude.setFastMode', { sessionId, enabled: true }), { message: 'Fast mode is not available for this agent.' })
  assert.equal((await turn(sessionId, 'say:still fine')).end.result, 'still fine')
})

test('the earlier conversations of a folder are listed by the agent', async () => {
  const agent = fake()
  const elsewhere = join(agent.dir, 'elsewhere')
  mkdirSync(elsewhere)
  const first = await started(agent)
  await turn(first, 'the first question')
  const second = await started(agent)
  await turn(second, 'another question')
  const third = await started(agent, { cwd: elsewhere })
  await turn(third, 'asked elsewhere')
  const ids = await Promise.all([first, second].map(async (sessionId) => (await state(sessionId)).meta.sdkSessionId))

  const timestamp = Date.parse('2026-01-02T03:04:05Z')
  assert.deepEqual(await call('acp:agents.sessions', { cwd: agent.cwd, id: 'agy' }), [
    { sdkSessionId: ids[0], timestamp, preview: 'the first question', messageCount: 0 },
    { sdkSessionId: ids[1], timestamp, preview: 'another question', messageCount: 0 },
  ])
  assert.deepEqual((await call('acp:agents.sessions', { cwd: elsewhere, id: 'agy' })).map((item) => item.preview), ['asked elsewhere'])
  assert.deepEqual(await call('acp:agents.sessions', { cwd: join(agent.dir, 'not-here'), id: 'agy' }), [])
  assert.deepEqual(await call('acp:agents.sessions', { cwd: '', id: 'agy' }), [])
  // An agent that is not installed has nothing to list.
  assert.deepEqual(await call('acp:agents.sessions', { cwd: agent.cwd, id: 'grok' }), [])
  // Listing takes a process of its own and leaves the sessions' processes alone.
  await eventually(() => agent.pids().length === 5 && agent.pids().slice(3).every((pid) => agent.exited(pid)), 'the listing processes end')
  assert.equal((await turn(first, 'say:still here')).end.result, 'still here')
})

test('on Windows a program is a file with an extension of PATHEXT, not the file of the same name without one', () => {
  const dir = join(root, 'programs-of-windows')
  mkdirSync(dir, { recursive: true })
  // What npm installs for a program: a shell script for Git Bash, the .cmd and a PowerShell script.
  for (const name of ['agy', 'agy.cmd', 'agy.ps1', 'gemini', 'gemini.cmd', 'gemini.exe']) writeFileSync(join(dir, name), '', { mode: 0o644 })
  const env = { PATH: dir, PATHEXT: '.com;.exe;.bat;.cmd' }
  const find = (command, platform = 'win32') => agents.findProgram(command, [], env, platform)
  assert.equal(find('agy'), join(dir, 'agy.cmd'))
  assert.equal(find(join(dir, 'agy')), join(dir, 'agy.cmd'))
  assert.equal(find('gemini'), join(dir, 'gemini.exe')) // the extensions are tried in their order
  // A name that already ends in one of them is taken as it is.
  assert.equal(find('agy.cmd'), join(dir, 'agy.cmd'))
  assert.equal(find(join(dir, 'gemini.cmd')), join(dir, 'gemini.cmd'))
  assert.equal(find('agy.ps1'), null)

  // Elsewhere nothing is added to the name, and the file must be one that may be run.
  if (process.platform !== 'win32') {
    assert.equal(find('agy', 'linux'), null)
    chmodSync(join(dir, 'agy'), 0o755)
    assert.equal(find('agy', 'linux'), join(dir, 'agy'))
  }
})

test('the sidecar exposes fixed providers and no configurable program, environment or login', async () => {
  const methods = [...handlers.keys()].filter(method => method.startsWith('acp:')).sort()
  assert.deepEqual(methods, ['acp:agents.controls', 'acp:agents.list', 'acp:agents.sessions', 'acp:agents.setControl'])
  fake({}, 'agy')
  const listed = await call('acp:agents.list')
  assert.deepEqual(listed, [
    { id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'], available: true, signIn: 'agy login' },
    { id: 'grok', name: 'Grok', presets: ['grok-agent', 'grok-agent-worktree'], available: false, signIn: 'grok login' },
  ])
})

test('a worktree preset uses the host-created directory and refuses to fall back to the checkout', async () => {
  const agent = fake()
  const options = { cwd: agent.cwd, agentPreset: 'agy-agent-worktree', useWorktree: true }
  const worktreePath = join(agent.dir, 'worktree')
  for (const requested of [options, { ...options, worktreePath }]) {
    const result = await call('claude.startSession', { sessionId: randomUUID(), options: requested })
    assert.equal(result.code, 'folder_not_found')
    assert.deepEqual(agent.entries(), [])
  }

  mkdirSync(worktreePath)
  const sessionId = await started(agent, { ...options, worktreePath })
  assert.equal(agent.received('session/new')[0].params.cwd, worktreePath)
  assert.equal((await state(sessionId)).meta.cwd, worktreePath)
  assert.equal(await call('claude.cleanupWorktree', { sessionId }), false)
})

test('a same-read switch back to Claude supersedes a pending ACP start', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  const acp = call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  const claude = call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: 'claude-code' } })
  assert.equal((await claude).ok, true)
  assert.equal((await acp).ok, false)
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(sessions.get(sessionId).agentPreset, 'claude-code')
  await call('claude.stopSession', { sessionId })
})

test('an unsuccessful provider switch cannot route a prompt back to a previous Claude config', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  const start = agentPreset => call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset } })
  await start('claude-code')
  assert.ok(sessionConfigs.has(sessionId))
  assert.equal((await start('grok-agent')).code, 'agent_not_found')
  assert.equal(sessions.has(sessionId), false)
  assert.equal(sessionConfigs.has(sessionId), false)
})
