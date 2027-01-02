import type { TerminalInstance } from '../types'
import { isPtyPreset, panelOfPreset } from '../../../shared/providers.mjs'

// Only the first restore owns the whole saved list. Later passes must ignore
// newly opened tabs (created elsewhere), closed tabs and already live PTYs.
export function planPtyRestores<T extends Pick<TerminalInstance, 'id' | 'agentPreset' | 'procfilePath'>>(
  terminals: readonly T[],
  previouslyDeferred: ReadonlySet<string> | undefined,
  enabled: (terminal: T) => boolean,
) {
  const ready: T[] = []
  const deferred = new Set<string>()
  for (const terminal of terminals) {
    if (previouslyDeferred && !previouslyDeferred.has(terminal.id)) continue
    if (terminal.procfilePath || !isPtyPreset(terminal.agentPreset)) continue
    if (enabled(terminal)) ready.push(terminal)
    else deferred.add(terminal.id)
  }
  return { ready, deferred }
}

export function rememberMountedWorkspace(
  previous: ReadonlySet<string>,
  workspaceId: string,
): Set<string> {
  if (previous.has(workspaceId) && previous instanceof Set) return previous
  return new Set(previous).add(workspaceId)
}

type TerminalMountState = Pick<
  TerminalInstance,
  'agentPreset' | 'hasPendingAction' | 'isAgentRunning' | 'procfilePath'
>

export function shouldKeepTerminalPanelMounted(terminal: TerminalMountState): boolean {
  const isPlainTerminal = !terminal.agentPreset || terminal.agentPreset === 'none'

  return isPlainTerminal
    || terminal.isAgentRunning === true
    || terminal.hasPendingAction === true
    || Boolean(terminal.procfilePath)
    || panelOfPreset(terminal.agentPreset) === 'claude-channel'
    || panelOfPreset(terminal.agentPreset) === 'claude-cli-agent'
}
