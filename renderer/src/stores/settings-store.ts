import { host } from '../host-api'
import type { AppSettings, ShellType, FontType, ColorPresetId, EnvVariable, AgentCommandType, StatuslineItemConfig, StatuslineItemId, LanguageCode, ClaudeEffortMode, CodexEffortLevel } from '../types'
import type { AgentPresetId } from '../types/agent-presets'
import { getAgentPreset } from '../types/agent-presets'
import { CODEX_EFFORT_LEVELS, FONT_OPTIONS, COLOR_PRESETS, AGENT_COMMAND_OPTIONS, STATUSLINE_ITEMS } from '../types'
import { CLAUDE_BUILTIN_MODELS, CLAUDE_OPUS_47_1M_PRESET, normalizeClaudeModelSelection } from '../utils/claude-model-presets'
import { CODEX_MODELS } from '../utils/codex-models'
import { canDisableProvider, getDefaultPreset, isProviderEnabled, resolvePresetAlias, type ProviderId } from '../../../shared/providers.mjs'

type Listener = () => void

const isWindows = typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');
const LEGACY_DEFAULT_MODEL = 'claude-opus-4-6'
const LEGACY_OPUS_47_MODEL = 'claude-opus-4-7'
const CURRENT_DEFAULT_MODEL = CLAUDE_OPUS_47_1M_PRESET
const REMOVED_CODEX_DEFAULTS = new Set([
  'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'o3', 'o4-mini', 'gpt-4.1',
])

function setHostDockBadge(count: number): void {
  void host.app.setDockBadge(count).catch(() => {})
}

function isModelInList(model: string | undefined, models: Array<{ value: string }>): boolean {
  return !!model && models.some(item => item.value === model)
}

const defaultSettings: AppSettings = {
  language: 'en',
  shell: 'auto',
  customShellPath: '',
  fontSize: 14,
  fontFamily: isWindows ? 'cascadia-code' : 'sf-mono',
  customFontFamily: '',
  theme: 'dark',
  colorPreset: 'novel',
  customBackgroundColor: '#1f1d1a',
  customForegroundColor: '#dfdbc3',
  customCursorColor: '#dfdbc3',
  globalEnvVars: [],
  defaultAgent: getDefaultPreset().id as AgentPresetId,
  agentAutoCommand: true,
  agentCommandType: 'claude',
  agentCustomCommand: '',
  defaultTerminalCount: 1,
  closeTerminalAfterProcessExit: false,
  createDefaultAgentTerminal: true,
  allowBypassPermissions: true,
  allowFastMode: false,
  codexBlueMode: false,
  autoResumeAfterRateLimit: false,
  fastModeEpoch: 0,
  defaultEffort: 'high',
  defaultCodexEffort: 'high',
  remoteServerAutoStart: false,
  remoteServerPort: 9876,
  remoteServerBindInterface: 'localhost',
  autoUpdateEnabled: false,
  updateChannel: 'stable',
}

function normalizeDefaultAgent(value: unknown): AgentPresetId {
  if (typeof value === 'string') {
    const preset = getAgentPreset(resolvePresetAlias(value))
    if (preset && (!preset.debug || host.debug.isDebugMode === true)) return preset.id as AgentPresetId
  }
  return defaultSettings.defaultAgent ?? getDefaultPreset().id
}

class SettingsStore {
  private settings: AppSettings = { ...defaultSettings }
  private listeners: Set<Listener> = new Set()

  getSettings(): AppSettings {
    return this.settings
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    this.listeners.forEach(listener => listener())
  }

  setLanguage(language: LanguageCode): void {
    this.settings = { ...this.settings, language }
    this.notify()
    this.save()
  }

  setShell(shell: ShellType): void {
    this.settings = { ...this.settings, shell }
    this.notify()
    this.save()
  }

  setCustomShellPath(path: string): void {
    this.settings = { ...this.settings, customShellPath: path }
    this.notify()
    this.save()
  }

