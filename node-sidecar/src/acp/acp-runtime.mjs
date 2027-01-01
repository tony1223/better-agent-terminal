// Agent sessions that run in the agent's own command line program (AGY, Grok). Each session owns
// one process and talks to it over the Agent Client Protocol; what the agent reports becomes the
// session events and state every client of the agent session methods already reads.

import { statSync } from 'node:fs'

import { sendEvent } from '../lib/protocol.mjs'
import { info as logInfo, warn as logWarn } from '../lib/logger.mjs'
import { boundHistoryItems, historyGap, HISTORY_PAGE_MAX_BYTES } from '../lib/history-page.mjs'
import { dataUrlToContentBlock } from '../lib/plugins.mjs'
import {
  appendSessionMessage,
  appendSessionStream,
  buildSessionMeta,
  clearSessionStream,
  updateSessionToolResult,
} from '../lib/state.mjs'
import { AcpConnection, AcpError } from './acp-connection.mjs'
import { agentById, agentForPreset, resolveAgent } from './agents.mjs'

const records = new Map() // session id -> the live session
// What a stopped or reset session was started with, so that a message sent afterwards opens a new
// conversation in the same folder, as it does for the other agents.
const remembered = new Map()
// The processes that are ending, by the conversation they had. A process that is to load a
// conversation waits for them, so that two never have the same conversation open.
const leaving = new Map()
// The starts of a session that have not finished, by session id: the newest one, and how many stops
// came while they were on their way. A start waits for the one before it and then finds the session
// as that one left it, so that starts that arrive together, as from two clients, are answered one
// after the other. A stop never waits for them; it ends those that came before it and still wait.
const starting = new Map()

const timeouts = { initialize: 30_000, session: 120_000, cancelGrace: 5_000 }
export function __setAcpTimeoutsForTests(patch) {
  const before = { ...timeouts }
  Object.assign(timeouts, patch)
  return () => Object.assign(timeouts, before)
}

const MAX_CLIENT_MESSAGE_REQUESTS = 256
// One tool row keeps at most this much of its output, of its file changes and of its input.
const MAX_RESULT_CHARS = 100_000
const MAX_INPUT_VALUE_CHARS = 2_000
const MAX_LISTED_SESSIONS = 50
const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])
const CONTROL_KINDS = new Set(['model', 'mode', 'thought_level'])
let sequence = 0
const nextId = (prefix) => `${prefix}-${Date.now()}-${++sequence}`
const short = (sessionId) => String(sessionId).slice(0, 8)
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

// A session that cannot be started or continued, with a code a client can act on:
// agent_not_found, sign_in_required, folder_not_found, model_not_offered, agent_failed.
class SessionFailure extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.code = code
    Object.assign(this, extra)
  }
}

// What a start answers when its session was stopped before the start finished.
const stoppedWhileStarting = () => new SessionFailure('agent_failed', 'The session was stopped while it started.')

const failed = (error) => ({
  ok: false,
  error: error?.message ?? String(error),
  code: error instanceof SessionFailure ? error.code : 'agent_failed',
  ...(error?.signIn ? { signIn: error.signIn } : {}),
  ...(error?.detail ? { detail: error.detail } : {}),
})

// The agent answers that it needs a sign-in: with the protocol's code for that, or with words that
// say exactly that. An error that only mentions an account, a sign-in page or a credential is the
// agent's own and is told in its words.
const needsSignIn = (error) => error instanceof AcpError
  && (error.code === -32000 || /^(?:authentication|login) required\b/i.test(String(error.message ?? '')))

function asFailure(record, error) {
  if (error instanceof SessionFailure) return error
  const { name, signIn } = record.agent
  const message = String(error?.message ?? error)
  if (needsSignIn(error)) {
    logWarn(`[acp] ${record.agent.id} ${short(record.sessionId)}: not signed in: ${message}`)
    return new SessionFailure('sign_in_required',
      `${name} is not signed in on this machine. Run "${signIn}" in a terminal and retry.`, { signIn, detail: message })
  }
  return new SessionFailure('agent_failed', message.startsWith(name) ? message : `${name}: ${message}`)
}

export const ownsSession = (sessionId) =>
  typeof sessionId === 'string' && (records.has(sessionId) || remembered.has(sessionId))

// --- state the clients read ------------------------------------------------------------------

function agentInfoOf(record) {
  return { id: record.agent.id, name: record.agent.name, version: record.agentVersion ?? null }
}

function metaOf(record) {
  const usage = record.contextUsage
  return {
    ...buildSessionMeta(record),
    ...(usage ? { contextTokens: usage.used, contextWindow: usage.size } : {}),
    agent: agentInfoOf(record),
    agentControlsRevision: record.controlsRevision,
  }
}

const emitStatus = (record) => sendEvent('claude:status', { sessionId: record.sessionId, meta: metaOf(record) })

// Only a turn has a runtime status: clients read one as "a turn is in flight". No message is given,
// so that each client words the status itself, in its own language.
function setRuntimeStatus(record, status) {
  record.runtimeStatus = status
  record.runtimeMessage = null
  record.runtimeStatusStartedAt = Date.now()
  emitStatus(record)
}

function clearRuntimeStatus(record) {
  if (!record.runtimeStatus) return false
  record.runtimeStatus = null
  record.runtimeMessage = null
  record.runtimeStatusStartedAt = null
  return true
}

function addMessage(record, role, content, extra = {}) {
  const message = { id: nextId(role === 'system' ? 'sys' : role), sessionId: record.sessionId, role, content, timestamp: Date.now(), ...extra }
  appendSessionMessage(record, message)
  sendEvent('claude:message', { sessionId: record.sessionId, message })
  return message
}

function firstPending(record) {
  for (const entry of record.pendingPermissions.values()) return entry.data
  return null
}

// --- what the agent offers to choose from: models, modes, other options ----------------------

function choicesOf(options) {
  const choices = []
  for (const option of Array.isArray(options) ? options : []) {
    if (Array.isArray(option?.options)) choices.push(...choicesOf(option.options))
    else if (typeof option?.value === 'string') {
      choices.push({ value: option.value, name: String(option.name ?? option.value), description: String(option.description ?? '') })
    }
  }
  return choices
}

