/**
 * ACP (Agent Client Protocol) expert client. Runs in the Electron main
 * process only: it starts the agent as a child process and speaks JSON-RPC
 * over its stdio, one message per line (https://agentclientprotocol.com).
 *
 * - One process per command and working folder, kept warm between turns and
 *   handed back after a while idle. Each FinoCurve conversation is an ACP
 *   session in it; a reference to it is stored on the expert's reply (like an
 *   A2A context id) so the next turn continues it. The reference names the
 *   process it came from, since a restarted agent may hand out the same ids
 *   again. A session from an earlier process is reloaded when the agent can
 *   (`session/load`), or started again with the recent transcript.
 * - `session/update` notifications stream back as chat chunks: message and
 *   thought chunks, tool calls (start and end), and plans.
 * - `session/request_permission` is answered by the expert's policy: allow,
 *   deny, or ask. Ask leaves it for the agent's own app only when that app can
 *   approve it (Hermes Glass, in its widget) and says so in the reply; other
 *   agents could only wait forever, so the tool is declined and the reply says
 *   how to allow it.
 * - Stopping sends `session/cancel` and answers open permission requests with
 *   `cancelled`, as the protocol asks.
 *
 * FinoCurve offers the agent no file system or terminal: the agent uses its own.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
// Runs Windows command shims (npx.cmd and the like) safely; plain spawn elsewhere.
import crossSpawn from 'cross-spawn'
import { buildA2APrompt } from '../a2aAgentChat'
import { isSlashCommand, splitCommand, type AcpAgentConfig, type AcpCommand } from '../acpConfig'
import type { ChatAttachment, ChatContext, ChatMessage, ChatStreamChunk } from '../types'

export const ACP_PROTOCOL_VERSION = 1
const SETUP_TIMEOUT_MS = 120_000
const IDLE_MS = 15 * 60_000
const CANCEL_GRACE_MS = 8_000
const STDERR_LINES = 20
/** How long to wait for an agent's command list once a session is open. */
const COMMANDS_WAIT_MS = 2_000

type Json = Record<string, unknown>

export interface AcpMode {
  id: string
  name: string
  description?: string
}

interface PermissionOption {
  optionId: string
  kind: string
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function asObject(value: unknown): Json {
  return value && typeof value === 'object' ? (value as Json) : {}
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * The PATH a child gets: FinoCurve's own, then the folders CLIs are usually
 * installed in. An app started from Finder has only the bare system PATH.
 */
export function childPath(): string {
  const home = homedir()
  const parts = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extra = [
    '.local/bin', '.cargo/bin', '.npm-global/bin', '.bun/bin', '.volta/bin', '.claude/local', 'Library/pnpm',
  ].map((dir) => join(home, dir))
  try {
    const nvm = join(home, '.nvm/versions/node')
    extra.push(...readdirSync(nvm).sort().reverse().map((version) => join(nvm, version, 'bin')))
  } catch {
    // No nvm.
  }
  extra.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin')
  for (const dir of extra) if (!parts.includes(dir)) parts.push(dir)
  // A PATH entry that is a file (not a folder) makes spawn fail with ENOTDIR.
  return parts.filter((dir) => {
    try {
      return statSync(dir).isDirectory()
    } catch {
      return false
    }
  }).join(delimiter)
}

/** The agent's working folder: the configured one (`~` is home), else home. */
export function resolveCwd(cwd: string | undefined): string {
  const value = cwd?.trim() || ''
  const resolved = !value ? homedir() : /^~(?=$|[\\/])/.test(value) ? join(homedir(), value.slice(1)) : value
  if (!existsSync(resolved)) throw new Error(`The working folder ${resolved} does not exist.`)
  return resolved
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
  }
}

/** What FinoCurve stores for a session: the process it lives in, and its id there. */
export function acpSessionRef(generation: string, sessionId: string): string {
  return `acp:${generation}:${sessionId}`
}

/** A stored session reference; one from before references named their process has no generation. */
export function parseAcpSessionRef(ref: string): { generation: string; sessionId: string } {
  const match = /^acp:([0-9a-f-]{36}):([\s\S]+)$/.exec(ref)
  return match ? { generation: match[1]!, sessionId: match[2]! } : { generation: '', sessionId: ref }
}

/** One running agent process and the JSON-RPC conversation with it. */
export class AcpConnection {
  private readonly child: ChildProcessWithoutNullStreams
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly updateListeners = new Map<string, (update: Json) => void>()
  private readonly permissionListeners = new Map<string, (id: unknown, params: Json) => void>()
  private readonly stderr: string[] = []
  private deathReason = ''
  /** Identifies this process: session references from another one are not its sessions. */
  readonly generation = randomUUID()
  readonly sessions = new Set<string>()
  /** Sessions given up while a prompt may still run in them; never continued. */
  readonly abandoned = new Set<string>()
  /**
   * Sessions whose cancelled prompt the agent has not answered yet. The next
   * turn waits for it (a steer prompts right after a cancel), so two prompts
   * never run in one session; past the grace period the session is abandoned.
   */
  readonly settling = new Map<string, Promise<void>>()
  /** The slash commands each session was last offered, most recent last. */
  readonly commands = new Map<string, AcpCommand[]>()
  /** The mode FinoCurve last selected in each session. */
  readonly appliedModes = new Map<string, string>()
  private readonly commandWaiters = new Map<string, () => void>()
  alive = true
  /** Callers using the connection right now; it is handed back only when idle. */
  busy = 0
  lastUsed = Date.now()
  idleTimer: ReturnType<typeof setTimeout> | null = null
  agentName = ''
  loadSession = false
  images = false
  ready: Promise<void>

