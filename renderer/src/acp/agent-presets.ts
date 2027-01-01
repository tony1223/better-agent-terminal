// The presets of the agents that run in their own programs (Antigravity and Grok).
//
// They are part of AGENT_PRESETS, so a saved terminal keeps its preset and its name everywhere.
// Whether a host can run them is a separate question that only the host answers: see agents.ts.

import type { AgentPreset } from '../types/agent-presets'

export const ACP_AGENT_PRESETS: AgentPreset[] = [
  { id: 'agy-agent', name: 'Antigravity Agent', icon: '▲', color: '#4285f4', backend: 'sdk' },
  { id: 'agy-agent-worktree', name: 'Antigravity Agent (Worktree)', icon: '▲', color: '#4285f4', backend: 'sdk', needsGitRepo: true },
  { id: 'grok-agent', name: 'Grok Agent', icon: '✸', color: '#8b5cf6', backend: 'sdk' },
  { id: 'grok-agent-worktree', name: 'Grok Agent (Worktree)', icon: '✸', color: '#8b5cf6', backend: 'sdk', needsGitRepo: true },
]

export const isAcpAgentPreset = (preset: string | null | undefined): boolean =>
  typeof preset === 'string' && ACP_AGENT_PRESETS.some(item => item.id === preset)

// A session of these presets runs in a git worktree of its own, which the panel makes before
// the first start.
export const isAcpWorktreePreset = (preset: string | null | undefined): boolean =>
  isAcpAgentPreset(preset) && ACP_AGENT_PRESETS.some(item => item.id === preset && item.needsGitRepo === true)
