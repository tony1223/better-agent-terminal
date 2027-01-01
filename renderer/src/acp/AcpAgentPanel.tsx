// The sidecar owns the session. Remounting the panel restores its timeline and pending requests.
import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState,
  type CSSProperties, type KeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { formatCompactCount, formatTimestamp } from '../components/CodexAgentPanel.helpers'
import { ChatMarkdown } from '../components/ChatMarkdown'
import { host } from '../host-api'
import { workspaceStore } from '../stores/workspace-store'
import type { TerminalInstance } from '../types'
import { getAgentPreset } from '../types/agent-presets'
import { AgentMessageBox } from './AgentMessageBox'
import { AgentTimelineRow } from './AgentTimelineRows'
import {
  FAILURE_CODES, handOverMessage, liveState, messageOf, openAgentSession,
  type Conversation, type SessionFailure,
} from './agent-session'
import { EMPTY_TIMELINE, reduceTimeline, toolSummary, type AgentEvent, type AgentPermission, type TimelineFilter } from './agent-timeline'
import {
  agentControls, listAgentConversations, onAcpAgentRestart, setAgentControl,
  type AgentControl, type AgentControls, type AgentConversation, type OfferedAgent,
} from './agents'
import { ACP_NAMESPACE } from './i18n'
import './agents.css'

interface AcpAgentPanelProps {
  terminal: TerminalInstance
  isActive: boolean
  showUserMsg?: boolean
  showAssistantMsg?: boolean
  showToolMsg?: boolean
  showThinkingMsg?: boolean
}

type Phase = { kind: 'opening' } | { kind: 'ready' } | { kind: 'failed'; failure: SessionFailure }

/** The rows of a long conversation that are drawn at first; the earlier ones are a click away. */
const ROWS_SHOWN = 200

function PermissionCard({ name, permission, more, active, onAnswer, onStop }: {
  name: string
  permission: AgentPermission
  /** How many more prompts wait behind this one. */
  more: number
  active: boolean
  /** Rejects when the host did not take the answer; the prompt then stays. */
  onAnswer: (result: Record<string, unknown>) => Promise<unknown>
  onStop: () => void
}) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const [error, setError] = useState<string | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  // The agent's own choices. Where none of them refuses, refusing ends the turn.
  const choices = useMemo(() => {
    const offered = permission.options.map(option => ({ label: option.name, result: { optionId: option.optionId } as Record<string, unknown> }))
    return permission.options.some(option => option.kind.startsWith('reject'))
      ? offered
      : [...offered, { label: t('permission.refuse'), result: { behavior: 'deny' } }]
  }, [permission.options, t])

  useEffect(() => {
    if (active) cardRef.current?.focus()
  }, [active])

  const answer = (index: number) => {
    const choice = choices[index]
    if (!choice) return
    setError(null)
    onAnswer(choice.result).catch(failure => setError(messageOf(failure)))
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onStop()
    }
  }

  const kind = permission.toolName
  const level = kind === 'execute' ? 'danger' : kind === 'edit' || kind === 'delete' || kind === 'move' ? 'warning' : 'safe'
  const summary = toolSummary(permission)
  const input = permission.input
  return (
    <div ref={cardRef} tabIndex={-1} className={`claude-permission-card ${level}`} onKeyDown={onKeyDown}>
      <div className="claude-permission-title">{t('permission.title', { name })}</div>
      <div className="claude-permission-command" title={summary}>
        <strong>{kind}</strong>{summary ? ` ${summary}` : ''}
      </div>
      {Object.keys(input).length > 0 && (
        <pre className="acp-agent-detail">{JSON.stringify(input, null, 2)}</pre>
      )}
      <div className="claude-permission-options">
        {choices.map((choice, index) => (
          <button
            type="button"
            key={index}
            className="claude-permission-option"
            onClick={() => answer(index)}
          >
            <span className="claude-permission-option-label">{choice.label}</span>
          </button>
        ))}
      </div>
      {error && <div className="acp-agent-notice">{t('permission.failed', { error })}</div>}
      <div className="claude-permission-hint">
        {t('permission.hint')}{more > 0 ? ` ${t('permission.waiting', { count: more })}` : ''}
      </div>
    </div>
  )
}

