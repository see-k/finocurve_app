import type { Agent } from '../types/Agent'

/**
 * Remote conversation a reply belongs to: an A2A context, or an ACP session.
 * Stored on the expert's reply so the next turn continues the same remote session
 * instead of starting a new one. `url`, `agentId` and `cwd` pin it to the
 * configuration that created it: the A2A server URL and agent id, or the ACP
 * command, mode and working folder (each folder gets its own agent process).
 */
export interface A2ASessionRef {
  contextId: string
  url: string
  agentId?: string
  cwd?: string
}

/** What the main process needs to continue a session. */
export interface A2ASessionResume {
  contextId: string
  /** Trailing request messages the remote agent has not seen yet. */
  newMessageCount: number
}

type A2AAgentFields = Pick<Agent, 'id' | 'provider' | 'a2aUrl' | 'a2aAgentId'> &
  Partial<Pick<Agent, 'acpCommand' | 'acpMode' | 'acpCwd'>>

/** A working folder as configured, without surrounding space or trailing separators. */
function normalizeCwd(cwd: string | undefined): string {
  const value = cwd?.trim() || ''
  return value.replace(/(?<=.)[\\/]+$/, '')
}

/** Where an expert's remote sessions live, or null for experts without them. */
function targetOf(agent: A2AAgentFields | null | undefined): { url: string; agentId: string; cwd: string } | null {
  if (agent?.provider === 'a2a') return { url: agent.a2aUrl?.trim() || '', agentId: agent.a2aAgentId?.trim() || '', cwd: '' }
  if (agent?.provider === 'acp') {
    return { url: agent.acpCommand?.trim() || '', agentId: agent.acpMode?.trim() || '', cwd: normalizeCwd(agent.acpCwd) }
  }
  return null
}

function sameTarget(agent: A2AAgentFields, session: A2ASessionRef): boolean {
  const target = targetOf(agent)
  return !!target && session.url === target.url && (session.agentId || '') === target.agentId &&
    (session.cwd || '') === target.cwd
}

/** Session reference to store on a reply, or undefined for experts without remote sessions. */
export function a2aSessionRef(
  agent: A2AAgentFields | null | undefined,
  contextId: string | undefined,
): A2ASessionRef | undefined {
  const target = targetOf(agent)
  if (!target || !contextId) return undefined
  return {
    contextId,
    url: target.url,
    ...(target.agentId ? { agentId: target.agentId } : {}),
    ...(target.cwd ? { cwd: target.cwd } : {}),
  }
}

export function isA2ASessionRef(value: unknown): value is A2ASessionRef {
  if (!value || typeof value !== 'object') return false
  const ref = value as Record<string, unknown>
  return typeof ref.contextId === 'string' && ref.contextId !== '' &&
    typeof ref.url === 'string' &&
    (ref.agentId === undefined || typeof ref.agentId === 'string') &&
    (ref.cwd === undefined || typeof ref.cwd === 'string')
}

/**
 * Finds the session this expert's latest reply belongs to. `history` is the
 * visible transcript and `sentMessageCount` the request messages built from it
 * (the same messages in order, plus any request-only prompt appended at the end),
 * so everything after that reply is what the remote agent has not seen.
 */
export function resumeA2ASession(
  agent: A2AAgentFields | null | undefined,
  history: readonly { senderAgentId?: string; a2aSession?: A2ASessionRef }[],
  sentMessageCount: number,
): A2ASessionResume | undefined {
  if (!agent || !targetOf(agent)) return undefined
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]
    if (message.senderAgentId !== agent.id) continue
    // Replies without a session (errors, stopped turns) did not advance it; look further back.
    if (!message.a2aSession) continue
    if (!sameTarget(agent, message.a2aSession)) return undefined
    return {
      contextId: message.a2aSession.contextId,
      newMessageCount: Math.max(1, sentMessageCount - (index + 1)),
    }
  }
  return undefined
}
