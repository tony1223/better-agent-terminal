import { host } from '../host-api'
import { settingsStore } from '../stores/settings-store'
import { workspaceStore } from '../stores/workspace-store'
import { isAcpWorktreePreset } from './agent-presets'
import { listAcpAgents, type OfferedAgent } from './agents'

/**
 * Why a session could not be opened. not_offered (the host of this window does not have the
 * agent), worktree_failed and start_failed are said here; the others are the host's own.
 */
export const FAILURE_CODES = [
  'not_offered', 'already_open', 'agent_not_found', 'sign_in_required', 'folder_not_found', 'model_not_offered',
  'worktree_failed', 'start_failed', 'agent_failed',
] as const

export interface SessionFailure {
  /** One of FAILURE_CODES, or a code of a newer host, which is shown as agent_failed. */
  code: string
  message: string
  /** What the user runs in a terminal to sign in, when that is what is missing. */
  signIn: string
}

export type OpenedSession =
  | {
    ok: true
    agent: OfferedAgent
    state: Record<string, unknown>
    /** The conversation that was asked for could not be loaded, so a new one runs in its place. */
    notLoaded: boolean
  }
  | { ok: false; agent: OfferedAgent | null; failure: SessionFailure }

/**
 * Which conversation the terminal is to show: 'kept' is the session that is running or, without
 * one, the conversation the terminal had; 'restarted' ends the agent's program first and loads
 * that conversation again; 'new' leaves it for a new one; an id loads that conversation.
 */
export type Conversation = 'kept' | 'restarted' | 'new' | { load: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (isRecord(error)) return text(error.message) || text(error.error) || JSON.stringify(error)
  return String(error)
}

const failed = (agent: OfferedAgent | null, code: string, message: string, signIn = ''): OpenedSession =>
  ({ ok: false, agent, failure: { code, message, signIn } })

// A failed probe does not establish that a terminal is free to start another session.
export async function liveState(terminalId: string, agentId?: string): Promise<Record<string, unknown> | null> {
  const state: unknown = await host.claude.getSessionState(terminalId)
  if (!isRecord(state) || !isRecord(state.agent)) return null
  if (agentId && state.agent.id !== agentId) throw new Error('A different agent owns this terminal.')
  return state
}

// The folder a session works in. A worktree preset works in a git worktree of its own: made
// once, before the first start, and from then on the terminal's folder. A worktree that cannot
// be made fails the start, so a session never runs in the shared folder by accident.
async function sessionFolder(terminalId: string): Promise<
  { cwd: string; worktree: { worktreePath: string; worktreeBranch?: string } | null } | { failure: string }
> {
  const state = workspaceStore.getState()
  const terminal = state.terminals.find(item => item.id === terminalId)
  const workspace = state.workspaces.find(item => item.id === terminal?.workspaceId)
  const cwd = terminal?.cwd || workspace?.folderPath || ''
  if (!terminal || !isAcpWorktreePreset(terminal.agentPreset)) return { cwd, worktree: null }
  const repository = workspace?.folderPath || cwd
  if (terminal.worktreePath) {
    // Re-register a restored worktree with the native manager before using it.
    const restored = await host.worktree.rehydrate(terminalId, repository, terminal.worktreePath, terminal.worktreeBranch ?? '')
    if (restored?.success !== true) return { failure: text(restored?.error) }
    return { cwd: terminal.worktreePath, worktree: { worktreePath: terminal.worktreePath, worktreeBranch: terminal.worktreeBranch } }
  }
  let made: unknown
  try {
    made = await host.worktree.create(terminalId, repository, settingsStore.getSettings().worktreePnpmInstallEnabled === true)
  } catch (error) {
    return { failure: messageOf(error) }
  }
  if (!isRecord(made) || made.success !== true || !text(made.worktreePath)) {
    return { failure: isRecord(made) ? text(made.error) : '' }
  }
  const worktreePath = text(made.worktreePath)
  const worktreeBranch = text(made.branchName) || undefined
  if (!workspaceStore.getState().terminals.some(item => item.id === terminalId)) {
    // The terminal was closed while its worktree was being made. Closing it could not remove
    // what it did not know of yet, and nothing was done in the worktree.
    await Promise.resolve(host.worktree.remove(terminalId, true)).catch(() => {})
    return { failure: 'The terminal was closed.' }
  }
  workspaceStore.updateTerminalCwd(terminalId, worktreePath)
  workspaceStore.setTerminalWorktreeInfo(terminalId, worktreePath, worktreeBranch)
  return { cwd: worktreePath, worktree: { worktreePath, worktreeBranch } }
}