function FailureCard({ name, failure, onRetry, onOwnModel }: {
  name: string
  failure: SessionFailure
  onRetry: () => void
  onOwnModel: () => void
}) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const code = (FAILURE_CODES as readonly string[]).includes(failure.code) ? failure.code : 'agent_failed'
  return (
    <div className="claude-permission-card warning">
      <div className="claude-permission-title">
        {t(code === 'not_offered' ? 'failure.titleUnknown' : 'failure.title', { name })}
      </div>
      <div className="claude-permission-desc">{t(`failure.${code}`, { name })}</div>
      {code === 'sign_in_required'
        ? failure.signIn && <div className="claude-permission-command"><strong>{failure.signIn}</strong></div>
        : failure.message && <div className="acp-agent-detail">{failure.message}</div>}
      <div className="claude-permission-options">
        {code === 'model_not_offered' && (
          <button type="button" className="claude-permission-option" onClick={onOwnModel}>
            <span className="claude-permission-option-label">{t('failure.useOwnModel')}</span>
          </button>
        )}
        <button type="button" className="claude-permission-option" onClick={onRetry}>
          <span className="claude-permission-option-label">{t('failure.retry')}</span>
        </button>
      </div>
    </div>
  )
}

function ConversationsCard({ agentId, cwd, current, onLoad, onNew, onClose }: {
  agentId: string
  cwd: string
  /** The conversation the terminal shows now. */
  current: string | null
  onLoad: (sdkSessionId: string) => void
  onNew: () => void
  onClose: () => void
}) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const [found, setFound] = useState<{ list: AgentConversation[] } | { error: string } | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let stale = false
    cardRef.current?.focus()
    listAgentConversations(agentId, cwd).then(
      list => { if (!stale) setFound({ list }) },
      error => { if (!stale) setFound({ error: messageOf(error) }) },
    )
    return () => { stale = true }
  }, [agentId, cwd])

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      className="claude-resume-card acp-agent-card"
      onKeyDown={event => { if (event.key === 'Escape') onClose() }}
    >
      <div className="claude-permission-title">{t('conversations.title')}</div>
      {!found ? <div className="claude-resume-empty">{t('conversations.loading')}</div>
        : 'error' in found ? <div className="claude-resume-empty">{t('conversations.failed', { error: found.error })}</div>
          : found.list.length === 0 ? <div className="claude-resume-empty">{t('conversations.empty')}</div>
            : (
              <div className="claude-resume-list">
                {found.list.map(item => (
                  <button
                    type="button"
                    key={item.sdkSessionId}
                    className={`claude-resume-item${item.sdkSessionId === current ? ' active' : ''}`}
                    onClick={() => (item.sdkSessionId === current ? onClose() : onLoad(item.sdkSessionId))}
                  >
                    <span className="claude-resume-item-header">
                      <span className="claude-resume-item-id">{item.sdkSessionId.slice(0, 8)}</span>
                      <span className="claude-resume-item-time">
                        {item.sdkSessionId === current ? t('conversations.current') : item.timestamp > 0 ? formatTimestamp(item.timestamp) : ''}
                      </span>
                    </span>
                    <span className="claude-resume-item-title">{item.preview || t('conversations.untitled')}</span>
                  </button>
                ))}
              </div>
            )}
      <div className="claude-permission-options">
        <button type="button" className="claude-permission-option" onClick={onNew}>
          <span className="claude-permission-option-label">{t('conversations.new')}</span>
        </button>
        <button type="button" className="claude-permission-option" onClick={onClose}>
          <span className="claude-permission-option-label">{t('conversations.close')}</span>
        </button>
      </div>
    </div>
  )
}

