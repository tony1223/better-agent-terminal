import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { host } from '../host-api'

// One chunk at a time, independent of the message array and its render caches.
export function RemoteHistoryDetail({ sessionId, cursor }: {
  sessionId: string
  cursor: { key: string; index: number }
}) {
  const { t } = useTranslation()
  const [page, setPage] = useState<{ text: string; next: number; done: boolean }>()
  const [offsets, setOffsets] = useState<number[]>([])
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const close = () => {
    generation.current++
    setPage(undefined)
    setOffsets([])
    setFailed(false)
    setLoading(false)
  }
  const open = async (path: number[]) => {
    const version = ++generation.current
    setLoading(true)
    setFailed(false)
    try {
      const result = await host.claude.remoteHistory(sessionId, cursor.key, cursor.index + 1, 1, path[path.length - 1])
      if (version !== generation.current) return
      setOffsets(path)
      setPage(result)
    } catch {
      if (version === generation.current) setFailed(true)
    } finally {
      if (version === generation.current) setLoading(false)
    }
  }
  return <>
    <button className="claude-load-more-btn" onClick={() => open([0])}>{t('claude.remoteDetail')}</button>
    {(page || loading || failed) && <div className="claude-plan-overlay" onClick={close}>
      <div className="claude-plan-modal" onClick={e => e.stopPropagation()}>
        <div className="claude-plan-modal-header">
          <span className="claude-plan-modal-title">{t('claude.remoteDetail')} · {offsets.length || 1}</span>
          <button className="claude-load-more-btn" disabled={loading || offsets.length < 2}
            onClick={() => open(offsets.slice(0, -1))}>{t('claude.previousPart')}</button>
          <button className="claude-load-more-btn" disabled={loading || !page || page.done}
            onClick={() => page && open([...offsets, page.next])}>{t('claude.nextPart')}</button>
          <button className="claude-plan-modal-close" onClick={close} aria-label={t('common.close')}>&times;</button>
        </div>
        <pre className="claude-plan-modal-body" key={offsets.length}>
          {loading ? t('common.loading') : failed ? t('claude.remoteHistoryUnavailable') : page?.text}
        </pre>
      </div>
    </div>}
  </>
}
