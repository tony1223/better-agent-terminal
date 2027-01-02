export interface ShortcutKeyboardEvent {
  key: string
  code: string
  isComposing?: boolean
  keyCode?: number
  which?: number
}

export function isImeReservedKeyEvent(event: ShortcutKeyboardEvent): boolean {
  return Boolean(
    event.isComposing ||
    event.keyCode === 229 ||
    event.which === 229 ||
    event.key === 'Process' ||
    event.key === 'Unidentified' ||
    event.key === 'Dead',
  )
}

export function isBackquoteShortcutEvent(event: ShortcutKeyboardEvent): boolean {
  if (isImeReservedKeyEvent(event)) return false
  return event.key === '`' || event.key === '~' || event.code === 'Backquote'
}

// Match key repeats too so the caller can swallow them without toggling
// twice or leaking Ctrl+M (carriage return) to the foreground terminal.
export function isFocusModeShortcut(
  event: ShortcutKeyboardEvent & Pick<KeyboardEvent, 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>,
  mac: boolean,
): boolean {
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  return event.shiftKey && !event.altKey && modifier
    && !isImeReservedKeyEvent(event) && event.key.toLowerCase() === 'm'
}

// Enter, Escape and number keys in these controls belong to the control.
// A new approval must not steal its focus or respond to its keystrokes.
export function isWorkspaceControlTarget(target: EventTarget | null): boolean {
  return !!target && 'closest' in target && typeof target.closest === 'function' && !!target.closest(
    '.panel-find, .workspace-focus-toggle, .workspace-focus-sessions, .workspace-focus-add, .workspace-quick-pick',
  )
}

export function consumeKeyboardShortcut(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
  event.stopImmediatePropagation()
}
