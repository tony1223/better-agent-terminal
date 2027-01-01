// The connection to one agent process: JSON-RPC frames on the process's input and output, one per
// line, in both directions; and what the owner of the connection learns when the process ends or
// cannot be started.

import * as assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { AcpConnection, AcpError, launchCommand, treeKillCommand } from '../../src/acp/acp-connection.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const connectionModule = join(here, '..', '..', 'src', 'acp', 'acp-connection.mjs')

// A peer is a Node program given on the command line. It has these two to speak with.
const PRELUDE = `
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const lines = require('node:readline').createInterface({ input: process.stdin });
`
const opened = new Set()
after(() => Promise.all([...opened].map((connection) => connection.close())))

function connect(options, handlers = {}) {
  const exits = []
  const connection = new AcpConnection({ label: 'Peer', ...options, handlers: { ...handlers, onExit: (exit) => exits.push(exit) } })
  opened.add(connection)
  return { connection, exits }
}

const peer = (program, handlers, options) => connect({ command: process.execPath, args: ['-e', PRELUDE + program], ...options }, handlers)

async function eventually(check, what, ms = 20_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('answers reach the requests they are for, in whatever order they come', async () => {
  const { connection } = peer(`
    const asked = [];
    lines.on('line', (line) => {
      asked.push(JSON.parse(line));
      if (asked.length < 3) return;
      send({ jsonrpc: '2.0', id: asked[2].id });
      send({ jsonrpc: '2.0', id: asked[1].id, result: asked[1] });
      send({ jsonrpc: '2.0', id: asked[0].id, result: asked[0] });
    });
  `)
  const answers = await Promise.all([
    connection.request('one', { n: 1 }),
    connection.request('two', ['a', 'b']),
    connection.request('three'),
  ])
  // The first two answers are the frames the peer was sent.
  assert.deepEqual(answers, [
    { jsonrpc: '2.0', id: 1, method: 'one', params: { n: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'two', params: ['a', 'b'] },
    null,
  ])
  assert.equal(connection.pending.size, 0)
})

test('an error answer rejects the request with what the agent said', async () => {
  const { connection } = peer(`
    lines.on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method === 'full') send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required', data: { hint: 'sign in' } } });
      else send({ jsonrpc: '2.0', id, error: {} });
    });
  `)
  await assert.rejects(connection.request('full'), (error) => {
    assert.ok(error instanceof AcpError)
    assert.deepEqual([error.message, error.code, error.data], ['Authentication required', -32000, { hint: 'sign in' }])
    return true
  })
  await assert.rejects(connection.request('bare'), (error) => {
    assert.deepEqual([error.name, error.message, error.code, error.data], ['AcpError', 'agent error', null, undefined])
    return true
  })
})

test('what the agent sends by itself reaches the handlers, and its requests are answered', async () => {
  const notes = []
  peer(`
    send({ jsonrpc: '2.0', method: 'note', params: { n: 1 } });
    send({ jsonrpc: '2.0', method: 'breaks-the-handler' });
    send({ jsonrpc: '2.0', id: 'r1', method: 'sum', params: [1, 2] });
    send({ jsonrpc: '2.0', id: 'r2', method: 'nothing' });
    send({ jsonrpc: '2.0', id: 'r3', method: 'unknown' });
    send({ jsonrpc: '2.0', id: 0, method: 'breaks' });
    lines.on('line', (line) => send({ jsonrpc: '2.0', method: 'got', params: JSON.parse(line) }));
  `, {
    onNotification: (method, params) => {
      notes.push([method, params])
      if (method === 'breaks-the-handler') throw new Error('the handler broke')
    },
    onRequest: async (method, params) => {
      if (method === 'sum') return params[0] + params[1]
      if (method === 'nothing') return undefined
      if (method === 'unknown') throw new AcpError('Method not found: unknown', -32601)
      throw new Error('the handler broke')
    },
  })
  const got = () => notes.filter(([method]) => method === 'got').map(([, frame]) => frame)
  await eventually(() => got().length === 4, 'the peer gets its four answers')
  assert.deepEqual(notes.slice(0, 2), [['note', { n: 1 }], ['breaks-the-handler', undefined]])
  const answers = new Map(got().map((frame) => [frame.id, frame]))
  assert.deepEqual(answers.get('r1'), { jsonrpc: '2.0', id: 'r1', result: 3 })
  assert.deepEqual(answers.get('r2'), { jsonrpc: '2.0', id: 'r2', result: null })
  assert.deepEqual(answers.get('r3'), { jsonrpc: '2.0', id: 'r3', error: { code: -32601, message: 'Method not found: unknown' } })
  // A handler that fails is an internal error, whatever the id of the request.
  assert.deepEqual(answers.get(0), { jsonrpc: '2.0', id: 0, error: { code: -32603, message: 'the handler broke' } })

  // Without anyone to answer, the peer is told that there is no such method.
  const unanswered = []
  peer(`
    send({ jsonrpc: '2.0', id: 9, method: 'sum' });
    lines.on('line', (line) => send({ jsonrpc: '2.0', method: 'got', params: JSON.parse(line) }));
  `, { onNotification: (method, params) => unanswered.push(params) })
  await eventually(() => unanswered.length === 1, 'the peer gets its answer')
  assert.deepEqual(unanswered, [{ jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'Method not found: sum' } }])
})

test('frames are read whole however the bytes arrive, and other lines are passed over', async () => {
  const { connection } = peer(`
    const frame = (id, text) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: text }) + '\\n');
    const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
    let asked = 0;
    lines.on('line', async () => {
      asked += 1;
      if (asked < 3) return;
      const first = frame(1, 'héllo 🌍 世界');
      const cut = first.indexOf(Buffer.from('🌍')) + 2; // inside a character
      const third = frame(3, 'three');
      process.stdout.write('Welcome to the agent\\n\\n[1, 2]\\n"text"\\n42\\nnull\\n{"half":\\n');
      process.stdout.write(first.subarray(0, cut));
      await pause();
      process.stdout.write(Buffer.concat([first.subarray(cut), frame(77, 'for nobody'), frame(2, 'two'), third.subarray(0, 9)]));
      await pause();
      process.stdout.write(third.subarray(9));
    });
  `)
  const answers = await Promise.all([connection.request('a'), connection.request('b'), connection.request('c')])
  assert.deepEqual(answers, ['héllo 🌍 世界', 'two', 'three'])
})

test('a line that does not end is not collected without limit', async () => {
  const { connection, exits } = peer(`
    lines.once('line', () => {
      const piece = 'x'.repeat(1024 * 1024);
      let sent = 0;
      const more = () => {
        while (sent < 80) {
          sent += 1;
          if (!process.stdout.write(piece)) return process.stdout.once('drain', more);
        }
      };
      more();
    });
  `)
  await assert.rejects(connection.request('a'), { name: 'AcpError', message: 'Peer: a frame is larger than 67108864 characters' })
  // The agent that sent it is ended.
  await connection.done
  assert.deepEqual(exits.map((exit) => exit.expected), [true])
})

test('a request that is not answered in its time is given up, and a late answer changes nothing', async () => {
  const notes = []
  const { connection } = peer(`
    lines.on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method !== 'slow') return send({ jsonrpc: '2.0', id, result: method });
      setTimeout(() => {
        send({ jsonrpc: '2.0', id, result: 'late' });
        send({ jsonrpc: '2.0', method: 'late-sent' });
      }, 1300);
    });
  `, { onNotification: (method) => notes.push(method) })

  await assert.rejects(connection.request('slow', {}, { timeoutMs: 1000 }), { name: 'AcpError', message: 'Peer: no answer to slow within 1 s' })
  assert.equal(connection.pending.size, 0)
  assert.equal(await connection.request('quick', {}, { timeoutMs: 60_000 }), 'quick')
  await eventually(() => notes.includes('late-sent'), 'the late answer arrives')
  assert.equal(await connection.request('again'), 'again')
})

test('an agent that ends rejects what waits with the last it wrote, and takes nothing more', async () => {
  const { connection, exits } = peer(`
    lines.once('line', () => {
      require('node:fs').writeSync(2, 'starting up\\nreading the licence\\nthe licence has expired\\ngiving up\\n');
      process.exit(4);
    });
  `)
  const message = 'Peer ended (code 4): reading the licence | the licence has expired | giving up'
  const waiting = await Promise.allSettled([connection.request('a'), connection.request('b', {}, { timeoutMs: 60_000 })])
  assert.deepEqual(waiting.map((item) => [item.status, item.reason?.name, item.reason?.message]), [
    ['rejected', 'AcpError', message],
    ['rejected', 'AcpError', message],
  ])
  assert.deepEqual(exits, [{ code: 4, signal: null, error: null, expected: false, message }])
  assert.equal(connection.exited, true)
  await assert.rejects(connection.request('c'), { name: 'AcpError', message })
  assert.equal(connection.notify('d'), false)
  assert.deepEqual(await connection.close(), { code: 4, signal: null, error: null })
  assert.equal(exits.length, 1)
})

test('an agent that is killed is reported by the signal', { skip: process.platform === 'win32' }, async () => {
  const { connection, exits } = peer(`lines.once('line', () => process.kill(process.pid, 'SIGKILL'));`)
  await assert.rejects(connection.request('a'), { message: 'Peer ended (signal SIGKILL)' })
  assert.deepEqual(exits.map((exit) => [exit.code, exit.signal, exit.expected]), [[null, 'SIGKILL', false]])
})

test('the end of an agent is reported with what comes last', { skip: process.platform === 'win32' }, async () => {
  // The peer ends at once. A process it started has its error output and writes there when told to.
  const dir = mkdtempSync(join(tmpdir(), 'bat-acp-connection-'))
  try {
    const signal = join(dir, 'go')
    execFileSync('mkfifo', [signal])
    const { connection } = peer(`
      lines.once('line', () => {
        require('node:child_process').spawn('sh', ['-c', 'read go < "$0"; echo said by the one left behind >&2', ${JSON.stringify(signal)}],
          { stdio: ['ignore', 'ignore', 'inherit'] });
        process.exit(3);
      });
    `, {}, { drainMs: 10 * 60_000 })
    const asked = connection.request('a')
    asked.catch(() => {})
    await eventually(() => connection.child.exitCode !== null, 'the peer ends')
    // The end is not reported yet: there may be more to read.
    assert.equal(connection.exited, false)
    await writeFile(signal, 'go\n')
    await assert.rejects(asked, { message: 'Peer ended (code 3): said by the one left behind' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the end of an agent does not wait for a process it left behind, and that process is ended after it', { skip: process.platform === 'win32' }, async () => {
  let left
  const { connection, exits } = peer(`
    lines.once('line', () => {
      const left = require('node:child_process').spawn('sleep', ['600'], { stdio: ['ignore', 'ignore', 'inherit'] });
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'left', params: left.pid }) + '\\n', () => process.exit(3));
    });
  `, { onNotification: (method, params) => { left = params } }, { drainMs: 50 })
  try {
    await assert.rejects(connection.request('a'), { message: 'Peer ended (code 3)' })
    assert.deepEqual(exits.map((exit) => [exit.code, exit.expected]), [[3, false]])
    assert.deepEqual([connection.child.stdout.destroyed, connection.child.stderr.destroyed], [true, true])
    // The connection has ended once the process it left behind is gone too.
    assert.deepEqual(await connection.close(), { code: 3, signal: null, error: null })
    assert.throws(() => process.kill(left, 0), { code: 'ESRCH' })
  } finally {
    try { if (left) process.kill(left, 'SIGKILL') } catch { /* gone */ }
  }
})

test('an error about a signal does not end the connection to a process that runs', async () => {
  const { connection, exits } = peer(`lines.on('line', (line) => send({ jsonrpc: '2.0', id: JSON.parse(line).id, result: 'here' }));`)
  assert.equal(await connection.request('hello'), 'here')
  connection.child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' }))
  assert.equal(connection.exited, false)
  assert.equal(await connection.request('hello'), 'here')
  assert.deepEqual(exits, [])
})

test('closing ends an agent that is running, and one that does not go by itself', async () => {
  const obliging = peer(`
    lines.on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (method === 'hello') send({ jsonrpc: '2.0', id, result: 'here' });
    });
  `)
  assert.equal(await obliging.connection.request('hello'), 'here')
  const waiting = obliging.connection.request('not answered')
  waiting.catch(() => {})
  const closed = obliging.connection.close()
  assert.equal(obliging.connection.close(), closed)
  await closed
  assert.deepEqual(obliging.exits.map((exit) => exit.expected), [true])
  await assert.rejects(waiting, { name: 'AcpError', message: /^Peer ended \(/ })

  // This one keeps its input open and takes no notice of being asked to end.
  const stubborn = peer(`
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    lines.on('line', (line) => send({ jsonrpc: '2.0', id: JSON.parse(line).id, result: process.pid }));
  `)
  const pid = await stubborn.connection.request('hello')
  const before = Date.now()
  const exit = await stubborn.connection.close()
  assert.deepEqual(stubborn.exits.map((item) => item.expected), [true])
  if (process.platform !== 'win32') {
    assert.deepEqual([exit.code, exit.signal], [null, 'SIGKILL'])
    assert.ok(Date.now() - before >= 1900, 'the process is given its time to end by itself')
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }
})

test('on Windows a .cmd or .bat program is started through cmd.exe, and each word reaches it as it is', () => {
  const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }
  const windows = (command, args) => launchCommand(command, args, { platform: 'win32', env })
  // cmd.exe reads its command line twice: once for the line given to it here and once more where
  // the batch file hands its arguments on (%*). Each argument is quoted as programs read their
  // command line, and a caret makes plain every character cmd.exe would act on, once for the
  // program's path and twice for the arguments; no quote is left for cmd.exe to pair up.
  assert.deepEqual(windows('C:\\Program Files (x86)\\nodejs\\agy.cmd', ['acp', 'two words', 'say "hi" & go', 'C:\\a folder\\', '100%']), {
    command: 'C:\\Windows\\system32\\cmd.exe',
    args: ['/d', '/s', '/c', '"' + [
      'C:\\Program^ Files^ ^(x86^)\\nodejs\\agy.cmd',
      '^^^"acp^^^"',
      '^^^"two^^^ words^^^"',
      '^^^"say^^^ \\^^^"hi\\^^^"^^^ ^^^&^^^ go^^^"',
      '^^^"C:\\a^^^ folder\\\\^^^"',
      '^^^"100^^^%^^^"',
    ].join(' ') + '"'],
    windowsVerbatimArguments: true,
  })
  // A path written with forward slashes is turned into one cmd.exe can read; without ComSpec it is cmd.exe.
  assert.deepEqual(launchCommand('C:/tools/agy.BAT', [], { platform: 'win32', env: {} }),
    { command: 'cmd.exe', args: ['/d', '/s', '/c', '"C:\\tools\\agy.BAT"'], windowsVerbatimArguments: true })
  // Other programs, and every program elsewhere, are started directly with their arguments.
  assert.deepEqual(windows('C:\\tools\\agy.exe', ['two words']), { command: 'C:\\tools\\agy.exe', args: ['two words'], windowsVerbatimArguments: false })
  assert.deepEqual(launchCommand('/opt/agy.cmd', ['two words'], { platform: 'linux', env }),
    { command: '/opt/agy.cmd', args: ['two words'], windowsVerbatimArguments: false })
})

test('on Windows an agent is ended by taskkill together with every process it started', () => {
  assert.deepEqual(treeKillCommand(4242, { SystemRoot: 'D:\\Windows' }),
    { command: 'D:\\Windows\\System32\\taskkill.exe', args: ['/T', '/F', '/PID', '4242'] })
  assert.equal(treeKillCommand(7, {}).command, 'C:\\Windows\\System32\\taskkill.exe')
})

test('a program that is not there ends the connection with the cause', async () => {
  const missing = join(here, 'no-such-program')
  const { connection, exits } = connect({ command: missing })
  await assert.rejects(connection.request('initialize'), { name: 'AcpError', message: `Peer could not be started: spawn ${missing} ENOENT` })
  assert.deepEqual(exits.map((exit) => [exit.error?.code, exit.expected, exit.message]),
    [['ENOENT', false, `Peer could not be started: spawn ${missing} ENOENT`]])
  assert.equal(connection.notify('x'), false)
  assert.equal((await connection.close()).error.code, 'ENOENT')
})

test('a process that cannot be created ends the connection with the cause', async () => {
  // To start in a folder that is a file is refused before there is a process.
  const { connection, exits } = connect({ command: process.execPath, args: ['-e', '0'], cwd: fileURLToPath(import.meta.url) })
  const asked = connection.request('initialize')
  asked.catch(() => {})
  assert.equal(connection.notify('x'), false)
  await assert.rejects(asked, { name: 'AcpError', message: /^Peer could not be started: spawn / })
  assert.deepEqual(exits.map((exit) => exit.expected), [false])
  await assert.rejects(connection.request('again'), { message: /^Peer could not be started: spawn / })
  await connection.close()
  assert.equal(exits.length, 1)
})

// Runs in a process of its own, in a session of its own and with few file descriptors: it uses
// them all up, so that the processes it then asks for cannot be given their pipes.
const WITHOUT_DESCRIPTORS = `
import { closeSync, openSync } from 'node:fs'
import { AcpConnection } from ${JSON.stringify(pathToFileURL(connectionModule).href)}

const held = []
try { for (;;) held.push(openSync('/dev/null', 'r')) } catch { /* none left */ }
const connect = () => {
  const exits = []
  const connection = new AcpConnection({
    command: process.execPath, args: ['-e', '0'], label: 'Peer',
    handlers: { onExit: (exit) => exits.push([exit.error?.code, exit.expected]) },
  })
  const asked = connection.request('initialize').then(() => 'answered', (error) => error.message)
  return { connection, exits, asked }
}
const left = connect()
const closed = connect()
let signalled = 0
closed.connection.child.kill = () => { signalled += 1; return false }
closed.connection.close()
for (const fd of held) closeSync(fd)
const report = []
for (const { connection, exits, asked } of [left, closed]) {
  report.push({ message: await asked, exits, takes: connection.notify('x') })
  await connection.close()
}
console.log(JSON.stringify({ held: held.length, signalled, report }))
`

test('a process there are no file descriptors for ends the connection with the cause', { skip: process.platform !== 'linux' }, async () => {
  const child = spawn('bash', ['-c', 'ulimit -n 64 && exec "$0" "$@"', process.execPath, '--input-type=module', '-e', WITHOUT_DESCRIPTORS], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { err += chunk })
  const [code, signal] = await new Promise((resolve) => child.on('close', (...how) => resolve(how)))
  assert.deepEqual([code, signal], [0, null], err)

  const { held, signalled, report } = JSON.parse(out)
  assert.ok(held > 0 && held < 64, `held ${held} descriptors`)
  assert.equal(signalled, 0, 'nothing is signalled for a process that was not started')
  const message = `Peer could not be started: spawn ${process.execPath} EMFILE`
  assert.deepEqual(report, [
    { message, exits: [['EMFILE', false]], takes: false },
    // Closed before the cause was known: nothing was there to end, and the end was asked for.
    { message, exits: [['EMFILE', true]], takes: false },
  ])
})
