import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createPreviewCache, PREVIEW_LIMIT } from '../renderer/src/utils/terminal-preview'
import { createPtyEventRouter } from '../renderer/src/utils/pty-event-router'

const frames: (() => void)[] = []
const cache = createPreviewCache(cb => frames.push(cb))
let renders = 0
const off = cache.subscribe('x', () => renders++)
for (let i = 0; i < 256; i++) cache.write('x', 'x'.repeat(4096), 'pty')
assert.equal(cache.read('x'), 'x'.repeat(PREVIEW_LIMIT))
assert.equal(frames.length, 1)
frames.shift()!()
assert.equal(renders, 1)
cache.write('x', '\x1b[1;3', 'pty')
cache.write('x', '1m紅色\x1b[0m\x1b]8;;hidden', 'pty')
cache.write('x', 'x'.repeat(10000) + '\x1b', 'pty')
cache.write('x', '\\link\x1b]8;;\x07\r\nnext', 'pty')
assert.ok(cache.read('x').endsWith('紅色link\nnext'))
assert.doesNotMatch(cache.read('x'), /hidden|31m/)
cache.write('x', '0\n1\n2\n3\n4\n5\n6\n7\n8', 'message')
assert.equal(cache.read('x'), '1\n2\n3\n4\n5\n6\n7\n8')
cache.write('x', '🐡' + 'a'.repeat(4095), 'message')
assert.equal(cache.read('x'), 'a'.repeat(4095))
cache.write('x', 'e\u0301' + 'a'.repeat(4095), 'message')
assert.equal(cache.read('x'), 'a'.repeat(4095))
cache.write('x', '好'.repeat(20000), 'stream')
assert.equal(cache.read('x'), '好'.repeat(PREVIEW_LIMIT))
cache.clear('x')
frames.shift()!()
assert.equal(renders, 1)
off()
const sample = { id: 'm', sessionId: 'sdk', content: 'restored', role: 'assistant' as const, timestamp: 1 }
cache.seedHistory('sdk', [
  sample,
  { ...sample, role: 'user', content: 'draft' },
  { ...sample, parentToolUseId: 'subagent', content: 'internal' },
])
assert.equal(cache.read('sdk'), 'restored')
cache.write('sdk', 'live', 'message')
cache.seedHistory('sdk', [sample])
assert.equal(cache.read('sdk'), 'live', 'a late snapshot cannot replace live output')
cache.seedHistory('huge', [{ ...sample, content: '文'.repeat(65536) }])
assert.equal(cache.read('huge').length, PREVIEW_LIMIT)
for (const kind of ['stream', 'message', 'pty'] as const) {
  const lru = createPreviewCache()
  for (let i = 0; i < 100; i++) lru.write(String(i), 'data', kind)
  lru.write('0', 'active', kind)
  lru.write('100', 'new', kind)
  assert.equal(lru.read('1'), '')
  assert.ok(lru.read('0').endsWith('active'))
  for (let i = 101; i < 200; i++) lru.write(String(i), 'text', kind)
  assert.equal(lru.size(), 100)
}
assert.equal(frames.length, 0)

let attached = 0, detached = 0, delivered = 0, total = 0, workers = 0, errors = 0
let receive!: (id: string, value: string) => void
const router = createPtyEventRouter<string>(listener => {
  attached++
  receive = listener
  return () => { detached++ }
}, () => errors++)
const stop = Array.from({ length: 20 }, (_, index) =>
  router.terminal(String(index), payload => {
    delivered++
    assert.equal(index, 3)
    assert.equal(payload, String(delivered))
  }))
stop.push(router.all(() => total++))
stop.push(router.worker('task', (id, data) => {
  assert.equal(id, 'task__w__server')
  assert.equal(data, 'hi')
  workers++
}))
assert.equal(attached, 1)
for (let i = 1; i <= 1000; i++) receive('3', String(i))
assert.equal(errors, 0)
assert.equal(delivered, 1000)
const broken = router.terminal('broken', () => { throw Error('isolated error') })
receive('broken', 'x')
broken()
receive('task__w__server', 'hi')
receive('other__w__server', 'skip')
assert.equal(workers, 1)
assert.equal(errors, 1)
assert.equal(total, 1003)
stop.forEach(remove => { remove(); remove() })
assert.equal(detached, 1)
const stale = receive
const release = router.all(() => total++)
stale('3', 'after disposal')
assert.equal(total, 1003)
receive('3', 'new subscription')
assert.equal(total, 1004)
release()
assert.equal(detached, 2)

const css = readFileSync('renderer/src/styles/panels.css', 'utf8')
const rule = css.match(/\.terminal-panel \.xterm-helper-textarea\s*\{([^}]+)\}/)?.[1] ?? ''
for (const property of ['opacity: 1', 'background: transparent', 'border: 0', 'outline: none', 'caret-color: transparent']) {
  assert.ok(rule.includes(`${property} !important`), property)
}
console.log('terminal output routing, preview bounds and IME anchor: passed')