  setFontSize(size: number): void {
    this.settings = { ...this.settings, fontSize: size }
    this.notify()
    this.save()
  }

  setTheme(theme: 'dark' | 'light'): void {
    this.settings = { ...this.settings, theme }
    this.notify()
    this.save()
  }

  setFontFamily(fontFamily: FontType): void {
    this.settings = { ...this.settings, fontFamily }
    this.notify()
    this.save()
  }

  setCustomFontFamily(customFontFamily: string): void {
    this.settings = { ...this.settings, customFontFamily }
    this.notify()
    this.save()
  }

  setColorPreset(colorPreset: ColorPresetId): void {
    this.settings = { ...this.settings, colorPreset }
    this.notify()
    this.save()
  }

  setCustomBackgroundColor(customBackgroundColor: string): void {
    this.settings = { ...this.settings, customBackgroundColor }
    this.notify()
    this.save()
  }

  setCustomForegroundColor(customForegroundColor: string): void {
    this.settings = { ...this.settings, customForegroundColor }
    this.notify()
    this.save()
  }

  setCustomCursorColor(customCursorColor: string): void {
    this.settings = { ...this.settings, customCursorColor }
    this.notify()
    this.save()
  }

  // Environment Variables
  setGlobalEnvVars(envVars: EnvVariable[]): void {
    this.settings = { ...this.settings, globalEnvVars: envVars }
    this.notify()
    this.save()
  }

  addGlobalEnvVar(envVar: EnvVariable): void {
    const current = this.settings.globalEnvVars || []
    this.settings = { ...this.settings, globalEnvVars: [...current, envVar] }
    this.notify()
    this.save()
  }

  removeGlobalEnvVar(key: string): void {
    const current = this.settings.globalEnvVars || []
    this.settings = { ...this.settings, globalEnvVars: current.filter(e => e.key !== key) }
    this.notify()
    this.save()
  }

  updateGlobalEnvVar(key: string, updates: Partial<EnvVariable>): void {
    const current = this.settings.globalEnvVars || []
    this.settings = {
      ...this.settings,
      globalEnvVars: current.map(e => e.key === key ? { ...e, ...updates } : e)
    }
    this.notify()
    this.save()
  }

  // Agent Auto Command
  setAgentAutoCommand(agentAutoCommand: boolean): void {
    this.settings = { ...this.settings, agentAutoCommand }
    this.notify()
    this.save()
  }

  setAgentCommandType(agentCommandType: AgentCommandType): void {
    this.settings = { ...this.settings, agentCommandType }
    this.notify()
    this.save()
  }

  setAgentCustomCommand(agentCustomCommand: string): void {
    this.settings = { ...this.settings, agentCustomCommand }
    this.notify()
    this.save()
  }

  setDefaultTerminalCount(count: number): void {
    this.settings = { ...this.settings, defaultTerminalCount: Math.max(1, Math.min(5, count)) }
    this.notify()
    this.save()
  }

  setCloseTerminalAfterProcessExit(close: boolean): void {
    this.settings = { ...this.settings, closeTerminalAfterProcessExit: close }
    this.notify()
    this.save()
  }

  setCreateDefaultAgentTerminal(create: boolean): void {
    this.settings = { ...this.settings, createDefaultAgentTerminal: create }
    this.notify()
    this.save()
  }

  setDefaultAgent(agent: AgentPresetId): void {
    this.settings = { ...this.settings, defaultAgent: agent }
    this.notify()
    this.save()
  }

  setAllowBypassPermissions(allow: boolean): void {
    this.settings = { ...this.settings, allowBypassPermissions: allow }
    this.notify()
    this.save()
  }