// One list for the three ways an agent can offer a choice: configuration options, and the older
// separate model and mode lists, which are used only for what the options do not cover.
function controlsOf(session, previous = []) {
  const controls = []
  const keep = (via) => previous.filter((control) => control.via === via)
  if (Array.isArray(session.configOptions)) {
    for (const option of session.configOptions) {
      const options = choicesOf(option?.options)
      if (typeof option?.id !== 'string' || !options.length) continue
      controls.push({
        id: `config:${option.id}`,
        kind: CONTROL_KINDS.has(option.category) ? option.category : 'other',
        name: String(option.name ?? option.id),
        description: String(option.description ?? ''),
        value: typeof option.currentValue === 'string' ? option.currentValue : null,
        options,
        via: 'config',
      })
    }
  } else if (session.configOptions === undefined) {
    controls.push(...keep('config'))
  }
  const covered = (kind) => controls.some((control) => control.kind === kind)
  if (isObject(session.models) && Array.isArray(session.models.availableModels)) {
    const options = session.models.availableModels.filter((model) => typeof model?.modelId === 'string').map((model) => (
      { value: model.modelId, name: String(model.name ?? model.modelId), description: String(model.description ?? '') }))
    if (options.length && !covered('model')) {
      controls.push({ id: 'model', kind: 'model', name: 'Model', description: '', value: session.models.currentModelId ?? null, options, via: 'model' })
    }
  } else if (session.models === undefined && !covered('model')) {
    controls.push(...keep('model'))
  }
  if (isObject(session.modes) && Array.isArray(session.modes.availableModes)) {
    const options = session.modes.availableModes.filter((mode) => typeof mode?.id === 'string').map((mode) => (
      { value: mode.id, name: String(mode.name ?? mode.id), description: String(mode.description ?? '') }))
    if (options.length && !covered('mode')) {
      controls.push({ id: 'mode', kind: 'mode', name: 'Mode', description: '', value: session.modes.currentModeId ?? null, options, via: 'mode' })
    }
  } else if (session.modes === undefined && !covered('mode')) {
    controls.push(...keep('mode'))
  }
  return controls
}

function setControls(record, controls) {
  record.controls = controls
  record.controlsRevision += 1
  record.model = controls.find((control) => control.kind === 'model')?.value ?? undefined
  record.effort = controls.find((control) => control.kind === 'thought_level')?.value ?? undefined
}

async function chooseControl(record, control, value) {
  if (!control.options.some((option) => option.value === value)) {
    throw new SessionFailure(control.kind === 'model' ? 'model_not_offered' : 'value_not_offered',
      `${record.agent.name} does not offer ${control.name.toLowerCase()} "${value}". Offered: ${control.options.map((option) => option.value).join(', ')}`)
  }
  const connection = await ensureConnected(record)
  const sessionId = record.sdkSessionId
  if (control.via === 'config') {
    const result = await connection.request('session/set_config_option',
      { sessionId, configId: control.id.slice('config:'.length), value }, { timeoutMs: timeouts.session })
    if (Array.isArray(result?.configOptions)) return setControls(record, controlsOf({ configOptions: result.configOptions }, record.controls))
  } else if (control.via === 'model') {
    await connection.request('session/set_model', { sessionId, modelId: value }, { timeoutMs: timeouts.session })
  } else {
    await connection.request('session/set_mode', { sessionId, modeId: value }, { timeoutMs: timeouts.session })
  }
  setControls(record, record.controls.map((item) => (item.id === control.id ? { ...item, value } : item)))
}

// --- the agent's reports -> messages, tool rows and streams ----------------------------------

function textOf(content) {
  if (!isObject(content)) return ''
  if (content.type === 'text') return typeof content.text === 'string' ? content.text : ''
  if (content.type === 'resource_link') return `[${content.name ?? content.uri ?? 'link'}](${content.uri ?? ''})`
  if (content.type === 'resource') return typeof content.resource?.text === 'string' ? content.resource.text : `[${content.resource?.uri ?? 'resource'}]`
  if (content.type === 'image' || content.type === 'audio') return `[${content.type}]`
  return ''
}

function clip(text, limit = MAX_RESULT_CHARS) {
  return text.length > limit ? `${text.slice(0, limit)}\n… (${text.length - limit} more characters)` : text
}

// What a tool was called with. An input too large to keep with the row keeps the start of each value.
function inputOf(raw) {
  if (!isObject(raw)) return {}
  if (JSON.stringify(raw).length <= MAX_RESULT_CHARS) return raw
  return Object.fromEntries(Object.entries(raw).slice(0, 48).map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
    return [key, text.length > MAX_INPUT_VALUE_CHARS ? clip(text, MAX_INPUT_VALUE_CHARS) : value]
  }))
}

// The file changes of a tool call; together they keep at most MAX_RESULT_CHARS of text.
function diffsOf(content) {
  let left = MAX_RESULT_CHARS
  const keep = (text) => {
    const kept = text.slice(0, left)
    left -= kept.length
    return kept
  }
  const diffs = []
  for (const item of content) {
    if (item?.type !== 'diff' || typeof item.path !== 'string') continue
    const before = typeof item.oldText === 'string' ? item.oldText : null
    const after = String(item.newText ?? '')
    const diff = { path: item.path, oldText: before === null ? null : keep(before), newText: keep(after) }
    if ((diff.oldText?.length ?? 0) + diff.newText.length < (before?.length ?? 0) + after.length) diff.truncated = true
    diffs.push(diff)
  }
  return diffs
}

// Bound history and session-state snapshots to one page, retaining the newest items.
function historyOf(record) {
  const { sessionId } = record
  const items = boundHistoryItems(record.messages, sessionId)
  const sizes = items.map((item) => Buffer.byteLength(JSON.stringify(item)) + 1)
  const budget = HISTORY_PAGE_MAX_BYTES - 1024 // leaves room for the gap row and the event around the items
  let total = sizes.reduce((sum, size) => sum + size, 0)
  let omitted = 0
  let first = 0
  while (total > budget && first < items.length - 1) {
    total -= sizes[first]
    omitted += sizes[first]
    first += 1
  }
  return first === 0 ? items : [historyGap('hist-memory-gap', omitted, sessionId), ...items.slice(first)]
}

// A timeline receives the reports of one conversation. The live one is the session itself and
// tells the clients; the one used while an earlier conversation is loaded only collects.
function liveTimeline(record) {
  return { record, target: record, tools: record.tools, emit: sendEvent, live: true, userText: '', planId: null }
}

function flushAssistant(timeline) {
  const { target, record } = timeline
  const content = target.streamingText || ''
  const thinking = target.streamingThinking || ''
  if (!content && !thinking) return
  clearSessionStream(target)
  const message = {
    id: nextId('assistant'),
    sessionId: record.sessionId,
    role: 'assistant',
    content,
    ...(thinking ? { thinking } : {}),
    timestamp: Date.now(),
  }
  appendSessionMessage(target, message)
  timeline.emit('claude:message', { sessionId: record.sessionId, message })
  if (content && timeline.turn) timeline.turn.result = content
}

function flushUser(timeline) {
  if (!timeline.userText) return
  const message = { id: nextId('user'), sessionId: timeline.record.sessionId, role: 'user', content: timeline.userText, timestamp: Date.now() }
  timeline.userText = ''
  appendSessionMessage(timeline.target, message)
}

