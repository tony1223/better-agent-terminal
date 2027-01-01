// A session of an agent that runs in its own program: what a client sees from the start of the
// session through its turns.

import * as assert from 'node:assert/strict'
import { after, test } from 'node:test'

import { call, closeAll, event, eventsOf, fake, mark, named, runtime, shown, started, state, turn } from './harness.mjs'

after(closeAll)

test('a started session reports the agent and what it offers', async () => {
  const agent = fake()
  const from = mark()
  const sessionId = await started(agent)

  const [initialize] = agent.received('initialize')
  assert.equal(initialize.params.protocolVersion, 1)
  assert.deepEqual(initialize.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false })
  assert.equal(initialize.params.clientInfo.name, 'better-agent-terminal')
  assert.deepEqual(agent.received('session/new').map((frame) => frame.params), [{ cwd: agent.cwd, mcpServers: [] }])

  const current = await state(sessionId)
  assert.equal(current.active, true)
  assert.equal(current.isStreaming, false)
  assert.equal(current.permissionMode, 'default')
  assert.equal(current.model, 'fake-large')
  assert.deepEqual(current.messages, [])
  assert.deepEqual(current.agent, { id: 'agy', name: 'Antigravity', version: '0.0.1' })
  assert.match(current.meta.sdkSessionId, /^fake-\d+-1$/)
  assert.equal(current.meta.cwd, agent.cwd)
  // A session that only started has no turn in flight.
  assert.equal(current.meta.isStreaming, false)
  assert.equal(current.meta.runtimeStatus, null)
  assert.deepEqual(await call('claude.getSessionMeta', { sessionId }), current.meta)
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:status').at(-1).meta, current.meta)

  assert.deepEqual(await call('acp:agents.controls', { sessionId }), {
    agent: { id: 'agy', name: 'Antigravity', version: '0.0.1' },
    revision: 1,
    controls: [
      { id: 'model', kind: 'model', name: 'Model', description: '', value: 'fake-large', options: [
        { value: 'fake-large', name: 'Fake Large', description: 'The thorough one' },
        { value: 'fake-small', name: 'Fake Small', description: '' },
      ] },
      { id: 'mode', kind: 'mode', name: 'Mode', description: '', value: 'ask', options: [
        { value: 'ask', name: 'Ask', description: 'Ask before every change' },
        { value: 'code', name: 'Code', description: 'Edit files and run commands' },
      ] },
    ],
    commands: [],
    images: true,
  })
  assert.deepEqual(await call('claude.getSupportedModels', { sessionId }), [
    { value: 'fake-large', displayName: 'Fake Large', description: 'The thorough one', source: 'agent' },
    { value: 'fake-small', displayName: 'Fake Small', description: '', source: 'agent' },
  ])
})

test('an answer is streamed, kept as a message and ends the turn', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { answer, end, events } = await turn(sessionId, 'say:Hello there', { clientMessageId: 'message-1' })

  assert.deepEqual(answer, { ok: true, accepted: true, queued: false })
  const current = await state(sessionId)
  const { sdkSessionId } = current.meta
  assert.deepEqual(end, { reason: 'completed', result: 'Hello there', sdkSessionId })

  // The message the user sent is shown under the id the client gave it.
  const messages = named(events, 'claude:message').map((item) => item.message)
  assert.deepEqual(messages.map((message) => [message.id === 'message-1', message.role, message.content]), [
    [true, 'user', 'say:Hello there'],
    [false, 'assistant', 'Hello there'],
  ])
  const stream = named(events, 'claude:stream').map((item) => item.data)
  assert.equal(stream.length, 3)
  assert.equal(stream.map((data) => data.text).join(''), 'Hello there')
  assert.ok(stream.every((data) => data.parentToolUseId === null))

  // While the agent has the message and has not reported anything, the turn waits for it.
  const statuses = named(events, 'claude:status').map((item) => item.meta.runtimeStatus)
  assert.deepEqual(statuses, ['waiting_for_api', null, null])
  assert.ok(named(events, 'claude:status').every((item) => item.meta.runtimeMessage === null))
  const order = events.map((item) => item.name)
  assert.ok(order.indexOf('claude:status') < order.indexOf('claude:stream'))
  assert.deepEqual(order.slice(-3), ['claude:result', 'claude:status', 'claude:turn-end'])

  const [result] = named(events, 'claude:result')
  assert.equal(result.result.subtype, 'success')
  assert.equal(result.result.result, 'Hello there')
  assert.equal(result.result.stop_reason, 'end_turn')
  assert.equal(result.result.session_id, sdkSessionId)

  assert.deepEqual(shown(current.messages), [{ user: 'say:Hello there' }, { assistant: 'Hello there' }])
  assert.equal(current.isStreaming, false)
  assert.equal(current.streamingText, '')
  assert.equal(current.meta.numTurns, 1)
})