  async setAllowFastMode(allow: boolean): Promise<void> {
    if (allow && host.debug.isDebugMode !== true) throw new Error('Fast mode requires BAT_DEBUG=1.')
    const next = {
      ...this.settings,
      allowFastMode: allow,
      fastModeEpoch: (this.settings.fastModeEpoch || 0) + (allow ? 0 : 1),
    }
    // Do not unlock a paid mode until the host has saved the policy.
    await host.settings.save(JSON.stringify(next))
    this.settings = { ...this.settings, allowFastMode: next.allowFastMode, fastModeEpoch: next.fastModeEpoch }
    this.notify()
  }

  setCollapseToolOutputs(collapse: boolean): void {
    this.settings = { ...this.settings, collapseToolOutputs: collapse }
    this.notify()
    this.save()
  }

  async setAutoResumeAfterRateLimit(enabled: boolean): Promise<void> {
    await host.settings.save(JSON.stringify({ ...this.settings, autoResumeAfterRateLimit: enabled }))
    this.settings = { ...this.settings, autoResumeAfterRateLimit: enabled }
    this.notify()
  }

  setCacheExpiryWarning(enabled: boolean): void {
    this.settings = { ...this.settings, cacheExpiryWarning: enabled }
    this.notify()
    this.save()
  }

  setCacheAlarmTimer(enabled: boolean): void {
    this.settings = { ...this.settings, cacheAlarmTimer: enabled }
    this.notify()
    this.save()
  }

  setAutoUpdateEnabled(enabled: boolean): void {
    this.settings = { ...this.settings, autoUpdateEnabled: enabled }
    this.notify()
    this.save()
  }

  setUpdateChannel(channel: 'stable' | 'pre'): void {
    this.settings = { ...this.settings, updateChannel: channel }
    this.notify()
    this.save()
  }

  setCxSemanticNavigationEnabled(enabled: boolean): void {
    this.settings = { ...this.settings, cxSemanticNavigationEnabled: enabled || undefined }
    this.notify()
    this.save()
  }

  setCxBinaryPath(binaryPath: string): void {
    this.settings = { ...this.settings, cxBinaryPath: binaryPath.trim() || undefined }
    this.notify()
    this.save()
  }

  setWorktreePnpmInstallEnabled(enabled: boolean): void {
    this.settings = { ...this.settings, worktreePnpmInstallEnabled: enabled || undefined }
    this.notify()
    this.save()
  }

  setDefaultModel(model: string): void {
    this.setDefaultClaudeModel(model)
  }

  setDefaultClaudeModel(model: string, custom = this.settings.defaultClaudeModelCustom === true): void {
    this.settings = {
      ...this.settings,
      defaultClaudeModel: normalizeClaudeModelSelection(model) || undefined,
      defaultClaudeModelCustom: custom || undefined,
      defaultModel: undefined,
    }
    this.notify()
    this.save()
  }

  async setCodexBlueMode(enabled: boolean): Promise<void> {
    await host.settings.save(JSON.stringify({ ...this.settings, codexBlueMode: enabled }))
    this.settings = { ...this.settings, codexBlueMode: enabled }
    this.notify()
  }

  setDefaultCodexModel(model: string, custom = this.settings.defaultCodexModelCustom === true): void {
    this.settings = {
      ...this.settings,
      defaultCodexModel: model || undefined,
      defaultCodexModelCustom: custom || undefined,
    }
    this.notify()
    this.save()
  }

  setDefaultEffort(effort: ClaudeEffortMode): void {
    this.settings = { ...this.settings, defaultEffort: effort }
    this.notify()
    this.save()
  }

  setDefaultCodexEffort(effort: CodexEffortLevel): void {
    this.settings = { ...this.settings, defaultCodexEffort: effort }
    this.notify()
    this.save()
  }

  setCodexUnifiedAccounts(enabled: boolean): void {
    // Store the explicit boolean: unified mode defaults ON, so `undefined`/absent
    // means ON — disabling must persist an explicit `false`.
    this.settings = { ...this.settings, codexUnifiedAccounts: enabled }
    this.notify()
    this.save()
  }