function toolChanges(update, known) {
  const changes = {}
  if (typeof update.title === 'string' && update.title !== known.title) changes.title = update.title
  if (typeof update.kind === 'string') {
    const toolName = TOOL_KINDS.has(update.kind) ? update.kind : 'other'
    if (toolName !== known.toolName) changes.toolName = toolName
  }
  if (isObject(update.rawInput)) changes.input = inputOf(update.rawInput)
  if (Array.isArray(update.locations)) changes.locations = update.locations.filter((place) => typeof place?.path === 'string')
  if (Array.isArray(update.content)) {
    const diffs = diffsOf(update.content)
    const text = update.content.map((item) => (item?.type === 'content' ? textOf(item.content) : item?.type === 'diff' ? `Changed ${item.path}` : ''))
      .filter(Boolean).join('\n')
    changes.result = clip(text)
    if (diffs.length) changes.diffs = diffs
  }
  if (!changes.result && update.rawOutput !== undefined && update.rawOutput !== null) {
    changes.result = clip(typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput))
  }
  if (update.status === 'completed') changes.status = 'completed'
  else if (update.status === 'failed') changes.status = 'error'
  return changes
}

// A session keeps only its newest messages (lib/state.mjs). Every known tool call made its row
// when it became known, in the same order, so the oldest of them beyond the number of messages
// are of rows that have left the timeline; those that have ended are forgotten.
function forgetGoneTools(timeline) {
  const { target, tools } = timeline
  let gone = tools.size - target.messages.length
  for (const [id, known] of tools) {
    if (gone-- <= 0) return
    if (!known.open) tools.delete(id)
  }
}

// A tool call and every later report about it. The first report of an id makes the row, whether
// the agent sent it as a call, as an update or with a permission request.
function reportTool(timeline, update) {
  const id = typeof update?.toolCallId === 'string' ? update.toolCallId : ''
  if (!id) return
  const { record, target, tools } = timeline
  let known = tools.get(id)
  if (!known) {
    flushUser(timeline)
    flushAssistant(timeline)
    known = { toolName: TOOL_KINDS.has(update.kind) ? update.kind : 'other', title: typeof update.title === 'string' ? update.title : '', open: true }
    tools.set(id, known)
    const toolCall = {
      id,
      sessionId: record.sessionId,
      toolName: known.toolName,
      title: known.title,
      input: inputOf(update.rawInput),
      status: 'running',
      parentToolUseId: null,
      timestamp: Date.now(),
    }
    appendSessionMessage(target, toolCall)
    forgetGoneTools(timeline)
    timeline.emit('claude:tool-use', { sessionId: record.sessionId, toolCall })
    update = { ...update, title: undefined, kind: undefined, rawInput: undefined }
  }
  const changes = toolChanges(update, known)
  if (!Object.keys(changes).length) return
  if (changes.title !== undefined) known.title = changes.title
  if (changes.toolName !== undefined) known.toolName = changes.toolName
  if (changes.status) known.open = false
  updateSessionToolResult(target, id, changes)
  timeline.emit('claude:tool-result', { sessionId: record.sessionId, result: { id, ...changes } })
}

function reportPlan(timeline, update) {
  const { record, target, tools } = timeline
  const entries = (Array.isArray(update.entries) ? update.entries : []).map((entry) => ({
    content: String(entry?.content ?? ''),
    priority: typeof entry?.priority === 'string' ? entry.priority : 'medium',
    status: typeof entry?.status === 'string' ? entry.status : 'pending',
  }))
  if (timeline.planId) {
    updateSessionToolResult(target, timeline.planId, { input: { entries } })
    timeline.emit('claude:tool-result', { sessionId: record.sessionId, result: { id: timeline.planId, input: { entries } } })
    return
  }
  flushUser(timeline)
  flushAssistant(timeline)
  timeline.planId = nextId('plan')
  tools.set(timeline.planId, { toolName: 'plan', title: 'Plan', open: true })
  const toolCall = {
    id: timeline.planId,
    sessionId: record.sessionId,
    toolName: 'plan',
    title: 'Plan',
    input: { entries },
    status: 'running',
    parentToolUseId: null,
    timestamp: Date.now(),
  }
  appendSessionMessage(target, toolCall)
  forgetGoneTools(timeline)
  timeline.emit('claude:tool-use', { sessionId: record.sessionId, toolCall })
}

// Rows the agent never closed end with the conversation part they belong to.
function closeOpenTools(timeline, status) {
  for (const [id, known] of timeline.tools) {
    if (!known.open) continue
    known.open = false
    updateSessionToolResult(timeline.target, id, { status })
    timeline.emit('claude:tool-result', { sessionId: timeline.record.sessionId, result: { id, status } })
  }
}

function report(timeline, update) {
  if (!isObject(update)) return
  const { record, target } = timeline
  const kind = update.sessionUpdate
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    const text = textOf(update.content)
    if (!text) return
    flushUser(timeline)
    const data = kind === 'agent_message_chunk' ? { text, parentToolUseId: null } : { thinking: text, parentToolUseId: null }
    appendSessionStream(target, data)
    timeline.emit('claude:stream', { sessionId: record.sessionId, data })
  } else if (kind === 'user_message_chunk') {
    // A live turn already shows what the user sent; only an earlier conversation needs it.
    if (timeline.live) return
    flushAssistant(timeline)
    timeline.planId = null
    timeline.userText += textOf(update.content)
  } else if (kind === 'tool_call' || kind === 'tool_call_update') {
    reportTool(timeline, update)
  } else if (kind === 'plan') {
    reportPlan(timeline, update)
  } else if (kind === 'available_commands_update') {
    record.commands = (Array.isArray(update.availableCommands) ? update.availableCommands : [])
      .filter((command) => typeof command?.name === 'string')
      .map((command) => ({ name: command.name, description: String(command.description ?? ''), argumentHint: String(command.input?.hint ?? '') }))
    timeline.emit('claude:commands', { sessionId: record.sessionId, commands: record.commands })
  } else if (kind === 'current_mode_update') {
    const modeId = update.currentModeId ?? update.modeId
    if (typeof modeId !== 'string') return
    setControls(record, record.controls.map((control) => (control.kind === 'mode' ? { ...control, value: modeId } : control)))
    if (timeline.live) emitStatus(record)
  } else if (kind === 'config_option_update') {
    if (!Array.isArray(update.configOptions)) return
    setControls(record, controlsOf({ configOptions: update.configOptions }, record.controls))
    if (timeline.live) emitStatus(record)
  } else if (kind === 'usage_update') {
    if (!Number.isFinite(update.used) || !Number.isFinite(update.size)) return
    record.contextUsage = { used: update.used, size: update.size }
    if (update.cost?.currency === 'USD' && Number.isFinite(update.cost.amount)) {
      record.totalUsage = { ...(record.totalUsage ?? {}), totalCostUsd: update.cost.amount }
    }
    if (timeline.live) emitStatus(record)
  }
}

// --- permission prompts ----------------------------------------------------------------------

const selected = (option) => (option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } })

