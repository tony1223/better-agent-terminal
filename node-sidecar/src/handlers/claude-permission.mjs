// canUseTool implementation + permission/ask-user resolution handlers.
// Called from claude.sendMessage (queryOptions.canUseTool); the renderer
// answers the surfaced events via claude.resolvePermission /
// claude.resolveAskUser.

import { registerHandler, sendEvent } from '../lib/protocol.mjs'
import { sessions, saveSessionConfig } from '../lib/state.mjs'

// Tools that acceptEdits mode auto-approves without surfacing a UI prompt.
// Mirror of electron/claude-agent-manager.ts:793.
export const ACCEPT_EDITS_AUTO_APPROVED_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit', 'Read', 'Glob', 'Grep'])

// Result handed back to the SDK for a prompt it has already withdrawn. The SDK
// has stopped waiting by then, so the value is never acted on; it only has to
// be a valid PermissionResult so the promise settles.
const WITHDRAWN_RESULT = Object.freeze({
  behavior: 'deny',
  message: 'Permission prompt withdrawn: the request was decided elsewhere.',
})

// Registers a prompt the renderer must answer and ties it to the SDK's abort
// signal. Claude Code runs PermissionRequest hooks alongside canUseTool and
// takes whichever decides first; when a hook (or an interrupt) wins, the SDK
// aborts `opts.signal` and stops waiting for us. Without listening for that,
// the card stayed on screen asking about a tool call that had already run.
//
// Returns false when the signal was already aborted, so the caller does not
// announce a prompt nobody is waiting for. The promise is settled either way.
function registerPendingPrompt({ sessionId, pendingMap, toolUseId, entry, signal, resolvedEvent, resolve }) {
  if (signal?.aborted) {
    resolve(WITHDRAWN_RESULT)
    return false
  }
  const answer = entry.resolve
  let onAbort = null
  const settled = { ...entry }
  settled.resolve = (result) => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    onAbort = null
    answer(result)
  }
  if (toolUseId) pendingMap.set(toolUseId, settled)
  if (signal && typeof signal.addEventListener === 'function') {
    onAbort = () => {
      onAbort = null
      // Only the entry this call registered: a renderer answer that raced the
      // abort has already removed it, and its own resolved event went out.
      if (toolUseId && pendingMap.get(toolUseId) !== settled) return
      if (toolUseId) pendingMap.delete(toolUseId)
      try { answer(WITHDRAWN_RESULT) } catch { /* the SDK has already moved on */ }
      if (toolUseId) sendEvent(resolvedEvent, { sessionId, toolUseId })
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }
  return true
}

// canUseTool implementation. Returns either an immediate decision
// (`{behavior:'allow'|'deny', ...}`) or a Promise that resolves when the
// renderer answers the permission-request / ask-user event. The
// per-mode auto-approval logic mirrors Electron exactly so users see
// the same prompts/auto-approvals across hosts.
export function buildCanUseTool(session, sessionId, toolName, input, opts) {
  const toolUseId = opts?.toolUseID
  // AskUserQuestion is a special pseudo-tool the SDK uses to ask the
  // user follow-up questions during a turn. Always surface UI for it.
  if (toolName === 'AskUserQuestion') {
    return new Promise((resolve) => {
      const data = { toolUseId, questions: input?.questions }
      // `input` is kept for resolveAskUser (the SDK needs the original
      // questions back in updatedInput); `data` is kept so getSessionState can
      // replay the prompt to a renderer that missed the one-shot event.
      const registered = registerPendingPrompt({
        sessionId,
        pendingMap: session.pendingAskUser,
        toolUseId,
        entry: { resolve, input, data },
        signal: opts?.signal,
        resolvedEvent: 'claude:ask-user-resolved',
        resolve,
      })
      if (registered) sendEvent('claude:ask-user', { sessionId, data })
    })
  }
  // bypassPlan: auto-approve everything except ExitPlanMode (which
  // requires explicit confirmation to switch to bypass execution).
  if (session.permissionMode === 'bypassPlan') {
    if (toolName === 'ExitPlanMode') {
      return new Promise((resolve) => {
        const data = {
          toolUseId, toolName, input,
          suggestions: opts?.suggestions,
          decisionReason: 'Exit plan mode and switch to bypass execution?',
        }
        const registered = registerPendingPrompt({
          sessionId,
          pendingMap: session.pendingPermissions,
          toolUseId,
          entry: {
            resolve: (result) => {
              if (result?.behavior === 'allow') {
                session.permissionMode = 'bypassPermissions'
                // Snapshot alongside the event: an exit-plan transition is a real
                // mode change and must survive a stop/resume like any other.
                saveSessionConfig(sessionId, session)
                sendEvent('claude:modeChange', { sessionId, mode: 'bypassPermissions' })
              }
              resolve(result)
            },
            // Replayed by getSessionState, like the general prompt below.
            data,
          },
          signal: opts?.signal,
          resolvedEvent: 'claude:permission-resolved',
          resolve,
        })
        if (registered) sendEvent('claude:permission-request', { sessionId, data })
      })
    }
    return { behavior: 'allow', updatedInput: input || {} }
  }
  // bypassPermissions auto-allows everything. UI is bypassed entirely.
  if (session.permissionMode === 'bypassPermissions') {
    return { behavior: 'allow', updatedInput: input || {} }
  }
  // dontAsk is bypassPermissions' mirror image: never prompt, and deny anything
  // not already pre-approved. Anything reaching us here was not pre-approved by
  // definition — the CLI answers from its own rules first and only calls back for
  // what it could not decide — so the answer is no. Falling through to the prompt
  // below would turn "don't ask me" into a stream of questions.
  if (session.permissionMode === 'dontAsk') {
    return {
      behavior: 'deny',
      message: `${toolName} is not pre-approved and permission mode is dontAsk.`,
    }
  }
  // acceptEdits auto-allows safe file/read tools; everything else still
  // prompts.
  if (session.permissionMode === 'acceptEdits' && ACCEPT_EDITS_AUTO_APPROVED_TOOLS.has(toolName)) {
    return { behavior: 'allow', updatedInput: input || {} }
  }
  // default / acceptEdits-not-listed / plan / auto: surface UI and await user.
  //
  // auto belongs here rather than in a branch of its own. Its classifier runs
  // inside Claude Code, ahead of this callback, and only escalates what it will
  // not decide on its own; those escalations are exactly the prompts a human
  // should see. Adding an auto-allow here would delete the safety net that is the
  // entire reason to pick auto over bypassPermissions.
  return new Promise((resolve) => {
    const wrappedResolve = toolName === 'ExitPlanMode'
      ? (result) => {
          if (result?.behavior === 'allow') {
            // dontAskAgain → acceptEdits, otherwise default. Matches
            // Electron's exit-plan UX.
            session.permissionMode = result.dontAskAgain ? 'acceptEdits' : 'default'
            saveSessionConfig(sessionId, session)
            sendEvent('claude:modeChange', { sessionId, mode: session.permissionMode })
          }
          resolve(result)
        }
      : resolve
    const data = {
      toolUseId, toolName, input,
      suggestions: opts?.suggestions,
      decisionReason: opts?.decisionReason,
    }
    // Keep the payload, not just the resolve fn. claude:permission-request
    // fires exactly once, and a renderer that was not mounted at that instant
    // (a panel the workspace has not mounted yet, one the mount LRU evicted, a
    // remote client mid-reconnect) would otherwise have no way to ever learn
    // this prompt exists — the turn hangs on a promise nobody can answer.
    // getSessionState replays it from here.
    const registered = registerPendingPrompt({
      sessionId,
      pendingMap: session.pendingPermissions,
      toolUseId,
      entry: { resolve: wrappedResolve, data },
      signal: opts?.signal,
      resolvedEvent: 'claude:permission-resolved',
      resolve,
    })
    if (registered) sendEvent('claude:permission-request', { sessionId, data })
  })
}

