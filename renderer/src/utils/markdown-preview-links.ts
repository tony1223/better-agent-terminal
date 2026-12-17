/** Resolve document links against the host file, never the WebView's origin. */
export function resolveMarkdownPreviewHref(href: string, filePath: string): string | null {
  return resolveMarkdownHref(href, filePath, false)
}

/** Chat links are relative to the session directory, not a source document. */
export function resolveChatMarkdownHref(href: string, cwd: string): string | null {
  return resolveMarkdownHref(href, cwd, true)
}

function resolveMarkdownHref(href: string, source: string, fromDirectory: boolean): string | null {
  let raw = href.trim()
  if (!raw) return null
  if (raw.startsWith('#')) return raw
  if (/^(?:https?|mailto|tel|ftps?):/i.test(raw)) return raw
  if (raw.startsWith('//')) return `https:${raw}`

  // Codex artifacts refer to absolute paths on the session host. Convert
  // before HTML sanitization without allowing a new external URI scheme.
  if (/^sandbox:/i.test(raw)) {
    const path = raw.slice('sandbox:'.length)
    if (!/^\/[^/]/.test(path) || /[\\\x00-\x1f]|%(?:00|2f|5c)/i.test(path)) return null
    raw = 'file://' + path
  }

  const windowsPath = /^[A-Za-z]:[\\/]/.test(raw)
  if (!windowsPath && /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !/^file:/i.test(raw)) return null

  try {
    const normalizedSource = source.replace(/\\/g, '/')
    const sourceUrl = /^(?:[A-Za-z]:\/|\/)/.test(normalizedSource)
      ? new URL((normalizedSource.startsWith('//') ? 'file:' : 'file://')
        + (/^[A-Za-z]:\//.test(normalizedSource) ? '/' : '')
        + encodeURI(normalizedSource).replace(/#/g, '%23').replace(/\?/g, '%3F'))
      : undefined
    if (fromDirectory && sourceUrl && !sourceUrl.pathname.endsWith('/')) sourceUrl.pathname += '/'
    // Absolute host paths also work when a session has no cwd. Relative links
    // still require a host directory; never resolve them against the WebView.
    if (!sourceUrl && !windowsPath && !/^file:/i.test(raw) && !raw.startsWith('/') && !raw.startsWith('\\\\')) return null
    const normalized = raw.replace(/\\/g, '/').replace(/%(?![A-Fa-f0-9]{2})/g, '%25')
    const url = new URL(
      windowsPath ? `file:///${normalized}` : raw.startsWith('\\\\') ? `file:${normalized}` : normalized,
      sourceUrl || 'file:///',
    )
    if (url.protocol !== 'file:') return null

    // Agent-authored links can carry editor-style :line[:column] locations.
    const suffix = url.pathname.match(/(\.[A-Za-z0-9]{1,10}):(\d+)(?::(\d+))?$/)
    if (suffix) {
      url.pathname = url.pathname.slice(0, -suffix[0].length) + suffix[1]
      url.hash = `line=${suffix[2]}${suffix[3] ? `&column=${suffix[3]}` : ''}`
    }
    if (!fromDirectory && sourceUrl && url.host === sourceUrl.host && url.pathname === sourceUrl.pathname) return url.hash || '#'
    return url.href
  } catch {
    return null
  }
}

export function parseHostFileLink(href: string) {
  if (!/^file:\/\//i.test(href)) return null
  try {
    const url = new URL(href)
    let path = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
    if (url.hostname && url.hostname !== 'localhost') path = '//' + url.hostname + path
    const line = url.hash.match(/(?:^#|[&#])line=(\d+)(?:[&#]column=(\d+))?/)
    return {
      path,
      line: line ? Number(line[1]) : undefined,
      column: line?.[2] ? Number(line[2]) : undefined,
      fragment: !line && url.hash ? url.hash : undefined,
    }
  } catch {
    return null
  }
}

export function markdownHeadingId(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\-\s]/gu, '').replace(/\s/g, '-')
}

export function prepareMarkdownHeadingIds(container: HTMLElement): void {
  const used = new Set(Array.from(container.querySelectorAll('[id]'), node => node.id))
  for (const heading of container.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    if (heading.id) continue
    const base = markdownHeadingId(heading.textContent || '')
    let id = base
    let index = 0
    while (used.has(id)) id = `${base}-${++index}`
    heading.id = id
    used.add(id)
  }
}

export function scrollToMarkdownFragment(container: HTMLElement, fragment: string): void {
  let id = fragment.replace(/^#/, '')
  try { id = decodeURIComponent(id) } catch { /* Keep malformed escapes literal. */ }
  if (!id) {
    container.scrollIntoView({ block: 'start' })
    return
  }
  const target = Array.from(container.querySelectorAll<HTMLElement>('[id], a[name]'))
    .find(node => node.id === id || node.getAttribute('name') === id)
  target?.scrollIntoView({ block: 'start' })
}
