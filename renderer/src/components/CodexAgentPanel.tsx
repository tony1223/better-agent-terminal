import { createBackoff, formatError, isOversizedResponse, isRemoteHistoryGap, remoteHistoryCursor } from '../utils/resume-recovery'
import { persistTranscriptArchive, readArchivePage, releaseArchivedSnapshots, resolveTranscriptPrompt, transcriptArchivePrefix, type ArchivePage } from '../utils/transcript-window'
import { host, isTauri } from '../host-api'
import { getClaudeModelPricing, type ClaudeModelPricing } from '../utils/claude-model-pricing'
import { useState, useEffect, useRef, useCallback, useMemo, Fragment, cloneElement, isValidElement, memo } from 'react'
import { describePendingAction } from '../utils/attention'
import { flushSync } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { ClaudeMessage, ClaudeSessionState, ClaudeToolCall } from '../types/claude-agent'
import { isToolCall, normalizeMessageItem, normalizeMessageItems } from '../types/claude-agent'
import { BoundedSeenIds, dedupeMessagesById } from '../utils/message-dedupe'
import type { CodexApprovalPolicy, CodexEffortLevel, CodexSandboxMode } from '../types'
import { CLAUDE_EFFORT_MODES, CODEX_APPROVAL_POLICIES, CODEX_EFFORT_LEVELS, CODEX_SANDBOX_MODES, effortLevelForClaudeMode, isUltracodeEffortMode } from '../types'
import { normalizeAgentParams } from '../types/agent-profiles'
import { settingsStore, useSettings } from '../stores/settings-store'
import { workspaceStore } from '../stores/workspace-store'
import { previews } from '../utils/terminal-preview'
import { isWorkspaceControlTarget } from '../utils/keyboard-shortcuts'
import { shallowEqual } from '../stores/use-store'
import { getAgentPreset, type AgentPresetId } from '../types/agent-presets'
import { LinkedText, FilePreviewModal } from './PathLinker'
import { ChatMarkdown } from './ChatMarkdown'
import { WorktreeMergedChip } from './WorktreeMergedChip'
import { buildMessageStream } from './messageSkip'
import { InterruptedTurnCard } from './InterruptedTurnCard'
import { summarizeInterruptedTurn } from '../utils/interrupted-turn'
import { filenameForPastedImage, readFileAsDataUrl } from '../utils/file-data-url'
import { extractInterruptedContinuation } from '../utils/interrupted-prompt'
import { isTauriNativeDropInside, listenTauriNativeDrop } from '../utils/tauri-native-drop'
import { useRemoteDropUpload } from '../utils/remote-drop-upload'
import { RemoteUploadConfirmDialog } from './RemoteUploadConfirmDialog'
import { getHostUsageSnapshot, rateLimitsFromHostUsage, subscribeHostUsage } from '../utils/claude-usage-cache'
import { displayNameForClaudeSelection } from '../utils/claude-model-presets'
import { CodexPersistentLimits } from './CodexPersistentLimits'
import { parsePersistentCommand, supportsPersistent, type PersistentLimits } from '../utils/codex-persistent'
import { refreshCodexBlueModels, useCodexBlueModels } from '../hooks/useCodexBlueModels'
import { CODEX_MODELS, codexBlueSuffix, DEFAULT_CODEX_MODEL, codexModelValueForRow, groupCodexModelRows, splitCodexModelSelection, type CodexModelPickerRow } from '../utils/codex-models'
import { codexAttachmentMode, prepareCodexAttachments, prepareCodexSteer } from '../utils/codex-attachments'
import { shouldNavigateInputHistoryFromTextarea } from '../utils/input-history-navigation'
import { buildSnippetContextPrompt, parseSnippetSlashCommand, type SnippetForContext } from '../utils/snippet-command'
import { createToolRenderCache, getOrComputeToolRender, pruneToolRenderCache } from '../utils/tool-result-cache'
import { useBatchedSubagentStreams } from '../utils/use-batched-subagent-streams'
import { AgentFastModeCheckbox } from './AgentFastModeCheckbox'
import { useRafBatchedString } from '../utils/use-raf-batched-string'
import { useAgentGitBranch } from '../utils/use-agent-git-branch'
import { AgentLiveOutput, AgentTurnStatus, TaskElapsed, useAgentClock } from './AgentLiveOutput'
import { agentSendResultError, isMissingSessionCwdError } from '../utils/agent-send-recovery'
import { formatErrorMessage } from '../utils/error-message'
import { dispatchWorkerCommand, parseWorkerSlashCommand } from '../utils/worker-command'
import { BAT_FAST_SLASH_COMMAND, executeBatFastCommand, parseBatFastCommand } from '../utils/fast-mode-command'
import { BAT_RELOAD_SLASH_COMMAND } from '../utils/session-reload'
import { useSessionReload } from '../hooks/useSessionReload'
import { buildAskUserQnA, normalizePendingAskUser, wrapPreviewHtml } from './AskUserQuestion.helpers'
import { AgentAskUserQnA } from './AgentAskUserQnA'
import { autoContinueTurnEndKey, buildCollapsedOutputPreview, clampToolOutputText, formatContentSize, formatElapsed, formatFullTimestamp, formatTimestamp, parseContentBlocks, parseShellInvocation, shouldAutoContinueForTrigger, shouldShowTimeDivider, splitSystemReminders, stringifyToolResult, summarizeToolSearchResult, toolDescription, toolInputContent, toolInputSummary, truncateMiddle } from './CodexAgentPanel.helpers'
import { AgentFilePreview } from './AgentFilePreview'
import { AgentToolInput } from './AgentToolInput'
import { codexChangeDiffText, codexDiffLineClass, isCodexDiffChangeLine } from './CodexFileDiff.helpers'
import { prepareSpecialToolResult } from './CodexAgentPanel.helpers'
import { RemoteHistoryDetail } from './RemoteHistoryDetail'
import { countTextLines } from '../utils/text-lines'
import { SubagentTranscriptCache } from '../utils/subagent-transcript-cache'
import { codexPermissionActions, formatToolElapsed, toolRowLayout } from './CodexAgentPanel.helpers'
import type { AutoContinueTrigger } from './CodexAgentPanel.helpers'
import { AgentToolRow } from './AgentToolRow'
import type { AttachedFile, AttachedImage, CodexAccountEntry, CodexAgentPanelProps, MessageItem, ModelInfo, PendingAskUser, PendingPermission, SessionMeta, SessionSummary, SlashCommandInfo } from './CodexAgentPanel.types'
import { CodexTodoChecklist } from './CodexTodoChecklist'
import { ReasoningSummary } from './ReasoningSummary'
import { bindPanelActiveEvent, usePanelActivation, usePanelActiveEffect, usePanelVisibleEffect, type PanelActivation } from '../utils/panel-activation'
import { prepareFilePickerResults, type FilePickerSearchEntry } from '../utils/file-picker-search'
import { resolveToolImage, type GeneratedImage } from '../utils/agent-tool-image'
import { apiVersionOfPreset, defaultModelOfPreset, defaultPresetForRuntime, isWorktreePreset, providerOfPreset } from '../../../shared/providers.mjs'
import { sessionUsageProvider } from '../providers/account-routing'

