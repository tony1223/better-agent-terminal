#!/usr/bin/env node
// A scripted Agent Client Protocol agent for tests. It speaks ACP v1 over stdio and never
// reaches a model: each line of a prompt is one instruction.
//
//   say:TEXT            an answer, streamed in three chunks
//   think:TEXT          a thought chunk
//   tool:ID:TITLE       a tool call that runs and completes
//   fail:ID:TITLE       a tool call that fails
//   diff:ID:PATH        an edit tool call whose content is a diff
//   ask:ID:TITLE        ask for permission to edit, then run or refuse the tool by the answer
//   askallow:ID:TITLE   the same, but the only option offered is to allow once
//   askrun:ID:TITLE     the same as ask, for a command instead of an edit
//   askbare:ID:TITLE    the same as ask, without reporting the tool call first
//   plan:A|B            a plan with these entries
//   commands            publish two commands
//   mode:ID             announce a mode change
//   usage               report token usage
//   big:ID:COUNT        a tool call whose output is COUNT characters long
//   config:ID=VALUE     announce that a configuration option changed (FAKE_ACP_CONFIG)
//   wait                stay in the turn until it is cancelled
//   stubborn            stay in the turn and ignore the cancellation
//   stop:REASON         end the turn with this stop reason
//   error:MESSAGE       fail the prompt request
//   crash               exit in the middle of the turn
// A prompt without instructions is answered with "You said: PROMPT".
//
// Environment: FAKE_ACP_STORE (JSON file that keeps sessions between processes),
// FAKE_ACP_LOG (JSON lines: { pid, frame } for every frame received and { pid, exit } when the
// process ends), FAKE_ACP_AUTH (1 = sessions need authenticate first), FAKE_ACP_NO_LOAD (1 = no
// loadSession), FAKE_ACP_NOISE (1 = also write lines that are not protocol frames),
// FAKE_ACP_SLOW_START (milliseconds before initialize answers), FAKE_ACP_SLOW_EXIT (milliseconds
// the process stays after it was told to end), FAKE_ACP_PROTOCOL (the protocol version it claims,
// 1 by default), FAKE_ACP_CONFIG (1 = sessions offer configuration options instead of the model
// and mode lists), FAKE_ACP_NO_IMAGES (1 = prompts may not carry images), FAKE_ACP_HOLD (methods,
// separated by commas, whose requests wait for the test's word through the loopback port in
// FAKE_ACP_GATE before they are carried out).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

const env = process.env
const store = env.FAKE_ACP_STORE || ''
const sessions = new Map()
if (store && existsSync(store)) {
  for (const [id, value] of Object.entries(JSON.parse(readFileSync(store, 'utf8')))) sessions.set(id, value)
}
const save = () => { if (store) writeFileSync(store, JSON.stringify(Object.fromEntries(sessions))) }
const log = (entry) => {
  if (env.FAKE_ACP_LOG) appendFileSync(env.FAKE_ACP_LOG, JSON.stringify({ pid: process.pid, ...entry }) + '\n')
}
const write = (frame) => process.stdout.write(JSON.stringify(frame) + '\n')
const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
const update = (sessionId, body) => notify('session/update', { sessionId, update: body })
const text = (value) => ({ type: 'text', text: value })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const MODES = { currentModeId: 'ask', availableModes: [
  { id: 'ask', name: 'Ask', description: 'Ask before every change' },
  { id: 'code', name: 'Code', description: 'Edit files and run commands' },
] }
const MODELS = { currentModelId: 'fake-large', availableModels: [
  { modelId: 'fake-large', name: 'Fake Large', description: 'The thorough one' },
  { modelId: 'fake-small', name: 'Fake Small' },
] }

const ALLOW_ONCE = { optionId: 'yes-once', name: 'Allow', kind: 'allow_once' }
const EVERY_ANSWER = [ALLOW_ONCE, { optionId: 'yes-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no-once', name: 'Reject', kind: 'reject_once' }]
const ASKS = {
  ask: { kind: 'edit', options: EVERY_ANSWER, reported: true },
  askallow: { kind: 'edit', options: [ALLOW_ONCE], reported: true },
  askrun: { kind: 'execute', options: EVERY_ANSWER, reported: true },
  askalways: { kind: 'edit', options: [EVERY_ANSWER[1], EVERY_ANSWER[2]], reported: true },
  askbare: { kind: 'edit', options: EVERY_ANSWER, reported: false },
}

