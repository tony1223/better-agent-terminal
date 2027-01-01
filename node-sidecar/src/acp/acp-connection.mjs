// One Agent Client Protocol peer: a child process that speaks JSON-RPC 2.0 on its stdio, one frame
// per line. The agent may also call us (permission prompts), so both directions carry requests.

import { spawn as spawnChild, spawnSync } from 'node:child_process'
import { win32 } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { warn } from '../lib/logger.mjs'

const MAX_FRAME_CHARS = 64 * 1024 * 1024
const STDERR_TAIL_CHARS = 4000
const TERMINATE_GRACE_MS = 2000
// After SIGKILL, how long the processes of an agent may take to be gone before they are given up on.
const TREE_GONE_MS = 5000
const TREE_POLL_MS = 25
// After the process ends, how long its last output may still take to arrive on the pipes.
const DRAIN_MS = 500

// Keep closing processes here until their trees have stopped. A terminal or a
// session listing can be gone before the sidecar's stdin closes.
const processes = new Set()
process.once('exit', () => {
  for (const connection of processes) connection.killNow()
})

const envValue = (env, name) => Object.entries(env).find(([key]) => key.toLowerCase() === name)?.[1]

// Whether a process group still has a process in it. EPERM: it has one that is not ours to signal.
// Group 0 would be the sidecar's own: it is never asked about or signalled.
function groupAlive(group) {
  if (!group) return false
  try {
    process.kill(-group, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function signalGroup(group, name) {
  if (!group) return
  try { process.kill(-group, name) } catch { /* none left */ }
}

// How Windows ends a process together with every process it started: { command, args }.
export function treeKillCommand(pid, env = process.env) {
  const root = envValue(env, 'systemroot') || 'C:\\Windows'
  return { command: win32.join(root, 'System32', 'taskkill.exe'), args: ['/T', '/F', '/PID', String(pid)] }
}

/*! Windows argument escaping follows cross-spawn.
The MIT License (MIT)

Copyright (c) 2018 Made With MOXY Lda <hello@moxy.studio>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
// The characters cmd.exe acts on; a caret before one makes it plain.
const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/g
const caret = (text) => text.replace(CMD_SPECIAL, '^$1')

// An argument as a Windows program reads it back from its command line.
function quoteArgument(arg) {
  let quoted = '"'
  let backslashes = 0
  for (const char of String(arg)) {
    if (char === '\\') {
      backslashes += 1
      continue
    }
    quoted += '\\'.repeat(char === '"' ? backslashes * 2 + 1 : backslashes) + char
    backslashes = 0
  }
  return quoted + '\\'.repeat(backslashes * 2) + '"'
}

// How a program is started: { command, args, windowsVerbatimArguments } for spawn(). Windows
// starts a .cmd or .bat file only through cmd.exe, and cmd.exe takes one command line, not a list
// of arguments; it is built here rather than with the shell option, which joins the words as they
// are, so that a path with spaces or an argument with quotes or & arrives unchanged. cmd.exe reads
// an argument twice, on this line and where the batch file hands it on (%*): each one is quoted as
// programs read their command line, then every character cmd.exe acts on gets a caret, twice. The
// way of escaping is that of cross-spawn (MIT).
export function launchCommand(command, args = [], { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(command)) return { command, args: [...args], windowsVerbatimArguments: false }
  const line = [caret(win32.normalize(command)), ...args.map((arg) => caret(caret(quoteArgument(arg))))].join(' ')
  const shell = envValue(env, 'comspec') || 'cmd.exe'
  return { command: shell, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true }
}

export class AcpError extends Error {
  constructor(message, code = null, data = undefined) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.data = data
  }
}

export class AcpConnection {
  // handlers: onNotification(method, params), onRequest(method, params) -> result,
  // onExit({ code, signal, error, expected, message }).
  constructor({ command, args = [], cwd, env, handlers = {}, label = command, drainMs = DRAIN_MS }) {
    this.label = label
    this.handlers = handlers
    // For the owner to set: the conversation this process has open, or is about to load.
    this.conversation = null
    this.pending = new Map()
    this.nextId = 1
    this.exited = false
    this.exit = null
    this.stderrTail = ''
    this.closing = false
    this.done = new Promise((resolve) => { this.resolveDone = resolve })
    // The same exit, once the processes the agent started are gone as well (see endTree).
    this.ended = new Promise((resolve) => { this.resolveEnded = resolve })
    this.treeGone = false
    this.group = 0
    // A process that cannot be started is a connection that ends at once: spawn() throws for some
    // causes and reports the others with an 'error' event, and both end here in finish().
    this.child = null
    try {
      const launch = launchCommand(command, args)
      this.child = spawnChild(launch.command, launch.args, {
        cwd,
        env: { ...process.env, NO_COLOR: '1', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        // Except on Windows the agent leads a process group of its own, so that what it started
        // ends with it: an installed agent is often a launcher that runs the program as its child.
        detached: process.platform !== 'win32',
      })
      if (this.child.pid) {
        processes.add(this)
        if (process.platform !== 'win32') this.group = this.child.pid
      }
    } catch (error) {
      queueMicrotask(() => this.finish({ code: null, signal: null, error }))
      return
    }
    this.child.on('error', (error) => {
      // With a process id the process runs: the error is about a signal that could not be sent.
      if (this.child.pid) warn(`[acp] ${this.label}: ${error?.message ?? error}`)
      else this.finish({ code: null, signal: null, error })
    })
    // Without file descriptors to spare there is a process object but no pipes.
    if (!this.child.stdout) return
    const decoder = new StringDecoder('utf8')
    let pieces = [] // the current line so far; a line is searched for its end only once
    let size = 0
    let open = 2 // the two output pipes: what the process wrote last arrives before they end
    let gone = null
    const ended = () => {
      open -= 1
      if (gone && open === 0) this.finish(gone)
    }
    this.child.stdout.on('data', (chunk) => {
      const text = decoder.write(chunk)
      let start = 0
      let end
      while ((end = text.indexOf('\n', start)) !== -1) {
        const line = pieces.length ? pieces.join('') + text.slice(start, end) : text.slice(start, end)
        pieces = []
        size = 0
        start = end + 1
        this.receive(line)
      }
      if (start < text.length) {
        pieces.push(text.slice(start))
        size += text.length - start
        if (size > MAX_FRAME_CHARS) {
          pieces = []
          size = 0
          this.fail(new AcpError(`${this.label}: a frame is larger than ${MAX_FRAME_CHARS} characters`))
        }
      }
    })
    this.child.stdout.on('end', ended)
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS)
    })
    this.child.stderr.on('end', ended)
    // A write after the agent went away must not take the sidecar down with EPIPE.
    this.child.stdin.on('error', () => {})
    this.child.on('exit', (code, signal) => {
      gone = { code, signal, error: null }
      // A process the agent started may keep the pipes open; the wait for them is bounded.
      if (open === 0) this.finish(gone)
      else setTimeout(() => this.finish(gone), drainMs).unref?.()
    })
  }

  receive(line) {
    const text = line.trim()
    if (!text || this.exited) return
    let frame
    try {
      frame = JSON.parse(text)
    } catch {
      // Agents print banners and diagnostics; only frames matter.
      return
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return
    if (typeof frame.method === 'string') {
      if (frame.id === undefined || frame.id === null) {
        try {
          this.handlers.onNotification?.(frame.method, frame.params)
        } catch (error) {
          warn(`[acp] ${this.label}: ${frame.method} handler failed: ${error?.message ?? error}`)
        }
        return
      }
      this.answer(frame)
      return
    }
    const waiter = this.pending.get(frame.id)
    if (!waiter) return
    this.pending.delete(frame.id)
    clearTimeout(waiter.timer)
    if (frame.error) {
      const message = typeof frame.error.message === 'string' ? frame.error.message : 'agent error'
      waiter.reject(new AcpError(message, frame.error.code ?? null, frame.error.data))
    } else {
      waiter.resolve(frame.result ?? null)
    }
  }

  async answer(frame) {
    let reply
    try {
      if (!this.handlers.onRequest) throw new AcpError(`Method not found: ${frame.method}`, -32601)
      reply = { jsonrpc: '2.0', id: frame.id, result: (await this.handlers.onRequest(frame.method, frame.params)) ?? null }
    } catch (error) {
      reply = {
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: Number.isInteger(error?.code) ? error.code : -32603, message: error?.message ?? String(error) },
      }
    }
    this.write(reply)
  }

  // False only when the frame cannot reach the agent any more.
  write(frame) {
    if (this.exited || !this.child?.stdin?.writable) return false
    this.child.stdin.write(JSON.stringify(frame) + '\n')
    return true
  }

  // Resolves with the result; rejects with AcpError when the agent answers with an error, exits,
  // or (when timeoutMs is given) stays silent for that long.
  request(method, params, { timeoutMs = 0 } = {}) {
    if (this.exited) return Promise.reject(this.exitError())
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const waiter = { resolve, reject, timer: null }
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new AcpError(`${this.label}: no answer to ${method} within ${Math.round(timeoutMs / 1000)} s`))
        }, timeoutMs)
      }
      this.pending.set(id, waiter)
      // A process that did not start has no input: its end, which is on its way, answers with the cause.
      if (!this.write({ jsonrpc: '2.0', id, method, params }) && this.child?.stdin) {
        this.pending.delete(id)
        clearTimeout(waiter.timer)
        reject(new AcpError(`${this.label}: the agent no longer reads requests`))
      }
    })
  }

  notify(method, params) {
    return this.write({ jsonrpc: '2.0', method, params })
  }

  exitError() {
    const how = this.exit?.error
      ? `could not be started: ${this.exit.error.message}`
      : `ended (${this.exit?.signal ? `signal ${this.exit.signal}` : `code ${this.exit?.code}`})`
    const detail = this.stderrTail.trim().split('\n').slice(-3).join(' | ')
    return new AcpError(`${this.label} ${how}${detail ? `: ${detail}` : ''}`)
  }

  rejectAll(error) {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
  }

  fail(error) {
    this.rejectAll(error)
    this.close()
  }

  finish(exit) {
    if (this.exited) return
    this.exited = true
    this.exit = exit
    // Nothing is read any more: a process the agent left behind does not keep the pipes here open.
    this.child?.stdout?.destroy()
    this.child?.stderr?.destroy()
    const error = this.exitError()
    this.rejectAll(error)
    clearTimeout(this.killTimer)
    this.resolveDone(exit)
    try {
      this.handlers.onExit?.({ ...exit, expected: this.closing, message: error.message })
    } catch (handlerError) {
      warn(`[acp] ${this.label}: exit handler failed: ${handlerError?.message ?? handlerError}`)
    }
    this.endTree()
  }

  // What the agent started may outlive it. On Windows taskkill, when close() ran it, ends them.
  // Elsewhere what is left of the agent's group is told to end, killed when the agent's grace time
  // is over, and waited for. `ended` resolves when none is left, or when they do not go even then.
  endTree() {
    const gone = () => {
      processes.delete(this)
      this.treeGone = true
      clearTimeout(this.treeTimer)
      this.resolveEnded(this.exit)
    }
    if (process.platform === 'win32') {
      if (this.treeKill) this.treeKill.then(gone)
      else gone()
      return
    }
    const { group } = this
    if (!group || !groupAlive(group)) return gone()
    const since = this.closedAt ?? Date.now()
    let killed = false
    const check = () => {
      if (!groupAlive(group)) return gone()
      const waited = Date.now() - since
      if (!killed && waited >= TERMINATE_GRACE_MS) {
        killed = true
        signalGroup(group, 'SIGKILL')
      }
      if (waited >= TERMINATE_GRACE_MS + TREE_GONE_MS) {
        warn(`[acp] ${this.label}: processes it started are still there after SIGKILL; they are no longer waited for`)
        return gone()
      }
      this.treeTimer = setTimeout(check, TREE_POLL_MS)
    }
    signalGroup(group, 'SIGTERM')
    check()
  }

  // Ends the agent: closes its input, then terminates it, with the processes it started, if it is
  // still there after the grace time. Windows has no signal to ask with: there they are ended at
  // once. The returned promise resolves once they are all gone.
  close() {
    if (this.exited || this.closing) return this.ended
    this.closing = true
    this.closedAt = Date.now()
    try { this.child?.stdin?.end() } catch { /* already closed */ }
    if (process.platform === 'win32') {
      this.killTree()
    } else {
      this.signal('SIGTERM')
      this.killTimer = setTimeout(() => this.signal('SIGKILL'), TERMINATE_GRACE_MS)
      this.killTimer.unref?.()
    }
    return this.ended
  }

  // Windows has no process groups: taskkill ends the agent with every process it started (/T).
  killTree() {
    const pid = this.child?.pid
    if (!pid) return
    this.treeKill = new Promise((resolve) => {
      const directly = () => {
        this.signal('SIGKILL')
        resolve()
      }
      try {
        const { command, args } = treeKillCommand(pid)
        const killer = spawnChild(command, args, { windowsHide: true, stdio: 'ignore' })
        killer.on('error', directly)
        killer.on('exit', (code) => (code === 0 ? resolve() : directly()))
      } catch {
        directly()
      }
    })
  }

  // For the process exit path, where nothing asynchronous runs any more.
  killNow() {
    if (this.treeGone || !this.child?.pid) return
    this.closing = true
    if (process.platform !== 'win32') {
      signalGroup(this.group, 'SIGKILL')
      return
    }
    if (this.exited) return
    const { command, args } = treeKillCommand(this.child.pid)
    const result = spawnSync(command, args, { windowsHide: true, stdio: 'ignore', timeout: 5000 })
    if (result.error || result.status !== 0) this.signal('SIGKILL')
  }

  // A process that was not started has no process id, and nothing is signalled for it. Except on
  // Windows the signal goes to the agent's whole group.
  signal(name) {
    if (!this.child?.pid) return
    if (this.group) {
      try {
        process.kill(-this.group, name)
        return
      } catch (error) {
        if (error?.code === 'ESRCH') return
      }
    }
    try { this.child.kill(name) } catch { /* already gone */ }
  }
}
