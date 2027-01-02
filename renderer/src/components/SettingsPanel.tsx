import { host } from '../host-api'
import { useState, useEffect, useCallback, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import i18next from 'i18next'
import QRCode from 'qrcode'
import type { AppSettings, ShellType, FontType, ColorPresetId, StatuslineItemConfig, LanguageCode, ClaudeEffortMode, CodexEffortLevel } from '../types'
import { FONT_OPTIONS, COLOR_PRESETS, SHELL_OPTIONS, STATUSLINE_ITEMS, CLAUDE_EFFORT_MODES, CODEX_EFFORT_LEVELS } from '../types'
import { settingsStore, parseStatuslineTemplate, exportStatuslineTemplate } from '../stores/settings-store'
import { EnvVarEditor } from './EnvVarEditor'
import { AgentPresetId, getVisiblePresets } from '../types/agent-presets'
import { buildConnectionUrl } from '../utils/connection-url'
import { checkUpdatesNow, getUpdateState, subscribeUpdate } from '../lib/auto-update'
import { CLAUDE_BUILTIN_MODELS } from '../utils/claude-model-presets'
import { useCodexBlueModels } from '../hooks/useCodexBlueModels'
import { CODEX_MODELS, codexBlueSuffix } from '../utils/codex-models'
import { LoginDialog } from './LoginDialog'
import { formatAuthErrorMessage } from '../utils/error-message'
import { ProvidersSettings } from './ProvidersSettings'
import { isPresetEnabled, listProviders, resolveDefaultAgentPreset } from '../../../shared/providers.mjs'

interface SettingsPanelProps {
  onClose: () => void
  isRemoteProfile?: boolean
  remoteOrigin?: string | null
}

// Check if a font is available using CSS Font Loading API
const checkFontAvailable = (fontFamily: string): boolean => {
  // Extract the primary font name (first in the list)
  const fontName = fontFamily.split(',')[0].trim().replace(/['"]/g, '')
  if (fontName === 'monospace') return true

  try {
    return document.fonts.check(`12px "${fontName}"`)
  } catch {
    return false
  }
}

interface RemoteServerStatus {
  running: boolean
  port: number | null
  fingerprint: string | null
  bindInterface: 'localhost' | 'tailscale' | 'all' | null
  boundHost: string | null
  clients: {
    label: string
    windowId?: string | null
    clientInfo?: {
      appName?: string
      appVersion?: string
      deviceId?: string
      deviceName?: string
      label?: string
      model?: string
      osVersion?: string
      platform?: string
    } | null
    connectedAt: number
    connected?: boolean
    disconnectedAt?: number
  }[]
}

type BindInterface = 'localhost' | 'tailscale' | 'all'

interface RemoteClientStatus {
  connected: boolean
  info: { host: string; port: number } | null
}

interface CxDetectionStatus {
  enabled: boolean
  detected: boolean
  path?: string
  version?: string
  cacheDir: string
  error?: string
}

type RuntimeTool = 'node' | 'codex' | 'claude'
type RuntimeState = 'ready' | 'missing' | 'installing' | 'broken'
type RuntimeSource = 'managed' | 'system' | 'bundled' | 'missing'

interface RuntimeItemStatus {
  tool: RuntimeTool
  state: RuntimeState
  source: RuntimeSource
  path?: string
  version?: string
  message?: string
  canInstallManaged: boolean
  pinnedVersion?: string | null
  managedStale?: boolean
}

interface RuntimeStatus {
  node: RuntimeItemStatus
  codex: RuntimeItemStatus
  claude: RuntimeItemStatus
}

interface RuntimeInstallResult {
  tool: RuntimeTool
  ok: boolean
  status: RuntimeItemStatus
  message?: string
}

type SettingsTab = 'general' | 'agent' | 'remote' | 'providers' | 'runtime' | 'advanced'
const CUSTOM_MODEL_OPTION = '__custom_model__'

export function SettingsPanel({ onClose, isRemoteProfile = false, remoteOrigin = null }: SettingsPanelProps) {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<SettingsTab>('general')
  const [settings, setSettings] = useState<AppSettings>(settingsStore.getSettings())
  const [rateLimitResumeSaving, setRateLimitResumeSaving] = useState(false)
  const [rateLimitResumeError, setRateLimitResumeError] = useState('')
  const [blueSaving, setBlueSaving] = useState(false)
  const [blueError, setBlueError] = useState('')
  const blueModels = useCodexBlueModels(activeTab === 'agent' && settings.codexBlueMode === true)
  const [fastModeSaving, setFastModeSaving] = useState(false)
  const [fastModeError, setFastModeError] = useState('')
  const [availableFonts, setAvailableFonts] = useState<Set<FontType>>(new Set())

  // Remote server state
  const [serverStatus, setServerStatus] = useState<RemoteServerStatus>({ running: false, port: null, fingerprint: null, bindInterface: null, boundHost: null, clients: [] })
  const [serverPort, setServerPort] = useState(String(settings.remoteServerPort || 9876))
  const [serverToken, setServerToken] = useState<string | null>(null)
  const [serverTokenFingerprint, setServerTokenFingerprint] = useState<string | null>(null)
  const [bindInterface, setBindInterface] = useState<BindInterface>(settings.remoteServerBindInterface || 'localhost')
  const [clientStatus, setClientStatus] = useState<RemoteClientStatus>({ connected: false, info: null })

  const [cxStatus, setCxStatus] = useState<CxDetectionStatus | null>(null)
  const [cxDetecting, setCxDetecting] = useState(false)
  const [codexUnifiedInfo, setCodexUnifiedInfo] = useState<string | null>(null)
  const [fuguStatus, setFuguStatus] = useState<{ providerConfigured: boolean; keyConfigured: boolean; codexHome: string | null } | null>(null)
  const [fuguKey, setFuguKey] = useState('')
  const [fuguSaving, setFuguSaving] = useState(false)
  const [fuguMsg, setFuguMsg] = useState<string | null>(null)
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatus | null>(null)
  const updateState = useSyncExternalStore(subscribeUpdate, getUpdateState)
  const [runtimeLoading, setRuntimeLoading] = useState(false)
  const [runtimeInstallingTool, setRuntimeInstallingTool] = useState<RuntimeTool | null>(null)
  const [runtimeClearing, setRuntimeClearing] = useState(false)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [runtimeNotice, setRuntimeNotice] = useState<string | null>(null)

  // QR code state
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [qrInfo, setQrInfo] = useState<{ url: string; mode: string } | null>(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [qrError, setQrError] = useState<string | null>(null)
  const [qrAddresses, setQrAddresses] = useState<{ ip: string; mode: string; label: string }[]>([])
  const [qrToken, setQrToken] = useState<string | null>(null)
  const [qrFingerprint, setQrFingerprint] = useState<string | null>(null)
  const [qrPort, setQrPort] = useState<number>(9876)
  const [qrContext, setQrContext] = useState<{ windowId?: string | null } | undefined>(undefined)

  // One-shot connection URL — for `bind=all` we need a usable host (not 0.0.0.0),
  // so we resolve it on-demand via tunnel.getConnection().
  const [connectionUrlHost, setConnectionUrlHost] = useState<string | null>(null)

  // Statusline config state
  const [slItems, setSlItems] = useState<StatuslineItemConfig[]>(settingsStore.getStatuslineItems())
  const [slDragId, setSlDragId] = useState<string | null>(null)
  const [slDropId, setSlDropId] = useState<string | null>(null)
  const [slDropPos, setSlDropPos] = useState<'before' | 'after'>('before')
  const [slImporting, setSlImporting] = useState(false)
  const [slImportText, setSlImportText] = useState('')

  // Account switching state
  const [accounts, setAccounts] = useState<{ id: string; email: string; subscriptionType?: string; isDefault: boolean; createdAt: number }[]>([])
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null)
  const [switchWarningShown, setSwitchWarningShown] = useState(false)
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [accountLoginOpen, setAccountLoginOpen] = useState(false)
  const [accountSwitchingId, setAccountSwitchingId] = useState<string | null>(null)
  const [accountRemovingId, setAccountRemovingId] = useState<string | null>(null)
  const [accountStatusMsg, setAccountStatusMsg] = useState('')
  const [accountStatusIsError, setAccountStatusIsError] = useState(false)

  // Get current platform for filtering shell options
  const platform = host.platform || 'darwin'
  const platformShellOptions = SHELL_OPTIONS.filter(opt => opt.platforms.includes(platform))
  const isDebugMode = host.debug.isDebugMode === true
  const providerOptions = settingsStore.providerToggleOptions()
  const claudeAccountsEnabled = listProviders().some(p => p.auth === 'claude-oauth' && settingsStore.isProviderEnabled(p.id))
  const codexKeyEnabled = listProviders().some(p => p.apiKeyStore === 'codex-env' && settingsStore.isProviderEnabled(p.id))
  const visibleAgentPresets = getVisiblePresets(isDebugMode)
    .filter(p => p.id !== 'none' && isPresetEnabled(p.id, settings.providers, providerOptions))
  const defaultAgentValue = visibleAgentPresets.some(p => p.id === settings.defaultAgent)
    ? settings.defaultAgent
    : resolveDefaultAgentPreset(settings.defaultAgent, settings.providers, providerOptions)
  const openExternal = useCallback((url: string) => {
    Promise.resolve(host.shell.openExternal(url)).catch(() => window.open(url))
  }, [])
  const handleOpenLogsFolder = useCallback(() => {
    Promise.resolve(host.debug.openLogsFolder()).catch(error => {
      host.debug.log?.('[SettingsPanel] Failed to open logs folder:', String(error))
    })
  }, [])

  useEffect(() => {
    return settingsStore.subscribe(() => {
      setSettings(settingsStore.getSettings())
    })
  }, [])

  // Codex Fugu (Sakana) config status — debug-only feature.
  useEffect(() => {
    if (activeTab !== 'providers' || !codexKeyEnabled) return
    host.codex.fuguStatus().then(setFuguStatus).catch(() => {})
  }, [activeTab, codexKeyEnabled])

  useEffect(() => {
    if (serverStatus.running) return
    setServerPort(String(settings.remoteServerPort || 9876))
    setBindInterface(settings.remoteServerBindInterface || 'localhost')
  }, [settings.remoteServerPort, settings.remoteServerBindInterface, serverStatus.running])

  const refreshCxStatus = useCallback(async () => {
    setCxDetecting(true)
    try {
      const status = await host.settings.detectCx()
      setCxStatus(status)
    } finally {
      setCxDetecting(false)
    }
  }, [])

  const refreshRuntimeStatus = useCallback(async (options?: { clearError?: boolean }) => {
    setRuntimeLoading(true)
    if (options?.clearError !== false) setRuntimeError(null)
    try {
      const status = await host.runtime.getStatus() as RuntimeStatus | null
      setRuntimeStatus(status)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setRuntimeError(message)
      host.debug.log?.('[SettingsPanel] Failed to load runtime status:', message)
    } finally {
      setRuntimeLoading(false)
    }
  }, [])

  useEffect(() => {
    if (activeTab !== 'agent') return
    refreshCxStatus().catch(() => { /* ignore */ })
  }, [activeTab, settings.cxBinaryPath, settings.cxSemanticNavigationEnabled, refreshCxStatus])

  useEffect(() => {
    if (activeTab !== 'runtime') return
    refreshRuntimeStatus().catch(() => { /* ignore */ })
  }, [activeTab, refreshRuntimeStatus])

  useEffect(() => {
    return host.runtime.onChanged(() => {
      if (activeTab !== 'runtime' || runtimeInstallingTool !== null || runtimeClearing) return
      void refreshRuntimeStatus({ clearError: false })
    })
  }, [activeTab, refreshRuntimeStatus, runtimeClearing, runtimeInstallingTool])

  // Check font availability on mount
  useEffect(() => {
    const checkFonts = async () => {
      // Wait for fonts to be loaded
      await document.fonts.ready

      const available = new Set<FontType>()
      for (const font of FONT_OPTIONS) {
        if (font.id === 'system' || font.id === 'custom' || checkFontAvailable(font.fontFamily)) {
          available.add(font.id)
        }
      }
      setAvailableFonts(available)
    }
    checkFonts()
  }, [])

  // Load accounts when account switching is enabled
  const loadAccounts = useCallback(async () => {
    if (settingsStore.getSettings().accountSwitching === false) return
    setAccountsLoading(true)
    try {
      let result = await host.claude.accountList()
      setAccounts(result.accounts)
      setActiveAccountId(result.activeAccountId)
      setSwitchWarningShown(result.switchWarningShown)
      // Importing touches the credential keychain. Do it only for first-time
      // account setup; a plain settings open should stay metadata-only.
      const imported = result.accounts.length === 0
        ? await host.claude.accountImportCurrent()
        : null
      if (imported) {
        result = await host.claude.accountList()
        setAccounts(result.accounts)
        setActiveAccountId(result.activeAccountId)
        setSwitchWarningShown(result.switchWarningShown)
      }
    } catch (e) {
      host.debug.log?.(`[SettingsPanel] Failed to load accounts: ${formatAuthErrorMessage(e, 'Unknown account error')}`)
    }
    setAccountsLoading(false)
  }, [])

  useEffect(() => {
    if (activeTab !== 'providers') return
    if (claudeAccountsEnabled && settings.accountSwitching !== false) {
      loadAccounts()
    } else {
      setAccountStatusMsg('')
      setAccountStatusIsError(false)
      setAccountsLoading(false)
    }
  }, [activeTab, loadAccounts, settings.accountSwitching, claudeAccountsEnabled])

  const handleAccountSwitch = async (accountId: string) => {
    if (accountId === activeAccountId) return
    setAccountStatusMsg('')
    setAccountStatusIsError(false)
    if (!switchWarningShown) {
      const confirmed = confirm(t('settings.accountSwitchingWarning'))
      if (!confirmed) return
      // Best effort: only records that the warning was acknowledged. Letting it
      // throw here would reject out of an un-awaited onClick, dropping the
      // switch with no spinner and no error.
      try {
        await host.claude.accountMarkWarningShown()
      } catch (e) {
        host.debug.log?.(`[SettingsPanel] Could not record the switch warning: ${e}`)
      }
      setSwitchWarningShown(true)
    }
    setAccountSwitchingId(accountId)
    try {
      const success = await host.claude.accountSwitch(accountId)
      if (success) {
        setActiveAccountId(accountId)
        setAccountStatusMsg(t('settings.accountSwitchingSwitched'))
        setAccountStatusIsError(false)
        await loadAccounts()
        window.dispatchEvent(new CustomEvent('claude-account-switched'))
      } else {
        setAccountStatusMsg(t('settings.accountSwitchingMissingCredential'))
        setAccountStatusIsError(true)
      }
    } catch (e) {
      host.debug.log?.(`[SettingsPanel] Account switch failed: ${e}`)
      setAccountStatusMsg(t('settings.accountSwitchingSwitchFailed', { error: e instanceof Error ? e.message : t('common.unknownError', 'unknown error') }))
      setAccountStatusIsError(true)
    } finally {
      setAccountSwitchingId(null)
    }
  }

  const handleAccountRemove = async (accountId: string) => {
    const account = accounts.find(a => a.id === accountId)
    if (!account) return
    const confirmed = confirm(t('settings.accountSwitchingRemoveConfirm', { email: account.email }))
    if (!confirmed) return
    setAccountRemovingId(accountId)
    setAccountStatusMsg('')
    setAccountStatusIsError(false)
    try {
      const success = await host.claude.accountRemove(accountId)
      if (success) {
        await loadAccounts()
      } else {
        setAccountStatusMsg(t('settings.accountSwitchingRemoveFailed'))
        setAccountStatusIsError(true)
      }
    } catch (e) {
      host.debug.log?.(`[SettingsPanel] Account remove failed: ${e}`)
      setAccountStatusMsg(t('settings.accountSwitchingError', { error: e instanceof Error ? e.message : t('common.unknownError', 'unknown error') }))
      setAccountStatusIsError(true)
    } finally {
      setAccountRemovingId(null)
    }
  }

  // `claude auth login` redirects to a hosted callback page rather than a
  // localhost port, so nothing here can observe completion — the user pastes the
  // code back through the sign-in dialog. The host opens the browser itself (see
  // claude_auth_login_start), and registers the new account on success.
  const handleAccountLoginNew = () => {
    setAccountStatusMsg('')
    setAccountStatusIsError(false)
    setAccountLoginOpen(true)
  }

  const handleAccountLoginSuccess = async () => {
    setAccountLoginOpen(false)
    await loadAccounts()
    setAccountStatusMsg(t('settings.accountSwitchingAccountAdded'))
    setAccountStatusIsError(false)
    // Refresh the workspace account chip, which is rendered outside this panel.
    window.dispatchEvent(new CustomEvent('claude-account-switched', { detail: {} }))
  }

  const handleShellChange = (shell: ShellType) => {
    settingsStore.setShell(shell)
  }

  const handleCustomPathChange = (path: string) => {
    settingsStore.setCustomShellPath(path)
  }

  const handleFontSizeChange = (size: number) => {
    settingsStore.setFontSize(size)
  }

  const handleFontFamilyChange = (fontFamily: FontType) => {
    settingsStore.setFontFamily(fontFamily)
  }

  const handleCustomFontFamilyChange = (customFontFamily: string) => {
    settingsStore.setCustomFontFamily(customFontFamily)
  }

  const handleColorPresetChange = (colorPreset: ColorPresetId) => {
    settingsStore.setColorPreset(colorPreset)
  }

  const handleCustomBackgroundColorChange = (color: string) => {
    settingsStore.setCustomBackgroundColor(color)
  }

  const handleCustomForegroundColorChange = (color: string) => {
    settingsStore.setCustomForegroundColor(color)
  }

  const handleCustomCursorColorChange = (color: string) => {
    settingsStore.setCustomCursorColor(color)
  }

  // Load remote status on mount and poll
  useEffect(() => {
    const refresh = async () => {
      const ss = await host.remote.serverStatus()
      setServerStatus(ss)
      const cs = await host.remote.clientStatus()
      setClientStatus(cs)
    }
    refresh()
    const interval = setInterval(refresh, 3000)
    return () => clearInterval(interval)
  }, [])

  // Resolve a usable host and token for the connection URL. boundHost is the
  // literal listen address — for `bind=all` that's `0.0.0.0`, which clients
  // can't connect to, so fall back to enumerating real interfaces. If the
  // server was auto-started or started by another window, serverStatus does
  // not include the persisted token, so tunnel.getConnection fills it in.
  useEffect(() => {
    if (!serverStatus.running || !serverStatus.boundHost) {
      setConnectionUrlHost(null)
      setServerToken(null)
      setServerTokenFingerprint(null)
      return
    }
    const bh = serverStatus.boundHost
    const needsResolvedHost = bh === '0.0.0.0' || bh === '::'
    const tokenMatchesServer = !!serverToken && serverTokenFingerprint === serverStatus.fingerprint
    if (!needsResolvedHost && tokenMatchesServer) {
      setConnectionUrlHost(bh)
      return
    }
    let cancelled = false
    host.tunnel.getConnection().then(result => {
      if (cancelled) return
      if ('error' in result || !result.addresses?.length) {
        setConnectionUrlHost(bh)
        return
      }
      if (result.token) {
        setServerToken(result.token)
        setServerTokenFingerprint(result.fingerprint || serverStatus.fingerprint || null)
      }
      setConnectionUrlHost(result.addresses[0].ip)
    }).catch(() => { if (!cancelled) setConnectionUrlHost(bh) })
    return () => { cancelled = true }
  }, [serverStatus.running, serverStatus.boundHost, serverStatus.port, serverStatus.fingerprint, serverToken, serverTokenFingerprint])

  const connectionUrl = (() => {
    if (!serverStatus.running || !serverStatus.port || !serverStatus.fingerprint || !serverToken) return null
    const host = connectionUrlHost || serverStatus.boundHost
    if (!host) return null
    return buildConnectionUrl({ host, port: serverStatus.port, token: serverToken, fingerprint: serverStatus.fingerprint })
  })()

  const handleStartServer = async () => {
    const port = parseInt(serverPort) || 9876
    settingsStore.setRemoteServerPort(port)
    settingsStore.setRemoteServerBindInterface(bindInterface)
    const result = await host.remote.startServer({
      port,
      bindInterface,
    })
    if ('error' in result) {
      alert(t('settings.failedToStartServer', { error: result.error }))
    } else {
      setServerToken(result.token)
      setServerTokenFingerprint(result.fingerprint)
      setServerPort(String(result.port))
    }
    const ss = await host.remote.serverStatus()
    setServerStatus(ss)
  }

  const handleStopServer = async () => {
    await host.remote.stopServer()
    setServerToken(null)
    setServerTokenFingerprint(null)
    const ss = await host.remote.serverStatus()
    setServerStatus(ss)
  }

  const handleRotateToken = async () => {
    const confirmed = confirm(t('settings.rotateTokenConfirm', 'Change the connection token? The old token stops working immediately and all connected clients are disconnected — they must reconnect with the new token.'))
    if (!confirmed) return
    const result = await host.remote.rotateToken()
    if ('error' in result) {
      alert(t('settings.failedToRotateToken', { error: result.error }))
    } else {
      setServerToken(result.token)
      setServerTokenFingerprint(result.fingerprint)
    }
    const ss = await host.remote.serverStatus()
    setServerStatus(ss)
  }

  const generateQrForIp = useCallback(async (ip: string, mode: string, token: string, fingerprint: string, port: number, context?: { windowId?: string | null }) => {
    const url = `wss://${ip}:${port}`
    const payload = JSON.stringify({ url, token, fingerprint, mode, context })
    const dataUrl = await QRCode.toDataURL(payload, { width: 256, margin: 2 })
    setQrDataUrl(dataUrl)
    setQrInfo({ url, mode })
  }, [])

  const handleGenerateQR = useCallback(async () => {
    setQrLoading(true)
    setQrError(null)
    try {
      const result = await host.tunnel.getConnection()
      if ('error' in result) {
        setQrError(result.error)
        return
      }
      setQrAddresses(result.addresses)
      setQrToken(result.token)
      setQrFingerprint(result.fingerprint)
      setQrContext(result.context)
      const port = parseInt(result.url.split(':').pop() || '9876')
      setQrPort(port)
      await generateQrForIp(result.addresses[0].ip, result.addresses[0].mode, result.token, result.fingerprint, port, result.context)
      // Refresh server status since we may have started it
      const ss = await host.remote.serverStatus()
      setServerStatus(ss)
      if (result.token) {
        setServerToken(result.token)
        setServerTokenFingerprint(result.fingerprint || ss.fingerprint || null)
      }
    } catch (err) {
      setQrError(err instanceof Error ? err.message : String(err))
    } finally {
      setQrLoading(false)
    }
  }, [generateQrForIp])

  const handleRuntimeInstall = useCallback(async (tool: RuntimeTool) => {
    setRuntimeInstallingTool(tool)
    setRuntimeError(null)
    setRuntimeNotice(null)
    void host.debug.log('[SettingsPanel] Runtime install started', {
      tool,
      target: isRemoteProfile ? 'remote' : 'local',
      remoteOrigin,
    })
    try {
      const result = await host.runtime.install(tool) as RuntimeInstallResult
      setRuntimeStatus(current => current ? { ...current, [tool]: result.status } : current)
      if (result.ok) {
        setRuntimeNotice(result.message || t('settings.runtimeInstalled', 'Managed runtime is ready.'))
      } else {
        setRuntimeError(result.message || t('settings.runtimeInstallFailed', 'Managed runtime installation failed.'))
      }
      void host.debug.log('[SettingsPanel] Runtime install finished', {
        tool,
        ok: result.ok,
        state: result.status?.state,
        source: result.status?.source,
        message: result.message,
      })
      await refreshRuntimeStatus({ clearError: false })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setRuntimeError(message)
      void host.debug.log('[SettingsPanel] Failed to install runtime:', tool, message)
    } finally {
      setRuntimeInstallingTool(null)
    }
  }, [isRemoteProfile, refreshRuntimeStatus, remoteOrigin, t])

  const handleOpenRuntimeFolder = useCallback(() => {
    Promise.resolve(host.runtime.openRuntimeFolder()).catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      setRuntimeError(message)
      host.debug.log?.('[SettingsPanel] Failed to open runtime folder:', message)
    })
  }, [])

  const handleClearManagedRuntimes = useCallback(async () => {
    const confirmed = confirm(t('settings.runtimeClearManagedConfirm', 'Clear managed runtimes?'))
    if (!confirmed) return
    setRuntimeClearing(true)
    setRuntimeError(null)
    setRuntimeNotice(null)
    try {
      await host.runtime.clearManaged()
      setRuntimeNotice(t('settings.runtimeCleared', 'Managed runtimes were cleared.'))
      await refreshRuntimeStatus({ clearError: false })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setRuntimeError(message)
      void host.debug.log('[SettingsPanel] Failed to clear managed runtimes:', message)
    } finally {
      setRuntimeClearing(false)
    }
  }, [refreshRuntimeStatus, t])

  const terminalColors = settingsStore.getTerminalColors()

  // Claude accounts (claude-oauth): quick-switch list, add / remove accounts.
  const claudeAccountsSection = (
    <>
      <h3>{t('settings.accountSwitching')}</h3>
      <p className="settings-hint" style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
        {t('settings.accountSwitchingHint')}
      </p>
      <label className="settings-checkbox" style={{ marginBottom: '10px' }}>
        <input type="checkbox" checked={settings.accountSwitching !== false} onChange={(e) => settingsStore.setAccountSwitching(e.target.checked)} />
        {t('settings.accountSwitchingEnabled')}
      </label>
      {settings.accountSwitching !== false && (
        <div style={{ marginTop: '8px' }}>
          {accountsLoading ? (
            <p style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{t('settings.accountSwitchingImporting')}</p>
          ) : accounts.length === 0 ? (
            <p style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>{t('settings.accountSwitchingNoAccounts')}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {accounts.map(account => (
                <div key={account.id} style={{
                  display: 'flex', alignItems: 'center', gap: '8px',
                  padding: '6px 10px', borderRadius: '4px',
                  background: account.id === activeAccountId ? 'var(--bg-tertiary)' : 'transparent',
                  border: account.id === activeAccountId ? '1px solid var(--border-color)' : '1px solid transparent',
                }}>
                  <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: account.id === activeAccountId ? '#3fb950' : 'var(--text-secondary)', flexShrink: 0 }} />
                  <span style={{ fontSize: '13px', flex: 1 }}>
                    {account.email}
                    {account.subscriptionType && <span style={{ fontSize: '11px', color: 'var(--text-secondary)', marginLeft: '6px' }}>({account.subscriptionType})</span>}
                  </span>
                  {account.id === activeAccountId ? (
                    <span style={{ fontSize: '11px', color: '#3fb950', fontWeight: 500 }}>{t('settings.accountSwitchingActive')}</span>
                  ) : (
                    <>
                      <button
                        className="statusline-template-btn"
                        style={{ fontSize: '11px' }}
                        onClick={() => void handleAccountSwitch(account.id)}
                        disabled={accountSwitchingId !== null || accountRemovingId !== null}
                      >
                        {accountSwitchingId === account.id ? t('settings.accountSwitchingSwitching') : t('settings.accountSwitchingSwitch')}
                      </button>
                      {!account.isDefault && (
                        <button
                          className="statusline-template-btn"
                          style={{ fontSize: '11px', color: '#f85149' }}
                          onClick={() => void handleAccountRemove(account.id)}
                          disabled={accountSwitchingId !== null || accountRemovingId !== null}
                        >
                          {accountRemovingId === account.id ? t('settings.accountSwitchingRemoving') : t('settings.accountSwitchingRemove')}
                        </button>
                      )}
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
          <button className="statusline-template-btn" style={{ marginTop: '10px', fontSize: '12px' }} onClick={handleAccountLoginNew} disabled={accountLoginOpen}>
            {accountLoginOpen ? t('settings.accountSwitchingOpeningLoginShort') : t('settings.accountSwitchingAddAccount')}
          </button>
          {accountStatusMsg && (
            <p style={{ fontSize: '11px', color: accountStatusIsError ? '#f85149' : 'var(--text-secondary)', marginTop: '6px' }}>
              {accountStatusMsg}
            </p>
          )}
        </div>
      )}
    </>
  )

  // Fugu (Sakana): API key stored in $CODEX_HOME/.env (apiKeyStore codex-env).
  const codexEnvKeySection = (
    <div className="settings-group">
      <p className="settings-hint">
        Experimental. Writes the Sakana provider + key into ~/.codex so the
        Codex Fugu Agent (model “fugu”) can authenticate — no need to run the
        Fugu installer. Get a key at console.sakana.ai.
      </p>
      <p className="settings-hint">
        Provider: {fuguStatus?.providerConfigured ? 'configured ✓' : 'not configured'}
        {' · '}
        Key: {fuguStatus?.keyConfigured ? 'set ✓' : 'not set'}
      </p>
      <input
        type="password"
        value={fuguKey}
        autoComplete="off"
        placeholder="SAKANA_API_KEY"
        onChange={e => setFuguKey(e.target.value)}
      />
      <button
        className="settings-btn"
        disabled={fuguSaving || !fuguKey.trim()}
        onClick={() => {
          setFuguSaving(true)
          setFuguMsg(null)
          host.codex.fuguSetKey(fuguKey.trim())
            .then(s => { setFuguStatus(s); setFuguKey(''); setFuguMsg('Saved to ~/.codex (provider + key).') })
            .catch(e => setFuguMsg(e instanceof Error ? e.message : String(e)))
            .finally(() => setFuguSaving(false))
        }}
      >
        {fuguSaving ? 'Saving…' : 'Save Sakana key'}
      </button>
      {fuguMsg && <p className="settings-hint">{fuguMsg}</p>}
    </div>
  )

  const tabs: { id: SettingsTab; label: string }[] = [
    { id: 'general', label: t('settings.tabGeneral') },
    { id: 'agent', label: t('settings.tabAgent') },
    { id: 'remote', label: t('settings.tabRemote') },
    { id: 'providers', label: t('settings.tabProviders') },
    { id: 'runtime', label: t('settings.tabRuntime', 'Runtime') },
    { id: 'advanced', label: t('settings.tabAdvanced') },
  ]

  const runtimeRows = runtimeStatus
    ? [runtimeStatus.node, runtimeStatus.codex, runtimeStatus.claude]
    : []

  return (
    <div className="settings-overlay" onClick={onClose}>
      <div className="settings-panel" onClick={e => e.stopPropagation()}>
        <div className="settings-header">
          <h2>{t('settings.title')}</h2>
          <button className="close-btn" onClick={onClose}>×</button>
        </div>

        <div className="settings-tabs">
          {tabs.map(tab => (
            <button
              key={tab.id}
              className={`settings-tab-btn${activeTab === tab.id ? ' active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="settings-content">

          {/* ── GENERAL TAB ── */}
          {activeTab === 'general' && (
            <>
              <div className="settings-section">
                <h3>{t('settings.language')}</h3>
                <div className="settings-group">
                  <label>{t('settings.language')}</label>
                  <select
                    value={settings.language || 'en'}
                    onChange={e => {
                      const value = e.target.value as LanguageCode
                      settingsStore.setLanguage(value)
                      i18next.changeLanguage(value)
                    }}
                  >
                    <option value="en">English</option>
                    <option value="zh-TW">繁體中文</option>
                    <option value="zh-CN">简体中文</option>
                    <option value="ja">日本語</option>
                  </select>
                </div>
              </div>

              <div className="settings-section">
                <h3>{t('settings.updates')}</h3>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={settings.autoUpdateEnabled === true}
                      onChange={e => settingsStore.setAutoUpdateEnabled(e.target.checked)}
                    />
                    {t('settings.autoUpdate')}
                  </label>
                </div>
                <div className="settings-group">
                  <label>{t('settings.updateChannel')}</label>
                  <select
                    value={(settings.updateChannel === 'pre' && isDebugMode) ? 'pre' : 'stable'}
                    onChange={e => settingsStore.setUpdateChannel(e.target.value as 'stable' | 'pre')}
                  >
                    <option value="stable">{t('settings.channelStable')}</option>
                    {isDebugMode && <option value="pre">{t('settings.channelPre')}</option>}
                  </select>
                </div>
                <div className="settings-group">
                  <button
                    className="settings-btn"
                    onClick={() => { void checkUpdatesNow() }}
                    disabled={updateState.status === 'checking' || updateState.status === 'downloading'}
                    title={t('settings.updateCheckHint')}
                  >
                    {updateState.status === 'checking'
                      ? t('settings.updateChecking')
                      : t('settings.updateCheckNow')}
                  </button>
                  <span className="settings-inline-status">{t('settings.updateCheckHint')}</span>
                  {updateState.status === 'downloading' && (
                    <span className="settings-inline-status">
                      {updateState.total
                        ? t('update.downloadingPct', { pct: Math.round((updateState.downloaded / updateState.total) * 100) })
                        : t('update.downloading')}
                    </span>
                  )}
                  {updateState.status === 'ready' && (
                    <span className="settings-inline-status">✅ {t('update.readyBody', { version: updateState.version })}</span>
                  )}
                  {updateState.status === 'uptodate' && (
                    <span className="settings-inline-status">{t('settings.updateUpToDate')}</span>
                  )}
                  {updateState.status === 'error' && (
                    <span className="settings-inline-status settings-inline-error">⚠️ {updateState.message}</span>
                  )}
                </div>
              </div>

              <div className="settings-section">
                <h3>{t('settings.shell')}</h3>
                <div className="settings-group">
                  <label>{t('settings.defaultShell')}</label>
                  <select
                    value={settings.shell}
                    onChange={e => handleShellChange(e.target.value as ShellType)}
                  >
                    {platformShellOptions.map(opt => (
                      <option key={opt.id} value={opt.id}>{opt.name}</option>
                    ))}
                  </select>
                </div>
                {settings.shell === 'custom' && (
                  <div className="settings-group">
                    <label>{t('settings.customShellPath')}</label>
                    <input
                      type="text"
                      value={settings.customShellPath}
                      onChange={e => handleCustomPathChange(e.target.value)}
                      placeholder={platform === 'win32' ? 'C:\\path\\to\\shell.exe' : '/path/to/shell'}
                    />
                  </div>
                )}
                <div className="settings-group">
                  <label>{t('settings.defaultTerminalCount', { count: settings.defaultTerminalCount || 1 })}</label>
                  <input
                    type="range"
                    min="1"
                    max="5"
                    value={settings.defaultTerminalCount || 1}
                    onChange={e => settingsStore.setDefaultTerminalCount(Number(e.target.value))}
                  />
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.closeTerminalAfterProcessExit !== false} onChange={e => settingsStore.setCloseTerminalAfterProcessExit(e.target.checked)} />
                    {t('settings.closeTerminalAfterProcessExit')}
                  </label>
                </div>
              </div>

              <div className="settings-section">
                <h3>{t('settings.appearance')}</h3>
                <div className="settings-group">
                  <label>{t('settings.fontSize', { size: settings.fontSize })}</label>
                  <input
                    type="range"
                    min="10"
                    max="24"
                    value={settings.fontSize}
                    onChange={e => handleFontSizeChange(Number(e.target.value))}
                  />
                </div>
                <div className="settings-group">
                  <label>{t('settings.fontFamily')}</label>
                  <select
                    value={settings.fontFamily}
                    onChange={e => handleFontFamilyChange(e.target.value as FontType)}
                  >
                    {FONT_OPTIONS.map(font => (
                      <option key={font.id} value={font.id} disabled={!availableFonts.has(font.id) && font.id !== 'custom'}>
                        {font.name} {availableFonts.has(font.id) ? '✓' : t('settings.fontNotInstalled')}
                      </option>
                    ))}
                  </select>
                </div>
                {settings.fontFamily === 'custom' && (
                  <div className="settings-group">
                    <label>{t('settings.customFontName')}</label>
                    <input
                      type="text"
                      value={settings.customFontFamily}
                      onChange={e => handleCustomFontFamilyChange(e.target.value)}
                      placeholder={t('settings.customFontPlaceholder')}
                    />
                  </div>
                )}
                <div className="settings-group">
                  <label>{t('settings.colorTheme')}</label>
                  <select
                    value={settings.colorPreset}
                    onChange={e => handleColorPresetChange(e.target.value as ColorPresetId)}
                  >
                    {COLOR_PRESETS.map(preset => (
                      <option key={preset.id} value={preset.id}>{preset.name}</option>
                    ))}
                  </select>
                </div>
                {settings.colorPreset === 'custom' && (
                  <>
                    <div className="settings-group color-picker-group">
                      <label>{t('settings.backgroundColor')}</label>
                      <div className="color-input-wrapper">
                        <input type="color" value={settings.customBackgroundColor} onChange={e => handleCustomBackgroundColorChange(e.target.value)} />
                        <input type="text" value={settings.customBackgroundColor} onChange={e => handleCustomBackgroundColorChange(e.target.value)} placeholder="#1f1d1a" />
                      </div>
                    </div>
                    <div className="settings-group color-picker-group">
                      <label>{t('settings.textColor')}</label>
                      <div className="color-input-wrapper">
                        <input type="color" value={settings.customForegroundColor} onChange={e => handleCustomForegroundColorChange(e.target.value)} />
                        <input type="text" value={settings.customForegroundColor} onChange={e => handleCustomForegroundColorChange(e.target.value)} placeholder="#dfdbc3" />
                      </div>
                    </div>
                    <div className="settings-group color-picker-group">
                      <label>{t('settings.cursorColor')}</label>
                      <div className="color-input-wrapper">
                        <input type="color" value={settings.customCursorColor} onChange={e => handleCustomCursorColorChange(e.target.value)} />
                        <input type="text" value={settings.customCursorColor} onChange={e => handleCustomCursorColorChange(e.target.value)} placeholder="#dfdbc3" />
                      </div>
                    </div>
                  </>
                )}
                <div className="settings-group font-preview">
                  <label>{t('common.preview')}</label>
                  <div
                    className="font-preview-box"
                    style={{ fontFamily: settingsStore.getFontFamilyString(), fontSize: settings.fontSize, backgroundColor: terminalColors.background, color: terminalColors.foreground }}
                  >
                    $ echo "Hello World" 你好世界 0123456789
                  </div>
                </div>
              </div>

              <div className="settings-section">
                <h3>{t('settings.notifications')}</h3>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.showDockBadge !== false} onChange={e => settingsStore.setShowDockBadge(e.target.checked)} />
                    {t('settings.showDockBadge')}
                  </label>
                  <p className="settings-hint">{t('settings.showDockBadgeHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.notifyOnComplete !== false} onChange={e => settingsStore.setNotifyOnComplete(e.target.checked)} />
                    {t('settings.notifyOnComplete')}
                  </label>
                  <p className="settings-hint">{t('settings.notifyOnCompleteHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.notifySound !== false} onChange={e => settingsStore.setNotifySound(e.target.checked)} />
                    {t('settings.notifySound')}
                  </label>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.notifyOnlyBackground !== false} onChange={e => settingsStore.setNotifyOnlyBackground(e.target.checked)} />
                    {t('settings.notifyOnlyBackground')}
                  </label>
                  <p className="settings-hint">{t('settings.notifyOnlyBackgroundHint')}</p>
                </div>
              </div>
            </>
          )}

          {/* ── AGENT TAB ── */}
          {activeTab === 'agent' && (
            <>
              <div className="settings-section">
                <h3>{t('settings.agentDefaults')}</h3>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={settings.createDefaultAgentTerminal === true}
                      onChange={e => settingsStore.setCreateDefaultAgentTerminal(e.target.checked)}
                    />
                    {t('settings.createAgentTerminalByDefault')}
                  </label>
                  <p className="settings-hint">{t('settings.createAgentTerminalHint')}</p>
                </div>
                {settings.createDefaultAgentTerminal && (
                  <>
                    <div className="settings-group">
                      <label>{t('settings.defaultAgent')}</label>
                      <select
                        value={defaultAgentValue}
                        onChange={e => settingsStore.setDefaultAgent(e.target.value as AgentPresetId)}
                      >
                        {visibleAgentPresets.map(preset => (
                          <option key={preset.id} value={preset.id}>{preset.icon} {preset.name}</option>
                        ))}
                      </select>
                    </div>
                    <div className="settings-group checkbox-group">
                      <label>
                        <input
                          type="checkbox"
                          checked={settings.agentAutoCommand === true}
                          onChange={e => settingsStore.setAgentAutoCommand(e.target.checked)}
                        />
                        {t('settings.autoRunAgentCommand')}
                      </label>
                      <p className="settings-hint">{t('settings.autoRunAgentCommandHint')}</p>
                    </div>
                  </>
                )}
              </div>

              <div className="settings-section">
                <h3>{t('settings.modelAndEffort')}</h3>
                <div className="settings-group">
                  <label>{t('settings.defaultClaudeModel')}</label>
                  <select
                    value={settings.defaultClaudeModelCustom ? CUSTOM_MODEL_OPTION : settings.defaultClaudeModel || ''}
                    onChange={e => {
                      const value = e.target.value
                      const custom = value === CUSTOM_MODEL_OPTION
                      settingsStore.setDefaultClaudeModel(custom ? settings.defaultClaudeModel || '' : value, custom)
                    }}
                  >
                    <option value="">{t('settings.agentModelDefault')}</option>
                    {CLAUDE_BUILTIN_MODELS.map(model => (
                      <option key={model.value} value={model.value}>
                        {model.displayName}
                      </option>
                    ))}
                    <option value={CUSTOM_MODEL_OPTION}>{t('settings.customModel')}</option>
                  </select>
                  {settings.defaultClaudeModelCustom && (
                    <input
                      type="text"
                      value={settings.defaultClaudeModel || ''}
                      onChange={e => settingsStore.setDefaultClaudeModel(e.target.value, true)}
                      placeholder={t('settings.customModelPlaceholder')}
                    />
                  )}
                  <p className="settings-hint">{t('settings.defaultClaudeModelHint')}</p>
                </div>
                <div className="settings-group">
                  <label>{t('settings.defaultClaudeEffort')}</label>
                  <select
                    value={settings.defaultEffort || 'high'}
                    onChange={e => settingsStore.setDefaultEffort(e.target.value as ClaudeEffortMode)}
                  >
                    {CLAUDE_EFFORT_MODES.map(level => (
                      <option key={level} value={level}>
                        {level === 'ultracode' ? 'Ultracode (dynamic workflows)' : `${level.charAt(0).toUpperCase() + level.slice(1)}${level === 'max' ? ' (Opus only)' : ''}`}
                      </option>
                    ))}
                  </select>
                  <p className="settings-hint">{t('settings.defaultClaudeEffortHint')}</p>
                </div>
                <div className="settings-group">
                  <label>{t('settings.defaultCodexModel')}</label>
                  <select
                    value={settings.defaultCodexModelCustom ? CUSTOM_MODEL_OPTION : settings.defaultCodexModel || ''}
                    onChange={e => {
                      const value = e.target.value
                      const custom = value === CUSTOM_MODEL_OPTION
                      settingsStore.setDefaultCodexModel(custom ? settings.defaultCodexModel || '' : value, custom)
                    }}
                  >
                    <option value="">{t('settings.agentModelDefault')}</option>
                    {CODEX_MODELS.map(model => (
                      <option key={model.value} value={model.value}>
                        {model.displayName}{codexBlueSuffix(model.value, blueModels)}
                      </option>
                    ))}
                    <option value={CUSTOM_MODEL_OPTION}>{t('settings.customModel')}</option>
                  </select>
                  {settings.defaultCodexModelCustom && (
                    <input
                      type="text"
                      value={settings.defaultCodexModel || ''}
                      onChange={e => settingsStore.setDefaultCodexModel(e.target.value, true)}
                      placeholder={t('settings.customModelPlaceholder')}
                    />
                  )}
                  <p className="settings-hint">{t('settings.defaultCodexModelHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.codexBlueMode === true} disabled={blueSaving}
                      onChange={async e => {
                        const enabled = e.target.checked
                        setBlueSaving(true)
                        setBlueError('')
                        try { await settingsStore.setCodexBlueMode(enabled) }
                        catch (err) { setBlueError(err instanceof Error ? err.message : String(err)) }
                        finally { setBlueSaving(false) }
                      }} />
                    {t('settings.codexBlueMode')}
                  </label>
                  <p className="settings-hint">{t('settings.codexBlueModeHint')}</p>
                  {blueError && <p className="settings-hint" role="alert">{blueError}</p>}
                </div>
                <div className="settings-group">
                  <label>{t('settings.defaultCodexEffort')}</label>
                  <select
                    value={settings.defaultCodexEffort || 'high'}
                    onChange={e => settingsStore.setDefaultCodexEffort(e.target.value as CodexEffortLevel)}
                  >
                    {CODEX_EFFORT_LEVELS.map(level => (
                      <option key={level} value={level}>
                        {level.charAt(0).toUpperCase() + level.slice(1)}
                      </option>
                    ))}
                  </select>
                  <p className="settings-hint">{t('settings.defaultCodexEffortHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={settings.codexUnifiedAccounts !== false}
                      onChange={e => {
                        const enabled = e.target.checked
                        settingsStore.setCodexUnifiedAccounts(enabled)
                        if (!enabled) { setCodexUnifiedInfo(null); return }
                        void (async () => {
                          try {
                            const report = await host.codex.unifiedMigrate() as {
                              accountsRegistered?: number
                              sessionsCopied?: number
                              alreadyMigrated?: boolean
                            }
                            setCodexUnifiedInfo(report?.alreadyMigrated
                              ? t('settings.codexUnifiedAlreadyMigrated')
                              : t('settings.codexUnifiedMigrated', {
                                  accounts: report?.accountsRegistered ?? 0,
                                  sessions: report?.sessionsCopied ?? 0,
                                }))
                          } catch (error) {
                            setCodexUnifiedInfo(error instanceof Error ? error.message : String(error))
                          }
                        })()
                      }}
                    />
                    {t('settings.codexUnifiedAccounts')}
                  </label>
                  <p className="settings-hint">{t('settings.codexUnifiedAccountsHint')}</p>
                  {codexUnifiedInfo && <p className="settings-hint">{codexUnifiedInfo}</p>}
                </div>
              </div>

              <div className="settings-section">
                <h3>{t('settings.agentBehavior')}</h3>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.autoResumeAfterRateLimit === true} disabled={rateLimitResumeSaving}
                      onChange={async e => {
                        const enabled = e.target.checked
                        setRateLimitResumeSaving(true)
                        setRateLimitResumeError('')
                        try { await settingsStore.setAutoResumeAfterRateLimit(enabled) }
                        catch (err) { setRateLimitResumeError(err instanceof Error ? err.message : String(err)) }
                        finally { setRateLimitResumeSaving(false) }
                      }} />
                    {t('settings.autoResumeAfterRateLimit')}
                  </label>
                  <p className="settings-hint">{t('settings.autoResumeAfterRateLimitHint')}</p>
                  {rateLimitResumeError && <p className="settings-hint" role="alert">{rateLimitResumeError}</p>}
                </div>
                {isDebugMode && <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.allowFastMode === true} disabled={fastModeSaving}
                      onChange={async e => {
                        const enabled = e.target.checked
                        setFastModeSaving(true)
                        setFastModeError('')
                        try { await settingsStore.setAllowFastMode(enabled) }
                        catch (err) { setFastModeError(err instanceof Error ? err.message : String(err)) }
                        finally { setFastModeSaving(false) }
                      }} />
                    {t('settings.allowFastMode')}
                  </label>
                  <p className="settings-hint">{t('settings.allowFastModeHint')}</p>
                  {fastModeError && <p className="settings-hint" role="alert">{fastModeError}</p>}
                </div>}
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.allowBypassPermissions === true} onChange={e => settingsStore.setAllowBypassPermissions(e.target.checked)} />
                    {t('settings.allowBypassPermissions')}
                  </label>
                  <p className="settings-hint">{t('settings.allowBypassPermissionsHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.collapseToolOutputs === true} onChange={e => settingsStore.setCollapseToolOutputs(e.target.checked)} />
                    {t('settings.collapseToolOutputs')}
                  </label>
                  <p className="settings-hint">{t('settings.collapseToolOutputsHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.cacheExpiryWarning === true} onChange={e => settingsStore.setCacheExpiryWarning(e.target.checked)} />
                    {t('settings.cacheExpiryWarning')}
                  </label>
                  <p className="settings-hint">{t('settings.cacheExpiryWarningHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input type="checkbox" checked={settings.cacheAlarmTimer === true} onChange={e => settingsStore.setCacheAlarmTimer(e.target.checked)} />
                    {t('settings.cacheAlarmTimer')}
                  </label>
                  <p className="settings-hint">{t('settings.cacheAlarmTimerHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={settings.worktreePnpmInstallEnabled === true}
                      onChange={e => settingsStore.setWorktreePnpmInstallEnabled(e.target.checked)}
                    />
                    {t('settings.worktreePnpmInstall')}
                  </label>
                  <p className="settings-hint">{t('settings.worktreePnpmInstallHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={!!settings.autoCompactWindow}
                      onChange={e => settingsStore.setAutoCompactWindow(e.target.checked ? 400000 : undefined)}
                    />
                    {t('settings.autoCompactWindow')}
                  </label>
                  {!!settings.autoCompactWindow && (
                    <input
                      type="number"
                      value={settings.autoCompactWindow}
                      onChange={e => {
                        const val = parseInt(e.target.value, 10)
                        settingsStore.setAutoCompactWindow(val >= 200000 ? val : 200000)
                      }}
                      placeholder="400000"
                      min={200000}
                      step={10000}
                      style={{ marginTop: 4, width: 140 }}
                    />
                  )}
                  <p className="settings-hint">{t('settings.autoCompactWindowHint')}</p>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={!!settings.perTerminalHistory}
                      onChange={e => {
                        if (e.target.checked) {
                          if (confirm(t('settings.perTerminalHistorySecurityWarning'))) {
                            settingsStore.setPerTerminalHistory(true)
                          }
                        } else {
                          settingsStore.setPerTerminalHistory(false)
                        }
                      }}
                    />
                    {t('settings.perTerminalHistory')}
                  </label>
                  <p className="settings-hint">{t('settings.perTerminalHistoryHint')}</p>
                  <button
                    className="settings-btn settings-btn-danger"
                    style={{ marginTop: 6 }}
                    onClick={async () => {
                      if (confirm(t('settings.clearTerminalHistoryConfirm'))) {
                        await host.settings.clearTerminalHistory()
                        alert(t('settings.clearTerminalHistoryDone'))
                      }
                    }}
                  >
                    {t('settings.clearTerminalHistory')}
                  </button>
                </div>
                <div className="settings-group checkbox-group">
                  <label>
                    <input
                      type="checkbox"
                      checked={settings.cxSemanticNavigationEnabled === true}
                      onChange={e => {
                        settingsStore.setCxSemanticNavigationEnabled(e.target.checked)
                        window.setTimeout(() => refreshCxStatus().catch(() => { /* ignore */ }), 150)
                      }}
                    />
                    {t('settings.cxSemanticNavigation')}
                  </label>
                  <p className="settings-hint">{t('settings.cxSemanticNavigationHint')}</p>
                  <input
                    type="text"
                    value={settings.cxBinaryPath || ''}
                    onChange={e => settingsStore.setCxBinaryPath(e.target.value)}
                    onBlur={() => refreshCxStatus().catch(() => { /* ignore */ })}
                    placeholder={t('settings.cxBinaryPathPlaceholder')}
                    style={{ marginTop: 6 }}
                  />
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 12, color: cxStatus?.detected ? '#3fb950' : '#f85149' }}>
                      {cxDetecting
                        ? t('settings.cxDetecting')
                        : cxStatus?.detected
                          ? t('settings.cxDetected', { version: cxStatus.version || 'cx', path: cxStatus.path || 'cx' })
                          : t('settings.cxNotDetected', { error: cxStatus?.error || 'cx not found' })}
                    </span>
                    <button className="settings-btn" onClick={() => refreshCxStatus().catch(() => { /* ignore */ })}>
                      {t('settings.cxDetect')}
                    </button>
                  </div>
                  {cxStatus?.detected && (
                    <p className="settings-hint">
                      {t('settings.cxCacheDir', { path: cxStatus.cacheDir })}
                    </p>
                  )}
                  {!cxStatus?.detected && (() => {
                    const cxAgentPrompt = `Please install the cx semantic code navigation CLI on this machine.

1. Detect the OS and run the matching installer:
   - macOS:   brew tap ind-igo/cx && brew install cx
   - Linux:   curl -sL https://raw.githubusercontent.com/ind-igo/cx/master/install.sh | sh
   - Windows: irm https://raw.githubusercontent.com/ind-igo/cx/master/install.ps1 | iex
   - or:      cargo install cx-cli  (works on any platform with Rust)

2. Run \`cx --version\` to confirm the install and report the binary path.

3. Suggest a few common languages to add: \`cx lang add typescript python rust go\`

4. Tell me the absolute path to the cx binary so I can paste it into BAT's
   Settings → Agents → cx semantic navigation → "cx or /path/to/cx" field.

Reference: https://github.com/ind-igo/cx`
                    return (
                      <div style={{ marginTop: 10, padding: 10, background: 'rgba(255,255,255,0.03)', borderRadius: 4, border: '1px solid rgba(255,255,255,0.08)' }}>
                        <p className="settings-hint" style={{ marginTop: 0, marginBottom: 8 }}>
                          {t('settings.cxInstallAgentHint')}{' '}
                          <a href="https://github.com/ind-igo/cx" style={{ color: '#58a6ff' }}
                            onClick={e => { e.preventDefault(); openExternal('https://github.com/ind-igo/cx') }}>
                            github.com/ind-igo/cx
                          </a>
                        </p>
                        <button
                          onClick={() => navigator.clipboard.writeText(cxAgentPrompt)}
                          className="settings-btn"
                          style={{ marginTop: 8 }}
                          title={t('settings.cxInstallCopyPrompt')}
                        >
                          {t('settings.cxInstallCopyPrompt')}
                        </button>
                      </div>
                    )
                  })()}
                </div>
              </div>
            </>
          )}

          {/* ── REMOTE TAB ── */}
          {activeTab === 'remote' && (
            <div className="settings-section">
              <h3>{t('settings.remoteAccess')}</h3>
              <p className="settings-hint" style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                {t('settings.remoteAccessHint')}{' '}
                <a href="https://github.com/tony1223/better-agent-terminal#remote-access--mobile-connect"
                  style={{ color: '#58a6ff' }}
                  onClick={e => { e.preventDefault(); openExternal(e.currentTarget.href) }}>
                  {t('settings.remoteAccessReadme')}
                </a>。
              </p>

              <div className="settings-group checkbox-group">
                <label>
                  <input
                    type="checkbox"
                    checked={settings.remoteServerAutoStart === true}
                    onChange={e => settingsStore.setRemoteServerAutoStart(e.target.checked)}
                  />
                  {t('settings.remoteServerAutoStart')}
                </label>
                <p className="settings-hint">{t('settings.remoteServerAutoStartHint')}</p>
              </div>

              {serverStatus.running ? (
                <>
                  <div className="settings-group" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ color: '#3fb950', fontSize: 12 }}>
                      {t('settings.serverRunningOnPort', { port: serverStatus.port })}
                      {serverStatus.bindInterface && ` [${serverStatus.bindInterface}]`}
                    </span>
                    <button className="profile-action-btn danger" onClick={handleStopServer} style={{ marginLeft: 'auto' }}>
                      {t('settings.stopServer')}
                    </button>
                  </div>
                  {connectionUrl && (
                    <div className="settings-group">
                      <label>{t('settings.connectionUrl', 'Connection URL')}</label>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input type="text" readOnly value={connectionUrl} style={{ fontFamily: 'monospace', fontSize: 11, flex: 1 }} onClick={e => (e.target as HTMLInputElement).select()} />
                        <button className="profile-action-btn" onClick={() => navigator.clipboard.writeText(connectionUrl)} title="Copy connection URL">{t('common.copy')}</button>
                      </div>
                      <p style={{ fontSize: 11, color: '#8b949e', marginTop: 4, lineHeight: 1.4 }}>
                        {t('settings.connectionUrlHint', 'Paste this into a remote profile to auto-fill host, port, token and fingerprint.')}
                      </p>
                    </div>
                  )}
                  {serverToken && (
                    <div className="settings-group">
                      <label>{t('settings.connectionToken')}</label>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input type="text" readOnly value={serverToken} style={{ fontFamily: 'monospace', fontSize: 12, flex: 1 }} onClick={e => (e.target as HTMLInputElement).select()} />
                        <button className="profile-action-btn" onClick={() => navigator.clipboard.writeText(serverToken)} title="Copy token">{t('common.copy')}</button>
                        <button className="profile-action-btn danger" onClick={handleRotateToken} title={t('settings.rotateTokenHint', 'Generate a new token. The old token stops working and all connected clients are disconnected.')}>{t('settings.rotateToken', 'Change Token')}</button>
                      </div>
                      <p style={{ fontSize: 11, color: '#8b949e', marginTop: 4, lineHeight: 1.4 }}>
                        {t('settings.rotateTokenHint', 'Generate a new token. The old token stops working and all connected clients are disconnected.')}
                      </p>
                    </div>
                  )}
                  {serverStatus.fingerprint && (
                    <div className="settings-group">
                      <label>{t('settings.certFingerprint', 'Certificate fingerprint (SHA-256)')}</label>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input type="text" readOnly value={serverStatus.fingerprint} style={{ fontFamily: 'monospace', fontSize: 11, flex: 1 }} onClick={e => (e.target as HTMLInputElement).select()} />
                        <button className="profile-action-btn" onClick={() => navigator.clipboard.writeText(serverStatus.fingerprint || '')} title="Copy fingerprint">{t('common.copy')}</button>
                      </div>
                      <p style={{ fontSize: 11, color: '#8b949e', marginTop: 4, lineHeight: 1.4 }}>
                        {t('settings.certFingerprintHint', 'Clients must pin this fingerprint on first connect (TOFU).')}
                      </p>
                    </div>
                  )}
                  {serverStatus.clients.length > 0 && (
                    <div className="settings-group">
                      <label>{t('settings.connectedClients', { count: serverStatus.clients.filter(c => c.connected !== false).length })}</label>
                      {serverStatus.clients.map((c, i) => {
                        const isConnected = c.connected !== false
                        const time = isConnected
                          ? new Date(c.connectedAt).toLocaleTimeString()
                          : new Date(c.disconnectedAt ?? c.connectedAt).toLocaleString()
                        const clientInfo = c.clientInfo
                        const osLabel = [clientInfo?.platform, clientInfo?.osVersion].filter(Boolean).join(' ')
                        const details = [
                          clientInfo?.deviceName && clientInfo.deviceName !== c.label ? clientInfo.deviceName : null,
                          clientInfo?.model && clientInfo.model !== clientInfo.deviceName ? clientInfo.model : null,
                          osLabel || null,
                          clientInfo?.appVersion ? `BAT ${clientInfo.appVersion}` : null,
                          clientInfo?.deviceId ? `id ${clientInfo.deviceId.slice(-4).toUpperCase()}` : null,
                        ].filter(Boolean).join(' · ')
                        return (
                          <div key={i} style={{ fontSize: 12, color: isConnected ? '#aaa' : '#6e7681', padding: '2px 0' }}>
                            <span style={{ color: isConnected ? '#3fb950' : '#6e7681' }}>{isConnected ? '●' : '○'}</span>{' '}
                            {c.label} — {isConnected ? t('settings.connectedAt', { time }) : t('settings.disconnectedAt', { time })}
                            {details && (
                              <div style={{ marginLeft: 14, color: '#6e7681', fontSize: 11, lineHeight: 1.35 }}>
                                {details}
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </>
              ) : (
                <div className="settings-group">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      type="number"
                      value={serverPort}
                      onChange={e => {
                        setServerPort(e.target.value)
                        const port = parseInt(e.target.value)
                        if (Number.isFinite(port) && port > 0) settingsStore.setRemoteServerPort(port)
                      }}
                      placeholder={t('settings.port')}
                      style={{ width: 80 }}
                    />
                    <select
                      value={bindInterface}
                      onChange={e => {
                        const value = e.target.value as BindInterface
                        setBindInterface(value)
                        settingsStore.setRemoteServerBindInterface(value)
                      }}
                      style={{ fontSize: 12 }}
                      title={t('settings.bindInterfaceHint', 'Network interface to listen on')}
                    >
                      <option value="localhost">{t('settings.bindLocalhost', 'localhost (this machine only)')}</option>
                      <option value="tailscale">{t('settings.bindTailscale', 'Tailscale (tailnet only)')}</option>
                      <option value="all">{t('settings.bindAll', 'All interfaces (LAN / public)')}</option>
                    </select>
                    <button className="profile-action-btn primary" onClick={handleStartServer}>{t('settings.startServer')}</button>
                  </div>
                  <p style={{ fontSize: 11, color: '#d29922', marginTop: 6, lineHeight: 1.4 }}>{t('settings.serverWarning')}</p>
                </div>
              )}

              {clientStatus.connected && clientStatus.info && (
                <div className="settings-group" style={{ marginTop: 8 }}>
                  <span style={{ color: '#58a6ff', fontSize: 12 }}>
                    {t('settings.connectedToRemote', { host: clientStatus.info.host, port: clientStatus.info.port })}
                  </span>
                </div>
              )}

              <div className="settings-group" style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                <label>{t('settings.mobileConnect')} <span style={{ fontSize: 10, color: '#d29922', fontWeight: 'normal' }}>{t('settings.mobileConnectExperimental')}</span></label>
                <p style={{ fontSize: 11, color: '#8b949e', marginTop: 2, marginBottom: 6, lineHeight: 1.4 }}>
                  {t('settings.mobileConnectHint')}{' '}
                  <a href="https://tailscale.com/" style={{ color: '#58a6ff' }} onClick={e => { e.preventDefault(); openExternal(e.currentTarget.href) }}>Tailscale</a>{' '}
                  {t('settings.mobileConnectSeeReadme')}{' '}
                  <a href="https://github.com/tony1223/better-agent-terminal#remote-access--mobile-connect" style={{ color: '#58a6ff' }} onClick={e => { e.preventDefault(); openExternal(e.currentTarget.href) }}>{t('settings.remoteAccessReadme')}</a>。
                </p>
                {!qrDataUrl ? (
                  <>
                    <button className="profile-action-btn primary" onClick={handleGenerateQR} disabled={qrLoading} style={{ marginTop: 4 }}>
                      {qrLoading ? t('settings.generating') : t('settings.generateQrCode')}
                    </button>
                    <p style={{ fontSize: 11, color: '#d29922', marginTop: 6, lineHeight: 1.4 }}>{t('settings.qrWarning')}</p>
                    {qrError && <p style={{ fontSize: 11, color: '#f85149', marginTop: 4 }}>{qrError}</p>}
                  </>
                ) : (
                  <div style={{ textAlign: 'center', marginTop: 8 }}>
                    {qrAddresses.length > 1 && (
                      <select
                        style={{ width: '100%', marginBottom: 8, fontSize: 12, padding: '4px 6px' }}
                        value={qrInfo?.url?.split('//')[1]?.split(':')[0] || ''}
                        onChange={async (e) => {
                          const addr = qrAddresses.find(a => a.ip === e.target.value)
                          if (addr && qrToken && qrFingerprint) await generateQrForIp(addr.ip, addr.mode, qrToken, qrFingerprint, qrPort, qrContext)
                        }}
                      >
                        {qrAddresses.map(addr => <option key={addr.ip} value={addr.ip}>{addr.label}</option>)}
                      </select>
                    )}
                    <img src={qrDataUrl} alt="QR Code" style={{ width: 200, height: 200, imageRendering: 'pixelated', borderRadius: 4, background: '#fff', padding: 4 }} />
                    <p style={{ fontSize: 11, color: '#8b949e', marginTop: 6, wordBreak: 'break-all', fontFamily: 'monospace' }}>{qrInfo?.url}</p>
                    <p style={{ fontSize: 11, color: qrInfo?.mode === 'tailscale' ? '#3fb950' : '#d29922', marginTop: 2 }}>
                      {qrInfo?.mode === 'tailscale' ? t('settings.viaTailscale') : t('settings.lanOnly')}
                    </p>
                    <button className="profile-action-btn" onClick={() => { setQrDataUrl(null); setQrInfo(null); setQrAddresses([]) }} style={{ marginTop: 8 }}>{t('common.close')}</button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── PROVIDERS TAB ── */}
          {activeTab === 'providers' && (
            <ProvidersSettings
              isRemoteProfile={isRemoteProfile}
              sectionFor={provider => provider.auth === 'claude-oauth'
                ? claudeAccountsSection
                : provider.apiKeyStore === 'codex-env' ? codexEnvKeySection : null}
            />
          )}

          {/* ── RUNTIME TAB ── */}
          {activeTab === 'runtime' && (
            <>
              <div className="settings-section">
                <h3>{t('settings.runtimeManager', 'Runtime Manager')}</h3>
                <p className="settings-hint runtime-target-hint">
                  {isRemoteProfile
                    ? t('settings.runtimeTargetRemote', { target: remoteOrigin || t('settings.remoteHost', 'remote host') })
                    : t('settings.runtimeTargetLocal', 'Managing runtimes on this computer.')}
                </p>
                <div className="runtime-toolbar">
                  <button className="statusline-template-btn" onClick={() => void refreshRuntimeStatus()} disabled={runtimeLoading || runtimeInstallingTool !== null || runtimeClearing}>
                    {runtimeLoading ? t('common.loading', 'Loading...') : t('common.refresh', 'Refresh')}
                  </button>
                  <button
                    className="statusline-template-btn"
                    onClick={handleOpenRuntimeFolder}
                    disabled={isRemoteProfile}
                    title={isRemoteProfile ? t('settings.runtimeFolderRemoteUnavailable', 'The remote runtime folder cannot be opened on this computer.') : undefined}
                  >
                    {t('settings.openRuntimeFolder', 'Open Runtime Folder')}
                  </button>
                  <button className="statusline-template-btn" onClick={handleClearManagedRuntimes} disabled={runtimeInstallingTool !== null || runtimeClearing}>
                    {runtimeClearing ? t('common.loading', 'Loading...') : t('settings.clearManagedRuntimes', 'Clear Managed')}
                  </button>
                </div>
                {runtimeError && (
                  <p className="runtime-error">{runtimeError}</p>
                )}
                {runtimeNotice && (
                  <p className="runtime-notice">{runtimeNotice}</p>
                )}
                <div className="runtime-list">
                  {runtimeRows.map(item => (
                    <div key={item.tool} className="runtime-row">
                      <div className="runtime-row-main">
                        <div className="runtime-row-title">
                          <span className={`runtime-state-dot ${item.state}`} />
                          <span>{item.tool === 'node' ? 'Node' : item.tool === 'codex' ? 'Codex' : 'Claude'}</span>
                          <span className={`runtime-state-pill ${item.state}`}>{item.state}</span>
                          <span className="runtime-source-pill">{item.source}</span>
                          {item.managedStale && (
                            <span className="runtime-state-pill stale">{t('settings.runtimeStale', 'update available')}</span>
                          )}
                        </div>
                        <div className="runtime-row-meta">
                          {item.version || t('settings.runtimeNoVersion', 'No version')}
                        </div>
                        {item.path && (
                          <div className="runtime-path" title={item.path}>{item.path}</div>
                        )}
                        {item.managedStale && item.pinnedVersion && (
                          <div className="runtime-message">
                            {t('settings.runtimeStaleHint', 'This app expects managed version {{version}}. Update to keep using the managed runtime.', { version: item.pinnedVersion })}
                          </div>
                        )}
                        {item.message && (
                          <div className="runtime-message">{item.message}</div>
                        )}
                      </div>
                      <div className="runtime-row-actions">
                        {item.canInstallManaged && (
                          <button
                            className="statusline-template-btn"
                            onClick={() => handleRuntimeInstall(item.tool)}
                            disabled={runtimeInstallingTool !== null}
                          >
                            {runtimeInstallingTool === item.tool
                              ? t('settings.runtimeInstalling', 'Installing...')
                              : item.source === 'managed'
                                ? t('settings.runtimeUpdateManaged', 'Update Managed')
                                : t('settings.runtimeInstallManaged', 'Install Managed')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {!runtimeLoading && runtimeRows.length === 0 && (
                    <p className="settings-hint">{t('settings.runtimeUnavailable', 'Runtime status is unavailable.')}</p>
                  )}
                </div>
              </div>
            </>
          )}

          {/* ── ADVANCED TAB ── */}
          {activeTab === 'advanced' && (
            <>
              <div className="settings-section">
                <h3>{t('settings.statusline')}</h3>
                <p className="settings-hint" style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                  {t('settings.statuslineHint')}
                </p>
                <div className="statusline-config-list">
                  {slItems.map(item => {
                    const def = STATUSLINE_ITEMS.find(d => d.id === item.id)
                    if (!def) return null
                    return (
                      <div key={item.id}
                        className={`statusline-config-item${slDragId === item.id ? ' dragging' : ''}${slDropId === item.id ? ` drop-${slDropPos}` : ''}`}
                        draggable
                        onDragStart={() => setSlDragId(item.id)}
                        onDragEnd={() => { setSlDragId(null); setSlDropId(null) }}
                        onDragOver={(e) => {
                          e.preventDefault()
                          const rect = e.currentTarget.getBoundingClientRect()
                          setSlDropPos(e.clientY < rect.top + rect.height / 2 ? 'before' : 'after')
                          setSlDropId(item.id)
                        }}
                        onDragLeave={() => setSlDropId(null)}
                        onDrop={(e) => {
                          e.preventDefault()
                          if (!slDragId || slDragId === item.id) return
                          const items = [...slItems]
                          const dragIdx = items.findIndex(i => i.id === slDragId)
                          const targetIdx = items.findIndex(i => i.id === item.id)
                          if (dragIdx === -1 || targetIdx === -1) return
                          const [dragged] = items.splice(dragIdx, 1)
                          const insertIdx = slDropPos === 'after' ? targetIdx + (dragIdx < targetIdx ? 0 : 1) : targetIdx + (dragIdx < targetIdx ? -1 : 0)
                          items.splice(Math.max(0, insertIdx), 0, dragged)
                          setSlItems(items)
                          settingsStore.setStatuslineItems(items)
                          setSlDragId(null); setSlDropId(null)
                        }}
                        title={def.description}
                      >
                        <span className="statusline-config-drag">&#x2630;</span>
                        <span className="statusline-config-label">{def.label}</span>
                        <span className="statusline-config-align">
                          {(['left', 'center', 'right'] as const).map(a => (
                            <button key={a}
                              className={`statusline-align-btn${(item.align || 'left') === a ? ' active' : ''}`}
                              onClick={() => {
                                const updated = slItems.map(i => i.id === item.id ? { ...i, align: a } : i)
                                setSlItems(updated); settingsStore.setStatuslineItems(updated)
                              }}
                              title={a}
                            >{a === 'left' ? 'L' : a === 'center' ? 'C' : 'R'}</button>
                          ))}
                        </span>
                        <button
                          className={`statusline-sep-btn${item.separatorAfter ? ' active' : ''}`}
                          onClick={() => {
                            const updated = slItems.map(i => i.id === item.id ? { ...i, separatorAfter: !i.separatorAfter } : i)
                            setSlItems(updated); settingsStore.setStatuslineItems(updated)
                          }}
                          title={t('settings.statuslineToggleSeparator')}
                        >&gt;</button>
                        <span className="statusline-color-swatches">
                          {['', '#e06c75', '#e5c07b', '#98c379', '#56b6c2', '#61afef', '#c678dd', '#d19a66', '#abb2bf'].map(c => (
                            <button
                              key={c || 'default'}
                              className={`statusline-color-swatch${(item.color || '') === c ? ' active' : ''}`}
                              style={{ background: c || 'var(--text-secondary)' }}
                              onClick={() => {
                                const updated = slItems.map(i => i.id === item.id ? { ...i, color: c || undefined } : i)
                                setSlItems(updated); settingsStore.setStatuslineItems(updated)
                              }}
                              title={c || 'Default'}
                            />
                          ))}
                          <input
                            type="color"
                            className="statusline-color-custom"
                            value={item.color || '#999999'}
                            onChange={e => {
                              const updated = slItems.map(i => i.id === item.id ? { ...i, color: e.target.value } : i)
                              setSlItems(updated); settingsStore.setStatuslineItems(updated)
                            }}
                            title={t('settings.statuslineCustomColor')}
                          />
                        </span>
                        <label className="statusline-config-toggle">
                          <input type="checkbox" checked={item.visible} onChange={() => {
                            const updated = slItems.map(i => i.id === item.id ? { ...i, visible: !i.visible } : i)
                            setSlItems(updated); settingsStore.setStatuslineItems(updated)
                          }} />
                        </label>
                      </div>
                    )
                  })}
                </div>
                <div className="statusline-template-bar" style={{ marginTop: '8px', display: 'flex', gap: '4px', alignItems: 'center' }}>
                  {slImporting ? (
                    <>
                      <input
                        value={slImportText}
                        onChange={e => setSlImportText(e.target.value)}
                        placeholder="sessionId,tokens > cost | prompts"
                        onKeyDown={e => {
                          if (e.key === 'Enter' && slImportText.trim()) {
                            const parsed = parseStatuslineTemplate(slImportText.trim())
                            setSlItems(parsed); settingsStore.setStatuslineItems(parsed)
                            setSlImporting(false); setSlImportText('')
                          }
                        }}
                        autoFocus
                        style={{ flex: 1, fontSize: '11px', padding: '3px 6px', background: 'var(--bg-tertiary)', border: '1px solid var(--border-color)', borderRadius: '3px', color: 'var(--text-primary)' }}
                      />
                      <button className="statusline-template-btn" onClick={() => {
                        if (!slImportText.trim()) return
                        const parsed = parseStatuslineTemplate(slImportText.trim())
                        setSlItems(parsed); settingsStore.setStatuslineItems(parsed)
                        setSlImporting(false); setSlImportText('')
                      }}>{t('common.apply')}</button>
                      <button className="statusline-template-btn" onClick={() => { setSlImporting(false); setSlImportText('') }}>{t('common.cancel')}</button>
                    </>
                  ) : (
                    <>
                      <input
                        readOnly
                        value={exportStatuslineTemplate(slItems)}
                        style={{ flex: 1, fontSize: '11px', padding: '3px 6px', background: 'var(--bg-tertiary)', border: '1px solid var(--border-color)', borderRadius: '3px', color: 'var(--text-secondary)' }}
                        title={t('settings.statuslineCurrentTemplate')}
                      />
                      <button className="statusline-template-btn" onClick={() => navigator.clipboard.writeText(exportStatuslineTemplate(slItems))}>{t('common.copy')}</button>
                      <button className="statusline-template-btn" onClick={() => setSlImporting(true)}>{t('common.import')}</button>
                      <button className="statusline-template-btn" onClick={() => {
                        settingsStore.setStatuslineItems(undefined as unknown as StatuslineItemConfig[])
                        setSlItems(settingsStore.getStatuslineItems())
                      }}>{t('common.reset')}</button>
                    </>
                  )}
                </div>
              </div>

              <div className="settings-section">
                <h3>{t('settings.diagnostics')}</h3>
                <button className="statusline-template-btn" style={{ fontSize: '12px' }} onClick={handleOpenLogsFolder}>
                  {t('settings.openLogsFolder')}
                </button>
              </div>

              <div className="settings-section">
                <h3>{t('settings.environmentVariables')}</h3>
                <p className="settings-hint" style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                  {t('settings.globalEnvVarsHint')}
                </p>
                <EnvVarEditor
                  envVars={settings.globalEnvVars || []}
                  onAdd={(envVar) => settingsStore.addGlobalEnvVar(envVar)}
                  onRemove={(key) => settingsStore.removeGlobalEnvVar(key)}
                  onUpdate={(key, updates) => settingsStore.updateGlobalEnvVar(key, updates)}
                />
              </div>
            </>
          )}

        </div>

        <div className="settings-footer">
          <p className="settings-note">{t('settings.footerNote')}</p>
        </div>

        {/* Inside .settings-panel so the dialog's own overlay click stops at the
            panel's stopPropagation handler instead of closing Settings too. */}
        {accountLoginOpen && (
          <LoginDialog
            provider="claude"
            target={isRemoteProfile ? 'remote' : 'local'}
            hostLabel={remoteOrigin || undefined}
            onClose={() => setAccountLoginOpen(false)}
            onSuccess={() => void handleAccountLoginSuccess()}
          />
        )}
      </div>
    </div>
  )
}
