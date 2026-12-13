import * as assert from 'node:assert/strict'
import {
  bindPanelActiveEvent,
  createPanelActivation,
} from '../renderer/src/utils/panel-activation.ts'
import { touchBoundedLru } from '../renderer/src/utils/bounded-lru.ts'
import { createBatchedString } from '../renderer/src/utils/use-raf-batched-string.ts'
import {
  rememberMountedWorkspace,
  shouldKeepTerminalPanelMounted,
} from '../renderer/src/utils/workspace-mounts.ts'

const activation = createPanelActivation(false)
const changes: boolean[] = []
const unsubscribe = activation.subscribe(active => changes.push(active))

assert.equal(activation.current, false)
activation.set(false)
activation.set(true)
activation.set(true)
activation.set(false)

assert.deepEqual(
  changes,
  [true, false],
  'panel activation should notify only on real visibility changes',
)
assert.equal(activation.current, false)

unsubscribe()
activation.set(true)
assert.deepEqual(changes, [true, false], 'unsubscribed panels must not receive activation work')

const previewEvents = new EventTarget()
const firstPanel = createPanelActivation(true)
const secondPanel = createPanelActivation(false)
const previewRecipients: string[] = []
const unbindFirst = bindPanelActiveEvent(
  firstPanel,
  previewEvents,
  'preview-file',
  () => previewRecipients.push('first'),
)
const unbindSecond = bindPanelActiveEvent(
  secondPanel,
  previewEvents,
  'preview-file',
  () => previewRecipients.push('second'),
)

previewEvents.dispatchEvent(new Event('preview-file'))
firstPanel.set(false)
secondPanel.set(true)
previewEvents.dispatchEvent(new Event('preview-file'))

assert.deepEqual(
  previewRecipients,
  ['first', 'second'],
  'global preview events must reach only the active panel after a workspace switch',
)
unbindFirst()
unbindSecond()

// Exercise the same store the panels use. A final IPC message can arrive
// between stream deltas and the paint that would have displayed them.
function testStreamFrames() {
  const originalRequest = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  const frames = new Map<number, FrameRequestCallback>()
  let nextId = 0
  globalThis.requestAnimationFrame = callback => {
    frames.set(++nextId, callback)
    return nextId
  }
  globalThis.cancelAnimationFrame = id => { frames.delete(id) }
  function paint() {
    assert.equal(frames.size, 1, 'each burst should schedule exactly one frame')
    const callbacks = [...frames.values()]
    frames.clear()
    callbacks[0](0)
    assert.equal(frames.size, 0, 'publishing should not start an idle frame loop')
  }
  try {
    const panel = createPanelActivation(true)
    const stream = createBatchedString('', panel)
    const snapshots: string[] = []
    const record = () => snapshots.push(stream.getSnapshot())
    const unbind = stream.bind()
    const stop = stream.subscribe(record)

    for (let i = 0; i < 1000; ++i) stream.append('a')
    const first = 'a'.repeat(1000)
    assert.equal(stream.peek(), first)
    assert.equal(stream.hasContent(), false)
    paint()
    assert.deepEqual(snapshots, [first])
    assert.equal(stream.hasContent(), true)

    stream.append('b')
    panel.set(false)
    for (let i = 0; i < 1000; ++i) stream.append('c')
    const latest = first + 'b' + 'c'.repeat(1000)
    assert.equal(frames.size, 0, 'switching away should cancel queued rendering')
    assert.equal(stream.getSnapshot(), first)
    assert.equal(stream.peek(), latest, 'background deltas must remain available for final messages')
    panel.set(true)
    paint()
    assert.deepEqual(snapshots, [first, latest])

    stream.append('pending')
    stream.reset('')
    assert.equal(frames.size, 0, 'a final message must cancel stale partial text')
    assert.equal(stream.peek(), '')
    assert.deepEqual(snapshots, [first, latest, ''])
    panel.set(false)
    stream.append('hidden turn')
    stream.reset('')
    panel.set(true)
    assert.equal(frames.size, 0, 'a completed background turn must stay cleared')

    stream.append('new turn')
    stop()
    unbind()
    assert.equal(frames.size, 0)
    const rebind = stream.bind()
    const resubscribe = stream.subscribe(record)
    paint()
    assert.deepEqual(snapshots, [first, latest, '', 'new turn'])
    resubscribe()
    rebind()
  } finally {
    globalThis.requestAnimationFrame = originalRequest
    globalThis.cancelAnimationFrame = originalCancel
  }
}
testStreamFrames()

let mountedWorkspaces = new Set<string>()
mountedWorkspaces = rememberMountedWorkspace(mountedWorkspaces, 'one')
mountedWorkspaces = rememberMountedWorkspace(mountedWorkspaces, 'two')
mountedWorkspaces = rememberMountedWorkspace(mountedWorkspaces, 'three')
assert.deepEqual(
  [...mountedWorkspaces],
  ['one', 'two', 'three'],
  'visited workspace views must remain mounted so their text state survives switching',
)

let mountedTerminals = new Set<string>()
mountedTerminals = touchBoundedLru(mountedTerminals, 'one', 2)
mountedTerminals = touchBoundedLru(mountedTerminals, 'two', 2)
mountedTerminals = touchBoundedLru(mountedTerminals, 'three', 2)
assert.deepEqual([...mountedTerminals], ['two', 'three'], 'old inactive terminal panels should be released')

mountedTerminals = touchBoundedLru(mountedTerminals, 'four', 2, new Set(['two']))
assert.deepEqual([...mountedTerminals], ['two', 'four'], 'running or prompting terminal panels must remain mounted')

assert.equal(
  shouldKeepTerminalPanelMounted({ agentPreset: 'none' }),
  true,
  'plain terminal panels must keep their parsed xterm scrollback while inactive',
)
assert.equal(
  shouldKeepTerminalPanelMounted({}),
  true,
  'legacy plain terminals without an explicit preset must also remain mounted',
)
assert.equal(
  shouldKeepTerminalPanelMounted({ agentPreset: 'codex-agent' }),
  false,
  'idle agent panels should remain eligible for LRU eviction',
)
assert.equal(
  shouldKeepTerminalPanelMounted({ agentPreset: 'codex-agent', isAgentRunning: true }),
  true,
  'running agent panels must remain mounted',
)

let terminalPanels = new Set<string>()
terminalPanels = touchBoundedLru(terminalPanels, 'plain-one', 2)
terminalPanels = touchBoundedLru(terminalPanels, 'agent-one', 2)
terminalPanels = touchBoundedLru(
  terminalPanels,
  'agent-two',
  2,
  new Set(['plain-one']),
)
assert.deepEqual(
  [...terminalPanels],
  ['plain-one', 'agent-two'],
  'the panel LRU must not discard an inactive plain terminal and its scrollback',
)

console.log('workspace switch activation regression: passed')
