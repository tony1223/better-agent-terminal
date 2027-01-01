import { host } from '../host-api'
import { Marked } from 'marked'
import DOMPurify from 'dompurify'
import { WeightedLruCache } from './weighted-lru-cache'
import { renderMermaidCodeBlock } from './markdown-mermaid'
import { parseHostFileLink, resolveChatMarkdownHref } from './markdown-preview-links'
import { CODEX_FILE_CITATION, codexFileCitation } from './codex-file-citation'

// File preview has its own renderer. Never depend on import order changing the
// global marked singleton underneath the chat renderer and its HTML cache.
const chatMarkdown = new Marked({ renderer: { code: renderMermaidCodeBlock } })

const markdownCache = new WeightedLruCache<string, string>(
  500,
  16 * 1024 * 1024,
  (key, html) => 2 * (key.length + html.length),
)
const MARKDOWN_CACHE_INPUT_LIMIT = 256 * 1024
const PATH_LINK_EXTS = [
  'ts', 'tsx', 'js', 'jsx', 'json', 'jsonl', 'css', 'scss', 'less', 'html', 'htm',
  'md', 'mdx', 'txt', 'yml', 'yaml', 'toml', 'xml', 'svg', 'sh', 'bash', 'zsh',
  'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'csproj', 'sln',
  'slnx', 'fs', 'fsproj', 'vue', 'svelte', 'sql', 'graphql', 'log', 'pdf', 'docx', 'doc',
]
const PATH_LINK_DIRS = [
  'src', 'app', 'lib', 'components', 'pages', 'routes', 'frontend', 'backend', 'electron',
  'tests?', 'testplan', 'plan', 'analytics', 'schema', 'docs?', 'scripts?', 'styles?', 'utils?',
  'stores?', 'types?', 'public', 'assets', 'config', 'migrations', 'controllers', 'models',
  'views', 'services', 'hooks', 'api', 'server', 'client', 'packages', 'examples', 'release',
  '\\.github', '\\.codex', '\\.claude',
]
const PATH_LINK_EXT_GROUP = PATH_LINK_EXTS.join('|')
const PATH_LINK_DIR_GROUP = PATH_LINK_DIRS.join('|')

export const PATH_LINK_CANDIDATE_RE = new RegExp(
  String.raw`(?<![\w@.-])(?:[A-Za-z]:[\\/]|/(?:Users|home|tmp|var|opt|etc|usr|mnt|srv|root)/|\.{1,2}/|(?:${PATH_LINK_DIR_GROUP})/)[A-Za-z0-9_.@+\- /\\]*?\.(?:${PATH_LINK_EXT_GROUP})(?::\d+(?::\d+)?)?`,
  'gi',
)

function absPathToFileUrl(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/')
  const withLeading = /^[A-Za-z]:\//.test(normalized) ? '/' + normalized : normalized
  return 'file://' + encodeURI(withLeading)
}

export function pathToFileUrl(absPath: string, line?: number, column?: number): string {
  const hash = line ? `#line=${line}${column ? `&column=${column}` : ''}` : ''
  return absPathToFileUrl(absPath) + hash
}

export function cleanPathLinkCandidate(raw: string): string {
  return raw.replace(/^[`'"(<\[]+|[`'"),.;>\]]+$/g, '')
}

export function extractPathLinkCandidates(text: string): string[] {
  if (!text || text.length > 250_000) return []
  const withoutFenced = text.replace(/(^|\n)(`{3,}|~{3,})[\s\S]*?\n\2/g, '$1')
  // Explicit citations already have a host path. Don't probe the same file
  // again or turn the path inside a literal citation example into a link.
  const candidates = withoutFenced.includes(CODEX_FILE_CITATION)
    ? withoutFenced.replace(/:codex-file-citation\{[^}\r\n]*\}/g, '')
    : withoutFenced
  const found = new Set<string>()
  PATH_LINK_CANDIDATE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = PATH_LINK_CANDIDATE_RE.exec(candidates)) !== null) {
    const candidate = cleanPathLinkCandidate(match[0])
    if (candidate) found.add(candidate)
    if (found.size >= 100) break
  }
  return Array.from(found)
}

// Models occasionally hard-wrap a table row mid-cell (seen in the wild: the
// header row split inside a CJK word). One broken row makes GFM reject the
// whole table and render it as a run-on paragraph. Repair: inside table-ish
// blocks (the text must contain a delimiter row), a line that STARTS a row
// (`|...`) but doesn't terminate it gets joined with following lines until one
// ends with `|`. Fenced code is left untouched; if no terminator shows up
// within a few lines we leave the text alone.
const TABLE_DELIMITER_ROW_RE = /^\s*\|?[\s:-]*-+[\s:-]*(\|[\s:-]*-*[\s:-]*)+\|?\s*$/m
export function repairBrokenTableRows(text: string): string {
  if (!text.includes('|') || !TABLE_DELIMITER_ROW_RE.test(text)) return text
  const lines = text.split('\n')
  const out: string[] = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (!inFence && /^\s*\|/.test(line) && !/\|\s*$/.test(line)) {
      let joined = line
      let j = i + 1
      let terminated = false
      while (j < lines.length && j - i <= 3) {
        const next = lines[j]
        if (!next.trim() || /^\s*(`{3,}|~{3,})/.test(next)) break
        joined += next
        if (/\|\s*$/.test(next)) { terminated = true; break }
        j++
      }
      if (terminated) {
        out.push(joined)
        i = j
        continue
      }
    }
    out.push(line)
  }
  return out.join('\n')
}