  constructor(readonly key: string, command: string, cwd: string) {
    const words = splitCommand(command, { windows: process.platform === 'win32' })
    if (!words.length) throw new Error("The agent's command is empty.")
    const [program, ...args] = words
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: childPath() }
    // ELECTRON_RUN_AS_NODE and friends must not leak into a Node-based agent.
    delete env.ELECTRON_RUN_AS_NODE
    this.child = crossSpawn(program!.startsWith('~/') ? join(homedir(), program!.slice(2)) : program!, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams
    this.child.on('error', (error: NodeJS.ErrnoException) => {
      this.die(error.code === 'ENOENT'
        ? `Could not start ${program}: it was not found. Enter its full path (for Hermes Glass, e.g. /path/to/hg-server acp).`
        : `Could not start ${program}: ${error.message}`)
    })
    this.child.on('exit', (code, signal) => {
      const how = signal ? `was stopped (${signal})` : `exited${code === null ? '' : ` with code ${code}`}`
      const said = this.stderr.join('\n').trim()
      this.die(`The ACP agent ${how}${said ? `: ${said.slice(-600)}` : '.'}`)
    })
    this.child.stdin.on('error', () => undefined)
    createInterface({ input: this.child.stdout }).on('line', (line) => this.onLine(line))
    createInterface({ input: this.child.stderr }).on('line', (line) => {
      if (!line.trim()) return
      this.stderr.push(line)
      if (this.stderr.length > STDERR_LINES) this.stderr.shift()
    })
    this.ready = this.initialize()
    // A failed start is reported to whoever awaits `ready`; never unhandled.
    this.ready.catch(() => undefined)
  }

