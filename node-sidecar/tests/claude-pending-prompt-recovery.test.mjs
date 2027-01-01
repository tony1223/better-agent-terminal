// Tests that a prompt the agent is blocked on can be recovered.
//
// claude:ask-user and claude:permission-request are announced exactly once and
// are never re-sent, but the turn stays parked on an unresolved promise until
// someone answers. The renderer subscribes to those events from inside the
// agent panel, and panels are mounted lazily — only the active terminal plus a
// two-entry LRU, starting empty on every launch. So a question asked while its
// panel was not mounted used to be unanswerable forever: the timeline showed it
// (replayed from history) with no card to click, and the turn hung.
//
// getSessionState is the recovery path, so what is pinned here is that a
// pending prompt survives into it *with its payload*, and that answering it
// from there still resolves the real promise.
//
// Run with: pnpm exec node node-sidecar/tests/claude-pending-prompt-recovery.test.mjs

import * as assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { dispatch } = await import('../src/server.mjs')
const { __setSendEventForTests } = await import('../src/lib/protocol.mjs')
const { buildCanUseTool } = await import('../src/handlers/claude-permission.mjs')
const { sessions, ensureSession } = await import('../src/lib/state.mjs')

// Records every event the handlers emit while `fn` runs.
async function withEvents(fn) {
  const events = []
  const restore = __setSendEventForTests((name, params) => { events.push({ name, params }) })
  try {
    await fn(events)
  } finally {
    restore()
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

let nextRequestId = 1
function send(method, params) {
  return dispatch({ jsonrpc: '2.0', id: nextRequestId++, method, params })
}

function seedSession(sessionId, cwd, permissionMode = 'default') {
  const s = ensureSession(sessionId)
  s.options = { cwd }
  s.active = true
  s.permissionMode = permissionMode
  return s
}

const cwd = mkdtempSync(join(tmpdir(), 'bat-pending-prompt-'))
let failures = 0

async function check(name, fn) {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    failures += 1
    console.error(`FAIL - ${name}\n  ${err?.message || err}`)
  }
}

const QUESTIONS = [{
  question: 'Where should the internal project group live?',
  header: 'Group level',
  multiSelect: false,
  options: [
    { label: 'Workspace', description: 'Visible to everyone in the workspace' },
    { label: 'Personal', description: 'Only you can see it' },
  ],
}]

try {
  await check('session state distinguishes restored idle from startup and live work', async () => {
    const sessionId = 'activity-recovery'
    const s = seedSession(sessionId, cwd)
    try {
      s.streaming = false
      s.runtimeStatus = null
      const idle = (await send('claude.getSessionState', { sessionId })).result
      assert.equal(idle.isStreaming, false)
      assert.equal(idle.meta.isStreaming, false)
      assert.equal(idle.meta.runtimeStatus, null)
      s.runtimeStatus = 'starting'
      const starting = (await send('claude.getSessionState', { sessionId })).result
      assert.equal(starting.meta.isStreaming, true)
      assert.equal(starting.meta.runtimeStatus, 'starting')
      s.runtimeStatus = null
      s.streaming = true
      const running = (await send('claude.getSessionState', { sessionId })).result
      assert.equal(running.isStreaming, true)
      assert.equal(running.meta.isStreaming, true)
    } finally {
      sessions.delete(sessionId)
    }
    assert.equal((await send('claude.getSessionMeta', { sessionId })).result, null)
  })

  await check('a pending AskUserQuestion is recoverable from session state, options included', async () => {
    const sessionId = 'pending-ask'
    const s = seedSession(sessionId, cwd)
    try {
      // Blocks until answered — exactly the promise the turn is parked on.
      const decision = buildCanUseTool(s, sessionId, 'AskUserQuestion', { questions: QUESTIONS }, { toolUseID: 'ask-tool-1' })

      const state = await send('claude.getSessionState', { sessionId })
      const pending = state.result?.pendingAskUser
      assert.ok(pending, 'session state must report the prompt the turn is blocked on')
      assert.equal(pending.toolUseId, 'ask-tool-1')
      // The options are the whole point: without them the card renders a
      // question nobody can answer.
      assert.deepEqual(pending.questions, QUESTIONS)

      // Answering from the recovered payload has to resolve the real promise.
      const resolved = await send('claude.resolveAskUser', {
        sessionId, toolUseId: 'ask-tool-1', answers: { [QUESTIONS[0].question]: 'Workspace' },
      })
      assert.equal(resolved.result, true)
      const result = await decision
      assert.equal(result.behavior, 'allow')
      // The SDK uses updatedInput as the tool's effective input, so the
      // original questions must still be in there alongside the answers.
      assert.deepEqual(result.updatedInput.questions, QUESTIONS)
      assert.deepEqual(result.updatedInput.answers, { [QUESTIONS[0].question]: 'Workspace' })

      const after = await send('claude.getSessionState', { sessionId })
      assert.equal(after.result?.pendingAskUser, null, 'an answered prompt must stop being reported')
    } finally {
      sessions.delete(sessionId)
    }
  })

  await check('a pending permission request is recoverable with the payload the event carried', async () => {
    const sessionId = 'pending-perm'
    const s = seedSession(sessionId, cwd)
    try {
      const input = { command: 'rm -rf build' }
      const decision = buildCanUseTool(s, sessionId, 'Bash', input, {
        toolUseID: 'perm-tool-1',
        suggestions: ['allow once'],
        decisionReason: 'Deletes a directory',
      })

      const state = await send('claude.getSessionState', { sessionId })
      const pending = state.result?.pendingPermission
      assert.ok(pending, 'session state must report the permission the turn is blocked on')
      assert.equal(pending.toolUseId, 'perm-tool-1')
      assert.equal(pending.toolName, 'Bash')
      assert.deepEqual(pending.input, input)
      assert.deepEqual(pending.suggestions, ['allow once'])
      assert.equal(pending.decisionReason, 'Deletes a directory')

      const resolved = await send('claude.resolvePermission', {
        sessionId, toolUseId: 'perm-tool-1', result: { behavior: 'allow', updatedInput: input },
      })
      assert.equal(resolved.result, true)
      assert.equal((await decision).behavior, 'allow')

      const after = await send('claude.getSessionState', { sessionId })
      assert.equal(after.result?.pendingPermission, null, 'an answered permission must stop being reported')
    } finally {
      sessions.delete(sessionId)
    }
  })

  await check('a session blocked on nothing reports no pending prompt', async () => {
    const sessionId = 'pending-none'
    seedSession(sessionId, cwd)
    try {
      const state = await send('claude.getSessionState', { sessionId })
      assert.equal(state.result?.pendingAskUser, null)
      assert.equal(state.result?.pendingPermission, null)
    } finally {
      sessions.delete(sessionId)
    }
  })

  // bypassPermissions skips the permission UI entirely, but AskUserQuestion is
  // checked ahead of every mode — it is the agent asking a question, not asking
  // for authority — so it must still be recoverable there.
  await check('bypassPermissions still surfaces a recoverable AskUserQuestion', async () => {
    const sessionId = 'pending-bypass'
    const s = seedSession(sessionId, cwd, 'bypassPermissions')
    try {
      buildCanUseTool(s, sessionId, 'AskUserQuestion', { questions: QUESTIONS }, { toolUseID: 'ask-bypass-1' })
      const state = await send('claude.getSessionState', { sessionId })
      assert.equal(state.result?.pendingAskUser?.toolUseId, 'ask-bypass-1')
      assert.deepEqual(state.result?.pendingAskUser?.questions, QUESTIONS)
    } finally {
      sessions.delete(sessionId)
    }
  })

  // Claude Code runs PermissionRequest hooks alongside canUseTool and takes the
  // first decision. When a hook wins, the SDK aborts the callback's signal; the
  // card must close instead of asking about a call that already ran.
  const WITHDRAW_CASES = [
    {
      name: 'a permission request',
      mode: 'default',
      tool: 'Bash',
      input: { command: 'gh api repos/o/r/contents/x' },
      map: 'pendingPermissions',
      requestEvent: 'claude:permission-request',
      resolvedEvent: 'claude:permission-resolved',
      stateKey: 'pendingPermission',
    },
    {
      name: 'an AskUserQuestion',
      mode: 'default',
      tool: 'AskUserQuestion',
      input: { questions: QUESTIONS },
      map: 'pendingAskUser',
      requestEvent: 'claude:ask-user',
      resolvedEvent: 'claude:ask-user-resolved',
      stateKey: 'pendingAskUser',
    },
    {
      name: 'a bypassPlan ExitPlanMode confirmation',
      mode: 'bypassPlan',
      tool: 'ExitPlanMode',
      input: { plan: 'do it' },
      map: 'pendingPermissions',
      requestEvent: 'claude:permission-request',
      resolvedEvent: 'claude:permission-resolved',
      stateKey: 'pendingPermission',
    },
  ]

  for (const c of WITHDRAW_CASES) {
    await check(`${c.name} withdrawn by the SDK is cleared and dismissed`, async () => {
      const sessionId = `withdraw-${c.tool}`
      const s = seedSession(sessionId, cwd, c.mode)
      try {
        await withEvents(async (events) => {
          const controller = new AbortController()
          const decision = buildCanUseTool(s, sessionId, c.tool, c.input, {
            toolUseID: 'withdraw-1', signal: controller.signal,
          })
          assert.equal(events.filter(e => e.name === c.requestEvent).length, 1)
          assert.ok(s[c.map].has('withdraw-1'))
          const before = await send('claude.getSessionState', { sessionId })
          assert.equal(before.result?.[c.stateKey]?.toolUseId, 'withdraw-1',
            'a pending prompt must be replayable before it is withdrawn')

          controller.abort()
          const result = await decision
          assert.equal(result.behavior, 'deny', 'the withdrawn promise must settle')
          assert.equal(s[c.map].has('withdraw-1'), false, 'the pending entry must be removed')
          assert.equal(s.permissionMode, c.mode, 'a withdrawn ExitPlanMode must not change the mode')
          const dismissed = events.filter(e => e.name === c.resolvedEvent)
          assert.deepEqual(dismissed.map(e => e.params), [{ sessionId, toolUseId: 'withdraw-1' }])
          const state = await send('claude.getSessionState', { sessionId })
          assert.equal(state.result?.[c.stateKey], null, 'a withdrawn prompt must stop being reported')
        })
      } finally {
        sessions.delete(sessionId)
      }
    })
  }

  await check('a prompt whose signal is already aborted is never shown', async () => {
    const sessionId = 'withdraw-early'
    const s = seedSession(sessionId, cwd)
    try {
      await withEvents(async (events) => {
        const controller = new AbortController()
        controller.abort()
        const result = await buildCanUseTool(s, sessionId, 'Bash', { command: 'ls' }, {
          toolUseID: 'early-1', signal: controller.signal,
        })
        assert.equal(result.behavior, 'deny')
        assert.equal(s.pendingPermissions.size, 0)
        assert.deepEqual(events, [], 'no card and no dismiss for a prompt nobody waits on')
      })
    } finally {
      sessions.delete(sessionId)
    }
  })

  await check('an abort after the user answered does not dismiss twice', async () => {
    const sessionId = 'withdraw-late'
    const s = seedSession(sessionId, cwd)
    try {
      await withEvents(async (events) => {
        const controller = new AbortController()
        const input = { command: 'ls' }
        const decision = buildCanUseTool(s, sessionId, 'Bash', input, {
          toolUseID: 'late-1', signal: controller.signal,
        })
        const resolved = await send('claude.resolvePermission', {
          sessionId, toolUseId: 'late-1', result: { behavior: 'allow', updatedInput: input },
        })
        assert.equal(resolved.result, true)
        assert.equal((await decision).behavior, 'allow', 'the user answer must stand')
        controller.abort()
        await settle()
        assert.equal(events.filter(e => e.name === 'claude:permission-resolved').length, 1)
      })
    } finally {
      sessions.delete(sessionId)
    }
  })

  await check('withdrawing one of two concurrent prompts leaves the other pending', async () => {
    const sessionId = 'withdraw-concurrent'
    const s = seedSession(sessionId, cwd)
    try {
      await withEvents(async (events) => {
        const manual = new AbortController()
        const hooked = new AbortController()
        const manualDecision = buildCanUseTool(s, sessionId, 'Bash', { command: 'rm -rf build' }, {
          toolUseID: 'manual-1', signal: manual.signal,
        })
        const hookedDecision = buildCanUseTool(s, sessionId, 'Bash', { command: 'gh api repos/o/r' }, {
          toolUseID: 'hooked-1', signal: hooked.signal,
        })
        hooked.abort()
        assert.equal((await hookedDecision).behavior, 'deny')
        assert.deepEqual(
          events.filter(e => e.name === 'claude:permission-resolved').map(e => e.params.toolUseId),
          ['hooked-1'],
        )
        // The renderer re-reads this after the dismiss to bring the first card back.
        const state = await send('claude.getSessionState', { sessionId })
        assert.equal(state.result?.pendingPermission?.toolUseId, 'manual-1')

        const resolved = await send('claude.resolvePermission', {
          sessionId, toolUseId: 'manual-1', result: { behavior: 'allow', updatedInput: {} },
        })
        assert.equal(resolved.result, true)
        assert.equal((await manualDecision).behavior, 'allow')
      })
    } finally {
      sessions.delete(sessionId)
    }
  })
} finally {
  rmSync(cwd, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`)
  process.exit(1)
}
console.log('\nclaude-pending-prompt-recovery: all tests passed')
