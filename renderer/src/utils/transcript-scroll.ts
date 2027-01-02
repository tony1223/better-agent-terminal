export interface TranscriptPosition {
  restore: () => void
  canResume?: (list: HTMLElement) => boolean
}

// Capture just the active transcript at a layout change. Reading a pixel
// scrollTop after a width change loses the reader's place when text wraps.
export function rememberTranscriptPosition(list: HTMLElement | null, previous?: TranscriptPosition): TranscriptPosition | undefined {
  if (!list || !list.clientHeight) return
  if (list.scrollHeight - list.clientHeight - list.scrollTop <= 2) {
    // A larger viewport may have forced us to the end of a short thread.
    // In that case the user did not necessarily choose to follow the tail.
    if (previous?.canResume?.(list)) return previous
    return { restore: () => { list.scrollTop = list.scrollHeight } }
  }

  // The timeline is a vertical list. Locate the first row below its top
  // padding without measuring every row of a long conversation.
  const top = () => list.getBoundingClientRect().top + 8
  const y = top()
  let lo = 0
  let hi = list.children.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (list.children[mid].getBoundingClientRect().bottom <= y) lo = mid + 1
    else hi = mid
  }
  const row = list.children[lo]
  if (!row) return
  const rect = row.getBoundingClientRect()
  if (!rect.height) return
  const fraction = Math.max(0, y - rect.top) / rect.height
  const gap = Math.max(0, rect.top - y)
  const count = list.children.length
  let clampedHeight: number | undefined
  return {
    restore() {
      if (row.parentElement !== list || !list.clientHeight) return
      const next = row.getBoundingClientRect()
      const desired = list.scrollTop + next.top + fraction * next.height - gap - top()
      list.scrollTop = desired
      if (desired > list.scrollTop + 1) clampedHeight = list.scrollHeight
    },
    canResume: current => current === list && row.parentElement === list
      && list.children.length === count && list.scrollHeight === clampedHeight,
  }
}