  private async initialize(): Promise<void> {
    const result = asObject(await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'finocurve', title: 'FinoCurve', version: '1' },
    }, SETUP_TIMEOUT_MS))
    const caps = asObject(result.agentCapabilities)
    this.loadSession = caps.loadSession === true
    this.images = asObject(caps.promptCapabilities).image === true
    const info = asObject(result.agentInfo)
    this.agentName = str(info.title) || str(info.name)
  }

  private die(reason: string): void {
    if (!this.alive) return
    this.alive = false
    this.deathReason = reason
    for (const { reject } of this.pending.values()) reject(new Error(reason))
    this.pending.clear()
  }

  kill(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.die('The ACP agent was shut down.')
    try {
      this.child.kill()
    } catch {
      // Already gone.
    }
  }

  private send(message: Json): void {
    if (!this.alive) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  request(method: string, params: Json, timeoutMs?: number, onSent?: (id: number) => void): Promise<unknown> {
    if (!this.alive) return Promise.reject(new Error(this.deathReason || 'The ACP agent is not running.'))
    const id = this.nextId++
    onSent?.(id)
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`The ACP agent did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`))
        }, timeoutMs)
        : null
      this.pending.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve(value) },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error) },
      })
      this.send({ id, method, params })
    })
  }

  /** Gives up on a request: it is settled with `error`, and a late answer is ignored. */
  settle(id: number, error: Error): void {
    const waiter = this.pending.get(id)
    this.pending.delete(id)
    waiter?.reject(error)
  }

  /** A session whose prompt may still be running: no later turn may continue it. */
  abandon(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.abandoned.add(sessionId)
    this.commands.delete(sessionId)
    this.appliedModes.delete(sessionId)
  }

  notify(method: string, params: Json): void {
    this.send({ method, params })
  }

  respond(id: unknown, result: unknown): void {
    this.send({ id, result })
  }

  /** Resolves once the session has a command list, or after `ms`. */
  waitForCommands(sessionId: string, ms: number): Promise<void> {
    if (this.commands.has(sessionId)) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.commandWaiters.delete(sessionId)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.commandWaiters.set(sessionId, done)
    })
  }

  /** Select a session's mode; remembered first, since its effects can arrive with the reply. */
  async setMode(sessionId: string, mode: string): Promise<void> {
    const before = this.appliedModes.get(sessionId)
    this.appliedModes.set(sessionId, mode)
    try {
      await this.request('session/set_mode', { sessionId, modeId: mode }, SETUP_TIMEOUT_MS)
    } catch (error) {
      if (before === undefined) this.appliedModes.delete(sessionId)
      else this.appliedModes.set(sessionId, before)
      throw error
    }
  }

  onUpdate(sessionId: string, listener: ((update: Json) => void) | null): void {
    if (listener) this.updateListeners.set(sessionId, listener)
    else this.updateListeners.delete(sessionId)
  }

  onPermission(sessionId: string, listener: ((id: unknown, params: Json) => void) | null): void {
    if (listener) this.permissionListeners.set(sessionId, listener)
    else this.permissionListeners.delete(sessionId)
  }

  private onLine(line: string): void {
    let message: Json
    try {
      message = asObject(JSON.parse(line))
    } catch {
      return
    }
    const method = str(message.method)
    const hasId = message.id !== undefined && message.id !== null
    if (!method && hasId) {
      const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
      if (!waiter) return
      this.pending.delete(message.id as number)
      if (message.error) {
        const error = asObject(message.error)
        const code = typeof error.code === 'number' ? error.code : 0
        waiter.reject(new RpcError(code, str(error.message) || `The ACP agent returned error ${code}.`))
      } else {
        waiter.resolve(message.result ?? null)
      }
      return
    }
    const params = asObject(message.params)
    const sessionId = str(params.sessionId)
    if (method === 'session/update') {
      const update = asObject(params.update)
      if (str(update.sessionUpdate) === 'available_commands_update') {
        this.commands.delete(sessionId)
        this.commands.set(sessionId, parseAcpCommands(update.availableCommands))
        this.commandWaiters.get(sessionId)?.()
        return
      }
      this.updateListeners.get(sessionId)?.(update)
      return
    }
    if (method === 'session/request_permission' && hasId) {
      const listener = this.permissionListeners.get(sessionId)
      if (listener) listener(message.id, params)
      // Nobody is in this session's turn: nothing can be approved.
      else this.respond(message.id, { outcome: { outcome: 'cancelled' } })
      return
    }
    if (hasId) {
      this.send({ id: message.id, error: { code: -32601, message: `FinoCurve does not offer ${method}.` } })
    }
  }
}

