import { host } from '../host-api'
import { useCallback, useEffect, useState, useSyncExternalStore, memo } from 'react'
import { previews } from '../utils/terminal-preview'
export { clearPreviewCache } from '../utils/terminal-preview'
import { useTranslation } from 'react-i18next'
import type { TerminalInstance } from '../types'
import { ActivityIndicator } from './ActivityIndicator'
import { settingsStore } from '../stores/settings-store'
import { workspaceStore } from '../stores/workspace-store'
import { getAgentPreset } from '../types/agent-presets'

// Rename requests from outside the thumbnail (e.g. the context menu) put the
// matching thumbnail into inline-edit mode. One subscriber per terminal id.
const renameSubscribers = new Map<string, () => void>()
export function requestThumbnailRename(terminalId: string) {
  renameSubscribers.get(terminalId)?.()
}

// Gather output once per renderer. Keep previews even while the workspace
// is hidden and only notify mounted thumbnails once per animation frame.
let listening = false
function setupGlobalListener() {
  if (listening) return
  listening = true
  host.pty.onOutput((id: string, data: string) => previews.write(id, data, 'pty'))
  host.claude.onMessage((sessionId: string, message: unknown) => {
    const msg = message as { role?: string; content?: unknown }
    if (msg?.role === 'assistant' && typeof msg.content === 'string') {
      previews.write(sessionId, msg.content, 'message')
    }
  })
  host.claude.onStream((sessionId: string, data: unknown) => {
    const stream = data as { text?: unknown }
    if (typeof stream?.text === 'string' && stream.text) previews.write(sessionId, stream.text, 'stream')
  })
}

interface TerminalThumbnailProps {
  terminal: TerminalInstance
  isActive: boolean
  onClick?: () => void
}

export const TerminalThumbnail = memo(function TerminalThumbnail({ terminal, isActive, onClick }: TerminalThumbnailProps) {
  const preview = useSyncExternalStore(
    useCallback((notify: () => void) => previews.subscribe(terminal.id, notify), [terminal.id]),
    () => previews.read(terminal.id),
  )
  const [fontFamily, setFontFamily] = useState<string>(settingsStore.getFontFamilyString())

  // Check if this is an agent terminal
  const isAgent = terminal.agentPreset && terminal.agentPreset !== 'none'
  const agentConfig = isAgent ? getAgentPreset(terminal.agentPreset!) : null
  const isWorktreeTerminal = !!terminal.worktreePath
  const displayTitle = terminal.alias || terminal.title
  const { t } = useTranslation()
  const [isEditing, setIsEditing] = useState(false)
  const [editValue, setEditValue] = useState(displayTitle ?? '')

  const handleRenameDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    setEditValue(displayTitle ?? '')
    setIsEditing(true)
  }
  const handleRenameSave = () => {
    if (editValue.trim()) workspaceStore.renameTerminal(terminal.id, editValue.trim())
    setIsEditing(false)
  }
  const handleRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleRenameSave()
    else if (e.key === 'Escape') setIsEditing(false)
  }

  useEffect(() => {
    renameSubscribers.set(terminal.id, () => {
      setEditValue(terminal.alias || terminal.title || '')
      setIsEditing(true)
    })
    return () => {
      renameSubscribers.delete(terminal.id)
    }
  }, [terminal.id, terminal.alias, terminal.title])

  useEffect(() => {
    setupGlobalListener()

    // Subscribe to settings changes for font updates
    const unsubscribeSettings = settingsStore.subscribe(() => {
      setFontFamily(settingsStore.getFontFamilyString())
    })

    return unsubscribeSettings
  }, [])

  return (
    <div
      className={`thumbnail ${isActive ? 'active' : ''} ${isAgent ? 'agent-terminal' : ''}`}
      onClick={onClick}
      title={terminal.title}
      style={agentConfig ? { '--agent-color': agentConfig.color } as React.CSSProperties : undefined}
    >
      <div className="thumbnail-header">
        <div
          className={`thumbnail-title ${isAgent ? 'agent-terminal' : ''}`}
          onDoubleClick={handleRenameDoubleClick}
          title={terminal.alias ? terminal.title : t('terminal.doubleClickToRename')}
        >
          {isAgent && <span>{agentConfig?.icon}</span>}
          {isWorktreeTerminal && <span title={terminal.worktreeBranch || 'worktree'}>🌳</span>}
          {isEditing ? (
            <input
              type="text"
              className="terminal-name-input"
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onBlur={handleRenameSave}
              onKeyDown={handleRenameKeyDown}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              autoFocus
            />
          ) : (
            <span className="thumbnail-name" title={displayTitle}>{displayTitle}</span>
          )}
        </div>
        <ActivityIndicator terminalId={terminal.id} size="small" />
      </div>
      <div className="thumbnail-preview" style={{ fontFamily }}>
        {preview || (isAgent ? '' : '$ _')}
      </div>
    </div>
  )
})
