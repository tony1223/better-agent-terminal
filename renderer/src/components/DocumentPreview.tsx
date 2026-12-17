import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { host } from '../host-api'
import { workspaceStore } from '../stores/workspace-store'
import { canPreview, pdfBlob } from '../utils/file-preview'
import { formatErrorMessage } from '../utils/error-message'

// Both chat and the file tree reference paths on the active profile. A
// file:// iframe would instead look on the computer running the WebView.
const subscribe = (listener: () => void) => workspaceStore.subscribe(listener)
const profileKey = () => JSON.stringify([workspaceStore.getViewedRemoteOrigin(), workspaceStore.getViewedRemoteProfileId()])

export function DocumentPreview({ filePath }: { filePath: string }) {
  const profile = useSyncExternalStore(subscribe, profileKey)
  return <DocumentPage key={profile + filePath} filePath={filePath} />
}

function DocumentPage({ filePath }: { filePath: string }) {
  const { t } = useTranslation()
  const remote = workspaceStore.getViewedRemoteProfileId() !== null
  const pdf = canPreview(filePath) === 'pdf'
  const [preview, setPreview] = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!pdf) return
    if (navigator.pdfViewerEnabled === false) {
      setUnavailable(true)
      return
    }
    let cancelled = false
    let url: string | undefined
    host.image.readAsDataUrl(filePath).then(data => {
      if (cancelled) return
      url = URL.createObjectURL(pdfBlob(data))
      setPreview(url)
    }).catch(() => { if (!cancelled) setUnavailable(true) })
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [filePath, pdf])

  const handleDocument = async (action: 'open' | 'download' | 'reveal') => {
    setBusy(true)
    setError('')
    try {
      if (action === 'download') await host.fs.downloadFile(filePath)
      else if (action === 'reveal') await host.shell.revealPath(filePath)
      else if (remote) await host.fs.downloadAndOpenDocument(filePath)
      else await host.shell.openPath(filePath)
    } catch (err) {
      setError(formatErrorMessage(err, t('common.documentUnavailable')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="document-preview">
      <div className="document-actions">
        <button className="btn-primary" disabled={busy} onClick={() => void handleDocument('open')}>
          {t(remote ? 'common.downloadAndOpen' : 'common.openFile')}
        </button>
        <button className="btn-secondary" disabled={busy} onClick={() => void handleDocument('download')}>
          {t('common.downloadFile')}
        </button>
        {!remote && <button className="btn-secondary" disabled={busy} onClick={() => void handleDocument('reveal')}>
          {t('common.openContainingFolder')}
        </button>}
      </div>
      {busy && <div role="status">{t('common.loading')}</div>}
      {error && <div role="alert">{error}</div>}
      {pdf && (unavailable ? <div>{t('common.documentUnavailable')}</div>
        : preview ? <iframe src={preview} title={filePath} onError={() => setUnavailable(true)} />
        : <div>{t('common.loading')}</div>)}
    </div>
  )
}