  setAutoCompactWindow(value: number | undefined): void {
    this.settings = { ...this.settings, autoCompactWindow: value ? Math.max(200000, value) : undefined }
    this.notify()
    this.save()
  }

  setPerTerminalHistory(value: boolean): void {
    this.settings = { ...this.settings, perTerminalHistory: value || undefined }
    this.notify()
    this.save()
  }

  setAccountSwitching(enabled: boolean): void {
    this.settings = { ...this.settings, accountSwitching: enabled }
    this.notify()
    this.save()
  }

  /** Options for the provider-toggle helpers in shared/providers.mjs. */
  providerToggleOptions(): { debug: boolean } {
    return { debug: host.debug.isDebugMode === true }
  }

  isProviderEnabled(providerId: ProviderId): boolean {
    return isProviderEnabled(providerId, this.settings.providers, this.providerToggleOptions())
  }

  /**
   * Enable or disable a provider (Settings → Providers). Refuses, returning
   * false, to switch off the last enabled provider.
   */
  async setProviderEnabled(providerId: ProviderId, enabled: boolean): Promise<boolean> {
    const toggles = this.settings.providers
    if (!enabled && !canDisableProvider(providerId, toggles, this.providerToggleOptions())) return false
    const providers = { ...toggles, [providerId]: { enabled } }
    // The host builds its capability list from the saved settings. Publishing
    // before save resolves can leave a re-enabled provider missing until restart.
    await host.settings.save(JSON.stringify({ ...this.settings, providers }))
    this.settings = { ...this.settings, providers }
    this.notify()
    return true
  }

  isAccountSwitchingEnabled(): boolean {
    return this.settings.accountSwitching !== false
  }

  setShowDockBadge(show: boolean): void {
    this.settings = { ...this.settings, showDockBadge: show }
    this.notify()
    this.save()
    if (!show) setHostDockBadge(0)
  }

  setNotifyOnComplete(enabled: boolean): void {
    this.settings = { ...this.settings, notifyOnComplete: enabled }
    this.notify()
    this.save()
  }

  setNotifySound(enabled: boolean): void {
    this.settings = { ...this.settings, notifySound: enabled }
    this.notify()
    this.save()
  }

  setNotifyOnlyBackground(enabled: boolean): void {
    this.settings = { ...this.settings, notifyOnlyBackground: enabled }
    this.notify()
    this.save()
  }

  setRemoteServerAutoStart(enabled: boolean): void {
    this.settings = { ...this.settings, remoteServerAutoStart: enabled }
    this.notify()
    this.save()
  }

  getRemoteUploadSkipConfirm(): boolean {
    return this.settings.remoteUploadSkipConfirm === true
  }

  setRemoteUploadSkipConfirm(skip: boolean): void {
    this.settings = { ...this.settings, remoteUploadSkipConfirm: skip }
    this.notify()
    this.save()
  }

  setRemoteServerPort(port: number): void {
    this.settings = { ...this.settings, remoteServerPort: port }
    this.notify()
    this.save()
  }

  setRemoteServerBindInterface(bindInterface: 'localhost' | 'tailscale' | 'all'): void {
    this.settings = { ...this.settings, remoteServerBindInterface: bindInterface }
    this.notify()
    this.save()
  }

  getCloseTerminalAfterProcessExit(): boolean {
    return this.settings.closeTerminalAfterProcessExit
  }

  // Get the agent command to execute
  getAgentCommand(): string | null {
    if (!this.settings.agentAutoCommand) return null
    if (this.settings.agentCommandType === 'custom') {
      return this.settings.agentCustomCommand || null
    }
    if (this.settings.agentCommandType === 'codex') {
      return this.settings.allowBypassPermissions
        ? 'codex --yolo'
        : 'codex'
    }
    const option = AGENT_COMMAND_OPTIONS.find(o => o.id === this.settings.agentCommandType)
    return option?.command || null
  }