const pool = new Map<string, AcpConnection>()

function drop(conn: AcpConnection): void {
  conn.kill()
  if (pool.get(conn.key) === conn) pool.delete(conn.key)
}

/** Hands the process back once nobody has used it for IDLE_MS, whether or not ACP is used again. */
function scheduleIdle(conn: AcpConnection): void {
  if (conn.idleTimer) clearTimeout(conn.idleTimer)
  conn.idleTimer = null
  if (!conn.alive || conn.busy > 0) return
  conn.idleTimer = setTimeout(() => {
    conn.idleTimer = null
    if (conn.busy === 0) drop(conn)
  }, IDLE_MS)
  // The timer alone does not keep the app (or a test run) alive.
  conn.idleTimer.unref?.()
}

/** Ends one use of a connection from `acpConnection`. */
export function releaseAcpConnection(conn: AcpConnection): void {
  conn.busy = Math.max(0, conn.busy - 1)
  conn.lastUsed = Date.now()
  scheduleIdle(conn)
}

/**
 * The running, initialized agent for this configuration, started if needed.
 * The connection is held until `releaseAcpConnection`, so it is not handed
 * back while in use.
 */
export async function acpConnection(config: AcpAgentConfig): Promise<{ conn: AcpConnection; cwd: string }> {
  for (const conn of pool.values()) if (!conn.alive) drop(conn)
  const cwd = resolveCwd(config.cwd)
  const key = JSON.stringify([config.command.trim(), cwd])
  let conn = pool.get(key)
  if (!conn || !conn.alive) {
    conn = new AcpConnection(key, config.command.trim(), cwd)
    pool.set(key, conn)
  }
  conn.busy += 1
  conn.lastUsed = Date.now()
  scheduleIdle(conn)
  try {
    await conn.ready
  } catch (error) {
    conn.busy -= 1
    drop(conn)
    throw error
  }
  return { conn, cwd }
}

/** Stop every agent process (app quit). */
export function shutdownAcpAgents(): void {
  for (const conn of pool.values()) conn.kill()
  pool.clear()
}

function modesOf(result: unknown): AcpMode[] {
  const modes = asObject(asObject(result).modes)
  return (Array.isArray(modes.availableModes) ? modes.availableModes : [])
    .map(asObject)
    .filter((mode) => str(mode.id))
    .map((mode) => ({
      id: str(mode.id),
      name: str(mode.name) || str(mode.id),
      ...(str(mode.description) ? { description: str(mode.description) } : {}),
    }))
}

function signInHint(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof RpcError && (error.code === -32000 || /auth|sign.?in|log.?in/i.test(message))) {
    return new Error(`${message} Sign in with the agent's own CLI first, then try again.`)
  }
  return error instanceof Error ? error : new Error(message)
}

async function newSession(conn: AcpConnection, cwd: string): Promise<{ id: string; modes: AcpMode[] }> {
  const result = asObject(await conn.request('session/new', { cwd, mcpServers: [] }, SETUP_TIMEOUT_MS).catch((error) => {
    throw signInHint(error)
  }))
  const id = str(result.sessionId)
  if (!id) throw new Error('The ACP agent opened a session without an id.')
  conn.sessions.add(id)
  return { id, modes: modesOf(result) }
}