function requestPermission(record, params) {
  const options = (Array.isArray(params?.options) ? params.options : [])
    .filter((option) => typeof option?.optionId === 'string')
    .map((option) => ({ optionId: option.optionId, name: String(option.name ?? option.optionId), kind: String(option.kind ?? '') }))
  const call = isObject(params?.toolCall) ? params.toolCall : {}
  // A request must belong to the running prompt and identify each offered choice
  // unambiguously. Never approve on the basis of the Claude permission mode.
  if (!record.turn?.sent || record.turn.cancel || params?.sessionId !== record.sdkSessionId ||
      !options.length || options.some(item => !item.optionId) ||
      new Set(options.map(item => item.optionId)).size !== options.length) return selected(null)
  if (!record.tools.has(call.toolCallId)) reportTool(record.timeline, call)
  const toolName = TOOL_KINDS.has(call.kind) ? call.kind : record.tools.get(call.toolCallId)?.toolName ?? 'other'
  let toolUseId = typeof call.toolCallId === 'string' && call.toolCallId ? call.toolCallId : nextId('permission')
  if (record.pendingPermissions.has(toolUseId)) toolUseId = nextId(toolUseId)
  const data = {
    toolUseId,
    toolName,
    title: typeof call.title === 'string' ? call.title : record.tools.get(call.toolCallId)?.title ?? '',
    input: inputOf(call.rawInput),
    options,
  }
  return new Promise((resolve) => {
    record.pendingPermissions.set(toolUseId, { data, options, resolve })
    sendEvent('claude:permission-request', { sessionId: record.sessionId, data })
  })
}

const REFUSE_BY_CANCELLING = Symbol('refuse by cancelling')

// Only an explicit choice can approve a request or save a permanent rule.
// A generic Deny cancels the turn if the agent offers no one-time refusal.
function chosenOption(options, result) {
  if (typeof result?.optionId === 'string') return options.find(option => option.optionId === result.optionId)
  if (result?.behavior === 'deny') return options.find(option => option.kind === 'reject_once') ?? REFUSE_BY_CANCELLING
  return null
}

// A cancelled turn must not leave the agent waiting for an answer.
function cancelPermissions(record) {
  for (const [toolUseId, entry] of record.pendingPermissions) {
    entry.resolve(selected(null))
    sendEvent('claude:permission-resolved', { sessionId: record.sessionId, toolUseId })
  }
  record.pendingPermissions.clear()
}

// --- the agent process -----------------------------------------------------------------------

function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// Ends a process of an agent, with those it started; its conversation is not opened again until
// they are all gone.
function endProcess(connection) {
  const { conversation } = connection
  const closed = connection.close()
  if (!conversation) return
  const gone = Promise.all([leaving.get(conversation), closed])
  leaving.set(conversation, gone)
  gone.then(() => {
    if (leaving.get(conversation) === gone) leaving.delete(conversation)
  })
}

async function handshake(record, connection, loadId) {
  if (loadId) await leaving.get(loadId)
  const cwd = record.options.cwd
  const init = await connection.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'better-agent-terminal', title: 'Better Agent Terminal', version: process.env.BAT_APP_VERSION || '0.0.0' },
  }, { timeoutMs: timeouts.initialize })
  if (init?.protocolVersion !== 1) {
    throw new SessionFailure('agent_failed', `${record.agent.name} speaks version ${init?.protocolVersion} of the agent protocol; version 1 is needed.`)
  }
  record.capabilities = isObject(init.agentCapabilities) ? init.agentCapabilities : {}
  record.agentVersion = typeof init.agentInfo?.version === 'string' ? init.agentInfo.version : null
  let session = null
  let loaded = false
  if (loadId && record.capabilities.loadSession === true) {
    // The agent repeats the earlier conversation as reports before it answers. A session that
    // still has its timeline keeps it; otherwise the reports become the timeline.
    const keep = record.messages.length > 0
    const target = { messages: [], streamingText: '', streamingThinking: '' }
    const tools = new Map()
    record.replay = { sessionId: loadId, timeline: { record, target, tools, emit: () => {}, live: false, userText: '', planId: null } }
    try {
      session = await connection.request('session/load', { sessionId: loadId, cwd, mcpServers: [] }, { timeoutMs: timeouts.session })
      loaded = true
      const { timeline } = record.replay
      flushUser(timeline)
      flushAssistant(timeline)
      if (!keep) {
        for (const known of tools.values()) known.open = false
        record.messages = target.messages.map((item) => (item.toolName && item.status === 'running' ? { ...item, status: 'completed' } : item))
        record.tools.clear()
        for (const [id, known] of tools) record.tools.set(id, known)
      }
    } catch (error) {
      if (needsSignIn(error) || connection.exited) throw error
      logWarn(`[acp] ${record.agent.id} ${short(record.sessionId)}: earlier conversation ${loadId} not loaded: ${error?.message ?? error}`)
    } finally {
      record.replay = null
    }
  }
  if (loaded) {
    record.sdkSessionId = loadId
  } else {
    session = await connection.request('session/new', { cwd, mcpServers: [] }, { timeoutMs: timeouts.session })
    if (typeof session?.sessionId !== 'string' || !session.sessionId) {
      throw new SessionFailure('agent_failed', `${record.agent.name} opened a session without an id.`)
    }
    record.sdkSessionId = session.sessionId
  }
  setControls(record, controlsOf(isObject(session) ? session : {}, loaded ? record.controls : []))
  return { loaded }
}

// Starts the agent's process for a session and opens (or loads) the conversation in it.
function openSession(record, loadId) {
  const { agent } = record
  const launch = resolveAgent(agent)
  if (!launch.path) {
    return Promise.reject(new SessionFailure('agent_not_found',
      `${agent.name} is not installed on this machine: the program "${launch.command}" was not found.`))
  }
  if (!isDirectory(record.options.cwd)) {
    return Promise.reject(new SessionFailure('folder_not_found', `The folder of this session is not on this machine: ${record.options.cwd}`))
  }
  const connection = new AcpConnection({
    command: launch.path,
    args: launch.args,
    cwd: record.options.cwd,
    env: launch.env,
    label: agent.name,
    handlers: {
      onNotification: (method, params) => {
        if (record.connection !== connection || method !== 'session/update') return
        if (record.replay) {
          if (params?.sessionId === record.replay.sessionId) report(record.replay.timeline, params.update)
        } else if (params?.sessionId === record.sdkSessionId && record.timeline) {
          if (record.turn && clearRuntimeStatus(record)) emitStatus(record)
          report(record.timeline, params.update)
          if (!record.turn) flushAssistant(record.timeline)
        }
      },
      onRequest: (method, params) => {
        if (record.connection === connection && method === 'session/request_permission') return requestPermission(record, params)
        throw new AcpError(`Method not found: ${method}`, -32601)
      },
      onExit: (exit) => {
        // An agent that ended by itself may have left processes behind: until they are gone too,
        // its conversation is not opened again (see endProcess).
        if (!exit.expected) endProcess(connection)
        if (record.connection !== connection) return
        record.connection = null
        record.ready = null
        cancelPermissions(record)
        if (exit.expected || record.turn) return // a running turn reports the loss itself
        logWarn(`[acp] ${agent.id} ${short(record.sessionId)}: ${exit.message}`)
        if (records.get(record.sessionId) !== record) return
        addMessage(record, 'system', `${agent.name} stopped. It starts again with the next message.`)
      },
    },
  })
  record.connection = connection
  connection.conversation = loadId
  const ready = handshake(record, connection, loadId).then(
    (outcome) => {
      connection.conversation = record.sdkSessionId
      if (record.connection !== connection) throw stoppedWhileStarting()
      if (loadId && !outcome.loaded && record.messages.length) {
        addMessage(record, 'system', `${agent.name} could not load the earlier conversation and continues in a new one.`)
      }
      logInfo(`[acp] ${agent.id} ${short(record.sessionId)}: ${outcome.loaded ? 'loaded' : 'opened'} ${record.sdkSessionId}`)
      return connection
    },
    (error) => {
      if (record.connection === connection) {
        record.connection = null
        record.ready = null
      }
      endProcess(connection)
      throw asFailure(record, error)
    },
  )
  ready.catch(() => {}) // every caller awaits it; a start nobody waits for must not crash the process
  record.ready = ready
  return ready
}

