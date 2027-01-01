import assert from 'node:assert/strict'
import { before, beforeEach, test } from 'node:test'

type Fields = Record<string, unknown>
const calls: { cmd: string; args: Fields }[] = []
const handlers = new Map<string, (args: Fields) => unknown>()
const of = (cmd: string) => calls.filter(call => call.cmd === cmd).map(call => call.args)
const agy = { id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'], available: true }
const grok = { id: 'grok', name: 'Grok', presets: ['grok-agent', 'grok-agent-worktree'], available: true }

let session: typeof import('../../renderer/src/acp/agent-session')
let agents: typeof import('../../renderer/src/acp/agents')
let store: typeof import('../../renderer/src/stores/workspace-store').workspaceStore

before(async () => {
  ;(globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Fields = {}) => {
        calls.push({ cmd, args })
        return handlers.get(cmd)?.(args)
      },
    },
    batAppAPI: { debug: { isDebugMode: false } },
    location: { search: '' },
  }
  store = (await import('../../renderer/src/stores/workspace-store')).workspaceStore
  session = await import('../../renderer/src/acp/agent-session')
  agents = await import('../../renderer/src/acp/agents')
})

function restore(...terminals: Fields[]) {
  ;(store as unknown as { applySerializedData(data: string): void }).applySerializedData(JSON.stringify({
    workspaces: [{ id: 'ws', name: 'App', folderPath: '/work/app', createdAt: 1 }],
    activeWorkspaceId: 'ws',
    terminals: terminals.map(item => ({ workspaceId: 'ws', agentPreset: 'agy-agent', ...item })),
  }))
}

beforeEach(() => {
  handlers.clear()
  handlers.set('workspace_save', () => true)
  handlers.set('acp_agents', args => args.op === 'list' ? [agy, grok] : null)
  let current: Fields | null = null
  handlers.set('claude_get_session_state', () => current)
  handlers.set('claude_start_session', args => {
    const options = args.options as Fields
    const sdkSessionId = options.sdkSessionId ?? 'new'
    current = { agent: { id: String(options.agentPreset).split('-')[0] }, sdkSessionId, messages: [] }
    return { ok: true, sdkSessionId }
  })
  restore({ id: 'tab', sdkSessionId: 'saved' })
  calls.length = 0
})

test('only installed ACP agents appear and a remote or missing agent never falls through to Claude', async () => {
  handlers.set('acp_agents', () => [{ ...agy, available: false }, grok])
  assert.deepEqual(await agents.withOfferedAgentPresets(['claude-code', 'agy-agent']), ['claude-code', ...grok.presets])
  assert.equal((await session.openAgentSession('tab')).ok, false)
  handlers.set('acp_agents', () => [])
  assert.deepEqual(await agents.withOfferedAgentPresets(['codex-agent']), ['codex-agent'])
  assert.equal((await session.openAgentSession('tab', 'restarted')).ok, false)
  assert.equal(of('claude_start_session').length, 0)
  assert.equal(of('claude_stop_session').length, 0)
})

test('restores the saved conversation and reuses it on remount', async () => {
  const [first, second] = await Promise.all([session.openAgentSession('tab'), session.openAgentSession('tab')])
  assert.ok(first.ok && second.ok)
  assert.deepEqual(first.state, second.state)
  assert.deepEqual(of('claude_start_session').map(call => call.options), [{
    agentPreset: 'agy-agent', permissionMode: 'default', sdkSessionId: 'saved',
    cwd: '/work/app', workspaceId: 'ws', workspaceName: 'App',
  }])
})

test('the same provider cannot replace a live session with a conversation open elsewhere', async () => {
  restore({ id: 'tab', sdkSessionId: 'saved' }, { id: 'owner', agentPreset: 'agy-agent-worktree', sdkSessionId: 'other' })
  assert.ok((await session.openAgentSession('tab')).ok)
  const result = await session.openAgentSession('tab', { load: 'other' })
  assert.ok(!result.ok)
  assert.equal(result.failure.code, 'already_open')
  assert.equal(of('claude_start_session').length, 1)
  assert.equal(of('claude_stop_session').length, 0)
  assert.equal(store.getState().terminals.find(t => t.id === 'tab')?.sdkSessionId, 'saved')
})

test('different ACP providers may use the same conversation ID and do not inherit permission bypass', async () => {
  restore({ id: 'tab', agentPreset: 'grok-agent', permissionMode: 'bypassPermissions' }, { id: 'owner', sdkSessionId: 'other' })
  assert.ok((await session.openAgentSession('tab', { load: 'other' })).ok)
  const options = of('claude_start_session')[0].options as Fields
  assert.equal(options.agentPreset, 'grok-agent')
  assert.equal(options.permissionMode, 'default')
  assert.equal(options.sdkSessionId, 'other')
})

test('a failed session probe does not cause another start', async () => {
  handlers.set('claude_get_session_state', () => { throw new Error('unavailable') })
  assert.equal((await session.openAgentSession('tab')).ok, false)
  assert.equal(of('claude_start_session').length, 0)
})

test('a worktree preset starts only in the dedicated checkout', async () => {
  restore({ id: 'tab', agentPreset: 'grok-agent-worktree' })
  handlers.set('worktree_create', () => ({ success: false }))
  assert.equal((await session.openAgentSession('tab')).ok, false)
  assert.equal(of('claude_start_session').length, 0)
  handlers.set('worktree_create', () => ({ success: true, worktreePath: '/work/tree', branchName: 'bat/tab' }))
  assert.ok((await session.openAgentSession('tab')).ok)
  const options = of('claude_start_session')[0].options as Fields
  assert.equal(options.cwd, '/work/tree')
  assert.equal(options.worktreePath, '/work/tree')
  assert.equal(options.useWorktree, true)
})

test('a delayed queued send is not retried or treated as rejected on timeout', async () => {
  handlers.set('claude_send_message', () => { throw new Error('sidecar: timeout waiting for claude.sendMessage') })
  assert.deepEqual(await session.handOverMessage('tab', 'hello', [], 'm1', { queued: true }), { kind: 'waiting' })
  assert.deepEqual(of('claude_send_message').map(args => args.clientMessageId), ['m1'])
})

test('a session owned by a different agent cannot be adopted or replaced on remount', async () => {
  handlers.set('claude_get_session_state', () => ({ agent: { id: 'grok' }, messages: [] }))
  assert.equal((await session.openAgentSession('tab')).ok, false)
  assert.equal(of('claude_start_session').length, 0)
  assert.equal(of('claude_stop_session').length, 0)
})