export async function testAcpAgentConnection(config: AcpAgentConfig): Promise<{
  ok: boolean
  error?: string
  agentName?: string
  agents?: AcpMode[]
}> {
  try {
    const { conn, cwd } = await acpConnection(config)
    try {
      const { modes } = await newSession(conn, cwd)
      const name = conn.agentName || 'the ACP agent'
      if (config.mode && modes.length > 0 && !modes.some((mode) => mode.id === config.mode)) {
        return { ok: false, error: `${name} does not offer a mode "${config.mode}".`, agentName: name, agents: modes }
      }
      return { ok: true, agentName: name, agents: modes }
    } finally {
      releaseAcpConnection(conn)
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not start the ACP agent.' }
  }
}

/** An `availableCommands` list, cleaned. */
export function parseAcpCommands(list: unknown): AcpCommand[] {
  return (Array.isArray(list) ? list : [])
    .map(asObject)
    .map((c) => ({ name: str(c.name).trim().replace(/^\//, ''), description: str(c.description), hint: str(asObject(c.input).hint) }))
    .filter((c) => c.name)
    .map(({ hint, ...c }) => (hint ? { ...c, hint } : c))
}

/**
 * The slash commands this expert's agent offers. For a conversation whose
 * session this process holds (`sessionId`), that session's own list, since its
 * mode may have been switched inside it. Otherwise the configured mode's: from
 * a session already open in that mode, else from a fresh one.
 */
export async function listAcpCommands(config: AcpAgentConfig, sessionRef?: string): Promise<AcpCommand[]> {
  const { conn, cwd } = await acpConnection(config)
  try {
    const ref = sessionRef ? parseAcpSessionRef(sessionRef) : null
    // A session from another process is not the one with that id here.
    const sessionId = ref && ref.generation === conn.generation ? ref.sessionId : undefined
    return await commandsOf(conn, cwd, config.mode ?? '', sessionId)
  } finally {
    releaseAcpConnection(conn)
  }
}

async function commandsOf(conn: AcpConnection, cwd: string, mode: string, sessionId: string | undefined): Promise<AcpCommand[]> {
  if (sessionId && conn.sessions.has(sessionId)) {
    await conn.waitForCommands(sessionId, COMMANDS_WAIT_MS)
    const own = conn.commands.get(sessionId)
    if (own) return own
  }
  const open = [...conn.commands.keys()].reverse().find((id) => (conn.appliedModes.get(id) ?? '') === mode)
  if (open) return conn.commands.get(open)!
  const { id } = await newSession(conn, cwd)
  if (mode) {
    // The mode's own list replaces the one the session opened with.
    await conn.waitForCommands(id, 300)
    const opened = conn.commands.get(id)
    conn.commands.delete(id)
    await conn.setMode(id, mode)
    await conn.waitForCommands(id, COMMANDS_WAIT_MS)
    if (!conn.commands.has(id) && opened) conn.commands.set(id, opened)
  } else {
    await conn.waitForCommands(id, COMMANDS_WAIT_MS)
  }
  return conn.commands.get(id) ?? []
}

/**
 * Whether the agent's own app can approve a permission request FinoCurve
 * leaves open. Hermes Glass shows them in its widget; a plain stdio agent has
 * nowhere else to ask, so a request left open would never be answered.
 */
export function approvesElsewhere(agentName: string): boolean {
  return /hermes/i.test(agentName)
}

/** The option a policy picks, or null to leave the request to someone else. */
export function choosePermission(options: PermissionOption[], policy: AcpAgentConfig['permissions']): PermissionOption | null | 'cancel' {
  const pick = (...kinds: string[]) => kinds.map((kind) => options.find((o) => o.kind === kind)).find(Boolean) ?? null
  if (policy === 'allow') return pick('allow_once', 'allow_always') ?? 'cancel'
  if (policy === 'deny') return pick('reject_once', 'reject_always') ?? 'cancel'
  return null
}

/** A plan as a checklist: ☑ done, ◐ in progress, ☐ pending. */
export function planText(entries: unknown): string {
  return (Array.isArray(entries) ? entries : [])
    .map(asObject)
    .filter((entry) => str(entry.content))
    .map((entry) => `${entry.status === 'completed' ? '☑' : entry.status === 'in_progress' ? '◐' : '☐'} ${str(entry.content)}`)
    .join('\n')
}

/**
 * Turns `session/update` notifications into chat chunks, remembering tool
 * titles so a tool's end is reported under the name its start used.
 */
export class AcpUpdateTranslator {
  private readonly tools = new Map<string, string>()
  private readonly ended = new Set<string>()
  hasText = false

  translate(update: Json): ChatStreamChunk[] {
    const kind = str(update.sessionUpdate)
    const text = str(asObject(update.content).text)
    if (kind === 'agent_message_chunk') {
      if (!text) return []
      this.hasText = true
      return [{ type: 'answer', content: text }]
    }
    if (kind === 'agent_thought_chunk') return text ? [{ type: 'reasoning', content: text }] : []
    if (kind === 'plan') {
      const plan = planText(update.entries)
      return plan ? [{ type: 'reasoning', content: `Plan:\n${plan}\n` }] : []
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = str(update.toolCallId)
      if (!id) return []
      const out: ChatStreamChunk[] = []
      const title = str(update.title).trim()
      if (!this.tools.has(id)) {
        const name = title || str(update.kind) || 'tool'
        this.tools.set(id, name)
        out.push({ type: 'tool_start', toolName: name })
      }
      const status = str(update.status)
      if ((status === 'completed' || status === 'failed') && !this.ended.has(id)) {
        this.ended.add(id)
        out.push({ type: 'tool_end', toolName: this.tools.get(id)!, status: status === 'failed' ? 'error' : 'success' })
      }
      return out
    }
    return []
  }
}

/**
 * Images as ACP image blocks. In a continued session, those of every user
 * message the agent has not seen; in a new one, those of the latest user
 * message with any. Either way a request-only prompt appended after another
 * expert's answer (group chats) does not hide the user's own images.
 */
export function imageBlocks(messages: ChatMessage[], resumed: boolean): { blocks: Json[]; forwarded: Set<ChatAttachment> } {
  const imagesOf = (message: ChatMessage) =>
    message.role === 'user' ? (message.attachments ?? []).filter((file) => file.mimeType.startsWith('image/')) : []
  const images = resumed
    ? messages.flatMap(imagesOf)
    : [...messages].reverse().map(imagesOf).find((list) => list.length > 0) ?? []
  return {
    blocks: images.map((file) => ({ type: 'image', mimeType: file.mimeType, data: file.dataBase64 })),
    forwarded: new Set(images),
  }
}

export interface AcpStreamOptions {
  config: AcpAgentConfig
  expertName: string
  messages: ChatMessage[]
  groupChat?: ChatContext['groupChat']
  /** Continue this ACP session; only the trailing unseen messages are sent. */
  session?: ChatContext['a2aSession']
  signal?: AbortSignal
}

export async function* streamAcpAgentChat(options: AcpStreamOptions): AsyncGenerator<ChatStreamChunk, void, unknown> {
  const { config, signal, expertName } = options
  if (signal?.aborted) throw abortError()

  // Stop must release the chat at once while the agent is still starting or
  // opening the session, not only once the prompt runs: every setup wait races this.
  let rejectAborted: (error: Error) => void = () => undefined
  const abortedSetup = new Promise<never>((_, reject) => { rejectAborted = reject })
  abortedSetup.catch(() => undefined)
  const untilStopped = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, abortedSetup])
  const onSetupAbort = () => rejectAborted(abortError())
  signal?.addEventListener('abort', onSetupAbort, { once: true })

  const starting = acpConnection(config)
  let started: Awaited<typeof starting>
  try {
    started = await untilStopped(starting)
  } catch (error) {
    signal?.removeEventListener('abort', onSetupAbort)
    // Stopped while it started: hand it back once it is up.
    starting.then(({ conn }) => releaseAcpConnection(conn), () => undefined)
    throw error
  }
  const { conn, cwd } = started

  const queue: ({ chunk: ChatStreamChunk } | { done: true; result?: unknown; error?: unknown })[] = []
  let wake: (() => void) | null = null
  const push = (item: (typeof queue)[number]) => {
    queue.push(item)
    wake?.()
    wake = null
  }
  const openPermissions = new Set<unknown>()
  let sessionId = ''
  let promptId: number | undefined
  let promptSettled: Promise<void> | null = null
  let promptDone = false
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  let aborted = false

  const onAbort = () => {
    if (aborted) return
    aborted = true
    for (const id of openPermissions) conn.respond(id, { outcome: { outcome: 'cancelled' } })
    openPermissions.clear()
    if (sessionId) conn.notify('session/cancel', { sessionId })
    // An agent that ignores the cancel does not hold the chat hostage. Its
    // prompt may still be running, so the session is given up: a later turn
    // starts another instead of getting this one's updates or prompting it twice.
    graceTimer = setTimeout(() => {
      if (sessionId) conn.abandon(sessionId)
      if (promptId !== undefined) conn.settle(promptId, abortError())
      push({ done: true, error: abortError() })
    }, CANCEL_GRACE_MS)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) onAbort()

  try {
    // Continue the conversation's session if this process holds it (or can reload it).
    let resumed = false
    const saved = options.session?.contextId ? parseAcpSessionRef(options.session.contextId) : null
    const wanted = saved?.sessionId
    // A turn just cancelled in this session (a steer) may still be winding down.
    const cancelling = saved && saved.generation === conn.generation ? conn.settling.get(saved.sessionId) : undefined
    if (cancelling) await untilStopped(cancelling)
    if (saved && saved.generation === conn.generation && conn.sessions.has(saved.sessionId)) {
      sessionId = saved.sessionId
      resumed = true
    } else if (wanted && conn.loadSession && !conn.sessions.has(wanted) && !conn.abandoned.has(wanted)) {
      // From an earlier process: reload it by id, unless this process already
      // uses that id for another conversation.
      try {
        await untilStopped(conn.request('session/load', { sessionId: wanted, cwd, mcpServers: [] }, SETUP_TIMEOUT_MS))
        conn.sessions.add(wanted)
        sessionId = wanted
        resumed = true
      } catch {
        if (aborted || signal?.aborted) throw abortError()
        // Not reloadable: a new session with the recent transcript below.
      }
    }
    if (!sessionId) sessionId = (await untilStopped(newSession(conn, cwd))).id
    if (aborted || signal?.aborted) throw abortError()
    // Only when FinoCurve has not selected it here yet: a mode the user switched
    // to inside the conversation (Hermes Glass: /agent) stays.
    if (config.mode && conn.appliedModes.get(sessionId) !== config.mode) {
      await untilStopped(conn.setMode(sessionId, config.mode)).catch((error) => {
        if (aborted || signal?.aborted) throw abortError()
        throw new Error(`Could not switch ${expertName} to mode "${config.mode}": ${error instanceof Error ? error.message : error}`)
      })
    }
    yield { type: 'session', contextId: acpSessionRef(conn.generation, sessionId) }

    const turn = resumed ? options.messages.slice(-Math.max(1, options.session?.newMessageCount ?? 1)) : options.messages
    const { blocks, forwarded } = conn.images ? imageBlocks(turn, resumed) : { blocks: [], forwarded: new Set<ChatAttachment>() }
    const latest = [...turn].reverse().find((message) => message.role === 'user')?.content.trim() ?? ''
    // A slash command goes as typed: the agent only runs it at the start of the prompt.
    const text = isSlashCommand(latest) ? latest : buildA2APrompt({
      expertName,
      // Images that go as image blocks are not "attachments that could not be forwarded".
      messages: turn.map((message) => message.attachments
        ? { ...message, attachments: message.attachments.filter((file) => !forwarded.has(file)) }
        : message),
      groupChat: options.groupChat,
      resumed,
    })

    const translator = new AcpUpdateTranslator()
    conn.onUpdate(sessionId, (update) => {
      for (const chunk of translator.translate(update)) push({ chunk })
    })
    conn.onPermission(sessionId, (id, params) => {
      const options = (Array.isArray(params.options) ? params.options : [])
        .map(asObject)
        .map((o) => ({ optionId: str(o.optionId), kind: str(o.kind) }))
        .filter((o) => o.optionId)
      const title = str(asObject(params.toolCall).title).trim()
      const note = (content: string) => push({ chunk: { type: 'answer', content: `${translator.hasText ? '\n\n' : ''}${content}\n\n` } })
      let choice = choosePermission(options, config.permissions)
      // Nothing else can approve it: decline instead of waiting forever.
      const declined = choice === null && !approvesElsewhere(conn.agentName)
      if (declined) choice = choosePermission(options, 'deny')
      if (choice === 'cancel') {
        conn.respond(id, { outcome: { outcome: 'cancelled' } })
      } else if (choice) {
        conn.respond(id, { outcome: { outcome: 'selected', optionId: choice.optionId } })
      } else {
        openPermissions.add(id)
        note(`> ⏸ ${expertName} is waiting for approval${title ? `: ${title}` : ''}. ` +
          'Approve or reject it in Hermes Glass (the widget); this reply continues once it is answered. ' +
          "To stop waiting, stop this reply. A change to this expert's tool permissions applies from the next request.")
      }
      if (declined) {
        note(`> ⛔ ${expertName} asked to use a tool${title ? ` (${title})` : ''}, and FinoCurve cannot show the approval, ` +
          "so it was declined. To let it run tools, set this expert's tool permissions to allow.")
      }
    })

    const prompt = [{ type: 'text', text }, ...blocks]
    promptSettled = conn.request('session/prompt', { sessionId, prompt }, undefined, (id) => { promptId = id }).then(
      (result) => { promptDone = true; push({ done: true, result }) },
      (error) => { promptDone = true; push({ done: true, error }) },
    )

    for (;;) {
      if (!queue.length) await new Promise<void>((resolve) => { wake = resolve })
      const item = queue.shift()!
      if ('chunk' in item) {
        yield item.chunk
        continue
      }
      if (aborted) throw abortError()
      if (item.error) throw signInHint(item.error)
      const stopReason = str(asObject(item.result).stopReason) || 'end_turn'
      if (stopReason === 'refusal') throw new Error(`${expertName} refused to continue.`)
      if (stopReason === 'cancelled') return
      if (stopReason === 'max_tokens') yield { type: 'reasoning', content: `${expertName} stopped at its output limit.\n` }
      if (stopReason === 'max_turn_requests') yield { type: 'reasoning', content: `${expertName} stopped at its step limit for one turn.\n` }
      if (!translator.hasText) throw new Error(`${expertName} finished without a text reply.`)
      return
    }
  } finally {
    if (graceTimer) clearTimeout(graceTimer)
    // Left before the agent confirmed the cancel: hold the session until it
    // does, or give it up after the grace period, so the next prompt is safe.
    if (aborted && sessionId && promptSettled && !promptDone && conn.sessions.has(sessionId)) {
      const id = sessionId
      const pendingPromptId = promptId
      let timer: ReturnType<typeof setTimeout> | undefined
      const confirmed = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), CANCEL_GRACE_MS) })
      const settling = Promise.race([promptSettled.then(() => true), confirmed]).then((ok) => {
        clearTimeout(timer)
        if (!ok) {
          conn.abandon(id)
          if (pendingPromptId !== undefined) conn.settle(pendingPromptId, abortError())
        }
        if (conn.settling.get(id) === settling) conn.settling.delete(id)
      })
      conn.settling.set(id, settling)
    }
    signal?.removeEventListener('abort', onAbort)
    if (sessionId) {
      conn.onUpdate(sessionId, null)
      conn.onPermission(sessionId, null)
    }
    // Requests left for another app to answer are withdrawn with the turn.
    for (const id of openPermissions) conn.respond(id, { outcome: { outcome: 'cancelled' } })
    signal?.removeEventListener('abort', onSetupAbort)
    releaseAcpConnection(conn)
  }
}
