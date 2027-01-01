import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { parseLimits, type PersistentLimits, type PersistentState } from '../utils/codex-persistent'

export function CodexPersistentLimits({ state, pending, onApply, onDirty }: {
  state: PersistentState
  pending: boolean
  onApply: (limits: PersistentLimits) => void
  onDirty: (dirty: boolean) => void
}) {
  const { t } = useTranslation()
  const [minutes, setMinutes] = useState(String(state.limits.minutes))
  const [tokens, setTokens] = useState(String(state.limits.tokens))
  const limits = parseLimits(minutes, tokens)
  const dirty = !limits || state.limits.minutes !== limits.minutes || state.limits.tokens !== limits.tokens
  function change(nextMinutes: string, nextTokens: string) {
    setMinutes(nextMinutes)
    setTokens(nextTokens)
    const next = parseLimits(nextMinutes, nextTokens)
    onDirty(!next || next.minutes !== state.limits.minutes || next.tokens !== state.limits.tokens)
  }
  return (
    <div className="codex-persistent-limits">
      <strong>∞ Persistent</strong>
      <label>{t('claude.persistent.minutes')} <input type="text" inputMode="numeric" value={minutes} disabled={pending}
        onChange={e => change(e.target.value, tokens)} /></label>
      <label>Tokens <input type="text" inputMode="numeric" value={tokens} disabled={pending}
        onChange={e => change(minutes, e.target.value)} /></label>
      {dirty && <button type="button" disabled={!limits || pending} onClick={() => limits && onApply(limits)}>{t('claude.persistent.apply')}</button>}
      {dirty && <button type="button" disabled={pending}
        onClick={() => change(String(state.limits.minutes), String(state.limits.tokens))}>{t('claude.persistent.reset')}</button>}
      <span>{!limits ? t('claude.persistent.invalid') : t('claude.persistent.hint')}</span>
    </div>
  )
}