function ControlSelect({ control, disabled, onChoose }: {
  control: AgentControl
  disabled: boolean
  onChoose: (control: AgentControl, value: string) => void
}) {
  const known = control.value === null || control.options.some(option => option.value === control.value)
  return (
    <select
      className="claude-effort-select"
      aria-label={control.name}
      value={control.value ?? ''}
      disabled={disabled}
      title={control.description ? `${control.name}: ${control.description}` : control.name}
      onChange={event => onChoose(control, event.target.value)}
    >
      {control.value === null && <option value="" disabled>{control.name}</option>}
      {!known && <option value={control.value ?? ''}>{control.value}</option>}
      {control.options.map(option => (
        <option key={option.value} value={option.value} title={option.description}>{option.name}</option>
      ))}
    </select>
  )
}

export const AcpAgentPanel = memo(function AcpAgentPanel({
  terminal,
  isActive,
  showUserMsg = true,
  showAssistantMsg = true,
  showToolMsg = true,
  showThinkingMsg = true,
}: Readonly<AcpAgentPanelProps>) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const sessionId = terminal.id
  const preset = getAgentPreset(terminal.agentPreset ?? '')
  const [timeline, dispatch] = useReducer(reduceTimeline, EMPTY_TIMELINE)
  const [phase, setPhase] = useState<Phase>({ kind: 'opening' })
  // Each request to open the session is a new object, so asking for the same thing again asks again.
  const [request, setRequest] = useState<{ conversation: Conversation }>({ conversation: 'kept' })
  const [agent, setAgent] = useState<OfferedAgent | null>(null)
  const [controls, setControls] = useState<AgentControls | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // The conversation that was asked for could not be loaded. Said until the user goes on.
  const [notLoaded, setNotLoaded] = useState(false)
  const answering = useRef(false)
  const [choosing, setChoosing] = useState(false)
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set())
  const [shownRows, setShownRows] = useState(ROWS_SHOWN)
  // What the session says while it is being opened is kept here and told after its state is read.
  const bufferRef = useRef<AgentEvent[] | null>([])
  const requestRef = useRef(request)
  const listRef = useRef<HTMLDivElement | null>(null)
  const followRef = useRef(true)
  const keepRef = useRef<number | null>(null)

  const name = agent?.name ?? preset?.name ?? ''
  const ready = phase.kind === 'ready'
  // A turn is in flight: a message sent now waits for it.
  const running = timeline.running

  useEffect(() => {
    const on = (make: (value: unknown) => AgentEvent) => (id: string, value: unknown) => {
      if (id !== sessionId) return
      const event = make(value)
      if (bufferRef.current) bufferRef.current.push(event)
      else dispatch(event)
    }
    const stops = [
      host.claude.onMessage(on(message => ({ type: 'message', message }))),
      host.claude.onToolUse(on(toolCall => ({ type: 'toolUse', toolCall }))),
      host.claude.onToolResult(on(result => ({ type: 'toolResult', result, at: Date.now() }))),
      host.claude.onStream(on(data => ({ type: 'stream', data }))),
      host.claude.onStatus(on(meta => ({ type: 'status', meta }))),
      host.claude.onTurnEnd(on(() => ({ type: 'turnEnd' }))),
      host.claude.onError(on(error => ({ type: 'error', error, at: Date.now() }))),
      host.claude.onPermissionRequest(on(data => ({ type: 'permissionRequest', data }))),
      host.claude.onPermissionResolved(on(toolUseId => ({ type: 'permissionResolved', toolUseId }))),
      host.claude.onCommands(on(commands => ({ type: 'commands', commands }))),
      host.claude.onHistory(on(items => ({ type: 'history', items }))),
      host.claude.onSessionReset(on(() => ({ type: 'reset' }))),
    ]
    return () => { for (const stop of stops) stop?.() }
  }, [sessionId])

  useEffect(() => {
    let stale = false
    requestRef.current = request
    bufferRef.current = []
    setPhase({ kind: 'opening' })
    setControls(null)
    void openAgentSession(sessionId, request.conversation).then(result => {
      if (stale) return
      const missed = bufferRef.current ?? []
      bufferRef.current = null
      setAgent(result.agent)
      setNotice(null)
      setNotLoaded(result.ok && result.notLoaded)
      if (result.ok) {
        dispatch({ type: 'snapshot', state: result.state, missed })
        setPhase({ kind: 'ready' })
      } else {
        for (const event of missed) dispatch(event)
        setPhase({ kind: 'failed', failure: result.failure })
      }
    })
    return () => { stale = true }
  }, [request, sessionId])

  useEffect(() => onAcpAgentRestart(sessionId, () => setRequest({ conversation: 'restarted' })), [sessionId])

  // Refresh available models and controls when the agent reports a new revision.
  const controlsRevision = timeline.meta?.controlsRevision ?? 0
  useEffect(() => {
    if (!ready) return
    let stale = false
    agentControls(sessionId).then(found => { if (!stale && found) setControls(found) }, () => {})
    return () => { stale = true }
  }, [controlsRevision, ready, sessionId])

  // Keep the workspace activity indicators in sync with the session.
  const asked = ready ? timeline.permissions[0] ?? null : null
  useEffect(() => {
    workspaceStore.setTerminalPendingAction(sessionId, asked !== null, {
      label: asked ? toolSummary(asked) || asked.toolName : null,
      kind: asked ? 'permission' : null,
    })
  }, [asked, sessionId])
  useEffect(() => {
    workspaceStore.setTerminalAgentRunning(sessionId, timeline.running)
    if (!timeline.running) return
    workspaceStore.updateTerminalActivity(sessionId)
    const timer = window.setInterval(() => workspaceStore.updateTerminalActivity(sessionId), 5000)
    return () => window.clearInterval(timer)
  }, [sessionId, timeline.running])
  // Persist the conversation ID for restart.
  const conversationId = timeline.meta?.sdkSessionId ?? null
  useEffect(() => {
    if (conversationId) workspaceStore.setTerminalSdkSessionId(sessionId, conversationId)
  }, [conversationId, sessionId])

  // The list follows what is said for as long as the user has not scrolled away from its end.
  useLayoutEffect(() => {
    const list = listRef.current
    if (list && followRef.current) list.scrollTop = list.scrollHeight
  }, [isActive, phase.kind, timeline.items, timeline.running, timeline.streamingText, timeline.streamingThinking])
  // Rows added above the ones that are shown leave those where the user sees them.
  useLayoutEffect(() => {
    const list = listRef.current
    if (list && keepRef.current !== null) list.scrollTop = list.scrollHeight - keepRef.current
    keepRef.current = null
  }, [shownRows])

  const filter = useMemo<TimelineFilter>(
    () => ({ user: showUserMsg, assistant: showAssistantMsg, tool: showToolMsg, thinking: showThinkingMsg }),
    [showAssistantMsg, showThinkingMsg, showToolMsg, showUserMsg],
  )
  const toggle = useCallback((id: string) => {
    setOpened(before => {
      const next = new Set(before)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])

  const stop = useCallback(() => {
    void Promise.resolve(host.claude.abortSession(sessionId)).catch(error => setNotice(messageOf(error)))
  }, [sessionId])

  const send = useCallback(async (text: string, images: string[]): Promise<boolean> => {
    const asking = requestRef.current
    const id = `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    // The sidecar echoes the same ID, replacing the pending row.
    const shown = `${text}${images.length ? `\n[${images.length} image${images.length > 1 ? 's' : ''} attached]` : ''}`.replace(/^\n/, '')
    followRef.current = true
    setNotice(null)
    setNotLoaded(false)
    dispatch({ type: 'sending', id, content: shown || ' ', at: Date.now() })
    const handed = await handOverMessage(sessionId, text, images, id, { queued: running })
    if (handed.kind === 'sent' || handed.kind === 'waiting') return true
    if (handed.kind === 'notSent') {
      // The words go back into the box; the row stays, marked as not sent.
      dispatch({ type: 'notSent', id })
      return false
    }
    dispatch({ type: 'sendFailed', id, error: handed.error, at: Date.now() })
    // A message that could not be handed over can mean that the host no longer has the
    // session. Then the panel says so, and opening it again loads the conversation.
    if (!(await liveState(sessionId).catch(() => null)) && requestRef.current === asking) {
      setPhase({ kind: 'failed', failure: { code: 'agent_failed', message: handed.error, signIn: '' } })
    }
    return false
  }, [running, sessionId])

  const answerPermission = async (result: Record<string, unknown>) => {
    if (!asked || answering.current) return
    answering.current = true
    try {
      const taken = await host.claude.resolvePermission(sessionId, asked.toolUseId, result)
      if (taken === false) throw new Error(t('permission.expired'))
    } finally {
      answering.current = false
    }
  }

  const chooseControl = (control: AgentControl, value: string) => {
    setNotice(null)
    const opening = requestRef.current
    setAgentControl(sessionId, control.id, value).then(
      found => {
        if (!found || requestRef.current !== opening) return
        setControls(found)
        // The terminal keeps a chosen model, so the next start of its session asks for it again.
        if (control.kind === 'model') workspaceStore.updateTerminalModel(sessionId, value)
      },
      error => {
        if (requestRef.current === opening) setNotice(t('controls.failed', { name, error: messageOf(error) }))
      },
    )
  }

  const converse = (conversation: Conversation) => {
    setChoosing(false)
    setShownRows(ROWS_SHOWN)
    setOpened(new Set())
    followRef.current = true
    setRequest({ conversation })
  }

  const hiddenRows = Math.max(0, timeline.items.length - shownRows)
  const rows = hiddenRows > 0 ? timeline.items.slice(hiddenRows) : timeline.items
  const waiting = phase.kind === 'opening'
    ? t('panel.opening', { name })
    : timeline.running && !timeline.streamingText && !timeline.streamingThinking
      ? t(timeline.runtimeStatus === 'starting' ? 'panel.waitingStart' : 'panel.waitingReply', { name })
      : null
  const card = asked ? 'permission' : choosing && agent ? 'conversations' : phase.kind === 'failed' ? 'failure' : null
  const said = notice ?? (notLoaded ? t('panel.notLoaded', { name }) : null)
  const meta = timeline.meta
  // Restore commands published while the panel was unmounted.
  const commands = timeline.commands.length > 0 ? timeline.commands : controls?.commands ?? []

  return (
    <div className="claude-agent-panel acp-agent-panel" style={{ '--agent-color': preset?.color ?? '#888' } as CSSProperties}>
      <div className="claude-messages-shell">
        <div
          ref={listRef}
          className="claude-messages claude-timeline"
          onScroll={event => {
            const list = event.currentTarget
            followRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40
          }}
        >
          {hiddenRows > 0 && (
            <button
              type="button"
              className="acp-agent-earlier"
              onClick={() => {
                const list = listRef.current
                if (list) keepRef.current = list.scrollHeight - list.scrollTop
                setShownRows(count => count + ROWS_SHOWN)
              }}
            >
              {t('panel.showEarlier', { count: Math.min(ROWS_SHOWN, hiddenRows) })}
            </button>
          )}
          {rows.map((item, index) => (
            <AgentTimelineRow key={hiddenRows + index} item={item} cwd={terminal.cwd} filter={filter} opened={opened} onToggle={toggle} />
          ))}
          {ready && timeline.items.length === 0 && !timeline.running && (
            <div className="tl-item tl-item-system">
              <div className="tl-dot dot-system" />
              <div className="tl-content claude-message-system">{t('panel.empty')}</div>
            </div>
          )}
          {((timeline.streamingThinking && showThinkingMsg) || (timeline.streamingText && showAssistantMsg)) && (
            <div className="tl-item">
              <div className="tl-dot dot-assistant" />
              <div className="tl-content claude-message-assistant">
                {timeline.streamingThinking && showThinkingMsg && (
                  <div className="claude-thinking-block">
                    <div className="claude-thinking-toggle">
                      <span className="claude-thinking-label">{t('panel.thinking')}</span>
                    </div>
                    <pre className="claude-thinking-content">{timeline.streamingThinking}</pre>
                  </div>
                )}
                {timeline.streamingText && showAssistantMsg && <ChatMarkdown text={timeline.streamingText} cwd={terminal.cwd} />}
              </div>
            </div>
          )}
          {waiting && (
            <div className="tl-item">
              <div className="tl-dot dot-thinking" />
              <div className="tl-content claude-thinking">
                <span className="claude-thinking-text">{waiting}</span>
                <span className="claude-thinking-dots"><span>.</span><span>.</span><span>.</span></span>
              </div>
            </div>
          )}
        </div>
      </div>

      {card === 'permission' && asked && (
        <PermissionCard
          key={asked.toolUseId}
          name={name}
          permission={asked}
          more={timeline.permissions.length - 1}
          active={isActive}
          onAnswer={answerPermission}
          onStop={stop}
        />
      )}
      {card === 'conversations' && agent && (
        <ConversationsCard
          agentId={agent.id}
          cwd={terminal.cwd}
          current={conversationId ?? terminal.sdkSessionId ?? null}
          onLoad={load => {
            const owner = workspaceStore.findSdkSessionOwner(load, terminal.agentPreset, sessionId)
            if (!owner) return converse({ load })
            setChoosing(false)
            workspaceStore.setFocusedTerminal(owner.id)
          }}
          onNew={() => converse('new')}
          onClose={() => setChoosing(false)}
        />
      )}
      {card === 'failure' && phase.kind === 'failed' && (
        <FailureCard
          name={name}
          failure={phase.failure}
          onRetry={() => converse('kept')}
          onOwnModel={() => {
            workspaceStore.updateTerminalModel(sessionId, '')
            converse('kept')
          }}
        />
      )}
      {said && (!card || card === 'permission') && <div className="acp-agent-notice acp-agent-notice-bar">{said}</div>}

      <AgentMessageBox
        name={name}
        open={ready}
        running={timeline.running}
        hidden={card !== null}
        active={isActive}
        commands={commands}
        takesImages={controls?.images === true}
        onSend={send}
        onStop={stop}
      >
        {controls?.controls.map(control => (
          <ControlSelect key={control.id} control={control} disabled={!ready} onChoose={chooseControl} />
        ))}
      </AgentMessageBox>

      <div className={`claude-statusline-bar${card ? '' : ' attached'}`}>
        <div className="claude-statusline">
          <div className="claude-statusline-left">
            <span className="claude-statusline-item" title={sessionId}>{sessionId.slice(0, 8)}</span>
            <span className="claude-statusline-item">{meta?.agentVersion ? `${name} ${meta.agentVersion}` : name}</span>
            {agent?.available && (
              <button
                type="button"
                disabled={!!asked || phase.kind === 'opening'}
                className="claude-statusline-item claude-statusline-clickable"
                onClick={() => setChoosing(shown => !shown)}
                title={t('conversations.openTitle', { name })}
              >
                {t('conversations.open')}
              </button>
            )}
          </div>
          <div className="claude-statusline-right">
            {meta && meta.contextWindow > 0 && (
              <span className="claude-statusline-item">
                {t('status.context', { used: formatCompactCount(meta.contextTokens), size: formatCompactCount(meta.contextWindow) })}
              </span>
            )}
            {meta && (meta.inputTokens > 0 || meta.outputTokens > 0) && (
              <span className="claude-statusline-item">
                {t('status.tokens', { input: formatCompactCount(meta.inputTokens), output: formatCompactCount(meta.outputTokens) })}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
})