const CONFIG = env.FAKE_ACP_CONFIG === '1'
const configOptions = (session) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.config.model, options: [
    { value: 'fake-large', name: 'Fake Large', description: 'The thorough one' },
    { value: 'fake-small', name: 'Fake Small' },
  ] },
  { id: 'effort', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: session.config.effort, options: [
    { group: 'levels', name: 'Levels', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ] },
  { id: 'web', name: 'Web search', description: 'Whether the agent may search', type: 'select', currentValue: session.config.web,
    options: [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }] },
]
const choices = (session) => (CONFIG
  ? { configOptions: configOptions(session) }
  : { modes: { ...MODES, currentModeId: session.modeId }, models: { ...MODELS, currentModelId: session.modelId } })

// A held request (FAKE_ACP_HOLD) is named to the test's gate, { hold, pid, method }, and waits for
// the gate's word { hold }: then it is carried out, or with { hold, fail } it fails with that
// message. A gate that is gone holds nothing. A request that is not held is carried out in the same
// turn, as before.
const holds = new Set((env.FAKE_ACP_HOLD || '').split(',').filter(Boolean))
const gateWords = new Map() // hold number -> resolve
let gate = null
let gateGone = false
let holdCount = 0
function held(method) {
  if (!holds.has(method) || !env.FAKE_ACP_GATE || gateGone) return null
  if (!gate) {
    gate = connect(Number(env.FAKE_ACP_GATE), '127.0.0.1')
    gate.on('error', () => {})
    gate.on('close', () => {
      gateGone = true
      for (const resolve of gateWords.values()) resolve({})
      gateWords.clear()
    })
    createInterface({ input: gate }).on('error', () => {}).on('line', (line) => {
      const word = JSON.parse(line)
      gateWords.get(word.hold)?.(word)
      gateWords.delete(word.hold)
    })
  }
  const hold = ++holdCount
  const word = new Promise((resolve) => gateWords.set(hold, resolve))
  gate.write(JSON.stringify({ hold, pid: process.pid, method }) + '\n')
  return word.then(({ fail }) => { if (fail) throw new Error(fail) })
}

let authenticated = env.FAKE_ACP_AUTH !== '1'
let nextRequest = 1
const waiting = new Map() // our request id -> resolve
const turns = new Map() // session id -> { cancelled, wake }

const ask = (method, params) => new Promise((resolve) => {
  const id = `agent-${nextRequest++}`
  waiting.set(id, resolve)
  write({ jsonrpc: '2.0', id, method, params })
})

