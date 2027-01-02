import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isFindShortcut, literalMatches, MATCH_LIMIT, moveMatch } from '../renderer/src/utils/panel-find'

const ctrlF = { key: 'f', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false, isComposing: false }
assert.equal(isFindShortcut(ctrlF, true), false, 'leave Ctrl+F to the shell')
assert.equal(isFindShortcut(ctrlF, false), true)
for (const terminal of [true, false]) {
  assert.equal(isFindShortcut({ ...ctrlF, shiftKey: true, key: 'F' }, terminal), true)
  assert.equal(isFindShortcut({ ...ctrlF, ctrlKey: false, metaKey: true }, terminal), true)
  assert.equal(isFindShortcut({ ...ctrlF, shiftKey: true, isComposing: true }, terminal), false)
  assert.equal(isFindShortcut({ ...ctrlF, shiftKey: true, altKey: true }, terminal), false)
  assert.equal(isFindShortcut({ ...ctrlF, shiftKey: true, key: 'p' }, terminal), false)
}

assert.deepEqual(literalMatches('漢字 測試 測試 🐡', '測試'), [3, 6])
assert.deepEqual(literalMatches('🐡İAa', 'a'), [3, 4], 'use offsets in the original string')
assert.deepEqual(literalMatches('a+b*.[1]\\A+B*.[1]\\', 'a+b*.[1]\\'), [0, 9])
assert.deepEqual(literalMatches('$&(a) ^$|?', '^$|?'), [6])
assert.deepEqual(literalMatches('abc', ''), [])
assert.deepEqual(literalMatches('abc', '.*'), [])
assert.equal(literalMatches('x'.repeat(MATCH_LIMIT * 5), 'x').length, MATCH_LIMIT)
assert.equal(moveMatch(1, 0, 1), -1)
assert.equal(moveMatch(-1, 4, 0), 0)
assert.equal(moveMatch(-1, 4, -1), 3)
assert.equal(moveMatch(3, 4, 1), 0)
assert.equal(moveMatch(0, 4, -1), 3)
assert.equal(moveMatch(2, 4, 0), 0)
assert.equal(moveMatch(0, 1, -1), 0)

// An approval can arrive between typing a query and pressing Enter. Neither
// the new card nor an agent's global key handler should intercept that Enter.
for (const panel of ['ClaudeAgentPanel', 'CodexAgentPanel']) {
  const source = readFileSync(`renderer/src/components/${panel}.tsx`, 'utf8')
  for (const handler of ['focusActivePermission', 'focusActiveTextarea']) {
    const start = source.indexOf(`const ${handler} =`)
    const focus = source.indexOf('.focus(', start)
    assert.ok(start >= 0 && focus > start)
    assert.match(source.slice(start, focus), /!isWorkspaceControlTarget\(document\.activeElement\)/, `${panel} ${handler}`)
  }
  assert.match(source, /const handleGlobalKeyDown = [^\n]+\{\s*if \(isWorkspaceControlTarget\(e\.target\)\) return/, panel)
}
console.log('panel find tests passed')