function ensureConnected(record) {
  if (record.connection && !record.connection.exited && record.ready) return record.ready
  return openSession(record, record.sdkSessionId)
}

function closeConnection(record) {
  const connection = record.connection
  record.connection = null
  record.ready = null
  cancelPermissions(record)
  if (!connection) return
  if (record.turn?.sent) connection.notify('session/cancel', { sessionId: record.sdkSessionId })
  endProcess(connection)
}

// --- sessions --------------------------------------------------------------------------------

// Native worktree commands own creation, rehydration and cleanup. A missing
// worktree must never redirect an ACP prompt to the original checkout.
function applyWorktree(record) {
  const options = record.options
  if (options.useWorktree !== true && !record.agentPreset.endsWith('-worktree')) return
  if (typeof options.worktreePath !== 'string' || !isDirectory(options.worktreePath)) {
    throw new SessionFailure('folder_not_found',
      `worktree session ${record.sessionId}: worktree folder not found on this machine: ${options.worktreePath ?? ''}`)
  }
  record.options = { ...options, originalCwd: options.cwd, cwd: options.worktreePath }
}

function newRecord(sessionId, agent, options) {
  const record = {
    sessionId,
    agent,
    agentPreset: typeof options.agentPreset === 'string' ? options.agentPreset : agent.presets[0],
    active: true,
    options: { ...options },
    permissionMode: 'default',
    model: undefined,
    effort: undefined,
    sdkSessionId: null,
    streaming: false,
    messages: [],
    streamingText: '',
    streamingThinking: '',
    clientMessageRequests: new Map(),
    pendingPermissions: new Map(),
    runtimeStatus: null,
    runtimeMessage: null,
    runtimeStatusStartedAt: null,
    isResting: false,
    lastUsage: null,
    totalUsage: null,
    contextUsage: null,
    connection: null,
    ready: null,
    capabilities: {},
    agentVersion: null,
    controls: [],
    controlsRevision: 0,
    commands: [],
    tools: new Map(),
    timeline: null,
    replay: null,
    turn: null,
    sendQueue: null,
    pendingSendCancel: null,
  }
  record.timeline = liveTimeline(record)
  return record
}

// The options a session was started with: its folder is the one the client named.
function givenOptions(holder) {
  if (!holder) return {}
  const { originalCwd, ...options } = holder.options
  return typeof originalCwd === 'string' ? { ...options, cwd: originalCwd } : options
}

// Marks the running turn as ended by us; the turn itself reports its end.
function markCancelled(record, reason) {
  const turn = record.turn
  if (!turn || turn.cancel) return null
  turn.cancel = reason
  turn.wake()
  return turn
}

function forget(record) {
  if (record.pendingSendCancel) record.pendingSendCancel.cancelled = true
  markCancelled(record, 'aborted')
  closeConnection(record)
  if (records.get(record.sessionId) === record) records.delete(record.sessionId)
  remembered.set(record.sessionId, { agent: record.agent, options: record.options })
}

// A stop, or the session passing to another kind of agent, ends the starts of the session that wait
// for an earlier one: they came before it.
function endWaitingStarts(sessionId) {
  const pending = starting.get(sessionId)
  if (pending) pending.stops += 1
}

// The session id passes to another kind of agent.
export function release(sessionId) {
  endWaitingStarts(sessionId)
  const record = records.get(sessionId)
  if (record) forget(record)
  remembered.delete(sessionId)
}

async function begin(sessionId, options, loadId) {
  // A start goes on once the earlier start of the session has finished, whatever that one answered,
  // unless a stop came meanwhile; without one it goes on in the same turn of the event loop.
  let pending = starting.get(sessionId)
  if (!pending) {
    pending = { newest: null, stops: 0 }
    starting.set(sessionId, pending)
  }
  const { newest: earlier, stops } = pending
  let finished
  const current = new Promise((resolve) => { finished = resolve })
  pending.newest = current
  try {
    if (earlier) {
      await earlier
      if (pending.stops !== stops) return failed(stoppedWhileStarting())
    }
    const agent = agentForPreset(options.agentPreset) ?? records.get(sessionId)?.agent ?? remembered.get(sessionId)?.agent
    if (!agent) throw new Error('claude.startSession: this session does not belong to an agent that is run here')
    const existing = records.get(sessionId)
    if (existing && existing.agent === agent && options.cwd === givenOptions(existing).cwd
        && (options.agentPreset ?? existing.agentPreset) === existing.agentPreset
        && options.worktreePath === existing.options.worktreePath
        && (!loadId || existing.sdkSessionId === loadId)) {
      // Starting a session that is there is a client looking at it again, not a new conversation.
      try {
        await ensureConnected(existing)
      } catch (error) {
        return failed(asFailure(existing, error))
      }
      const items = loadId && existing.streaming !== true ? historyOf(existing) : null
      if (items) sendEvent('claude:history', { sessionId, items })
      return {
        ok: true,
        sessionId,
        sdkSessionId: existing.sdkSessionId,
        alreadyLive: true,
        ...(items ? { found: true, itemCount: items.length, items, hasMore: false } : {}),
      }
    }
    if (existing) forget(existing)
    const record = newRecord(sessionId, agent, options)
    const before = remembered.get(sessionId)
    try {
      applyWorktree(record)
      records.set(sessionId, record)
      remembered.delete(sessionId)
      await openSession(record, loadId)
      // A model the agent does not offer fails the start: a session must not run on another model
      // than the one that was asked for.
      const wanted = typeof options.model === 'string' && options.model ? options.model : null
      const model = record.controls.find((control) => control.kind === 'model')
      if (wanted && wanted !== model?.value) {
        if (!model) throw new SessionFailure('model_not_offered', `${agent.name} does not offer a choice of model.`)
        await chooseControl(record, model, wanted)
      }
    } catch (error) {
      if (records.get(sessionId) === record) {
        closeConnection(record)
        records.delete(sessionId)
        // Restore the last stopped session on failed replacement.
        if (before) remembered.set(sessionId, before)
      }
      return failed(asFailure(record, error))
    }
    const stale = Boolean(loadId) && record.sdkSessionId !== loadId
    const items = loadId && !stale ? historyOf(record) : null
    if (items) sendEvent('claude:history', { sessionId, items })
    if (record.commands.length) sendEvent('claude:commands', { sessionId, commands: record.commands })
    emitStatus(record)
    return {
      ok: true,
      sessionId,
      sdkSessionId: record.sdkSessionId,
      ...(stale ? { stale: true, requestedSdkSessionId: loadId } : {}),
      ...(items ? { found: true, itemCount: items.length, items, hasMore: false } : {}),
    }
  } finally {
    finished()
    if (pending.newest === current) starting.delete(sessionId)
  }
}

