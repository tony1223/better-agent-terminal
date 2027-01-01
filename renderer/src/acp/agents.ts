import { host } from '../host-api'
import { isAcpAgentPreset } from './agent-presets'
import { commandsOf, type AgentCommand } from './agent-timeline'

export interface OfferedAgent {
  id: string
  name: string
  presets: string[]
  available: boolean
  signIn: string
}

export interface AgentControlOption {
  value: string
  name: string
  description: string
}

export interface AgentControl {
  id: string
  kind: string
  name: string
  description: string
  value: string | null
  options: AgentControlOption[]
}

export interface AgentControls {
  revision: number
  controls: AgentControl[]
  /** The commands the agent has published for this session. */
  commands: AgentCommand[]
  /** The agent takes images with a message. */
  images: boolean
}

export interface AgentConversation {
  sdkSessionId: string
  timestamp: number
  preview: string
}

const call = (op: 'list' | 'sessions' | 'controls' | 'setControl', params?: Record<string, unknown>): Promise<unknown> =>
  host.acp.call(op, params)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function agentsOf(value: unknown): OfferedAgent[] {
  if (!Array.isArray(value)) return []
  const agents: OfferedAgent[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue
    agents.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name ? item.name : item.id,
      presets: texts(item.presets),
      available: item.available === true,
      signIn: typeof item.signIn === 'string' ? item.signIn : '',
    })
  }
  return agents
}

function controlsOf(value: unknown): AgentControls | null {
  if (!isRecord(value)) return null
  const controls: AgentControl[] = []
  for (const item of Array.isArray(value.controls) ? value.controls : []) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const options: AgentControlOption[] = []
    for (const option of Array.isArray(item.options) ? item.options : []) {
      if (!isRecord(option) || typeof option.value !== 'string') continue
      options.push({
        value: option.value,
        name: typeof option.name === 'string' && option.name ? option.name : option.value,
        description: typeof option.description === 'string' ? option.description : '',
      })
    }
    if (!options.length) continue
    controls.push({
      id: item.id,
      kind: typeof item.kind === 'string' ? item.kind : 'other',
      name: typeof item.name === 'string' && item.name ? item.name : item.id,
      description: typeof item.description === 'string' ? item.description : '',
      value: typeof item.value === 'string' ? item.value : null,
      options,
    })
  }
  return {
    revision: typeof value.revision === 'number' ? value.revision : 0,
    controls,
    commands: commandsOf(value.commands),
    images: value.images === true,
  }
}

// Several workspaces can open at once. Share the in-flight lookup but always
// re-check before starting a persisted terminal or retrying an installation.
let lookup: Promise<OfferedAgent[]> | null = null

export function listAcpAgents(): Promise<OfferedAgent[]> {
  return lookup ??= call('list').then(agentsOf, () => []).finally(() => { lookup = null })
}

export async function withOfferedAgentPresets<T>(supported: T): Promise<T> {
  if (!Array.isArray(supported)) return supported
  const agents = await listAcpAgents()
  const presets = agents.filter(agent => agent.available).flatMap(agent => agent.presets).filter(isAcpAgentPreset)
  return [...supported.filter(item => !isAcpAgentPreset(item)), ...new Set(presets)] as T
}

export async function listAgentConversations(id: string, cwd: string): Promise<AgentConversation[]> {
  const found = await call('sessions', { id, cwd })
  const conversations: AgentConversation[] = []
  for (const item of Array.isArray(found) ? found : []) {
    if (!isRecord(item) || typeof item.sdkSessionId !== 'string' || !item.sdkSessionId) continue
    conversations.push({
      sdkSessionId: item.sdkSessionId,
      timestamp: typeof item.timestamp === 'number' ? item.timestamp : 0,
      preview: typeof item.preview === 'string' ? item.preview : '',
    })
  }
  return conversations
}

export const agentControls = async (sessionId: string): Promise<AgentControls | null> =>
  controlsOf(await call('controls', { sessionId }))

export const setAgentControl = async (sessionId: string, id: string, value: string): Promise<AgentControls | null> =>
  controlsOf(await call('setControl', { sessionId, id, value }))

// --- the terminal's lifecycle, called from the workspace ---------------------------------------

type AgentTerminal = { id: string; agentPreset?: string } | null | undefined

/**
 * Closing a terminal of these agents ends its session. The rest of closing stays the workspace's:
 * it removes the terminal and, when asked to, its worktree.
 */
export function stopAcpAgentTerminal(terminal: AgentTerminal): void {
  if (!terminal || !isAcpAgentPreset(terminal.agentPreset)) return
  void Promise.resolve(host.claude.stopSession(terminal.id)).catch(() => {})
}

const restarters = new Map<string, () => void>()

/** The panel of a terminal says how that terminal is restarted while the panel is shown. */
export function onAcpAgentRestart(terminalId: string, restart: () => void): () => void {
  restarters.set(terminalId, restart)
  return () => { if (restarters.get(terminalId) === restart) restarters.delete(terminalId) }
}

/**
 * Restarts a terminal of these agents and says whether it was one. The panel knows the
 * conversation and the worktree, so it does the restart; without a panel the session is ended and
 * the conversation is loaded again when the terminal is next shown.
 */
export function restartAcpAgentTerminal(terminal: AgentTerminal): boolean {
  if (!terminal || !isAcpAgentPreset(terminal.agentPreset)) return false
  const restart = restarters.get(terminal.id)
  if (restart) restart()
  else stopAcpAgentTerminal(terminal)
  return true
}
