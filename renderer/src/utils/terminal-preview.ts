import type { ClaudeMessage, ClaudeToolCall } from '../types/claude-agent'

// A thumbnail is a bounded text sample, independent of xterm scrollback and
// the Agent transcript. Never retain an unterminated escape string verbatim.
export const PREVIEW_LIMIT = 4096
const MAX_LINES = 8
const MAX_PREVIEWS = 100
type EscapeState = 'text' | 'esc' | 'intermediate' | 'csi' | 'string' | 'string-esc'
type Sample = { text: string; state: EscapeState }
const invisible = /[\x00-\x08\x0b-\x1f\x7f-\x9f\ue000-\uf8ff\u2800-\u28ff\u2500-\u257f]/g
const hasEscape = /[\x1b\x90\x98\x9b\x9d-\x9f]/

// WebViews with Intl.Segmenter can also skip a partial combining sequence or
// emoji family at the start of a truncated line. Keep a surrogate-safe fallback.
type Segmenter = { segment(value: string): { containing(index: number): { index: number; segment: string } | undefined } }
const SegmenterClass = (Intl as unknown as { Segmenter?: new () => Segmenter }).Segmenter
let segmenter: Segmenter | undefined

function tail(text: string) {
  let start = Math.max(0, text.length - PREVIEW_LIMIT)
  let pos = text.length
  for (let count = 0; count < MAX_LINES && pos > start; count++) {
    pos = text.lastIndexOf('\n', pos - 1)
    if (pos < start) break
    if (count === MAX_LINES - 1) start = pos + 1
  }
  if (start && (text.charCodeAt(start) > 127 || text.charCodeAt(start - 1) > 127)) {
    if (SegmenterClass) {
      segmenter ??= new SegmenterClass()
      const part = segmenter.segment(text).containing(start)
      if (part && part.index < start) start = part.index + part.segment.length
    } else if (/[\udc00-\udfff]/.test(text[start])) start++
  }
  const value = text.slice(start)
  // Engines can keep the backing storage of a large message via substring.
  return text.length > PREVIEW_LIMIT * 2 && typeof structuredClone === 'function'
    ? structuredClone(value)
    : value
}

function cleanPty(input: string, state: EscapeState): Sample {
  if (state === 'text' && !hasEscape.test(input)) {
    return { text: input.replace(invisible, ''), state }
  }
  let visible = ''
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (state === 'text') {
      if (code === 0x1b) state = 'esc'
      else if (code === 0x9b) state = 'csi'
      else if (code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f)) state = 'string'
      else continue
      visible += input.slice(start, i)
    } else if (code === 0x18 || code === 0x1a) {
      state = 'text'
    } else if (state === 'string' || state === 'string-esc') {
      // OSC / DCS / APC / PM end at BEL, ST or ESC followed by backslash.
      if (code === 7 || code === 0x9c || (state === 'string-esc' && code === 92)) state = 'text'
      else state = code === 0x1b ? 'string-esc' : 'string'
    } else if (code === 0x1b) state = 'esc'
    else if (state === 'csi') {
      if (code >= 0x40 && code <= 0x7e) state = 'text'
    } else if (state === 'esc' && code === 91) state = 'csi'
    else if (state === 'esc' && ']PX^_'.includes(input[i])) state = 'string'
    else if (code >= 0x20 && code <= 0x2f) state = 'intermediate'
    else state = 'text'
    start = i + 1
  }
  if (state === 'text') visible += input.slice(start)
  return { text: visible.replace(invisible, ''), state }
}

export function createPreviewCache(schedule: (flush: () => void) => void = cb => requestAnimationFrame(cb)) {
  const cache = new Map<string, Sample>()
  const subscribers = new Map<string, Set<() => void>>()
  const pending = new Set<string>()
  let scheduled = false

  function notify(id: string) {
    if (!subscribers.has(id)) return
    pending.add(id)
    if (scheduled) return
    scheduled = true
    schedule(() => {
      scheduled = false
      const ids = Array.from(pending)
      pending.clear()
      for (const next of ids) subscribers.get(next)?.forEach(fn => fn())
    })
  }

  function write(id: string, input: string, kind: 'pty' | 'stream' | 'message') {
    const previous = cache.get(id)
    const delta = kind === 'pty' ? cleanPty(input, previous?.state ?? 'text') : { text: input, state: 'text' as const }
    const text = tail(kind === 'message' ? delta.text : (previous?.text ?? '') + delta.text)
    cache.delete(id)
    cache.set(id, { text, state: delta.state })
    if (cache.size > MAX_PREVIEWS) {
      const oldest = cache.keys().next().value!
      cache.delete(oldest)
      notify(oldest)
    }
    if (text !== previous?.text) notify(id)
  }

  return {
    write,
    // Reuse an existing history read. Never fetch/expand history for a
    // thumbnail, or replace a live delta that beat the snapshot to the UI.
    seedHistory(id: string, items: readonly (ClaudeMessage | ClaudeToolCall)[]) {
      if (cache.has(id)) return
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]
        if ('role' in item && item.role === 'assistant' && !item.parentToolUseId
          && typeof item.content === 'string' && item.content) {
          write(id, item.content, 'message')
          break
        }
      }
    },
    read: (id: string) => cache.get(id)?.text ?? '',
    size: () => cache.size,
    clear(id: string) {
      cache.delete(id)
      subscribers.delete(id)
      pending.delete(id)
    },
    subscribe(id: string, fn: () => void) {
      const set = subscribers.get(id) ?? new Set()
      set.add(fn)
      subscribers.set(id, set)
      return () => {
        set.delete(fn)
        if (!set.size && subscribers.get(id) === set) {
          subscribers.delete(id)
          pending.delete(id)
        }
      }
    },
  }
}

export const previews = createPreviewCache()
export const clearPreviewCache = previews.clear