async function runTurn(sessionId, prompt) {
  const session = sessions.get(sessionId)
  const turn = { cancelled: false, wake: null }
  turns.set(sessionId, turn)
  const said = prompt.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
  const images = prompt.filter((block) => block?.type === 'image').length
  session.history.push({ role: 'user', text: said })
  let stopReason = 'end_turn'
  const lines = said.split('\n').map((line) => line.trim()).filter(Boolean)
  const scripted = lines.some((line) => /^(say|think|tool|fail|diff|ask|askallow|askrun|askbare|askalways|askpair|plan|commands|mode|usage|big|config|wait|stubborn|stop|error|crash)\b/.test(line))
  let usage
  const answer = async (value) => {
    const size = Math.max(1, Math.ceil(value.length / 3))
    for (let at = 0; at < value.length; at += size) {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: text(value.slice(at, at + size)) })
      await sleep(2)
    }
    session.history.push({ role: 'agent', text: value })
  }
  if (!scripted) {
    await answer(`You said: ${said}${images ? ` (+${images} image)` : ''}`)
  }
  for (const line of scripted ? lines : []) {
    if (turn.cancelled) break
    const [verb, ...rest] = line.split(':')
    const arg = rest.join(':')
    if (verb === 'say') await answer(arg)
    else if (verb === 'think') update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: text(arg) })
    else if (verb === 'tool' || verb === 'fail') {
      const [toolCallId, title] = [rest[0], rest.slice(1).join(':')]
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title, kind: 'execute', status: 'pending', rawInput: { command: title } })
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' })
      await sleep(2)
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: verb === 'tool' ? 'completed' : 'failed',
        content: [{ type: 'content', content: text(verb === 'tool' ? `ran ${title}` : `could not run ${title}`) }] })
      session.history.push({ role: 'tool', toolCallId, title, status: verb === 'tool' ? 'completed' : 'failed' })
    } else if (verb === 'diff') {
      const [toolCallId, path] = [rest[0], rest.slice(1).join(':')]
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: `Edit ${path}`, kind: 'edit', status: 'completed',
        locations: [{ path }], content: [{ type: 'diff', path, oldText: 'old line\n', newText: 'new line\n' }] })
    } else if (verb === 'askpair') {
      const outcomes = await Promise.all(['edit', 'execute'].map(kind => ask('session/request_permission', {
        sessionId, toolCall: { toolCallId: kind, title: kind, kind }, options: EVERY_ANSWER,
      })))
      await answer(outcomes.map(reply => reply.result?.outcome?.optionId).join(','))
    } else if (ASKS[verb]) {
      const { kind, options, reported } = ASKS[verb]
      const [toolCallId, title] = [rest[0], rest.slice(1).join(':')]
      const toolCall = { toolCallId, title, kind, rawInput: { path: title } }
      if (reported) update(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' })
      const reply = await ask('session/request_permission', { sessionId, toolCall, options })
      const outcome = reply.result?.outcome ?? {}
      session.history.push({ role: 'permission', toolCallId, outcome })
      if (outcome.outcome === 'selected' && String(outcome.optionId).startsWith('yes')) {
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
          content: [{ type: 'content', content: text(`allowed by ${outcome.optionId}`) }] })
      } else if (outcome.outcome === 'selected') {
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
          content: [{ type: 'content', content: text(`refused by ${outcome.optionId}`) }] })
      } else {
        turn.cancelled = true
      }
    } else if (verb === 'plan') {
      update(sessionId, { sessionUpdate: 'plan', entries: arg.split('|').map((content, index) => (
        { content, priority: 'medium', status: index === 0 ? 'in_progress' : 'pending' })) })
    } else if (verb === 'commands') {
      update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [
        { name: 'compact', description: 'Shorten the conversation', input: null },
        { name: 'review', description: 'Review a change', input: { hint: '<target>' } },
      ] })
    } else if (verb === 'mode') {
      session.modeId = arg
      update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: arg })
    } else if (verb === 'usage') {
      update(sessionId, { sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: 0.25, currency: 'USD' } })
      usage = { inputTokens: 900, outputTokens: 300, totalTokens: 1200 }
    } else if (verb === 'big') {
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: rest[0], title: 'Print a lot', kind: 'execute', status: 'completed',
        rawInput: { script: 'y'.repeat(Number(rest[1])) }, content: [{ type: 'content', content: text('x'.repeat(Number(rest[1]))) }] })
    } else if (verb === 'config') {
      const [id, value] = arg.split('=')
      session.config[id] = value
      update(sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions(session) })
    } else if (verb === 'wait') {
      await new Promise((resolve) => { turn.wake = resolve })
    } else if (verb === 'stubborn') {
      await new Promise(() => {})
    } else if (verb === 'stop') stopReason = arg
    else if (verb === 'error') { turns.delete(sessionId); save(); throw new Error(arg) }
    else if (verb === 'crash') { save(); process.exit(3) }
  }
  turns.delete(sessionId)
  save()
  return { stopReason: turn.cancelled ? 'cancelled' : stopReason, ...(usage ? { usage } : {}) }
}

const requireSession = (params) => {
  const session = sessions.get(params?.sessionId)
  if (!session) throw Object.assign(new Error(`Session not found: ${params?.sessionId}`), { code: -32002 })
  return session
}

