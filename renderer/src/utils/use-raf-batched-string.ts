import { useEffect, useMemo } from 'react'
import type { PanelActivation } from './panel-activation'

// The IPC owner writes to the buffer, but only the live rows subscribe to
// published snapshots. peek() includes deltas that arrived before the frame.
export function createBatchedString(initial: string, activation: PanelActivation) {
  let buffer = initial
  let snapshot = initial
  let frame: number | null = null
  const listeners = new Set<() => void>()

  function cancel() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
  }
  function publish() {
    frame = null
    if (snapshot === buffer) return
    snapshot = buffer
    listeners.forEach(notify => notify())
  }
  function schedule() {
    if (frame === null && activation.current && listeners.size && snapshot !== buffer) {
      frame = requestAnimationFrame(publish)
    }
  }
  return {
    subscribe(notify: () => void) {
      listeners.add(notify)
      schedule()
      return () => {
        listeners.delete(notify)
        if (!listeners.size) cancel()
      }
    },
    bind() {
      const unsubscribe = activation.subscribe(active => active ? schedule() : cancel())
      schedule()
      return () => {
        unsubscribe()
        cancel()
      }
    },
    getSnapshot: () => snapshot,
    hasContent: () => snapshot.length > 0,
    peek: () => buffer,
    append(delta: string) {
      if (!delta) return
      buffer += delta
      schedule()
    },
    reset(next: string) {
      cancel()
      buffer = next
      // Final messages can arrive before the next frame, even on hidden tabs.
      publish()
    },
  }
}

export type BatchedString = ReturnType<typeof createBatchedString>

export function useRafBatchedString(initial: string, { activation }: { activation: PanelActivation }) {
  const store = useMemo(() => createBatchedString(initial, activation), [initial, activation])
  useEffect(store.bind, [store])
  return store
}
