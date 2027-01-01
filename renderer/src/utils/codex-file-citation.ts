import type { TokenizerAndRendererExtension } from 'marked'
import { parseHostFileLink, resolveChatMarkdownHref } from './markdown-preview-links'

export const CODEX_FILE_CITATION = ':codex-file-citation{'

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Parse a directive as an inline Markdown token so examples in code spans
// and fenced blocks stay literal, and underscores in filenames stay intact.
export function codexFileCitation(cwd: string): TokenizerAndRendererExtension {
  return {
    name: 'codexFileCitation',
    level: 'inline',
    start: src => src.indexOf(CODEX_FILE_CITATION),
    tokenizer(src) {
      if (!src.startsWith(CODEX_FILE_CITATION) || this.lexer.state.inLink || this.lexer.state.inRawBlock) return
      const attribute = /[ \t]*([\w-]+)[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)')/y
      let end = CODEX_FILE_CITATION.length
      let path: string | undefined
      while (true) {
        attribute.lastIndex = end
        const match = attribute.exec(src)
        if (!match) break
        if (match[1] === 'path') {
          if (path !== undefined) return
          path = (match[2] ?? match[3]).trim()
        }
        end = attribute.lastIndex
      }
      const close = /^[ \t]*\}/.exec(src.slice(end))
      if (!close || !path || /[\x00-\x1f]/.test(path) || /^[\\/]{2}/.test(path)) return

      // A path is a literal filename. Preserve characters that would otherwise
      // start a fragment, query or percent escape. Never turn a URL into an
      // external link using a file citation.
      const target = /^(?:file:\/\/\/|sandbox:\/)/i.test(path) ? path
        : path.replace(/\\+/g, '/').replace(/[%#?]/g, encodeURIComponent)
      const href = resolveChatMarkdownHref(target, cwd)
      if (!href?.startsWith('file:///')) return
      const file = parseHostFileLink(href)
      const name = file?.path.split('/').pop()
      if (!file || !name || /[\x00-\x1f]/.test(file.path)) return
      return { type: 'codexFileCitation', raw: src.slice(0, end + close[0].length), href, path: file.path, name }
    },
    renderer(token) {
      const path = escapeHtml(token.path)
      return '<a class="path-link url-link" href="' + escapeHtml(token.href) + '" title="' + path +
        '" data-reveal-path="' + path + '">' + escapeHtml(token.name) + '</a>'
    },
  }
}
