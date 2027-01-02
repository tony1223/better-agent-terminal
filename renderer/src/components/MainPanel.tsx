import { useState, useRef, useEffect, memo, lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'
import type { TerminalInstance } from '../types'
import { TerminalPanel } from './TerminalPanel'
import { PanelFind } from './PanelFind'
import { ActivityIndicator } from './ActivityIndicator'
import { PromptBox } from './PromptBox'
import { getAgentPreset } from '../types/agent-presets'
import { workspaceStore } from '../stores/workspace-store'
import { WorktreeMergedChip } from './WorktreeMergedChip'
import { getProvider, isPresetEnabled, isSdkAgentPreset, panelOfPreset, providerOfPreset, type ProviderId } from '../../../shared/providers.mjs'
import { settingsStore, useSettings } from '../stores/settings-store'

// Lazy load heavy components
const ClaudeAgentPanel = lazy(() => import('./ClaudeAgentPanel').then(m => ({ default: m.ClaudeAgentPanel })))
const CodexAgentPanel = lazy(() => import('./CodexAgentPanel').then(m => ({ default: m.CodexAgentPanel })))
const ClaudeChannelAgentPanel = lazy(() => import('./ClaudeChannelAgentPanel').then(m => ({ default: m.ClaudeChannelAgentPanel })))
const ClaudeCliAgentPanel = lazy(() => import('./ClaudeCliAgentPanel').then(m => ({ default: m.ClaudeCliAgentPanel })))
const ClaudeCliPanel = lazy(() => import('./ClaudeCliPanel').then(m => ({ default: m.ClaudeCliPanel })))
const WorkerPanel = lazy(() => import('./WorkerPanel').then(m => ({ default: m.WorkerPanel })))

interface MainPanelProps {
  terminal: TerminalInstance
  isActive: boolean
  onClose: (id: string) => void
  onRestart: (id: string) => void
  onSwitchApiVersion?: (id: string) => void
  workspaceId?: string
  isRemoteConnected?: boolean
  onRequestLogin?: (kind: ProviderId) => void
}

export const MainPanel = memo(function MainPanel({ terminal, isActive, onClose, onRestart, onSwitchApiVersion, workspaceId, isRemoteConnected = false, onRequestLogin }: Readonly<MainPanelProps>) {
  const isWorker = !!terminal.procfilePath
  const isAgent = terminal.agentPreset && terminal.agentPreset !== 'none'
  const panel = panelOfPreset(terminal.agentPreset)
  const isClaudeChannelAgent = panel === 'claude-channel'
  const isClaudeCliAgent = panel === 'claude-cli-agent'
  const isSdkManaged = isSdkAgentPreset(terminal.agentPreset)
  const isClaudeCli = panel === 'claude-cli'
  const isCodexAgent = panel === 'codex-agent'
  // A toggle must not tear down an open panel, lose its input draft or hide
  // a pending approval. Only gate a fresh restore of an inactive session.
  const providerToggles = useSettings(s => s.providers)
  const sessionProvider = providerOfPreset(terminal.agentPreset)
  const disabled = !isRemoteConnected && !!sessionProvider
    && !isPresetEnabled(terminal.agentPreset, providerToggles, settingsStore.providerToggleOptions())
  const openedId = useRef<string | null>(null)
  const providerDisabled = disabled && !isWorker && openedId.current !== terminal.id && !terminal.isAgentRunning && !terminal.hasPendingAction
  useEffect(() => {
    if (!providerDisabled) openedId.current = terminal.id
  }, [providerDisabled, terminal.id])
  const [enableError, setEnableError] = useState(false)
  const [enabling, setEnabling] = useState(false)
  const enableProvider = async () => {
    if (!sessionProvider || enabling) return
    setEnabling(true)
    setEnableError(false)
    try {
      if (!await settingsStore.setProviderEnabled(sessionProvider, true)) setEnableError(true)
    } catch {
      setEnableError(true)
    } finally {
      setEnabling(false)
    }
  }
  const sessionProviderLabel = getProvider(sessionProvider)?.label ?? sessionProvider ?? ''
  const isClaudeCode = isSdkManaged
  const hasRuntimeError = !providerDisabled && !!terminal.runtimeError
  const agentConfig = isAgent ? getAgentPreset(terminal.agentPreset!) : null
  const agentColorStyle = agentConfig
    ? { '--agent-color': agentConfig.color } as React.CSSProperties
    : undefined
  const displayTitle = terminal.alias || terminal.title
  const { t } = useTranslation()
  const [isEditing, setIsEditing] = useState(false)
  const [editValue, setEditValue] = useState(displayTitle)
  const [showPromptBox, setShowPromptBox] = useState(false)
  const [showUserMsg, setShowUserMsg] = useState(true)
  const [showAssistantMsg, setShowAssistantMsg] = useState(true)
  const [showToolMsg, setShowToolMsg] = useState(true)
  const [showThinkingMsg, setShowThinkingMsg] = useState(true)

  const handleDoubleClick = () => {
    setEditValue(displayTitle)
    setIsEditing(true)
  }

  const handleSave = () => {
    if (editValue.trim()) {
      workspaceStore.renameTerminal(terminal.id, editValue.trim())
    }
    setIsEditing(false)
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSave()
    } else if (e.key === 'Escape') {
      setIsEditing(false)
    }
  }

  return (
    <div className="main-panel">
      <div className="main-panel-header">
        <div
          className={`main-panel-title ${isAgent ? 'agent-terminal' : ''}`}
          style={agentColorStyle}
          onDoubleClick={handleDoubleClick}
          title={terminal.alias ? terminal.title : t('terminal.doubleClickToRename')}
        >
          {isAgent && <span>{agentConfig?.icon}</span>}
          {isEditing ? (
            <input
              type="text"
              className="terminal-name-input"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={handleSave}
              onKeyDown={handleKeyDown}
              autoFocus
            />
          ) : (
            <span className="main-panel-name" title={displayTitle}>{displayTitle}</span>
          )}
          {terminal.worktreeBranch && (
            <span className="main-panel-worktree-label" title={terminal.worktreeBranch}>🌳 {terminal.worktreeBranch}</span>
          )}
          {terminal.worktreeBranch && terminal.worktreeMergedKind && terminal.worktreeMergedKind !== 'unknown' && (
            <WorktreeMergedChip kind={terminal.worktreeMergedKind} />
          )}
          {hasRuntimeError && (
            <span className="terminal-runtime-error-chip">Error</span>
          )}
        </div>
        {(isClaudeCode || isClaudeChannelAgent || isClaudeCliAgent) && !isWorker && !providerDisabled && (
          <div className="msg-filter-bar" style={agentColorStyle}>
            <button
              className={`msg-filter-btn${showUserMsg ? ' active' : ''}`}
              onClick={() => setShowUserMsg(v => !v)}
              title={showUserMsg ? t('claude.hideUserMessages') : t('claude.showUserMessages')}
            >
              <span className="msg-filter-dot" style={{ background: 'var(--accent-color)' }} />
              {t('claude.filterUser')}
            </button>
            <button
              className={`msg-filter-btn${showAssistantMsg ? ' active' : ''}`}
              onClick={() => setShowAssistantMsg(v => !v)}
              title={showAssistantMsg ? t('claude.hideAssistantMessages') : t('claude.showAssistantMessages')}
            >
              <span className="msg-filter-dot" style={{ background: 'var(--text-secondary)' }} />
              {t('claude.filterMessage')}
            </button>
            {(isClaudeCode || isClaudeCliAgent) && (
              <>
                <button
                  className={`msg-filter-btn${showToolMsg ? ' active' : ''}`}
                  onClick={() => setShowToolMsg(v => !v)}
                  title={showToolMsg ? t('claude.hideToolMessages') : t('claude.showToolMessages')}
                >
                  <span className="msg-filter-dot" style={{ background: '#10b981' }} />
                  {t('claude.filterTool')}
                </button>
                <button
                  className={`msg-filter-btn${showThinkingMsg ? ' active' : ''}`}
                  onClick={() => setShowThinkingMsg(v => !v)}
                  title={showThinkingMsg ? t('claude.hideThinkingMessages') : t('claude.showThinkingMessages')}
                >
                  <span className="msg-filter-dot" style={{ background: 'var(--agent-color, var(--claude-accent))' }} />
                  {t('claude.filterThinking')}
                </button>
              </>
            )}
          </div>
        )}
        <div className="main-panel-actions">
          {!providerDisabled && <ActivityIndicator terminalId={terminal.id} size="small" />}
          {isActive && !hasRuntimeError && !providerDisabled && (
            <PanelFind kind={isClaudeCliAgent ? 'split' : !isWorker && (isClaudeCode || isClaudeChannelAgent) ? 'messages' : 'terminal'} />
          )}
          {isAgent && !isClaudeCode && !isClaudeChannelAgent && !isClaudeCliAgent && !providerDisabled && (
            <button
              className={`action-btn ${showPromptBox ? 'active' : ''}`}
              onClick={() => setShowPromptBox(!showPromptBox)}
              title={showPromptBox ? t('terminal.hidePromptBox') : t('terminal.showPromptBox')}
            >
              💬
            </button>
          )}
          {/* V1/V2 switch buttons hidden — logic preserved in WorkspaceView.handleSwitchApiVersion */}
          {!providerDisabled && (
            <button
              className="action-btn"
              onClick={() => onRestart(terminal.id)}
              title={t('terminal.restartTerminal')}
            >
              ⟳
            </button>
          )}
          <button
            className="action-btn danger"
            onClick={() => onClose(terminal.id)}
            title={t('terminal.closeTerminal')}
          >
            ×
          </button>
        </div>
      </div>
      <div className="main-panel-content">
        {hasRuntimeError ? (
          <div className="terminal-runtime-error-panel">
            <div className="terminal-runtime-error-title">Terminal failed to start</div>
            <div className="terminal-runtime-error-message">{terminal.runtimeError}</div>
            <button className="terminal-runtime-error-retry" onClick={() => onRestart(terminal.id)}>
              Restart
            </button>
          </div>
        ) : isWorker ? (
          <Suspense fallback={<div className="loading-panel" />}>
            <WorkerPanel
              terminalId={terminal.id}
              procfilePath={terminal.procfilePath!}
              cwd={terminal.cwd}
              isActive={isActive}
            />
          </Suspense>
        ) : providerDisabled ? (
          <div className="terminal-runtime-error-panel provider-disabled-panel">
            <div className="terminal-runtime-error-title">
              {t('providers.disabledTitle', { provider: sessionProviderLabel })}
            </div>
            <div className="terminal-runtime-error-message">{t('providers.disabledMessage')}</div>
            <button
              className="terminal-runtime-error-retry"
              disabled={enabling}
              onClick={enableProvider}
            >
              {t('providers.enable', { provider: sessionProviderLabel })}
            </button>
            {enableError && <p role="alert">{t('settings.providerSaveError')}</p>}
          </div>
        ) : isClaudeChannelAgent ? (
          <Suspense fallback={<div className="loading-panel" />}>
            <ClaudeChannelAgentPanel
              sessionId={terminal.id}
              cwd={terminal.cwd}
              isActive={isActive}
              workspaceId={workspaceId}
              onClose={onClose}
              showUserMsg={showUserMsg}
              showAssistantMsg={showAssistantMsg}
            />
          </Suspense>
        ) : isClaudeCliAgent ? (
          <Suspense fallback={<div className="loading-panel" />}>
            <ClaudeCliAgentPanel
              terminal={terminal}
              isActive={isActive}
              workspaceId={workspaceId}
              onClose={onClose}
              showUserMsg={showUserMsg}
              showAssistantMsg={showAssistantMsg}
              showToolMsg={showToolMsg}
              showThinkingMsg={showThinkingMsg}
            />
          </Suspense>
        ) : isClaudeCode ? (
          <Suspense fallback={<div className="loading-panel" />}>
            {isCodexAgent ? (
              <CodexAgentPanel
                sessionId={terminal.id}
                cwd={terminal.cwd}
                isActive={isActive}
                workspaceId={workspaceId}
                onClose={onClose}
                showUserMsg={showUserMsg}
                showAssistantMsg={showAssistantMsg}
                showToolMsg={showToolMsg}
                showThinkingMsg={showThinkingMsg}
                isRemoteConnected={isRemoteConnected}
                onRequestLogin={onRequestLogin}
              />
            ) : (
              <ClaudeAgentPanel
                sessionId={terminal.id}
                cwd={terminal.cwd}
                isActive={isActive}
                workspaceId={workspaceId}
                onClose={onClose}
                showUserMsg={showUserMsg}
                showAssistantMsg={showAssistantMsg}
                showToolMsg={showToolMsg}
                showThinkingMsg={showThinkingMsg}
                isRemoteConnected={isRemoteConnected}
                onRequestLogin={onRequestLogin}
              />
            )}
          </Suspense>
        ) : isClaudeCli ? (
          <Suspense fallback={<div className="loading-panel" />}>
            <ClaudeCliPanel
              terminal={terminal}
              isActive={isActive}
              onClose={onClose}
              workspaceId={workspaceId}
            />
          </Suspense>
        ) : (
          <TerminalPanel
            terminalId={terminal.id}
            isActive={isActive}
            onClose={onClose}
            agentPreset={terminal.agentPreset}
            remoteHydrate={isRemoteConnected}
          />
        )}
      </div>
      {!isClaudeCode && !isClaudeChannelAgent && !isClaudeCliAgent && !providerDisabled && showPromptBox && (
        <PromptBox terminalId={terminal.id} />
      )}
    </div>
  )
})