  // Get terminal colors based on preset or custom settings
  getTerminalColors(): { background: string; foreground: string; cursor: string } {
    if (this.settings.colorPreset === 'custom') {
      return {
        background: this.settings.customBackgroundColor,
        foreground: this.settings.customForegroundColor,
        cursor: this.settings.customCursorColor
      }
    }
    const preset = COLOR_PRESETS.find(p => p.id === this.settings.colorPreset)
    return preset || COLOR_PRESETS[0]
  }

  // Statusline configuration
  getStatuslineItems(): StatuslineItemConfig[] {
    // Items whose color is managed dynamically in the renderer — strip any user-configured color
    const DYNAMIC_COLOR_ITEMS = new Set(['contextPct'])
    const stripDynamicColors = (items: StatuslineItemConfig[]) =>
      items.map(i => DYNAMIC_COLOR_ITEMS.has(i.id) ? { ...i, color: undefined } : i)

    if (this.settings.statuslineItems?.length) {
      const savedIds = new Set(this.settings.statuslineItems.map(i => i.id))
      const missing = STATUSLINE_ITEMS
        .filter(d => !savedIds.has(d.id))
        .map(d => ({ id: d.id, visible: d.defaultVisible, align: 'left' as const }))
      return stripDynamicColors([...this.settings.statuslineItems, ...missing])
    }
    // Default template
    return stripDynamicColors(parseStatuslineTemplate('gitBranch(#61afef),sessionId(#d19a66),model,effort,sandbox,approval > tokens,turns,duration > contextPct,cacheEff,cost > usage5h,usage5hReset > usage7d(#e5c07b),usage7dReset(#e5c07b) > prompts(#d19a66)'))
  }

  setStatuslineItems(items: StatuslineItemConfig[]): void {
    this.settings = { ...this.settings, statuslineItems: items }
    this.notify()
    this.save()
  }

  // Get the actual CSS font-family string based on settings
  getFontFamilyString(): string {
    if (this.settings.fontFamily === 'custom' && this.settings.customFontFamily) {
      return `"${this.settings.customFontFamily}", monospace`
    }
    const fontOption = FONT_OPTIONS.find(f => f.id === this.settings.fontFamily)
    return fontOption?.fontFamily || 'monospace'
  }

  async save(): Promise<void> {
    const data = JSON.stringify(this.settings)
    await host.settings.save(data)
  }

  async load(): Promise<void> {
    const data = await host.settings.load()
    if (data) {
      try {
        const parsed = JSON.parse(data)
        if (!parsed.defaultClaudeModel && parsed.defaultModel) {
          parsed.defaultClaudeModel = parsed.defaultModel === LEGACY_DEFAULT_MODEL || parsed.defaultModel === LEGACY_OPUS_47_MODEL
            ? CURRENT_DEFAULT_MODEL
            : normalizeClaudeModelSelection(parsed.defaultModel)
        }
        parsed.defaultClaudeModel = normalizeClaudeModelSelection(parsed.defaultClaudeModel)
        parsed.defaultModel = undefined
        parsed.defaultCodexModel = typeof parsed.defaultCodexModel === 'string' ? parsed.defaultCodexModel || undefined : undefined
        // A removed picker entry should fall back to the agent default, while
        // an explicitly typed model ID may still be valid for a custom provider.
        if (parsed.defaultCodexModelCustom !== true && REMOVED_CODEX_DEFAULTS.has(parsed.defaultCodexModel)) {
          parsed.defaultCodexModel = undefined
        }
        parsed.defaultClaudeModelCustom = parsed.defaultClaudeModelCustom === true || (!!parsed.defaultClaudeModel && !isModelInList(parsed.defaultClaudeModel, CLAUDE_BUILTIN_MODELS)) || undefined
        parsed.defaultCodexModelCustom = parsed.defaultCodexModelCustom === true || (!!parsed.defaultCodexModel && !isModelInList(parsed.defaultCodexModel, CODEX_MODELS)) || undefined
        if (!parsed.defaultCodexEffort && CODEX_EFFORT_LEVELS.includes(parsed.defaultEffort)) {
          parsed.defaultCodexEffort = parsed.defaultEffort
        }
        parsed.defaultAgent = normalizeDefaultAgent(parsed.defaultAgent)
        parsed.codexBlueMode = parsed.codexBlueMode === true
        parsed.allowFastMode = parsed.allowFastMode === true
        parsed.autoResumeAfterRateLimit = parsed.autoResumeAfterRateLimit === true
        parsed.fastModeEpoch = Number.isSafeInteger(parsed.fastModeEpoch) && parsed.fastModeEpoch >= 0 ? parsed.fastModeEpoch : 0
        this.settings = { ...defaultSettings, ...parsed }
        this.notify()
      } catch (e) {
        console.error('Failed to parse settings:', e)
      }
    }
  }
}