export async function start(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.startSession: missing sessionId')
  const options = isObject(params.options) ? params.options : {}
  if (typeof options.cwd !== 'string' || !options.cwd) throw new Error('claude.startSession: missing cwd')
  return begin(sessionId, options, typeof options.sdkSessionId === 'string' && options.sdkSessionId ? options.sdkSessionId : null)
}

export async function resume(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.resumeSession: missing sessionId')
  if (typeof params.sdkSessionId !== 'string' || !params.sdkSessionId) throw new Error('claude.resumeSession: missing sdkSessionId')
  const record = records.get(sessionId)
  const given = isObject(params.options) ? params.options : {}
  // Earlier pages do not exist here: the agent hands over a conversation whole.
  if (given.historyBefore !== undefined) return { ok: true, sessionId, items: [], hasMore: false }
  const options = { ...givenOptions(record ?? remembered.get(sessionId)), ...given }
  if (typeof options.cwd !== 'string' || !options.cwd) throw new Error('claude.resumeSession: missing cwd')
  return begin(sessionId, options, params.sdkSessionId)
}

// A client opening its view of a session wants the timeline again and must not disturb the session.
export async function clientResume(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.clientResume: missing sessionId')
  const record = records.get(sessionId)
  if (!record) {
    if (params?.options?.historyBefore !== undefined) throw new Error('Resume the session before loading older history')
    if (typeof params.sdkSessionId !== 'string' || !params.sdkSessionId) throw new Error('claude.clientResume: missing sdkSessionId')
    return resume(params)
  }
  if (params?.options?.historyBefore !== undefined) return { ok: true, sessionId, items: [], hasMore: false, existed: true }
  const items = historyOf(record)
  sendEvent('claude:history', { sessionId, items })
  return {
    ok: true,
    found: true,
    itemCount: items.length,
    items,
    hasMore: false,
    sessionId,
    sdkSessionId: record.sdkSessionId,
    existed: true,
    alreadyLive: record.streaming === true,
  }
}

export async function stop(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.stopSession: missing sessionId')
  endWaitingStarts(sessionId)
  const record = records.get(sessionId)
  if (record) forget(record)
  return { ok: true, existed: Boolean(record) }
}

export async function reset(params) {
  const record = records.get(params?.sessionId)
  if (!record) return false
  forget(record)
  sendEvent('claude:session-reset', { sessionId: record.sessionId })
  return true
}

export async function reload(params) {
  const record = records.get(params?.sessionId)
  if (!record) throw new Error('Session not started')
  markCancelled(record, 'aborted')
  closeConnection(record)
  await openSession(record, record.sdkSessionId)
  emitStatus(record)
  return { ok: true, sessionId: record.sessionId, sdkSessionId: record.sdkSessionId }
}

export async function rest(params) {
  const record = records.get(params?.sessionId)
  if (!record) return false
  if (record.pendingSendCancel) record.pendingSendCancel.cancelled = true
  markCancelled(record, 'aborted')
  // A resting session keeps no process; the conversation is loaded again with the next message.
  closeConnection(record)
  record.isResting = true
  addMessage(record, 'system', 'Session is resting. Send a message to wake it up.')
  return true
}

export async function wake(params) {
  const record = records.get(params?.sessionId)
  if (!record) return false
  record.isResting = false
  return true
}

export const isResting = async (params) => records.get(params?.sessionId)?.isResting === true

function cancelTurn(record, reason) {
  const turn = markCancelled(record, reason)
  if (!turn) return
  cancelPermissions(record)
  // A turn the agent does not have yet ends here; one it has is ended by the agent's answer.
  if (!turn.sent) return
  record.connection?.notify('session/cancel', { sessionId: record.sdkSessionId })
  // An agent that does not end the turn loses its process; the next message loads the session again.
  turn.cancelTimer = setTimeout(() => {
    if (record.turn === turn) closeConnection(record)
  }, timeouts.cancelGrace)
  turn.cancelTimer.unref?.()
}

export async function abort(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.abortSession: missing sessionId')
  const record = records.get(sessionId)
  if (record?.pendingSendCancel) record.pendingSendCancel.cancelled = true
  if (record?.turn?.cancel) {
    // Asked to end before and still running: the agent's process is stopped instead.
    closeConnection(record)
  } else if (record?.turn) {
    cancelTurn(record, 'aborted')
  } else if (record) {
    // Without a running turn the client still gets its explicit signal.
    sendEvent('claude:turn-end', { sessionId, payload: { reason: 'aborted' } })
  }
  return { ok: true }
}

export async function interrupt(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.interruptTurn: missing sessionId')
  const record = records.get(sessionId)
  if (record?.pendingSendCancel) record.pendingSendCancel.cancelled = true
  if (!record?.turn || record.turn.cancel) return { ok: false, error: 'no active turn to interrupt' }
  cancelTurn(record, 'interrupted')
  return { ok: true }
}

export function state(params) {
  const record = records.get(String(params?.sessionId ?? ''))
  if (!record) return null
  return {
    active: record.active,
    permissionMode: record.permissionMode,
    model: record.model,
    effort: record.effort,
    ultracode: false,
    autoCompactWindow: null,
    codexSandboxMode: undefined,
    codexApprovalPolicy: undefined,
    messages: historyOf(record),
    isStreaming: record.streaming === true,
    meta: metaOf(record),
    streamingText: record.streamingText || '',
    streamingThinking: record.streamingThinking || '',
    pendingAskUser: null,
    pendingPermission: firstPending(record),
    ...(record.pendingPermissions.size > 1
      ? { pendingPermissions: Array.from(record.pendingPermissions.values(), entry => entry.data) }
      : {}),
    agent: agentInfoOf(record),
  }
}

export function meta(params) {
  const record = records.get(String(params?.sessionId ?? ''))
  return record ? metaOf(record) : null
}

