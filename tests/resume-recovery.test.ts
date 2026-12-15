import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBackoff, formatError, isOversizedResponse, isRemoteHistoryGap, remoteHistoryCursor } from '../renderer/src/utils/resume-recovery.ts'
import { BoundedSeenIds, dedupeMessagesById, mergeHistoryMessages } from '../renderer/src/utils/message-dedupe.ts'

test('oversized legacy and structured responses cannot be repaired by reconnect timers', () => {
  assert.equal(isOversizedResponse({ code: 'REMOTE_RESPONSE_TOO_LARGE' }), true)
  assert.equal(isOversizedResponse(new Error('Remote response exceeds the serialized size budget; request a smaller page')), true)
  assert.equal(isOversizedResponse(new Error('socket disconnected')), false)
})

test('a transport gap cannot become the transcript, but normal per-row gaps remain readable', () => {
  assert.equal(isRemoteHistoryGap([{ id: 'hist-remote-gap' }]), true)
  assert.equal(isRemoteHistoryGap([{ historyGap: { id: 'hist-remote-gap', sizeBytes: 26098420 } }]), true)
  assert.equal(isRemoteHistoryGap([{ id: 'm' }, { id: 'hist-remote-gap' }]), false)
  assert.equal(isRemoteHistoryGap([{ id: 'hist-line-gap' }]), false)
  const page = { key: 'instance', before: 100 }
  assert.deepEqual(remoteHistoryCursor([{ remotePage: page }]), page)
  assert.equal(remoteHistoryCursor([{ remotePage: { ...page, before: -1 } }]), undefined)
  assert.equal(remoteHistoryCursor([]), undefined)
})

test('formatError selects structured fields for Error, objects, strings and unusual inputs', () => {
  const error = Object.assign(new Error('offline'), { code: 'DISCONNECTED', token: 'never-log' })
  const result = JSON.parse(formatError(error, { host: 'remote.example', sessionId: 's' }))
  assert.equal(result.message, 'offline')
  assert.equal(result.code, 'DISCONNECTED')
  assert.match(result.stack, /offline/)
  assert.equal(result.host, 'remote.example')
  assert.equal(result.sessionId, 's')
  assert.equal(JSON.parse(formatError({ message: 'retry', code: 42 })).code, '42')
  assert.equal(JSON.parse(formatError('offline')).message, 'offline')
  const circular: Record<string, unknown> = {}; circular.self = circular
  for (const value of [null, undefined, circular, {}, 42]) {
    assert.doesNotMatch(formatError(value), /\[object Object\]/)
  }
  assert.doesNotMatch(formatError(error), /never-log/)
  assert.doesNotMatch(formatError('Authorization: Basic dXNlcjpwYXNz api_key=private'), /dXNlcjpwYXNz|private/)
  assert.doesNotMatch(formatError('token=abc Bearer xyz password=hunter2 https://user:pass@host'), /abc|xyz|hunter2|user:pass/)
})

test('full jitter grows from one second to sixty, resets on resume and stable connection', () => {
  let now = 0
  const backoff = createBackoff(() => 0.5, () => now)
  assert.deepEqual(Array.from({ length: 9 }, () => backoff.next()), [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000])
  backoff.connected(); now += 29_999
  assert.equal(backoff.next(), 30000, 'short connections must not reset the attempt count')
  backoff.connected(); now += 30_000
  assert.equal(backoff.next(), 500)
  backoff.next(); backoff.reset()
  assert.equal(backoff.next(), 500)
  assert.equal(createBackoff(() => 0).next(), 0)
  assert.equal(createBackoff(() => 0.999).next(), 999)
})

test('replay snapshots and archive/live overlap contain one current row per id', () => {
  const old = { id: 'a', status: 'running' }
  const current = { id: 'a', status: 'completed' }
  const replay = dedupeMessagesById([old, current, { id: 'b', status: 'completed' }, current])
  assert.deepEqual(replay.map(row => row.id), ['b', 'a'])
  assert.equal(replay[1], current)
  assert.deepEqual(dedupeMessagesById([...replay, ...replay]), replay)
})

test('seen IDs are session isolated, bounded, and survive live window removal', () => {
  const sessionA = new BoundedSeenIds(3)
  const sessionB = new BoundedSeenIds(3)
  sessionA.add('a').add('b').add('c')
  assert.ok(sessionA.has('a'))
  assert.equal(sessionB.has('a'), false)
  sessionA.add('d')
  assert.equal(sessionA.size, 3)
  assert.equal(sessionA.has('a'), false)
  assert.ok(sessionA.has('b'))
  sessionA.clear()
  assert.equal(sessionA.size, 0)
})

test('tools split across history pages retain both request metadata and their result', () => {
  const request = { id: 'tool', toolName: 'Bash', input: { command: 'echo ok' }, status: 'completed' }
  const result = { id: 'tool', toolName: 'Tool', input: {}, status: 'error', result: 'failed', historyToolResult: true }
  for (const items of [[request, result], [result, request]]) {
    const merged = mergeHistoryMessages(items)
    assert.equal(merged.length, 1)
    assert.equal(merged[0].toolName, 'Bash')
    assert.deepEqual(merged[0].input, { command: 'echo ok' })
    assert.equal(merged[0].status, 'error')
    assert.equal(merged[0].result, 'failed')
  }
  assert.deepEqual(mergeHistoryMessages([{ id: 'message', content: 'old' }, { id: 'message', content: 'current' }]), [{ id: 'message', content: 'current' }])
})


test('one failed session advances only its own jittered retry gate', () => {
  const sessionA = createBackoff(() => 0.5)
  const sessionB = createBackoff(() => 0.5)
  assert.equal(sessionA.next(), 500)
  assert.equal(sessionA.next(), 1000)
  assert.equal(sessionB.next(), 500)
  sessionB.reset()
  assert.equal(sessionA.next(), 2000)
})
