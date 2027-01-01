// The rows of an agent session's timeline: what was said, what the agent did and what it changed.
// They are drawn with the classes and the shared parts of the other agents' timelines.

import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { AgentFilePreview } from '../components/AgentFilePreview'
import { AgentToolInput } from '../components/AgentToolInput'
import { AgentToolRow } from '../components/AgentToolRow'
import { ChatMarkdown } from '../components/ChatMarkdown'
import {
  clampToolOutputText,
  formatContentSize,
  formatFullTimestamp,
  formatTimestamp,
  formatToolElapsed,
  toolRowLayout,
} from '../components/CodexAgentPanel.helpers'
import { isToolCall } from '../types/claude-agent'
import {
  diffsOf,
  isShown,
  locationsOf,
  planEntriesOf,
  toolSummary,
  type AgentDiff,
  type AgentItem,
  type AgentToolCall,
  type TimelineFilter,
} from './agent-timeline'
import { ACP_NAMESPACE } from './i18n'

interface RowProps {
  item: AgentItem
  cwd: string
  filter: TimelineFilter
  /** The ids of the rows and blocks the user opened. */
  opened: ReadonlySet<string>
  onToggle: (id: string) => void
}

function Time({ at }: { at: number }) {
  if (!(at > 0)) return null
  return <span className="claude-msg-time" title={formatFullTimestamp(at)}>{formatTimestamp(at)}</span>
}

function DiffBlock({ diff, id, opened, onToggle }: { diff: AgentDiff; id: string; opened: boolean; onToggle: (id: string) => void }) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const created = diff.oldText === null
  // The preview prepares its lines once for an input it has seen, so the input stays the same
  // object for as long as the texts are the same.
  const input = useMemo(
    () => (diff.oldText === null ? { content: diff.newText } : { old_string: diff.oldText, new_string: diff.newText }),
    [diff.oldText, diff.newText],
  )
  return (
    <div className="acp-agent-diff">
      <div className="acp-agent-diff-path">
        {diff.path}
        {created && <span className="acp-agent-note">{t('panel.newFile')}</span>}
      </div>
      <AgentFilePreview input={input} variant={created ? 'write' : 'edit'} expanded={opened} toggleId={id} onToggle={onToggle} />
      {diff.truncated && <div className="acp-agent-note">{t('panel.diffInPart')}</div>}
    </div>
  )
}

const PLAN_MARKS: Record<string, string> = { completed: '☑', in_progress: '▶' }

function ToolRow({ tool, opened, onToggle }: { tool: AgentToolCall; opened: ReadonlySet<string>; onToggle: (id: string) => void }) {
  const { t } = useTranslation(ACP_NAMESPACE)
  const expanded = opened.has(tool.id)
  const failed = tool.status === 'error'
  const output = useMemo(() => clampToolOutputText(tool.result ?? ''), [tool.result])
  const plan = planEntriesOf(tool)
  const diffs = diffsOf(tool)
  const places = locationsOf(tool)
  // A plan is its entries, shown as a list: its input is not shown a second time as data.
  const layout = toolRowLayout({
    expanded,
    hasInContent: plan.length === 0 && Object.keys(tool.input).length > 0,
    outText: output,
    errorCount: 0,
    failed,
  })
  const showPlaces = expanded && places.length > 0
  return (
    <div className="tl-item" data-tool-id={tool.id}>
      <div className={`tl-dot ${tool.status === 'running' ? 'dot-running' : failed ? 'dot-error' : 'dot-success'}`} />
      <div className="tl-content">
        <AgentToolRow
          toolName={tool.toolName}
          summary={toolSummary(tool)}
          timestamp={tool.timestamp}
          outSize={layout.outSize}
          outSizeTitle={output ? formatContentSize(output) : null}
          elapsed={formatToolElapsed(tool.timestamp, tool.completedAt)}
          failed={failed}
          expanded={expanded}
          onToggle={() => onToggle(tool.id)}
        />
        {plan.length > 0 && (
          <div className="claude-todo-checklist">
            {plan.map((entry, index) => (
              <div key={index} className={`claude-todo-item claude-todo-${entry.status}`}>
                <span className="claude-todo-check">{PLAN_MARKS[entry.status] ?? '☐'}</span>
                <span className="claude-todo-text">{entry.content}</span>
              </div>
            ))}
          </div>
        )}
        {diffs.map((diff, index) => {
          const id = `diff:${tool.id}:${index}`
          return <DiffBlock key={id} diff={diff} id={id} opened={opened.has(id)} onToggle={onToggle} />
        })}
        {(layout.showInRow || layout.showOutRow || showPlaces) && (
          <div className="claude-tool-blocks">
            {layout.showInRow && (
              <div className="claude-tool-row">
                <span className="claude-tool-row-label">{t('panel.in')}</span>
                <span className="claude-tool-row-content"><AgentToolInput input={tool.input} /></span>
              </div>
            )}
            {showPlaces && (
              <div className="claude-tool-row">
                <span className="claude-tool-row-label">{t('panel.at')}</span>
                <span className="claude-tool-row-content">{places.join('\n')}</span>
              </div>
            )}
            {layout.showOutRow && (
              <div className={`claude-tool-row${failed ? ' claude-tool-failed-row' : ''}`}>
                <span className="claude-tool-row-label">{t('panel.out')}</span>
                <span className="claude-tool-row-content">{output}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export const AgentTimelineRow = memo(function AgentTimelineRow({ item, cwd, filter, opened, onToggle }: RowProps) {
  const { t } = useTranslation(ACP_NAMESPACE)
  if (!isShown(item, filter)) return null
  if (isToolCall(item)) return <ToolRow tool={item} opened={opened} onToggle={onToggle} />
  if (item.role === 'system') {
    return (
      <div className="tl-item tl-item-system">
        <div className={`tl-dot ${item.content.startsWith('Error:') ? 'dot-error' : 'dot-system'}`} />
        <div className="tl-content claude-message-system">
          {item.content}
          <Time at={item.timestamp} />
        </div>
      </div>
    )
  }
  if (item.role === 'user') {
    const state = item.status === 'sending' ? 'sending' : item.status === 'failed' ? 'failed' : null
    return (
      <div className={`tl-item tl-item-user${state ? ` msg-${state}` : ''}`} data-user-msg-id={item.id}>
        <div className="tl-dot dot-user" />
        <div className="tl-content claude-message-user">
          {item.content}
          {state && <span className="acp-agent-note">{t(state === 'sending' ? 'panel.sending' : 'panel.notSent')}</span>}
          <Time at={item.timestamp} />
        </div>
      </div>
    )
  }
  const thinkingId = `thinking:${item.id}`
  const thinkingOpened = opened.has(thinkingId)
  return (
    <div className="tl-item">
      <div className="tl-dot dot-assistant" />
      <div className="tl-content claude-message-assistant">
        {item.thinking && filter.thinking && (
          <div className="claude-thinking-block">
            <div className="claude-thinking-toggle" onClick={() => onToggle(thinkingId)}>
              <span className={`claude-tool-chevron ${thinkingOpened ? 'expanded' : ''}`}>&#9654;</span>
              <span className="claude-thinking-label">{t('panel.thinking')}</span>
            </div>
            {thinkingOpened && <pre className="claude-thinking-content">{item.thinking}</pre>}
          </div>
        )}
        {item.content && filter.assistant && <ChatMarkdown text={item.content} cwd={cwd} />}
        <Time at={item.timestamp} />
      </div>
    </div>
  )
})
