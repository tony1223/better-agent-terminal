import { useCallback, useState } from 'react'
import { host } from '../host-api'
import { usePanelVisibleEffect, type PanelActivation } from './panel-activation'

export function useAgentGitBranch(activation: PanelActivation, cwd: string, enabled: boolean) {
  const [branch, setBranch] = useState<string | null>(null)
  usePanelVisibleEffect(activation, useCallback(() => {
    if (!enabled || !cwd) return
    let disposed = false
    let inFlight = false
    let timer: number | undefined
    const refresh = async () => {
      if (inFlight || disposed) return
      window.clearTimeout(timer)
      inFlight = true
      try {
        const next = await host.git.getBranch(cwd)
        if (!disposed) setBranch(next)
      } catch {
        if (!disposed) setBranch(null)
      } finally {
        inFlight = false
        if (!disposed) timer = window.setTimeout(refresh, 5000)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [enabled, cwd]))
  return branch
}
