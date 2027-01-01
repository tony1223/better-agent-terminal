// What the events of one agent session make of its timeline. Plain data in, plain data out: no
// React and no host here, so every rule can be tested on its own.

import {
  isToolCall,
  normalizeMessageItem,
  normalizeMessageItems,
  type ClaudeMessage,
  type ClaudeToolCall,
} from '../types/claude-agent'

export interface AgentDiff {
  path: string
  /** null: the file did not exist before. */
  oldText: string | null
  newText: string
  truncated: boolean
}

export interface AgentPlanEntry {
  content: string
  priority: string
  status: string
}

/** A tool row as these agents report it: the row every agent has, and what only they add. */
export type AgentToolCall = ClaudeToolCall & { title?: unknown; diffs?: unknown; locations?: unknown }
export type AgentItem = ClaudeMessage | AgentToolCall

export interface AgentPermissionOption {
  optionId: string
  name: string
  kind: string
}

export interface AgentPermission {
  toolUseId: string
  toolName: string
  title: string
  input: Record<string, unknown>
  options: AgentPermissionOption[]
}

export interface AgentCommand {
  name: string
  description: string
  argumentHint: string
}

export interface AgentMeta {
  model: string | null
  /** The conversation's id at the agent; the terminal keeps it to load the conversation again. */
  sdkSessionId: string | null
  contextTokens: number
  contextWindow: number
  inputTokens: number
  outputTokens: number
  totalCost: number
  numTurns: number
  /** Changes whenever what the agent offers to choose from changed. */
  controlsRevision: number
  agentVersion: string | null
}

export interface AgentTimeline {
  items: AgentItem[]
  streamingText: string
  streamingThinking: string
  /** A turn is in flight. */
  running: boolean
  /** What the running turn waits for: 'starting' (the agent's program) or 'waiting_for_api'. */
  runtimeStatus: string | null
  /** Prompts the agent waits on, oldest first. */
  permissions: AgentPermission[]
  commands: AgentCommand[]
  meta: AgentMeta | null
}

export const EMPTY_TIMELINE: AgentTimeline = {
  items: [],
  streamingText: '',
  streamingThinking: '',
  running: false,
  runtimeStatus: null,
  permissions: [],
  commands: [],
  meta: null,
}

export type AgentEvent =
  | { type: 'snapshot'; state: unknown; missed?: AgentEvent[] }
  | { type: 'history'; items: unknown }
  | { type: 'message'; message: unknown }
  | { type: 'toolUse'; toolCall: unknown }
  | { type: 'toolResult'; result: unknown; at: number }
  | { type: 'stream'; data: unknown }
  | { type: 'status'; meta: unknown }
  | { type: 'turnEnd' }
  | { type: 'error'; error: unknown; at: number }
  | { type: 'permissionRequest'; data: unknown }
  | { type: 'permissionResolved'; toolUseId: unknown }
  | { type: 'commands'; commands: unknown }
  | { type: 'reset' }
  | { type: 'sending'; id: string; content: string; at: number }
  | { type: 'sendFailed'; id: string; error: string; at: number }
  /** The host answered that the message never reached the agent. */
  | { type: 'notSent'; id: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

function metaOf(value: unknown): AgentMeta | null {
  if (!isRecord(value)) return null
  const count = (key: string): number => {
    const found = value[key]
    return typeof found === 'number' && Number.isFinite(found) ? found : 0
  }
  const agent = isRecord(value.agent) ? value.agent : {}
  return {
    model: text(value.model) || null,
    sdkSessionId: text(value.sdkSessionId) || null,
    contextTokens: count('contextTokens'),
    contextWindow: count('contextWindow'),
    inputTokens: count('inputTokens'),
    outputTokens: count('outputTokens'),
    totalCost: count('totalCost'),
    numTurns: count('numTurns'),
    controlsRevision: count('agentControlsRevision'),
    agentVersion: text(agent.version) || null,
  }
}

function permissionOf(value: unknown): AgentPermission | null {
  if (!isRecord(value) || !text(value.toolUseId)) return null
  const options: AgentPermissionOption[] = []
  for (const option of Array.isArray(value.options) ? value.options : []) {
    if (!isRecord(option) || !text(option.optionId)) continue
    options.push({ optionId: text(option.optionId), name: text(option.name) || text(option.optionId), kind: text(option.kind) })
  }
  return {
    toolUseId: text(value.toolUseId),
    toolName: text(value.toolName) || 'other',
    title: text(value.title),
    input: isRecord(value.input) ? value.input : {},
    options,
  }
}

export function commandsOf(value: unknown): AgentCommand[] {
  const commands: AgentCommand[] = []
  for (const item of Array.isArray(value) ? value : []) {
    if (!isRecord(item) || !text(item.name)) continue
    // A name is what follows the slash, whether or not the agent wrote the slash.
    const name = text(item.name).replace(/^\/+/, '')
    if (name) commands.push({ name, description: text(item.description), argumentHint: text(item.argumentHint) })
  }
  return commands
}

/** The commands a message that is being typed can still become: a slash and the start of a name. */
export function commandsFor(typed: string, commands: AgentCommand[]): AgentCommand[] {
  if (!/^\/\S*$/.test(typed)) return []
  const start = typed.slice(1).toLowerCase()
  return commands.filter(command => command.name.toLowerCase().startsWith(start))
}

function lastIndexOfId(items: AgentItem[], id: string, tool: boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].id === id && isToolCall(items[index]) === tool) return index
  }
  return -1
}

