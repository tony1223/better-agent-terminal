import assert from 'node:assert/strict'
import { isBackquoteShortcutEvent, isFocusModeShortcut, isImeReservedKeyEvent, isWorkspaceControlTarget } from '../renderer/src/utils/keyboard-shortcuts'

assert.equal(isBackquoteShortcutEvent({ key: '`', code: 'Backquote' }), true)
assert.equal(isBackquoteShortcutEvent({ key: '~', code: 'Backquote' }), true)
assert.equal(isBackquoteShortcutEvent({ key: 'Dead', code: 'Backquote' }), false)
assert.equal(isBackquoteShortcutEvent({ key: 'Process', code: 'Backquote', keyCode: 229 }), false)
assert.equal(isBackquoteShortcutEvent({ key: 'Unidentified', code: 'Backquote' }), false)
assert.equal(isBackquoteShortcutEvent({ key: 'a', code: 'KeyA' }), false)

assert.equal(isImeReservedKeyEvent({ key: '`', code: 'Backquote', isComposing: true }), true)
assert.equal(isImeReservedKeyEvent({ key: '`', code: 'Backquote', keyCode: 229 }), true)
assert.equal(isImeReservedKeyEvent({ key: '`', code: 'Backquote', which: 229 }), true)

for (const mac of [false, true]) {
  const chord = { key: 'M', code: 'KeyM', ctrlKey: !mac, metaKey: mac, shiftKey: true, altKey: false }
  assert.equal(isFocusModeShortcut(chord, mac), true)
  assert.equal(isFocusModeShortcut({ ...chord, key: 'm' }, mac), true)
  assert.equal(isFocusModeShortcut(chord, !mac), false)
  for (const change of [
    { shiftKey: false }, { altKey: true }, { ctrlKey: true, metaKey: true },
    { isComposing: true }, { keyCode: 229 }, { which: 229 }, { key: 'Process' },
    { key: 'f' }, { key: 'Escape' }, { key: 'Enter' },
  ]) {
    assert.equal(isFocusModeShortcut({ ...chord, ...change }, mac), false, JSON.stringify(change))
  }
}

// Simulate a child of each control. The shared guard is also used when an
// approval arrives between focusing a control and activating it with Enter.
function targetInside(parent: string) {
  return Object.assign(new EventTarget(), {
    closest: (selector: string) => selector.split(/,\s*/).includes(parent) ? {} : null,
  })
}
for (const control of ['.panel-find', '.workspace-focus-toggle', '.workspace-focus-sessions', '.workspace-focus-add', '.workspace-quick-pick']) {
  assert.equal(isWorkspaceControlTarget(targetInside(control)), true)
}
assert.equal(isWorkspaceControlTarget(targetInside('.claude-permission-card')), false)
assert.equal(isWorkspaceControlTarget(null), false)
assert.equal(isWorkspaceControlTarget(new EventTarget()), false)

console.info('keyboard shortcut tests passed')
