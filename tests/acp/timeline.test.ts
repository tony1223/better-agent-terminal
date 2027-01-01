import assert from 'node:assert/strict'
import test from 'node:test'
import {
  commandsFor, commandsOf, diffsOf, EMPTY_TIMELINE, isShown, reduceTimeline,
  type AgentEvent, type AgentToolCall,
} from '../../renderer/src/acp/agent-timeline'
import en from '../../renderer/src/acp/locales/en.json'
import ja from '../../renderer/src/acp/locales/ja.json'
import zhCN from '../../renderer/src/acp/locales/zh-CN.json'
import zhTW from '../../renderer/src/acp/locales/zh-TW.json'

const timeline = (...events: AgentEvent[]) => events.reduce(reduceTimeline, EMPTY_TIMELINE)
const assistant = { id: 'a1', sessionId: 's', role: 'assistant', content: 'Hello', timestamp: 1 }

test('streaming text is replaced by a single final message', () => {
  const streaming = timeline(
    { type: 'stream', data: { thinking: 'Why' } },
    { type: 'stream', data: { text: 'Hel' } },
    { type: 'stream', data: { text: 'lo' } },
  )
  assert.equal(streaming.streamingThinking, 'Why')
  assert.equal(streaming.streamingText, 'Hello')
  const final = reduceTimeline(streaming, { type: 'message', message: assistant })
  assert.equal(final.streamingText, '')
  assert.equal(final.streamingThinking, '')
  assert.deepEqual(reduceTimeline(final, { type: 'message', message: assistant }).items, [assistant])
})

test('restoring a streaming session reconciles overlapping events and pending permissions', () => {
  const edit = { toolUseId: 'e1', toolName: 'edit' }
  const command = { toolUseId: 'e2', toolName: 'execute', options: [{ optionId: 'no', name: 'No', kind: 'reject_once' }] }
  const result = timeline({
    type: 'snapshot',
    state: { messages: [assistant], streamingText: 'More', pendingPermission: edit, pendingPermissions: [edit, command] },
    missed: [
      { type: 'message', message: assistant },
      { type: 'stream', data: { text: 'More' } },
      { type: 'permissionRequest', data: command },
      { type: 'permissionResolved', toolUseId: 'e1' },
    ],
  })
  assert.deepEqual(result.items, [assistant])
  assert.equal(result.streamingText, 'More')
  assert.deepEqual(result.permissions.map(row => row.toolUseId), ['e2'])
  assert.deepEqual(result.permissions[0].options, command.options)
  assert.deepEqual(reduceTimeline(result, { type: 'turnEnd' }).permissions, [])
})

test('a tool result updates the original row and its diff without overwriting a message with the same ID', () => {
  const diff = { path: 'app.js', oldText: '1', newText: '2', truncated: false }
  const result = timeline(
    { type: 'toolUse', toolCall: { id: 'a1', toolName: 'edit', status: 'running' } },
    { type: 'message', message: assistant },
    { type: 'toolResult', result: { id: 'a1', status: 'completed', diffs: [diff], result: 'OK' }, at: 2 },
  )
  const [tool, message] = result.items
  assert.equal(tool.status, 'completed')
  assert.deepEqual(diffsOf(tool as AgentToolCall), [diff])
  assert.deepEqual(message, assistant)
  const filter = { assistant: true, thinking: false, user: false, tool: false }
  assert.equal(isShown(tool, filter), false)
  assert.equal(isShown(message, filter), true)
})

test('a queued message dropped after the local echo is marked failed in place', () => {
  const result = timeline(
    { type: 'sending', id: 'u1', content: 'Follow up', at: 1 },
    { type: 'message', message: { id: 'u1', role: 'user', content: 'Follow up', timestamp: 1 } },
    { type: 'notSent', id: 'u1' },
  )
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].status, 'failed')
})

test('slash completion stops at arguments and resets when changing conversations', () => {
  const commands = commandsOf([{ name: '/explain' }, { name: 'help' }])
  assert.deepEqual(commandsFor('/Ex', commands).map(command => command.name), ['explain'])
  assert.deepEqual(commandsFor('/explain this', commands), [])
  assert.deepEqual(timeline({ type: 'commands', commands }, { type: 'snapshot', state: {} }).commands, [])
})

test('all ACP translations preserve keys and interpolation parameters', () => {
  function shape(locale: Record<string, Record<string, string>>) {
    return Object.entries(locale).flatMap(([section, labels]) =>
      Object.entries(labels).map(([key, label]) => [section, key, label.match(/{{\w+}}/g)?.sort() ?? []]))
  }
  for (const locale of [ja, zhCN, zhTW]) assert.deepEqual(shape(locale), shape(en))
})
