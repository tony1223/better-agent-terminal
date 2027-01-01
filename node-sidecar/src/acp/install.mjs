import { handlers, registerHandler } from '../lib/protocol.mjs'
import { clearSessionConfig, sessions } from '../lib/state.mjs'
import * as runtime from './acp-runtime.mjs'
import { agentForPreset, listAgents } from './agents.mjs'

const owned = (params) => runtime.ownsSession(params?.sessionId)

// A session has one runtime. A start names the kind of agent by its preset and so decides which
// one has the session from then on; the other one lets go of it. The answer is a promise only
// when the other one has to let go first.
let stopElsewhere
function startsHere(params) {
  const sessionId = params?.sessionId
  if (agentForPreset(params?.options?.agentPreset)) {
    if (typeof sessionId === 'string' && sessionId && !owned(params)) {
      return stopElsewhere({ sessionId }).then(() => {
        // A failed ACP launch must not let a later message resurrect a Claude
        // conversation from this terminal's cached config or Codex marker.
        sessions.delete(sessionId)
        clearSessionConfig(sessionId)
        return true
      })
    }
    return true
  }
  // A workspace can have been saved in a build with a different provider set.
  // Never turn an unavailable ACP preset into a Claude session.
  const preset = params?.options?.agentPreset
  if (typeof preset === 'string' && /^(agy|grok)-agent(-worktree)?$/.test(preset)) {
    throw new Error('This ACP provider is not available in this build.')
  }
  if (owned(params)) runtime.release(sessionId)
  return false
}

// A resume without a preset stays with whoever has the session.
function resumesHere(params) {
  const preset = params?.options?.agentPreset
  return typeof preset === 'string' && preset ? startsHere(params) : owned(params)
}

// [method, the answer for a session that is run here, which calls that is]
const ROUTES = [
  ['claude.startSession', runtime.start, startsHere],
  ['claude.resumeSession', runtime.resume, resumesHere],
  ['claude.clientResume', runtime.clientResume, resumesHere],
  ['claude.sendMessage', runtime.send],
  ['claude.interruptTurn', runtime.interrupt],
  ['claude.abortSession', runtime.abort],
  ['claude.stopSession', runtime.stop],
  ['claude.resetSession', runtime.reset],
  ['claude.reloadSession', runtime.reload],
  ['claude.restSession', runtime.rest],
  ['claude.wakeSession', runtime.wake],
  ['claude.isResting', runtime.isResting],
  ['claude.getSessionState', runtime.state],
  ['claude.getSessionMeta', runtime.meta],
  ['claude.getContextUsage', runtime.contextUsage],
  ['claude.setPermissionMode', () => false],
  ['claude.setModel', runtime.setModel],
  ['claude.setEffort', runtime.setEffort],
  ['claude.resolvePermission', runtime.resolvePermission],
  ['claude.getSupportedModels', runtime.supportedModels],
  ['claude.getSupportedCommands', runtime.supportedCommands],
  ['claude.cleanupWorktree', () => false],
  // What these agents do not have is answered the way the other sessions answer "not available".
  ['claude.stopTask', () => ({ ok: false, error: 'no active query for session' })],
  ['claude.resolveAskUser', () => false],
  ['claude.setAutoContinue', () => false],
  ['claude.getAutoContinue', () => null],
  ['claude.setCodexSandboxMode', () => false],
  ['claude.setCodexApprovalPolicy', () => false],
  ['claude.getSupportedAgents', () => []],
  ['claude.getAccountInfo', () => null],
  ['claude.setFastMode', () => { throw new Error('Fast mode is not available for this agent.') }],
]

// When switching runtimes, preserve the order of calls received in one read.
// Wait only for the ownership decision. Stop can still interrupt an ongoing start.
const handoffs = new Map()

// The handler of one method. A call that is not for a session run here reaches the handler that
// was registered, in the same turn of the event loop and with that handler's own answer: the
// sidecar's callers rely on what a handler does before its first wait.
export function routed(here, elsewhere, isHere) {
  const answer = async (params) => here(params)
  return (params) => {
    const id = params?.sessionId
    const pending = handoffs.get(id)
    const mine = pending ? pending.then(() => isHere(params)) : isHere(params)
    if (typeof mine === 'boolean') return mine ? answer(params) : elsewhere(params)
    handoffs.set(id, mine)
    const clear = () => { if (handoffs.get(id) === mine) handoffs.delete(id) }
    mine.then(clear, clear)
    return mine.then(yes => yes ? answer(params) : elsewhere(params))
  }
}

export function installAcpRuntime() {
  // A method that is no longer there means the sidecar changed under us: better not to start
  // than to leave sessions half served.
  const missing = ROUTES.map(([method]) => method).filter((method) => !handlers.has(method))
  if (missing.length) throw new Error(`agent runtime: the sidecar has no handler for ${missing.join(', ')}`)
  stopElsewhere = handlers.get('claude.stopSession')
  for (const [method, here, isHere = owned] of ROUTES) handlers.set(method, routed(here, handlers.get(method), isHere))

  registerHandler('acp:agents.list', listAgents)
  registerHandler('acp:agents.sessions', runtime.listSessions)
  registerHandler('acp:agents.controls', runtime.controls)
  registerHandler('acp:agents.setControl', runtime.setControl)
}