test('later turns continue the conversation in the same process', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'first')
  await turn(sessionId, 'second')
  const third = await turn(sessionId, 'say:third answer')

  assert.equal(third.end.result, 'third answer')
  const prompts = agent.received('session/prompt')
  assert.deepEqual(prompts.map((frame) => frame.params.prompt), [
    [{ type: 'text', text: 'first' }],
    [{ type: 'text', text: 'second' }],
    [{ type: 'text', text: 'say:third answer' }],
  ])
  assert.equal(new Set(prompts.map((frame) => frame.params.sessionId)).size, 1)
  assert.deepEqual(agent.pids().length, 1)
  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages), [
    { user: 'first' }, { assistant: 'You said: first' },
    { user: 'second' }, { assistant: 'You said: second' },
    { user: 'say:third answer' }, { assistant: 'third answer' },
  ])
  assert.equal(current.meta.numTurns, 3)
})

test('tool calls become rows that follow the call to its end', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { end, events } = await turn(sessionId, 'tool:t1:list files\nfail:t2:remove it\ndiff:t3:src/a.txt\nsay:done')

  assert.equal(end.reason, 'completed')
  const uses = named(events, 'claude:tool-use').map((item) => item.toolCall)
  assert.deepEqual(uses.map(({ timestamp: _time, ...row }) => row), [
    { id: 't1', sessionId, toolName: 'execute', title: 'list files', input: { command: 'list files' }, status: 'running', parentToolUseId: null },
    { id: 't2', sessionId, toolName: 'execute', title: 'remove it', input: { command: 'remove it' }, status: 'running', parentToolUseId: null },
    { id: 't3', sessionId, toolName: 'edit', title: 'Edit src/a.txt', input: {}, status: 'running', parentToolUseId: null },
  ])
  assert.deepEqual(named(events, 'claude:tool-result').map((item) => item.result), [
    { id: 't1', result: 'ran list files', status: 'completed' },
    { id: 't2', result: 'could not run remove it', status: 'error' },
    { id: 't3', locations: [{ path: 'src/a.txt' }], result: 'Changed src/a.txt',
      diffs: [{ path: 'src/a.txt', oldText: 'old line\n', newText: 'new line\n' }], status: 'completed' },
  ])

  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages), [
    { user: 'tool:t1:list files\nfail:t2:remove it\ndiff:t3:src/a.txt\nsay:done' },
    { tool: 'execute', title: 'list files', status: 'completed', result: 'ran list files' },
    { tool: 'execute', title: 'remove it', status: 'error', result: 'could not run remove it' },
    { tool: 'edit', title: 'Edit src/a.txt', status: 'completed', result: 'Changed src/a.txt' },
    { assistant: 'done' },
  ])
  assert.deepEqual(current.messages[3].diffs, [{ path: 'src/a.txt', oldText: 'old line\n', newText: 'new line\n' }])
})