function clearRuntimeStatusMeta(meta: SessionMeta | null): SessionMeta | null {
  if (!meta?.runtimeStatus && !meta?.runtimeMessage && !meta?.runtimeStatusStartedAt) return meta
  return { ...meta, runtimeStatus: null, runtimeMessage: null, runtimeStatusStartedAt: null }
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

class CodexSendError extends Error {
  constructor(message: string, readonly alreadyReported: boolean) {
    super(message)
    this.name = 'CodexSendError'
  }
}

function isAgentSessionCollision(message: string): boolean {
  return message.includes('BAT_AGENT_SESSION_COLLISION')
}

function abortResultError(result: unknown): string | null {
  if (!result || typeof result !== 'object' || !('ok' in result)) return null
  const response = result as { ok?: unknown; error?: unknown }
  if (response.ok !== false) return null
  return typeof response.error === 'string' && response.error.trim()
    ? response.error
    : 'Codex did not confirm that the turn was interrupted.'
}

// The remote client dropped (idle socket reaped) before this invoke reached the
// host. The message never left this machine, so we restore the user's text and
// let the app's background auto-reconnect re-establish the session rather than
// surfacing the raw "remote.invoke: not connected to remote server" string.
function isRemoteDisconnectedError(message: string): boolean {
  return /not connected to remote server|remote\.invoke: connection closed/i.test(message)
}

// Track sessions that have been started to prevent duplicate calls across
// StrictMode remounts. Real window/profile remounts must be allowed to resume
// again, so unmounts schedule a delayed cleanup that StrictMode's immediate
// remount can cancel.
const startedSessions = new Set<string>()
const startedSessionCleanupTimers = new Map<string, number>()
const startedSessionPromises = new Map<string, Promise<void>>()

function clearStartedSessionTracking(sessionId: string): void {
  startedSessions.delete(sessionId)
  startedSessionPromises.delete(sessionId)
}

function cancelStartedSessionCleanup(sessionId: string): void {
  const timer = startedSessionCleanupTimers.get(sessionId)
  if (timer !== undefined) {
    window.clearTimeout(timer)
    startedSessionCleanupTimers.delete(sessionId)
  }
}

function scheduleStartedSessionCleanup(sessionId: string): void {
  cancelStartedSessionCleanup(sessionId)
  const timer = window.setTimeout(() => {
    clearStartedSessionTracking(sessionId)
    startedSessionCleanupTimers.delete(sessionId)
  }, 1000)
  startedSessionCleanupTimers.set(sessionId, timer)
}

function scheduleAgentMetadataRefresh(callback: () => void): () => void {
  if (!isTauri()) {
    callback()
    return () => {}
  }
  const timer = window.setTimeout(callback, 1500)
  return () => window.clearTimeout(timer)
}

function waitForTauriAgentListeners(): Promise<void> {
  if (!isTauri()) return Promise.resolve()
  return new Promise(resolve => window.setTimeout(resolve, 75))
}

function displayNameForPanelModel(model?: string): string {
  const codexModel = CODEX_MODELS.find(m => m.value === model)
  return codexModel?.displayName || displayNameForClaudeSelection(model)
}

function resolveCodexModel(saved?: string, fallback?: string): string {
  if (saved && !saved.startsWith('claude-')) return saved
  if (fallback && !fallback.startsWith('claude-')) return fallback
  return DEFAULT_CODEX_MODEL
}

function formatContextWindowSuffix(displayName: string, contextWindow?: number): string {
  if (!contextWindow || contextWindow <= 0) return ''
  const label = contextWindow >= 1000000
    ? `${Math.round(contextWindow / 1000000)}M`
    : `${Math.round(contextWindow / 1000)}k`
  return displayName.toLowerCase().includes(label.toLowerCase()) ? '' : ` (${label})`
}

function filenameForGeneratedImage(prompt: string, id?: string): string {
  const base = (prompt || id || 'generated-image')
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .replace(/-+/g, '-')
    .slice(0, 64)
    .replace(/^[.-]+|[.-]+$/g, '')
  return `${base || 'generated-image'}.png`
}

function GeneratedImageCard({ image, prompt, onOpen, onSave }: {
  image: GeneratedImage
  prompt: string
  onOpen: (dataUrl: string) => void
  onSave: (dataUrl: string) => void
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(image.dataUrl ?? null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
    setDataUrl(image.dataUrl ?? null)
    if (image.dataUrl) return
    if (!image.path) return
    let cancelled = false
    host.image.readAsDataUrl(image.path)
      .then(url => { if (!cancelled) setDataUrl(url) })
      .catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [image.dataUrl, image.path])

  // Codex keeps generated images under $CODEX_HOME, which the user is free to
  // clean out, so a card rebuilt from history can outlive its file. Show the
  // path rather than a broken frame — it is still what they need to go looking.
  if (failed) {
    return (
      <div className="codex-generated-image-card">
        <div className="codex-generated-image-prompt">Image unavailable: {image.path}</div>
      </div>
    )
  }

  if (!dataUrl) {
    return (
      <div className="codex-generated-image-card">
        <div className="codex-generated-image-prompt">Loading image...</div>
      </div>
    )
  }

  return (
    <div className="codex-generated-image-card">
      <button
        type="button"
        className="codex-generated-image-open"
        onClick={() => onOpen(dataUrl)}
        title="Open generated image"
      >
        <img src={dataUrl} alt={prompt || 'Generated image'} onError={() => setFailed(true)} />
      </button>
      <div className="codex-generated-image-actions">
        <button type="button" onClick={() => onOpen(dataUrl)}>Open</button>
        <button type="button" onClick={() => onSave(dataUrl)}>Save as...</button>
      </div>
      {prompt && <div className="codex-generated-image-prompt">{prompt}</div>}
    </div>
  )
}

function includeCurrentOption(values: readonly string[], current: string): string[] {
  const filtered = values.filter(value => typeof value === 'string' && value.length > 0)
  return current && !filtered.includes(current) ? [current, ...filtered] : filtered
}

type CodexFileChange = Record<string, unknown>

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function codexFileChanges(input: Record<string, unknown>): CodexFileChange[] {
  const changes = input.changes
  return Array.isArray(changes)
    ? changes.filter(isObjectRecord)
    : []
}

function firstStringValue(record: CodexFileChange, keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return ''
}

function firstNumberValue(record: CodexFileChange, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  }
  return null
}

function codexChangePath(change: CodexFileChange): string {
  return firstStringValue(change, ['path', 'file_path', 'filePath', 'uri'])
}

function codexChangeAction(change: CodexFileChange): string {
  return firstStringValue(change, ['action', 'kind', 'type', 'status', 'operation']) || 'modified'
}

function codexChangeCounts(change: CodexFileChange): string {
  const added = firstNumberValue(change, ['additions', 'added', 'addedLines', 'linesAdded', 'insertions'])
  const removed = firstNumberValue(change, ['deletions', 'deleted', 'removed', 'removedLines', 'linesDeleted'])
  const parts: string[] = []
  if (added !== null) parts.push(`+${added}`)
  if (removed !== null) parts.push(`-${removed}`)
  return parts.join(' ')
}

function codexChangeSummaryLine(change: CodexFileChange): string {
  const path = codexChangePath(change)
  const action = codexChangeAction(change)
  const counts = codexChangeCounts(change)
  const base = path ? `${action} ${path}` : action
  return counts ? `${base} (${counts})` : base
}

function codexChangesSummary(changes: CodexFileChange[], fallbackPath: string): string {
  if (changes.length === 0) return fallbackPath
  if (changes.length === 1) return codexChangeSummaryLine(changes[0])
  const firstPath = codexChangePath(changes[0]) || fallbackPath
  return `${changes.length} files${firstPath ? `, first: ${firstPath}` : ''}`
}

type CodexAgentPanelContentProps = Omit<CodexAgentPanelProps, 'isActive'> & {
  activation: PanelActivation
}

export function CodexAgentPanel({ isActive, ...props }: Readonly<CodexAgentPanelProps>) {
  const activation = usePanelActivation(isActive)
  return <CodexAgentPanelContent {...props} activation={activation} />
}

const CodexAgentPanelContent = memo(function CodexAgentPanelContent({ sessionId, cwd, activation, workspaceId, onClose, showUserMsg = true, showAssistantMsg = true, showToolMsg = true, showThinkingMsg = true, isRemoteConnected = false, onRequestLogin }: Readonly<CodexAgentPanelContentProps>) {
  const { t, i18n } = useTranslation()
  const terminal = workspaceStore.getState().terminals.find(t => t.id === sessionId)
  const isCodexSession = true
  const isV2Session = apiVersionOfPreset(terminal?.agentPreset) === 'v2'
  const isWorktreeSession = isWorktreePreset(terminal?.agentPreset)
  const normalizedAgentParams = normalizeAgentParams(terminal?.agentPreset, terminal?.agentParams)
  const [messages, setMessages] = useState<MessageItem[]>([])
  // Per-tool render-helper cache. Avoids rerunning regex/split over large
  // tool outputs on every streaming token re-render. Pruned on session
  // change / message clear so it never holds stale entries.
  const toolRenderCacheRef = useRef(createToolRenderCache<{
    outText: string
    outLineCount: number
    isLongOutput: boolean
    outPreviewLines: string[]
    reminders: string[]
    errors: string[]
  }>())
  const specialToolRenderCacheRef = useRef(createToolRenderCache<ReturnType<typeof prepareSpecialToolResult>>())
  const getSpecialResult = (item: ClaudeToolCall) => getOrComputeToolRender(
    specialToolRenderCacheRef.current, item.id, item.result,
    () => prepareSpecialToolResult(item.result, item.toolName),
  )
  const inputValueRef = useRef('')
  const [isStreaming, setIsStreaming] = useState(false)
  const [isInterrupted, setIsInterrupted] = useState(false)
  const lastAgentEventAtRef = useRef<number>(Date.now())
  const noteAgentEvent = useCallback(() => {
    lastAgentEventAtRef.current = Date.now()
  }, [])
  const lastEscRef = useRef(0)
  const streamingTextStore = useRafBatchedString('', { activation })
  const streamingThinkingStore = useRafBatchedString('', { activation })
  const setStreamingText = streamingTextStore.reset
  const setStreamingThinking = streamingThinkingStore.reset
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set())
  const [autoExpandThinking, setAutoExpandThinking] = useState(false)
  const [sessionMeta, setSessionMeta] = useState<SessionMeta | null>(() => {
    const t = workspaceStore.getState().terminals.find(t => t.id === sessionId)
    // Codex token usage is cumulative per thread; restoring persisted counters
    // makes the status line look like current-session usage when it is not.
    if (!isCodexSession && t?.sessionMeta) {
      return {
        ...t.sessionMeta,
        model: t.model,
        sdkSessionId: t.sdkSessionId,
      }
    }
    return null
  })
  const [hasSdkSession, setHasSdkSession] = useState(() => {
    const t = workspaceStore.getState().terminals.find(t => t.id === sessionId)
    return !!t?.sdkSessionId
  })
  const [permissionMode, setPermissionMode] = useState<string>('bypassPermissions')
  const [currentModel, setCurrentModel] = useState<string>(() => {
    const t = workspaceStore.getState().terminals.find(t => t.id === sessionId)
    if (isCodexSession) {
      // Providers with their own default model (Fugu → "fugu", provider
      // sakana) use it; everything else uses the configured default Codex model.
      const codexFallback = defaultModelOfPreset(t?.agentPreset) ?? settingsStore.getSettings().defaultCodexModel
      return resolveCodexModel(t?.model, codexFallback)
    }
    return t?.model || settingsStore.getSettings().defaultClaudeModel || ''
  })
  const blueEnabled = useSettings(s => s.codexBlueMode === true)
  const blueModels = useCodexBlueModels(blueEnabled || isRemoteConnected)
  const blueSuffix = codexBlueSuffix(currentModel, blueModels, sessionMeta)
  const currentModelLabel = useMemo(() => displayNameForPanelModel(currentModel), [currentModel])
  const currentModelContextSuffix = useMemo(
    () => formatContextWindowSuffix(currentModelLabel, sessionMeta?.contextWindow),
    [currentModelLabel, sessionMeta?.contextWindow],
  )
  const currentModelTitle = currentModel
    ? `${currentModelLabel || currentModel}${currentModelLabel && currentModelLabel !== currentModel ? ` (${currentModel})` : ''}`
    : '(default)'
  const [codexSandboxMode, setCodexSandboxMode] = useState<CodexSandboxMode>(() => {
    const value = normalizedAgentParams?.sandboxMode
    return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
      ? value
      : 'workspace-write'
  })
  const [codexApprovalPolicy, setCodexApprovalPolicy] = useState<CodexApprovalPolicy>(() => {
    const value = normalizedAgentParams?.approvalPolicy
    return value === 'untrusted' || value === 'on-request' || value === 'never'
      ? value
      : 'on-request'
  })
  const [effortLevel, setEffortLevel] = useState<string>(() => {
    const saved = normalizedAgentParams?.effortLevel
    if (typeof saved === 'string' && CODEX_EFFORT_LEVELS.includes(saved as CodexEffortLevel)) return saved
    const globalDefault = settingsStore.getSettings().defaultCodexEffort
    if (typeof globalDefault === 'string' && CODEX_EFFORT_LEVELS.includes(globalDefault as CodexEffortLevel)) return globalDefault
    return 'high'
  })
  const [effortChangePending, setEffortChangePending] = useState(false)
  const [effortChangeError, setEffortChangeError] = useState('')
  const persistent = isCodexSession ? sessionMeta?.persistent : null
  const steerWhileRunning = isCodexSession && isStreaming && !isInterrupted
  const activeTurnId = steerWhileRunning ? sessionMeta?.activeTurnId : null
  const [persistentModels, setPersistentModels] = useState<string[]>([])
  const [limitsDirty, setLimitsDirty] = useState(false)
  const [steering, setSteering] = useState(false)
  const steerPending = useRef(false)
  const persistentPending = useRef(false)
  const canPersist = isCodexSession && supportsPersistent(currentModel, persistentModels)
  useEffect(() => {
    // The keyed limits form remounts when another client applies new caps.
    setLimitsDirty(false)
  }, [!!persistent, isStreaming, persistent?.limits.minutes, persistent?.limits.tokens])
  useEffect(() => {
    // The host clears sdkSessionId on account changes and assigns a new one
    // when the replacement thread starts. No renderer-side account reset.
    setPersistentModels([])
    if (!isCodexSession || sessionMeta?.sdkSessionId === undefined) return
    let cancelled = false
    void host.codex.turnControl(sessionId, { op: 'capabilities' })
      .then((result: { models?: string[] }) => {
        if (!cancelled && Array.isArray(result?.models)) setPersistentModels(result.models)
      }).catch(() => { /* Older hosts have no native Persistent support. */ })
    return () => { cancelled = true }
  }, [sessionId, isCodexSession, sessionMeta?.sdkSessionId, isRemoteConnected])
  const adoptHostSessionMeta = useCallback((meta: SessionMeta) => {
    workspaceStore.applyTerminalSessionMeta(sessionId, meta)
    if (Object.prototype.hasOwnProperty.call(meta, 'sdkSessionId')) setHasSdkSession(!!meta.sdkSessionId)
    const sandbox = meta.codexSandboxMode
    if (sandbox === 'read-only' || sandbox === 'workspace-write' || sandbox === 'danger-full-access') {
      setCodexSandboxMode(sandbox)
    }
    const approval = meta.codexApprovalPolicy
    if (approval === 'untrusted' || approval === 'on-request' || approval === 'never') {
      setCodexApprovalPolicy(approval)
    }
    if (isCodexSession && typeof meta.effort === 'string'
      && CODEX_EFFORT_LEVELS.includes(meta.effort as CodexEffortLevel)) {
      setEffortLevel(meta.effort)
    }
  }, [sessionId, isCodexSession])
  const [claudeUsage, setClaudeUsage] = useState(workspaceStore.claudeUsage)
  const [usageAccount, setUsageAccount] = useState(workspaceStore.usageAccount)
  const [rateLimits, setRateLimits] = useState<Record<string, { resetsAt: number; utilization: number | null; isUsingOverage: boolean }>>({})
  // Host-wide usage poll (one poller per host, active account) keeps the 5h/7d
  // statusline items fresh while idle; mid-turn rate_limit_events still
  // overwrite with the latest API-reported numbers. Provider follows the
  // session: codex sessions show the codex account's windows, not Claude's,
  // and providers that report no usage (e.g. Fugu) show none.
  const usageProvider = sessionUsageProvider(terminal?.agentPreset, isCodexSession ? 'codex' : 'claude')
  useEffect(() => {
    if (!usageProvider) return
    const apply = () => {
      const snap = getHostUsageSnapshot(usageProvider)
      if (!snap) return
      setRateLimits(prev => rateLimitsFromHostUsage(snap, prev))
    }
    apply()
    return subscribeHostUsage(apply)
  }, [usageProvider])
  const [availableModels, setAvailableModels] = useState<ModelInfo[]>([])
  const [availableEfforts, setAvailableEfforts] = useState<string[]>(() => [...CODEX_EFFORT_LEVELS])
  const [availableCodexSandboxModes, setAvailableCodexSandboxModes] = useState<string[]>(() => [...CODEX_SANDBOX_MODES])
  const [availableCodexApprovalPolicies, setAvailableCodexApprovalPolicies] = useState<string[]>(() => [...CODEX_APPROVAL_POLICIES])
  const [pendingPermission, setPendingPermission] = useState<PendingPermission | null>(null)
  const [planFileContent, setPlanFileContent] = useState<string | null>(null)
  const [permissionFocus, setPermissionFocus] = useState(0)
  const [permissionCustomText, setPermissionCustomText] = useState('')
  const [pendingQuestion, setPendingQuestion] = useState<PendingAskUser | null>(null)
  // Single-select questions store one label (string); multi-select questions
  // store an array of selected labels. Keyed by question text.
  const [askAnswers, setAskAnswers] = useState<Record<string, string | string[]>>({})
  const [askOtherText, setAskOtherText] = useState<Record<string, string>>({})
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([])
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([])
  const hasAttachments = attachedImages.length > 0 || attachedFiles.length > 0
  const [isDragOver, setIsDragOver] = useState(false)
  const [showResumeList, setShowResumeList] = useState(false)
  const [resumeSessions, setResumeSessions] = useState<SessionSummary[]>([])
  const [resumeLoading, setResumeLoading] = useState(false)
  const [showModelList, setShowModelList] = useState(false)
  const refreshResumeSessions = useCallback(async () => {
    setResumeLoading(true)
    try {
      setResumeSessions(await host.claude.listSessions(cwd, 'codex') || [])
    } catch {
      setResumeSessions([])
    } finally {
      setResumeLoading(false)
    }
  }, [cwd])
  useEffect(() => {
    if (showResumeList) void refreshResumeSessions()
  }, [showResumeList, refreshResumeSessions])
  const effortOptions = useMemo(
    () => {
      const normal = includeCurrentOption(isCodexSession ? availableEfforts : CLAUDE_EFFORT_MODES, effortLevel)
        .filter(level => level !== 'persistent')
      return (canPersist || persistent) ? [...normal, 'persistent'] : normal
    },
    [availableEfforts, effortLevel, isCodexSession, canPersist, !!persistent],
  )
  const codexSandboxModeOptions = useMemo(
    () => includeCurrentOption(availableCodexSandboxModes, codexSandboxMode),
    [availableCodexSandboxModes, codexSandboxMode],
  )
  const codexApprovalPolicyOptions = useMemo(
    () => includeCurrentOption(availableCodexApprovalPolicies, codexApprovalPolicy),
    [availableCodexApprovalPolicies, codexApprovalPolicy],
  )
  const [contentModal, setContentModal] = useState<{ title: string; content: string; markdown?: boolean } | null>(null)
  const [imageModal, setImageModal] = useState<{ dataUrl: string; prompt: string; filename: string } | null>(null)
  // Subagent message storage (keyed by parent Task tool_use_id)
  const subagentMessagesRef = useRef(new SubagentTranscriptCache<MessageItem>())
  const { text: subagentStreamingText, thinking: subagentStreamingThinking, controller: subagentStreams } = useBatchedSubagentStreams(activation)
  const [taskModal, setTaskModal] = useState<{ taskId: string; label: string; subagentType?: string } | null>(null)
  const [taskModalTick, setTaskModalTick] = useState(0)
  const resetSubagentState = useCallback(() => {
    subagentMessagesRef.current.clear()
    subagentStreams.clear()
    setTaskModal(null)
  }, [subagentStreams])
  const [showPromptHistory, setShowPromptHistory] = useState(false)
  const [worktreeInfo, setWorktreeInfo] = useState<{ branchName: string; worktreePath: string; sourceBranch: string; gitRoot?: string } | null>(() => {
    // Restore from persisted terminal state
    if (terminal?.worktreePath && terminal?.worktreeBranch) {
      return { branchName: terminal.worktreeBranch, worktreePath: terminal.worktreePath, sourceBranch: '' }
    }
    return null
  })
  useEffect(() => {
    if (!isWorktreeSession || !terminal?.worktreePath || !terminal?.worktreeBranch) return
    setWorktreeInfo(prev => {
      if (prev?.worktreePath === terminal.worktreePath && prev?.branchName === terminal.worktreeBranch) return prev
      return {
        branchName: terminal.worktreeBranch!,
        worktreePath: terminal.worktreePath!,
        sourceBranch: prev?.sourceBranch || '',
        gitRoot: prev?.gitRoot,
      }
    })
  }, [isWorktreeSession, terminal?.worktreePath, terminal?.worktreeBranch])
  const markdownCwd = worktreeInfo?.worktreePath || terminal?.worktreePath || cwd
  const [promptSuggestion, setPromptSuggestion] = useState<string | null>(null)
  const [isResumingHistory, setIsResumingHistory] = useState(false)
  const [activePlanFile, setActivePlanFile] = useState<string | null>(null)
  const [planFileTitle, setPlanFileTitle] = useState<string | null>(null)
  const [planFileTrigger, setPlanFileTrigger] = useState(0)
  const [planFileShownAt, setPlanFileShownAt] = useState<number | null>(null)
  const dismissedPlanFileRef = useRef<string | null>(null)
  const PLAN_BADGE_TTL_MS = 10 * 60 * 1000
  useEffect(() => {
    if (!activePlanFile || !planFileShownAt) return
    const remaining = PLAN_BADGE_TTL_MS - (Date.now() - planFileShownAt)
    if (remaining <= 0) { setActivePlanFile(null); setPlanFileShownAt(null); return }
    const timer = setTimeout(() => { setActivePlanFile(null); setPlanFileShownAt(null) }, remaining)
    return () => clearTimeout(timer)
  }, [activePlanFile, planFileShownAt])

  const handleSaveGeneratedImage = useCallback(async (image: { dataUrl: string; filename: string }) => {
    await host.image.saveDataUrl(image.dataUrl, image.filename)
  }, [])
  useEffect(() => {
    if (!activePlanFile) { setPlanFileTitle(null); return }
    host.fs.readFile(activePlanFile).then(r => {
      if (!r.content) return
      const firstLine = r.content.split('\n').find((l: string) => l.trim().length > 0)
      if (firstLine) setPlanFileTitle(firstLine.replace(/^#+\s*/, '').trim())
    }).catch(() => setPlanFileTitle(null))
  }, [activePlanFile, planFileTrigger])
  // Cache efficiency history — last 20 readings for smoothed display
  const cacheHistoryRef = useRef<{ pct: number; cacheRead: number; cacheCreate: number; totalInput: number; contextSize: number; callCacheRead: number; callCacheWrite: number; calls: number; isResult?: boolean; modelUsage?: SessionMeta['modelUsage']; model?: string; outputTokens?: number; cacheWrite5mTokens?: number; cacheWrite1hTokens?: number; timestamp?: number; messageCount?: number; turnStartMsgId?: string | null; apiTotalCost?: number; firstTokenMs?: number; durationMs?: number }[]>([])
  // Track last result for cache expiry warning (timestamp + total input tokens)
  const lastResultRef = useRef<{ timestamp: number; totalInput: number } | null>(null)
  const [showCacheHistory, setShowCacheHistory] = useState(false)
  const [cacheEntryModal, setCacheEntryModal] = useState<number | null>(null)
  const [cacheCountdown, setCacheCountdown] = useState<{ m5: number; h1: number } | null>(null)
  const cacheAlarmEnabled = useSettings(s => s.cacheAlarmTimer === true)
  const allowFastMode = useSettings(s => s.allowFastMode === true)
  const fastModeCommandPendingRef = useRef(false)
  const statuslineConfig = useSettings(() => settingsStore.getStatuslineItems(), shallowEqual)
  const [contextUsagePopup, setContextUsagePopup] = useState<{
    categories: { name: string; tokens: number; color: string; isDeferred?: boolean }[]
    totalTokens: number
    maxTokens: number
    percentage: number
    model: string
    memoryFiles?: { path: string; type: string; tokens: number }[]
    mcpTools?: { name: string; serverName: string; tokens: number; isLoaded?: boolean }[]
    apiUsage?: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number } | null
  } | null>(null)
  const [accountInfo, setAccountInfo] = useState<{ email?: string; organization?: string; subscriptionType?: string } | null>(null)
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([])
  const [showSlashMenu, setShowSlashMenu] = useState(false)
  const showSlashMenuRef = useRef(false)
  const [slashFilter, setSlashFilter] = useState('')
  const [slashMenuIndex, setSlashMenuIndex] = useState(0)
  // Ctrl+P file picker
  const [showFilePicker, setShowFilePicker] = useState(false)
  const [filePickerMode, setFilePickerMode] = useState<'preview' | 'attach'>('preview')
  const [filePickerQuery, setFilePickerQuery] = useState('')
  const [filePickerResults, setFilePickerResults] = useState<FilePickerSearchEntry[]>([])
  const [filePickerIndex, setFilePickerIndex] = useState(0)
  const [filePickerLoading, setFilePickerLoading] = useState(false)
  const [filePickerError, setFilePickerError] = useState<string | null>(null)
  const filePickerSearchRequestRef = useRef(0)
  const [filePickerPreview, setFilePickerPreview] = useState<string | null>(null)
  const filePickerInputRef = useRef<HTMLInputElement>(null)
  const awaitingUser = !!(pendingPermission || pendingQuestion)
  useEffect(() => {
    if (isStreaming) lastAgentEventAtRef.current = Date.now()
  }, [isStreaming])
  // Reset the quiet clock when the user finishes answering so the next turn
  // segment isn't instantly flagged as stalled by the time spent waiting.
  useEffect(() => {
    if (!awaitingUser) noteAgentEvent()
  }, [awaitingUser, noteAgentEvent])
  // Message archiving — keep renderer memory bounded
  const [loadedArchive, setLoadedArchive] = useState<MessageItem[]>([])
  const [hasMoreArchived, setHasMoreArchived] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const archivedCountRef = useRef(0)
  const loadedFromArchiveRef = useRef(0)
  // Ids this panel has already flushed to the archive, so a re-hydrated window
  // is not written a second time. Cleared wherever the archive file itself is
  // cleared; the host dedupes too, so the worst case for a stale entry here is
  // a redundant append, never a lost row.
  const archivedIdsRef = useRef<Set<string>>(new Set())
  const seenMessageIds = useMemo(() => new BoundedSeenIds(), [sessionId])
  const archivingRef = useRef(false)
  const archiveRevisionRef = useRef(0)
  const archiveRequestRef = useRef<symbol | null>(null)
  const archiveWindowRef = useRef({ start: 0, end: 0, total: 0 })
  const [hasNewerArchived, setHasNewerArchived] = useState(false)
  const archiveWriteQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const serializeArchiveWrite = useCallback((operation: () => Promise<boolean>) => {
    const revision = archiveRevisionRef.current
    const pending = archiveWriteQueueRef.current.catch(() => {}).then(() =>
      revision === archiveRevisionRef.current ? operation() : false)
    archiveWriteQueueRef.current = pending
    return pending
  }, [])
  const remoteHistoryKey = useRef<string | undefined>(undefined)
  const [historyError, setHistoryError] = useState(false)
  const resetArchivePage = useCallback(() => {
    remoteHistoryKey.current = undefined
    setHistoryError(false)
    archiveRevisionRef.current++
    archiveRequestRef.current = null
    archiveWindowRef.current = { start: 0, end: 0, total: 0 }
    archivingRef.current = false
    setHasNewerArchived(false)
    setIsLoadingMore(false)
  }, [])
  const applyArchivePage = useCallback((page: ArchivePage<MessageItem>) => {
    setHistoryError(false)
    const total = Math.max(page.total, archivedCountRef.current)
    archiveWindowRef.current = { start: page.start, end: page.end, total }
    archivedCountRef.current = total
    loadedFromArchiveRef.current = page.end > 0 ? total - page.start : 0
    for (const item of page.items) archivedIdsRef.current.add(item.id)
    setLoadedArchive(page.items)
    setHasMoreArchived(page.start > 0 || (page.end === 0 && total > 0))
    setHasNewerArchived(page.end > 0 && page.end < total)
  }, [])

  const adoptRemotePage = useCallback((page: { key: string; before: number }) => {
    if (remoteHistoryKey.current !== page.key) {
      resetArchivePage()
      remoteHistoryKey.current = page.key
      setLoadedArchive([])
      archivedIdsRef.current.clear()
      loadedFromArchiveRef.current = 0
    }
    archivedCountRef.current = page.before
    const current = archiveWindowRef.current
    setHasMoreArchived(current.end > 0 ? current.start > 0 : page.before > 0)
    setHasNewerArchived(current.end > 0 && current.end < page.before)
    setHistoryError(false)
  }, [resetArchivePage])

  const loadTranscriptPage = useCallback(async (offset: number, limit: number) => {
    const key = remoteHistoryKey.current
    if (!key) return host.claude.loadArchived(sessionId, offset, limit)
    const total = archivedCountRef.current
    if (limit === 0) return { total, messages: [], hasMore: total > 0 }
    const before = Math.max(0, total - offset)
    const page = await host.claude.remoteHistory(sessionId, key, before, limit)
    if (remoteHistoryKey.current !== key || page.end !== before || !Number.isSafeInteger(page.start)
      || page.start < 0 || page.start > before || (before && page.start === before)
      || page.messages?.length !== before - page.start) throw new Error('Invalid remote history page')
    return { ...page, total }
  }, [sessionId])

  useEffect(() => () => {
    archiveRevisionRef.current++
    archiveRequestRef.current = null
  }, [])
  const INITIAL_ARCHIVE_LOAD = 120
  const LOAD_BATCH = 40
  const historyLoadedRef = useRef(false)
  const historyItemsReceivedRef = useRef(false)
  const inputHistoryRef = useRef<string[]>([])
  const inputHistoryIndexRef = useRef(-1)
  const inputDraftRef = useRef('')
  const pendingPromptSentRef = useRef(false)
  const messageCountRef = useRef(0)
  const autoLoadedArchiveSessionRef = useRef<string | null>(null)
  const initialArchiveLoadInFlightRef = useRef(false)

  useEffect(() => {
    const sandboxMode = normalizedAgentParams?.sandboxMode
    if (sandboxMode === 'read-only' || sandboxMode === 'workspace-write' || sandboxMode === 'danger-full-access') {
      setCodexSandboxMode(sandboxMode)
    }
    const approvalPolicy = normalizedAgentParams?.approvalPolicy
    if (approvalPolicy === 'untrusted' || approvalPolicy === 'on-request' || approvalPolicy === 'never') {
      setCodexApprovalPolicy(approvalPolicy)
    }
  }, [normalizedAgentParams?.approvalPolicy, normalizedAgentParams?.sandboxMode])
  const currentTurnMsgIdRef = useRef<string | null>(null)
  // /auto-continue: when enabled, after each turn ends auto-send `prompt`
  // up to `max` times. `used` resets when the user manually sends.
  const autoContinueRef = useRef<{ enabled: boolean; max: number; used: number; prompt: string; trigger: AutoContinueTrigger }>({
    enabled: false, max: 3, used: 0, prompt: '繼續', trigger: 'always',
  })
  const autoContinueHandledTurnKeysRef = useRef<Set<string>>(new Set())
  const autoContinueTimerRef = useRef<number | null>(null)
  const clearPendingAutoContinue = useCallback(() => {
    if (autoContinueTimerRef.current !== null) {
      window.clearTimeout(autoContinueTimerRef.current)
      autoContinueTimerRef.current = null
    }
  }, [])
  const disableAutoContinue = useCallback(() => {
    clearPendingAutoContinue()
    autoContinueRef.current.enabled = false
    autoContinueRef.current.used = 0
    autoContinueHandledTurnKeysRef.current.clear()
  }, [clearPendingAutoContinue])
  useEffect(() => {
    if (persistent) disableAutoContinue()
  }, [!!persistent, disableAutoContinue])
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const messagesContainerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // True while an IME composition is active. Cleared in a microtask after
  // compositionend so the trailing keydown that some IMEs (notably macOS
  // Chinese input methods) fire with `isComposing: false, keyCode: 229`
  // is still recognised as part of the composition and does not submit.
  const isComposingRef = useRef(false)
  const permissionCardRef = useRef<HTMLDivElement>(null)
  const [userScrolledUp, setUserScrolledUp] = useState(false)
  const isNearBottomRef = useRef(true)
  const followOutputRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const userScrollIntentUntilRef = useRef(0)
  const scrollSettleRafRef = useRef<number | null>(null)
  const middleMessageScrollRef = useRef<{ startX: number; startY: number; startScrollTop: number; startScrollLeft: number } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; kind: 'messages' } | null>(null)
  const activeTasksRef = useRef<HTMLDivElement>(null)
  const [aboveViewportUserMsgIds, setAboveViewportUserMsgIds] = useState<Set<string>>(new Set())
  const claudeFontSize = useSettings(s => s.fontSize)
  const userMsgRefsMap = useRef<Map<string, HTMLDivElement>>(new Map())
  const observerRef = useRef<IntersectionObserver | null>(null)

  useEffect(() => clearPendingAutoContinue, [clearPendingAutoContinue])

  // Check if scrolled near bottom (within 80px)
  const checkIfNearBottom = useCallback(() => {
    const el = messagesContainerRef.current
    if (!el) return true
    return el.scrollHeight - el.scrollTop - el.clientHeight < 96
  }, [])

  // Auto-scroll to bottom — use instant scroll to avoid layout thrashing with rapid updates
  const scrollToBottomNow = useCallback(() => {
    userScrollIntentUntilRef.current = 0
    const el = messagesContainerRef.current
    if (el) {
      const bottom = Math.max(0, el.scrollHeight - el.clientHeight)
      el.scrollTop = bottom
      el.scrollTo({ top: bottom, behavior: 'auto' })
      lastScrollTopRef.current = el.scrollTop
    }
    setUserScrolledUp(false)
    isNearBottomRef.current = true
    followOutputRef.current = true
  }, [])

  // A row's height is not final at the frame React commits it: markdown
  // reflows, code blocks and tool output expand, and images and web fonts land
  // later still. Reading scrollHeight once and scrolling there lands short of
  // the real bottom, and the growth that follows pushes the tail further away
  // again — the panel reads as frozen on older output while the turn is still
  // streaming. Keep re-scrolling until the measurement stops moving instead.
  const scrollToBottomAfterRender = useCallback(() => {
    if (!activation.current) return
    if (scrollSettleRafRef.current !== null) cancelAnimationFrame(scrollSettleRafRef.current)
    let frames = 0
    let stableFrames = 0
    let lastHeight = -1
    const settle = () => {
      scrollSettleRafRef.current = null
      const el = messagesContainerRef.current
      // followOutput drops the moment the user scrolls up, which is what keeps
      // this from fighting them for the rest of the budget.
      if (!el || !followOutputRef.current) return
      scrollToBottomNow()
      stableFrames = el.scrollHeight === lastHeight ? stableFrames + 1 : 0
      lastHeight = el.scrollHeight
      if (stableFrames >= 2 || ++frames >= 12) return
      scrollSettleRafRef.current = requestAnimationFrame(settle)
    }
    scrollSettleRafRef.current = requestAnimationFrame(settle)
  }, [activation, scrollToBottomNow])

  // The jump-to-bottom button has the furthest to travel — every row between
  // here and the tail is unmeasured — so it needs the same convergence.
  const forceScrollToBottom = useCallback(() => {
    scrollToBottomNow()
    scrollToBottomAfterRender()
  }, [scrollToBottomNow, scrollToBottomAfterRender])

  const handleScrollToBottomPointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    forceScrollToBottom()
  }, [forceScrollToBottom])

  const handleScrollToBottomClick = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault()
    e.stopPropagation()
    forceScrollToBottom()
  }, [forceScrollToBottom])

  // Handle user scroll events on messages container
  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current
    if (!el) return
    const nearBottom = checkIfNearBottom()
    const delta = el.scrollTop - lastScrollTopRef.current
    lastScrollTopRef.current = el.scrollTop
    isNearBottomRef.current = nearBottom
    if (nearBottom) {
      followOutputRef.current = true
      setUserScrolledUp(false)
      return
    }
    if (performance.now() < userScrollIntentUntilRef.current && delta < -1) {
      followOutputRef.current = false
      setUserScrolledUp(true)
      return
    }
    if (!followOutputRef.current) setUserScrolledUp(true)
  }, [checkIfNearBottom])

  const markUserScrollIntent = useCallback(() => {
    userScrollIntentUntilRef.current = performance.now() + 1500
  }, [])

  const clearMiddleMessageScroll = useCallback(() => {
    middleMessageScrollRef.current = null
  }, [])

  const handleMessagesWheel = useCallback((e: { deltaY: number }) => {
    markUserScrollIntent()
    if (e.deltaY < 0) {
      followOutputRef.current = false
      isNearBottomRef.current = false
      setUserScrolledUp(true)
    }
  }, [markUserScrollIntent])

  const handleMessagesMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault()
      markUserScrollIntent()
      const el = messagesContainerRef.current
      if (el) {
        middleMessageScrollRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          startScrollTop: el.scrollTop,
          startScrollLeft: el.scrollLeft,
        }
      }
      return
    }
    if (e.button === 0) markUserScrollIntent()
  }, [markUserScrollIntent])

  const handleMessagesMouseUp = useCallback(() => {
    clearMiddleMessageScroll()
    userScrollIntentUntilRef.current = performance.now() + 300
  }, [clearMiddleMessageScroll])

  const handleMessagesAuxClick = useCallback((e: React.MouseEvent) => {
    if (e.button === 1) e.preventDefault()
  }, [])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      const active = middleMessageScrollRef.current
      if (!active) return
      if ((e.buttons & 4) === 0) {
        clearMiddleMessageScroll()
        return
      }
      const el = messagesContainerRef.current
      if (!el) return
      e.preventDefault()
      markUserScrollIntent()
      el.scrollTop = active.startScrollTop - (e.clientY - active.startY)
      el.scrollLeft = active.startScrollLeft - (e.clientX - active.startX)
      lastScrollTopRef.current = el.scrollTop
      const nearBottom = checkIfNearBottom()
      isNearBottomRef.current = nearBottom
      followOutputRef.current = nearBottom
      setUserScrolledUp(!nearBottom)
    }

    const handleMouseUp = (e: MouseEvent) => {
      if (e.button === 1 || (e.buttons & 4) === 0) clearMiddleMessageScroll()
    }

    const handleVisibilityChange = () => {
      if (document.hidden) clearMiddleMessageScroll()
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    window.addEventListener('blur', clearMiddleMessageScroll)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener('blur', clearMiddleMessageScroll)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [checkIfNearBottom, clearMiddleMessageScroll, markUserScrollIntent])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('click', close, true)
    return () => window.removeEventListener('click', close, true)
  }, [contextMenu])

  useEffect(() => {
    const handler = (e: Event) => {
      const { path } = (e as CustomEvent).detail as { path: string }
      setFilePickerPreview(path)
    }
    return bindPanelActiveEvent(activation, window, 'preview-file', handler)
  }, [activation])

  useEffect(() => {
    const closeWhenInactive = (active: boolean) => {
      if (!active) setFilePickerPreview(null)
    }
    const unsubscribe = activation.subscribe(closeWhenInactive)
    closeWhenInactive(activation.current)
    return unsubscribe
  }, [activation])


  const followOutput = useCallback(() => {
    if (followOutputRef.current) scrollToBottomAfterRender()
  }, [scrollToBottomAfterRender])
  useEffect(followOutput, [messages, followOutput])
  // Let hidden panels accumulate output without measuring a hidden timeline.
  usePanelActiveEffect(activation, useCallback(() => {
    followOutput()
    return () => {
      if (scrollSettleRafRef.current !== null) cancelAnimationFrame(scrollSettleRafRef.current)
      scrollSettleRafRef.current = null
    }
  }, [followOutput]))

  // Combine archived + live messages for rendering and scanning
  // Deduped: the live window's head is usually already in the archive, and
  // archives written before the append became idempotent hold repeated rows.
  const allMessages = useMemo(
    () => dedupeMessagesById([...loadedArchive, ...messages]),
    [loadedArchive, messages],
  )
  messageCountRef.current = allMessages.length
  const allMessagesRef = useRef<MessageItem[]>(allMessages)
  allMessagesRef.current = allMessages
  // "New since you last looked": remember the last message this panel showed
  // while it was active AND the window had focus. On the next activation (or
  // window focus) with newer messages, a divider marks where to resume
  // reading. Sending a message clears it — the user has caught up.
  const seenUpToIdRef = useRef<string | null>(null)
  const [unseenFromId, setUnseenFromId] = useState<string | null>(null)
  const revealUnseen = useCallback(() => {
    const list = allMessagesRef.current
    const lastId = list.length > 0 ? list[list.length - 1].id : null
    const seen = seenUpToIdRef.current
    if (seen && lastId && seen !== lastId) {
      const idx = list.findIndex(m => m.id === seen)
      setUnseenFromId(idx >= 0 ? (list[idx + 1]?.id ?? null) : null)
    }
    seenUpToIdRef.current = lastId
  }, [])
  const watchUnseenBoundary = useCallback(() => {
    revealUnseen()
    window.addEventListener('focus', revealUnseen)
    return () => window.removeEventListener('focus', revealUnseen)
  }, [revealUnseen])
  usePanelActiveEffect(activation, watchUnseenBoundary)
  useEffect(() => {
    if (activation.current && typeof document !== 'undefined' && document.hasFocus()) {
      seenUpToIdRef.current = allMessages.length > 0 ? allMessages[allMessages.length - 1].id : null
    }
  }, [allMessages, activation])

  // Interrupted-turn recap (Esc / stop / abort / error while a turn ran).
  // Local only: the card is derived from the messages on screen, and
  // "Continue" sends one short prompt. Cleared as soon as a new turn starts.
  const [interruptedTurn, setInterruptedTurn] = useState<{ at: number } | null>(null)
  const activeTurnRef = useRef(false)
  const streamingRef = useRef(false)
  // Delay the card so it won't flash if a new turn starts right after a stop.
  const interruptedCardTimerRef = useRef<number | null>(null)
  useEffect(() => {
    activeTurnRef.current = isStreaming || isInterrupted
    streamingRef.current = isStreaming
    if (isStreaming) {
      if (interruptedCardTimerRef.current != null) {
        window.clearTimeout(interruptedCardTimerRef.current)
        interruptedCardTimerRef.current = null
      }
      setInterruptedTurn(null)
    }
  }, [isStreaming, isInterrupted])
  useEffect(() => () => {
    if (interruptedCardTimerRef.current != null) window.clearTimeout(interruptedCardTimerRef.current)
  }, [])
  const markInterruptedTurn = useCallback(() => {
    if (!activeTurnRef.current) return
    if (interruptedCardTimerRef.current != null) window.clearTimeout(interruptedCardTimerRef.current)
    interruptedCardTimerRef.current = window.setTimeout(() => {
      interruptedCardTimerRef.current = null
      if (!streamingRef.current) setInterruptedTurn({ at: Date.now() })
    }, 800)
  }, [])
  const interruptedSummary = useMemo(
    () => (interruptedTurn ? summarizeInterruptedTurn(allMessages) : null),
    [interruptedTurn, allMessages],
  )
  const lastRenderDlogRef = useRef<{ at: number; summary: string }>({ at: 0, summary: '' })
  const archiveDlog = useCallback((message: string) => {
    if (host.debug.isDebugMode === true) host.debug.log(message)
  }, [])

  useEffect(() => {
    if (host.debug.isDebugMode !== true) return
    const summary = `live=${messages.length} archived=${loadedArchive.length} all=${allMessages.length} hasMore=${hasMoreArchived} loadingMore=${isLoadingMore}`
    const now = Date.now()
    if (summary === lastRenderDlogRef.current.summary) return
    if (now - lastRenderDlogRef.current.at < 5000) return
    lastRenderDlogRef.current = { at: now, summary }
    host.debug.log(`[Codex:${sessionId.slice(0, 8)}] render messages ${summary}`)
  }, [allMessages.length, hasMoreArchived, isLoadingMore, loadedArchive.length, messages.length, sessionId])

  const loadInitialArchivedMessages = useCallback((reason: string) => {
    if (remoteHistoryKey.current) return
    if (initialArchiveLoadInFlightRef.current) return undefined
    initialArchiveLoadInFlightRef.current = true
    let cancelled = false
    const revision = archiveRevisionRef.current
    const token = Symbol('initial-archive-page')
    archiveRequestRef.current = token
    archiveDlog(
      `[Codex:${sessionId.slice(0, 8)}] ${reason} archived start limit=${INITIAL_ARCHIVE_LOAD}`
    )
    setIsLoadingMore(true)
    readArchivePage((offset, limit) => host.claude.loadArchived(sessionId, offset, limit), normalizeMessageItems,
      { total: archivedCountRef.current, limit: INITIAL_ARCHIVE_LOAD })
      .then(page => {
        if (cancelled || revision !== archiveRevisionRef.current || archiveRequestRef.current !== token) return
        applyArchivePage(page)
      })
      .catch((err) => {
        archiveDlog(
          `[Codex:${sessionId.slice(0, 8)}] ${reason} archived failed: ${err instanceof Error ? err.message : String(err)}`
        )
        if (!cancelled && revision === archiveRevisionRef.current) setHasMoreArchived(false)
      })
      .finally(() => {
        initialArchiveLoadInFlightRef.current = false
        if (archiveRequestRef.current === token) { archiveRequestRef.current = null; setIsLoadingMore(false) }
      })
    return () => {
      cancelled = true
    }
  }, [archiveDlog, sessionId])

  // Show enough recent archived context by default while still keeping older
  // archive pages opt-in through the load-more button.
  useEffect(() => {
    // Let a remote host advertise its own scrollback first. Otherwise a
    // second, unrelated archive request races every reconnect.
    if (isRemoteConnected || autoLoadedArchiveSessionRef.current === sessionId) return
    autoLoadedArchiveSessionRef.current = sessionId
    const cancelLoad = loadInitialArchivedMessages('auto-load')
    return () => {
      cancelLoad?.()
      if (autoLoadedArchiveSessionRef.current === sessionId) {
        autoLoadedArchiveSessionRef.current = null
      }
    }
  }, [isRemoteConnected, loadInitialArchivedMessages, sessionId])

  useEffect(() => {
    if (!hasMoreArchived || isLoadingMore) return
    if (messages.length > 0 || loadedArchive.length > 0 || loadedFromArchiveRef.current > 0) return
    loadInitialArchivedMessages('repair-empty')
  }, [hasMoreArchived, isLoadingMore, loadInitialArchivedMessages, loadedArchive.length, messages.length])

  // Active tasks (running Task/Agent tool calls) for the indicator bar
  const activeTasks = useMemo(() => {
    const allTaskTools = allMessages.filter((m): m is ClaudeToolCall => isToolCall(m) && (m.toolName === 'Task' || m.toolName === 'Agent'))
    const tasks = allTaskTools.filter(m => m.status === 'running')
    if (host.debug.isDebugMode === true && allTaskTools.length > 0) {
      host.debug.log(`[renderer] activeTasks: ${tasks.length} running / ${allTaskTools.length} total Task/Agent tools (statuses: ${allTaskTools.map(t => `${t.id?.slice(0,8)}=${t.status}`).join(', ')})`)
    }
    return tasks
  }, [allMessages])

  const clock = useAgentClock(activation, isStreaming, activeTasks.length > 0)
  const live = {
    text: streamingTextStore,
    thinking: streamingThinkingStore,
    clock,
    lastEvent: lastAgentEventAtRef,
    awaitingUser,
    meta: sessionMeta,
  }

  // Compute pinned user messages (last 3 user messages that scrolled above viewport)
  // Show regardless of scroll position — the point is to always show context
  const pinnedMessages = useMemo(() => {
    if (aboveViewportUserMsgIds.size === 0) return []
    const userMsgs = allMessages.filter(m => !isToolCall(m) && (m as ClaudeMessage).role === 'user') as ClaudeMessage[]
    return userMsgs.filter(m => aboveViewportUserMsgIds.has(m.id)).slice(-3)
  }, [allMessages, aboveViewportUserMsgIds])

  // IntersectionObserver to detect user messages scrolled above viewport
  useEffect(() => {
    const container = messagesContainerRef.current
    if (!container) return

    observerRef.current?.disconnect()
    const obs = new IntersectionObserver(
      (entries) => {
        setAboveViewportUserMsgIds(prev => {
          const next = new Set(prev)
          let changed = false
          for (const entry of entries) {
            const msgId = (entry.target as HTMLElement).dataset.userMsgId
            if (!msgId) continue
            if (!entry.isIntersecting && entry.boundingClientRect.bottom < (entry.rootBounds?.top ?? 0)) {
              if (!next.has(msgId)) { next.add(msgId); changed = true }
            } else if (entry.isIntersecting) {
              if (next.has(msgId)) { next.delete(msgId); changed = true }
            }
          }
          return changed ? next : prev
        })
      },
      { root: container, threshold: 0 }
    )
    observerRef.current = obs

    // Observe all user message elements
    userMsgRefsMap.current.forEach((el) => obs.observe(el))

    return () => obs.disconnect()
  }, [allMessages])

  // Callback ref to register user message elements for IntersectionObserver
  const setUserMsgRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) {
      userMsgRefsMap.current.set(id, el)
      observerRef.current?.observe(el)
    } else {
      const prev = userMsgRefsMap.current.get(id)
      if (prev) observerRef.current?.unobserve(prev)
      userMsgRefsMap.current.delete(id)
    }
  }, [])

  // Scroll to a specific user message when clicking a pinned item
  const scrollToUserMsg = useCallback((msgId: string) => {
    const el = userMsgRefsMap.current.get(msgId)
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [])

  // Persist finalized rows before releasing their in-memory snapshots.
  useEffect(() => {
    if (archivingRef.current) return
    const snapshots = transcriptArchivePrefix(messages)
    if (snapshots.length === 0) return
    if (remoteHistoryKey.current) {
      // The host already owns these rows. Never persist a preview over them.
      archivedCountRef.current += snapshots.length
      setHasMoreArchived(archiveWindowRef.current.start > 0 || archiveWindowRef.current.end === 0)
      setHasNewerArchived(archiveWindowRef.current.end > 0 && archiveWindowRef.current.end < archivedCountRef.current)
      setMessages(prev => releaseArchivedSnapshots(prev, snapshots))
      return
    }
    const revision = archiveRevisionRef.current
    archivingRef.current = true
    const toArchive = snapshots.filter(m => !archivedIdsRef.current.has(m.id))
    serializeArchiveWrite(() => persistTranscriptArchive(toArchive, batch => revision === archiveRevisionRef.current
      ? host.claude.archiveMessages(sessionId, batch) : Promise.resolve(false)))
      .then(ok => {
        if (revision !== archiveRevisionRef.current) return
        archivingRef.current = false
        if (!ok) { host.debug.log('[CodexAgentPanel] archive write failed; keeping messages in memory'); return }
        for (const item of toArchive) archivedIdsRef.current.add(item.id)
        archivedCountRef.current += toArchive.length
        setHasMoreArchived(archiveWindowRef.current.start > 0 || archiveWindowRef.current.end === 0)
        setHasNewerArchived(archiveWindowRef.current.end > 0 && archiveWindowRef.current.end < archivedCountRef.current)
        setMessages(prev => releaseArchivedSnapshots(prev, snapshots))
      })
      .catch(err => {
        if (revision !== archiveRevisionRef.current) return
        archivingRef.current = false
        host.debug.log('[CodexAgentPanel] archiveMessages failed:', String(err))
      })
  }, [messages, sessionId, serializeArchiveWrite])

  // Loaded archive rows are still rendered; keep their computed output until
  // they leave the combined transcript, rather than reparsing every new row.
  useEffect(() => {
    const liveIds = new Set<string>()
    for (const m of allMessages) {
      if ('toolName' in m) liveIds.add(m.id)
    }
    pruneToolRenderCache(toolRenderCacheRef.current, liveIds)
    pruneToolRenderCache(specialToolRenderCacheRef.current, liveIds)
  }, [allMessages])

  // Load more archived messages when scrolling to top
  const navigateArchive = useCallback(async (direction: 'older' | 'newer' | 'latest') => {
    if (archiveRequestRef.current) return
    const token = Symbol('archive-page')
    archiveRequestRef.current = token
    const revision = archiveRevisionRef.current
    const current = archiveWindowRef.current
    setIsLoadingMore(true)
    followOutputRef.current = direction === 'latest'
    try {
      const page = await readArchivePage(loadTranscriptPage, normalizeMessageItems, {
        total: archivedCountRef.current,
        limit: LOAD_BATCH,
        ...(direction === 'older' && current.end > 0 ? { end: current.start } : {}),
        ...(direction === 'newer' ? { start: current.end } : {}),
      })
      if (revision !== archiveRevisionRef.current || archiveRequestRef.current !== token) return
      applyArchivePage(page)
      if (direction === 'latest') scrollToBottomAfterRender()
      else requestAnimationFrame(() => {
        if (revision !== archiveRevisionRef.current) return
        const container = messagesContainerRef.current
        if (container) container.scrollTop = 0
      })
    } catch (err) {
      if (revision === archiveRevisionRef.current) {
        setHistoryError(true)
        host.debug.log('[CodexAgentPanel] archive page failed:', String(err))
      }
    } finally {
      if (archiveRequestRef.current === token) { archiveRequestRef.current = null; setIsLoadingMore(false) }
    }
  }, [loadTranscriptPage, applyArchivePage, scrollToBottomAfterRender])
  const loadMoreArchived = useCallback(() => navigateArchive('older'), [navigateArchive])
  const loadNewerArchived = useCallback(() => navigateArchive('newer'), [navigateArchive])
  const loadLatestArchived = useCallback(() => navigateArchive('latest'), [navigateArchive])

  // Sync pending action state to workspace store for breathing light indicator
  useEffect(() => {
    const hasPending = !!(pendingPermission || pendingQuestion)
    workspaceStore.setTerminalPendingAction(sessionId, hasPending, {
      label: describePendingAction(pendingPermission, pendingQuestion),
      kind: pendingPermission ? 'permission' : pendingQuestion ? 'question' : null,
    })
  }, [sessionId, pendingPermission, pendingQuestion])

  useEffect(() => {
    workspaceStore.setTerminalAgentRunning(sessionId, isStreaming)
  }, [sessionId, isStreaming])

  // Keep breathing light active (yellow) while streaming/thinking/executing tools
  useEffect(() => {
    if (!isStreaming) return
    workspaceStore.updateTerminalActivity(sessionId)
    const interval = setInterval(() => {
      workspaceStore.updateTerminalActivity(sessionId)
    }, 5000)
    return () => clearInterval(interval)
  }, [isStreaming, sessionId])

  // Subscribe to IPC events
  useEffect(() => {
    const api = host.claude
    const tag = `[Codex:${sessionId.slice(0, 8)}]`
    host.debug.log(`${tag} subscribing to IPC events`)

    const unsubs = [
      api.onMessage((sid: string, msg: unknown) => {
        if (sid !== sessionId) return
        noteAgentEvent()
        if (host.debug.isDebugMode === true) host.debug.log(`${tag} onMessage`, (msg as ClaudeMessage).id)
        workspaceStore.updateTerminalActivity(sessionId)
        const message = msg as ClaudeMessage
        const alreadySeen = seenMessageIds.has(message.id)
        seenMessageIds.add(message.id)
        if (message.role !== 'user' && message.kind !== 'stale-turn-warning') {
          setSessionMeta(prev => clearRuntimeStatusMeta(prev))
        }
        // On restart, sys-init message arrives again - reset messages
        // But skip reset if history will be loaded (resume flow)
        if (message.id === `sys-init-${sessionId}`) {
          host.debug.log(`${tag} sys-init historyLoaded=${historyLoadedRef.current}`)
          if (!historyLoadedRef.current) {
            setMessages([message])
            // Clear archive on fresh session start
            resetArchivePage()
            setLoadedArchive([])
            archivedCountRef.current = 0
            loadedFromArchiveRef.current = 0
            archivedIdsRef.current = new Set()
            seenMessageIds.clear()
            setHasMoreArchived(false)
            serializeArchiveWrite(() => host.claude.clearArchive(sessionId)).catch(() => {})
          }
          setStreamingText('')
          setStreamingThinking('')
          setIsStreaming(false)
          // Restore persisted metadata instead of resetting to null (preserves status line on resume)
          const savedTerminal = workspaceStore.getState().terminals.find(t => t.id === sessionId)
          if (savedTerminal?.sessionMeta) {
            setSessionMeta({
              ...savedTerminal.sessionMeta,
              model: savedTerminal.model,
              sdkSessionId: savedTerminal.sdkSessionId,
            })
          } else {
            setSessionMeta(null)
          }
          return
        }
        // A live user echo means the host accepted a new Codex turn. This also
        // repairs running state against older remote hosts whose status metadata
        // predates the additive `isStreaming` field.
        if (isCodexSession && message.role === 'user' && message.kind !== 'steer') setIsStreaming(true)
        // Route subagent messages to separate bucket
        if (message.parentToolUseId) {
          const bucket = subagentMessagesRef.current.get(message.parentToolUseId) || []
          if (!bucket.some(m => m.id === message.id)) {
            bucket.push(message)
            subagentMessagesRef.current.set(message.parentToolUseId, bucket)
            if (taskModal?.taskId === message.parentToolUseId) setTaskModalTick(t => t + 1)
          }
          subagentStreams.delete(message.parentToolUseId)
          return
        }
        // Deduplicate by id; for user messages also dedup by content+timestamp proximity
        // (the sender already adds the message locally, backend broadcasts it for other windows)
        if (message.role === 'user' && message.kind !== 'steer' && !currentTurnMsgIdRef.current) {
          currentTurnMsgIdRef.current = message.id
        }
        const prevThinking = streamingThinkingStore.peek()
        const finalMsg = (!message.thinking && prevThinking && message.role === 'assistant')
          ? { ...message, thinking: prevThinking }
          : message
        setMessages(prev => {
          const interruptedContinuation = finalMsg.role === 'user'
            ? extractInterruptedContinuation(finalMsg.content)
            : null
          const nextPrev = interruptedContinuation
            ? prev.filter(m => !(
              !isToolCall(m) &&
              (m as ClaudeMessage).role === 'user' &&
              (m as ClaudeMessage).content === interruptedContinuation &&
              Math.abs((m as ClaudeMessage).timestamp - finalMsg.timestamp) < 10000
            ))
            : prev
          const existingMessageIndex = nextPrev.findIndex(m => m.id === finalMsg.id)
          if (existingMessageIndex >= 0) {
            if (finalMsg.kind === 'stale-turn-warning') {
              const copy = [...nextPrev]
              copy[existingMessageIndex] = finalMsg
              return copy
            }
            // The host echoes a user message back under the client's own id
            // (emitUserEcho reuses clientMessageId), so this branch — not the
            // content match below — is what a remote send actually lands in.
            // Returning early here left the optimistic message ghosted until
            // the send RPC resolved, and that resolves when the *turn* ends,
            // not when the prompt is taken: the message the agent was visibly
            // answering stayed greyed out for the whole turn.
            const existing = nextPrev[existingMessageIndex]
            if (!isToolCall(existing) && (existing as ClaudeMessage).status) {
              const copy = [...nextPrev]
              copy[existingMessageIndex] = { ...(existing as ClaudeMessage), status: undefined }
              return copy
            }
            return nextPrev
          }
          // Dedup user messages: a matching local user message within 5s is the
          // optimistic echo. When the host echoes the message back (proof it was
          // received) solidify it by clearing its 'sending'/'failed' status,
          // instead of appending a duplicate. A plain skip (no status) preserves
          // the original local/multi-window behavior.
          if (finalMsg.role === 'user' && finalMsg.kind !== 'steer') {
            const dupIdx = nextPrev.findIndex(m =>
              !isToolCall(m) && (m as ClaudeMessage).role === 'user' &&
              (m as ClaudeMessage).content === finalMsg.content &&
              Math.abs((m as ClaudeMessage).timestamp - finalMsg.timestamp) < 5000
            )
            if (dupIdx >= 0) {
              const dup = nextPrev[dupIdx] as ClaudeMessage
              if (dup.status) {
                const copy = [...nextPrev]
                copy[dupIdx] = { ...dup, status: undefined }
                return copy
              }
              return nextPrev
            }
          }
          if (finalMsg.role === 'assistant' && finalMsg.content.trim()) {
            const last = nextPrev[nextPrev.length - 1]
            if (last && !isToolCall(last) && (last as ClaudeMessage).role === 'assistant') {
              const lastMsg = last as ClaudeMessage
              const merged: ClaudeMessage = {
                ...lastMsg,
                content: [lastMsg.content.trimEnd(), finalMsg.content.trimStart()].filter(Boolean).join('\n\n'),
                thinking: [lastMsg.thinking, finalMsg.thinking].filter(Boolean).join('\n\n') || undefined,
                timestamp: finalMsg.timestamp,
              }
              return [...nextPrev.slice(0, -1), merged]
            }
          }
          if (alreadySeen) return nextPrev
          return [...nextPrev, finalMsg]
        })
        if (message.kind !== 'steer') {
          streamingThinkingStore.reset('')
          streamingTextStore.reset('')
        }
      }),

      api.onToolUse((sid: string, tool: unknown) => {
        if (sid !== sessionId) return
        noteAgentEvent()
        workspaceStore.updateTerminalActivity(sessionId)
        setSessionMeta(prev => clearRuntimeStatusMeta(prev))
        const normalizedTool = normalizeMessageItem(tool)
        if (!normalizedTool || !isToolCall(normalizedTool)) {
          host.debug.log('[CodexAgentPanel] ignored malformed tool-use payload')
          return
        }
        const toolCall = normalizedTool
        if (host.debug.isDebugMode === true) {
          host.debug.log(`[renderer] onToolUse name=${toolCall.toolName} id=${toolCall.id?.slice(0, 12)} status=${toolCall.status} parentToolUseId=${toolCall.parentToolUseId || 'none'}`)
        }
        // Route subagent tool calls to separate bucket
        if (toolCall.parentToolUseId) {
          const bucket = subagentMessagesRef.current.get(toolCall.parentToolUseId) || []
          if (!bucket.some(m => 'toolName' in m && m.id === toolCall.id)) {
            bucket.push(toolCall)
            subagentMessagesRef.current.set(toolCall.parentToolUseId, bucket)
            if (taskModal?.taskId === toolCall.parentToolUseId) setTaskModalTick(t => t + 1)
          }
          return
        }
        // Track plan file path: show bar only after ExitPlanMode (plan is written);
        // EnterPlanMode means we're entering plan mode (writing a new plan) — hide the bar.
        if (toolCall.toolName === 'EnterPlanMode') {
          setActivePlanFile(null)
          setPlanFileShownAt(null)
        } else if (toolCall.toolName === 'ExitPlanMode' && toolCall.input.planFilePath) {
          setActivePlanFile(String(toolCall.input.planFilePath))
          setPlanFileTrigger(n => n + 1)
          setPlanFileShownAt(Date.now())
          dismissedPlanFileRef.current = null
        }
        // Use flushSync for Agent/Task tools to ensure the active tasks bar renders immediately
        const isAgentTool = toolCall.toolName === 'Agent' || toolCall.toolName === 'Task'
        const doUpdate = () => setMessages(prev => {
          if (prev.some(m => 'toolName' in m && m.id === toolCall.id)) return prev
          return [...prev, toolCall]
        })
        if (isAgentTool) { flushSync(doUpdate) } else { doUpdate() }
      }),

      api.onToolResult((sid: string, result: unknown) => {
        if (sid !== sessionId) return
        noteAgentEvent()
        workspaceStore.updateTerminalActivity(sessionId)
        const { id, ...updates } = result as { id: string; status: string; result?: string; description?: string; completedAt?: number }
        // Terminal status: stamp the finish time so the row can show elapsed.
        if (updates.status && updates.status !== 'running') updates.completedAt = Date.now()
        if (host.debug.isDebugMode === true) {
          host.debug.log(`[renderer] onToolResult id=${id?.slice(0, 24)} status=${updates.status || 'unknown'} hasResult=${updates.result ? 'yes' : 'no'}`)
        }
        if (host.debug.isDebugMode === true && (updates as { description?: string }).description) {
          host.debug.log(`[renderer] onToolResult description update id=${id} desc=${(updates as { description?: string }).description}`)
        }
        // Check if tool exists in any subagent bucket
        let foundInSubagent = false
        for (const [parentId, bucket] of subagentMessagesRef.current.entries()) {
          const idx = bucket.findIndex(m => 'toolName' in m && m.id === id)
          if (idx !== -1) {
            bucket[idx] = { ...bucket[idx], ...updates } as ClaudeToolCall
            foundInSubagent = true
            if (taskModal?.taskId === parentId) setTaskModalTick(t => t + 1)
            break
          }
        }
        if (foundInSubagent) return
        // Check if this is an Agent/Task status change (needs immediate render for active tasks bar)
        const isAgentStatusChange = updates.status && updates.status !== 'running'
        const doResultUpdate = () => setMessages(prev => prev.map(m => {
          if ('toolName' in m && m.id === id) {
            // When a Task tool completes, clear its subagent streaming state
            if (m.toolName === 'Task' || m.toolName === 'Agent') {
              subagentStreams.delete(id)
            }
            return { ...m, ...updates } as ClaudeToolCall
          }
          return m
        }))
        if (isAgentStatusChange) { flushSync(doResultUpdate) } else { doResultUpdate() }
      }),

      api.onTurnEnd((sid: string, payload) => {
        if (sid !== sessionId) return
        const reason = payload?.reason
        if (reason === 'aborted' || reason === 'error' || reason === 'interrupted') markInterruptedTurn()
        setIsStreaming(false)
        setIsInterrupted(false)
        setSessionMeta(prev => clearRuntimeStatusMeta(prev))
        setStreamingText('')
        setStreamingThinking('')
        if (reason === 'aborted' || reason === 'error') {
          setPendingPermission(null)
          setPendingQuestion(null)
          setMessages(prev => prev.map(m => {
            if ('toolName' in m && (m as ClaudeToolCall).status === 'running') {
              return { ...m, status: 'error', denied: true } as ClaudeToolCall
            }
            return m
          }))
        }
        const ac = autoContinueRef.current
        if (!ac.enabled || persistentPending.current) return
        // `/ac` continues successful/recoverable turns. `/sac` is deliberately
        // narrower and only retries the known cybersecurity-flag response.
        if (!shouldAutoContinueForTrigger(ac.trigger, payload)) return
        const turnEndKey = autoContinueTurnEndKey(payload, currentTurnMsgIdRef.current)
        if (autoContinueHandledTurnKeysRef.current.has(turnEndKey)) return
        autoContinueHandledTurnKeysRef.current.add(turnEndKey)
        if (autoContinueHandledTurnKeysRef.current.size > 64) {
          const first = autoContinueHandledTurnKeysRef.current.values().next().value
          if (first !== undefined) autoContinueHandledTurnKeysRef.current.delete(first)
        }
        if (ac.used >= ac.max) {
          autoContinueRef.current = { ...ac, enabled: false }
          return
        }
        if (autoContinueTimerRef.current !== null) return
        const nextUsed = ac.used + 1
        ac.used = nextUsed
        const acPrompt = ac.prompt
        const acMsgId = `sys-ac-${Date.now()}`
        setMessages(prev => [...prev, {
          id: acMsgId, sessionId, role: 'system' as const,
          kind: 'auto-continue',
          autoContinue: { used: nextUsed, max: ac.max, prompt: acPrompt, trigger: ac.trigger },
          content: `${ac.trigger === 'cybersecurity-flag' ? 'Cybersecurity retry' : 'Auto-continue'} ${nextUsed}/${ac.max} · prompt: ${acPrompt}`,
          timestamp: Date.now(),
        }])
        setIsStreaming(true)
        autoContinueTimerRef.current = window.setTimeout(() => {
          autoContinueTimerRef.current = null
          const latest = autoContinueRef.current
          if (!latest.enabled || latest.used !== nextUsed) return
          currentTurnMsgIdRef.current = acMsgId
          void sendClaudeMessage(acPrompt)
        }, 150)
      }),

      api.onResult((sid: string, resultData: unknown) => {
        if (sid !== sessionId) return
        setIsStreaming(false)
        setIsInterrupted(false)
        setSessionMeta(prev => clearRuntimeStatusMeta(prev))
        setStreamingText('')
        setStreamingThinking('')
        // Refresh usage after agent activity (usage likely changed)
        workspaceStore.refreshUsageNow()
        // Show result text only for slash commands that don't produce assistant messages
        const rd = resultData as { result?: string; subtype?: string } | undefined
        if (rd?.result && rd.subtype === 'success') {
          setMessages(prev => {
            // Skip only when this turn already produced the same assistant
            // text via onMessage. Repeated legitimate replies like
            // "ping" -> "pong" must still append one result per turn.
            const resultText = rd.result!
            const currentTurnIdx = currentTurnMsgIdRef.current
              ? prev.findIndex(m => m.id === currentTurnMsgIdRef.current)
              : -1
            const candidates = currentTurnIdx >= 0
              ? prev.slice(currentTurnIdx + 1)
              : prev.filter(m => 'timestamp' in m && Date.now() - (m as ClaudeMessage).timestamp < 3000)
            const alreadyShown = candidates.some(m =>
              'role' in m && m.role === 'assistant' && typeof m.content === 'string' &&
              (m.content === resultText || m.content.includes(resultText) || resultText.includes(m.content))
            )
            if (alreadyShown) return prev
            return [...prev, {
              id: `result-${Date.now()}`,
              sessionId,
              role: 'assistant' as const,
              content: resultText,
              timestamp: Date.now(),
            }]
          })
        }
      }),

      api.onError((sid: string, error: string) => {
        if (sid !== sessionId) return
        setMessages(prev => [...prev, {
          id: `err-${Date.now()}`,
          sessionId: sid,
          role: 'system' as const,
          content: `Error: ${error}`,
          timestamp: Date.now(),
        }])
        setIsStreaming(false)
        setIsInterrupted(false)
        setSessionMeta(prev => clearRuntimeStatusMeta(prev))
      }),

      api.onStream((sid: string, data: unknown) => {
        if (sid !== sessionId) return
        setIsStreaming(true)
        const d = data as { text?: string; thinking?: string; parentToolUseId?: string }
        // Extended-thinking heartbeats arrive as empty-content stream events
        // every ~1-1.5s even when the model is producing nothing visible for
        // minutes at a stretch. Only count real text/thinking content as
        // "activity" so the quiet-turn timer
        // can actually detect a long silent-thinking stretch instead of being
        // reset by heartbeat noise.
        if (d.text || d.thinking) noteAgentEvent()
        workspaceStore.updateTerminalActivity(sessionId)
        setSessionMeta(prev => clearRuntimeStatusMeta(prev))
        if (d.parentToolUseId) {
          subagentStreams.append(d.parentToolUseId, d)
        } else {
          if (d.text) streamingTextStore.append(d.text)
          if (d.thinking) streamingThinkingStore.append(d.thinking)
        }
      }),

      api.onStatus((sid: string, meta: unknown) => {
        if (sid !== sessionId) return
        noteAgentEvent()
        if (host.debug.isDebugMode === true) {
          host.debug.log(`${tag} onStatus sdkSessionId=${((meta as unknown as SessionMeta).sdkSessionId || '').slice(0, 8)}`)
        }
        const m = meta as unknown as SessionMeta
        if (m.runtimeStatus === 'reloading') clearPendingAutoContinue()
        if (m.persistent) disableAutoContinue()
        if (typeof m.isStreaming === 'boolean') {
          setIsStreaming(m.isStreaming)
        } else if (m.runtimeStatus) {
          // Compatibility with older hosts: runtimeStatus is only populated
          // while a turn is starting, queued, compacting, or waiting on the API.
          setIsStreaming(true)
        }
        setSessionMeta(m)
        adoptHostSessionMeta(m)
        // Track cache efficiency history (only push when values change)
        if (m.inputTokens > 0 && m.cacheReadTokens !== undefined) {
          const hist = cacheHistoryRef.current
          const lastEntry = hist[hist.length - 1]
          const hasModelUsage = m.modelUsage && Object.keys(m.modelUsage).length > 0
          const isResult = !!hasModelUsage
          if (!lastEntry || lastEntry.cacheRead !== m.cacheReadTokens || lastEntry.totalInput !== m.inputTokens || (isResult !== lastEntry.isResult)) {
            const pct = Math.round((m.cacheReadTokens / m.inputTokens) * 100)
            const entry = { pct, cacheRead: m.cacheReadTokens, cacheCreate: m.cacheCreationTokens || 0, totalInput: m.inputTokens, contextSize: m.contextTokens || 0, callCacheRead: m.callCacheRead || 0, callCacheWrite: m.callCacheWrite || 0, calls: isResult ? (m.lastQueryCalls || 0) : 1, isResult, modelUsage: m.modelUsage ? { ...m.modelUsage } : undefined, model: m.model, outputTokens: m.outputTokens || 0, cacheWrite5mTokens: m.cacheWrite5mTokens, cacheWrite1hTokens: m.cacheWrite1hTokens, timestamp: Date.now(), messageCount: messageCountRef.current, turnStartMsgId: currentTurnMsgIdRef.current, apiTotalCost: m.totalCost || 0, firstTokenMs: m.lastTurnFirstTokenMs, durationMs: m.lastTurnDurationMs }
            hist.push(entry)
            // Update last result ref for cache expiry warning
            if (isResult) {
              lastResultRef.current = { timestamp: Date.now(), totalInput: m.inputTokens }
            }
            // Trim: keep max 20 non-result entries; result entries are extra
            while (hist.filter(h => !h.isResult).length > 20) {
              const idx = hist.findIndex(h => !h.isResult)
              if (idx >= 0) hist.splice(idx, 1); else break
            }
          }
        }
        if (m.model) {
          setCurrentModel(prev => isCodexSession ? m.model! : (prev || m.model!))
          if (isCodexSession) {
            workspaceStore.updateTerminalModel(sessionId, m.model)
          }
        }
        // Persist session metadata for status line restoration on next app launch.
        // Skip Codex token counters because they are cumulative across a resumed thread.
        if (!isCodexSession && (m.contextWindow > 0 || m.totalCost > 0 || m.inputTokens > 0)) {
          workspaceStore.setTerminalSessionMeta(sessionId, {
            totalCost: m.totalCost,
            inputTokens: m.inputTokens,
            outputTokens: m.outputTokens,
            durationMs: m.durationMs,
            numTurns: m.numTurns,
            contextWindow: m.contextWindow,
          })
        }
        // Sync UI with backend's current permission mode
        if (m.permissionMode) {
          setPermissionMode(m.permissionMode)
        }
        // Persist SDK session ID per-terminal so /resume and auto-resume can find it
        if (m.sdkSessionId) {
          setHasSdkSession(true)
          workspaceStore.setTerminalSdkSessionId(sessionId, m.sdkSessionId)
        } else if (isCodexSession && Object.prototype.hasOwnProperty.call(m, 'sdkSessionId')) {
          setHasSdkSession(false)
          workspaceStore.setTerminalSdkSessionId(sessionId, undefined)
        }
      }),

      api.onPermissionRequest((sid: string, data: unknown) => {
        if (sid !== sessionId) return
        setPendingPermission(data as PendingPermission)
        setPermissionFocus(0)
        setPermissionCustomText('')
      }),

      api.onAskUser((sid: string, data: unknown) => {
        if (sid !== sessionId) return
        setPendingQuestion(normalizePendingAskUser(data) as PendingAskUser)
        setAskAnswers({})
        setAskOtherText({})
      }),

      api.onAskUserResolved((sid: string, toolUseId: string) => {
        if (sid !== sessionId) return
        // Scope the dismiss to the matching toolUseId so an idempotent
        // re-broadcast (from a second window answering an already-resolved
        // question) can't close a newer prompt that has since opened.
        setPendingQuestion(prev => {
          if (!prev) return null
          if (toolUseId && prev.toolUseId && prev.toolUseId !== toolUseId) return prev
          return null
        })
      }),

      api.onPermissionResolved((sid: string, toolUseId: string) => {
        if (sid !== sessionId) return
        setPendingPermission(prev => {
          if (!prev) return null
          if (toolUseId && prev.toolUseId && prev.toolUseId !== toolUseId) return prev
          return null
        })
      }),

      api.onSessionReset((sid: string) => {
        if (sid !== sessionId) return
        historyItemsReceivedRef.current = false
        resetSubagentState()
        setMessages([])
        resetArchivePage()
        setLoadedArchive([])
        autoLoadedArchiveSessionRef.current = null
        archivedCountRef.current = 0
        loadedFromArchiveRef.current = 0
        archivedIdsRef.current = new Set()
        seenMessageIds.clear()
        setHasMoreArchived(false)
        setStreamingText('')
        setStreamingThinking('')
        setPendingPermission(null)
        setPendingQuestion(null)
        setAskAnswers({})
        setAskOtherText({})
        setSessionMeta(null)
        setHasSdkSession(false)
        // Do not clear worktreeInfo - resetSession preserves the worktree
        // and startSession re-emits claude:worktree-info before this event fires.
        setActivePlanFile(null)
        dismissedPlanFileRef.current = null
        workspaceStore.setTerminalSdkSessionId(sessionId, undefined)
      }),

      api.onResumeLoading((sid: string, loading: boolean) => {
        if (sid !== sessionId) return
        setIsResumingHistory(loading)
      }),

      api.onHistory((sid: string, items: unknown[]) => {
        if (sid !== sessionId) return
        if (isRemoteHistoryGap(items) || (!items.length && (messageCountRef.current > 0 ||
          archivedCountRef.current > 0 || remoteHistoryKey.current))) {
          setIsResumingHistory(false)
          setHistoryError(true)
          return
        }
        const page = remoteHistoryCursor(items)
        if (page) adoptRemotePage(page)
        archiveDlog(`${tag} onHistory items=${(items as unknown[]).length} pendingPromptSent=${pendingPromptSentRef.current}`)
        historyItemsReceivedRef.current = true
        historyLoadedRef.current = true
        setIsResumingHistory(false)
        // Partition history items: main timeline vs subagent buckets
        const mainItems: MessageItem[] = []
        const subagentBuckets = new Map<string, MessageItem[]>()
        for (const item of normalizeMessageItems(items)) {
          const parentId = (item as { parentToolUseId?: string }).parentToolUseId
          if (parentId) {
            const bucket = subagentBuckets.get(parentId) || []
            bucket.push(item)
            subagentBuckets.set(parentId, bucket)
          } else {
            mainItems.push(item)
          }
        }
        subagentMessagesRef.current.replace(subagentBuckets)
        // Restore activePlanFile from history: only show bar if last plan tool is
        // ExitPlanMode and it fired within the 10-minute badge window.
        for (let i = mainItems.length - 1; i >= 0; i--) {
          const it = mainItems[i]
          if ('toolName' in it && (it.toolName === 'EnterPlanMode' || it.toolName === 'ExitPlanMode')) {
            if (it.toolName === 'ExitPlanMode' && it.input?.planFilePath) {
              const pf = String(it.input.planFilePath)
              const shownAt = typeof it.timestamp === 'number' ? it.timestamp : Date.now()
              if (dismissedPlanFileRef.current !== pf && Date.now() - shownAt < PLAN_BADGE_TTL_MS) {
                setActivePlanFile(pf)
                setPlanFileShownAt(shownAt)
              }
            }
            break
          }
        }
        const historyItems = dedupeMessagesById(mainItems)
        previews.seedHistory(sessionId, historyItems)
        const archiveHistoryItems = transcriptArchivePrefix(historyItems)
        const liveHistoryItems = historyItems.slice(archiveHistoryItems.length)
        if (page) {
          seenMessageIds.clear()
        } else if (historyItems.length > 0) {
          resetArchivePage()
          const revision = archiveRevisionRef.current
          setLoadedArchive([])
          archivedCountRef.current = 0
          loadedFromArchiveRef.current = 0
          setHasMoreArchived(false)
          archivedIdsRef.current = new Set()
          seenMessageIds.clear()
          archivingRef.current = true
          serializeArchiveWrite(async () => {
            if (!await host.claude.clearArchive(sessionId)) return false
            if (revision !== archiveRevisionRef.current) return false
            return persistTranscriptArchive(archiveHistoryItems, batch => revision === archiveRevisionRef.current
              ? host.claude.archiveMessages(sessionId, batch) : Promise.resolve(false))
          })
            .then(ok => {
              if (revision !== archiveRevisionRef.current) return
              archivingRef.current = false
              if (ok) {
                for (const item of archiveHistoryItems) archivedIdsRef.current.add(item.id)
                archivedCountRef.current = archiveHistoryItems.length
                setHasMoreArchived(archiveHistoryItems.length > 0)
                setMessages(prev => [...prev])
              } else {
                // Keep the only available copies if persistence was rejected.
                setMessages(prev => dedupeMessagesById([...archiveHistoryItems, ...prev]))
                host.debug.log('[CodexAgentPanel] history archive failed; restored messages in memory')
              }
            })
            .catch(err => {
              if (revision !== archiveRevisionRef.current) return
              archivingRef.current = false
              setMessages(prev => dedupeMessagesById([...archiveHistoryItems, ...prev]))
              host.debug.log('[CodexAgentPanel] history archive failed:', String(err))
            })
        }
        for (const item of historyItems) seenMessageIds.add(item.id)
        setStreamingText('')
        setStreamingThinking('')

        // Auto-send pending prompt from fork AFTER history is loaded
        const t = workspaceStore.getState().terminals.find(t => t.id === sessionId)
        if (!pendingPromptSentRef.current && (t?.pendingPrompt || t?.pendingImages?.length)) {
          pendingPromptSentRef.current = true
          const prompt = t.pendingPrompt || ''
          const images = t.pendingImages
          workspaceStore.setTerminalPendingPrompt(sessionId, '')
          host.debug.log(`${tag} onHistory AUTO-SENDING pending prompt: "${prompt}" images=${images?.length ?? 0}`)
          // Set history + user message together so it doesn't get overwritten
          setMessages([...liveHistoryItems, {
            id: `user-fork-${Date.now()}`,
            sessionId,
            role: 'user' as const,
            content: prompt,
            timestamp: Date.now(),
          }])
          scrollToBottomAfterRender()
          setIsStreaming(true)
          void sendClaudeMessage(prompt, images)
        } else {
          archiveDlog(`${tag} onHistory setting messages (history only, no pending prompt)`)
          setMessages(liveHistoryItems)
          scrollToBottomAfterRender()
        }
      }),

      api.onModeChange((sid: string, mode: string) => {
        if (sid !== sessionId) return
        setPermissionMode(mode)
      }),

      api.onPromptSuggestion((sid: string, suggestion: string) => {
        if (sid !== sessionId) return
        setPromptSuggestion(suggestion)
      }),

      api.onWorktreeInfo((sid: string, info: { branchName: string; worktreePath: string; sourceBranch: string; gitRoot?: string } | null) => {
        if (sid !== sessionId) return
        setWorktreeInfo(info)
        // Persist to terminal state for workspace save/load
        workspaceStore.setTerminalWorktreeInfo(sessionId, info?.worktreePath, info?.branchName)
      }),

      api.onRateLimit((sid: string, info: { rateLimitType: string; resetsAt: number; utilization: number | null; isUsingOverage: boolean }) => {
        if (sid !== sessionId) return
        setRateLimits(prev => ({ ...prev, [info.rateLimitType]: { resetsAt: info.resetsAt, utilization: info.utilization, isUsingOverage: info.isUsingOverage } }))
      }),
    ]

    return () => {
      host.debug.log(`${tag} unsubscribing IPC events`)
      unsubs.forEach(unsub => unsub())
    }
  }, [sessionId, isCodexSession, archiveDlog, resetSubagentState])

  // Stable per session so a retry replaces the notice rather than stacking one.
  const remoteDisconnectNoticeId = `sys-remote-disconnected-${sessionId}`

  // An approval request is announced once via claude:permission-request and
  // never repeated, but the turn stays blocked until someone answers. A panel
  // that was not subscribed at that instant — not mounted yet on this launch,
  // evicted by the terminal mount LRU, or a remote client whose tunnel was
  // down — therefore has no way to learn it owes the agent an answer.
  //
  // Adopt-only, never clear: an approval the host already resolved cannot be
  // told apart here from one that just arrived, and a stale card heals itself
  // on the first click (resolvePermission re-broadcasts the dismiss).
  const adoptHostPendingPrompts = useCallback((state: ClaudeSessionState | null | undefined) => {
    const permission = state?.pendingPermission as PendingPermission | null | undefined
    if (!permission?.toolUseId) return
    setPendingPermission(prev => {
      if (prev?.toolUseId === permission.toolUseId) return prev
      setPermissionFocus(0)
      setPermissionCustomText('')
      return permission
    })
  }, [])

  const previousRemoteConnectedRef = useRef(isRemoteConnected)
  useEffect(() => {
    const wasConnected = previousRemoteConnectedRef.current
    previousRemoteConnectedRef.current = isRemoteConnected
    if (wasConnected && !isRemoteConnected) {
      clearStartedSessionTracking(sessionId)
      host.debug.log(`[Codex:${sessionId.slice(0, 8)}] remote disconnected; cleared cached session startup state`)
      return
    }
    // The disconnect notice tells the user to resend once the connection is
    // back, and then nothing ever told them it was — the app re-dials within
    // half a minute while that row sits there unchanged, so a working link
    // still reads as broken. Answer the notice in place.
    if (!wasConnected && isRemoteConnected) {
      setMessages(prev => prev.map(m => (!isToolCall(m) && m.id === remoteDisconnectNoticeId)
        ? { ...m, content: 'Remote connection restored — your message is still in the input box, ready to resend.', timestamp: Date.now() }
        : m))
      // Anything the host asked while the link was down never reached us, and
      // it will not be repeated. Ask what it is still blocked on.
      void host.claude.getSessionState(sessionId)
        .then(state => adoptHostPendingPrompts(state as unknown as ClaudeSessionState))
        .catch(() => { /* the poll re-dials; a later reconnect tries again */ })
    }
  }, [isRemoteConnected, sessionId, remoteDisconnectNoticeId, adoptHostPendingPrompts])

  // Start session on mount (guarded against StrictMode double-mount)
  // If a saved sdkSessionId exists (from a previous /resume), auto-resume that session
  useEffect(() => {
    const stag = `[Codex:${sessionId.slice(0, 8)}]`
    const dlog = (...args: unknown[]) => host.debug.log(...args)
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const retryBackoff = createBackoff()
    cancelStartedSessionCleanup(sessionId)
    dlog(`${stag} mount effect: inSet=${startedSessions.has(sessionId)} promise=${startedSessionPromises.has(sessionId)}`)
    const initialize = async () => {
      try {
        await ensureSessionStarted()
        retryBackoff.reset()
        if (cancelled) return
        setMessages(prev => prev.filter(m => m.id !== `sys-resume-failed-${sessionId}`))
        const revision = archiveRevisionRef.current
        const existingState = await host.claude.getSessionState(sessionId)
        if (cancelled || revision !== archiveRevisionRef.current) return
        const page = remoteHistoryCursor(existingState?.messages)
        if (isRemoteConnected && !page && !historyItemsReceivedRef.current && !loadedFromArchiveRef.current) {
          loadInitialArchivedMessages('legacy-remote')
        }
        if (!existingState) return
        if (isRemoteHistoryGap(existingState.messages)) {
          setHistoryError(true)
          setIsResumingHistory(false)
          return
        }
        if (page) adoptRemotePage(page)
        const existingMessages = normalizeMessageItems(existingState.messages)
        previews.seedHistory(sessionId, existingMessages)
        historyLoadedRef.current = true
        setIsResumingHistory(false)
        const terminalState = workspaceStore.getState().terminals.find(t => t.id === sessionId)
        let sentPendingPrompt = false
        if (!pendingPromptSentRef.current && (terminalState?.pendingPrompt || terminalState?.pendingImages?.length)) {
          sentPendingPrompt = true
          pendingPromptSentRef.current = true
          const prompt = terminalState.pendingPrompt || ''
          const images = terminalState.pendingImages
          workspaceStore.setTerminalPendingPrompt(sessionId, '')
          dlog(`${stag} mount state AUTO-SENDING pending prompt: "${prompt}" images=${images?.length ?? 0}`)
          setMessages([...existingMessages, {
            id: `user-pending-${Date.now()}`,
            sessionId,
            role: 'user' as const,
            content: prompt,
            timestamp: Date.now(),
          }])
          scrollToBottomAfterRender()
          setIsStreaming(true)
          void sendClaudeMessage(prompt, images)
        } else if (existingMessages.length > 0) {
          for (const item of existingMessages) seenMessageIds.add(item.id)
          setMessages(dedupeMessagesById(existingMessages))
        } else if (
          messageCountRef.current === 0 &&
          !historyItemsReceivedRef.current &&
          archivedCountRef.current === 0 &&
          loadedFromArchiveRef.current === 0
        ) {
          setMessages([])
        } else if (host.debug.isDebugMode === true) {
          dlog(`${stag} skip empty getSessionState messages; preserving rendered history/archive count=${messageCountRef.current}/${archivedCountRef.current}`)
        }
        // Only when the host actually reported it. These three describe one
        // thing — the turn in flight — so a payload that does not know one does
        // not know any, and coercing a missing isStreaming to false silences a
        // host that is mid-turn. Remote pairs versions independently, so this
        // also has to hold against an older host whose session-state probe
        // answers from a snapshot that carries none of these fields.
        if (!sentPendingPrompt && typeof existingState.isStreaming === 'boolean') {
          setIsStreaming(existingState.isStreaming)
          setStreamingText(existingState.streamingText || '')
          setStreamingThinking(existingState.streamingThinking || '')
        }
        adoptHostPendingPrompts(existingState as unknown as ClaudeSessionState)
        const meta = await host.claude.getSessionMeta(sessionId).catch(() => null)
        if (cancelled || !meta) return
        setSessionMeta(meta as unknown as SessionMeta)
        adoptHostSessionMeta(meta as unknown as SessionMeta)
        if ((meta as unknown as SessionMeta).model) {
          const nextModel = (meta as unknown as SessionMeta).model!
          setCurrentModel(prev => isCodexSession ? nextModel : (prev || nextModel))
          if (isCodexSession) {
            workspaceStore.updateTerminalModel(sessionId, nextModel)
          }
        }
        if (!(meta as unknown as SessionMeta).sdkSessionId) {
          setHasSdkSession(false)
        }
        if (!isTauri() || !isCodexSession) {
          return
        }
        dlog(`${stag} HYDRATED existing state; binding Tauri Codex runtime`)
      } catch (err: unknown) {
        if (!cancelled) {
          setIsResumingHistory(false)
          const message = formatUnknownError(err)
          if (isAgentSessionCollision(message)) {
            const replacementId = workspaceStore.repairTerminalIdentityCollision(sessionId)
            dlog(`${stag} repaired duplicate profile session identity replacement=${replacementId?.slice(0, 8) || 'failed'} detail=${message}`)
            return
          }
          dlog(`${stag} mount effect init failed: ${formatError(err, { sessionId })}`)
          if (isOversizedResponse(err)) {
            if (!messageCountRef.current && !loadedFromArchiveRef.current) loadInitialArchivedMessages('oversized-remote')
            setHistoryError(true)
            return
          }
          setMessages(prev => [...prev.filter(m => m.id !== `sys-resume-failed-${sessionId}`), {
            id: `sys-resume-failed-${sessionId}`, sessionId, role: 'system' as const,
            content: t('claude.sessionResumeFailed', { message }), timestamp: Date.now(),
          }])
          retryTimer = setTimeout(() => { void initialize() }, retryBackoff.next())
        }
      }
    }
    void initialize()
    return () => {
      clearTimeout(retryTimer)
      cancelled = true
      scheduleStartedSessionCleanup(sessionId)
    }
  }, [sessionId, cwd, isCodexSession, codexSandboxMode, codexApprovalPolicy, isRemoteConnected])

  // Refresh session metadata when panel becomes active (fixes stale display after window switch)
  const refreshActiveSessionMeta = useCallback(() => {
    host.claude.getSessionMeta(sessionId).then(meta => {
      if (meta) {
        const nextMeta = meta as unknown as SessionMeta
        setSessionMeta(previous => JSON.stringify(previous) === JSON.stringify(nextMeta) ? previous : nextMeta)
        adoptHostSessionMeta(nextMeta)
        if (nextMeta.model) {
          const nextModel = nextMeta.model
          setCurrentModel(prev => isCodexSession ? nextModel : (prev || nextModel))
          if (isCodexSession) {
            workspaceStore.updateTerminalModel(sessionId, nextModel)
          }
        }
      }
    }).catch(() => {})
  }, [sessionId, isCodexSession])
  usePanelActiveEffect(activation, refreshActiveSessionMeta)

  const ensureSessionStarted = useCallback(async () => {
    const existingStart = startedSessionPromises.get(sessionId)
    if (existingStart) {
      await existingStart
      return
    }

    const startPromise = (async () => {
      const stag = `[Codex:${sessionId.slice(0, 8)}]`
      const dlog = (...args: unknown[]) => host.debug.log(...args)
      await waitForTauriAgentListeners()
      const terminalState = workspaceStore.getState().terminals.find(t => t.id === sessionId)
      const savedSdkSessionId = terminalState?.sdkSessionId
      const savedModel = terminalState?.model
      const apiVersion = apiVersionOfPreset(terminalState?.agentPreset)
      const useWorktree = isWorktreePreset(terminalState?.agentPreset) || !!terminalState?.worktreePath
      const globalSettings = settingsStore.getSettings()
      const effectiveModel = isCodexSession
        ? resolveCodexModel(currentModel || savedModel, globalSettings.defaultCodexModel)
        : (currentModel || savedModel || globalSettings.defaultClaudeModel || '')
      const effectiveEffortMode = isCodexSession
        ? effortLevel
        : (globalSettings.defaultEffort || 'high')
      const effectiveEffort = isCodexSession
        ? effectiveEffortMode
        : (effortLevelForClaudeMode(effectiveEffortMode) || 'high')
      const effectiveUltracode = !isCodexSession && isUltracodeEffortMode(effectiveEffortMode)

      const existingState = await host.claude.probeSession(sessionId).catch(async (error: unknown) => {
        // Legacy hosts ignore probeOnly. A rejected state is not a missing session.
        if (!isOversizedResponse(error)) throw error
        const meta = await host.claude.getSessionMeta(sessionId)
        if (!meta?.sdkSessionId) throw error
        return meta
      })
      if (existingState) {
        dlog(`${stag} ensureSessionStarted: existing session`)
        return
      }

      if (savedSdkSessionId) {
        const owner = workspaceStore.findSdkSessionOwner(savedSdkSessionId, terminalState?.agentPreset, sessionId)
        if (owner) {
          dlog(`${stag} ensureSessionStarted: sdkSessionId already owned by ${owner.id}; focusing existing session and starting fresh here`)
          workspaceStore.setTerminalSdkSessionId(sessionId, undefined)
          workspaceStore.setFocusedTerminal(owner.id)
        } else {
          dlog(`${stag} ensureSessionStarted: resume sdkSessionId=${savedSdkSessionId.slice(0, 8)}`)
          const resumeResult = await host.claude.resumeSession(
            sessionId,
            savedSdkSessionId,
            cwd,
            effectiveModel || savedModel,
            apiVersion,
            useWorktree ? true : undefined,
            terminalState?.worktreePath,
            terminalState?.worktreeBranch,
            terminalState?.agentPreset,
            codexSandboxMode,
            codexApprovalPolicy,
            permissionMode,
            effectiveEffort,
            effectiveUltracode ? true : undefined,
          ) as { stale?: boolean } | null
          if (!resumeResult?.stale) return
          dlog(`${stag} ensureSessionStarted: stale sdkSessionId=${savedSdkSessionId.slice(0, 8)}; starting fresh session`)
          workspaceStore.setTerminalSdkSessionId(sessionId, undefined)
        }
      }

      dlog(`${stag} ensureSessionStarted: startSession`)
      await host.claude.startSession(sessionId, {
        cwd,
        permissionMode,
        model: effectiveModel || undefined,
        effort: effectiveEffort,
        ...(effectiveUltracode ? { ultracode: true } : {}),
        apiVersion,
        agentPreset: terminalState?.agentPreset,
        ...(isCodexSession ? { codexSandboxMode, codexApprovalPolicy } : {}),
        ...(useWorktree ? { useWorktree: true, worktreePath: terminalState?.worktreePath, worktreeBranch: terminalState?.worktreeBranch } : {}),
        ...(globalSettings.autoCompactWindow ? { autoCompactWindow: globalSettings.autoCompactWindow } : {}),
      })
    })().catch((err: unknown) => {
      clearStartedSessionTracking(sessionId)
      throw err
    })

    startedSessions.add(sessionId)
    startedSessionPromises.set(sessionId, startPromise)
    await startPromise
  }, [sessionId, cwd, currentModel, effortLevel, isCodexSession, codexSandboxMode, codexApprovalPolicy, permissionMode])

  const sendClaudeMessage = useCallback(async (
    prompt: string,
    images?: string[],
    autoCompactWindow?: number | null,
    clientMessage?: { id?: string; displayContent?: string; suppressUserEcho?: boolean; audioPaths?: string[] },
  ) => {
    await ensureSessionStarted()
    if (clientMessage?.audioPaths?.length && isRemoteConnected) {
      // Older remote hosts ignore trailing IPC arguments, which would send
      // the prompt without its recording. Check the connected host first.
      const models: ModelInfo[] = await host.claude.getSupportedModels(sessionId)
      if (!models?.some(m => m.value === 'gpt-6.3-astra' && m.inputModalities?.includes('audio'))) {
        throw new Error('Update Better Agent Terminal on the remote host to send native audio.')
      }
    }
    const recoverMissingSession = async (message: string) => {
      host.debug.log(`[Codex:${sessionId.slice(0, 8)}] sendMessage hit no-cwd (runtime restarted) — dropping phantom session, re-establishing, and retrying`)
      await host.claude.stopSession(sessionId).catch((stopErr: unknown) => {
        host.debug.log(`[Codex:${sessionId.slice(0, 8)}] no-cwd phantom cleanup failed: ${formatUnknownError(stopErr)}`)
      })
      clearStartedSessionTracking(sessionId)
      await ensureSessionStarted()
      host.debug.log(`[Codex:${sessionId.slice(0, 8)}] no-cwd recovery ready; retrying original message detail=${message}`)
      return host.claude.sendMessage(sessionId, prompt, images, autoCompactWindow, clientMessage)
    }
    try {
      const result = await host.claude.sendMessage(sessionId, prompt, images, autoCompactWindow, clientMessage)
      const resultError = agentSendResultError(result)
      if (resultError && isMissingSessionCwdError(resultError)) {
        return await recoverMissingSession(resultError)
      }
      return result
    } catch (err: unknown) {
      const message = formatUnknownError(err)
      // "session has no cwd" means the sidecar restarted underneath us: its
      // session map is empty but our module-level started-session tracking is
      // stale, so ensureSessionStarted skipped the (re)start. Clear the stale
      // tracking, re-establish (the resume path keeps the transcript), and
      // retry once with the same clientMessage so the user echo dedupes.
      if (!isMissingSessionCwdError(message)) throw err
      return await recoverMissingSession(message)
    }
  }, [ensureSessionStarted, sessionId, isRemoteConnected])

  // Fetch supported models on demand when model list is opened (no session required)
  useEffect(() => {
    if (showModelList) void refreshCodexBlueModels()
    if (showModelList && availableModels.length === 0) {
      host.claude.getSupportedModels(sessionId).then((models: ModelInfo[]) => {
        if (models && models.length > 0) setAvailableModels(models)
      }).catch(() => {})
    }
  }, [showModelList])  // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch account info and slash commands once session metadata arrives
  // Refresh account info when SettingsPanel switches account in this window.
  // Event is window-local (CustomEvent on window), so a remote window only
  // sees switches from its own SettingsPanel — getAccountInfo is proxied per
  // window's profile, so remote windows refetch from remote, local from local.
  useEffect(() => {
    if (isCodexSession) return
    const handler = () => {
      host.claude.getAccountInfo(sessionId).then(info => {
        if (info) setAccountInfo(info)
      }).catch(() => {})
    }
    window.addEventListener('claude-account-switched', handler)
    return () => window.removeEventListener('claude-account-switched', handler)
  }, [sessionId, isCodexSession])

  useEffect(() => {
    if (!sessionMeta?.sdkSessionId) return
    let cancelled = false
    const cancelRefresh = scheduleAgentMetadataRefresh(() => {
      if (availableModels.length === 0) {
        host.claude.getSupportedModels(sessionId).then((models: ModelInfo[]) => {
          if (cancelled) return
          if (models && models.length > 0) {
            setAvailableModels(models)
          }
        }).catch(() => {})
      }
      if (isCodexSession) {
        host.claude.getSupportedEfforts(sessionId).then((levels: string[]) => {
          if (cancelled) return
          if (levels && levels.length > 0) setAvailableEfforts(levels)
        }).catch(() => {})
        host.claude.getSupportedCodexSandboxModes(sessionId).then((modes: string[]) => {
          if (cancelled) return
          if (modes && modes.length > 0) setAvailableCodexSandboxModes(modes)
        }).catch(() => {})
        host.claude.getSupportedCodexApprovalPolicies(sessionId).then((policies: string[]) => {
          if (cancelled) return
          if (policies && policies.length > 0) setAvailableCodexApprovalPolicies(policies)
        }).catch(() => {})
      }
      if (!isCodexSession) {
        host.claude.getAccountInfo(sessionId).then(info => {
          if (cancelled) return
          if (info) setAccountInfo(info)
        }).catch(() => {})
        host.claude.getSupportedCommands(sessionId).then((cmds: SlashCommandInfo[]) => {
          if (cancelled) return
          if (cmds && cmds.length > 0) {
            setSlashCommands(cmds)
            window.dispatchEvent(new CustomEvent('claude-skills-updated', { detail: { sessionId, commands: cmds } }))
          }
        }).catch(() => {})
        host.claude.getSupportedAgents(sessionId).then((agentList) => {
          if (cancelled) return
          if (agentList && agentList.length > 0) {
            window.dispatchEvent(new CustomEvent('claude-agents-updated', { detail: { sessionId, agents: agentList } }))
          }
        }).catch(() => {})
      }
    })
    return () => {
      cancelled = true
      cancelRefresh()
    }
  }, [sessionId, sessionMeta?.sdkSessionId, availableModels.length, isCodexSession])

  const gitBranch = useAgentGitBranch(activation, cwd, statuslineConfig.some(item => item.id === 'gitBranch' && item.visible))

  // Fetch subagent messages from SDK when task modal opens (for completed tasks with no streamed messages)
  useEffect(() => {
    if (!taskModal) return
    const existing = subagentMessagesRef.current.get(taskModal.taskId)
    if (existing && existing.length > 0) return // already have streamed messages
    const parentTask = allMessages.find(m => isToolCall(m) && m.id === taskModal.taskId) as ClaudeToolCall | undefined
    if (parentTask?.status === 'running') return // still streaming, don't fetch
    subagentMessagesRef.current.load(taskModal.taskId,
      async () => await host.claude.fetchSubagentMessages(sessionId, taskModal.taskId) as MessageItem[],
    ).then(msgs => {
      if (msgs && msgs.length > 0) {
        setTaskModalTick(t => t + 1)
      }
    }).catch(() => {})
  }, [taskModal?.taskId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Cache alarm timer — update every 30s, only show after 1min idle
  usePanelVisibleEffect(activation, useCallback(() => {
    if (!cacheAlarmEnabled) {
      setCacheCountdown(null)
      return
    }
    const tick = () => {
      if (!lastResultRef.current) { setCacheCountdown(null); return }
      const elapsed = Date.now() - lastResultRef.current.timestamp
      if (elapsed < 60_000) { setCacheCountdown(null); return } // hide until 1min idle
      const h1 = 60 * 60 * 1000 - elapsed
      if (h1 <= 0) { setCacheCountdown(null); return }
      const m5 = 5 * 60 * 1000 - elapsed
      setCacheCountdown({ m5: Math.max(0, m5), h1 })
    }
    tick()
    const id = setInterval(tick, 30_000)
    return () => clearInterval(id)
  }, [cacheAlarmEnabled]))

  // Subscribe to global Claude usage from workspace store
  useEffect(() => {
    workspaceStore.startUsagePolling()
    return workspaceStore.subscribe(() => {
      const u = workspaceStore.claudeUsage
      if (u) setClaudeUsage(u)
      const a = workspaceStore.usageAccount
      if (a) setUsageAccount(a)
    })
  }, [])

  // File picker: debounced search
  useEffect(() => {
    const requestId = ++filePickerSearchRequestRef.current
    const query = filePickerQuery.trim()
    if (!showFilePicker || !query) {
      setFilePickerResults([])
      setFilePickerIndex(0)
      setFilePickerLoading(false)
      setFilePickerError(null)
      return
    }
    setFilePickerResults([])
    setFilePickerIndex(0)
    setFilePickerLoading(true)
    setFilePickerError(null)
    const timer = setTimeout(() => {
      const startedAt = performance.now()
      host.fs.search(cwd, query, true).then((results: FilePickerSearchEntry[]) => {
        if (filePickerSearchRequestRef.current !== requestId) return
        const prepared = prepareFilePickerResults(results, query)
        setFilePickerResults(prepared)
        setFilePickerIndex(0)
        if (host.debug.isDebugMode === true) {
          void host.debug.log(`[Codex:${sessionId.slice(0, 8)}] Ctrl+P search ok remote=${isRemoteConnected} results=${prepared.length} elapsedMs=${Math.round(performance.now() - startedAt)}`)
        }
      }).catch((error) => {
        if (filePickerSearchRequestRef.current !== requestId) return
        const message = formatUnknownError(error)
        setFilePickerResults([])
        const label = isRemoteConnected ? 'Remote file search failed' : 'File search failed'
        setFilePickerError(`${label}: ${message}`)
        void host.debug.log(`[Codex:${sessionId.slice(0, 8)}] Ctrl+P search failed remote=${isRemoteConnected} error=${message}`)
      }).finally(() => {
        if (filePickerSearchRequestRef.current === requestId) setFilePickerLoading(false)
      })
    }, isRemoteConnected ? 250 : 150)
    return () => {
      clearTimeout(timer)
      if (filePickerSearchRequestRef.current === requestId) filePickerSearchRequestRef.current += 1
    }
  }, [filePickerQuery, showFilePicker, cwd, isRemoteConnected, sessionId])

  // Focus textarea when active without reconciling the full message timeline.
  const focusActiveTextarea = useCallback(() => {
    if (!isWorkspaceControlTarget(document.activeElement)) textareaRef.current?.focus()
  }, [])
  usePanelActiveEffect(activation, focusActiveTextarea)

  const handleModelSelect = useCallback(async (modelValue: string) => {
    // Codex needs no warning or teardown: turn/start carries `model` as a
    // sticky per-turn override, so the new model picks up the same thread
    // with its history intact.
    // V2: warn that model change will recreate session and re-apply context
    if (!isCodexSession && isV2Session && modelValue !== currentModel) {
      const ok = await host.dialog.confirm(t('claude.v2ModelChangeWarning'))
      if (!ok) return
    }
    // V1: warn about 1M model cache inefficiency
    if (!isCodexSession && !isV2Session && modelValue.includes('[1m]') && modelValue !== currentModel) {
      const ok = await host.dialog.confirm(t('claude.v1Model1mWarning'))
      if (!ok) return
    }
    setShowModelList(false)
    if (persistent && isStreaming) {
      setEffortChangeError(t('claude.persistent.wait'))
      return
    }
    setTimeout(() => textareaRef.current?.focus(), 0)
    try {
      if (isCodexSession) await ensureSessionStarted()
      const applied = await host.claude.setModel(sessionId, modelValue, settingsStore.getSettings().autoCompactWindow)
      if (isCodexSession && applied !== true) throw new Error('The host declined this model change.')
      setEffortChangeError('')
      setCurrentModel(modelValue)
      workspaceStore.updateTerminalModel(sessionId, modelValue)
    } catch (error) {
      setEffortChangeError(formatErrorMessage(error, 'Unable to change models.'))
    }
  }, [sessionId, isCodexSession, isV2Session, currentModel, t, persistent, isStreaming, ensureSessionStarted])

  const handleResumeSelect = useCallback(async (sdkSessionId: string, knownSession = false) => {
    host.debug.log(`[Codex:${sessionId.slice(0, 8)}] handleResumeSelect sdkSessionId=${sdkSessionId.slice(0, 8)}`)
    const owner = workspaceStore.findSdkSessionOwner(sdkSessionId, terminal?.agentPreset, sessionId)
    if (owner) {
      workspaceStore.setFocusedTerminal(owner.id)
      setShowResumeList(false)
      setResumeSessions([])
      setResumeLoading(false)
      window.alert(`This Codex session is already open in "${owner.alias || owner.title}". Switched to that session instead.`)
      return
    }
    if (!knownSession) {
      setResumeLoading(true)
      try {
        const latest = await host.claude.listSessions(cwd, 'codex') || []
        if (!latest.some(s => s.sdkSessionId === sdkSessionId)) {
          setResumeSessions(latest)
          setShowResumeList(true)
          return
        }
      } catch {
        setResumeSessions([])
        setShowResumeList(true)
        return
      } finally {
        setResumeLoading(false)
      }
    }
    setShowResumeList(false)
    setResumeSessions([])
    // A failed reload of the same thread must leave the rendered rows intact.
    if (workspaceStore.getState().terminals.find(t => t.id === sessionId)?.sdkSessionId !== sdkSessionId) {
      resetSubagentState()
      historyItemsReceivedRef.current = false
      autoLoadedArchiveSessionRef.current = null
      setMessages([])
      resetArchivePage()
      setLoadedArchive([])
      archivedCountRef.current = 0
      loadedFromArchiveRef.current = 0
      archivedIdsRef.current = new Set()
      seenMessageIds.clear()
      setHasMoreArchived(false)
      setStreamingText('')
      setStreamingThinking('')
      setIsStreaming(false)
      setSessionMeta(null)
    }
    // Reset the started guard so the new session can start
    clearStartedSessionTracking(sessionId)
    // Mark that history will be loaded — prevents sys-init from wiping messages
    historyLoadedRef.current = true
    const apiVersion = isV2Session ? 'v2' as const : 'v1' as const
    const resumeUsesWorktree = isWorktreePreset(terminal?.agentPreset) || !!terminal?.worktreePath
    const resumeModel = currentModel || settingsStore.getSettings().defaultCodexModel || DEFAULT_CODEX_MODEL
    const resumeEffort = isCodexSession ? effortLevel : (effortLevelForClaudeMode(effortLevel) || 'high')
    await host.claude.resumeSession(
      sessionId,
      sdkSessionId,
      cwd,
      resumeModel,
      apiVersion,
      resumeUsesWorktree ? true : undefined,
      terminal?.worktreePath,
      terminal?.worktreeBranch,
      terminal?.agentPreset,
      codexSandboxMode,
      codexApprovalPolicy,
      permissionMode,
      resumeEffort,
      !isCodexSession && isUltracodeEffortMode(effortLevel) ? true : undefined,
    )
    workspaceStore.setTerminalSdkSessionId(sessionId, sdkSessionId)
  }, [sessionId, cwd, isV2Session, terminal?.agentPreset, terminal?.worktreePath, terminal?.worktreeBranch, currentModel, codexSandboxMode, codexApprovalPolicy, permissionMode, effortLevel, resetSubagentState])

  const handleForkSession = useCallback(async () => {
    const dlog = (...args: unknown[]) => host.debug.log(...args)
    const tag = `[Fork:${sessionId.slice(0, 8)}]`
    dlog(`${tag} start hasSdkSession=${hasSdkSession} workspaceId=${workspaceId}`)
    if (!hasSdkSession || !workspaceId) return
    let result: { newSdkSessionId: string } | null = null
    try {
      result = await host.claude.forkSession(sessionId)
    } catch (e) {
      dlog(`${tag} forkSession threw:`, e)
      alert('Fork failed: ' + (e instanceof Error ? e.message : String(e)))
      return
    }
    dlog(`${tag} forkSession result=`, result)
    if (!result?.newSdkSessionId) {
      dlog(`${tag} fork returned null — check main process logs`)
      alert('Fork failed: backend returned no session ID. Check that Claude session is active.')
      return
    }

    const prompt = inputValueRef.current.trim()
    const images = attachedImages.map(img => img.dataUrl)
    dlog(`${tag} prompt="${prompt}" images=${images.length}`)
    if (prompt || images.length > 0) {
      inputValueRef.current = ''
      if (textareaRef.current) textareaRef.current.value = ''
      setAttachedImages([])
    }

    const newTerminal = workspaceStore.addTerminal(workspaceId, defaultPresetForRuntime('claude'))
    dlog(`${tag} newTerminal=${newTerminal.id.slice(0, 8)}`)
    workspaceStore.setTerminalSdkSessionId(newTerminal.id, result.newSdkSessionId)
    if (currentModel) {
      workspaceStore.updateTerminalModel(newTerminal.id, currentModel)
    }
    if (prompt || images.length > 0) {
      workspaceStore.setTerminalPendingPrompt(newTerminal.id, prompt, images.length > 0 ? images : undefined)
      dlog(`${tag} set pendingPrompt on ${newTerminal.id.slice(0, 8)}: "${prompt}" images=${images.length}`)
    }
    workspaceStore.setFocusedTerminal(newTerminal.id)
    workspaceStore.save()

    // Verify store state
    const stored = workspaceStore.getState().terminals.find(t => t.id === newTerminal.id)
    dlog(`${tag} stored terminal: sdkSessionId=${stored?.sdkSessionId?.slice(0, 8)} pendingPrompt="${stored?.pendingPrompt}" pendingImages=${stored?.pendingImages?.length ?? 0}`)
  }, [sessionId, workspaceId, hasSdkSession, currentModel, attachedImages])

  const handleRewindToPrompt = useCallback(async (promptIndex: number, _promptCount: number) => {
    const target = allMessages.filter(item => !isToolCall(item) && item.role === 'user')[promptIndex]
    if (!target) return
    let prompt: { index: number; count: number }
    try {
      await archiveWriteQueueRef.current
      prompt = await resolveTranscriptPrompt(target.id, messages,
        loadTranscriptPage, normalizeMessageItems)
    } catch (err) {
      alert('Rewind failed: ' + String(err))
      return
    }
    const removed = prompt.count - prompt.index
    const confirmMsg = `Rewind to before prompt #${prompt.index + 1}?\n\nThis will remove the last ${removed} prompt(s) and their responses from conversation history. The original session history is preserved on disk.`
    if (!window.confirm(confirmMsg)) return

    let result: { newSdkSessionId: string; removedPromptCount: number } | { error: string }
    try {
      result = await host.claude.rewindToPrompt(sessionId, prompt.index)
    } catch (e) {
      alert('Rewind failed: ' + (e instanceof Error ? e.message : String(e)))
      return
    }
    if ('error' in result) {
      alert('Rewind failed: ' + result.error)
      return
    }

    workspaceStore.setTerminalSdkSessionId(sessionId, result.newSdkSessionId)
    setShowPromptHistory(false)
    await host.claude.resetSession(sessionId)
    await handleResumeSelect(result.newSdkSessionId, true)
  }, [sessionId, allMessages, messages, handleResumeSelect])

  const clearInput = useCallback(() => {
    inputValueRef.current = ''
    if (textareaRef.current) {
      textareaRef.current.value = ''
      textareaRef.current.style.height = 'auto'
    }
  }, [])

  const setInputValue = useCallback((val: string) => {
    inputValueRef.current = val
    if (textareaRef.current) {
      textareaRef.current.value = val
      // Auto-resize after setting value
      textareaRef.current.style.height = 'auto'
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 200) + 'px'
    }
  }, [])

  // Listen for skill insertion from SkillsPanel only while this panel is active.
  const bindActiveSkillInsertion = useCallback(() => {
    const handler = (e: Event) => {
      const { name } = (e as CustomEvent).detail as { name: string }
      setInputValue('/' + name + ' ')
      textareaRef.current?.focus()
    }
    window.addEventListener('claude-insert-command', handler)
    return () => window.removeEventListener('claude-insert-command', handler)
  }, [setInputValue])
  usePanelActiveEffect(activation, bindActiveSkillInsertion)

  const reloadFeedback = useCallback((content: string) => {
    setMessages(prev => [...prev, {
      id: `sys-reload-${Date.now()}`, sessionId, role: 'system' as const,
      content, timestamp: Date.now(),
    }])
  }, [sessionId])
  const { reload: reloadSession, pending: reloadPending } = useSessionReload({
    sessionId, available: isCodexSession || !isV2Session,
    busy: sessionMeta?.runtimeStatus === 'reloading',
    ensureSessionStarted: async () => { clearPendingAutoContinue(); await ensureSessionStarted() }, onFeedback: reloadFeedback,
  })

  const configurePersistent = useCallback(async (limits: PersistentLimits | null) => {
    if (persistentPending.current || effortChangePending) return false
    if (isStreaming) {
      setEffortChangeError(t('claude.persistent.wait'))
      return false
    }
    persistentPending.current = true
    if (limits) clearPendingAutoContinue()
    setEffortChangePending(true)
    setEffortChangeError('')
    try {
      await ensureSessionStarted()
      const meta = await host.codex.turnControl(sessionId, {
        op: 'configure', model: currentModel, limits,
      }) as SessionMeta
      if (!meta || !!meta.persistent !== !!limits) throw new Error('The host did not apply Persistent mode.')
      if (limits) disableAutoContinue()
      setSessionMeta(meta)
      adoptHostSessionMeta(meta)
      setLimitsDirty(false)
      return true
    } catch (error) {
      setEffortChangeError(formatErrorMessage(error, 'Unable to configure Persistent on this host.'))
      return false
    } finally {
      persistentPending.current = false
      setEffortChangePending(false)
    }
  }, [currentModel, sessionId, ensureSessionStarted, isStreaming, effortChangePending, clearPendingAutoContinue, disableAutoContinue, adoptHostSessionMeta, t])

  const steerTurn = useCallback(async () => {
    if (steerPending.current) return
    const draft = inputValueRef.current
    const input = prepareCodexSteer(draft, attachedImages, attachedFiles, currentModel)
    if (!activeTurnId || !input) {
      setEffortChangeError(!activeTurnId ? t('claude.persistent.noTurn') : t('claude.persistent.emptySteer'))
      return
    }
    steerPending.current = true
    setSteering(true)
    setEffortChangeError('')
    try {
      const reply = await host.codex.turnControl(sessionId, { op: 'steer', expectedTurnId: activeTurnId, ...input })
      if (reply?.turnId !== activeTurnId) throw new Error('The host did not acknowledge this instruction.')
      // Preserve items added, reattached or switched to another mode while waiting.
      if (attachedImages.length) setAttachedImages(items => items.filter(item => !attachedImages.includes(item)))
      if (attachedFiles.length) setAttachedFiles(items => items.filter(item => !attachedFiles.includes(item)))
      if (inputValueRef.current === draft) {
        clearInput()
        setShowSlashMenu(false)
      }
    } catch (error) {
      setEffortChangeError(formatErrorMessage(error, 'Could not steer the active turn.'))
    } finally {
      steerPending.current = false
      setSteering(false)
    }
  }, [sessionId, activeTurnId, attachedImages, attachedFiles, currentModel, clearInput, t])

  const handleSend = useCallback(async () => {
    const sendStart = performance.now()
    const trimmed = inputValueRef.current.trim()
    if (!trimmed && attachedImages.length === 0 && attachedFiles.length === 0) return
    if (isCodexSession && (persistentPending.current || steerPending.current || effortChangePending)) return
    setUnseenFromId(null)
    const tag = `[Codex:${sessionId.slice(0, 8)}]`
    const debugSend = host.debug.isDebugMode === true
    if (debugSend) {
      host.debug.log(
        `${tag} handleSend start promptLen=${trimmed.length} images=${attachedImages.length} files=${attachedFiles.length} isStreaming=${isStreaming} isInterrupted=${isInterrupted}`
      )
    }

    // Save to input history
    if (trimmed) {
      inputHistoryRef.current.push(trimmed)
    }
    inputHistoryIndexRef.current = -1
    inputDraftRef.current = ''

    if (isCodexSession) {
      setEffortChangeError('')
      const command = parsePersistentCommand(trimmed)
      if (command) {
        if (command === 'invalid') {
          setEffortChangeError('Use /persistent, /persistent on or /persistent off.')
          return
        }
        const enable = command === 'on' || (command === 'toggle' && !persistent)
        if (await configurePersistent(enable ? persistent?.limits ?? { minutes: 0, tokens: 0 } : null)) {
          if (inputValueRef.current.trim() === trimmed) clearInput()
          setShowSlashMenu(false)
        }
        return
      }
      if (/^\/steer(?:\s|$)/.test(trimmed)) {
        await steerTurn()
        return
      }
      if (persistent && /^\/(auto-continue|ac|sac)(?:\s|$)/.test(trimmed)) {
        setEffortChangeError(t('claude.persistent.ac'))
        return
      }
      if (persistent && limitsDirty && trimmed !== '/abort') {
        setEffortChangeError(t('claude.persistent.dirty'))
        return
      }
    }

    // Intercept /auto-continue, /ac, and /sac — toggle bounded retry mode.
    // Syntax:
    //   /auto-continue                   enable, default max=3, prompt="繼續"
    //   /auto-continue 5                 enable, max=5, prompt="繼續"
    //   /auto-continue 5 請繼續未完成的    enable, max=5, custom prompt
    //   /auto-continue 請繼續              enable, max=3, custom prompt
    //   /auto-continue off | stop         disable
    //   /sac 3 原本的指令                 retry only after a cybersecurity flag
    if (trimmed === '/auto-continue' || trimmed === '/ac' ||
        trimmed === '/sac' || trimmed.startsWith('/auto-continue ') ||
        trimmed.startsWith('/ac ') || trimmed.startsWith('/sac ')) {
      clearInput()
      const cmd = trimmed.startsWith('/auto-continue')
        ? '/auto-continue'
        : trimmed.startsWith('/sac') ? '/sac' : '/ac'
      const trigger: AutoContinueTrigger = cmd === '/sac' ? 'cybersecurity-flag' : 'always'
      const rest = trimmed.slice(cmd.length).trim()
      let content: string
      clearPendingAutoContinue()
      autoContinueHandledTurnKeysRef.current.clear()
      if (rest === 'off' || rest === 'stop') {
        autoContinueRef.current = { ...autoContinueRef.current, enabled: false, used: 0 }
        content = 'Auto-continue disabled.'
      } else {
        let max = 3
        let prompt = '繼續'
        const m = rest.match(/^(\d+)(?:\s+([\s\S]+))?$/)
        if (m) {
          max = parseInt(m[1], 10)
          if (m[2]) prompt = m[2].trim()
        } else if (rest) {
          prompt = rest
        }
        autoContinueRef.current = { enabled: true, max, used: 0, prompt, trigger }
        content = trigger === 'cybersecurity-flag'
          ? `Cybersecurity retry enabled (max ${max}). Prompt: "${prompt}"`
          : `Auto-continue enabled (max ${max}). Prompt: "${prompt}"`
      }
      setMessages(prev => [...prev, {
        id: `sys-ac-${Date.now()}`, sessionId, role: 'system' as const,
        content, timestamp: Date.now(),
      }])
      return
    }

    if (trimmed === '/bat-reload' || trimmed === '/reload') {
      clearInput()
      setShowSlashMenu(false)
      await reloadSession()
      return
    }
    if (reloadPending) return

    const fastCommand = parseBatFastCommand(trimmed)
    if (fastCommand !== null) {
      clearInput()
      setShowSlashMenu(false)
      const content = await executeBatFastCommand(fastCommand, {
        sessionId,
        available: isCodexSession || !isV2Session,
        busy: isStreaming,
        pending: fastModeCommandPendingRef,
        ensureSessionStarted,
      })
      setMessages(prev => [...prev, {
        id: `sys-fast-${Date.now()}`, sessionId, role: 'system' as const,
        content, timestamp: Date.now(),
      }])
      return
    }

    const workerCommand = parseWorkerSlashCommand(trimmed)
    if (workerCommand) {
      clearInput()
      const content = await dispatchWorkerCommand(workerCommand, workspaceId)
      setMessages(prev => [...prev, {
        id: `sys-worker-${Date.now()}`,
        sessionId,
        role: 'system' as const,
        content,
        timestamp: Date.now(),
      }])
      return
    }

    // Steering stays in the same request chain and keeps its retry budget.
    if (!steerWhileRunning && autoContinueRef.current.enabled) {
      clearPendingAutoContinue()
      autoContinueHandledTurnKeysRef.current.clear()
      autoContinueRef.current.used = 0
    }

    // Intercept /resume before the send path so stale running state cannot block session recovery.
    if (trimmed === '/resume') {
      clearInput()
      setShowResumeList(true)
      return
    }

    // Intercept /model command
    if (trimmed === '/model') {
      clearInput()
      setShowModelList(true)
      return
    }

    // Intercept /abort command — force stop current operation
    if (trimmed === '/abort') {
      clearInput()
      // User explicitly stopping — also halt any pending auto-continue.
      clearPendingAutoContinue()
      autoContinueHandledTurnKeysRef.current.clear()
      autoContinueRef.current = { ...autoContinueRef.current, enabled: false, used: 0 }
      void host.claude.abortSession(sessionId).then(result => {
        const failure = abortResultError(result)
        if (failure) {
          setMessages(prev => [...prev, {
            id: `err-abort-${Date.now()}`,
            sessionId,
            role: 'system' as const,
            content: `Warning: ${failure}`,
            timestamp: Date.now(),
          }])
          return
        }
        setIsStreaming(false)
        setIsInterrupted(false)
        setStreamingText('')
        setStreamingThinking('')
        setPendingPermission(null)
        setMessages(prev => {
          const updated = prev.map(m => {
            if ('toolName' in m && (m as ClaudeToolCall).status === 'running') {
              return { ...m, status: 'error', denied: true } as ClaudeToolCall
            }
            return m
          })
          return [...updated, {
            id: `sys-abort-${Date.now()}`,
            sessionId,
            role: 'system' as const,
            content: 'Session aborted.',
            timestamp: Date.now(),
          }]
        })
      }).catch(error => {
        setMessages(prev => [...prev, {
          id: `err-abort-${Date.now()}`,
          sessionId,
          role: 'system' as const,
          content: `Warning: ${formatUnknownError(error)}`,
          timestamp: Date.now(),
        }])
      })
      return
    }

    // Intercept /new or /clear command — reset session (clear conversation, fresh start)
    if (!isStreaming && (trimmed === '/new' || trimmed === '/clear')) {
      clearInput()
      resetSubagentState()
      clearPendingAutoContinue()
      autoContinueHandledTurnKeysRef.current.clear()
      autoContinueRef.current = { ...autoContinueRef.current, enabled: false, used: 0 }
      historyItemsReceivedRef.current = false
      autoLoadedArchiveSessionRef.current = null
      setMessages([])
      resetArchivePage()
      setLoadedArchive([])
      archivedCountRef.current = 0
      loadedFromArchiveRef.current = 0
      archivedIdsRef.current = new Set()
      seenMessageIds.clear()
      setHasMoreArchived(false)
      setStreamingText('')
      setStreamingThinking('')
      cacheHistoryRef.current = []
      lastResultRef.current = null
      setCacheCountdown(null)
      // Forget the resumed SDK session synchronously so the next message starts
      // fresh. The onSessionReset event also clears this, but relying on it alone
      // races a message sent right after /new (it could re-resume the old id).
      workspaceStore.setTerminalSdkSessionId(sessionId, undefined)
      await host.claude.resetSession(sessionId)
      return
    }

    // Intercept /login command — open Codex auth login flow. Delegates to the
    // same handler as the account chip so remote hosts get the device-code
    // dialog instead of a no-op that falls through to the Codex API as text.
    if (trimmed === '/login') {
      clearInput()
      if (onRequestLogin) {
        setMessages(prev => [...prev, {
          id: `sys-login-${Date.now()}`, sessionId, role: 'system' as const,
          content: 'Opening Codex login...', timestamp: Date.now(),
        }])
        onRequestLogin(providerOfPreset(terminal?.agentPreset) ?? providerOfPreset(defaultPresetForRuntime('codex'))!)
      } else {
        setMessages(prev => [...prev, {
          id: `sys-login-err-${Date.now()}`, sessionId, role: 'system' as const,
          content: 'Login is not available from this view — use the account chip in the top bar.',
          timestamp: Date.now(),
        }])
      }
      return
    }

    // Codex accounts have no single "log out" (no backend or account-chip
    // equivalent) — point at /switch instead of letting the raw command fall
    // through to the Codex API as a literal prompt.
    if (trimmed === '/logout') {
      clearInput()
      setMessages(prev => [...prev, {
        id: `sys-logout-${Date.now()}`, sessionId, role: 'system' as const,
        content: 'Codex accounts don’t support /logout directly. Use /switch to change accounts, or manage them from the account chip in the top bar.',
        timestamp: Date.now(),
      }])
      return
    }

    // Intercept /whoami command — show the active Codex account
    if (trimmed === '/whoami') {
      clearInput()
      try {
        const result = await host.codex.accountList() as {
          accounts?: CodexAccountEntry[]
          activeCodexHome?: string
        }
        const accounts = (result.accounts || []).filter(a => a.email && a.email.trim())
        const active = accounts.find(a => a.active)
          || accounts.find(a => !a.unified && a.codexHome === result.activeCodexHome)
        setMessages(prev => [...prev, {
          id: `sys-whoami-${Date.now()}`, sessionId, role: 'system' as const,
          content: active
            ? `${active.email}${active.unified ? '' : active.codexHome ? ` (${active.codexHome})` : ''}`
            : 'Not logged in.',
          timestamp: Date.now(),
        }])
      } catch (err: unknown) {
        setMessages(prev => [...prev, {
          id: `sys-whoami-err-${Date.now()}`, sessionId, role: 'system' as const,
          content: `whoami error: ${err instanceof Error ? err.message : 'unknown error'}`, timestamp: Date.now(),
        }])
      }
      return
    }

    // Intercept /switch command — list Codex accounts or switch to a specific one
    if (trimmed === '/switch' || trimmed.startsWith('/switch ')) {
      const arg = trimmed.slice('/switch'.length).trim()
      clearInput()
      try {
        const result = await host.codex.accountList() as {
          accounts?: CodexAccountEntry[]
          activeCodexHome?: string
        }
        const accounts = (result.accounts || []).filter(a => a.email && a.email.trim())
        if (accounts.length === 0) {
          setMessages(prev => [...prev, {
            id: `sys-switch-${Date.now()}`, sessionId, role: 'system' as const,
            content: 'No accounts registered. Use /login to add accounts.',
            timestamp: Date.now(),
          }])
          return
        }
        const active = accounts.find(a => a.active)
          || accounts.find(a => !a.unified && a.codexHome === result.activeCodexHome)
        if (!arg) {
          const lines = accounts.map((a, i) => {
            const isActive = a.id === active?.id ? ' ← active' : ''
            return `  ${i + 1}. ${a.email}${isActive}`
          })
          setMessages(prev => [...prev, {
            id: `sys-switch-list-${Date.now()}`, sessionId, role: 'system' as const,
            content: `Accounts:\n${lines.join('\n')}\n\nUse /switch <number> or /switch <email> to switch.`,
            timestamp: Date.now(),
          }])
          return
        }
        const idx = parseInt(arg, 10)
        const target = !isNaN(idx) && idx >= 1 && idx <= accounts.length
          ? accounts[idx - 1]
          : accounts.find(a => (a.email || '').toLowerCase().includes(arg.toLowerCase()))
        if (!target) {
          setMessages(prev => [...prev, {
            id: `sys-switch-notfound-${Date.now()}`, sessionId, role: 'system' as const,
            content: `Account not found: "${arg}". Use /switch to list accounts.`,
            timestamp: Date.now(),
          }])
          return
        }
        if (target.id === active?.id) {
          setMessages(prev => [...prev, {
            id: `sys-switch-already-${Date.now()}`, sessionId, role: 'system' as const,
            content: `Already using ${target.email}.`,
            timestamp: Date.now(),
          }])
          return
        }
        const switchResult = await host.codex.accountSwitch(target.id) as { success?: boolean }
        if (switchResult?.success !== false) {
          window.dispatchEvent(new CustomEvent('codex-account-switched'))
          setMessages(prev => [...prev, {
            id: `sys-switch-ok-${Date.now()}`, sessionId, role: 'system' as const,
            content: `Switched to ${target.email}. New sessions will use this account.`,
            timestamp: Date.now(),
          }])
        } else {
          setMessages(prev => [...prev, {
            id: `sys-switch-err-${Date.now()}`, sessionId, role: 'system' as const,
            content: `Failed to switch to ${target.email}.`,
            timestamp: Date.now(),
          }])
        }
      } catch (err: unknown) {
        setMessages(prev => [...prev, {
          id: `sys-switch-err-${Date.now()}`, sessionId, role: 'system' as const,
          content: `Switch error: ${err instanceof Error ? err.message : 'unknown error'}`,
          timestamp: Date.now(),
        }])
      }
      return
    }

    // Intercept /snippet command and inject snippet contents into Claude.
    const snippetCommand = !isCodexSession ? parseSnippetSlashCommand(trimmed) : null
    if (snippetCommand) {
      clearInput()
      try {
        const snippets = snippetCommand.searchQuery
          ? await host.snippet.search(snippetCommand.searchQuery)
          : await host.snippet.getByWorkspace(workspaceId)
        const contextPrompt = buildSnippetContextPrompt(snippets as SnippetForContext[], snippetCommand, workspaceId)
        // Show clean user message
        setMessages(prev => [...prev, {
          id: `user-${Date.now()}`,
          sessionId,
          role: 'user' as const,
          content: trimmed,
          timestamp: Date.now(),
        }])
        setIsStreaming(true)
        setIsInterrupted(false)
        setStreamingText('')
        setStreamingThinking('')
        await sendClaudeMessage(contextPrompt)
      } catch {
        setMessages(prev => [...prev, {
          id: `error-${Date.now()}`,
          sessionId,
          role: 'system' as const,
          content: 'Failed to load snippets.',
          timestamp: Date.now(),
        }])
      }
      return
    }

    // A regular send replaces the running turn. Even without a turn ID, let
    // steerTurn keep the draft and report the problem instead of replacing it.
    if (steerWhileRunning) {
      await steerTurn()
      return
    }

    // Cache expiry warning: if enabled, last result had >150k tokens, and >1h has passed
    if (settingsStore.getSettings().cacheExpiryWarning && lastResultRef.current) {
      const { timestamp, totalInput } = lastResultRef.current
      const elapsed = Date.now() - timestamp
      if (totalInput > 150_000 && elapsed > 60 * 60 * 1000) {
        const mins = Math.floor(elapsed / 60000)
        const ok = await host.dialog.confirm(
          `⚠️ Cache expired\n\nLast turn had ${(totalInput / 1000).toFixed(0)}k input tokens, but ${mins} minutes have passed (cache TTL: 60 min).\n\nThis request will re-process all tokens at full price, which may incur significant costs.\n\nContinue?`
        )
        if (!ok) return
      }
    }

    const imageDataUrls = attachedImages.map(i => i.dataUrl)
    const { prompt: promptToSend, audioPaths, hasVideo } = prepareCodexAttachments(trimmed, attachedFiles, currentModel)
    const hasMedia = hasVideo || audioPaths.length > 0
    clearInput()
    setAttachedImages([])
    setAttachedFiles([])
    setPromptSuggestion(null)
    setShowSlashMenu(false)
    setIsStreaming(true)
    setIsInterrupted(false)
    setStreamingText('')
    setStreamingThinking('')

    // Echo the user message locally so it appears immediately. Remote clients
    // tag it 'sending' (ghosted) until the host acks via invoke-result / echoes
    // it back; running turns still wait for the host so wrapping/queueing stays
    // consistent.
    // Media turns wait for the host echo. A local filename summary would
    // duplicate the host's video path or audio attachment note.
    const shouldEchoUserMessageLocally = !isStreaming && !hasMedia
    const imageNote = imageDataUrls.length > 0
      ? `\n[${imageDataUrls.length} image${imageDataUrls.length > 1 ? 's' : ''} attached]`
      : ''
    const fileNames = attachedFiles.map(f => f.name).join(', ')
    const fileNote = attachedFiles.length > 0
      ? `\n[${attachedFiles.length} file${attachedFiles.length > 1 ? 's' : ''} attached: ${fileNames}]`
      : ''
    const displayContent = (trimmed + imageNote + fileNote).replace(/^\n/, '')
    const userMsgId = `user-${Date.now()}`
    currentTurnMsgIdRef.current = shouldEchoUserMessageLocally ? userMsgId : null
    if (shouldEchoUserMessageLocally) {
      setMessages(prev => [...prev, {
        id: userMsgId,
        sessionId,
        role: 'user' as const,
        content: displayContent,
        timestamp: Date.now(),
        status: isRemoteConnected ? ('sending' as const) : undefined,
      }])
    }

    try {
      const sendInvokeStarted = performance.now()
      const result = await sendClaudeMessage(
        promptToSend, imageDataUrls.length > 0 ? imageDataUrls : undefined,
        undefined, audioPaths.length ? { audioPaths } : undefined,
      ) as {
        ok?: boolean
        error?: string
        errorEmitted?: boolean
      } | undefined
      if (result?.ok === false) {
        throw new CodexSendError(
          result.error || 'Codex rejected the request.',
          result.errorEmitted === true,
        )
      }
      if (debugSend) {
        host.debug.log(
          `${tag} handleSend sendMessage returned elapsedMs=${Math.round(performance.now() - sendInvokeStarted)} totalMs=${Math.round(performance.now() - sendStart)} result=${JSON.stringify(result)}`
        )
      }
      if (isRemoteConnected) {
        // Host acked receipt (invoke-result) → solidify the ghosted message.
        setMessages(prev => prev.map(m => (!isToolCall(m) && m.id === userMsgId) ? { ...m, status: 'sent' as const } : m))
      }
    } catch (err) {
      const message = formatUnknownError(err)
      if (debugSend) {
        host.debug.log(
          `${tag} handleSend sendMessage failed totalMs=${Math.round(performance.now() - sendStart)} error=${message}`
        )
      }
      setIsStreaming(false)
      setIsInterrupted(false)
      setStreamingText('')
      setStreamingThinking('')
      setPendingPermission(null)
      setSessionMeta(prev => clearRuntimeStatusMeta(prev))
      if ((hasMedia || persistent) && !inputValueRef.current.trim()) {
        setInputValue(trimmed)
        setAttachedFiles(prev => prev.length ? prev : attachedFiles)
        setAttachedImages(prev => prev.length ? prev : attachedImages)
      }
      if (isRemoteDisconnectedError(message)) {
        // The remote dropped before the message left this machine. Restore the
        // user's text so nothing is lost, drop the optimistic echo, and tell
        // them it's reconnecting — the app re-dials automatically in the
        // background, after which they can resend.
        setMessages(prev => {
          const withoutEcho = prev.filter(m => isToolCall(m) || m.id !== userMsgId)
          const notice = {
            id: remoteDisconnectNoticeId,
            sessionId,
            role: 'system' as const,
            content: 'Remote connection lost — your message was not sent and has been restored to the input box. Reconnecting automatically; please resend once the connection is back.',
            timestamp: Date.now(),
          }
          // Reuse one row instead of appending. Every retry while the link is
          // down otherwise stacks an identical notice, which reads as the
          // failure getting worse when it is the same failure each time.
          const existing = withoutEcho.findIndex(m => m.id === remoteDisconnectNoticeId)
          if (existing < 0) return [...withoutEcho, notice]
          const copy = [...withoutEcho]
          copy[existing] = notice
          return copy
        })
        if (trimmed && !inputValueRef.current.trim()) setInputValue(trimmed)
        return
      }
      if (isRemoteConnected) {
        // Send failed (invoke-error) → mark the ghosted message failed.
        setMessages(prev => prev.map(m => (!isToolCall(m) && m.id === userMsgId) ? { ...m, status: 'failed' as const } : m))
      }
      // fail_turn emits claude:error before returning its structured failure.
      // Do not append the same message again when handling that invoke result.
      if (!(err instanceof CodexSendError && err.alreadyReported)) {
        setMessages(prev => [...prev, {
          id: `err-send-${Date.now()}`,
          sessionId,
          role: 'system' as const,
          content: `Error: ${message}`,
          timestamp: Date.now(),
        }])
      }
    }
  }, [isRemoteConnected, isStreaming, isInterrupted, sessionId, currentModel, attachedImages, attachedFiles, clearInput, setInputValue, clearPendingAutoContinue, sendClaudeMessage, onRequestLogin, resetSubagentState, ensureSessionStarted, isCodexSession, isV2Session, reloadSession, reloadPending, configurePersistent, steerWhileRunning, steerTurn, persistent, limitsDirty, effortChangePending, t])

  const handleInterrupt = useCallback(() => {
    if (!isStreaming) return
    clearPendingAutoContinue()
    autoContinueHandledTurnKeysRef.current.clear()
    autoContinueRef.current = { ...autoContinueRef.current, enabled: false, used: 0 }
    // abortSession (not stopSession) so the session record + cwd survive —
    // user can keep typing to continue this turn.
    if (host.debug.isDebugMode === true) {
      host.debug.log(`[Codex:${sessionId.slice(0, 8)}] handleInterrupt abortSession`)
    }
    void host.claude.abortSession(sessionId).then(result => {
      const failure = abortResultError(result)
      if (failure) {
        setIsInterrupted(false)
        setMessages(prev => [...prev, {
          id: `err-interrupt-${Date.now()}`,
          sessionId,
          role: 'system' as const,
          content: `Warning: ${failure}`,
          timestamp: Date.now(),
        }])
        return
      }
      markInterruptedTurn()
      setIsInterrupted(true)
      setStreamingText('')
      setStreamingThinking('')
      setPendingPermission(null)
    }).catch(error => {
      setIsInterrupted(false)
      setMessages(prev => [...prev, {
        id: `err-interrupt-${Date.now()}`,
        sessionId,
        role: 'system' as const,
        content: `Warning: ${formatUnknownError(error)}`,
        timestamp: Date.now(),
      }])
    })
    textareaRef.current?.focus()
  }, [clearPendingAutoContinue, sessionId, isStreaming])

  const handleStop = useCallback(() => {
    // Hard abort — always works, even when frontend state appears idle
    // (backend may still be stuck; this is the user's escape hatch)
    clearPendingAutoContinue()
    autoContinueHandledTurnKeysRef.current.clear()
    autoContinueRef.current = { ...autoContinueRef.current, enabled: false, used: 0 }
    void host.claude.abortSession(sessionId).then(result => {
      const failure = abortResultError(result)
      if (failure) {
        setMessages(prev => [...prev, {
          id: `err-stop-${Date.now()}`,
          sessionId,
          role: 'system' as const,
          content: `Warning: ${failure}`,
          timestamp: Date.now(),
        }])
        return
      }
      markInterruptedTurn()
      setIsStreaming(false)
      setIsInterrupted(false)
      setStreamingText('')
      setStreamingThinking('')
      setPendingPermission(null)
      setMessages(prev => {
        // Mark any running tool calls as interrupted (red dot)
        const updated = prev.map(m => {
          if ('toolName' in m && (m as ClaudeToolCall).status === 'running') {
            return { ...m, status: 'error', denied: true } as ClaudeToolCall
          }
          return m
        })
        return [...updated, {
          id: `sys-stop-${Date.now()}`,
          sessionId,
          role: 'system' as const,
          content: 'Interrupted by user. You can continue typing.',
          timestamp: Date.now(),
        }]
      })
    }).catch(error => {
      setMessages(prev => [...prev, {
        id: `err-stop-${Date.now()}`,
        sessionId,
        role: 'system' as const,
        content: `Warning: ${formatUnknownError(error)}`,
        timestamp: Date.now(),
      }])
    })
    // Focus textarea so user can type immediately
    textareaRef.current?.focus()
  }, [clearPendingAutoContinue, sessionId, isStreaming, isInterrupted])

  // Claude-only modes; the button carrying them is gated on !isCodexSession.
  // auto and dontAsk stay outside the allowBypassPermissions gate below because
  // neither is a bypass \u2014 see the same list in ClaudeAgentPanel.
  const permissionModes = ['default', 'auto', 'acceptEdits', 'dontAsk', 'bypassPermissions', 'bypassPlan', 'plan'] as const
  const permissionModeLabels: Record<string, string> = {
    default: '\u270F Ask before edits',
    auto: '\uD83E\uDD16 Auto (AI-reviewed)',
    acceptEdits: '\u270F Auto-accept edits',
    dontAsk: '\uD83D\uDEAB Never ask (deny)',
    bypassPermissions: '\u26A0 Bypass permissions',
    bypassPlan: '\uD83D\uDCCB Plan (auto-approve)',
    plan: '\uD83D\uDCCB Plan mode',
  }

  const handlePermissionModeCycle = useCallback(async () => {
    const allowBypass = settingsStore.getSettings().allowBypassPermissions
    const availableModes: readonly (typeof permissionModes[number])[] = allowBypass
      ? permissionModes
      : permissionModes.filter(m => m !== 'bypassPermissions' && m !== 'bypassPlan')
    const idx = availableModes.indexOf(permissionMode as typeof permissionModes[number])
    const nextMode = availableModes[(idx + 1) % availableModes.length]
    setPermissionMode(nextMode)
    await host.claude.setPermissionMode(sessionId, nextMode)
  }, [sessionId, permissionMode])

  useEffect(() => { showSlashMenuRef.current = showSlashMenu }, [showSlashMenu])

  // Filtered slash commands based on current input
  const filteredSlashCommands = useMemo(() => {
    if (!showSlashMenu) return []
    const q = slashFilter.toLowerCase()
    const builtIn: SlashCommandInfo[] = isCodexSession
      ? [
          { name: 'new', description: 'Reset session (clear conversation)', argumentHint: '' },
          { name: 'clear', description: 'Reset session (same as /new)', argumentHint: '' },
          { name: 'model', description: 'Select model', argumentHint: '' },
          { name: 'login', description: 'Sign in to Codex (switch account)', argumentHint: '' },
          { name: 'whoami', description: 'Show current account info', argumentHint: '' },
          { name: 'switch', description: 'Switch between registered accounts', argumentHint: '<number|email>' },
          { name: 'abort', description: 'Force stop current operation immediately', argumentHint: '' },
          { name: 'persistent', description: t('claude.persistent.command'), argumentHint: '[on|off]' },
          { name: 'steer', description: t('claude.persistent.steer'), argumentHint: '[instruction]' },
          { name: 'auto-continue', description: 'Auto-send after each completed turn', argumentHint: '[count] [prompt]' },
          { name: 'sac', description: 'Retry only after a cybersecurity flag', argumentHint: '[count] [prompt]' },
          { name: 'worker', description: 'Inspect or control worker processes', argumentHint: '<name|all> [status|start|stop|restart|reload|clear]' },
        ]
      : [
          { name: 'new', description: 'Reset session (clear conversation)', argumentHint: '' },
          { name: 'clear', description: 'Reset session (same as /new)', argumentHint: '' },
          { name: 'snippet', description: 'Show snippets to Claude for management', argumentHint: '' },
          { name: 'worker', description: 'Inspect or control worker processes', argumentHint: '<name|all> [status|start|stop|restart|reload|clear]' },
          { name: 'resume', description: 'Resume a previous session', argumentHint: '' },
          { name: 'model', description: 'Select model', argumentHint: '' },
          { name: 'login', description: 'Sign in to Claude (switch account)', argumentHint: '' },
          { name: 'abort', description: 'Force stop current operation immediately', argumentHint: '' },
          { name: 'logout', description: 'Sign out of Claude', argumentHint: '' },
          { name: 'whoami', description: 'Show current account info', argumentHint: '' },
          { name: 'switch', description: 'Switch between registered accounts', argumentHint: '<number|email>' },
        ]
    if (isCodexSession || !isV2Session) builtIn.push(BAT_RELOAD_SLASH_COMMAND)
    if (allowFastMode && host.debug.isDebugMode === true && (isCodexSession || !isV2Session)) {
      builtIn.push(BAT_FAST_SLASH_COMMAND)
    }
    const all = [...builtIn, ...slashCommands]
    return q ? all.filter(c => c.name.toLowerCase().includes(q)) : all
  }, [showSlashMenu, slashFilter, slashCommands, isCodexSession, isV2Session, allowFastMode, t])

  // Auto-resize textarea to fit content
  const autoResizeTextarea = useCallback(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 200) + 'px'
  }, [])

  const handleInputChange = useCallback((e: React.FormEvent<HTMLTextAreaElement>) => {
    const val = (e.target as HTMLTextAreaElement).value
    inputValueRef.current = val
    autoResizeTextarea()
    // Show slash command menu when typing / at the start
    if (val.startsWith('/') && !val.includes(' ')) {
      setShowSlashMenu(true)
      setSlashFilter(val.slice(1))
      setSlashMenuIndex(0)
    } else if (showSlashMenuRef.current) {
      setShowSlashMenu(false)
    }
  }, [])

  const handleSlashSelect = useCallback((cmd: SlashCommandInfo) => {
    setInputValue('/' + cmd.name + (cmd.name === 'bat-fast' || cmd.name === 'steer' ? ' ' : ''))
    setShowSlashMenu(false)
    textareaRef.current?.focus()
  }, [setInputValue])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const composing = e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229
    const plainTab = e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
    if (activeTurnId && !composing && (plainTab || (e.key === 'Enter' && !e.shiftKey))) {
      const draft = inputValueRef.current.trim()
      if ((hasAttachments && draft === '/steer') ||
        (plainTab && (draft || hasAttachments) && !/^\/(?!steer\s)/.test(draft))) {
        e.preventDefault()
        void steerTurn()
        return
      }
    }
    // Slash command menu navigation
    if (showSlashMenu && filteredSlashCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSlashMenuIndex(prev => Math.min(prev + 1, filteredSlashCommands.length - 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSlashMenuIndex(prev => Math.max(prev - 1, 0))
        return
      }
      if (!composing && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
        e.preventDefault()
        if (e.key === 'Enter' && inputValueRef.current === '/persistent') {
          setShowSlashMenu(false)
          void handleSend()
        } else {
          handleSlashSelect(filteredSlashCommands[slashMenuIndex])
        }
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setShowSlashMenu(false)
        return
      }
    }
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault()
      handlePermissionModeCycle()
      return
    }
    // Tab with empty input + prompt suggestion → auto-fill suggestion
    if (plainTab && !composing && promptSuggestion && !inputValueRef.current.trim()) {
      e.preventDefault()
      setInputValue(promptSuggestion)
      setPromptSuggestion(null)
      return
    }
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.nativeEvent.isComposing) {
      const history = inputHistoryRef.current
      if (history.length === 0) return
      if (!shouldNavigateInputHistoryFromTextarea('previous', textareaRef.current, inputValueRef.current)) return
      e.preventDefault()
      if (inputHistoryIndexRef.current === -1) {
        inputDraftRef.current = inputValueRef.current
        inputHistoryIndexRef.current = history.length - 1
      } else if (inputHistoryIndexRef.current > 0) {
        inputHistoryIndexRef.current--
      }
      setInputValue(history[inputHistoryIndexRef.current])
      return
    }
    if (e.key === 'ArrowDown' && !e.shiftKey && !e.nativeEvent.isComposing) {
      if (inputHistoryIndexRef.current === -1) return
      if (!shouldNavigateInputHistoryFromTextarea('next', textareaRef.current, inputValueRef.current)) return
      e.preventDefault()
      const history = inputHistoryRef.current
      if (inputHistoryIndexRef.current < history.length - 1) {
        inputHistoryIndexRef.current++
        setInputValue(history[inputHistoryIndexRef.current])
      } else {
        inputHistoryIndexRef.current = -1
        setInputValue(inputDraftRef.current)
      }
      return
    }
    // Cmd/Ctrl+PageUp: scroll messages up by 85% viewport height
    if ((e.metaKey || e.ctrlKey) && e.key === 'PageUp') {
      e.preventDefault()
      const container = messagesContainerRef.current
      if (container) container.scrollTop -= container.clientHeight * 0.85
      return
    }
    // Cmd/Ctrl+PageDown: scroll messages down by 85% viewport height
    if ((e.metaKey || e.ctrlKey) && e.key === 'PageDown') {
      e.preventDefault()
      const container = messagesContainerRef.current
      if (container) container.scrollTop += container.clientHeight * 0.85
      return
    }
    // Cmd/Ctrl+Home: scroll to top of messages
    if ((e.metaKey || e.ctrlKey) && e.key === 'Home') {
      e.preventDefault()
      const container = messagesContainerRef.current
      if (container) container.scrollTop = 0
      return
    }
    // Cmd/Ctrl+End: scroll to bottom of messages
    if ((e.metaKey || e.ctrlKey) && e.key === 'End') {
      e.preventDefault()
      const container = messagesContainerRef.current
      if (container) container.scrollTop = container.scrollHeight
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !composing) {
      e.preventDefault()
      if (host.debug.isDebugMode === true) {
        host.debug.log(
          `[Codex:${sessionId.slice(0, 8)}] Enter submit promptLen=${inputValueRef.current.trim().length} isStreaming=${isStreaming} isInterrupted=${isInterrupted}`
        )
      }
      handleSend()
    }
  }, [handleSend, activeTurnId, steerTurn, hasAttachments, handlePermissionModeCycle, setInputValue, showSlashMenu, filteredSlashCommands, slashMenuIndex, handleSlashSelect, promptSuggestion, isStreaming, isInterrupted, sessionId])

  const handleModelCycle = useCallback(async () => {
    if (availableModels.length === 0 || (persistent && isStreaming)) return
    const idx = availableModels.findIndex(m => m.value === currentModel)
    const next = availableModels[(idx + 1) % availableModels.length]
    await handleModelSelect(next.value)
  }, [currentModel, availableModels, persistent, isStreaming, handleModelSelect])

  const handleEffortChange = useCallback(async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value
    if (next === 'persistent') {
      await configurePersistent({ minutes: 0, tokens: 0 })
      return
    }
    setEffortChangePending(true)
    setEffortChangeError('')
    try {
      await ensureSessionStarted()
      const applied = await host.claude.setEffort(sessionId, next)
      if (applied !== true) throw new Error('The host did not apply the reasoning effort change.')
      setEffortLevel(next)
      setSessionMeta(previous => previous ? { ...previous, effort: next, persistent: null } : previous)
      if (isCodexSession) {
        workspaceStore.updateTerminalAgentParams(sessionId, { effortLevel: next })
      }
    } catch (error) {
      setEffortChangeError(formatErrorMessage(error, 'Unable to change reasoning effort.'))
    } finally {
      setEffortChangePending(false)
    }
  }, [sessionId, isCodexSession, ensureSessionStarted, configurePersistent])

  const handleCodexSandboxModeChange = useCallback(async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value as CodexSandboxMode
    setCodexSandboxMode(next)
    workspaceStore.updateTerminalAgentParams(sessionId, { sandboxMode: next })
    await host.claude.setCodexSandboxMode(sessionId, next)
  }, [sessionId])

  const handleCodexApprovalPolicyChange = useCallback(async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value as CodexApprovalPolicy
    setCodexApprovalPolicy(next)
    workspaceStore.updateTerminalAgentParams(sessionId, { approvalPolicy: next })
    await host.claude.setCodexApprovalPolicy(sessionId, next)
  }, [sessionId])

  const permissionActions = useMemo(() => codexPermissionActions(pendingPermission), [pendingPermission])
  const showDontAskAgain = permissionActions.includes('dontAskAgain')
  const denyIndex = permissionActions.indexOf('no')
  const customIndex = permissionActions.indexOf('custom')
  const isMcpConfirmation = typeof pendingPermission?.input.mcpServer === 'string'

  const dontAskAgainLabel = useMemo(() => {
    if (!pendingPermission?.suggestions?.length) return t('claude.yesDontAskAgain')
    const suggestion = pendingPermission.suggestions[0] as { type?: string; rules?: { toolName?: string; ruleContent?: string }[] }
    if (suggestion.type === 'addRules' && suggestion.rules?.length) {
      const descriptions = suggestion.rules.map(r => {
        const cmd = r.ruleContent?.split(':')[0] ?? r.ruleContent
        return cmd
      })
      return t('claude.yesDontAskAgainForCommands', { commands: descriptions.join(' and ') })
    }
    return t('claude.yesDontAskAgain')
  }, [pendingPermission, t])

  const handlePermissionSelect = useCallback((index?: number | 'cancel') => {
    if (!pendingPermission) return
    if (index === 'cancel' && isMcpConfirmation) {
      host.claude.resolvePermission(sessionId, pendingPermission.toolUseId, { behavior: 'cancel' })
      setPendingPermission(null)
      return
    }
    const choice = index === 'cancel' ? denyIndex : index ?? permissionFocus
    const action = permissionActions[choice]

    if (action === 'yes') {
      host.claude.resolvePermission(sessionId, pendingPermission.toolUseId, {
        behavior: 'allow',
        updatedInput: pendingPermission.input,
      })
      setPendingPermission(null)
    } else if (action === 'dontAskAgain') {
      if (pendingPermission.toolName === 'ExitPlanMode') {
        host.claude.resolvePermission(sessionId, pendingPermission.toolUseId, {
          behavior: 'allow',
          updatedInput: pendingPermission.input,
          dontAskAgain: true,
        })
      } else {
        host.claude.resolvePermission(sessionId, pendingPermission.toolUseId, {
          behavior: 'allow',
          updatedInput: pendingPermission.input,
          updatedPermissions: pendingPermission.suggestions,
        })
      }
      setPendingPermission(null)
    } else if (action === 'no') {
      const toolId = pendingPermission.toolUseId
      setMessages(prev => prev.map(m => {
        if ('toolName' in m && m.id === toolId) {
          return { ...m, denied: true } as ClaudeToolCall
        }
        return m
      }))
      host.claude.resolvePermission(sessionId, pendingPermission.toolUseId, {
        behavior: 'deny',
        message: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
      })
      setPendingPermission(null)
    } else if (action === 'custom') {
      const msg = permissionCustomText.trim()
      if (!msg) return // don't submit empty
      const toolId = pendingPermission.toolUseId
      setMessages(prev => prev.map(m => {
        if ('toolName' in m && m.id === toolId) {
          return { ...m, denyReason: msg, denied: true } as ClaudeToolCall
        }
        return m
      }))
      host.claude.resolvePermission(sessionId, pendingPermission.toolUseId, {
        behavior: 'deny',
        message: msg,
      })
      setPendingPermission(null)
      setPermissionCustomText('')
    }
  }, [sessionId, pendingPermission, permissionFocus, permissionCustomText, permissionActions, isMcpConfirmation, denyIndex])

  // The sidebar bell can approve this session's pending permission without
  // switching to the workspace first. Only plain "yes" — anything else still
  // needs the card.
  useEffect(() => {
    if (!pendingPermission) return
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId !== sessionId) return
      handlePermissionSelect(0)
    }
    window.addEventListener('bat:approve-pending', handler)
    return () => window.removeEventListener('bat:approve-pending', handler)
  }, [sessionId, pendingPermission, handlePermissionSelect])

  // Read plan file content when ExitPlanMode permission appears
  useEffect(() => {
    if (pendingPermission?.toolName === 'ExitPlanMode' && pendingPermission.input.planFilePath) {
      host.fs.readFile(String(pendingPermission.input.planFilePath)).then(r => {
        if (r.content) setPlanFileContent(r.content)
      }).catch(() => {})
    } else {
      setPlanFileContent(null)
    }
  }, [pendingPermission])

  // Auto-focus permission card when it appears or when panel becomes active again.
  const focusActivePermission = useCallback(() => {
    if (pendingPermission && permissionCardRef.current && !isWorkspaceControlTarget(document.activeElement)) {
      permissionCardRef.current.focus()
    }
  }, [pendingPermission])
  usePanelActiveEffect(activation, focusActivePermission)

  const permissionCustomRef = useRef<HTMLInputElement>(null)

  // The custom text option moves when a persistent approval is available.
  useEffect(() => {
    if (permissionFocus === customIndex && permissionCustomRef.current) {
      permissionCustomRef.current.focus()
    }
  }, [permissionFocus, customIndex])

  // Global keyboard listener. Activation is handled by the lightweight
  // controller so workspace switches do not re-render the message history.
  const bindActiveKeyboard = useCallback(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (isWorkspaceControlTarget(e.target)) return
      // Ctrl+P: open file picker
      if ((e.ctrlKey || e.metaKey) && e.key === 'p') {
        e.preventDefault()
        setFilePickerMode('preview')
        setShowFilePicker(true)
        setFilePickerQuery('')
        setFilePickerResults([])
        setFilePickerIndex(0)
        setFilePickerLoading(false)
        setFilePickerError(null)
        setTimeout(() => filePickerInputRef.current?.focus(), 50)
        return
      }
      if (e.key === 'Escape') {
        if (filePickerPreview) {
          e.preventDefault()
          setFilePickerPreview(null)
          return
        }
        if (showFilePicker) {
          e.preventDefault()
          setShowFilePicker(false)
          return
        }
        if (showPromptHistory) {
          e.preventDefault()
          setShowPromptHistory(false)
          return
        }
        if (taskModal) {
          e.preventDefault()
          setTaskModal(null)
          return
        }
        if (contentModal) {
          e.preventDefault()
          setContentModal(null)
          return
        }
        if (showModelList) {
          e.preventDefault()
          setShowModelList(false)
          setTimeout(() => textareaRef.current?.focus(), 0)
          return
        }
        if (showResumeList) {
          e.preventDefault()
          setShowResumeList(false)
          setResumeSessions([])
          return
        }
        if (pendingPermission) {
          e.preventDefault()
          handlePermissionSelect('cancel')
          return
        }
        {
          const now = Date.now()
          const doubleEsc = now - lastEscRef.current < 500
          if (isStreaming || isInterrupted || doubleEsc) {
            e.preventDefault()
            if (isInterrupted || doubleEsc) {
              // Second Esc (or already interrupted) → full stop (always works, even when stuck)
              handleStop()
            } else {
              // First Esc while streaming → interrupt (pause), user can type to continue
              handleInterrupt()
            }
            lastEscRef.current = now
            return
          }
          lastEscRef.current = now
        }
      }
      if (pendingPermission) {
        // If typing in custom text input, only handle Enter/Escape/ArrowUp
        if (permissionFocus === customIndex) {
          if (e.key === 'Enter') {
            e.preventDefault()
            handlePermissionSelect(customIndex)
            return
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            setPermissionFocus(denyIndex)
            return
          }
          return // let other keys go to the input
        }
        // Number key shortcuts
        if (e.key === '1') { e.preventDefault(); handlePermissionSelect(0); return }
        if (e.key === '2') { e.preventDefault(); handlePermissionSelect(1); return }
        if (e.key === '3') { e.preventDefault(); handlePermissionSelect(2); return }
        // Arrow up/down navigation
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setPermissionFocus(prev => Math.max(0, prev - 1))
          return
        }
        if (e.key === 'ArrowDown' || e.key === 'Tab') {
          e.preventDefault()
          setPermissionFocus(prev => Math.min(permissionActions.length - 1, prev + 1))
          return
        }
        if (e.key === 'Enter') {
          e.preventDefault()
          handlePermissionSelect()
          return
        }
        // Legacy shortcuts
        if (e.key === 'y' || e.key === 'Y') { e.preventDefault(); handlePermissionSelect(0); return }
        if (e.key === 'n' || e.key === 'N') { e.preventDefault(); handlePermissionSelect(denyIndex); return }
      }
    }
    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => window.removeEventListener('keydown', handleGlobalKeyDown)
  }, [isStreaming, handleStop, pendingPermission, permissionFocus, handlePermissionSelect, denyIndex, customIndex, permissionActions, showResumeList, showModelList, taskModal, contentModal, showFilePicker, filePickerPreview])
  usePanelActiveEffect(activation, bindActiveKeyboard)

  const handleAskUserSubmit = useCallback(() => {
    if (!pendingQuestion) return
    // The resolve protocol expects string values per question, so multi-select
    // arrays are joined into one comma-separated string.
    const finalAnswers: Record<string, string> = {}
    for (const [key, val] of Object.entries(askAnswers)) {
      if (Array.isArray(val)) {
        if (val.length) finalAnswers[key] = val.join(', ')
      } else if (val) {
        finalAnswers[key] = val
      }
    }
    // Merge "Other" text: append for multi-select (coexists with picks),
    // replace for single-select (where picking and typing are exclusive).
    for (const [key, text] of Object.entries(askOtherText)) {
      const trimmed = text.trim()
      if (!trimmed) continue
      finalAnswers[key] = finalAnswers[key] ? `${finalAnswers[key]}, ${trimmed}` : trimmed
    }
    host.claude.resolveAskUser(sessionId, pendingQuestion.toolUseId, finalAnswers)
    setPendingQuestion(null)
    setAskAnswers({})
    setAskOtherText({})
  }, [sessionId, pendingQuestion, askAnswers, askOtherText])

  const MAX_IMAGES = 5
  const MAX_FILES = 10

  const addImageByPath = useCallback(async (filePath: string) => {
    setAttachedImages(prev => {
      if (prev.length >= MAX_IMAGES) return prev
      if (prev.some(img => img.path === filePath)) return prev
      return prev // will be updated after async
    })
    // Check limit and dedup before reading
    const current = attachedImages
    if (current.length >= MAX_IMAGES || current.some(img => img.path === filePath)) return
    try {
      const dataUrl = await host.image.readAsDataUrl(filePath)
      setAttachedImages(prev => {
        if (prev.length >= MAX_IMAGES) return prev
        if (prev.some(img => img.path === filePath)) return prev
        return [...prev, { path: filePath, dataUrl }]
      })
    } catch (err) {
      console.error('Failed to read image:', err)
    }
  }, [attachedImages])

  const addImageDataUrl = useCallback((path: string, dataUrl: string) => {
    setAttachedImages(prev => {
      if (prev.length >= MAX_IMAGES) return prev
      if (prev.some(img => img.path === path)) return prev
      return [...prev, { path, dataUrl }]
    })
  }, [])

  const addFileByPath = useCallback((filePath: string) => {
    setAttachedFiles(prev => {
      if (prev.length >= MAX_FILES) return prev
      if (prev.some(f => f.path === filePath)) return prev
      const name = filePath.split(/[\\/]/).pop() || filePath
      return [...prev, { path: filePath, name }]
    })
  }, [])

  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    const clipboard = e.clipboardData
    if (!clipboard) return
    // Read the clipboard synchronously before awaiting FileReader. Some
    // webviews expose the same images through both files and items.
    const files = Array.from(clipboard.files || []).filter(file => file.type.startsWith('image/'))
    const items = Array.from(clipboard.items || []).filter(item => item.type.startsWith('image/'))
    if (!files.length) {
      for (const item of items) {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length) {
      e.preventDefault()
      for (const file of files.slice(0, MAX_IMAGES - attachedImages.length)) {
        try {
          const dataUrl = await readFileAsDataUrl(file)
          addImageDataUrl(filenameForPastedImage(file), dataUrl)
        } catch (error) {
          setEffortChangeError(formatErrorMessage(error, 'Could not read the pasted image.'))
        }
      }
      return
    }
    if (isRemoteConnected && items.length) {
      e.preventDefault()
      window.alert('Remote sessions can only attach pasted images when the clipboard exposes image data.')
      return
    }

    // Tauri/WebKit sometimes does not expose native clipboard images through
    // the DOM paste event. If there is no text to paste, ask the host clipboard
    // bridge to materialize the native image as a temp PNG and attach it.
    if (!isRemoteConnected && (items.length || !clipboard.getData('text/plain'))) {
      e.preventDefault()
      try {
        const filePath = await host.clipboard.saveImage()
        if (filePath) await addImageByPath(filePath)
      } catch (err) {
        void host.debug.log(
          '[clipboard] failed to attach native pasted image',
          err instanceof Error ? err.message : String(err),
        )
      }
    }
  }, [addImageByPath, addImageDataUrl, attachedImages.length, isRemoteConnected])

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOver(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOver(false)
  }, [])

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOver(false)
    // Under Tauri, OS file drops are already handled by the
    // listenTauriNativeDrop effect below. The DOM drop also fires but
    // File.path is undefined; suppress to avoid the spurious "needs
    // the host to expose paths" alert. Browser-internal image drags
    // (no 'Files' type) still flow through this handler.
    if (isTauri() && e.dataTransfer.types.includes('Files')) return
    for (const file of e.dataTransfer.files) {
      const filePath = isRemoteConnected ? null : host.shell.getPathForFile(file)
      if (!filePath) {
        if (file.type.startsWith('image/')) {
          const dataUrl = await readFileAsDataUrl(file)
          addImageDataUrl(file.name || filenameForPastedImage(file), dataUrl)
        } else if (isRemoteConnected) {
          window.alert('Remote sessions can only attach local dropped images. File paths must exist on the host.')
        } else {
          window.alert('Drag-drop of non-image files needs the host to expose paths; not yet wired in this build.')
        }
        continue
      }
      if (file.type.startsWith('image/')) {
        await addImageByPath(filePath)
      } else {
        addFileByPath(filePath)
      }
    }
  }, [addImageByPath, addImageDataUrl, addFileByPath, isRemoteConnected])

  const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg'])

  const attachByPath = useCallback(async (filePath: string) => {
    const extensionIndex = filePath.lastIndexOf('.')
    const ext = extensionIndex >= 0 ? filePath.slice(extensionIndex).toLowerCase() : ''
    if (IMAGE_EXTENSIONS.has(ext)) {
      await addImageByPath(filePath)
    } else {
      addFileByPath(filePath)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addImageByPath, addFileByPath])

  // Remote drop → upload to host tmp (confirm-gated), then attach the
  // HOST-side path so image preview / file refs resolve on the host.
  const remoteDropUpload = useRemoteDropUpload(attachByPath)

  const handleNativeDropPaths = useCallback(async (paths: string[]) => {
    if (isRemoteConnected) {
      remoteDropUpload.requestUpload(paths)
      return
    }
    for (const filePath of paths) {
      await attachByPath(filePath)
    }
  }, [attachByPath, isRemoteConnected, remoteDropUpload])

  useEffect(() => {
    return listenTauriNativeDrop((detail) => {
      if (!isTauriNativeDropInside(detail, panelRef.current)) {
        if (detail.type === 'drop' || detail.type === 'leave') setIsDragOver(false)
        return
      }
      if (detail.type === 'enter' || detail.type === 'over') {
        setIsDragOver(true)
        return
      }
      setIsDragOver(false)
      if (detail.type === 'drop') void handleNativeDropPaths(detail.paths)
    })
  }, [handleNativeDropPaths])

  const handleSelectAttachments = useCallback(() => {
    setFilePickerMode('attach')
    setShowFilePicker(true)
    setFilePickerQuery('')
    setFilePickerResults([])
    setFilePickerIndex(0)
    setFilePickerLoading(false)
    setFilePickerError(null)
    setTimeout(() => filePickerInputRef.current?.focus(), 50)
  }, [])

  const handleFilePickerSelect = useCallback(async (item: { path: string; isDirectory: boolean }) => {
    if (item.isDirectory) return
    setShowFilePicker(false)
    if (filePickerMode === 'attach') {
      const extensionIndex = item.path.lastIndexOf('.')
      const ext = extensionIndex >= 0 ? item.path.slice(extensionIndex).toLowerCase() : ''
      if (IMAGE_EXTENSIONS.has(ext)) {
        await addImageByPath(item.path)
      } else {
        addFileByPath(item.path)
      }
      return
    }
    setFilePickerPreview(item.path)
  }, [filePickerMode, addImageByPath, addFileByPath])

  const removeImage = useCallback((filePath: string) => {
    setAttachedImages(prev => prev.filter(img => img.path !== filePath))
  }, [])

  const removeFile = useCallback((filePath: string) => {
    setAttachedFiles(prev => prev.filter(f => f.path !== filePath))
  }, [])

  const toggleTool = useCallback((id: string, isThinking?: boolean) => {
    setExpandedTools(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
        // Once the user expands any thinking block, auto-expand all future ones
        if (isThinking) setAutoExpandThinking(true)
      }
      return next
    })
  }, [])

  const [copiedId, setCopiedId] = useState<string | null>(null)
  const handleCopyBlock = useCallback((text: string, blockId: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(blockId)
      setTimeout(() => setCopiedId(null), 1500)
    })
  }, [])

  const renderMessage = (item: MessageItem, index: number) => {
    if (isToolCall(item) && !showToolMsg) return null
    if (!isToolCall(item)) {
      const msg = item as ClaudeMessage
      if (msg.role === 'user' && !showUserMsg) return null
      if (msg.role === 'assistant' && !showAssistantMsg) return null
    }
    if (isToolCall(item)) {
      // TodoWrite: render as a visual checklist
      if (item.toolName === 'TodoWrite') {
        return (
          <div key={item.id || index} className="tl-item">
            <div className={`tl-dot ${item.status === 'running' ? 'dot-running' : 'dot-success'}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">{t('claude.checklist')}</span>
              </div>
                  <CodexTodoChecklist input={item.input} />
            </div>
          </div>
        )
      }

      const dotClass = item.denied ? 'dot-denied' : item.isDeferred ? 'dot-deferred' : item.status === 'running' ? 'dot-running' : item.status === 'completed' ? 'dot-success' : 'dot-error'
      const desc = toolDescription(item.input)

      // AskUserQuestion: render the exchange as Q&A. What the user picked is
      // part of the conversation, not tool plumbing, so it should not have to be
      // reconstructed from a JSON input next to the SDK's acknowledgement.
      if (item.toolName === 'AskUserQuestion') {
        const { content: resultText, errors: resultErrors } = getSpecialResult(item)
        const qna = buildAskUserQnA(item.input, resultText)
        const rowExpanded = expandedTools.has(item.id)
        // A payload we cannot read falls through to the generic row, which at
        // least still shows the raw input and output.
        if (qna.length > 0) {
          return (
            <div key={item.id || index} className="tl-item" data-tool-id={item.id}>
              <div className={`tl-dot ${dotClass}`} />
              <div className="tl-content">
                <AgentToolRow
                  toolName={item.toolName}
                  isDeferred={item.isDeferred}
                  desc={desc}
                  summary={toolInputSummary(item.toolName, item.input)}
                  timestamp={item.timestamp}
                  expanded={rowExpanded}
                  onToggle={() => toggleTool(item.id)}
                />
                <AgentAskUserQnA
                  entries={qna}
                  expanded={rowExpanded}
                  onCopy={handleCopyBlock}
                  copiedId={copiedId}
                  idPrefix={`qna-${item.id}`}
                />
                {resultErrors.length > 0 && (
                  <div className="claude-tool-blocks">
                    {resultErrors.map((err, i) => (
                      <div key={`err${i}`} className="claude-tool-row claude-tool-error-row">
                        <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                        <span className="claude-tool-row-content">{err}</span>
                      </div>
                    ))}
                  </div>
                )}
                {item.denied && (
                  <div className="claude-tool-interrupted">{t('claude.toolInterrupted')}</div>
                )}
              </div>
            </div>
          )
        }
      }

      // image_view is the same card: an image the agent opened rather than drew.
      if (item.toolName === 'image_gen' || item.toolName === 'image_view' || item.toolName === 'view_image') {
        const generatedImage = resolveToolImage(item.toolName, item.input, item.result, item.status)
        const prompt = generatedImage?.revisedPrompt
          || String(item.input.prompt || item.input.path || '')
        const filename = filenameForGeneratedImage(prompt, item.id)
        return (
          <div key={item.id || index} className="tl-item" data-tool-id={item.id}>
            <div className={`tl-dot ${dotClass}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">{item.toolName}</span>
                {prompt && <span className="claude-tool-desc">{truncateMiddle(prompt, 120)}</span>}
                {item.timestamp > 0 && <span className="claude-tool-time" title={formatFullTimestamp(item.timestamp)}>{formatTimestamp(item.timestamp)}</span>}
              </div>
              {generatedImage ? (
                <GeneratedImageCard
                  image={generatedImage}
                  prompt={prompt}
                  onOpen={dataUrl => setImageModal({ dataUrl, prompt, filename })}
                  onSave={dataUrl => handleSaveGeneratedImage({ dataUrl, filename })}
                />
              ) : (
                <div className="claude-tool-blocks">
                  <div className="claude-tool-row">
                    <span className="claude-tool-row-label">{item.status === 'running' ? 'RUN' : t('claude.out')}</span>
                    <span className="claude-tool-row-content">{item.status === 'running'
                      ? (item.toolName === 'image_gen' ? 'Generating image...' : 'Loading image...')
                      : stringifyToolResult(item.result)}</span>
                  </div>
                </div>
              )}
              {expandedTools.has(item.id) && (
                <div className="claude-tool-body">
                  <div className="claude-tool-input">
                    <div className="claude-tool-label">{t('claude.fullInput')}</div>
                    <AgentToolInput input={item.input} />
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      }

      // ExitPlanMode / EnterPlanMode: show plan content in readable view
      if (item.toolName === 'ExitPlanMode' || item.toolName === 'EnterPlanMode') {
        const { content: resultText, errors: resultErrors } = getSpecialResult(item)
        const planPath = item.input.planFilePath ? String(item.input.planFilePath) : ''
        return (
          <div key={item.id || index} className="tl-item">
            <div className={`tl-dot ${dotClass}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">{item.toolName === 'ExitPlanMode' ? 'Exit Plan' : 'Enter Plan'}</span>
                {item.timestamp > 0 && <span className="claude-tool-time" title={formatFullTimestamp(item.timestamp)}>{formatTimestamp(item.timestamp)}</span>}
              </div>
              {planPath && (
                <div className="claude-plan-block">
                  <div className="claude-plan-open-btn" onClick={() => {
                    host.fs.readFile(planPath).then(r => {
                      if (r.content) setContentModal({ title: 'Plan', content: r.content, markdown: true })
                    }).catch(() => {})
                  }}>
                    View plan
                  </div>
                </div>
              )}
              {resultErrors.length > 0 && resultErrors.map((err, i) => (
                <div key={`err${i}`} className="claude-tool-blocks"><div className="claude-tool-row claude-tool-error-row">
                  <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                  <span className="claude-tool-row-content">{err}</span>
                </div></div>
              ))}
              {resultText && (
                <div className="claude-tool-blocks">
                  <div className="claude-tool-row">
                    <span className="claude-tool-row-label">{t('claude.out')}</span>
                    <span className="claude-tool-row-content"><LinkedText text={resultText} /></span>
                  </div>
                </div>
              )}
              {expandedTools.has(item.id) && (
                <div className="claude-tool-body">
                  <div className="claude-tool-input">
                    <div className="claude-tool-label">{t('claude.fullInput')}</div>
                    <AgentToolInput input={item.input} />
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      }

      // Task / Agent tool: custom structured renderer
      if (item.toolName === 'Task' || item.toolName === 'Agent') {
        const prompt = String(item.input.prompt || '')
        const isPromptExpanded = expandedTools.has(`task-prompt-${item.id}`)
        const isResultExpanded = expandedTools.has(`task-result-${item.id}`)
        const promptLines = prompt.split('\n')
        const isLongPrompt = promptLines.length > 3 || prompt.length > 200
        const truncatedPrompt = isLongPrompt
          ? promptLines.slice(0, 3).join('\n').slice(0, 200) + '...'
          : prompt
        const model = item.input.model ? String(item.input.model) : null
        const maxTurns = item.input.max_turns ? String(item.input.max_turns) : null
        const runBg = item.input.run_in_background ? true : false
        const { content: resultText, reminders: resultReminders, errors: resultErrors, lineCount: resultLineCount } = getSpecialResult(item)
        const isLongResult = resultLineCount > 6 || resultText.length > 400
        const progressDesc = item.description || ''
        const isStalled = progressDesc.startsWith('[stalled]')
        const isStopped = progressDesc.startsWith('[stopped')
        const progressLabel = isStalled ? progressDesc.slice(10) : isStopped ? progressDesc : progressDesc.startsWith('[completed]') || progressDesc.startsWith('[failed]') ? progressDesc : progressDesc
        return (
          <div key={item.id || index} className="tl-item" data-tool-id={item.id}>
            <div className={`tl-dot ${dotClass}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">{item.toolName === 'Agent' ? 'Agent' : 'Task'}</span>
                {Boolean(item.input.subagent_type) && <span className="claude-tool-badge">{String(item.input.subagent_type)}</span>}
                {desc && <span className="claude-tool-desc">{desc}</span>}
                {item.status === 'running' && item.timestamp > 0 && (
                  <span className="claude-task-tag claude-task-elapsed"><TaskElapsed clock={clock} timestamp={item.timestamp} /></span>
                )}
                <button className="claude-subagent-log-btn" onClick={(e) => {
                  e.stopPropagation()
                  const taskLabel = item.input.description
                    ? String(item.input.description).slice(0, 60)
                    : item.input.subagent_type ? String(item.input.subagent_type) : 'Task'
                  setTaskModal({ taskId: item.id, label: taskLabel, subagentType: item.input.subagent_type ? String(item.input.subagent_type) : undefined })
                }}>{t('claude.log')}</button>
                {item.timestamp > 0 && <span className="claude-tool-time" title={formatFullTimestamp(item.timestamp)}>{formatTimestamp(item.timestamp)}</span>}
              </div>
              {item.status === 'running' && progressDesc && (
                <div className={`claude-task-progress ${isStalled ? 'stalled' : ''}`}>
                  <span className="claude-task-progress-text">{progressLabel}</span>
                  {isStalled && <span className="claude-task-stall-warn">{t('claude.agentMayBeStalled')}</span>}
                </div>
              )}
              {item.status === 'running' && (
                <div className="claude-task-actions">
                  <button className="claude-task-stop-btn" onClick={(e) => {
                    e.stopPropagation()
                    host.claude.stopTask(sessionId, item.id)
                  }}>{t('claude.stop')}</button>
                </div>
              )}
              {(model || maxTurns || runBg) && (
                <div className="claude-task-meta">
                  {model && <span className="claude-task-tag">model: {model}</span>}
                  {maxTurns && <span className="claude-task-tag">max_turns: {maxTurns}</span>}
                  {runBg && <span className="claude-task-tag">{t('claude.background')}</span>}
                </div>
              )}
              <div className="claude-task-prompt">
                <div className="claude-task-section-header" onClick={() => toggleTool(`task-prompt-${item.id}`)}>
                  <span className="claude-task-section-label">{t('claude.prompt')}</span>
                  <span className={`claude-tool-chevron ${isPromptExpanded ? 'expanded' : ''}`}>&#9654;</span>
                </div>
                <pre className="claude-task-prompt-text">{isPromptExpanded || !isLongPrompt ? prompt : truncatedPrompt}</pre>
                {isLongPrompt && !isPromptExpanded && (
                  <div className="claude-plan-open-btn" onClick={() => setContentModal({ title: 'Task Prompt', content: prompt })}>
                    View prompt ({promptLines.length} lines)
                  </div>
                )}
              </div>
              {resultErrors.length > 0 && resultErrors.map((err, i) => (
                <div key={`err${i}`} className="claude-tool-blocks"><div className="claude-tool-row claude-tool-error-row">
                  <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                  <span className="claude-tool-row-content">{err}</span>
                </div></div>
              ))}
              {resultText && (
                <div className="claude-task-result">
                  <div className="claude-task-section-header" onClick={() => toggleTool(`task-result-${item.id}`)}>
                    <span className="claude-task-section-label">{t('claude.result')}</span>
                    <span className={`claude-tool-chevron ${isResultExpanded ? 'expanded' : ''}`}>&#9654;</span>
                  </div>
                  {isResultExpanded && (
                    <div className="claude-task-result-text"><LinkedText text={resultText} /></div>
                  )}
                  {!isResultExpanded && isLongResult && (
                    <div className="claude-plan-open-btn" onClick={() => setContentModal({ title: 'Task Result', content: resultText, markdown: true })}>
                      View result ({resultLineCount} lines)
                    </div>
                  )}
                </div>
              )}
              {resultReminders.length > 0 && (
                <div className="claude-task-result">
                  <div className="claude-task-section-header claude-system-reminder-row" onClick={() => toggleTool(`reminder-${item.id}`)}>
                    <span className="claude-task-section-label claude-reminder-label">{t('claude.sys')}</span>
                    <span className={`claude-tool-chevron ${expandedTools.has(`reminder-${item.id}`) ? 'expanded' : ''}`}>&#9654;</span>
                  </div>
                  {expandedTools.has(`reminder-${item.id}`) && (
                    <div className="claude-task-result-text" style={{ opacity: 0.6 }}>{resultReminders.join('\n\n')}</div>
                  )}
                </div>
              )}
              {expandedTools.has(item.id) && (
                <div className="claude-tool-body">
                  <div className="claude-tool-input">
                    <div className="claude-tool-label">{t('claude.fullInput')}</div>
                    <AgentToolInput input={item.input} />
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      }

      // Edit tool: show diff/change view
      const isPatch = item.toolName === 'apply_patch' || item.toolName === 'fileChange'
      const editChanges = item.toolName === 'Edit' || isPatch ? codexFileChanges(item.input) : []
      if ((item.toolName === 'Edit' && (item.input.old_string !== undefined || editChanges.length > 0)) || isPatch) {
        const filePath = String(item.input.file_path || '')
        const hasOldNewDiff = item.input.old_string !== undefined
        const isDiffExpanded = expandedTools.has(`diff-${item.id}`)
        const changeSummaryLines = editChanges.map(codexChangeSummaryLine)
        const { content: resultText, errors: resultErrors } = getSpecialResult(item)
        return (
          <div key={item.id || index} className="tl-item">
            <div className={`tl-dot ${dotClass}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">{isPatch ? 'apply_patch' : 'Edit'}</span>
                <span className="claude-tool-desc"><LinkedText text={codexChangesSummary(editChanges, filePath) || 'Patch details unavailable'} /></span>
                {item.timestamp > 0 && <span className="claude-tool-time" title={formatFullTimestamp(item.timestamp)}>{formatTimestamp(item.timestamp)}</span>}
              </div>
              {editChanges.length > 1 && (
                <div className="claude-tool-blocks"><div className="claude-tool-row">
                  <span className="claude-tool-row-label">FILES</span>
                  <span className="claude-tool-row-content"><LinkedText text={changeSummaryLines.join('\n')} /></span>
                </div></div>
              )}
              {hasOldNewDiff || editChanges.length > 0 ? (
                <AgentFilePreview
                  input={item.input}
                  variant="edit"
                  expanded={isDiffExpanded}
                  toggleId={`diff-${item.id}`}
                  onToggle={toggleTool}
                />
              ) : (
                <div className="claude-tool-blocks">
                  <div className="claude-tool-row">
                    <span className="claude-tool-row-label">EDIT</span>
                    <span className="claude-tool-row-content">
                      {changeSummaryLines.length > 0 ? <LinkedText text={changeSummaryLines.join('\n')} /> : <LinkedText text={filePath || 'Patch details unavailable'} />}
                    </span>
                  </div>
                </div>
              )}
              {resultErrors.length > 0 && resultErrors.map((err, i) => (
                <div key={`err${i}`} className="claude-tool-blocks"><div className="claude-tool-row claude-tool-error-row">
                  <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                  <span className="claude-tool-row-content">{err}</span>
                </div></div>
              ))}
              {resultText && (
                <div className="claude-tool-blocks">
                  <div className="claude-tool-row">
                    <span className="claude-tool-row-label">{t('claude.out')}</span>
                    <span className="claude-tool-row-content"><LinkedText text={resultText} /></span>
                  </div>
                </div>
              )}
              {expandedTools.has(item.id) && (
                <div className="claude-tool-body">
                  <div className="claude-tool-input">
                    <div className="claude-tool-label">{t('claude.fullInput')}</div>
                    <AgentToolInput input={item.input} />
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      }

      // Write tool: show content preview
      if (item.toolName === 'Write' && item.input.content !== undefined) {
        const filePath = String(item.input.file_path || '')
        const isContentExpanded = expandedTools.has(`write-${item.id}`)
        const { content: resultText, errors: resultErrors } = getSpecialResult(item)
        return (
          <div key={item.id || index} className="tl-item">
            <div className={`tl-dot ${dotClass}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">Write</span>
                <span className="claude-tool-desc"><LinkedText text={filePath} /></span>
                {item.timestamp > 0 && <span className="claude-tool-time" title={formatFullTimestamp(item.timestamp)}>{formatTimestamp(item.timestamp)}</span>}
              </div>
              <AgentFilePreview
                input={item.input}
                variant="write"
                expanded={isContentExpanded}
                toggleId={`write-${item.id}`}
                onToggle={toggleTool}
              />
              {resultErrors.length > 0 && resultErrors.map((err, i) => (
                <div key={`err${i}`} className="claude-tool-blocks"><div className="claude-tool-row claude-tool-error-row">
                  <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                  <span className="claude-tool-row-content">{err}</span>
                </div></div>
              ))}
              {resultText && (
                <div className="claude-tool-blocks">
                  <div className="claude-tool-row">
                    <span className="claude-tool-row-label">{t('claude.out')}</span>
                    <span className="claude-tool-row-content"><LinkedText text={resultText} /></span>
                  </div>
                </div>
              )}
              {expandedTools.has(item.id) && (
                <div className="claude-tool-body">
                  <div className="claude-tool-input">
                    <div className="claude-tool-label">{t('claude.fullInput')}</div>
                    <AgentToolInput input={item.input} />
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      }

      // TaskOutput: link back to parent Task
      if (item.toolName === 'TaskOutput') {
        const taskId = item.input.task_id ? String(item.input.task_id) : null
        const parentTask = taskId
          ? allMessages.find(m => isToolCall(m) && m.toolName === 'Task' && m.id === taskId) as ClaudeToolCall | undefined
          : null
        const { content: resultText, errors: resultErrors, lineCount: resultLineCount } = getSpecialResult(item)
        const isLongResult = resultLineCount > 6 || resultText.length > 400
        const isResultExpanded = expandedTools.has(`taskout-result-${item.id}`)
        return (
          <div key={item.id || index} className="tl-item" data-tool-id={item.id}>
            <div className={`tl-dot ${dotClass}`} />
            <div className="tl-content">
              <div className="claude-tool-header" onClick={() => toggleTool(item.id)}>
                <span className="claude-tool-name">TaskOutput</span>
                {Boolean(parentTask?.input.subagent_type) && (
                  <span className="claude-tool-badge">{String(parentTask?.input.subagent_type)}</span>
                )}
                {parentTask && (
                  <span
                    className="claude-taskout-link"
                    onClick={(e) => {
                      e.stopPropagation()
                      const el = document.querySelector(`[data-tool-id="${parentTask.id}"]`)
                      el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                    }}
                  >
                    from Task
                  </span>
                )}
                {item.timestamp > 0 && <span className="claude-tool-time" title={formatFullTimestamp(item.timestamp)}>{formatTimestamp(item.timestamp)}</span>}
              </div>
              {resultErrors.length > 0 && resultErrors.map((err, i) => (
                <div key={`err${i}`} className="claude-tool-blocks"><div className="claude-tool-row claude-tool-error-row">
                  <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                  <span className="claude-tool-row-content">{err}</span>
                </div></div>
              ))}
              {resultText && (
                <div className="claude-task-result">
                  <div className="claude-task-section-header" onClick={() => toggleTool(`taskout-result-${item.id}`)}>
                    <span className="claude-task-section-label">{t('claude.result')}</span>
                    <span className={`claude-tool-chevron ${isResultExpanded ? 'expanded' : ''}`}>&#9654;</span>
                  </div>
                  {(isResultExpanded || !isLongResult) && (
                    <div className="claude-task-result-text"><LinkedText text={resultText} /></div>
                  )}
                  {!isResultExpanded && isLongResult && (
                    <div className="claude-plan-open-btn" onClick={() => setContentModal({ title: 'TaskOutput Result', content: resultText, markdown: true })}>
                      View result ({resultLineCount} lines)
                    </div>
                  )}
                </div>
              )}
              {expandedTools.has(item.id) && (
                <div className="claude-tool-body">
                  <div className="claude-tool-input">
                    <div className="claude-tool-label">{t('claude.fullInput')}</div>
                    <AgentToolInput input={item.input} />
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      }

      const inContent = toolInputContent(item.input)
      const shellInvocation = item.toolName === 'Bash' && item.input.command
        ? parseShellInvocation(String(item.input.command))
        : null
      const inBlockId = `in-${item.id}`
      const outBlockId = `out-${item.id}`
      const inLines = inContent.split(/\r?\n/)
      const isInLong = inLines.length > 3 || inContent.length > 220
      const isInExpanded = expandedTools.has(`in-expand-${item.id}`)
      const inPreview = inLines.length > 3
        ? inLines.slice(0, 3).join('\n')
        : truncateMiddle(inContent, 220)
      const inHiddenSummary = inLines.length > 3
        ? `+${inLines.length - 3} lines`
        : `+${Math.max(0, inContent.length - inPreview.length).toLocaleString()} chars`
      // The header already prints the summary, and for single-field inputs
      // (file_path / pattern / url / short commands) toolInputContent returns
      // that exact same string — an IN row there costs a line and says nothing.
      // The full input stays one click away via the header's expand toggle.
      const headerSummary = desc ? '' : toolInputSummary(item.toolName, item.input)
      const hasInContent = !!inContent.trim() && inContent !== headerSummary
      const rowExpanded = expandedTools.has(item.id)
      // Computed before the header so the row can print the output magnitude on
      // its one line. The cache is keyed by (id, result), so the blocks below
      // reuse this exact object rather than recomputing.
      const toolRender = item.result
        ? getOrComputeToolRender(
            toolRenderCacheRef.current,
            item.id,
            item.result,
            () => {
              const raw = clampToolOutputText(stringifyToolResult(item.result))
              const normalizedRaw = parseContentBlocks(raw)
              const split = splitSystemReminders(normalizedRaw)
              const outLineCount = countTextLines(split.content)
              return {
                outText: split.content,
                outLineCount,
                isLongOutput: outLineCount > 8 || split.content.length > 900,
                outPreviewLines: buildCollapsedOutputPreview(split.content),
                reminders: split.reminders,
                errors: split.errors,
              }
            },
          )
        : null
      const toolSearchSummary = item.toolName === 'ToolSearch' && toolRender
        ? summarizeToolSearchResult(toolRender.outText, t)
        : null
      const displayOutText = toolSearchSummary ?? toolRender?.outText ?? ''
      // Denied tools already print their reason; "failed" is the tool itself
      // reporting a non-zero exit or is_error result.
      const toolFailed = item.status === 'error' && !item.denied
      const elapsed = formatToolElapsed(item.timestamp, item.completedAt)
      const layout = toolRowLayout({
        expanded: rowExpanded,
        hasInContent,
        outText: displayOutText,
        errorCount: toolRender?.errors.length ?? 0,
        failed: toolFailed,
      })
      const reminders = toolRender?.reminders ?? []
      return (
        <div key={item.id || index} className="tl-item" data-tool-id={item.id}>
          <div className={`tl-dot ${dotClass}`} />
          <div className="tl-content">
            <AgentToolRow
              toolName={item.toolName}
              shell={shellInvocation?.shell}
              isDeferred={item.isDeferred}
              desc={desc}
              summary={headerSummary}
              timestamp={item.timestamp}
              outSize={layout.outSize}
              outSizeTitle={displayOutText ? formatContentSize(displayOutText, toolSearchSummary === null ? toolRender?.outLineCount : undefined) : null}
              elapsed={elapsed}
              failed={toolFailed}
              expanded={rowExpanded}
              onToggle={() => toggleTool(item.id)}
            />
            {item.denyReason && (
              <div className="claude-tool-reason">Reason: {item.denyReason}</div>
            )}
            {(layout.showInRow || layout.showOutRow || layout.showErrorRows) && (
            <div className="claude-tool-blocks">
              {layout.showInRow && (
              <div
                className="claude-tool-row"
                onClick={() => handleCopyBlock(inContent, inBlockId)}
                title={t('claude.clickToCopy')}
              >
                <span className="claude-tool-row-label">{t('claude.in')}</span>
                <span className="claude-tool-row-content">
                  <LinkedText text={isInLong && !isInExpanded ? inPreview : inContent} />
                  {isInLong && (
                    <span
                      className="claude-in-toggle"
                      onClick={(e) => { e.stopPropagation(); toggleTool(`in-expand-${item.id}`) }}
                    >
                      {isInExpanded ? ' [collapse]' : ` ... [${inHiddenSummary}]`}
                    </span>
                  )}
                </span>
                <span className={`claude-tool-row-copy ${copiedId === inBlockId ? 'copied' : ''}`}>
                  {copiedId === inBlockId ? '✓' : '⧉'}
                </span>
              </div>
              )}
              {toolRender && (() => {
                const { outText, isLongOutput, outPreviewLines, errors } = toolRender
                // The timeline is tidy by construction now — a collapsed tool is
                // one line — so inside an expanded row only length still argues
                // for hiding the body. The old read-only/Bash/setting checks existed
                // to keep the *timeline* short and are redundant here.
                const shouldCollapse = !toolSearchSummary && isLongOutput
                const isOutExpanded = expandedTools.has(outBlockId)
                return (
                  <>
                    {layout.showErrorRows && errors.map((err, i) => (
                      <div key={`err${i}`} className="claude-tool-row claude-tool-error-row">
                        <span className="claude-tool-row-label claude-error-label">{t('claude.err')}</span>
                        <span className="claude-tool-row-content">{err}</span>
                      </div>
                    ))}
                    {layout.showOutRow && outText && shouldCollapse && (
                      <div
                        className={`claude-tool-row${toolFailed ? ' claude-tool-failed-row' : ''}`}
                        onClick={() => toggleTool(outBlockId)}
                      >
                        <span className="claude-tool-row-label">{t('claude.out')}</span>
                        <span className="claude-tool-row-content">
                          {isOutExpanded
                            ? <LinkedText text={outText} />
                            : (
                              <span className="claude-tool-collapsed-hint">
                                <span className="claude-tool-collapsed-meta">{formatContentSize(outText, toolRender.outLineCount)}</span>
                                {outPreviewLines.length > 0 && (
                                  <span className="claude-tool-collapsed-preview-lines">
                                    {outPreviewLines.map((line, i) => (
                                      <span key={i} className="claude-tool-collapsed-preview">
                                        <LinkedText text={line} />
                                      </span>
                                    ))}
                                  </span>
                                )}
                                <button
                                  className="claude-tool-mini-action"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setContentModal({ title: `${item.toolName} output`, content: outText })
                                  }}
                                >
                                  open
                                </button>
                              </span>
                            )
                          }
                        </span>
                        <span className={`claude-tool-chevron ${isOutExpanded ? 'expanded' : ''}`}>&#9654;</span>
                      </div>
                    )}
                    {layout.showOutRow && displayOutText && !shouldCollapse && (
                      <div
                        className={`claude-tool-row${toolFailed ? ' claude-tool-failed-row' : ''}`}
                        onClick={() => handleCopyBlock(displayOutText, outBlockId)}
                        title={t('claude.clickToCopy')}
                      >
                        <span className="claude-tool-row-label">{t('claude.out')}</span>
                        <span className="claude-tool-row-content"><LinkedText text={displayOutText} /></span>
                        <span className={`claude-tool-row-copy ${copiedId === outBlockId ? 'copied' : ''}`}>
                          {copiedId === outBlockId ? '✓' : '⧉'}
                        </span>
                      </div>
                    )}
                    {layout.showOutRow && reminders.length > 0 && (
                      <div
                        className="claude-tool-row claude-system-reminder-row"
                        onClick={() => toggleTool(`reminder-${item.id}`)}
                      >
                        <span className="claude-tool-row-label claude-reminder-label">{t('claude.sys')}</span>
                        <span className="claude-tool-row-content">
                          {expandedTools.has(`reminder-${item.id}`)
                            ? reminders.join('\n\n')
                            : `system-reminder (${reminders.length})`
                          }
                        </span>
                        <span className={`claude-tool-chevron ${expandedTools.has(`reminder-${item.id}`) ? 'expanded' : ''}`}>&#9654;</span>
                      </div>
                    )}
                  </>
                )
              })()}
            </div>
            )}
            {item.denied && (
              <div className="claude-tool-interrupted">{t('claude.toolInterrupted')}</div>
            )}
            {expandedTools.has(item.id) && (
              <div className="claude-tool-body">
                <div className="claude-tool-input">
                  <div className="claude-tool-label">Full Input</div>
                  <AgentToolInput input={item.input} />
                </div>
              </div>
            )}
          </div>
        </div>
      )
    }

    const msg = item as ClaudeMessage
    if (msg.role === 'system') {
      if (msg.kind === 'stale-turn-warning') {
        return (
          <div key={msg.id || index} className="tl-item tl-item-system tl-item-warning">
            <div className="tl-dot dot-warning" />
            <div className="tl-content claude-message-system claude-message-warning">
              {t('claude.runtimeStatus.staleTurnWarning')}
              {msg.timestamp > 0 && (
                <span className="claude-msg-time" title={formatFullTimestamp(msg.timestamp)}>{formatTimestamp(msg.timestamp)}</span>
              )}
            </div>
          </div>
        )
      }
      if (msg.kind === 'auto-continue') {
        const auto = msg.autoContinue
        const prompt = auto?.prompt ?? msg.content
        return (
          <div key={msg.id || index} className="tl-item tl-item-system tl-item-auto-continue">
            <div className="tl-dot dot-auto-continue" />
            <div className="tl-content claude-message-auto-continue">
              <span className="claude-auto-continue-label">
                {auto?.trigger === 'cybersecurity-flag' ? 'Cybersecurity retry' : 'Auto-continue'}{auto ? ` ${auto.used}/${auto.max}` : ''}
              </span>
              <span className="claude-auto-continue-prompt" title={prompt}>{prompt}</span>
              {msg.timestamp > 0 && (
                <span className="claude-msg-time" title={formatFullTimestamp(msg.timestamp)}>{formatTimestamp(msg.timestamp)}</span>
              )}
            </div>
          </div>
        )
      }
      return (
        <div key={msg.id || index} className="tl-item tl-item-system">
          <div className="tl-dot dot-system" />
          <div className="tl-content claude-message-system">
            {msg.content}
            {msg.timestamp > 0 && (
              <span className="claude-msg-time" title={formatFullTimestamp(msg.timestamp)}>{formatTimestamp(msg.timestamp)}</span>
            )}
          </div>
        </div>
      )
    }
    if (msg.role === 'user') {
      return (
        <div
          key={msg.id || index}
          className={`tl-item tl-item-user${msg.status === 'sending' ? ' msg-sending' : ''}${msg.status === 'failed' ? ' msg-failed' : ''}`}
          data-user-msg-id={msg.id}
          ref={(el) => setUserMsgRef(msg.id, el)}
        >
          <div className="tl-dot dot-user" />
          <div className="tl-content claude-message-user">
            {msg.content}
            {msg.timestamp > 0 && (
              <span className="claude-msg-time" title={formatFullTimestamp(msg.timestamp)}>{formatTimestamp(msg.timestamp)}</span>
            )}
          </div>
        </div>
      )
    }
    // assistant — if only thinking and thinking is hidden, skip entirely
    if (!showThinkingMsg && !msg.content) return null
    return (
      <div key={msg.id || index} className="tl-item">
        <div className="tl-dot dot-assistant" />
        <div className="tl-content claude-message-assistant">
          {msg.thinking && showThinkingMsg && (() => {
            const collapsedId = `${msg.id}-collapsed`
            const isExplicitlyCollapsed = expandedTools.has(collapsedId)
            const isExpanded = !isExplicitlyCollapsed && (expandedTools.has(msg.id) || autoExpandThinking)
            return (
              <div className="claude-thinking-block">
                <div
                  className="claude-thinking-toggle"
                  onClick={() => {
                    if (isExpanded) {
                      setExpandedTools(prev => {
                        const next = new Set(prev)
                        next.delete(msg.id)
                        next.add(collapsedId)
                        return next
                      })
                    } else {
                      setExpandedTools(prev => {
                        const next = new Set(prev)
                        next.delete(collapsedId)
                        next.add(msg.id)
                        return next
                      })
                      setAutoExpandThinking(true)
                    }
                  }}
                >
                  <span className={`claude-tool-chevron ${isExpanded ? 'expanded' : ''}`}>&#9654;</span>
                  <span className="claude-thinking-label">{t('claude.reasoningSummary')}</span>
                </div>
                {isExpanded && (
                  <ReasoningSummary text={msg.thinking} cwd={markdownCwd} />
                )}
              </div>
            )
          })()}
          {msg.content && (
            <ChatMarkdown text={msg.content} cwd={markdownCwd} />
          )}
          {msg.timestamp > 0 && (
            <span className="claude-msg-time" title={formatFullTimestamp(msg.timestamp)}>{formatTimestamp(msg.timestamp)}</span>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={panelRef}
      className="claude-agent-panel codex-agent-panel"
      style={{
        '--claude-font-size': `${Math.max(11, claudeFontSize - 1)}px`,
        ...(getAgentPreset(terminal?.agentPreset ?? '')?.color ? { '--agent-color': getAgentPreset(terminal?.agentPreset ?? '')!.color } : {}),
      } as React.CSSProperties}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {cacheCountdown && (() => {
        const fmtMin = (ms: number) => {
          if (ms <= 0) return t('settings.cacheAlarmExpired')
          const m = Math.ceil(ms / 60_000)
          return m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m`
        }
        const m5Color = cacheCountdown.m5 <= 0 ? '#e05252' : cacheCountdown.m5 <= 60_000 ? '#e6a700' : '#89ca78'
        const h1Color = cacheCountdown.h1 <= 5 * 60_000 ? '#e05252' : cacheCountdown.h1 <= 20 * 60_000 ? '#e6a700' : '#89ca78'
        return (
          <div className="claude-cache-alarm">
            <span style={{ color: m5Color }}>5m: {fmtMin(cacheCountdown.m5)}</span>
            <span style={{ color: h1Color }}>1h: {fmtMin(cacheCountdown.h1)}</span>
          </div>
        )
      })()}
      {pinnedMessages.length > 0 && (
        <div className="claude-pinned-messages">
          {pinnedMessages.map(msg => (
            <div key={msg.id} className="claude-pinned-item" onClick={() => scrollToUserMsg(msg.id)}>
              <span className="claude-pinned-dot" />
              <span className="claude-pinned-text">{msg.content}</span>
            </div>
          ))}
        </div>
      )}
      {activeTasks.length > 0 && (
        <div
          className="claude-active-tasks"
          ref={activeTasksRef}
          onContextMenu={(e) => {
            e.preventDefault()
            setContextMenu({ x: e.clientX, y: e.clientY, kind: 'messages' })
          }}
        >
          {activeTasks.map(task => {
            const label = task.input.description
              ? String(task.input.description).slice(0, 60)
              : task.input.subagent_type
                ? String(task.input.subagent_type)
                : 'Task'
            const progressDesc = task.description || ''
            const isStalled = progressDesc.startsWith('[stalled]')
            return (
              <div
                key={task.id}
                className="claude-active-task-item"
                onClick={() => setTaskModal({ taskId: task.id, label, subagentType: task.input.subagent_type ? String(task.input.subagent_type) : undefined })}
              >
                <span className="claude-active-task-dot" />
                <span className="claude-active-task-label">{label}</span>
                {progressDesc && !isStalled && <span className="claude-active-task-progress">{progressDesc}</span>}
                {isStalled && <span className="claude-active-task-stalled">{t('claude.stalled')}</span>}
                <span className="claude-active-task-time"><TaskElapsed clock={clock} timestamp={task.timestamp} /></span>
                {Boolean(task.input.run_in_background) && <span className="claude-task-tag">{t('claude.bg')}</span>}
                <button className="claude-task-stop-btn" onClick={(e) => {
                  e.stopPropagation()
                  host.claude.stopTask(sessionId, task.id)
                }}>Stop</button>
              </div>
            )
          })}
        </div>
      )}
      <div className="claude-messages-shell">
        <div
          className="claude-messages claude-timeline"
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
          onWheel={handleMessagesWheel}
          onMouseDown={handleMessagesMouseDown}
          onMouseUp={handleMessagesMouseUp}
          onAuxClick={handleMessagesAuxClick}
          onContextMenu={(e) => {
            e.preventDefault()
            setContextMenu({ x: e.clientX, y: e.clientY, kind: 'messages' })
          }}
        >
          {historyError && <div className="claude-load-more" role="status">{t('claude.remoteHistoryUnavailable')}</div>}
          {(hasMoreArchived || isLoadingMore) && (
            <div className="claude-load-more">
              <button
                className="claude-load-more-btn"
                onClick={loadMoreArchived}
                disabled={isLoadingMore}
              >
                {isLoadingMore ? t('common.loading') : t('claude.loadOlderMessages', { count: archivedCountRef.current - loadedFromArchiveRef.current })}
              </button>
            </div>
          )}
          {hasNewerArchived && (
            <div className="claude-load-more">
              <button className="claude-load-more-btn" onClick={loadNewerArchived} disabled={isLoadingMore}>{t('claude.loadNewerMessages')}</button>
              <button className="claude-load-more-btn" onClick={loadLatestArchived} disabled={isLoadingMore}>{t('claude.backToLatestMessages')}</button>
            </div>
          )}
          {isResumingHistory && (
            <div className="claude-resume-skeleton">
              <span className="claude-resume-skeleton-spinner" />
              <span>{sessionMeta?.runtimeStatus === 'reloading' ? 'Reloading session…' : t('claude.resumingHistory')}</span>
            </div>
          )}
          {buildMessageStream(
            allMessages,
            { showToolMsg, showUserMsg, showAssistantMsg, showThinkingMsg },
            (item, i) => {
              const divider = shouldShowTimeDivider(item, allMessages[i - 1]) ? (
                <div key={`divider-${i}`} className="claude-time-divider">
                  <span>{formatTimestamp(item.timestamp || 0)}</span>
                </div>
              ) : null
              const unseen = unseenFromId && item.id === unseenFromId ? (
                <div key={`unseen-${i}`} className="claude-time-divider claude-unseen-divider">
                  <span>{t('claude.unseenDivider')}</span>
                </div>
              ) : null
              const archiveGap = hasNewerArchived && item.id === messages[0]?.id ? (
                <div className="claude-load-more">
                  <span>{t('claude.archivedGap', { count: Math.max(0, archivedCountRef.current - archiveWindowRef.current.end) })}</span>
                  <button className="claude-load-more-btn" onClick={loadNewerArchived} disabled={isLoadingMore}>{t('claude.loadNewerMessages')}</button>
                </div>
              ) : null
              return <Fragment key={item.id || `msg-${i}`}>
                {archiveGap}{divider}{unseen}{renderMessage(item, i)}
                {item.remoteDetail && <RemoteHistoryDetail sessionId={sessionId} cursor={item.remoteDetail}
                  key={item.remoteDetail.key + '/' + item.remoteDetail.index} />}
              </Fragment>
            },
          )}
          <AgentLiveOutput live={live} showThinkingMsg={showThinkingMsg} reasoningCwd={markdownCwd} onOutput={followOutput} />
          {interruptedSummary && !isStreaming && (
            <InterruptedTurnCard
              summary={interruptedSummary}
              onContinue={() => { setInputValue(t('claude.interruptedContinuePrompt')); void handleSend() }}
              onDismiss={() => setInterruptedTurn(null)}
            />
          )}
          <div ref={messagesEndRef} />
        </div>
        {userScrolledUp && (
          <button
            className="scroll-to-bottom-btn"
            onPointerDown={handleScrollToBottomPointerDown}
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onMouseUp={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={handleScrollToBottomClick}
            title={t('claude.scrollToBottom')}
          >
            &#x2193;
          </button>
        )}
      </div>

      {/* Permission Request Card — vertical list */}
      {pendingPermission && (() => {
        const planContent = planFileContent
        const approvalDiff = pendingPermission.toolName === 'Edit'
          ? codexChangeDiffText(codexFileChanges(pendingPermission.input)) : ''
        const approvalDiffLines = approvalDiff.split(/\r?\n/)
        return (
        <div
          ref={permissionCardRef}
          tabIndex={-1}
          className={`claude-permission-card ${
            isMcpConfirmation || ['Bash', 'Write', 'NotebookEdit'].includes(pendingPermission.toolName) ? 'danger'
            : ['Edit', 'TaskCreate', 'TaskUpdate'].includes(pendingPermission.toolName) ? 'warning'
            : 'safe'
          }`}
        >
          <div className="claude-permission-title" dangerouslySetInnerHTML={{ __html: t('claude.allowThisCall', { toolName: pendingPermission.toolName }) }} />
          <div className="claude-permission-command">
            {toolInputSummary(pendingPermission.toolName, pendingPermission.input)}
          </div>
          {approvalDiff && (
            <div className="claude-diff-block">
              {approvalDiffLines.slice(0, 16).map((line, i) => (
                <div key={i} className={codexDiffLineClass(line)}>
                  <span className="claude-diff-sign">{isCodexDiffChangeLine(line) ? line[0] : ' '}</span>
                  <span className="claude-diff-text">{isCodexDiffChangeLine(line) ? line.slice(1) : line}</span>
                </div>
              ))}
              {approvalDiffLines.length > 16 && (
                <div className="claude-diff-toggle" onClick={() => setContentModal({ title: 'Proposed file changes', content: approvalDiff })}>
                  Show all {approvalDiffLines.length} lines...
                </div>
              )}
            </div>
          )}
          {planContent && (
            <div className="claude-plan-block">
              <pre className="claude-plan-content">{planContent.split('\n').slice(0, 3).join('\n')}{planContent.split('\n').length > 3 ? '\n...' : ''}</pre>
              <div className="claude-plan-open-btn" onClick={() => setContentModal({ title: 'Plan', content: planContent, markdown: true })}>
                {t('claude.viewFullPlan', { count: planContent.split('\n').length })}
              </div>
            </div>
          )}
          {pendingPermission.decisionReason && !planContent && (
            <div className="claude-permission-reason">
              {pendingPermission.decisionReason}
            </div>
          )}
          {Boolean(pendingPermission.input.description) && (
            <div className="claude-permission-desc">
              {String(pendingPermission.input.description)}
            </div>
          )}
          <div className="claude-permission-options">
            <div
              className={`claude-permission-option ${permissionFocus === 0 ? 'focused' : ''}`}
              onClick={() => handlePermissionSelect(0)}
              onMouseEnter={() => setPermissionFocus(0)}
            >
              <span className="claude-permission-option-num">1</span>
              <span className="claude-permission-option-label">{t('claude.yes')}</span>
            </div>
            {showDontAskAgain && (
              <div
                className={`claude-permission-option ${permissionFocus === 1 ? 'focused' : ''}`}
                onClick={() => handlePermissionSelect(1)}
                onMouseEnter={() => setPermissionFocus(1)}
              >
                <span className="claude-permission-option-num">2</span>
                <span className="claude-permission-option-label">{dontAskAgainLabel}</span>
              </div>
            )}
            <div
              className={`claude-permission-option ${permissionFocus === denyIndex ? 'focused' : ''}`}
              onClick={() => handlePermissionSelect(denyIndex)}
              onMouseEnter={() => setPermissionFocus(denyIndex)}
            >
              <span className="claude-permission-option-num">{denyIndex + 1}</span>
              <span className="claude-permission-option-label">{t('claude.no')}</span>
            </div>
            {customIndex >= 0 && <div
              className={`claude-permission-option custom ${permissionFocus === customIndex ? 'focused' : ''}`}
              onClick={() => { setPermissionFocus(customIndex); permissionCustomRef.current?.focus() }}
              onMouseEnter={() => setPermissionFocus(customIndex)}
            >
              <input
                ref={permissionCustomRef}
                className="claude-permission-custom-input"
                type="text"
                placeholder={t('claude.tellAgentInstead')}
                value={permissionCustomText}
                onChange={e => setPermissionCustomText(e.target.value)}
                onFocus={() => setPermissionFocus(customIndex)}
              />
            </div>}
          </div>
          <div className="claude-permission-hint">{t('claude.escToCancel')}</div>
        </div>
        )
      })()}

      {/* AskUserQuestion Card */}
      {pendingQuestion && (
        <div className="claude-ask-card">
          {pendingQuestion.questions.map((q, qi) => {
            const qKey = q.question || String(qi)
            const hasPreview = q.options.some(opt => opt.preview)
            const answer = askAnswers[qKey]
            const isSelected = (label: string) =>
              Array.isArray(answer) ? answer.includes(label) : answer === label
            // Preview tracks the current single pick, or the most-recently-toggled option for multi-select.
            const selectedLabel = q.multiSelect
              ? (Array.isArray(answer) && answer.length ? answer[answer.length - 1] : undefined)
              : (typeof answer === 'string' ? answer : undefined)
            const selectedPreview = selectedLabel
              ? q.options.find(opt => opt.label === selectedLabel)?.preview
              : undefined
            return (
              <div key={qi} className={`claude-ask-question ${hasPreview ? 'claude-ask-with-preview' : ''}`}>
                <div className="claude-ask-main">
                  <div className="claude-ask-header">{q.header}</div>
                  <div className="claude-ask-text">{q.question}</div>
                  {q.multiSelect && <div className="claude-ask-multi-hint">{t('claude.multiSelectHint')}</div>}
                  <div className="claude-ask-options">
                    {q.options.map((opt, oi) => (
                      <button
                        key={oi}
                        className={`claude-ask-option ${isSelected(opt.label) ? 'selected' : ''}`}
                        onClick={() => {
                          if (q.multiSelect) {
                            // Toggle this label in/out of the selection array; "Other" text coexists.
                            setAskAnswers(prev => {
                              const cur = prev[qKey]
                              const arr = Array.isArray(cur) ? cur : (typeof cur === 'string' && cur ? [cur] : [])
                              const next = arr.includes(opt.label) ? arr.filter(l => l !== opt.label) : [...arr, opt.label]
                              return { ...prev, [qKey]: next }
                            })
                          } else {
                            setAskAnswers(prev => ({ ...prev, [qKey]: opt.label }))
                            setAskOtherText(prev => { const next = { ...prev }; delete next[qKey]; return next })
                          }
                        }}
                        title={opt.description}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <div className="claude-ask-other">
                    <input
                      type="text"
                      placeholder={t('claude.other')}
                      value={askOtherText[qKey] || ''}
                      onChange={e => { setAskOtherText(prev => ({ ...prev, [qKey]: e.target.value })); if (e.target.value && !q.multiSelect) setAskAnswers(prev => { const next = { ...prev }; delete next[qKey]; return next }) }}
                    />
                  </div>
                </div>
                {hasPreview && selectedPreview && (
                  <div className="claude-ask-preview">
                    <iframe
                      sandbox="allow-same-origin"
                      srcDoc={wrapPreviewHtml(selectedPreview)}
                      style={{ width: '100%', border: 'none', minHeight: 120, background: 'var(--bg-primary)' }}
                      title={t('claude.optionPreview')}
                    />
                  </div>
                )}
              </div>
            )
          })}
          <div className="claude-ask-actions">
            <button className="claude-permission-btn allow" onClick={handleAskUserSubmit}>{t('claude.submit')}</button>
          </div>
        </div>
      )}

      {/* Resume Session List */}
      {showResumeList && (
        <div className="claude-resume-card">
          <div className="claude-permission-title">{t('claude.resumeSession')}</div>
          {resumeLoading ? (
            <div className="claude-resume-empty">Loading sessions...</div>
          ) : resumeSessions.length === 0 ? (
            <div className="claude-resume-empty">No sessions found</div>
          ) : (
            <div className="claude-resume-list">
              {resumeSessions.map(s => {
                const fallbackPreview = s.preview && s.preview !== '(no preview)' ? s.preview : ''
                const resumeTitle = s.customTitle || s.firstPrompt || fallbackPreview
                const resumePreview = s.summary && s.summary !== resumeTitle
                  ? s.summary
                  : s.firstPrompt && s.firstPrompt !== resumeTitle
                    ? s.firstPrompt
                    : fallbackPreview && fallbackPreview !== resumeTitle
                      ? fallbackPreview
                      : ''
                return (
                  <div
                    key={s.sdkSessionId}
                    className="claude-resume-item"
                    title={resumeTitle || s.sdkSessionId}
                    onClick={() => handleResumeSelect(s.sdkSessionId)}
                  >
                    <div className="claude-resume-item-header">
                      <span className="claude-resume-item-id">{s.sdkSessionId.slice(0, 8)}</span>
                      {s.gitBranch && <span className="claude-resume-item-branch">{s.gitBranch}</span>}
                      <span className="claude-resume-item-time">
                        {new Date(s.createdAt || s.timestamp).toLocaleString()}
                      </span>
                    </div>
                    {resumeTitle && <div className="claude-resume-item-title">{resumeTitle}</div>}
                    {resumePreview && <div className="claude-resume-item-preview">{resumePreview}</div>}
                  </div>
                )
              })}
            </div>
          )}
          <div className="claude-permission-hint">{t('claude.escToCancel')}</div>
        </div>
      )}

      {/* Model Selection List */}
      {showModelList && (
        <div className="claude-resume-card">
          <div className="claude-permission-title">{isCodexSession ? 'Select a Codex model' : 'Select a model'}</div>
          {availableModels.length === 0 ? (
            <div className="claude-resume-empty">No models available</div>
          ) : (
            <div className="claude-resume-list">
              {(() => {
                // One row per base model with its context-window variants as
                // pills on the right — the same layout as the Claude picker.
                const rows = groupCodexModelRows(availableModels)
                const builtinRows = rows.filter(row => row.source !== 'sdk')
                const sdkRows = rows.filter(row => row.source === 'sdk')
                const carriedWindow = splitCodexModelSelection(currentModel).contextWindow
                const renderRow = (row: CodexModelPickerRow) => {
                  const active = row.key === currentModel || row.options.some(option => option.value === currentModel)
                  return (
                    <div
                      key={row.key}
                      className={`claude-model-row${active ? ' active' : ''}`}
                      onClick={() => handleModelSelect(codexModelValueForRow(row, carriedWindow))}
                    >
                      <div className="claude-model-row-main">
                        <span className="claude-model-row-label">{row.label}{codexBlueSuffix(row.key, blueModels)}</span>
                        <span className="claude-model-row-desc">{row.description}</span>
                      </div>
                      {row.options.length > 0 && (
                        <div className="claude-model-row-windows">
                          {row.options.map(option => (
                            <button
                              key={option.value}
                              type="button"
                              className={`claude-model-window${option.value === currentModel ? ' active' : ''}`}
                              title={option.contextWindow === null
                                ? `${row.key} · context window served by the backend`
                                : `${row.key} · ${option.contextWindow.toLocaleString()} token context window`}
                              onClick={event => {
                                event.stopPropagation()
                                void handleModelSelect(option.value)
                              }}
                            >
                              {option.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                }
                return (
                  <>
                    {builtinRows.length > 0 && (
                      <>
                        <div className="claude-model-group-label">Better Agent Terminal</div>
                        {builtinRows.map(renderRow)}
                      </>
                    )}
                    {sdkRows.length > 0 && (
                      <>
                        <div className="claude-model-group-label">{isCodexSession ? 'Codex Agent' : 'Claude Agent'}</div>
                        {sdkRows.map(renderRow)}
                      </>
                    )}
                  </>
                )
              })()}
            </div>
          )}
          {!isCodexSession && isV2Session && (
            <div className="claude-model-1m-hint">{t('claude.v2ModelListHint')}</div>
          )}
          {!isCodexSession && !isV2Session && (
            <div className="claude-model-1m-hint">{t('claude.v1Model1mHint')}</div>
          )}
          <div className="claude-permission-hint">{t('claude.escToCancel')}</div>
        </div>
      )}

      {remoteDropUpload.pendingFileNames && (
        <RemoteUploadConfirmDialog
          fileNames={remoteDropUpload.pendingFileNames}
          onConfirm={remoteDropUpload.confirmUpload}
          onCancel={remoteDropUpload.cancelUpload}
        />
      )}

      {/* Ctrl+P File Picker */}
      {showFilePicker && (
        <div className="claude-file-picker" onClick={() => setShowFilePicker(false)}>
          <div className="claude-file-picker-box" onClick={e => e.stopPropagation()}>
            <input
              ref={filePickerInputRef}
              className="claude-file-picker-input"
              type="text"
              placeholder={filePickerMode === 'attach' ? 'Search host files to attach...' : t('claude.searchFilesByName')}
              value={filePickerQuery}
              onChange={e => setFilePickerQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setFilePickerIndex(prev => filePickerResults.length > 0 ? Math.min(prev + 1, filePickerResults.length - 1) : 0)
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setFilePickerIndex(prev => Math.max(prev - 1, 0))
                } else if (e.key === 'Enter' && filePickerResults.length > 0) {
                  e.preventDefault()
                  const selected = filePickerResults[filePickerIndex]
                  if (selected && !selected.isDirectory) {
                    void handleFilePickerSelect(selected)
                  }
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setShowFilePicker(false)
                }
              }}
            />
            <div className="claude-file-picker-list">
              {!filePickerQuery.trim() && (
                <div className="claude-file-picker-empty">{filePickerMode === 'attach' ? 'Type to search host files...' : t('claude.typeToSearchFiles')}</div>
              )}
              {filePickerQuery.trim() && filePickerLoading && (
                <div className="claude-file-picker-empty">{t('common.loading')}</div>
              )}
              {filePickerQuery.trim() && filePickerError && (
                <div className="claude-file-picker-empty">{filePickerError}</div>
              )}
              {filePickerQuery.trim() && !filePickerLoading && !filePickerError && filePickerResults.length === 0 && (
                <div className="claude-file-picker-empty">{t('claude.noFilesFound')}</div>
              )}
              {filePickerResults.slice(0, 20).map((item, i) => {
                const relPath = item.path.startsWith(cwd)
                  ? item.path.slice(cwd.length).replace(/^[\\/]/, '')
                  : item.path
                return (
                  <div
                    key={item.path}
                    className={`claude-file-picker-item${i === filePickerIndex ? ' selected' : ''}${item.isDirectory ? ' is-dir' : ''}`}
                    onClick={() => {
                      if (!item.isDirectory) {
                        void handleFilePickerSelect(item)
                      }
                    }}
                    onMouseEnter={() => setFilePickerIndex(i)}
                  >
                    <span className="claude-file-picker-name">{item.isDirectory ? '\uD83D\uDCC1' : '\uD83D\uDCC4'} {item.name}</span>
                    <span className="claude-file-picker-path">{relPath}</span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {/* File Preview from Picker */}
      {filePickerPreview && (
        <FilePreviewModal
          filePath={filePickerPreview}
          onClose={() => setFilePickerPreview(null)}
        />
      )}

      {/* Plan file bar — debug only */}
      {host.debug.isDebugMode && activePlanFile && dismissedPlanFileRef.current !== activePlanFile && (
        <div className="claude-plan-file-bar">
          <span className="claude-plan-file-label" style={{ cursor: 'pointer' }} onClick={() => {
            host.fs.readFile(activePlanFile).then(r => {
              if (r.content) setContentModal({ title: 'Plan', content: r.content, markdown: true })
            }).catch(() => {})
          }} title={activePlanFile}>
            <span>📋 {activePlanFile.split('/').pop()}</span>
            {planFileTitle && <span className="claude-plan-file-subtitle">{planFileTitle}</span>}
          </span>
          <div className="claude-plan-file-actions">
            <button
              className="claude-plan-file-btn"
              onClick={() => { dismissedPlanFileRef.current = activePlanFile; setActivePlanFile(null); setPlanFileShownAt(null) }}
            >Dismiss</button>
          </div>
        </div>
      )}

      {/* Worktree action bar — always visible when worktree is active, buttons hidden during streaming */}
      {isWorktreeSession && worktreeInfo && (
        <div className="claude-worktree-bar">
          <div className="claude-worktree-identity">
            <span className="claude-worktree-label">🌳 {worktreeInfo.branchName}</span>
            {terminal?.worktreeMergedKind && terminal.worktreeMergedKind !== 'unknown' && (
              <WorktreeMergedChip kind={terminal.worktreeMergedKind} />
            )}
          </div>
          {!isStreaming && <div className="claude-worktree-actions">
            <button
              className="claude-worktree-btn"
              onClick={async () => {
                const status = await host.claude.getWorktreeStatus(sessionId)
                if (status?.diff) {
                  // Show diff as a system message
                  setMessages(prev => [...prev, {
                    id: `sys-diff-${Date.now()}`,
                    sessionId,
                    role: 'system' as const,
                    content: `\`\`\`diff\n${status.diff}\n\`\`\``,
                    timestamp: Date.now(),
                  }])
                } else {
                  setMessages(prev => [...prev, {
                    id: `sys-diff-${Date.now()}`,
                    sessionId,
                    role: 'system' as const,
                    content: 'No changes detected in worktree.',
                    timestamp: Date.now(),
                  }])
                }
              }}
              title="View diff between worktree and source branch"
            >Diff</button>
            <button
              className="claude-worktree-btn"
              onClick={async () => {
                if (!await host.dialog.confirm(`Merge ${worktreeInfo.branchName} into ${worktreeInfo.sourceBranch}?`)) return
                const cmd = `Commit all current changes with a descriptive message, then use host folder (${worktreeInfo.gitRoot}) to merge worktree folder (${worktreeInfo.worktreePath}). Steps:\n1. Stage and commit all changes in the worktree folder with a meaningful commit message\n2. Switch to host folder (${worktreeInfo.gitRoot}) and merge the worktree branch (${worktreeInfo.branchName}) into ${worktreeInfo.sourceBranch}\nDo not push to remote. Do not create a PR.`
                await sendClaudeMessage(cmd)
              }}
              title={`Commit and merge ${worktreeInfo.branchName} into ${worktreeInfo.sourceBranch}`}
            >Merge to Host</button>
            <button
              className="claude-worktree-btn"
              onClick={async () => {
                if (!await host.dialog.confirm(`Push ${worktreeInfo.branchName} directly to origin/main?`)) return
                const cmd = `Commit all current changes with a descriptive message, then push directly to origin/main. Steps:\n1. Stage and commit all changes with a meaningful commit message\n2. Pull origin/main and resolve any conflicts if needed\n3. Push to origin/main\nDo not create a PR. Do not ask for confirmation.`
                await sendClaudeMessage(cmd)
              }}
              title="Commit, pull, resolve conflicts, and push to origin/main"
            >Push to Main</button>
            <button
              className="claude-worktree-btn"
              onClick={async () => {
                const cmd = `Commit all current changes and create or update a pull request to origin/main. Steps:\n1. Stage and commit all changes with a meaningful commit message\n2. Push this branch to origin\n3. Check if a PR from this branch to main already exists (gh pr list --head ${worktreeInfo.branchName})\n4. If a PR exists: update it with the latest changes summary (gh pr edit)\n5. If no PR exists: create one with gh pr create, include a summary of all changes in the description\nDo not merge the PR.`
                await sendClaudeMessage(cmd)
              }}
              title="Commit, push branch, and create or update PR to main"
            >Create PR</button>
            <button
              className="claude-worktree-btn claude-worktree-btn-danger"
              onClick={() => onClose?.(sessionId)}
              title="Close this worktree tab"
            >Close</button>
          </div>}
        </div>
      )}

      {/* Input area — hidden when permission card, ask-user card, or resume/model list is visible */}
      <div
        className={`claude-input-area${isDragOver ? ' drag-over' : ''}`}
        style={pendingPermission || pendingQuestion || showResumeList || showModelList ? { display: 'none' } : undefined}
      >
        {isStreaming && <AgentTurnStatus live={live} />}
        {persistent && !isStreaming && (
          <CodexPersistentLimits
            key={JSON.stringify(persistent.limits)}
            state={persistent} pending={effortChangePending}
            onDirty={setLimitsDirty} onApply={configurePersistent}
          />
        )}
        {/* Prompt suggestion chip */}
        {promptSuggestion && !isStreaming && (
          <div className="claude-prompt-suggestion" onClick={() => {
            setInputValue(promptSuggestion)
            setPromptSuggestion(null)
            textareaRef.current?.focus()
          }}>
            <span className="claude-prompt-suggestion-label">Suggested <kbd>Tab</kbd>:</span>
            <span className="claude-prompt-suggestion-text">{promptSuggestion}</span>
          </div>
        )}
        {/* Slash command autocomplete menu */}
        {showSlashMenu && filteredSlashCommands.length > 0 && (
          <div className="claude-slash-menu">
            {filteredSlashCommands.slice(0, 10).map((cmd, i) => (
              <div
                key={cmd.name}
                className={`claude-slash-item${i === slashMenuIndex ? ' selected' : ''}`}
                onClick={() => handleSlashSelect(cmd)}
                onMouseEnter={() => setSlashMenuIndex(i)}
              >
                <span className="claude-slash-name">/{cmd.name}</span>
                <span className="claude-slash-desc">{cmd.description}</span>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          className="claude-input"
          defaultValue=""
          onInput={handleInputChange}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => { isComposingRef.current = true }}
          onCompositionEnd={() => {
            setTimeout(() => { isComposingRef.current = false }, 0)
          }}
          onPaste={handlePaste}
          placeholder={isInterrupted
            ? t('claude.placeholderInterrupted')
            : steerWhileRunning
              ? activeTurnId ? t('claude.persistent.steerPrompt') : t('claude.persistent.noTurn')
              : isCodexSession
                ? t('claude.placeholderCodex')
                : t('claude.placeholderDefault')}
          disabled={false}
          rows={2}
        />
        {hasAttachments && (
          <div className="claude-attachments">
            {attachedImages.map(img => (
              <div key={img.path} className="claude-attachment">
                <img src={img.dataUrl} className="claude-attachment-thumb" alt="attached" />
                <button
                  className="claude-attachment-remove"
                  onClick={() => removeImage(img.path)}
                  title={t('claude.removeImage')}
                >
                  &times;
                </button>
              </div>
            ))}
            {attachedFiles.map(file => {
              const mode = codexAttachmentMode(file, currentModel)
              const audio = mode === 'audio'
              const video = mode === 'video'
              const webm = /\.webm$/i.test(file.name)
              const label = video ? t('claude.videoAttachment') : audio ? t('claude.nativeAudio') : t('claude.pathOnly')
              const hint = video ? t('claude.videoAttachmentHint') : ''
              return (
                <div key={file.path} className="claude-attachment-file" title={[file.path, hint].filter(Boolean).join('\n')}>
                  {mode === 'file' ? <span className="claude-attachment-file-icon">&#128196;</span>
                    : mode === 'reference' || (video && !webm)
                      ? <span className={video ? 'codex-media-mode codex-video' : 'codex-media-mode'}>{label}</span>
                    : (
                      <button
                        type="button"
                        className="codex-media-mode"
                        aria-pressed={audio}
                        aria-label={t('claude.sendAsAudio') + ' · ' + file.name}
                        title={audio
                          ? t(webm ? 'claude.switchToVideo' : 'claude.switchToPath')
                          : [hint, t('claude.sendAsAudio')].filter(Boolean).join('\n')}
                        onClick={() => setAttachedFiles(files => files.map(f =>
                          f.path === file.path ? { ...f, asAudio: !audio } : f
                        ))}
                      >
                        {label}
                      </button>
                    )}
                  <span className="claude-attachment-file-name">{file.name}</span>
                  <button
                    className="claude-attachment-remove"
                    onClick={() => removeFile(file.path)}
                    title={t('claude.removeFile')}
                  >
                    &times;
                  </button>
                </div>
              )
            })}
            {(attachedImages.length < MAX_IMAGES || attachedFiles.length < MAX_FILES) && (
              <button
                className="claude-add-image-btn"
                onClick={handleSelectAttachments}
                title={t('claude.attachFiles')}
              >
                +
              </button>
            )}
          </div>
        )}
        <div className="claude-input-footer">
          <div className="claude-input-controls">
            {(isCodexSession || !isV2Session) && (
              <button type="button" className="claude-status-btn claude-session-reload"
                disabled={reloadPending || sessionMeta?.runtimeStatus === 'reloading'}
                title={t('claude.reloadAgentHint')}
                onClick={() => void reloadSession()}>
                {reloadPending || sessionMeta?.runtimeStatus === 'reloading' ? t('claude.reloadingAgent') : `↻ ${t('claude.reloadAgent')}`}
              </button>
            )}
            {isCodexSession && (
              <>
                <select
                  className="claude-effort-select"
                  value={codexSandboxMode}
                  onChange={handleCodexSandboxModeChange}
                  title={t('claude.sandboxMode')}
                  aria-label={t('claude.sandboxMode')}
                >
                  {codexSandboxModeOptions.map(mode => (
                    <option key={mode} value={mode}>{t('claude.sandboxOption', { mode })}</option>
                  ))}
                </select>
                <select
                  className="claude-effort-select"
                  value={codexApprovalPolicy}
                  onChange={handleCodexApprovalPolicyChange}
                  title={t('claude.approvalPolicy')}
                  aria-label={t('claude.approvalPolicy')}
                >
                  {codexApprovalPolicyOptions.map(policy => (
                    <option key={policy} value={policy}>{t('claude.approvalOption', { policy })}</option>
                  ))}
                </select>
              </>
            )}
            {!isCodexSession && (
              <span
                className={`claude-status-btn claude-mode-${permissionMode}`}
                onClick={handlePermissionModeCycle}
                title={`Permission: ${permissionMode} (click to cycle)`}
              >
                {permissionModeLabels[permissionMode] || permissionMode}
              </span>
            )}

            {(currentModel || isCodexSession) && (
              <span
                className="claude-status-btn"
                onClick={() => setShowModelList(true)}
                title={`Model: ${currentModelTitle}${blueSuffix} (click to select)`}
              >
                {'</>'} {currentModelLabel || currentModel || '(default)'}{currentModelContextSuffix}{blueSuffix}
              </span>
            )}
            {(isCodexSession || !isV2Session) && <AgentFastModeCheckbox sessionId={sessionId}
              isStreaming={isStreaming} ensureSessionStarted={ensureSessionStarted} />}
            {(isCodexSession || !isV2Session) && (
              <select
                className="claude-effort-select"
                value={persistent ? 'persistent' : effortLevel}
                onChange={handleEffortChange}
                disabled={effortChangePending || (!!persistent && isStreaming)}
                title={t('claude.effortLevel')}
              >
                {effortOptions.map(level => (
                  <option key={level} value={level} disabled={level === 'persistent' && isStreaming}>
                    {level === 'persistent' ? '∞ Persistent' : level}
                  </option>
                ))}
              </select>
            )}
            {effortChangeError && <span className="claude-fast-error" role="alert">{effortChangeError}</span>}
            {!isCodexSession && accountInfo?.organization && (
              <span className="claude-status-btn claude-account-info" title={`${accountInfo.email || ''} (${accountInfo.subscriptionType || 'unknown'})`}>
                {accountInfo.organization}
              </span>
            )}
          </div>

          <div className="claude-input-actions">
            {hasSdkSession && !isCodexSession && (
              <button
                className="claude-fork-btn"
                onClick={handleForkSession}
                title={t('claude.forkSession')}
              >
                {t('claude.forkButton')} <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" style={{verticalAlign: '-1px', marginLeft: '2px'}}><circle cx="5" cy="3" r="1.5"/><circle cx="11" cy="3" r="1.5"/><circle cx="5" cy="13" r="1.5"/><path d="M5 4.5V11.5M5 7C5 7 5 5 8 5S11 4.5 11 4.5" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>
              </button>
            )}
            <span
              className="claude-status-btn"
              onClick={handleSelectAttachments}
              title={t('claude.attachFiles')}
            >
              &#128206;
            </span>
            {activeTurnId && (
              <button type="button" className="codex-steer-btn" disabled={steering}
                title={t('claude.persistent.steerTitle')}
                onClick={() => void steerTurn()}>{steering ? t('claude.persistent.sending') : t('claude.persistent.steer')}</button>
            )}
            {isStreaming ? (
              <button
                className="claude-send-btn claude-stop-btn"
                onClick={handleStop}
                title={t('claude.stopEsc')}
              >
                ■
              </button>
            ) : (
              <button
                className="claude-send-btn"
                onClick={handleSend}
                disabled={false}
                title={t('claude.sendMessage')}
              >
                ▶
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Plan Modal */}
      {contentModal && (
        <div className="claude-plan-overlay" onClick={() => setContentModal(null)}>
          <div className="claude-plan-modal" onClick={e => e.stopPropagation()}>
            <div className="claude-plan-modal-header">
              <span className="claude-plan-modal-title">{contentModal.title}</span>
              <button className="claude-plan-modal-close" onClick={() => setContentModal(null)}>&times;</button>
            </div>
            {contentModal.markdown ? (
              <ChatMarkdown
                text={contentModal.content}
                cwd={markdownCwd}
                className="claude-plan-modal-body claude-plan-modal-markdown claude-markdown"
              />
            ) : (
              <pre className="claude-plan-modal-body">{contentModal.content}</pre>
            )}
          </div>
        </div>
      )}

      {imageModal && (
        <div className="claude-plan-overlay" onClick={() => setImageModal(null)}>
          <div className="codex-generated-image-modal" onClick={e => e.stopPropagation()}>
            <div className="claude-plan-modal-header">
              <span className="claude-plan-modal-title">{imageModal.prompt || 'Generated image'}</span>
              <button className="claude-plan-modal-close" onClick={() => setImageModal(null)}>&times;</button>
            </div>
            <div className="codex-generated-image-modal-body">
              <img src={imageModal.dataUrl} alt={imageModal.prompt || 'Generated image'} />
            </div>
            <div className="codex-generated-image-modal-actions">
              <button type="button" onClick={() => handleSaveGeneratedImage(imageModal)}>Save as...</button>
              <button type="button" onClick={() => setImageModal(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {/* Context Usage Popup */}
      {contextUsagePopup && (
        <div className="claude-plan-overlay" onClick={() => setContextUsagePopup(null)}>
          <div className="claude-plan-modal claude-context-usage-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 520 }}>
            <div className="claude-plan-modal-header">
              <span className="claude-plan-modal-title">Context Usage — {contextUsagePopup.model}</span>
              <button className="claude-plan-modal-close" onClick={() => setContextUsagePopup(null)}>&times;</button>
            </div>
            <div className="claude-plan-modal-body" style={{ padding: '12px 16px', whiteSpace: 'normal', fontFamily: 'inherit' }}>
              <div style={{ marginBottom: 12 }}>
                {(() => {
                  const api = contextUsagePopup.apiUsage
                  const apiContext = api ? api.input_tokens + api.cache_read_input_tokens + api.cache_creation_input_tokens : 0
                  const apiPct = apiContext > 0 ? Math.round((apiContext / contextUsagePopup.maxTokens) * 100) : 0
                  const showApi = apiContext > 0 && Math.abs(apiContext - contextUsagePopup.totalTokens) > 1000
                  const primaryTokens = showApi ? apiContext : contextUsagePopup.totalTokens
                  const primaryPct = showApi ? apiPct : contextUsagePopup.percentage
                  return (<>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, fontSize: 13 }}>
                      <span>{primaryTokens.toLocaleString()} / {contextUsagePopup.maxTokens.toLocaleString()} tokens</span>
                      <span style={{ color: primaryPct >= 80 ? '#e05252' : primaryPct >= 50 ? '#e6a700' : '#89ca78' }}>
                        {primaryPct}%
                      </span>
                    </div>
                    {showApi && (
                      <div style={{ fontSize: 11, color: '#888', marginBottom: 4 }}>
                        SDK estimate: {contextUsagePopup.totalTokens.toLocaleString()} ({contextUsagePopup.percentage}%)
                      </div>
                    )}
                  </>)
                })()}
                <div style={{ height: 8, background: '#333', borderRadius: 4, overflow: 'hidden', display: 'flex' }}>
                  {contextUsagePopup.categories.filter(c => c.tokens > 0).map((cat, i) => (
                    <div key={i} style={{ width: `${(cat.tokens / contextUsagePopup!.maxTokens) * 100}%`, background: cat.color, height: '100%' }} title={`${cat.name}: ${cat.tokens.toLocaleString()}`} />
                  ))}
                </div>
              </div>
              <div style={{ fontSize: 12 }}>
                {contextUsagePopup.categories.filter(c => c.tokens > 0).map((cat, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0', opacity: cat.isDeferred ? 0.5 : 1 }}>
                    <span><span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: cat.color, marginRight: 6, verticalAlign: 'middle' }} />{cat.name}{cat.isDeferred && !cat.name.includes('(deferred)') ? ' (deferred)' : ''}</span>
                    <span style={{ color: '#999' }}>{cat.tokens.toLocaleString()}</span>
                  </div>
                ))}
              </div>
              {contextUsagePopup.memoryFiles && contextUsagePopup.memoryFiles.length > 0 && (
                <div style={{ marginTop: 10, borderTop: '1px solid #333', paddingTop: 8, fontSize: 11 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4, color: '#bbb' }}>Memory Files</div>
                  {contextUsagePopup.memoryFiles.map((f, i) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '1px 0' }}>
                      <span style={{ color: '#999', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.path.split('/').pop()}</span>
                      <span style={{ color: '#666' }}>{f.tokens.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
              {contextUsagePopup.mcpTools && contextUsagePopup.mcpTools.length > 0 && (
                <div style={{ marginTop: 10, borderTop: '1px solid #333', paddingTop: 8, fontSize: 11 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4, color: '#bbb' }}>MCP Tools</div>
                  {contextUsagePopup.mcpTools.filter(t => t.tokens > 0).slice(0, 20).map((t, i) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '1px 0' }}>
                      <span style={{ color: '#999' }}>{t.serverName}:{t.name}{t.isLoaded === false ? ' (deferred)' : ''}</span>
                      <span style={{ color: '#666' }}>{t.tokens.toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Cache History Modal */}
      {showCacheHistory && (() => {
        const hist = cacheHistoryRef.current
        const significant = hist.filter(h => h.totalInput >= 50000)
        const belowCount = significant.filter(h => h.pct < 50).length
        const fmtCost = (v: number | null) => v === null ? '—' : `$${v.toFixed(4)}`
        // Calculate per-model cost for a history entry using pricing lookup
        const calcModelCosts = (h: typeof hist[0]) => {
          const hasModelUsage = h.modelUsage && Object.keys(h.modelUsage).length > 0
          if (hasModelUsage) {
            const models: { model: string; cacheRead: number; cacheWrite: number; input: number; output: number; readCost: number | null; writeCost: number | null; totalCost: number | null; pricing: ClaudeModelPricing | null }[] = []
            for (const [model, stats] of Object.entries(h.modelUsage!)) {
              const totalIn = stats.inputTokens + stats.cacheReadInputTokens + stats.cacheCreationInputTokens
              const p = getClaudeModelPricing(model, totalIn, true)
              if (!p) {
                models.push({ model, cacheRead: stats.cacheReadInputTokens, cacheWrite: stats.cacheCreationInputTokens, input: totalIn, output: stats.outputTokens, readCost: null, writeCost: null, totalCost: null, pricing: null })
                continue
              }
              let writePrice = p.cacheWrite5m
              if (h.cacheWrite5mTokens !== undefined && h.cacheWrite1hTokens !== undefined) {
                const total5m1h = h.cacheWrite5mTokens + h.cacheWrite1hTokens
                if (total5m1h > 0) {
                  writePrice = (h.cacheWrite5mTokens * p.cacheWrite5m + h.cacheWrite1hTokens * p.cacheWrite1h) / total5m1h
                }
              }
              const readCost = (stats.cacheReadInputTokens / 1_000_000) * p.cacheRead
              const writeCost = (stats.cacheCreationInputTokens / 1_000_000) * writePrice
              const inputCost = (stats.inputTokens / 1_000_000) * p.input
              const outputCost = (stats.outputTokens / 1_000_000) * p.output
              models.push({ model, cacheRead: stats.cacheReadInputTokens, cacheWrite: stats.cacheCreationInputTokens, input: totalIn, output: stats.outputTokens, readCost, writeCost, totalCost: readCost + writeCost + inputCost + outputCost, pricing: p })
            }
            return models
          }
          // Fallback: estimate from entry-level model + turn tokens when modelUsage is unavailable (streaming)
          if (h.model) {
            const p = getClaudeModelPricing(h.model, h.totalInput, h.isResult === true)
            const output = h.outputTokens || 0
            if (!p) return [{ model: h.model, cacheRead: h.cacheRead, cacheWrite: h.cacheCreate, input: h.totalInput, output, readCost: null, writeCost: null, totalCost: null, pricing: null }]
            let writePrice = p.cacheWrite5m
            if (h.cacheWrite5mTokens !== undefined && h.cacheWrite1hTokens !== undefined) {
              const total5m1h = h.cacheWrite5mTokens + h.cacheWrite1hTokens
              if (total5m1h > 0) {
                writePrice = (h.cacheWrite5mTokens * p.cacheWrite5m + h.cacheWrite1hTokens * p.cacheWrite1h) / total5m1h
              }
            }
            const readCost = (h.cacheRead / 1_000_000) * p.cacheRead
            const writeCost = (h.cacheCreate / 1_000_000) * writePrice
            const uncachedInput = Math.max(0, h.totalInput - h.cacheRead - h.cacheCreate)
            const inputCost = (uncachedInput / 1_000_000) * p.input
            const outputCost = (output / 1_000_000) * p.output
            return [{ model: h.model, cacheRead: h.cacheRead, cacheWrite: h.cacheCreate, input: h.totalInput, output, readCost, writeCost, totalCost: readCost + writeCost + inputCost + outputCost, pricing: p }]
          }
          return null
        }
        // Grand total: skip streaming entries that have a subsequent result entry (same turn)
        let grandTotal = 0
        let hasAnyCost = false
        for (let i = 0; i < hist.length; i++) {
          if (!hist[i].isResult && i + 1 < hist.length && hist[i + 1].isResult) continue
          const models = calcModelCosts(hist[i])
          if (models) {
            for (const m of models) {
              if (m.totalCost !== null) { grandTotal += m.totalCost; hasAnyCost = true }
            }
          }
        }
        return (
          <div className="claude-plan-overlay" onClick={() => setShowCacheHistory(false)}>
            <div className="claude-plan-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 1060 }}>
              <div className="claude-plan-modal-header">
                <span className="claude-plan-modal-title">Cache Efficiency History (last {hist.length})</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <button className="claude-plan-modal-close" title="Clear history" style={{ fontSize: 14, opacity: 0.6 }} onClick={() => { cacheHistoryRef.current = []; setShowCacheHistory(false) }}>Clear</button>
                  <button className="claude-plan-modal-close" onClick={() => setShowCacheHistory(false)}>&times;</button>
                </div>
              </div>
              <div className="claude-plan-modal-body" style={{ padding: '12px 16px', fontFamily: 'inherit' }}>
                {significant.length > 0 && (
                  <div style={{ fontSize: 12, marginBottom: 10, color: '#999' }}>
                    &lt;50%: {belowCount}/{significant.length} significant readings ({'>'}=50k input)
                  </div>
                )}
                <div style={{ fontSize: 12 }}>
                  {/* Token header */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: '1px solid #333', fontWeight: 600, color: '#bbb' }}>
                    <span style={{ width: 24 }}>#</span>
                    <span style={{ width: 36, textAlign: 'right' }} title="Turn cache efficiency: turn c.read / turn total">%</span>
                    <span style={{ width: 36, textAlign: 'right' }} title="Number of API calls in this turn">calls</span>
                    <span style={{ width: 76, textAlign: 'right' }} title="Last API call's cache read tokens">call c.read</span>
                    <span style={{ width: 76, textAlign: 'right' }} title="Last API call's cache write tokens">call c.write</span>
                    <span style={{ width: 76, textAlign: 'right' }} title="Sum of cache read tokens across all API calls in this turn">turn c.read</span>
                    <span style={{ width: 76, textAlign: 'right' }} title="Sum of cache write tokens across all API calls in this turn">turn c.write</span>
                    <span style={{ width: 76, textAlign: 'right' }} title="Total input tokens consumed in this turn">turn total</span>
                    <span style={{ width: 56, textAlign: 'right' }} title="Output tokens (result rows only)">output</span>
                    <span style={{ width: 64, textAlign: 'right' }} title="Estimated cache read cost">c.read $</span>
                    <span style={{ width: 64, textAlign: 'right' }} title="Estimated cache write cost (weighted 5m/1h)">c.write $</span>
                    <span style={{ width: 64, textAlign: 'right' }} title="Estimated total cost (cache read + write + uncached input + output)">est. $</span>
                    <span style={{ width: 64, textAlign: 'right' }} title="Actual turn cost from API (result rows only)">real $</span>
                    <span style={{ width: 110, textAlign: 'right' }}>time</span>
                  </div>
                  {(() => { let callNum = 0; return hist.map((h, i) => {
                    if (!h.isResult) callNum++
                    const isSkip = h.totalInput < 50000
                    const pctColor = h.pct >= 70 ? '#89ca78' : h.pct >= 40 ? '#e6a700' : '#e05252'
                    const realTurnCost = h.isResult && h.modelUsage ? Object.values(h.modelUsage).reduce((s, m) => s + (m.costUSD || 0), 0) : null
                    const models = calcModelCosts(h)
                    const turnReadCost = models?.reduce((s, m) => m.readCost !== null ? s + m.readCost : s, 0) ?? null
                    const turnWriteCost = models?.reduce((s, m) => m.writeCost !== null ? s + m.writeCost : s, 0) ?? null
                    const turnTotalCost = models?.reduce((s, m) => m.totalCost !== null ? s + m.totalCost : s, 0) ?? null
                    const hasMultiModel = models && models.length > 1
                    return (
                      <div key={i}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0', borderBottom: hasMultiModel ? 'none' : '1px solid #222', ...(h.isResult ? { borderTop: '1px solid #444', background: '#1a1a2e' } : {}) }}>
                          <span style={{ width: 24, color: h.isResult ? '#c678dd' : isSkip ? '#666' : '#eee', cursor: h.isResult ? 'pointer' : 'default', textDecoration: h.isResult ? 'underline' : 'none' }} onClick={() => h.isResult && setCacheEntryModal(i)} title={h.isResult ? 'View turn conversation' : undefined}>{h.isResult ? 'R' : callNum}</span>
                          <span style={{ width: 36, textAlign: 'right', color: isSkip ? '#eee' : pctColor }}>{h.pct}%</span>
                          <span style={{ width: 36, textAlign: 'right', color: isSkip ? '#666' : '#d19a66' }}>{h.isResult ? h.calls : 1}</span>
                          <span style={{ width: 76, textAlign: 'right', color: isSkip ? '#666' : '#8be9fd' }}>{h.callCacheRead ? h.callCacheRead.toLocaleString() : '—'}</span>
                          <span style={{ width: 76, textAlign: 'right', color: isSkip ? '#666' : '#8be9fd' }}>{h.callCacheWrite ? h.callCacheWrite.toLocaleString() : '—'}</span>
                          <span style={{ width: 76, textAlign: 'right', color: isSkip ? '#666' : '#eee' }}>{h.cacheRead.toLocaleString()}</span>
                          <span style={{ width: 76, textAlign: 'right', color: isSkip ? '#666' : '#eee' }}>{h.cacheCreate.toLocaleString()}</span>
                          <span style={{ width: 76, textAlign: 'right', color: isSkip ? '#666' : '#888' }}>{h.totalInput.toLocaleString()}</span>
                          <span style={{ width: 56, textAlign: 'right', color: isSkip ? '#666' : '#d19a66' }}>{h.isResult && h.outputTokens ? h.outputTokens.toLocaleString() : ''}</span>
                          <span style={{ width: 64, textAlign: 'right', color: isSkip ? '#666' : '#89ca78' }}>{fmtCost(turnReadCost)}</span>
                          <span style={{ width: 64, textAlign: 'right', color: isSkip ? '#666' : '#e6a700' }}>{fmtCost(turnWriteCost)}</span>
                          <span style={{ width: 64, textAlign: 'right', color: isSkip ? '#666' : '#eee' }}>{fmtCost(turnTotalCost)}</span>
                          <span style={{ width: 64, textAlign: 'right', color: realTurnCost !== null ? '#50fa7b' : '#333' }}>{realTurnCost !== null ? fmtCost(realTurnCost) : ''}</span>
                          <span style={{ width: 110, textAlign: 'right', color: '#555', fontSize: 11 }}>{h.timestamp ? new Date(h.timestamp).toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}</span>
                        </div>
                        {/* Per-model sub-rows — same column widths as header */}
                        {models && models.map(m => (
                          <div key={m.model} style={{ display: 'flex', justifyContent: 'space-between', padding: '1px 0', fontSize: 11, borderBottom: '1px solid #1a1a1a' }}>
                            <span style={{ width: 24 }} />
                            <span style={{ width: 36 }} />
                            <span style={{ width: 36 }} />
                            <span style={{ width: 76, color: '#666', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingLeft: 4 }}>{m.model}</span>
                            <span style={{ width: 76 }} />
                            <span style={{ width: 76, textAlign: 'right', color: '#555' }}>{m.cacheRead.toLocaleString()}</span>
                            <span style={{ width: 76, textAlign: 'right', color: '#555' }}>{m.cacheWrite.toLocaleString()}</span>
                            <span style={{ width: 76 }} />
                            <span style={{ width: 56, textAlign: 'right', color: '#555' }}>{m.output.toLocaleString()}</span>
                            <span style={{ width: 64, textAlign: 'right', color: m.readCost !== null ? '#557a56' : '#555' }}>{fmtCost(m.readCost)}</span>
                            <span style={{ width: 64, textAlign: 'right', color: m.writeCost !== null ? '#8a7030' : '#555' }}>{fmtCost(m.writeCost)}</span>
                            <span style={{ width: 64, textAlign: 'right', color: m.totalCost !== null ? '#999' : '#555' }}>{fmtCost(m.totalCost)}</span>
                            <span style={{ width: 64 }} />
                            <span style={{ width: 110 }} />
                          </div>
                        ))}
                      </div>
                    )
                  }) })()}
                  {/* Grand total */}
                  {hist.length > 0 && (() => {
                    let apiTotal = 0
                    let hasApiCost = false
                    for (const h of hist) {
                      if (h.isResult && h.modelUsage) {
                        for (const m of Object.values(h.modelUsage)) {
                          if (m.costUSD) { apiTotal += m.costUSD; hasApiCost = true }
                        }
                      }
                    }
                    return (
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', borderTop: '1px solid #444', fontWeight: 600 }}>
                        <span style={{ flex: 1, color: '#bbb' }}>Total</span>
                        <span style={{ width: 64, textAlign: 'right', color: hasAnyCost ? '#eee' : '#666' }}>{hasAnyCost ? `$${grandTotal.toFixed(4)}` : '—'}</span>
                        <span style={{ width: 64, textAlign: 'right', color: hasApiCost ? '#50fa7b' : '#666' }}>{hasApiCost ? `$${apiTotal.toFixed(4)}` : '—'}</span>
                        <span style={{ width: 110 }} />
                      </div>
                    )
                  })()}
                  {hist.length === 0 && <div style={{ color: '#666', padding: '8px 0' }}>No readings yet.</div>}
                </div>
                <div style={{ fontSize: 12, color: '#e05252', marginTop: 8, lineHeight: 1.5 }}>
                  ⚠ Experimental: cost is estimated from built-in pricing table. Result (R) rows include sub-agent costs and per-model token breakdown — use these as more accurate estimates. The real $ column shows exact API billing (costUSD). Verify independently.
                </div>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Cache Entry Turn Detail Modal */}
      {cacheEntryModal !== null && (() => {
        const hist = cacheHistoryRef.current
        const entry = hist[cacheEntryModal]
        if (!entry) return null
        // Find message range by turnStartMsgId (precise) or fall back to messageCount-based range
        let startIdx = 0
        let endIdx = allMessages.length
        if (entry.turnStartMsgId) {
          const turnStart = allMessages.findIndex(m => m.id === entry.turnStartMsgId)
          if (turnStart >= 0) {
            startIdx = turnStart
            // End at the next user message (start of next turn)
            for (let k = turnStart + 1; k < allMessages.length; k++) {
              const msg = allMessages[k]
              if (!isToolCall(msg) && msg.role === 'user') { endIdx = k; break }
            }
          }
        } else if (entry.messageCount !== undefined) {
          endIdx = entry.messageCount
          for (let j = cacheEntryModal - 1; j >= 0; j--) {
            if (hist[j].isResult && hist[j].messageCount !== undefined) {
              startIdx = hist[j].messageCount!
              break
            }
          }
        }
        const turnMsgs = allMessages.slice(startIdx, endIdx).filter(m => !('parentToolUseId' in m && m.parentToolUseId))
        const callNum = hist.slice(0, cacheEntryModal + 1).filter(h => !h.isResult).length
        const fmtTokens = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
        return (
          <div className="claude-plan-overlay" onClick={() => setCacheEntryModal(null)}>
            <div className="claude-plan-modal claude-subagent-modal" onClick={e => e.stopPropagation()}>
              <div className="claude-plan-modal-header">
                <span className="claude-tool-name" style={{ marginRight: 4 }}>Turn {callNum}</span>
                <span className="claude-tool-badge" style={{ marginRight: 6 }}>{entry.calls} calls</span>
                <span className="claude-plan-modal-title" style={{ fontSize: 12, color: '#999' }}>
                  {entry.pct}% cache · {fmtTokens(entry.totalInput)} input · {fmtTokens(entry.outputTokens || 0)} output
                  {entry.firstTokenMs !== undefined ? ` · TTFT ${(entry.firstTokenMs / 1000).toFixed(2)}s` : ''}
                  {entry.durationMs !== undefined ? ` · turn ${(entry.durationMs / 1000).toFixed(2)}s` : ''}
                </span>
                <span className="claude-subagent-meta">
                  {turnMsgs.length} messages
                  {entry.timestamp ? ` · ${new Date(entry.timestamp).toLocaleTimeString()}` : ''}
                </span>
                <button className="claude-plan-modal-close" onClick={() => setCacheEntryModal(null)}>&times;</button>
              </div>
              <div className="claude-subagent-body">
                <div className="claude-messages claude-timeline">
                  {turnMsgs.length === 0 ? (
                    <div style={{ color: '#666', padding: '16px', textAlign: 'center' }}>
                      No messages captured for this turn (messages may have been archived).
                    </div>
                  ) : turnMsgs.map((item, i) => renderMessage(item, i))}
                </div>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Subagent Modal */}
      {taskModal && (() => {
        const existingMsgs = subagentMessagesRef.current.get(taskModal.taskId) || []
        const taskMsgs = existingMsgs
        const streamText = subagentStreamingText.get(taskModal.taskId) || ''
        const streamThink = subagentStreamingThinking.get(taskModal.taskId) || ''
        const parentTask = allMessages.find(m => isToolCall(m) && m.id === taskModal.taskId) as ClaudeToolCall | undefined
        const isRunning = parentTask?.status === 'running'
        // Force re-render dependency
        void taskModalTick

        return (
          <div className="claude-plan-overlay" onClick={() => setTaskModal(null)}>
            <div className="claude-plan-modal claude-subagent-modal" onClick={e => e.stopPropagation()}>
              <div className="claude-plan-modal-header">
                {isRunning && <span className="claude-active-task-dot" />}
                <span className="claude-tool-name" style={{ marginRight: 4 }}>Task</span>
                {taskModal.subagentType && <span className="claude-tool-badge" style={{ marginRight: 6 }}>{taskModal.subagentType}</span>}
                <span className="claude-plan-modal-title">{taskModal.label}</span>
                <span className="claude-subagent-meta">
                  {taskMsgs.length} messages
                  {parentTask && parentTask.timestamp > 0 && <> · {parentTask.status === 'running'
                    ? <TaskElapsed clock={clock} timestamp={parentTask.timestamp} />
                    : formatElapsed(parentTask.timestamp)}</>}
                </span>
                <button className="claude-plan-modal-close" onClick={() => setTaskModal(null)}>&times;</button>
              </div>
              <div className="claude-subagent-body" ref={el => {
                if (!el) return
                const body = el
                // Auto-scroll to bottom when content updates
                const isNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 80
                if (isNearBottom) {
                  requestAnimationFrame(() => { body.scrollTop = body.scrollHeight })
                }
              }}>
                <div className="claude-messages claude-timeline">
                  {taskMsgs.map((item, i) => renderMessage(item, i))}
                  {isRunning && streamThink && (
                    <div className="tl-item">
                      <div className="tl-dot dot-thinking" />
                      <div className="tl-content">
                        <ReasoningSummary text={streamThink} cwd={markdownCwd} className="claude-thinking-content claude-thinking-subagent" />
                      </div>
                    </div>
                  )}
                  {isRunning && streamText && (
                    <div className="tl-item">
                      <div className="tl-dot dot-running" />
                      <div className="tl-content">
                        <div className="claude-assistant-text"><LinkedText text={streamText} /></div>
                      </div>
                    </div>
                  )}
                  {isRunning && !streamText && !streamThink && taskMsgs.length === 0 && (
                    <div className="tl-item">
                      <div className="tl-dot dot-thinking" />
                      <div className="tl-content claude-thinking">
                        <span className="claude-thinking-text">{t('claude.thinking')}</span>
                        <span className="claude-thinking-dots"><span>.</span><span>.</span><span>.</span></span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Prompt History Modal */}
      {showPromptHistory && (() => {
        const userPrompts = allMessages
          .filter(m => !isToolCall(m) && (m as ClaudeMessage).role === 'user') as ClaudeMessage[]
        return (
          <div className="claude-plan-overlay" onClick={() => setShowPromptHistory(false)}>
            <div className="claude-plan-modal claude-prompt-history-modal" onClick={e => e.stopPropagation()}>
              <div className="claude-plan-modal-header">
                <span className="claude-plan-modal-title">Prompt History ({userPrompts.length})</span>
                <button
                  className="claude-prompt-history-copy"
                  onClick={() => {
                    const text = userPrompts.map((m, i) => `--- Prompt ${i + 1} ---\n${m.content}`).join('\n\n')
                    navigator.clipboard.writeText(text)
                  }}
                  title={t('claude.copyAllPrompts')}
                >copy all</button>
                <button className="claude-plan-modal-close" onClick={() => setShowPromptHistory(false)}>&times;</button>
              </div>
              <div className="claude-prompt-history-list">
                {userPrompts.length === 0 ? (
                  <div className="claude-prompt-history-empty">No prompts yet</div>
                ) : userPrompts.map((m, i) => (
                  <div key={m.id} className="claude-prompt-history-item">
                    <div className="claude-prompt-history-header">
                      <span className="claude-prompt-history-index">#{i + 1}</span>
                      {m.timestamp > 0 && <span className="claude-prompt-history-time">{formatFullTimestamp(m.timestamp)}</span>}
                      <button
                        className="claude-prompt-history-copy-one"
                        onClick={() => navigator.clipboard.writeText(m.content)}
                        title={t('claude.copyThisPrompt')}
                      >copy</button>
                      <button
                        className="claude-prompt-history-rewind-one"
                        onClick={() => handleRewindToPrompt(i, userPrompts.length)}
                        title={`Rewind to before this prompt (removes ${userPrompts.length - i} prompt(s) and responses)`}
                        disabled={isStreaming}
                      >↶ rewind</button>
                    </div>
                    <pre className="claude-prompt-history-content">{m.content}</pre>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )
      })()}

      {/* Status line — always visible, visually attached to input-area when present */}
      {(() => {
        const fmtRemaining = (d: Date) => {
          const ms = d.getTime() - Date.now()
          if (ms <= 0) return '0m'
          const h = Math.floor(ms / 3600000)
          const m = Math.floor((ms % 3600000) / 60000)
          return h > 24 ? `${Math.floor(h / 24)}d${h % 24}h` : h > 0 ? `${h}h${m}m` : `${m}m`
        }

        const renderers: Record<string, () => React.ReactNode | null> = {
          sessionId: () => (
            <span key="sessionId" className="claude-statusline-item claude-statusline-clickable"
              onClick={() => {
                setShowResumeList(true)
              }}
              title={sessionMeta?.sdkSessionId
                ? `Codex Session: ${sessionMeta.sdkSessionId}\nPanel: ${sessionId}\nClick to restore`
                : `Panel: ${sessionId}\nClick to restore`}
            >
              {sessionMeta?.sdkSessionId ? sessionMeta.sdkSessionId.slice(0, 8) : sessionId.slice(0, 8)}
            </span>
          ),
          gitBranch: () => !gitBranch ? null : (
            <span key="gitBranch" className="claude-statusline-item">[{gitBranch}]</span>
          ),
          model: () => {
            const model = sessionMeta?.model || currentModel
            if (!model) return null
            return (
              <span key="model" className="claude-statusline-item" title={`model: ${model}`}>
                {displayNameForPanelModel(model)}{codexBlueSuffix(model, blueModels, sessionMeta)}
              </span>
            )
          },
          effort: () => {
            const effort = persistent ? '∞ Persistent' : sessionMeta?.effort || effortLevel
            if (!effort) return null
            return <span key="effort" className="claude-statusline-item" title={`effort: ${effort}`}>{effort}</span>
          },
          sandbox: () => {
            if (!isCodexSession) return null
            const mode = sessionMeta?.codexSandboxMode || codexSandboxMode
            if (!mode) return null
            return <span key="sandbox" className="claude-statusline-item" title={`sandbox: ${mode}`}>{mode}</span>
          },
          approval: () => {
            if (!isCodexSession) return null
            const policy = sessionMeta?.codexApprovalPolicy || codexApprovalPolicy
            if (!policy) return null
            return <span key="approval" className="claude-statusline-item" title={`approval: ${policy}`}>{policy}</span>
          },
          tokens: () => {
            if (!sessionMeta) return null
            const visibleTokens = sessionMeta.contextTokens || (sessionMeta.inputTokens + sessionMeta.outputTokens)
            if (isCodexSession && visibleTokens <= 0) return null
            return (
              <span key="tokens" className="claude-statusline-item claude-statusline-clickable" title={`context: ${visibleTokens.toLocaleString()} tok\ncumulative in: ${sessionMeta.inputTokens.toLocaleString()} / out: ${sessionMeta.outputTokens.toLocaleString()}\nclick to show context breakdown`}
                onClick={() => { host.claude.getContextUsage(sessionId).then(u => { if (u) setContextUsagePopup(u) }).catch(() => {}) }}>
                {visibleTokens.toLocaleString()} tok
              </span>
            )
          },
          turns: () => !sessionMeta || sessionMeta.numTurns <= 0 ? null : (
            <span key="turns" className="claude-statusline-item">{sessionMeta.numTurns} turns</span>
          ),
          duration: () => !sessionMeta || sessionMeta.durationMs <= 0 ? null : (
            <span key="duration" className="claude-statusline-item">{(sessionMeta.durationMs / 1000).toFixed(1)}s</span>
          ),
          contextPct: () => {
            if (!sessionMeta || sessionMeta.contextWindow <= 0) return null
            const ctxTokens = sessionMeta.contextTokens || (sessionMeta.inputTokens + sessionMeta.outputTokens)
            if (isCodexSession && ctxTokens <= 0) return null
            const pct = Math.round((ctxTokens / sessionMeta.contextWindow) * 100)
            const ctxColor = pct >= 80 ? '#e05252' : pct >= 50 ? '#e6a700' : '#89ca78'
            return (
              <span key="contextPct" className="claude-statusline-item claude-statusline-clickable" style={{ color: ctxColor }} title={`context: ${ctxTokens.toLocaleString()} / ${sessionMeta.contextWindow.toLocaleString()} tokens\ntotal: ${(sessionMeta.inputTokens + sessionMeta.outputTokens).toLocaleString()} tok\nclick to show context breakdown`}
                onClick={() => { host.claude.getContextUsage(sessionId).then(u => { if (u) setContextUsagePopup(u) }).catch(() => {}) }}>
                ctx {pct}%
              </span>
            )
          },
          cost: () => !sessionMeta || sessionMeta.totalCost <= 0 ? null : (
            <span key="cost" className="claude-statusline-item">${sessionMeta.totalCost.toFixed(4)}</span>
          ),
          workspace: () => {
            const ws = workspaceId ? workspaceStore.getState().workspaces.find(w => w.id === workspaceId) : null
            return ws ? <span key="workspace" className="claude-statusline-item">{ws.alias || ws.name}</span> : null
          },
          usage5h: () => {
            const rl = rateLimits['five_hour']
            if (!rl || rl.utilization == null) return null
            const pct = Math.round(rl.utilization * 100)
            const color = pct >= 80 ? '#e05252' : pct >= 50 ? '#e6a700' : '#89ca78'
            return <span key="usage5h" className="claude-statusline-item" style={{ color }} title={`5h usage: ${pct}%`}>5h:{pct}%</span>
          },
          usage5hReset: () => {
            const rl = rateLimits['five_hour']
            if (!rl) return null
            const resetLabel = new Date(rl.resetsAt).toLocaleString(i18n.language, {
              weekday: 'long', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
            })
            return <span key="usage5hReset" className="claude-statusline-item" title={`5h reset: ${resetLabel}`}>↻{fmtRemaining(new Date(rl.resetsAt))}</span>
          },
          usage7d: () => {
            const rl = rateLimits['seven_day']
            if (!rl || rl.utilization == null) return null
            const pct = Math.round(rl.utilization * 100)
            const color = pct >= 80 ? '#e05252' : pct >= 50 ? '#e6a700' : '#89ca78'
            return <span key="usage7d" className="claude-statusline-item" style={{ color }} title={`7d usage: ${pct}%`}>7d:{pct}%</span>
          },
          usage7dReset: () => {
            const rl = rateLimits['seven_day']
            if (!rl) return null
            const resetLabel = new Date(rl.resetsAt).toLocaleString(i18n.language, {
              weekday: 'long', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
            })
            return <span key="usage7dReset" className="claude-statusline-item" title={`7d reset: ${resetLabel}`}>↻{fmtRemaining(new Date(rl.resetsAt))}</span>
          },
          maxOut: () => !sessionMeta || !sessionMeta.maxOutputTokens ? null : (
            <span key="maxOut" className="claude-statusline-item" title={`Max output: ${sessionMeta.maxOutputTokens.toLocaleString()} tokens`}>
              maxOut:{(sessionMeta.maxOutputTokens / 1000).toFixed(0)}k
            </span>
          ),
          cacheEff: () => {
            if (!sessionMeta || sessionMeta.inputTokens <= 0) return null
            const cacheRead = sessionMeta.cacheReadTokens || 0
            const totalInput = sessionMeta.inputTokens
            const currentPct = Math.round((cacheRead / totalInput) * 100)
            // Color is determined by the lowest reading >= 50k in last 20
            const hist = cacheHistoryRef.current
            const significant = hist.filter(h => h.totalInput >= 50000)
            const lowest = significant.length > 0
              ? significant.reduce((min, h) => h.pct < min.pct ? h : min, significant[0])
              : null
            const colorPct = lowest ? lowest.pct : currentPct
            const color = colorPct >= 70 ? '#89ca78' : colorPct >= 40 ? '#e6a700' : '#e05252'
            const belowCount = significant.filter(h => h.pct < 50).length
            const lowestTip = lowest ? `\nlowest: ${lowest.pct}% (read:${lowest.cacheRead.toLocaleString()} write:${lowest.cacheCreate.toLocaleString()})` : ''
            const belowTip = significant.length > 0 ? `\n<50%: ${belowCount}/${significant.length}` : ''
            return (
              <span key="cacheEff" className="claude-statusline-item claude-statusline-clickable" style={{ color }}
                title={`current: ${currentPct}% (read:${cacheRead.toLocaleString()} write:${(sessionMeta.cacheCreationTokens || 0).toLocaleString()})${lowestTip}${belowTip}\nclick for history`}
                onClick={() => setShowCacheHistory(true)}>
                cache:{currentPct}%
              </span>
            )
          },
          prompts: () => (
            <span key="prompts" className="claude-statusline-item claude-statusline-clickable"
              onClick={() => setShowPromptHistory(true)} title={t('claude.viewPromptHistory')}>{t('claude.prompts')}</span>
          ),
        }

        const renderZone = (align: 'left' | 'center' | 'right') => {
          const items = statuslineConfig.filter(c => c.visible && (c.align || 'left') === align)
          const nodes: React.ReactNode[] = []
          for (const item of items) {
            let node = renderers[item.id]?.()
            if (!node) continue
            // Apply color directly on the element via cloneElement to override class-based colors
            if (item.color && isValidElement(node)) {
              node = cloneElement(node, { style: { ...(node.props.style || {}), color: item.color } })
            }
            nodes.push(node)
            if (item.separatorAfter) nodes.push(<span key={`sep-${item.id}`} className="claude-statusline-sep">&middot;</span>)
          }
          return nodes
        }

        const hasCenter = statuslineConfig.some(c => c.visible && c.align === 'center')
        const hasRight = statuslineConfig.some(c => c.visible && c.align === 'right')

        return (
          <div className={`claude-statusline-bar${!pendingPermission && !pendingQuestion && !showResumeList && !showModelList ? ' attached' : ''}`}>
            <div className="claude-statusline">
              <div className="claude-statusline-left">{renderZone('left')}</div>
              {hasCenter && <div className="claude-statusline-center">{renderZone('center')}</div>}
              {hasRight && <div className="claude-statusline-right">{renderZone('right')}</div>}
            </div>
          </div>
        )
      })()}
      {contextMenu && (
        <div
          className="claude-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="claude-context-menu-item"
            onClick={() => { setContextMenu(null); forceScrollToBottom() }}
          >
            {t('claude.scrollToBottom')}
          </button>
        </div>
      )}
    </div>
  )
})
