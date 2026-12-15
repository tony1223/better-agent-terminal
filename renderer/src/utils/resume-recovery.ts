let remoteHost: string | undefined

export function isOversizedResponse(error: unknown): boolean {
  const e = error as { message?: string; code?: string } | null
  return e?.code === 'REMOTE_RESPONSE_TOO_LARGE'
    || /REMOTE_RESPONSE_TOO_LARGE|Remote response exceeds the serialized size budget/i.test(String(e?.message ?? error))
}

// A transport gap is a failed delivery, never a replacement transcript.
export function isRemoteHistoryGap(items: unknown): boolean {
  if (!Array.isArray(items) || items.length !== 1) return false
  const item = items[0]
  return item?.historyGap?.id === 'hist-remote-gap' || item?.id === 'hist-remote-gap'
}

export function remoteHistoryCursor(items: unknown): { key: string; before: number } | undefined {
  const page = Array.isArray(items) && items[0]?.remotePage
  if (typeof page?.key === 'string' && page.key && Number.isSafeInteger(page.before) && page.before >= 0) return page
}
export function setRemoteErrorHost(host: string) { remoteHost = host }

// Only selected fields cross the log boundary; never serialize request options.
export function formatError(error: unknown, ctx: { host?: string; sessionId?: string } = {}): string {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : {}
  const redact = (text: string) => text
    .replace(/((?:Bearer|Basic)\s+)\S+/gi, '$1[redacted]')
    .replace(/((?:token|password|secret|credential|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s,"'&}]+/gi, '$1[redacted]')
    .replace(/\/\/[^/@\s]+@/g, '//[redacted]@')
  return JSON.stringify({
    message: redact(typeof error === 'string' ? error : typeof value.message === 'string' ? value.message : 'Unknown error'),
    code: typeof value.code === 'string' || typeof value.code === 'number' ? redact(String(value.code)) : null,
    stack: typeof value.stack === 'string' ? redact(value.stack) : null,
    host: (ctx.host ?? remoteHost) ? redact((ctx.host ?? remoteHost)!) : null,
    sessionId: ctx.sessionId ?? null,
  })
}

export function createBackoff(random = Math.random, now = Date.now) {
  let attempt = 0
  let connectedAt: number | null = null
  return {
    next() {
      if (connectedAt !== null && now() - connectedAt >= 30_000) attempt = 0
      connectedAt = null
      return Math.floor(random() * Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 16)))
    },
    connected() { connectedAt ??= now() },
    reset() { attempt = 0; connectedAt = null },
  }
}