const methods = {
  async initialize(params) {
    if (env.FAKE_ACP_SLOW_START) await sleep(Number(env.FAKE_ACP_SLOW_START))
    setTimeout(() => notify('_fake/ready', { note: 'an extension notification a client has to ignore' }), 0)
    return {
      protocolVersion: Number(env.FAKE_ACP_PROTOCOL || 1),
      agentCapabilities: {
        loadSession: env.FAKE_ACP_NO_LOAD !== '1',
        promptCapabilities: { image: env.FAKE_ACP_NO_IMAGES !== '1', audio: false, embeddedContext: true },
        sessionCapabilities: { list: {}, close: {} },
      },
      agentInfo: { name: 'Fake ACP agent', version: '0.0.1' },
      authMethods: [{ id: 'fake-login', name: 'Fake sign-in', description: 'Sign in to the fake agent' }],
    }
  },
  async authenticate(params) {
    if (params?.methodId !== 'fake-login') throw new Error('unknown auth method')
    authenticated = true
    return {}
  },
  async 'session/new'(params) {
    if (!authenticated) throw Object.assign(new Error('Authentication required'), { code: -32000 })
    const sessionId = `fake-${process.pid}-${sessions.size + 1}`
    const session = { cwd: params?.cwd, history: [], modeId: MODES.currentModeId, modelId: MODELS.currentModelId,
      config: { model: 'fake-large', effort: 'low', web: 'on' }, mcpServers: params?.mcpServers ?? null }
    sessions.set(sessionId, session)
    save()
    return { sessionId, ...choices(session) }
  },
  async 'session/load'(params) {
    if (!authenticated) throw Object.assign(new Error('Authentication required'), { code: -32000 })
    const session = requireSession(params)
    for (const item of session.history) {
      if (item.role === 'user') update(params.sessionId, { sessionUpdate: 'user_message_chunk', content: text(item.text) })
      else if (item.role === 'agent') update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: text(item.text) })
      else if (item.role === 'tool') {
        update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: item.toolCallId, title: item.title, kind: 'execute',
          status: item.status, content: [{ type: 'content', content: text(`ran ${item.title}`) }] })
      }
    }
    return choices(session)
  },
  async 'session/list'(params) {
    return { sessions: [...sessions].filter(([, value]) => !params?.cwd || value.cwd === params.cwd)
      .map(([sessionId, value]) => ({ sessionId, cwd: value.cwd, title: value.history[0]?.text ?? null,
        updatedAt: '2026-01-02T03:04:05Z' })) }
  },
  async 'session/close'(params) { requireSession(params); return {} },
  async 'session/prompt'(params) {
    requireSession(params)
    return runTurn(params.sessionId, Array.isArray(params.prompt) ? params.prompt : [])
  },
  async 'session/set_mode'(params) {
    const session = requireSession(params)
    if (!MODES.availableModes.some((mode) => mode.id === params.modeId)) throw new Error(`unknown mode ${params.modeId}`)
    session.modeId = params.modeId
    save()
    return {}
  },
  async 'session/set_config_option'(params) {
    const session = requireSession(params)
    const option = configOptions(session).find((item) => item.id === params.configId)
    if (!CONFIG || !option) throw new Error(`unknown option ${params.configId}`)
    session.config[params.configId] = params.value
    save()
    return { configOptions: configOptions(session) }
  },
  async 'session/set_model'(params) {
    const session = requireSession(params)
    if (!MODELS.availableModels.some((model) => model.modelId === params.modelId)) throw new Error(`unknown model ${params.modelId}`)
    session.modelId = params.modelId
    save()
    return {}
  },
}

const notifications = {
  'session/cancel'(params) {
    const turn = turns.get(params?.sessionId)
    if (!turn) return
    turn.cancelled = true
    turn.wake?.()
  },
}

// Told to end (its input closed, or the terminate signal), the process goes after the set delay.
// The signal is handled so that the end is logged too.
const leave = () => setTimeout(() => process.exit(0), Number(env.FAKE_ACP_SLOW_EXIT || 0))
process.on('SIGTERM', leave)
process.on('exit', () => log({ exit: true }))

if (env.FAKE_ACP_NOISE === '1') {
  process.stdout.write('starting up, this line is not a frame\n')
  process.stderr.write('fake agent: a diagnostic line\n')
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
  if (!line.trim()) return
  let frame
  try { frame = JSON.parse(line) } catch { return }
  log({ frame })
  if (frame.method === undefined) {
    const resolve = waiting.get(frame.id)
    waiting.delete(frame.id)
    resolve?.(frame)
    return
  }
  if (frame.id === undefined || frame.id === null) {
    notifications[frame.method]?.(frame.params)
    return
  }
  const method = methods[frame.method]
  if (!method) {
    write({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: `Method not found: ${frame.method}` } })
    return
  }
  try {
    const hold = held(frame.method)
    if (hold) await hold
    write({ jsonrpc: '2.0', id: frame.id, result: await method(frame.params) })
  } catch (error) {
    write({ jsonrpc: '2.0', id: frame.id, error: { code: error.code ?? -32603, message: error.message } })
  }
}).on('close', leave)
