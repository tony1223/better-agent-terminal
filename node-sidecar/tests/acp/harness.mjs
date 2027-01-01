// Shared by the agent session tests: the sidecar loaded into the test process, every event it
// sends, and a scripted agent (./fake-acp-agent.mjs) in place of the real programs.

import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const fakeAgentPath = join(here, 'fake-acp-agent.mjs')
export const root = mkdtempSync(join(tmpdir(), 'bat-acp-'))
// Before the sidecar is loaded: nothing of a test may reach the user's own data directory.
process.env.BAT_SIDECAR_DATA_DIR = join(root, 'data')

const sidecar = await import('../../src/server.mjs')
export const agents = await import('../../src/acp/agents.mjs')
export const runtime = await import('../../src/acp/acp-runtime.mjs')

// Keep the same two scripted peers even in a build with just one provider.
const peers = [
  { id: 'agy', name: 'Antigravity', command: 'agy', args: ['acp'] },
  { id: 'grok', name: 'Grok', command: 'grok', args: ['agent', 'stdio'] },
]
agents.__setCatalogForTests(peers.map(peer => ({
  ...peer,
  presets: [`${peer.id}-agent`, `${peer.id}-agent-worktree`],
  signIn: `${peer.id} login`,
  homeDirs: [],
})))

// No test starts a real agent: until a test puts the scripted one in its place, an agent is a
// program that is not there.
export function withoutAgent(id) {
  agents.__setAgentLauncherForTests(id, { command: join(root, 'no-agent-in-tests'), args: [] })
}
for (const agent of peers) withoutAgent(agent.id)

// How long a test waits for something the sidecar or the agent has to do. Generous: the test
// machines run many processes at once, and a wait that ends early is a false failure.
export const PATIENCE_MS = 60_000

let requestId = 0
// One call of a sidecar method, as the app makes it. An error answer is thrown.
export async function call(method, params) {
  const reply = await sidecar.dispatch({ jsonrpc: '2.0', id: ++requestId, method, params })
  if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
  return reply.result
}

const events = []
let wake = () => {}
const restoreEvents = sidecar.__setSendEventForTests((name, params) => {
  events.push({ name, params })
  wake()
})

// The position after the last event so far; events of a session from a position on.
export const mark = () => events.length
export const eventsOf = (sessionId, from = 0) => events.slice(from).filter((item) => item.params?.sessionId === sessionId)
export const named = (list, name) => list.filter((item) => item.name === name).map((item) => item.params)

// The parameters of the first event of a session with this name from `from` on; waits for it.
export async function event(sessionId, name, { from = 0, where = () => true } = {}) {
  const deadline = Date.now() + PATIENCE_MS
  for (;;) {
    const found = eventsOf(sessionId, from).find((item) => item.name === name && where(item.params))
    if (found) return found.params
    if (Date.now() >= deadline) {
      const seen = eventsOf(sessionId, from).map((item) => item.name).join(', ')
      throw new Error(`no ${name} event within ${PATIENCE_MS} ms; the session sent: ${seen || 'nothing'}`)
    }
    await new Promise((resolve) => {
      wake = resolve
      setTimeout(resolve, 50)
    })
  }
}

// Waits until `check` returns something truthy and returns it.
export async function eventually(check, what) {
  const deadline = Date.now() + PATIENCE_MS
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`not within ${PATIENCE_MS} ms: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

let cases = 0
// A scripted agent for one test, with its own folder to work in, session store and log of what
// it received. `env` sets the FAKE_ACP_* switches; `id` is the agent it stands in for.
export function fake(env = {}, id = 'agy') {
  const dir = join(root, `case-${++cases}`)
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const store = join(dir, 'store.json')
  const log = join(dir, 'received.jsonl')
  const launcher = { command: process.execPath, args: [fakeAgentPath], env: { FAKE_ACP_STORE: store, FAKE_ACP_LOG: log, ...env } }
  agents.__setAgentLauncherForTests(id, launcher)
  const entries = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
  return {
    id,
    dir,
    cwd,
    store,
    preset: `${id}-agent`,
    launcher,
    entries,
    // The frames with this method that the agent's processes received, oldest first.
    received: (method) => entries().filter((entry) => entry.frame?.method === method).map((entry) => ({ pid: entry.pid, ...entry.frame })),
    // The answers the agent's processes received to their own requests (permission prompts).
    answers: () => entries().filter((entry) => entry.frame && entry.frame.method === undefined).map((entry) => entry.frame.result),
    pids: () => [...new Set(entries().map((entry) => entry.pid))],
    exited: (pid) => entries().some((entry) => entry.pid === pid && entry.exit),
  }
}

// Starts a session of the scripted agent and returns its id.
export async function started(agent, options = {}) {
  const sessionId = randomUUID()
  const result = await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset, ...options } })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.sessionId, sessionId)
  return sessionId
}

// Sends one message and waits for the end of its turn: what the call answered, how the turn ended
// and the events of the session from the send on.
export async function turn(sessionId, prompt, extra = {}) {
  const from = mark()
  const answer = await call('claude.sendMessage', { sessionId, prompt, ...extra })
  const end = await event(sessionId, 'claude:turn-end', { from })
  return { answer, end: end.payload, events: eventsOf(sessionId, from) }
}

export const state = (sessionId) => call('claude.getSessionState', { sessionId })

// What a timeline shows, without the ids and times that differ from run to run.
export const shown = (messages) => messages.map((item) => (item.toolName
  ? { tool: item.toolName, title: item.title, status: item.status, ...(item.result === undefined ? {} : { result: item.result }) }
  : { [item.role]: item.content, ...(item.thinking ? { thinking: item.thinking } : {}) }))

// Ends every session and agent process of the test file and removes what the tests wrote.
export async function closeAll() {
  const { records, leaving } = runtime.__sessionsForTests()
  for (const sessionId of [...records.keys()]) await call('claude.stopSession', { sessionId })
  await Promise.all([...leaving.values()])
  for (const agent of peers) agents.__setAgentLauncherForTests(agent.id, null)
  agents.__setCatalogForTests(null)
  restoreEvents()
  rmSync(root, { recursive: true, force: true })
}
