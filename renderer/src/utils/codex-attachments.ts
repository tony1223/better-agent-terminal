import { splitCodexModelSelection } from './codex-models'

export interface CodexAttachment {
  path: string
  name: string
  asAudio?: boolean
}

const audioFormat = /\.(wav|mp3|m4a|ogg|webm)$/i
const videoFormat = /\.(mp4|m4v|mov|mkv|avi|wmv|mpg|mpeg|ogv|3gp|flv|webm)$/i
const otherAudio = /\.(aac|flac|opus|aiff?|wma|oga)$/i

// Evaluate at render and send time, since the model can change after a drop.
export function codexAttachmentMode(file: CodexAttachment, model: string) {
  const video = videoFormat.test(file.name)
  const audio = audioFormat.test(file.name)
  if (!video && !audio) return otherAudio.test(file.name) ? 'reference' : 'file'
  if (splitCodexModelSelection(model).model !== 'gpt-6.3-astra') return 'reference'
  // WebM can contain either. Default to video so we don't discard its frames.
  if (video) return audio && file.asAudio ? 'audio' : 'video'
  return file.asAudio === false ? 'path' : 'audio'
}

export function prepareCodexAttachments(prompt: string, files: CodexAttachment[], model: string) {
  const audioPaths: string[] = []
  const references: string[] = []
  let hasVideo = false
  for (const file of files) {
    const mode = codexAttachmentMode(file, model)
    if (mode === 'video') hasVideo = true
    if (mode === 'audio') audioPaths.push(file.path)
    else references.push(file.path)
  }
  // Codex's video_understanding tool reads host paths. Only supply a task
  // when there is no user question, leaving explicit instructions untouched.
  const prefix = references.map(path => '@' + path).join('\n')
  const task = hasVideo && !prompt.trim()
    ? 'Please describe the attached media, including the video and any sounds. Use video_understanding if available.'
    : prompt
  return { prompt: [prefix, task].filter(Boolean).join('\n\n'), audioPaths, hasVideo }
}

export function prepareCodexSteer(
  draft: string,
  images: readonly { dataUrl: string }[],
  files: CodexAttachment[],
  model: string,
) {
  const instruction = draft.trim().replace(/^\/steer(?:\s+|$)/, '')
  if (!instruction && !images.length && !files.length) return null
  const { prompt: text, audioPaths } = prepareCodexAttachments(instruction, files, model)
  // Older hosts reject unknown fields. Keep text-only requests compatible.
  return {
    text,
    ...(images.length ? { images: images.map(image => image.dataUrl) } : {}),
    ...(audioPaths.length ? { audioPaths } : {}),
  }
}