export function contextUsage(params) {
  const record = records.get(params?.sessionId)
  const usage = record?.contextUsage
  if (!usage) return null
  return {
    categories: [{ name: 'Context', tokens: usage.used, color: '#8B5CF6' }],
    totalTokens: usage.used,
    maxTokens: usage.size,
    percentage: usage.size > 0 ? Math.round((usage.used / usage.size) * 100) : 0,
    model: record.model || 'unknown',
    ...(record.lastUsage ? { apiUsage: { ...record.lastUsage, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } : {}),
  }
}

async function setKind(params, kind, value) {
  const record = records.get(params?.sessionId)
  const control = record?.controls.find((item) => item.kind === kind)
  if (!control || typeof value !== 'string') return false
  await chooseControl(record, control, value)
  emitStatus(record)
  return true
}

export const setModel = (params) => setKind(params, 'model', params?.model)
export const setEffort = (params) => setKind(params, 'thought_level', params?.effort)

export function supportedModels(params) {
  const control = records.get(String(params?.sessionId ?? ''))?.controls.find((item) => item.kind === 'model')
  return (control?.options ?? []).map((option) => ({ value: option.value, displayName: option.name, description: option.description, source: 'agent' }))
}

export const supportedCommands = (params) => records.get(String(params?.sessionId ?? ''))?.commands ?? []

export function controls(params) {
  const record = records.get(String(params?.sessionId ?? ''))
  if (!record) return null
  return {
    agent: agentInfoOf(record),
    revision: record.controlsRevision,
    controls: record.controls.map(({ via: _via, ...control }) => control),
    // A client that looks at a running session asks for them here: the event is not sent twice.
    commands: record.commands,
    images: record.capabilities.promptCapabilities?.image === true,
  }
}

export async function setControl(params) {
  const record = records.get(String(params?.sessionId ?? ''))
  if (!record) throw new Error('Session not started')
  const control = record.controls.find((item) => item.id === params?.id)
  if (!control) throw new Error(`unknown setting: ${String(params?.id)}`)
  if (typeof params.value !== 'string') throw new Error('value must be one of the offered values')
  await chooseControl(record, control, params.value)
  emitStatus(record)
  return controls(params)
}

function finishPermission(record, toolUseId, entry, option) {
  record.pendingPermissions.delete(toolUseId)
  if (option === REFUSE_BY_CANCELLING) {
    // The agent offered no way to refuse, so the refusal ends the turn.
    entry.resolve(selected(null))
    cancelTurn(record, 'interrupted')
  } else {
    if (option.kind.startsWith('reject_') && record.turn) record.turn.denied = true
    entry.resolve(selected(option))
  }
  sendEvent('claude:permission-resolved', { sessionId: record.sessionId, toolUseId })
}

export async function resolvePermission(params) {
  const record = records.get(params?.sessionId)
  const toolUseId = params?.toolUseId
  const entry = record?.pendingPermissions.get(toolUseId)
  if (!entry) return false
  const option = chosenOption(entry.options, params.result)
  if (!option) throw new Error('claude.resolvePermission: the result stands for none of the offered options')
  finishPermission(record, toolUseId, entry, option)
  return true
}

// --- sending ---------------------------------------------------------------------------------

function promptBlocks(record, params) {
  const prompt = typeof params.prompt === 'string' ? params.prompt : ''
  const images = (Array.isArray(params.images) ? params.images : []).map(dataUrlToContentBlock).filter(Boolean)
  if (images.length && record.capabilities.promptCapabilities?.image !== true) {
    throw new SessionFailure('agent_failed', `${record.agent.name} does not take images.`)
  }
  return [
    ...images.map((image) => ({ type: 'image', mimeType: image.source.media_type, data: image.source.data })),
    ...(prompt || !images.length ? [{ type: 'text', text: prompt || ' ' }] : []),
  ]
}

// Shows what the user sent at once, also while it waits behind a running turn. Returns the row.
function echoUser(record, params) {
  if (params.suppressUserEcho === true) return null
  const prompt = typeof params.prompt === 'string' ? params.prompt : ''
  const count = Array.isArray(params.images) ? params.images.length : 0
  const content = typeof params.displayPrompt === 'string'
    ? params.displayPrompt
    : `${prompt}${count > 0 ? `\n[${count} image${count > 1 ? 's' : ''} attached]` : ''}`.replace(/^\n/, '')
  const message = {
    id: typeof params.clientMessageId === 'string' && params.clientMessageId ? params.clientMessageId : nextId('user'),
    sessionId: record.sessionId,
    role: 'user',
    content: content || ' ',
    timestamp: Date.now(),
  }
  appendSessionMessage(record, message)
  sendEvent('claude:message', { sessionId: record.sessionId, message })
  return message
}

// A message that was shown at once and then dropped before the agent had it leaves the timeline.
// The clients that show it are told by its row marked as not sent, which takes the row's place.
function withdrawEcho(record, message) {
  if (!message) return
  const index = record.messages.lastIndexOf(message)
  if (index !== -1) record.messages.splice(index, 1)
  sendEvent('claude:message', { sessionId: record.sessionId, message: { ...message, status: 'failed' } })
}

function endTurn(record, turn, outcome) {
  clearTimeout(turn.cancelTimer)
  const { sessionId } = record
  // A session that was stopped or reset meanwhile gets no more events: its clients have let go
  // of it, and its id may already belong to a new conversation.
  const gone = records.get(sessionId) !== record
  if (!gone) {
    cancelPermissions(record)
    flushAssistant(record.timeline)
    // Some ACP agents return end_turn without a reply when permission is denied.
    // Keep a real explanation, but never report an empty refusal as success.
    if (outcome.reason === 'completed' && turn.denied && !turn.result.trim()) {
      outcome = { reason: 'interrupted' }
    }
    closeOpenTools(record.timeline, outcome.reason === 'completed' ? 'completed' : 'error')
  }
  clearSessionStream(record)
  record.timeline.planId = null
  record.timeline.turn = null
  record.turn = null
  record.streaming = false
  clearRuntimeStatus(record)
  if (gone) return { ok: true, aborted: true }
  if (outcome.reason === 'error') {
    addMessage(record, 'system', `Error: ${outcome.error}`)
    sendEvent('claude:error', { sessionId, error: outcome.error })
    emitStatus(record)
    sendEvent('claude:turn-end', { sessionId, payload: { reason: 'error' } })
    return {
      ok: false,
      error: outcome.error,
      ...(outcome.code ? { code: outcome.code } : {}),
      ...(outcome.signIn ? { signIn: outcome.signIn } : {}),
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    }
  }
  record.totalUsage = { ...(record.totalUsage ?? {}), numTurns: (record.totalUsage?.numTurns ?? 0) + 1 }
  if (outcome.reason === 'completed') {
    if (outcome.stopReason && outcome.stopReason !== 'end_turn') {
      addMessage(record, 'system', `${record.agent.name} ended the turn early (${outcome.stopReason}).`)
    }
    sendEvent('claude:result', {
      sessionId,
      result: { subtype: 'success', result: turn.result, stop_reason: outcome.stopReason ?? null, session_id: record.sdkSessionId, duration_ms: Date.now() - turn.startedAt },
    })
  }
  emitStatus(record)
  sendEvent('claude:turn-end', {
    sessionId,
    payload: {
      reason: outcome.reason,
      ...(outcome.reason === 'completed' ? { result: turn.result } : {}),
      sdkSessionId: record.sdkSessionId,
    },
  })
  return outcome.reason === 'completed' ? { ok: true } : { ok: true, aborted: true }
}

async function runTurn(record, params, onAccepted) {
  const turn = { cancel: null, cancelTimer: null, result: '', startedAt: Date.now(), sent: false, wake: null }
  const cancelled = new Promise((resolve) => { turn.wake = resolve })
  record.turn = turn
  record.timeline.turn = turn
  record.streaming = true
  record.isResting = false
  let outcome
  try {
    // A session without a process (it rested, or its agent stopped) gets one first. Cancelling
    // does not wait for that: the process keeps starting for the next message.
    if (!record.ready) setRuntimeStatus(record, 'starting')
    const connection = await Promise.race([ensureConnected(record), cancelled])
    if (!turn.cancel) {
      const prompt = promptBlocks(record, params)
      setRuntimeStatus(record, 'waiting_for_api')
      const answer = connection.request('session/prompt', { sessionId: record.sdkSessionId, prompt })
      turn.sent = true
      onAccepted()
      const result = await answer
      const usage = result?.usage
      if (isObject(usage) && Number.isFinite(usage.inputTokens) && Number.isFinite(usage.outputTokens)) {
        record.lastUsage = { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens }
        record.totalUsage = {
          ...(record.totalUsage ?? {}),
          input_tokens: (record.totalUsage?.input_tokens ?? 0) + usage.inputTokens,
          output_tokens: (record.totalUsage?.output_tokens ?? 0) + usage.outputTokens,
        }
      }
      outcome = result?.stopReason === 'cancelled' || turn.cancel
        ? { reason: turn.cancel ?? 'aborted' }
        : { reason: 'completed', stopReason: result?.stopReason }
    }
  } catch (error) {
    const failure = asFailure(record, error)
    outcome = { reason: 'error', error: failure.message, code: failure.code, signIn: failure.signIn, detail: failure.detail }
  }
  return endTurn(record, turn, turn.cancel ? { reason: turn.cancel } : outcome)
}

function duplicateResult(request) {
  if (request.status === 'pending') return { ok: true, duplicate: true, pending: true }
  if (request.status === 'rejected') throw new Error(request.error || 'previous send failed')
  return isObject(request.result) ? { ...request.result, duplicate: true } : { ok: true, duplicate: true, result: request.result }
}

export async function send(params) {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('claude.sendMessage: missing sessionId')
  let record = records.get(sessionId)
  if (!record) {
    // The session was stopped or reset: the message opens a new conversation in the same folder.
    const before = remembered.get(sessionId)
    if (!before) throw new Error(`claude.sendMessage(${short(sessionId)}): session has no cwd; startSession must be called with options.cwd`)
    const { sdkSessionId: _earlier, ...options } = before.options
    record = newRecord(sessionId, before.agent, options)
    records.set(sessionId, record)
    remembered.delete(sessionId)
  }
  const requestId = typeof params.clientMessageId === 'string' && params.clientMessageId.trim() ? params.clientMessageId : null
  if (requestId) {
    const existing = record.clientMessageRequests.get(requestId)
    if (existing) return duplicateResult(existing)
    while (record.clientMessageRequests.size >= MAX_CLIENT_MESSAGE_REQUESTS) {
      const settled = [...record.clientMessageRequests].find(([, request]) => request.status !== 'pending')?.[0]
      if (settled === undefined) break
      record.clientMessageRequests.delete(settled)
    }
    record.clientMessageRequests.set(requestId, { status: 'pending', acceptedAt: Date.now() })
  }
  const echo = echoUser(record, params)
  const wasQueued = Boolean(record.sendQueue)
  const cancelToken = { cancelled: false }
  record.pendingSendCancel = cancelToken
  let markAccepted
  let acknowledged = false
  const accepted = new Promise((resolve) => { markAccepted = resolve })
  const run = (record.sendQueue || Promise.resolve()).catch(() => {}).then(() => {
    // A stopped session tells nothing more (see endTurn); its clients let go of it.
    if (records.get(sessionId) !== record) return { ok: false, error: 'session stopped' }
    if (cancelToken.cancelled) {
      withdrawEcho(record, echo)
      return { ok: false, cancelled: true }
    }
    return runTurn(record, params, () => {
      acknowledged = true
      markAccepted()
    })
  })
  const queued = run.finally(() => {
    if (record.sendQueue === queued) record.sendQueue = null
  })
  record.sendQueue = queued
  if (requestId) {
    const request = record.clientMessageRequests.get(requestId)
    queued.then(
      (result) => Object.assign(request, { status: 'fulfilled', result, completedAt: Date.now() }),
      (error) => Object.assign(request, { status: 'rejected', error: error?.message ?? String(error), completedAt: Date.now() }),
    )
  }
  // Nobody awaits the turn once the acknowledgement went out, so a failure that the turn did not
  // report itself is reported here.
  queued.catch((error) => {
    if (!acknowledged) return
    const message = error?.message ?? String(error)
    logWarn(`[acp] ${record.agent.id} ${short(sessionId)}: turn failed after it was accepted: ${message}`)
    sendEvent('claude:error', { sessionId, error: message })
    sendEvent('claude:turn-end', { sessionId, payload: { reason: 'error' } })
  })
  // The answer is "the agent has the message", or the real outcome when it never got that far.
  return Promise.race([accepted.then(() => ({ ok: true, accepted: true, queued: wasQueued })), queued])
}

// --- earlier conversations of a folder -------------------------------------------------------

export async function listSessions(params) {
  const agent = agentById(params?.id)
  const cwd = typeof params?.cwd === 'string' ? params.cwd : ''
  if (!agent || !cwd) return []
  const launch = resolveAgent(agent)
  if (!launch.path || !isDirectory(cwd)) return []
  const connection = new AcpConnection({ command: launch.path, args: launch.args, cwd, env: launch.env, label: agent.name })
  try {
    const init = await connection.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'better-agent-terminal', title: 'Better Agent Terminal', version: process.env.BAT_APP_VERSION || '0.0.0' },
    }, { timeoutMs: timeouts.initialize })
    if (init?.protocolVersion !== 1 || !isObject(init.agentCapabilities?.sessionCapabilities?.list)) return []
    const found = []
    let cursor
    for (let page = 0; page < 5 && found.length < MAX_LISTED_SESSIONS; page += 1) {
      const result = await connection.request('session/list', { cwd, ...(cursor ? { cursor } : {}) }, { timeoutMs: timeouts.initialize })
      for (const item of Array.isArray(result?.sessions) ? result.sessions : []) {
        if (typeof item?.sessionId !== 'string') continue
        const time = Date.parse(item.updatedAt ?? '')
        found.push({ sdkSessionId: item.sessionId, timestamp: Number.isFinite(time) ? time : 0, preview: String(item.title ?? ''), messageCount: 0 })
      }
      cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null
      if (!cursor) break
    }
    return found.sort((a, b) => b.timestamp - a.timestamp).slice(0, MAX_LISTED_SESSIONS)
  } catch (error) {
    logWarn(`[acp] ${agent.id}: sessions of ${cwd} not listed: ${error?.message ?? error}`)
    return []
  } finally {
    connection.close()
  }
}

export function __sessionsForTests() {
  return { records, remembered, leaving, starting }
}
