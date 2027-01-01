// Decisions behind re-adopting the permission / AskUserQuestion prompts the
// host is still blocked on. Kept free of React so they can be unit tested.

export interface PendingPromptLike {
  toolUseId?: string
}

/**
 * How a host snapshot is applied to the panel's single prompt slot.
 * - `replace`: the snapshot is authoritative (mount, reconnect, resync), so a
 *   different prompt in the slot gives way to it.
 * - `fill-empty`: recovery after a prompt was dismissed; only an empty slot is
 *   filled, so a card the user may be about to answer is never swapped out
 *   from under them.
 */
export type PromptAdoptMode = 'replace' | 'fill-empty'

/** The prompt the slot should hold after adopting `incoming`. Returns `current`
 *  itself (same reference) when nothing should change. */
export function adoptPendingPrompt<T extends PendingPromptLike>(
  current: T | null,
  incoming: T,
  mode: PromptAdoptMode,
): T | null {
  if (!current) return incoming
  if (mode === 'fill-empty') return current
  if (current.toolUseId === incoming.toolUseId) return current
  return incoming
}

export interface PromptRecoveryMark {
  sessionId: string
  /** Value of the panel's prompt-event counter when the host was asked. */
  promptSeq: number
}

/** Whether a recovery snapshot may still be applied: the panel shows the same
 *  session and no prompt event (new prompt, dismissal, reset) arrived while the
 *  host was being asked. Unrelated stream events must not invalidate it. */
export function isPromptRecoveryCurrent(asked: PromptRecoveryMark, now: PromptRecoveryMark): boolean {
  return asked.sessionId === now.sessionId && asked.promptSeq === now.promptSeq
}
