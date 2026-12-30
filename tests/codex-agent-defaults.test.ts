import * as assert from 'assert'

type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

let savedSettings = {}

;(globalThis as { window?: unknown }).window = {
  __TAURI_INTERNALS__: {
    invoke: (async <T>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'settings_save') savedSettings = JSON.parse(String(args?.data))
      if (cmd === 'settings_load') return JSON.stringify(savedSettings) as T
      if (cmd === 'settings_save' || cmd === 'workspace_save') return true as T
      if (cmd === 'app_set_dock_badge') return undefined as T
      throw new Error(`unexpected invoke: ${cmd}`)
    }) satisfies TauriInvoke,
  },
}

async function main() {
  const { settingsStore } = await import('../renderer/src/stores/settings-store.ts')
  const { workspaceStore } = await import('../renderer/src/stores/workspace-store.ts')

  assert.equal(settingsStore.getSettings().codexBlueMode, false)
  await settingsStore.setCodexBlueMode(true)
  await settingsStore.load()
  assert.equal(settingsStore.getSettings().codexBlueMode, true)
  await settingsStore.setCodexBlueMode(false)
  await settingsStore.load()
  assert.equal(settingsStore.getSettings().codexBlueMode, false)

  for (const model of ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'o3', 'o4-mini', 'gpt-4.1']) {
    savedSettings = { defaultCodexModel: model }
    await settingsStore.load()
    assert.equal(settingsStore.getSettings().defaultCodexModel, undefined, model + ' should reset to agent default')
    assert.equal(settingsStore.getSettings().defaultCodexModelCustom, undefined)
  }
  savedSettings = { defaultCodexModel: 'o3', defaultCodexModelCustom: true }
  await settingsStore.load()
  assert.equal(settingsStore.getSettings().defaultCodexModel, 'o3', 'preserve explicit custom IDs')

  settingsStore.setDefaultCodexModel('gpt-6.2-sol', false)
  settingsStore.setDefaultCodexEffort('max')

  const workspace = workspaceStore.addWorkspace('Codex defaults', 'C:/project')
  const first = workspaceStore.addTerminal(workspace.id, 'codex-agent')
  assert.equal(first.model, 'gpt-6.2-sol', 'new Codex agent should snapshot the configured default model')
  assert.equal(first.agentParams?.effortLevel, 'max', 'new Codex agent should snapshot the configured default effort')

  settingsStore.setDefaultCodexModel('gpt-6.1-terra')
  settingsStore.setDefaultCodexEffort('low')
  workspaceStore.updateTerminalAgentParams(first.id, { sandboxMode: 'read-only' })
  const preserved = workspaceStore.getState().terminals.find(terminal => terminal.id === first.id)
  assert.equal(preserved?.model, 'gpt-6.2-sol', 'changing defaults must not rewrite an existing Codex agent model')
  assert.equal(preserved?.agentParams?.effortLevel, 'max', 'changing defaults must not rewrite an existing Codex agent effort')

  const second = workspaceStore.addTerminal(workspace.id, 'codex-agent-worktree')
  assert.equal(second.model, 'gpt-6.1-terra', 'later Codex agents should use the latest default model')
  assert.equal(second.agentParams?.effortLevel, 'low', 'later Codex agents should use the latest default effort')

  const claude = workspaceStore.addTerminal(workspace.id, 'claude-code')
  assert.equal(claude.model, undefined, 'Codex defaults must not leak into Claude agents')
  assert.equal(claude.agentParams, undefined, 'Codex params must not leak into Claude agents')

  const focusedBeforeStaging = workspaceStore.getState().focusedTerminalId
  const staged = workspaceStore.addTerminal(workspace.id, 'codex-agent', { focus: false })
  assert.equal(
    workspaceStore.getState().focusedTerminalId,
    focusedBeforeStaging,
    'a staged handoff target must not mount before its session and context are ready',
  )
  assert.notEqual(staged.id, focusedBeforeStaging)

  console.log('Codex agent defaults: passed')
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack || error.message : String(error))
  process.exit(1)
})
