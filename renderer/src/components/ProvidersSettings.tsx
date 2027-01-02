import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { settingsStore, useSettings } from '../stores/settings-store'
import {
  canDisableProvider,
  isProviderEnabled,
  listPresets,
  listProviders,
  type ProviderDefinition,
} from '../../../shared/providers.mjs'

interface ProvidersSettingsProps {
  isRemoteProfile?: boolean
  /** Provider-specific settings shown under an enabled provider (accounts, API key…). */
  sectionFor: (provider: ProviderDefinition) => ReactNode
}

// Settings → Providers: one row per provider from shared/providers.json with an
// enable toggle and, while enabled, its own settings section. Disabled
// providers' session types are hidden, their usage is not polled and their
// runtime is not auto-installed; existing sessions are kept.
export function ProvidersSettings({ sectionFor, isRemoteProfile }: Readonly<ProvidersSettingsProps>) {
  const { t } = useTranslation()
  const toggles = useSettings(s => s.providers)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const change = async (id: string, enabled: boolean) => {
    setSaving(true)
    setFailed(false)
    try {
      if (!await settingsStore.setProviderEnabled(id, enabled)) setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  const options = settingsStore.providerToggleOptions()
  const providers = listProviders().filter(provider => options.debug || !provider.debugOnly)

  const sessionTypesOf = (provider: ProviderDefinition) =>
    listPresets()
      .filter(preset => preset.provider === provider.id && !preset.hidden && (options.debug || !preset.debug))
      .map(preset => preset.name)
      .join(', ')

  return (
    <div className="settings-section providers-settings">
      <h3>{t('settings.providersTitle')}</h3>
      <p className="settings-hint">{t('settings.providersHint')}</p>
      {isRemoteProfile && <p className="settings-hint">{t('settings.providerLocalHint')}</p>}
      {failed && <p role="alert">{t('settings.providerSaveError')}</p>}
      {providers.map(provider => {
        const enabled = isProviderEnabled(provider.id, toggles, options)
        const locked = enabled && !canDisableProvider(provider.id, toggles, options)
        const section = enabled ? sectionFor(provider) : null
        return (
          <div key={provider.id} className="settings-group provider-settings-row">
            <label className="settings-checkbox" title={locked ? t('settings.providerLastEnabled') : undefined}>
              <input
                type="checkbox"
                checked={enabled}
                disabled={locked || saving}
                aria-describedby={`provider-hint-${provider.id}`}
                onChange={e => { void change(provider.id, e.target.checked) }}
              />
              <strong>{provider.label}</strong>
            </label>
            <p className="settings-hint" id={`provider-hint-${provider.id}`}>
              {enabled
                ? t('settings.providerSessionTypes', { types: sessionTypesOf(provider) })
                : t('settings.providerDisabledHint')}
              {locked && <span className="provider-lock-hint">{t('settings.providerLastEnabled')}</span>}
            </p>
            {section && <div className="provider-settings-section">{section}</div>}
          </div>
        )
      })}
    </div>
  )
}