async function open(terminalId: string, conversation: Conversation): Promise<OpenedSession> {
  const original = workspaceStore.getState().terminals.find(item => item.id === terminalId)
  const preset = original?.agentPreset
  // Never fall through to Claude on profiles without an ACP runtime.
  const agent = preset && (await listAcpAgents()).find(item => item.presets.includes(preset))
  if (!agent) return failed(null, 'not_offered', '')
  if (!agent.available) return failed(agent, 'agent_not_found', '')

  const load = isRecord(conversation) ? conversation.load : conversation === 'new' ? undefined : original?.sdkSessionId
  const owner = workspaceStore.findSdkSessionOwner(load, preset, terminalId)
  if (owner) {
    workspaceStore.setFocusedTerminal(owner.id)
    return failed(agent, 'already_open', owner.alias || owner.title)
  }

  if (conversation === 'kept') {
    const state = await liveState(terminalId, agent.id)
    if (state) return { ok: true, agent, state, notLoaded: false }
  } else if (conversation === 'restarted' || conversation === 'new') {
    // Starting an existing session is idempotent. Stop or reset explicitly first.
    try {
      if (conversation === 'restarted') await host.claude.stopSession(terminalId)
      else await host.claude.resetSession(terminalId)
    } catch (error) {
      return failed(agent, 'start_failed', messageOf(error))
    }
    if (conversation === 'new') workspaceStore.setTerminalSdkSessionId(terminalId, undefined)
  }

  const folder = await sessionFolder(terminalId)
  if ('failure' in folder) return failed(agent, 'worktree_failed', folder.failure)
  // Read after the worktree step, which may have taken a while.
  const terminal = workspaceStore.getState().terminals.find(item => item.id === terminalId)
  if (!terminal || terminal.agentPreset !== preset) return failed(agent, 'start_failed', 'The terminal was closed.')

  let started: unknown
  try {
    started = await host.claude.startSession(terminalId, {
      cwd: folder.cwd,
      agentPreset: terminal.agentPreset,
      permissionMode: 'default',
      ...(terminal.model ? { model: terminal.model } : {}),
      // Load during startup so long transcripts use the longer start timeout.
      ...(load ? { sdkSessionId: load } : {}),
      ...(folder.worktree ? { useWorktree: true, ...folder.worktree } : {}),
    })
  } catch (error) {
    return failed(agent, 'start_failed', messageOf(error))
  }
  if (!isRecord(started) || started.ok !== true) {
    const refused = isRecord(started) ? started : {}
    return failed(agent, text(refused.code) || 'agent_failed', text(refused.error), text(refused.signIn) || agent.signIn)
  }
  workspaceStore.setTerminalSdkSessionId(terminalId, text(started.sdkSessionId) || undefined)
  const state = await liveState(terminalId, agent.id)
  return state
    ? { ok: true, agent, state, notLoaded: started.stale === true }
    : failed(agent, 'start_failed', 'The session was started, but the host does not show it.')
}

const opening = new Map<string, Promise<unknown>>()

// Serialize opens per tab so rapid remounts do not create a second session or worktree.
export function openAgentSession(terminalId: string, conversation: Conversation = 'kept'): Promise<OpenedSession> {
  const before = opening.get(terminalId) ?? Promise.resolve()
  const next = before.then(() => open(terminalId, conversation).catch(error => failed(null, 'start_failed', messageOf(error))))
  opening.set(terminalId, next)
  void next.then(() => { if (opening.get(terminalId) === next) opening.delete(terminalId) })
  return next
}

export type HandOver = { kind: 'sent' } | { kind: 'waiting' } | { kind: 'notSent' } | { kind: 'failed'; error: string }

const HOST_STOPPED_WAITING = /^sidecar: timeout waiting for /

export async function handOverMessage(
  terminalId: string, words: string, images: string[], id: string, { queued = false }: { queued?: boolean } = {},
): Promise<HandOver> {
  let answer: unknown
  try {
    answer = await host.claude.sendMessage(terminalId, words, images.length ? images : undefined, undefined, { id })
  } catch (error) {
    const message = messageOf(error)
    // The sidecar can still deliver a queued message after the invoke timeout.
    // Wait for the session event instead of offering to send it twice.
    if (queued && HOST_STOPPED_WAITING.test(message)) return { kind: 'waiting' }
    return { kind: 'failed', error: message }
  }
  // The host answers "not ok" only for a message the agent never got: dropped while it waited
  // behind a turn, its session stopped, or refused before it was handed over.
  return isRecord(answer) && answer.ok === false ? { kind: 'notSent' } : { kind: 'sent' }
}
