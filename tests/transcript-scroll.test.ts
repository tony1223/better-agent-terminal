import assert from 'node:assert/strict'
import { rememberTranscriptPosition } from '../renderer/src/utils/transcript-scroll'

// A fixed number of rows whose line count changes with the panel width.
function transcript(count: number, rowHeight: number, viewport: number) {
  let y = 0
  let measures = 0
  const list = {
    get clientHeight() { return viewport },
    get scrollHeight() { return count * rowHeight + 16 },
    get scrollTop() { return y },
    set scrollTop(value: number) { y = Math.max(0, Math.min(value, this.scrollHeight - viewport)) },
    getBoundingClientRect: () => ({ top: 30 }),
    children: Array.from({ length: count }, (_, i) => ({
      get parentElement(): unknown { return list },
      getBoundingClientRect() {
        ++measures
        const top = 38 + i * rowHeight - y
        return { top, height: rowHeight, bottom: top + rowHeight }
      },
    })),
  }
  return {
    list: list as unknown as HTMLElement,
    measurements: () => measures,
    resize(height: number, view: number) {
      rowHeight = height
      viewport = view
      list.scrollTop = y
    },
  }
}

assert.equal(rememberTranscriptPosition(null), undefined)
assert.equal(rememberTranscriptPosition(transcript(10, 30, 0).list), undefined)

const thread = transcript(4096, 100, 85)
thread.list.scrollTop = 100 * 2033 + 25
const midway = rememberTranscriptPosition(thread.list)
thread.resize(40, 367)
midway?.restore()
assert.equal(thread.list.scrollTop, 40 * 2033 + 10, 'keep the same message and fraction through it')
assert.ok(thread.measurements() < 18, 'no linear scan of a long conversation')

// If the user scrolls in focus mode, the new position takes precedence.
thread.list.scrollTop = 40 * 2000
const moved = rememberTranscriptPosition(thread.list, midway)
thread.resize(100, 85)
moved?.restore()
assert.equal(thread.list.scrollTop, 100 * 2000)

const short = transcript(6, 100, 85)
short.list.scrollTop = 410
const before = rememberTranscriptPosition(short.list)
short.resize(50, 367)
before?.restore()
assert.equal(short.list.scrollTop, 0, 'all six messages now fit')
const after = rememberTranscriptPosition(short.list, before)
short.resize(100, 85)
after?.restore()
assert.equal(short.list.scrollTop, 410, 'the temporary end of the list must not lose the old position')

const other = transcript(6, 50, 367)
const end = rememberTranscriptPosition(other.list, before)
other.resize(100, 85)
end?.restore()
assert.equal(other.list.scrollTop, other.list.scrollHeight - 85, 'another session follows its own end')
other.list.scrollTop = 100
const removed = rememberTranscriptPosition(other.list)
Object.defineProperty(other.list.children[1], 'parentElement', { value: null })
other.list.scrollTop = 0
removed?.restore()
assert.equal(other.list.scrollTop, 0, 'a detached anchor cannot scroll a replacement list')
console.log('transcript position on layout changes: passed')