export const settingsStore = new SettingsStore()

import { createSelectorHook } from './use-store'
export const useSettings = createSelectorHook<AppSettings>({
  subscribe: (l) => settingsStore.subscribe(l),
  getState: () => settingsStore.getSettings(),
})

// Parse a single token like "sessionId(#e06c75)" → { id: "sessionId", color: "#e06c75" }
function parseToken(token: string): { id: string; color?: string } {
  const match = token.match(/^(\w+)\(([^)]+)\)$/)
  if (match) return { id: match[1], color: match[2] }
  return { id: token }
}

// Template string → config
// Format: "sessionId(#e06c75),tokens > cost | prompts"
export function parseStatuslineTemplate(template: string): StatuslineItemConfig[] {
  const allIds = new Set<string>(STATUSLINE_ITEMS.map(d => d.id))
  const alignZones = template.split('|').map(s => s.trim())
  const aligns: Array<'left' | 'center' | 'right'> =
    alignZones.length >= 3 ? ['left', 'center', 'right'] :
    alignZones.length === 2 ? ['left', 'right'] : ['left']

  const result: StatuslineItemConfig[] = []
  const seenIds = new Set<string>()

  for (let zi = 0; zi < alignZones.length && zi < 3; zi++) {
    const align = aligns[zi]
    const sections = alignZones[zi].split('>').map(s => s.trim()).filter(Boolean)
    for (let si = 0; si < sections.length; si++) {
      const tokens = sections[si].split(',').map(s => s.trim()).filter(Boolean)
      for (let ii = 0; ii < tokens.length; ii++) {
        const { id, color } = parseToken(tokens[ii])
        if (!allIds.has(id) || seenIds.has(id)) continue
        seenIds.add(id)
        result.push({
          id: id as StatuslineItemId,
          visible: true,
          align,
          color,
          separatorAfter: ii === tokens.length - 1 && si < sections.length - 1,
        })
      }
    }
  }
  for (const def of STATUSLINE_ITEMS) {
    if (!seenIds.has(def.id)) {
      result.push({ id: def.id, visible: false, align: 'left' })
    }
  }
  return result
}

// Config → template string
export function exportStatuslineTemplate(items: StatuslineItemConfig[]): string {
  const zones: Record<string, string[][]> = { left: [[]], center: [[]], right: [[]] }
  for (const item of items.filter(i => i.visible)) {
    const align = item.align || 'left'
    if (!zones[align]) zones[align] = [[]]
    const token = item.color ? `${item.id}(${item.color})` : item.id
    zones[align][zones[align].length - 1].push(token)
    if (item.separatorAfter) zones[align].push([])
  }
  const fmt = (sections: string[][]) =>
    sections.filter(s => s.length).map(s => s.join(',')).join(' > ')
  const left = fmt(zones.left)
  const center = fmt(zones.center)
  const right = fmt(zones.right)
  if (center) return [left, center, right].filter(Boolean).join(' | ')
  if (right) return [left, right].filter(Boolean).join(' | ')
  return left
}