test('thoughts, a plan, commands, usage and a mode change reach the client', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { events } = await turn(sessionId, 'think:pondering\nplan:first|second\ncommands\nusage\nmode:code\nsay:ok')

  assert.deepEqual(named(events, 'claude:stream').map((item) => item.data)[0], { thinking: 'pondering', parentToolUseId: null })
  const [plan] = named(events, 'claude:tool-use').map((item) => item.toolCall)
  assert.equal(plan.toolName, 'plan')
  assert.deepEqual(plan.input, { entries: [
    { content: 'first', priority: 'medium', status: 'in_progress' },
    { content: 'second', priority: 'medium', status: 'pending' },
  ] })
  // The plan of a turn is done when the turn is.
  assert.deepEqual(named(events, 'claude:tool-result').map((item) => item.result), [{ id: plan.id, status: 'completed' }])

  const commands = [
    { name: 'compact', description: 'Shorten the conversation', argumentHint: '' },
    { name: 'review', description: 'Review a change', argumentHint: '<target>' },
  ]
  assert.deepEqual(named(events, 'claude:commands'), [{ sessionId, commands }])
  assert.deepEqual(await call('claude.getSupportedCommands', { sessionId }), commands)

  const current = await state(sessionId)
  assert.deepEqual(shown(current.messages), [
    { user: 'think:pondering\nplan:first|second\ncommands\nusage\nmode:code\nsay:ok' },
    { assistant: '', thinking: 'pondering' },
    { tool: 'plan', title: 'Plan', status: 'completed' },
    { assistant: 'ok' },
  ])
  assert.equal(current.meta.contextTokens, 1200)
  assert.equal(current.meta.contextWindow, 200000)
  assert.equal(current.meta.totalCost, 0.25)
  assert.equal(current.meta.inputTokens, 900)
  assert.equal(current.meta.outputTokens, 300)
  assert.deepEqual(await call('claude.getContextUsage', { sessionId }), {
    categories: [{ name: 'Context', tokens: 1200, color: '#8B5CF6' }],
    totalTokens: 1200,
    maxTokens: 200000,
    percentage: 1,
    model: 'fake-large',
    apiUsage: { input_tokens: 900, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  })

  const { controls, revision } = await call('acp:agents.controls', { sessionId })
  assert.equal(controls.find((control) => control.kind === 'mode').value, 'code')
  assert.equal(revision, 2)
  assert.equal(current.meta.agentControlsRevision, 2)
})

test('a second plan of the same turn updates the row of the first', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { events } = await turn(sessionId, 'plan:one|two\nplan:one|two|three')

  const uses = named(events, 'claude:tool-use')
  assert.equal(uses.length, 1)
  const results = named(events, 'claude:tool-result').map((item) => item.result)
  assert.deepEqual(results[0].input.entries.map((entry) => entry.content), ['one', 'two', 'three'])
  const rows = (await state(sessionId)).messages.filter((item) => item.toolName === 'plan')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].input.entries.length, 3)

  // The next turn has its own plan.
  const next = await turn(sessionId, 'plan:again')
  assert.equal(named(next.events, 'claude:tool-use').length, 1)
  assert.equal((await state(sessionId)).messages.filter((item) => item.toolName === 'plan').length, 2)
})

test('a turn the agent ends early says why', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const { end, events } = await turn(sessionId, 'say:partial\nstop:max_tokens')

  assert.equal(end.reason, 'completed')
  assert.equal(named(events, 'claude:result')[0].result.stop_reason, 'max_tokens')
  assert.deepEqual(shown((await state(sessionId)).messages).slice(1), [
    { assistant: 'partial' },
    { system: 'Antigravity ended the turn early (max_tokens).' },
  ])
})

test('pictures go to the agent as image blocks', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  const { end } = await turn(sessionId, 'what is this', { images: [`data:image/png;base64,${pixel}`] })

  assert.equal(end.result, 'You said: what is this (+1 image)')
  assert.deepEqual(agent.received('session/prompt')[0].params.prompt, [
    { type: 'image', mimeType: 'image/png', data: pixel },
    { type: 'text', text: 'what is this' },
  ])
  assert.equal((await state(sessionId)).messages[0].content, 'what is this\n[1 image attached]')
})

