// Only these presets select a local ACP process. The renderer cannot supply a
// command, arguments or environment variables.
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, extname, isAbsolute, join } from 'node:path'

const freeze = (agent) => Object.freeze({
  ...agent,
  args: Object.freeze(agent.args),
  presets: Object.freeze(agent.presets),
  homeDirs: Object.freeze(agent.homeDirs),
})

// `signIn` is what the user runs in a terminal when the agent answers that it is not signed in.
// `homeDirs` are the places under the home directory where the installer of the program puts it;
// a desktop app often starts without the shell's PATH.
export const AGENTS = Object.freeze([
  // Some CLIs expose ACP as a nested command. Keep each argument separate
  // so no shell or renderer-supplied command string is needed.
  freeze({
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    args: ['agent', 'stdio'],
    signIn: 'grok login',
    presets: ['grok-agent', 'grok-agent-worktree'],
    homeDirs: ['.grok/bin', '.local/bin'],
  }),
])

// Test peers exercise interleaved sessions without depending on the installed providers.
let catalog = AGENTS
export function __setCatalogForTests(providers) {
  catalog = providers ? Object.freeze(providers.map(freeze)) : AGENTS
}

export const agentById = (id) => catalog.find((agent) => agent.id === id) ?? null
export const agentForPreset = (preset) =>
  (typeof preset === 'string' && catalog.find((agent) => agent.presets.includes(preset))) || null

function isRunnable(path, platform) {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32') accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// The files Windows starts for a name: the name itself when it ends in one of the extensions in
// PATHEXT, otherwise the name with each of them in turn. A file without such an extension is not
// a program there; npm, for one, puts a shell script of the same name next to the .cmd it installs.
function windowsCandidates(base, env) {
  const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((item) => item.trim()).filter(Boolean)
  const own = extname(base).toLowerCase()
  if (own && extensions.some((extension) => extension.toLowerCase() === own)) return [base]
  return extensions.map((extension) => base + extension)
}

// The file a command stands for: itself when it is a path, otherwise the first match on PATH and
// then in the given directories under the home directory. null when there is none.
export function findProgram(command, homeDirs = [], env = process.env, platform = process.platform) {
  const candidates = platform === 'win32' ? (base) => windowsCandidates(base, env) : (base) => [base]
  const runnable = (path) => isRunnable(path, platform)
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    return candidates(command).find(runnable) ?? null
  }
  const home = homedir()
  const dirs = [
    ...(env.PATH ?? '').split(delimiter).filter(isAbsolute),
    ...homeDirs.map((dir) => join(home, dir)),
  ]
  for (const dir of dirs) {
    const found = candidates(join(dir, command)).find(runnable)
    if (found) return found
  }
  return null
}

// Tests substitute a scripted process for each provider. No RPC exposes this hook.
const testLaunchers = new Map()
export function __setAgentLauncherForTests(id, launcher) {
  if (launcher) testLaunchers.set(id, launcher)
  else testLaunchers.delete(id)
}

export function resolveAgent(agent) {
  const override = testLaunchers.get(agent.id)
  if (override) return { ...override, path: findProgram(override.command) }
  const { command, args, homeDirs } = agent
  return { command, args, path: findProgram(command, homeDirs) }
}

export function listAgents() {
  return catalog.map((agent) => {
    const { id, name, presets, signIn } = agent
    return { id, name, presets, signIn, available: resolveAgent(agent).path !== null }
  })
}
