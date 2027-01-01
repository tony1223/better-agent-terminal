import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { formatTaskClock } from '../lib/agent-task-tree'
import { usePanelVisibleEffect, type PanelActivation } from '../utils/panel-activation'
import type { BatchedString } from '../utils/use-raf-batched-string'
import { translateRuntimeMessage } from '../utils/runtime-status-message'
import { LinkedText } from './PathLinker'
import { ChatMarkdown } from './ChatMarkdown'
import { CODEX_FILE_CITATION } from '../utils/codex-file-citation'
import { ReasoningSummary } from './ReasoningSummary'

import { persistentActivity, type PersistentState } from '../utils/codex-persistent'

interface RuntimeMeta {
  persistent?: PersistentState | null
  runtimeStatus?: string | null
  runtimeMessage?: string | null
  runtimeStatusStartedAt?: number | null
}

function runtimeWaitingMessage(t: TFunction, meta: RuntimeMeta | null, now: number): string | null {
  if (!meta?.runtimeStatus) return null
  const startedAt = typeof meta.runtimeStatusStartedAt === 'number' ? meta.runtimeStatusStartedAt : now
  const elapsedMs = Math.max(0, now - startedAt)
  const elapsed = elapsedMs >= 1000 ? ` (${Math.floor(elapsedMs / 1000)}s)` : ''
  const translated = translateRuntimeMessage(t, meta.runtimeMessage)
  if (meta.runtimeStatus === 'compacting') {
    return `${translated || t('claude.runtimeStatus.compacting')}${elapsed}`
  }
  if (meta.runtimeStatus === 'waiting_for_api' && elapsedMs >= 8000) {
    return `${translated || t('claude.runtimeStatus.waiting')}${elapsed}`
  }
  if (meta.runtimeStatus === 'starting' && elapsedMs >= 8000) {
    return `${translated || t('claude.runtimeStatus.preparing')}${elapsed}`
  }
  if (meta.runtimeStatus === 'queued') {
    return `${translated || t('claude.runtimeStatus.queued')}${elapsed}`
  }
  if (meta.runtimeStatus === 'reconnecting') {
    return `${translated || t('claude.runtimeStatus.reconnecting')}${elapsed}`
  }
  return null
}

// A single clock drives both the waiting row and the footer. Its start time
// survives tab switches, but inactive panels need no ticking or reconciliation.
function createAgentClock(streaming: boolean) {
  let now = Date.now()
  const startedAt = streaming ? now : null
  const listeners = new Set<() => void>()
  function tick() {
    now = Date.now()
    listeners.forEach(notify => notify())
  }
  return {
    startedAt,
    getSnapshot: () => now,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    start() {
      tick()
      const timer = window.setInterval(tick, 1000)
      return () => window.clearInterval(timer)
    },
  }
}

export type AgentClock = ReturnType<typeof createAgentClock>

export function useAgentClock(activation: PanelActivation, isStreaming: boolean, hasTasks: boolean) {
  const clock = useMemo(() => createAgentClock(isStreaming), [isStreaming])
  const running = isStreaming || hasTasks
  usePanelVisibleEffect(activation, useCallback(() => {
    if (running) return clock.start()
  }, [clock, running]))
  return clock
}

export function TaskElapsed({ clock, timestamp }: { clock: AgentClock; timestamp: number }) {
  const now = useSyncExternalStore(clock.subscribe, clock.getSnapshot)
  return <>{formatTaskClock(now - timestamp)}</>
}

interface LiveProps {
  text: BatchedString
  thinking: BatchedString
  clock: AgentClock
  lastEvent: RefObject<number>
  awaitingUser: boolean
  meta: RuntimeMeta | null
}