test('a very large tool output and input are kept in part', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  await turn(sessionId, 'big:b1:250000')

  const [, row] = (await state(sessionId)).messages
  assert.equal(row.status, 'completed')
  assert.equal(row.result, `${'x'.repeat(100_000)}\n… (150000 more characters)`)
  assert.deepEqual(row.input, { script: `${'y'.repeat(2_000)}\n… (248000 more characters)` })
})

test('what is kept about tool calls does not outgrow the timeline the session keeps', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  // More tool calls than a session keeps messages, over two turns.
  const steps = (from) => Array.from({ length: 200 }, (_, index) => `tool:s${from + index}:step ${from + index}`).join('\n')
  await turn(sessionId, steps(0))
  const { end, events } = await turn(sessionId, steps(200))
  assert.equal(end.reason, 'completed')
  assert.equal(named(events, 'claude:tool-use').length, 200)

  const record = runtime.__sessionsForTests().records.get(sessionId)
  const rows = record.messages.filter((item) => item.toolName).map((item) => item.id)
  assert.equal(rows.at(-1), 's399')
  assert.ok(record.tools.size <= record.messages.length, `${record.tools.size} tool calls known for ${record.messages.length} messages`)
  // Every row the timeline still has is still followed.
  assert.deepEqual(rows.filter((id) => !record.tools.has(id)), [])
  assert.equal((await turn(sessionId, 'tool:s399:step 399 again\nsay:done')).events.filter((item) => item.name === 'claude:tool-use').length, 0)
})

test('the same message sent twice runs one turn', async () => {
  const agent = fake()
  const sessionId = await started(agent)
  const first = await turn(sessionId, 'say:once', { clientMessageId: 'retry-1' })
  assert.equal(first.end.reason, 'completed')

  await new Promise((resolve) => setImmediate(resolve))
  const again = await call('claude.sendMessage', { sessionId, prompt: 'say:once', clientMessageId: 'retry-1' })
  assert.deepEqual(again, { ok: true, duplicate: true })
  assert.equal(named(eventsOf(sessionId), 'claude:turn-end').length, 1)
  assert.equal(agent.received('session/prompt').length, 1)
  assert.equal((await state(sessionId)).messages.filter((item) => item.role === 'user').length, 1)

  // Sent again while its turn still runs, it is neither queued nor shown a second time.
  const from = mark()
  assert.deepEqual(await call('claude.sendMessage', { sessionId, prompt: 'wait', clientMessageId: 'retry-2' }),
    { ok: true, accepted: true, queued: false })
  assert.deepEqual(await call('claude.sendMessage', { sessionId, prompt: 'wait', clientMessageId: 'retry-2' }),
    { ok: true, duplicate: true, pending: true })
  await call('claude.interruptTurn', { sessionId })
  await event(sessionId, 'claude:turn-end', { from })
  await new Promise((resolve) => setImmediate(resolve))
  const repeated = await call('claude.sendMessage', { sessionId, prompt: 'wait', clientMessageId: 'retry-2' })
  assert.deepEqual(repeated, { ok: true, aborted: true, duplicate: true })
  assert.equal(named(eventsOf(sessionId, from), 'claude:turn-end').length, 1)
  assert.equal(agent.received('session/prompt').length, 2)
})

test('both agents run side by side, each in its own process', async () => {
  const agy = fake({}, 'agy')
  const grok = fake({}, 'grok')
  const first = await started(agy)
  const second = await started(grok)
  const [one, two] = await Promise.all([turn(first, 'say:from the first'), turn(second, 'say:from the second')])

  assert.equal(one.end.result, 'from the first')
  assert.equal(two.end.result, 'from the second')
  assert.deepEqual((await state(second)).agent, { id: 'grok', name: 'Grok', version: '0.0.1' })
  assert.equal(agy.pids().length, 1)
  assert.equal(grok.pids().length, 1)
  assert.notEqual(agy.pids()[0], grok.pids()[0])
  assert.ok(named(one.events, 'claude:message').every((item) => item.message.sessionId === first))
})