// An item with an id that is there replaces that item; any other is added at the end.
function withItem(items: AgentItem[], item: AgentItem): AgentItem[] {
  const index = lastIndexOfId(items, item.id, isToolCall(item))
  if (index < 0) return [...items, item]
  const next = items.slice()
  next[index] = item
  return next
}

const systemMessage = (id: string, content: string, at: number): ClaudeMessage =>
  ({ id, sessionId: '', role: 'system', content, timestamp: at })

const errorText = (error: unknown): string => `Error: ${text(error) || 'unknown error'}`

const isSystemRow = (item: AgentItem | undefined, content: string): boolean =>
  item !== undefined && !isToolCall(item) && item.role === 'system' && item.content === content

const hasMessage = (items: AgentItem[], message: unknown): boolean =>
  isRecord(message) && !isToolCall(message) && lastIndexOfId(items, text(message.id), false) >= 0

export function reduceTimeline(timeline: AgentTimeline, event: AgentEvent): AgentTimeline {
  switch (event.type) {
    case 'snapshot': {
      // The whole state of a session, as the host has it: nothing of ours is older than it.
      const state = isRecord(event.state) ? event.state : {}
      const meta = isRecord(state.meta) ? state.meta : {}
      // The sidecar includes the full queue when more than one request is pending.
      const pending = Array.isArray(state.pendingPermissions) ? state.pendingPermissions : [state.pendingPermission]
      const permissions = pending.map(permissionOf).filter((item): item is AgentPermission => item !== null)
      let next: AgentTimeline = {
        ...EMPTY_TIMELINE,
        items: normalizeMessageItems(state.messages),
        streamingText: text(state.streamingText),
        streamingThinking: text(state.streamingThinking),
        running: state.isStreaming === true || meta.isStreaming === true,
        runtimeStatus: text(meta.runtimeStatus) || null,
        permissions,
        meta: metaOf(state.meta),
      }
      // What the session said while its state was being read may or may not be in that state.
      // Said again in the same order, most of it ends the same either way. The rest is left out:
      // streamed words, which would be added twice (the message they become shows them anyway);
      // a message the state has, which would end the words streamed after it; and an error the
      // state tells, which may have rows after it by now. What was said before the session was
      // let go of belongs to the conversation that ended there.
      const missed = event.missed ?? []
      const from = missed.map(item => item.type).lastIndexOf('reset') + 1
      for (const item of missed.slice(from)) {
        if (item.type === 'stream' || item.type === 'snapshot') continue
        if (item.type === 'message' && hasMessage(next.items, item.message)) continue
        if (item.type === 'error' && next.items.some(row => isSystemRow(row, errorText(item.error)))) continue
        next = reduceTimeline(next, item)
      }
      return next
    }
    case 'history':
      return Array.isArray(event.items) ? { ...timeline, items: normalizeMessageItems(event.items) } : timeline
    case 'message': {
      const message = normalizeMessageItem(event.message)
      if (!message || isToolCall(message)) return timeline
      const items = withItem(timeline.items, message)
      // The agent's words arrive as a stream and then once more as the message they became.
      return message.role === 'assistant'
        ? { ...timeline, items, streamingText: '', streamingThinking: '' }
        : { ...timeline, items }
    }
    case 'toolUse': {
      const toolCall = normalizeMessageItem(event.toolCall)
      return toolCall && isToolCall(toolCall) ? { ...timeline, items: withItem(timeline.items, toolCall) } : timeline
    }
    case 'toolResult': {
      const result = isRecord(event.result) ? event.result : {}
      const index = lastIndexOfId(timeline.items, text(result.id), true)
      if (index < 0) return timeline
      const row: AgentToolCall = { ...(timeline.items[index] as AgentToolCall) }
      if (typeof result.title === 'string') row.title = result.title
      if (typeof result.toolName === 'string' && result.toolName) row.toolName = result.toolName
      if (isRecord(result.input)) row.input = result.input
      if (Array.isArray(result.locations)) row.locations = result.locations
      if (typeof result.result === 'string') row.result = result.result
      if (Array.isArray(result.diffs)) row.diffs = result.diffs
      if (result.status === 'completed' || result.status === 'error') {
        row.status = result.status
        row.completedAt = event.at
      }
      const items = timeline.items.slice()
      items[index] = row
      return { ...timeline, items }
    }
    case 'stream': {
      const data = isRecord(event.data) ? event.data : {}
      if (typeof data.text === 'string' && data.text) {
        return { ...timeline, running: true, streamingText: timeline.streamingText + data.text }
      }
      if (typeof data.thinking === 'string' && data.thinking) {
        return { ...timeline, running: true, streamingThinking: timeline.streamingThinking + data.thinking }
      }
      return timeline
    }
    case 'status': {
      const meta = metaOf(event.meta)
      if (!meta || !isRecord(event.meta)) return timeline
      return {
        ...timeline,
        meta,
        running: event.meta.isStreaming === true,
        runtimeStatus: text(event.meta.runtimeStatus) || null,
      }
    }
    case 'turnEnd':
      // Whatever the turn still streamed has become a message by now, and no prompt outlives it.
      return { ...timeline, running: false, runtimeStatus: null, streamingText: '', streamingThinking: '', permissions: [] }
    case 'error': {
      const content = errorText(event.error)
      // A failed turn says so in the timeline itself before this event; anything else says it here.
      if (isSystemRow(timeline.items[timeline.items.length - 1], content)) return timeline
      return { ...timeline, items: [...timeline.items, systemMessage(`error-${event.at}-${timeline.items.length}`, content, event.at)] }
    }
    case 'permissionRequest': {
      const permission = permissionOf(event.data)
      if (!permission || timeline.permissions.some(item => item.toolUseId === permission.toolUseId)) return timeline
      return { ...timeline, permissions: [...timeline.permissions, permission] }
    }
    case 'permissionResolved': {
      const permissions = timeline.permissions.filter(item => item.toolUseId !== event.toolUseId)
      return permissions.length === timeline.permissions.length ? timeline : { ...timeline, permissions }
    }
    case 'commands':
      return { ...timeline, commands: commandsOf(event.commands) }
    case 'reset':
      return EMPTY_TIMELINE
    case 'sending':
      // Shown at once; the session's own copy of the message has the same id and replaces it.
      return {
        ...timeline,
        items: withItem(timeline.items, { id: event.id, sessionId: '', role: 'user', content: event.content, timestamp: event.at, status: 'sending' }),
      }
    case 'sendFailed': {
      const index = lastIndexOfId(timeline.items, event.id, false)
      const items = timeline.items.slice()
      const message = index < 0 ? null : (items[index] as ClaudeMessage)
      // A message the session has taken is not marked: its failure is told by the session.
      if (message?.status === 'sending') items[index] = { ...message, status: 'failed' }
      items.push(systemMessage(`error-${event.at}-${items.length}`, `Error: ${event.error}`, event.at))
      return { ...timeline, items }
    }
    case 'notSent': {
      // Marked also when the session's copy has taken the row's place: the session took the
      // message, but dropped it before the agent had it. Why is the session's to tell, if anything.
      const index = lastIndexOfId(timeline.items, event.id, false)
      const message = index < 0 ? null : (timeline.items[index] as ClaudeMessage)
      if (message?.role !== 'user' || message.status === 'failed') return timeline
      const items = timeline.items.slice()
      items[index] = { ...message, status: 'failed' }
      return { ...timeline, items }
    }
  }
}

