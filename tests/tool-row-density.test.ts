// Locks the one-line tool row.
//
// A long session is mostly tool calls. Before this, a single *collapsed* tool
// could spend up to nine lines — a 3-line IN row plus a 4-line output preview
// plus labels — which pushed the assistant's actual replies off screen. The rule
// is now: collapsed means one line, and the only thing allowed to break it is an
// error, because a failed tool that reads identically to a successful one is
// worth the line.
//
// Both ClaudeAgentPanel and CodexAgentPanel render through this, so a regression
// here silently doubles the height of every timeline in the app.

import * as assert from 'assert'
import { formatCompactCount, formatToolElapsed, toolInputContent, toolInputSummary, toolRowLayout } from '../renderer/src/components/CodexAgentPanel.helpers.ts'

const OUT = 'line one\nline two\nline three\nline four\nline five'

// ---- collapsed: one line, nothing else ----

const collapsed = toolRowLayout({ expanded: false, hasInContent: true, outText: OUT, errorCount: 0 })
assert.equal(collapsed.showInRow, false, 'collapsed row must not render the IN row')
assert.equal(collapsed.showOutRow, false, 'collapsed row must not render the OUT row')
assert.equal(collapsed.showErrorRows, false, 'no errors, nothing to show')
assert.equal(collapsed.outSize, formatCompactCount(OUT.length), 'magnitude moves onto the header line')

// ---- expanded: the detail comes back ----

const expanded = toolRowLayout({ expanded: true, hasInContent: true, outText: OUT, errorCount: 0 })
assert.equal(expanded.showInRow, true)
assert.equal(expanded.showOutRow, true)
assert.equal(expanded.outSize, collapsed.outSize, 'the header keeps its chip when expanded')

// ---- errors are the one exception ----

const failedCollapsed = toolRowLayout({ expanded: false, hasInContent: true, outText: '', errorCount: 2 })
assert.equal(failedCollapsed.showErrorRows, true, 'a failure must be visible without expanding')
assert.equal(failedCollapsed.showInRow, false, 'an error does not bring the IN row back')
assert.equal(failedCollapsed.showOutRow, false)

// ---- failed (non-zero exit / is_error): the OUT row opens by itself ----

const failedRun = toolRowLayout({ expanded: false, hasInContent: true, outText: OUT, errorCount: 0, failed: true })
assert.equal(failedRun.showOutRow, true, 'a failed tool must show its output without a click')
assert.equal(failedRun.showInRow, false, 'failure does not bring the IN row back')
assert.equal(failedRun.outSize, formatCompactCount(OUT.length))
const failedNoOut = toolRowLayout({ expanded: false, hasInContent: true, outText: '', errorCount: 0, failed: true })
assert.equal(failedNoOut.showOutRow, false, 'nothing to open when there is no output')
const okRun = toolRowLayout({ expanded: false, hasInContent: true, outText: OUT, errorCount: 0, failed: false })
assert.equal(okRun.showOutRow, false, 'success stays one line')

// ---- elapsed chip ----

assert.equal(formatToolElapsed(undefined, 5000), null)
assert.equal(formatToolElapsed(1000, undefined), null)
assert.equal(formatToolElapsed(1000, 1900), null, 'sub-second durations are noise')
assert.equal(formatToolElapsed(1000, 2000), '1.0s')
assert.equal(formatToolElapsed(1000, 4240), '3.2s')
assert.equal(formatToolElapsed(1000, 73_000), '1m12s')
assert.equal(formatToolElapsed(1000, 3_726_000), '1h02m')

// ---- running / empty output ----

const running = toolRowLayout({ expanded: false, hasInContent: false, outText: '', errorCount: 0 })
assert.equal(running.outSize, null, 'no chip before there is any output')
assert.equal(running.showOutRow, false)

// An expanded row with no input worth showing still must not render an IN row.
const noInput = toolRowLayout({ expanded: true, hasInContent: false, outText: OUT, errorCount: 0 })
assert.equal(noInput.showInRow, false)
assert.equal(noInput.showOutRow, true)

// ---- compact magnitude formatting ----

assert.equal(formatCompactCount(0), '0')
assert.equal(formatCompactCount(312), '312')
assert.equal(formatCompactCount(999), '999')
assert.equal(formatCompactCount(1000), '1.0K')
assert.equal(formatCompactCount(1126), '1.1K')
assert.equal(formatCompactCount(9949), '9.9K')
// At/above 10K the decimal stops buying anything and costs row width.
assert.equal(formatCompactCount(10_000), '10K')
assert.equal(formatCompactCount(18_204), '18K')
assert.equal(formatCompactCount(999_999), '1000K')
assert.equal(formatCompactCount(1_000_000), '1.0M')
assert.equal(formatCompactCount(2_400_000), '2.4M')
assert.equal(formatCompactCount(15_000_000), '15M')
// Never wider than 6 characters, or it starts squeezing the argument column.
for (const n of [0, 999, 1000, 9949, 10_000, 999_999, 1_000_000, 15_000_000, 999_000_000]) {
  assert.ok(formatCompactCount(n).length <= 6, `${n} -> ${formatCompactCount(n)} is too wide`)
}

// ---- code-mode exec rows ----
// History keeps an `exec` script row when nothing else records its calls. Its
// header used to be the first 40 characters of source, cut off mid-token:
// `input: text(await tools.exec_command({cmd:"$Err`.

const exec = (script: string) => toolInputSummary('exec', { input: script })
assert.equal(exec('text(await tools.exec_command({cmd:"git status --short"}))'), 'git status --short')
assert.equal(
  exec("text(await tools.exec_command({cmd:\"$ErrorActionPreference = 'Stop'\\nGet-VM\"}))"),
  "$ErrorActionPreference = 'Stop'\nGet-VM",
  'string escapes in the script are decoded',
)
assert.equal(
  exec('const results = await Promise.allSettled([\n  tools.exec_command({"cmd": "git log -1"}),\n  tools.web__run({search_query: [{q: "codex"}]}),\n])'),
  'git log -1 +1 more',
)
assert.equal(
  exec('await tools.apply_patch("*** Begin Patch\\n*** Update File: renderer/src/App.tsx\\n@@\\n-a\\n+b\\n*** End Patch")'),
  'apply_patch renderer/src/App.tsx',
)
assert.equal(exec('text(await tools.write_stdin({session_id:99894,chars:"","yield_time_ms":1000}))'), 'write_stdin 99894')
assert.equal(exec('await tools.view_image({path: "shots/console.png"})'), 'view_image shots/console.png')
assert.equal(exec('text(await tools.exec_command({cmd: command}))'), 'exec_command', 'a non-literal command still names the call')
assert.equal(exec('\n  text(JSON.stringify({ ok: true }))\n'), 'text(JSON.stringify({ ok: true }))')

// The generic fallback marks a cut and never prints "[object Object]".
assert.equal(toolInputSummary('custom', { input: 'a'.repeat(50) }), `input: ${'a'.repeat(40)}…`)
assert.equal(toolInputSummary('custom', { options: { depth: 1 }, note: 'two\n  lines' }), 'options: {"depth":1}, note: two lines')
assert.equal(toolInputSummary('sleep', { durationMs: 20000 }), 'durationMs: 20000')

// Expanded, a lone free-form string reads as written rather than as JSON.
assert.equal(toolInputContent({ input: 'line one\nline two' }), 'line one\nline two')
assert.equal(toolInputContent({ input: 'x', extra: 1 }), JSON.stringify({ input: 'x', extra: 1 }, null, 2))

console.log('tool row density: passed')
