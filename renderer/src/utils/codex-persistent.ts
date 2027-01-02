import { splitCodexModelSelection } from './codex-models'

export interface PersistentLimits {
  minutes: number
  tokens: number
}

export interface PersistentState {
  limits: PersistentLimits
  elapsedMs: number | null
  tokensUsed: number
  sleepRemainingMs: number | null
  limitReached: 'time' | 'token' | null
}

export type TurnControl =
  | { op: 'capabilities' }
  | { op: 'configure'; model: string; limits: PersistentLimits | null }
  | { op: 'steer'; expectedTurnId: string; text: string; images?: string[]; audioPaths?: string[] }

export function supportsPersistent(model: string, models: readonly string[]) {
  return models.includes(splitCodexModelSelection(model).model)
}

export function parsePersistentCommand(text: string): 'toggle' | 'on' | 'off' | 'invalid' | null {
  const match = /^\/persistent(?:\s+([\s\S]+))?$/.exec(text.trim())
  if (!match) return null
  if (!match[1]) return 'toggle'
  return match[1] === 'on' || match[1] === 'off' ? match[1] : 'invalid'
}

export function parseLimits(minutes: string, tokens: string): PersistentLimits | null {
  if (![minutes, tokens].every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) return null
  if (Number(minutes) > 0xffffffff) return null
  return { minutes: Number(minutes), tokens: Number(tokens) }
}

export function persistentActivity(
  state: PersistentState, sinceSnapshotMs: number,
  label: (key: 'running' | 'resting' | 'waking' | 'stopping' | 'min') => string,
): string {
  const delta = Math.max(0, sinceSnapshotMs)
  const elapsed = Math.floor(((state.elapsedMs ?? 0) + delta) / 1000)
  const format = (seconds: number) => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':')
  const wake = state.sleepRemainingMs === null ? null : Math.max(0, Math.ceil((state.sleepRemainingMs - delta) / 1000))
  const activity = state.limitReached ? label('stopping') : wake === null ? label('running')
    : wake ? label('resting') + ' · ' + format(wake) : label('waking')
  const time = format(elapsed) + (state.limits.minutes ? ' / ' + state.limits.minutes + ' ' + label('min') : '')
  const tokens = state.tokensUsed.toLocaleString() + (state.limits.tokens ? ' / ' + state.limits.tokens.toLocaleString() : '')
  return '∞ ' + activity + ' · ' + time + ' · ' + tokens + ' tokens'
}