// --- reading a tool row ------------------------------------------------------------------------

export function diffsOf(tool: AgentToolCall): AgentDiff[] {
  const diffs: AgentDiff[] = []
  for (const item of Array.isArray(tool.diffs) ? tool.diffs : []) {
    if (!isRecord(item) || !text(item.path) || typeof item.newText !== 'string') continue
    diffs.push({
      path: text(item.path),
      oldText: typeof item.oldText === 'string' ? item.oldText : null,
      newText: item.newText,
      truncated: item.truncated === true,
    })
  }
  return diffs
}

export function planEntriesOf(tool: AgentToolCall): AgentPlanEntry[] {
  if (tool.toolName !== 'plan') return []
  const entries: AgentPlanEntry[] = []
  for (const item of Array.isArray(tool.input.entries) ? tool.input.entries : []) {
    if (!isRecord(item)) continue
    entries.push({ content: text(item.content), priority: text(item.priority) || 'medium', status: text(item.status) || 'pending' })
  }
  return entries
}

/** The places a tool row names, as "path" or "path:line". */
export function locationsOf(tool: { locations?: unknown }): string[] {
  const places: string[] = []
  for (const item of Array.isArray(tool.locations) ? tool.locations : []) {
    if (!isRecord(item) || !text(item.path)) continue
    places.push(typeof item.line === 'number' && Number.isFinite(item.line) ? `${text(item.path)}:${item.line}` : text(item.path))
  }
  return places
}

/** The one line that says what a tool row, or a prompt about one, is about. */
export function toolSummary(tool: { title?: unknown; input: Record<string, unknown>; locations?: unknown }): string {
  const title = text(tool.title).trim()
  if (title) return title
  for (const key of ['command', 'description', 'path', 'file_path', 'query', 'url']) {
    const value = tool.input[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return locationsOf(tool)[0] ?? ''
}

export interface TimelineFilter {
  user: boolean
  assistant: boolean
  tool: boolean
  thinking: boolean
}

/** Whether a row is shown under the timeline's four switches. */
export function isShown(item: AgentItem, filter: TimelineFilter): boolean {
  if (isToolCall(item)) return filter.tool
  if (item.role === 'user') return filter.user
  if (item.role === 'assistant') return (filter.assistant && Boolean(item.content)) || (filter.thinking && Boolean(item.thinking))
  return true
}
