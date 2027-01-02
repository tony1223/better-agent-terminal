import type { Terminal } from '@xterm/xterm'

// Keep the emulator out of React state. A disposed xterm's DOM element is
// removed on unmount, and this map cannot keep a closed tab alive.
const emulators = new WeakMap<HTMLElement, Terminal>()
export function registerSearchTerminal(terminal: Terminal) {
  if (terminal.element) emulators.set(terminal.element, terminal)
}

export function findTerminal(panel: HTMLElement) {
  const element = panel.querySelector<HTMLElement>('.main-panel-content .xterm')
  return element ? emulators.get(element) : undefined
}

// Delayed focus after a mount and new approval cards must not redirect
// keystrokes (especially Enter) while someone is typing a search.
export function isPanelFindTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('.panel-find'))
}

export function isFindShortcut(e: Pick<KeyboardEvent, 'isComposing' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key'>, inTerminal: boolean) {
  if (e.isComposing || e.altKey || e.key.toLowerCase() !== 'f') return false
  return (e.metaKey && !e.ctrlKey && !e.shiftKey) || (e.ctrlKey && !e.metaKey && (e.shiftKey || !inTerminal))
}

export const MATCH_LIMIT = 1000
export type FindCount = { index: number; count: number }
export type Move = -1 | 0 | 1
export type FindSession = { find: (query: string, move: Move) => void; dispose: () => void }

// Search literal text. Regex indices refer to the original UTF-16 string
// even when Unicode lowercasing would change its length.
function literalPattern(term: string) {
  return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
}

function collectMatches(text: string, pattern: RegExp, limit: number) {
  const matches: number[] = []
  pattern.lastIndex = 0
  let result
  while (matches.length < limit && (result = pattern.exec(text))) matches.push(result.index)
  return matches
}

export function literalMatches(text: string, term: string, limit = MATCH_LIMIT) {
  return term ? collectMatches(text, literalPattern(term), limit) : []
}

export function moveMatch(index: number, count: number, move: Move) {
  if (count === 0) return -1
  if (index < 0 || move === 0) return move === -1 ? count - 1 : 0
  return (index + move + count) % count
}

// Build ranges in rendered text without replacing nodes owned by React.
// Adjacent Markdown spans can form a match, different paragraphs cannot.
export function messageMatches(container: HTMLElement, query: string): Range[] {
  if (!query) return []
  const pattern = literalPattern(query)
  const ranges: Range[] = []
  let block: Element | null = null
  const nodes: { node: Text; offset: number }[] = []
  let text = ''
  function finish() {
    let i = 0
    for (const start of collectMatches(text, pattern, MATCH_LIMIT - ranges.length)) {
      while (i + 1 < nodes.length && nodes[i + 1].offset <= start) i++
      const range = document.createRange()
      range.setStart(nodes[i].node, start - nodes[i].offset)
      const end = start + query.length
      while (i + 1 < nodes.length && nodes[i + 1].offset < end) i++
      range.setEnd(nodes[i].node, end - nodes[i].offset)
      ranges.push(range)
    }
    nodes.length = 0
    text = ''
  }

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  for (let raw = walker.nextNode(); raw; raw = walker.nextNode()) {
    const node = raw as Text
    const parent = node.parentElement
    if (!parent || !node.length || parent.closest('script,style,textarea,svg,button,[hidden],[aria-hidden="true"],.claude-load-more')) continue
    if (parent.closest('details:not([open])') && !parent.closest('summary')) continue
    const row = parent.closest('p,li,pre,td,th,h1,h2,h3,h4,h5,h6,div')
    if (block !== row || node.previousSibling?.nodeName === 'BR') {
      finish()
      if (ranges.length === MATCH_LIMIT) return ranges
      block = row
    }
    nodes.push({ node, offset: text.length })
    text += node.data
  }
  finish()
  return ranges
}

type HighlightMap = Map<string, unknown>
const highlightName = 'bat-search'
const activeName = 'bat-current-search'

export function searchMessages(container: HTMLElement, report: (state: FindCount) => void): FindSession {
  let query = ''
  let index = -1
  let ranges: Range[] = []
  let timer: number | undefined
  const registry = (window.CSS as unknown as { highlights?: HighlightMap })?.highlights
  const Highlight = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
  let fallbackRange: Range | undefined

  function clear() {
    registry?.delete(highlightName)
    registry?.delete(activeName)
    const selection = window.getSelection()
    if (fallbackRange && selection?.rangeCount && selection.getRangeAt(0) === fallbackRange) {
      selection.removeAllRanges()
    }
    fallbackRange = undefined
  }

  function show(scroll: boolean) {
    const active = ranges[index]
    if (active) {
      if (registry && Highlight) registry.set(activeName, new Highlight(active))
      else {
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(active)
        fallbackRange = active
      }
      if (scroll) {
        const box = active.getBoundingClientRect()
        const viewport = container.getBoundingClientRect()
        container.scrollTop += box.top - viewport.top - (viewport.height - box.height) / 2
      }
    }
    report({ index, count: ranges.length })
  }

  function refresh(keepPosition: boolean) {
    clear()
    ranges = messageMatches(container, query)
    if (registry && Highlight && ranges.length) registry.set(highlightName, new Highlight(...ranges))
    index = keepPosition ? Math.min(Math.max(0, index), ranges.length - 1) : -1
  }

  // Coalesce stream chunks, and don't jump to the latest text on every update.
  const observer = new MutationObserver(() => {
    if (!query) return
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      timer = undefined
      refresh(true)
      show(false)
    }, 250)
  })
  observer.observe(container, { subtree: true, characterData: true, childList: true })
  return {
    find(term, move) {
      const changed = term !== query
      if (changed || timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
        query = term
        refresh(!changed)
      }
      index = moveMatch(index, ranges.length, move)
      show(true)
    },
    dispose() {
      observer.disconnect()
      window.clearTimeout(timer)
      clear()
    },
  }
}