export function renderChatMarkdown(text: string, cwd: string, options: { cache?: boolean } = {}): string {
  // Avoid hashing/retaining a full growing string for streaming content.
  // Component-local useMemo still retains the currently displayed HTML.
  const cacheKey = options.cache !== false && text.length + cwd.length <= MARKDOWN_CACHE_INPUT_LIMIT
    ? cwd + '\0' + text
    : null
  const cached = cacheKey === null ? undefined : markdownCache.get(cacheKey)
  if (cached !== undefined) return cached
  const processed = repairBrokenTableRows(text).replace(
    /(`{1,3}[\s\S]*?`{1,3})|(file:\/\/\/[^\s<>)\]`'"]+)/g,
    (match, codeBlock, fileUrl, offset, str) => {
      if (codeBlock) return match
      if (!fileUrl) return match
      const before = str.slice(Math.max(0, offset - 2), offset)
      if (before === '](' || before.endsWith('(') || /=['"]$/.test(before)) return match
      return `[${fileUrl}](${fileUrl})`
    }
  )
  // Resolve link tokens before marked serializes/escapes HTML. Converting its
  // already-encoded href attributes with encodeURI double-encodes Chinese,
  // spaces and percent signs (e.g. %E6 -> %25E6), producing a different file.
  const parser = processed.includes(CODEX_FILE_CITATION)
    ? new Marked({ renderer: { code: renderMermaidCodeBlock }, extensions: [codexFileCitation(cwd)] })
    : chatMarkdown
  const rawHtml = parser.parse(processed, {
    walkTokens(token) {
      // Preserve raw HTML anchors supported by the previous href rewrite.
      // Their markup is still sanitized below; ordinary code tokens are left
      // untouched, including examples containing an <a> tag.
      if (token.type === 'html') {
        token.text = token.text.replace(/(<a\b[^>]*?\s+href=")([^"]*)(")/gi, (match, prefix, href, suffix) => {
          const resolved = resolveChatMarkdownHref(href, cwd)
          return resolved === null ? match : `${prefix}${resolved}${suffix}`
        })
        return
      }
      if (token.type !== 'link') return
      const href = resolveChatMarkdownHref(token.href, cwd)
      if (href !== null) token.href = href
    },
  }) as string
  const masked: string[] = []
  const placeheld = rawHtml.replace(/<(pre|code)\b[\s\S]*?<\/\1>/gi, m => {
    masked.push(m)
    return `\x00MD${masked.length - 1}\x00`
  })
  const collapsed = placeheld.replace(/>\s+</g, '><')
  const cleanHtml = collapsed.replace(/\x00MD(\d+)\x00/g, (_, i) => masked[Number(i)])
  const result = DOMPurify.sanitize(cleanHtml, {
    ADD_TAGS: ['input'],
    ADD_ATTR: ['checked', 'disabled', 'type', 'data-external-link'],
    ALLOWED_URI_REGEXP: /^(?:https?|mailto|tel|file):/i,
  })
  if (cacheKey !== null) markdownCache.set(cacheKey, result)
  return result
}

export function openChatMarkdownLink(href: string): void {
  const detail = parseHostFileLink(href)
  if (detail) {
    const eventName = /\.mdx?$/i.test(detail.path) ? 'preview-markdown' : 'preview-file'
    window.dispatchEvent(new CustomEvent(eventName, { detail }))
    return
  }
  if (/^(?:https?|mailto|tel|ftps?):/i.test(href)) host.shell.openExternal(href)
}