export function AgentTurnStatus({ live, inline = false }: { live: LiveProps; inline?: boolean }) {
  const { t } = useTranslation()
  const { clock, lastEvent, awaitingUser, meta, text, thinking } = live
  const responding = useSyncExternalStore(text.subscribe, text.hasContent)
  const reasoning = useSyncExternalStore(thinking.subscribe, thinking.hasContent)
  const activity = responding ? t('claude.turnResponding') : reasoning ? t('claude.thinking') : t('claude.turnWorking')
  const now = useSyncExternalStore(clock.subscribe, clock.getSnapshot)
  // Anchor host durations to the receiving clock (remote clocks may differ).
  const persistent = meta?.persistent
  const receivedAt = useMemo(() => Date.now(), [persistent])
  if (clock.startedAt === null) return null
  const elapsed = Math.max(0, Math.floor((now - clock.startedAt) / 1000))
  const quiet = awaitingUser ? 0 : Math.max(0, Math.floor((now - (lastEvent.current ?? now)) / 1000))
  const stalled = !persistent && quiet >= 30
  const message = stalled ? t('claude.turnQuiet', { quiet, elapsed }) : runtimeWaitingMessage(t, meta, now)
  // The footer keeps ticking even when a sleep interrupts the response.
  if (persistent && inline && (persistent.sleepRemainingMs !== null || persistent.limitReached)) return null
  if (persistent && !awaitingUser && !inline) return (
    <div className="claude-turn-status codex-persistent-status">
      <span className="claude-turn-status-dot" />
      <span className="claude-turn-status-text">{persistentActivity(persistent, now - receivedAt, key => t(`claude.persistent.${key}`))}</span>
      <span className="claude-turn-status-hint">{t('claude.turnStopHint')}</span>
    </div>
  )
  if (inline) return (
    <div className="tl-item">
      <div className="tl-dot dot-thinking" />
      <div className={'tl-content claude-thinking' + (stalled ? ' claude-thinking-stalled' : '')}>
        <span className="claude-thinking-text">{message || t('claude.thinking')}</span>
        {!stalled && <span className="claude-thinking-dots"><span>.</span><span>.</span><span>.</span></span>}
        {!stalled && elapsed >= 3 && <span className="claude-thinking-elapsed">{elapsed}s</span>}
      </div>
    </div>
  )
  return (
    <div className={'claude-turn-status' + (stalled ? ' stalled' : '')}>
      <span className="claude-turn-status-dot" />
      <span className="claude-turn-status-text">{stalled ? message : (message || activity) + ' · ' + elapsed + 's'}</span>
      <span className="claude-turn-status-hint">{t('claude.turnStopHint')}</span>
    </div>
  )
}

interface OutputProps {
  live: LiveProps
  showThinkingMsg: boolean
  reasoningCwd?: string
  onOutput: () => void
}

export function AgentLiveOutput({ live, showThinkingMsg, reasoningCwd, onOutput }: OutputProps) {
  const { t } = useTranslation()
  const { text, thinking, clock } = live
  const [expanded, setExpanded] = useState(false)
  const streamingText = useSyncExternalStore(text.subscribe, text.getSnapshot)
  const hasThinking = useSyncExternalStore(thinking.subscribe, thinking.hasContent)
  const visibleThinking = hasThinking && showThinkingMsg
  const codex = reasoningCwd !== undefined
  useEffect(onOutput, [onOutput, streamingText, visibleThinking, expanded])

  return <>
    {clock.startedAt !== null && !streamingText && !visibleThinking && <AgentTurnStatus live={live} inline />}
    {visibleThinking && (
      <div className="tl-item">
        <div className="tl-dot dot-thinking" />
        <div className="tl-content claude-thinking-block">
          <div className="claude-thinking-toggle" onClick={() => setExpanded(prev => !prev)}>
            <span className={'claude-tool-chevron' + (expanded ? ' expanded' : '')}>&#9654;</span>
            <span className="claude-thinking-label">{codex ? t('claude.reasoningSummary') : t('claude.thinking')}{clock.startedAt !== null && !streamingText ? '...' : ''}</span>
          </div>
          {expanded && <ExpandedThinking thinking={thinking} cwd={reasoningCwd} onOutput={onOutput} />}
        </div>
      </div>
    )}
    {streamingText && (
      <div className="tl-item">
        <div className="tl-dot dot-assistant" />
        <div className="tl-content claude-message-assistant">
          {codex && streamingText.includes(CODEX_FILE_CITATION) ? (
            <>
              <ChatMarkdown text={streamingText} cwd={reasoningCwd} resolvePathLinks={false} cache={false} />
              <span className="claude-cursor">|</span>
            </>
          ) : (
            <div className="claude-markdown"><LinkedText text={streamingText} /><span className="claude-cursor">|</span></div>
          )}
        </div>
      </div>
    )}
  </>
}

// A collapsed summary needs only the empty/nonempty transition. Subscribe
// to the full text only while it is visible.
function ExpandedThinking({ thinking, cwd, onOutput }: { thinking: BatchedString; cwd?: string; onOutput: () => void }) {
  const value = useSyncExternalStore(thinking.subscribe, thinking.getSnapshot)
  const ref = useRef<HTMLElement | null>(null)
  const setRef = useCallback((el: HTMLElement | null) => { ref.current = el }, [])
  useEffect(() => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
    onOutput()
  }, [value, onOutput])
  return cwd !== undefined
    ? <ReasoningSummary ref={setRef} text={value} cwd={cwd} />
    : <pre ref={setRef} className="claude-thinking-content">{value}</pre>
}
