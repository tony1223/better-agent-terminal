import { useSyncExternalStore } from 'react'
import { host } from '../host-api'

// One account per window. Share the lookup across all mounted Codex tabs.
const empty: ReadonlySet<string> = new Set()
let models = empty
let generation = 0
const listeners = new Set<() => void>()

function publish(next: ReadonlySet<string>) {
  models = next
  listeners.forEach(listener => listener())
}

export async function refreshCodexBlueModels() {
  if (!listeners.size) return
  const request = ++generation
  try {
    const ids: string[] = await host.codex.blueModels()
    if (request === generation) publish(Array.isArray(ids) ? new Set(ids) : empty)
  } catch {
    // An older or disconnected host cannot confirm Blue access.
    if (request === generation) publish(empty)
  }
}

function accountChanged() {
  publish(empty)
  void refreshCodexBlueModels()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1) {
    window.addEventListener('codex-account-switched', accountChanged)
    void refreshCodexBlueModels()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      window.removeEventListener('codex-account-switched', accountChanged)
      generation++
      models = empty
    }
  }
}

const skip = () => () => {}
export function useCodexBlueModels(enabled: boolean): ReadonlySet<string> {
  return useSyncExternalStore(enabled ? subscribe : skip, () => enabled ? models : empty)
}