// Renderer-side resolution for an outstanding permission request. Looks
// up the pending entry by toolUseId, calls its resolve fn, and emits a
// `claude:permission-resolved` notification so panels can clear their UI.
registerHandler('claude.resolvePermission', async (params) => {
  const sessionId = params?.sessionId
  const toolUseId = params?.toolUseId
  const result = params?.result
  if (typeof sessionId !== 'string' || !sessionId) return false
  if (typeof toolUseId !== 'string' || !toolUseId) return false
  const session = sessions.get(sessionId)
  if (!session) return false
  const pending = session.pendingPermissions.get(toolUseId)
  // Re-broadcast the dismiss even when the entry is already gone: another
  // window (host or remote client) may have answered first, and this lets the
  // still-open prompt on every other window close. Idempotent — the renderer
  // scopes the dismiss to the matching toolUseId.
  if (!pending) {
    sendEvent('claude:permission-resolved', { sessionId, toolUseId })
    return false
  }
  session.pendingPermissions.delete(toolUseId)
  try { pending.resolve(result) } catch { /* swallow — caller already gave up */ }
  sendEvent('claude:permission-resolved', { sessionId, toolUseId })
  return true
})

registerHandler('claude.resolveAskUser', async (params) => {
  const sessionId = params?.sessionId
  const toolUseId = params?.toolUseId
  const answers = params?.answers
  if (typeof sessionId !== 'string' || !sessionId) return false
  if (typeof toolUseId !== 'string' || !toolUseId) return false
  const session = sessions.get(sessionId)
  if (!session) return false
  const pending = session.pendingAskUser.get(toolUseId)
  // Re-broadcast the dismiss even when the entry is already gone: another
  // window (host or remote client) may have answered first, and this lets the
  // still-open prompt on every other window close. Idempotent — the renderer
  // scopes the dismiss to the matching toolUseId.
  if (!pending) {
    sendEvent('claude:ask-user-resolved', { sessionId, toolUseId })
    return false
  }
  session.pendingAskUser.delete(toolUseId)
  // AskUserQuestion expects a PermissionResult with behavior 'allow' and
  // updatedInput containing the original questions plus answers. The SDK
  // uses updatedInput as the tool's effective input, so dropping `questions`
  // makes the built-in tool implementation crash, and resolving with the bare
  // answers map fails the SDK's PermissionResult schema validation.
  try {
    pending.resolve({
      behavior: 'allow',
      updatedInput: { ...(pending.input ?? {}), answers },
    })
  } catch { /* swallow */ }
  sendEvent('claude:ask-user-resolved', { sessionId, toolUseId })
  return true
})
