import * as assert from 'assert'
import { readFileSync } from 'fs'
import { adoptPendingPrompt, isPromptRecoveryCurrent } from '../renderer/src/utils/pending-prompt-recovery'

const first = { toolUseId: 'first', label: 'rm -rf build' }
const second = { toolUseId: 'second', label: 'gh api repos/o/r' }

function testReplaceMode() {
  assert.equal(adoptPendingPrompt(null, first, 'replace'), first, 'an empty slot takes the host prompt')
  assert.equal(adoptPendingPrompt(first, { ...first }, 'replace'), first,
    'the same prompt keeps the current object so typed answers survive')
  assert.equal(adoptPendingPrompt(first, second, 'replace'), second,
    'an authoritative snapshot replaces a different prompt')
}

function testFillEmptyMode() {
  assert.equal(adoptPendingPrompt(null, first, 'fill-empty'), first,
    'recovery brings back a prompt that was hidden behind a dismissed one')
  // The card on screen must never be swapped by a background recovery: the
  // user could be about to approve it and would approve a different call.
  assert.equal(adoptPendingPrompt(second, first, 'fill-empty'), second)
  assert.equal(adoptPendingPrompt(first, { ...first }, 'fill-empty'), first)
}

function testRecoveryFreshness() {
  const asked = { sessionId: 's1', promptSeq: 4 }
  assert.equal(isPromptRecoveryCurrent(asked, { sessionId: 's1', promptSeq: 4 }), true)
  assert.equal(isPromptRecoveryCurrent(asked, { sessionId: 's1', promptSeq: 5 }), false,
    'a prompt event during the query makes the snapshot stale')
  assert.equal(isPromptRecoveryCurrent(asked, { sessionId: 's2', promptSeq: 4 }), false,
    'a session switch discards the snapshot')
}

// The helpers only help if the panel uses them the right way round. Rendering
// the panel is out of reach here, so pin the wiring in the source instead.
function testPanelWiring() {
  const panel = readFileSync('renderer/src/components/ClaudeAgentPanel.tsx', 'utf8').replace(/\r\n/g, '\n')

  const recoveryStart = panel.indexOf('recoverPendingPromptsRef.current = () =>')
  assert.ok(recoveryStart >= 0, 'recovery callback not found')
  const recoveryEnd = panel.indexOf('\n  }\n', recoveryStart)
  assert.ok(recoveryEnd > recoveryStart, 'end of recovery callback not found')
  const recovery = panel.slice(recoveryStart, recoveryEnd)
  // Stream events bump hostEventSeqRef all the time; checking it would throw
  // away nearly every recovery.
  assert.ok(!recovery.includes('hostEventSeqRef'), 'recovery must not check the global host event counter')
  assert.ok(recovery.includes('promptSeqRef.current'), 'recovery must check the prompt event counter')
  assert.ok(recovery.includes("'fill-empty'"), 'recovery must never swap the card on screen')

  // Every prompt event must bump the counter, or a stale snapshot could win.
  for (const handler of ['onPermissionRequest', 'onAskUser', 'onAskUserResolved', 'onPermissionResolved', 'onSessionReset']) {
    const start = panel.indexOf(`api.${handler}((`)
    assert.ok(start >= 0, `${handler} subscription not found`)
    const end = panel.indexOf('\n      }),', start)
    assert.ok(end > start, `end of ${handler} subscription not found`)
    const body = panel.slice(start, end)
    assert.ok(body.includes('promptSeqRef.current += 1'), `${handler} must bump promptSeqRef`)
  }
  for (const handler of ['onAskUserResolved', 'onPermissionResolved']) {
    const start = panel.indexOf(`api.${handler}((`)
    const body = panel.slice(start, panel.indexOf('\n      }),', start))
    assert.ok(body.includes('recoverPendingPromptsRef.current()'), `${handler} must recover hidden prompts`)
  }
}

testReplaceMode()
testFillEmptyMode()
testRecoveryFreshness()
testPanelWiring()
console.log('pending-prompt-recovery: all tests passed')
