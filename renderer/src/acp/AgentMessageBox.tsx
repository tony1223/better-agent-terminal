// The message box of an agent session: the text, the commands the agent offers after a slash, and
// the images that go with a message.

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { host } from '../host-api'
import { maybeResizeImageDataUrl, readFileAsDataUrl } from '../utils/file-data-url'
import { commandsFor, type AgentCommand } from './agent-timeline'
import { ACP_NAMESPACE } from './i18n'

const MAX_IMAGES = 5

interface AgentMessageBoxProps {
  name: string
  /** A session is open, so a message can be sent. */
  open: boolean
  /** A turn is in flight: a message sent now waits for it, and the turn can be stopped. */
  running: boolean
  /** Something else is shown in the box's place. What was typed stays. */
  hidden: boolean
  active: boolean
  commands: AgentCommand[]
  takesImages: boolean
  /** Says whether the message was handed over. One that was not is put back into the box. */
  onSend: (text: string, images: string[]) => Promise<boolean>
  onStop: () => void
  /** What the session lets the user choose, shown under the text. */
  children?: ReactNode
}

export function AgentMessageBox({
  name, open, running, hidden, active, commands, takesImages, onSend, onStop, children,
}: Readonly<AgentMessageBoxProps>) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const [text, setText] = useState('')
  const [images, setImages] = useState<string[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [picked, setPicked] = useState(0)
  // The text at which the user closed the list of commands. Typing on opens it again.
  const [closedAt, setClosedAt] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const pickedRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)

  const matches = useMemo(() => (closedAt === text ? [] : commandsFor(text, commands)), [closedAt, commands, text])
  const pickedIndex = Math.min(picked, matches.length - 1)

  useEffect(() => {
    if (active && open && !hidden) textareaRef.current?.focus()
  }, [active, hidden, open])

  useEffect(() => {
    pickedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [pickedIndex])

  const send = () => {
    const message = text.trim()
    if (!open || (!message && images.length === 0)) return
    const sent = images
    setText('')
    setImages([])
    setNotice(null)
    void onSend(message, sent).then(handedOver => {
      if (handedOver) return
      setText(before => before || message)
      setImages(before => (before.length > 0 ? before : sent))
    })
  }

  const complete = (command: AgentCommand) => {
    setText(`/${command.name} `)
    setPicked(0)
    textareaRef.current?.focus()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // A key that ends the composing of a character is not a key of ours.
    if (composingRef.current || event.nativeEvent.isComposing) return
    if (matches.length > 0) {
      const command = matches[pickedIndex]
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setPicked((pickedIndex + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length)
        return
      }
      // Enter on a name that is typed out in full sends it; on the start of one it completes it.
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && `/${command.name}` !== text)) {
        event.preventDefault()
        complete(command)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setClosedAt(text)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      send()
    } else if (event.key === 'Escape' && running) {
      event.preventDefault()
      onStop()
    }
  }

  const addImage = async (read: () => Promise<string | null>) => {
    try {
      const found = await read()
      if (!found) return
      const image = await maybeResizeImageDataUrl(found)
      setImages(before => (before.length >= MAX_IMAGES || before.includes(image) ? before : [...before, image]))
      setNotice(null)
    } catch {
      setNotice(t('images.failed'))
    }
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const clipboard = event.clipboardData
    // Text is pasted as text, whatever picture of it the clipboard holds as well.
    if (clipboard.getData('text/plain')) return
    const file = Array.from(clipboard.files).find(item => item.type.startsWith('image/'))
      ?? Array.from(clipboard.items).find(item => item.type.startsWith('image/'))?.getAsFile()
    if (file) {
      event.preventDefault()
      if (takesImages) void addImage(() => readFileAsDataUrl(file))
      else setNotice(t('images.notTaken', { name }))
    } else if (takesImages) {
      // The page is not always shown an image that is on this computer's clipboard. The app is.
      event.preventDefault()
      void addImage(async () => {
        const path: unknown = await host.clipboard.saveImage()
        return typeof path === 'string' && path ? host.image.readAsDataUrl(path) : null
      })
    }
  }

  return (
    <div className="claude-input-area" style={hidden ? { display: 'none' } : undefined}>
      {matches.length > 0 && (
        <div className="claude-slash-menu">
          {matches.map((command, index) => (
            <div
              key={command.name}
              ref={index === pickedIndex ? pickedRef : undefined}
              className={`claude-slash-item${index === pickedIndex ? ' selected' : ''}`}
              onClick={() => complete(command)}
              onMouseEnter={() => setPicked(index)}
            >
              <span className="claude-slash-name">/{command.name}</span>
              {command.argumentHint && <span className="claude-slash-hint">{command.argumentHint}</span>}
              <span className="claude-slash-desc">{command.description}</span>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={textareaRef}
        className="claude-input"
        rows={2}
        value={text}
        disabled={!open}
        onChange={event => { setText(event.target.value); setPicked(0) }}
        onKeyDown={onKeyDown}
        onCompositionStart={() => { composingRef.current = true }}
        onCompositionEnd={() => { setTimeout(() => { composingRef.current = false }, 0) }}
        onPaste={onPaste}
        placeholder={t(!open ? 'panel.placeholderClosed' : running ? 'panel.placeholderRunning' : 'panel.placeholder', { name })}
      />
      {notice && <div className="acp-agent-notice">{notice}</div>}
      {images.length > 0 && (
        <div className="claude-attachments">
          {images.map((image, index) => (
            <div key={index} className="claude-attachment">
              <img src={image} className="claude-attachment-thumb" alt="" />
              <button
                className="claude-attachment-remove"
                onClick={() => setImages(before => before.filter((_, at) => at !== index))}
                title={t('images.remove')}
              >
                &times;
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="claude-input-footer">
        <div className="claude-input-controls">{children}</div>
        <div className="claude-input-actions">
          {running && (
            <button className="claude-send-btn claude-stop-btn" onClick={onStop} title={t('panel.stop')}>■</button>
          )}
          <button
            className="claude-send-btn"
            onClick={send}
            disabled={!open || (!text.trim() && images.length === 0)}
            title={t('panel.send')}
          >
            ▶
          </button>
        </div>
      </div>
    </div>
  )
}
