import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SearchAddon } from '@xterm/addon-search'
import type { Terminal } from '@xterm/xterm'
import { host } from '../host-api'
import {
  findTerminal, isFindShortcut, MATCH_LIMIT, searchMessages,
  type FindCount, type FindSession, type Move,
} from '../utils/panel-find'

type Scope = 'terminal' | 'messages'
const empty = { index: -1, count: 0 }

function searchTerminal(terminal: Terminal, report: (result: FindCount) => void): FindSession {
  const addon = new SearchAddon({ highlightLimit: MATCH_LIMIT })
  terminal.loadAddon(addon)
  const results = addon.onDidChangeResults(({ resultCount, resultIndex }) => {
    report({ count: resultCount, index: resultIndex })
  })
  const decorations = {
    matchBackground: '#766026', matchOverviewRuler: '#e7b84a',
    activeMatchBorder: '#ffc348', activeMatchColorOverviewRuler: '#ffc348',
  }
  let hasQuery = false
  function clear() {
    if (!hasQuery) return
    addon.clearDecorations()
    terminal.clearSelection()
    hasQuery = false
  }
  return {
    find(query, move) {
      if (!query) {
        clear()
        report(empty)
        return
      }
      hasQuery = true
      const options = { incremental: move === 0, decorations }
      if (move < 0) addon.findPrevious(query, options)
      else addon.findNext(query, options)
    },
    dispose() {
      results.dispose()
      clear()
      addon.dispose()
    },
  }
}

// Only the active tab owns a shortcut. The emulator and transcript listeners
// exist only while the find bar is open.
export function PanelFind({ kind }: { kind: Scope | 'split' }) {
  const { t } = useTranslation()
  const button = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const session = useRef<FindSession | null>(null)
  const pending = useRef<number | undefined>(undefined)
  const [scope, setScope] = useState<Scope | null>(null)
  const [result, setResult] = useState<FindCount>(empty)
  const [query, setQuery] = useState('')
  const defaultScope = kind === 'messages' ? 'messages' : 'terminal'
  const shortcut = host.platform === 'darwin' ? '⌘F' : defaultScope === 'messages' ? 'Ctrl+F' : 'Ctrl+Shift+F'
  const label = (target: Scope) => target === 'terminal' ? t('common.findTerminal') : t('common.findMessages')

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || !isFindShortcut(event, defaultScope === 'terminal')) return
      const panel = button.current?.closest('.main-panel')
      const target = event.target
      if (!panel || !(target instanceof HTMLElement)) return
      if (target !== document.body && !panel.contains(target)) return
      if (document.querySelector('.settings-overlay, .dialog-overlay, [aria-modal="true"]')) return
      if (target.closest('.terminal-name-input, [role="dialog"]')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (input.current) {
        input.current.select()
        return
      }
      returnTo.current = target
      setScope(defaultScope)
    }
    window.addEventListener('keydown', handleShortcut, true)
    return () => window.removeEventListener('keydown', handleShortcut, true)
  }, [defaultScope])

  useEffect(() => {
    const panel = button.current?.closest<HTMLElement>('.main-panel')
    if (!panel || !scope) return
    input.current?.focus()
    setResult(empty)
    // A lazy panel may still be loading when the user presses the shortcut.
    function connect() {
      if (!panel) return
      if (scope === 'terminal') {
        const terminal = findTerminal(panel)
        if (!terminal) return
        session.current = searchTerminal(terminal, setResult)
      } else {
        const list = panel.querySelector<HTMLElement>('.claude-messages-shell > .claude-messages, .claude-cli-agent-messages')
        if (!list) return
        session.current = searchMessages(list, setResult)
      }
      observer.disconnect()
      if (input.current?.value) session.current.find(input.current.value, 0)
    }
    const observer = new MutationObserver(connect)
    observer.observe(panel, { childList: true, subtree: true })
    connect()
    return () => {
      observer.disconnect()
      window.clearTimeout(pending.current)
      session.current?.dispose()
      session.current = null
    }
  }, [scope])

  function close() {
    setScope(null)
    setQuery('')
    const panel = button.current?.closest<HTMLElement>('.main-panel')
    if (!panel) return
    const previous = returnTo.current
    returnTo.current = null
    // If an approval arrived during a search, hand it focus only once the
    // search is explicitly closed. Never answer it with the closing key.
    const approval = panel.querySelector<HTMLElement>('.claude-permission-card')
    if (approval && !approval.contains(previous)) {
      approval.focus({ preventScroll: true })
    } else if (previous && panel.contains(previous) && previous !== button.current) {
      previous.focus({ preventScroll: true })
    } else if (kind === 'messages') {
      const editor = panel.querySelector<HTMLElement>('.claude-input:not(:disabled)') ?? button.current
      editor?.focus({ preventScroll: true })
    } else {
      findTerminal(panel)?.focus()
    }
  }

  function move(direction: Move) {
    window.clearTimeout(pending.current)
    session.current?.find(input.current?.value ?? '', direction)
    input.current?.focus()
  }

  const count = result.count >= MATCH_LIMIT ? `${MATCH_LIMIT}+` : String(result.count)
  const title = `${label(defaultScope)} (${shortcut})`
  return (
    <>
      <button
        ref={button} type="button" className="action-btn panel-find-toggle"
        aria-label={title} title={title} aria-expanded={!!scope}
        onClick={() => scope ? close() : setScope(defaultScope)}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="10.5" cy="10.5" r="7" /><path d="m16 16 5 5" />
        </svg>
      </button>
      {scope && (
        <div className="panel-find" role="search" aria-label={label(scope)} onKeyDown={event => {
          event.stopPropagation()
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Escape') {
            event.preventDefault()
            close()
          } else if (event.key === 'Enter' && event.target === input.current) {
            event.preventDefault()
            move(event.shiftKey ? -1 : 1)
          }
        }}>
          {kind === 'split' && (
            <button type="button" className="action-btn" title={label(scope === 'terminal' ? 'messages' : 'terminal')}
              onClick={() => setScope(scope === 'terminal' ? 'messages' : 'terminal')}>
              {scope === 'terminal' ? t('common.terminalScope') : t('common.messageScope')}
            </button>
          )}
          <input ref={input} value={query} placeholder={label(scope)} aria-label={label(scope)}
            autoComplete="off" spellCheck={false}
            onChange={event => {
              const value = event.currentTarget.value
              setQuery(value)
              window.clearTimeout(pending.current)
              if (!value) session.current?.find('', 0)
              else pending.current = window.setTimeout(() => session.current?.find(value, 0), 120)
            }} />
          <span className="panel-find-count" role="status" aria-atomic="true">
            {query && (result.count === 0 ? t('common.findNoMatches') : `${result.index < 0 ? '–' : result.index + 1} / ${count}`)}
          </span>
          <button type="button" className="action-btn" disabled={!query} title={`${t('common.findPrevious')} (Shift+Enter)`}
            aria-label={t('common.findPrevious')} onClick={() => move(-1)}>↑</button>
          <button type="button" className="action-btn" disabled={!query} title={`${t('common.findNext')} (Enter)`}
            aria-label={t('common.findNext')} onClick={() => move(1)}>↓</button>
          <button type="button" className="action-btn" title={`${t('common.close')} (Esc)`}
            aria-label={t('common.close')} onClick={close}>×</button>
        </div>
      )}
    </>
  )
}
