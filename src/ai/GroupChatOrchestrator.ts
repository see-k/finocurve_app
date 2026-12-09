import type { Agent } from '../types/Agent'
import type { Conversation, ConversationMessage } from '../types/Conversation'
import { toChatAgentPersona } from './agentPersona'
import { a2aSessionRef, resumeA2ASession, type A2ASessionRef } from './a2aSession'
import { isChatStreamAvailable, streamChat } from './chatStream'

export interface GroupTurnChunk {
  type: 'reasoning' | 'answer' | 'tool_start' | 'tool_end' | 'source'
  agentId: string
  content?: string
  toolName?: string
  status?: 'success' | 'error'
  url?: string
}

export interface GroupTurnResult {
  agentId: string
  agentName: string
  text: string
  reasoning?: string
  followUps?: { label: string; prompt: string }[]
  sourceUrl?: string
  /** A2A experts: remote session this reply belongs to. */
  a2aSession?: A2ASessionRef
  aborted?: boolean
  /** The request failed; `text` holds a user-displayable error message. */
  error?: boolean
}

export interface RunGroupTurnOptions {
  signal?: AbortSignal
  /** Called immediately before each selected agent starts generating a reply. */
  onAgentStart?: (agentId: string) => void
  /**
   * Every selected agent starts at once and replies are yielded as they finish.
   * Responders cannot see each other's replies from the same wave; peer
   * @mentions in those replies start a follow-up wave that can.
   */
  parallel?: boolean
  /**
   * Steering: when the user's message addresses no one explicitly, it goes to
   * exactly these agents (the ones interrupted mid-reply) instead of being routed.
   */
  responderIds?: string[]
  /** Reports every agent scheduled to answer this turn, including peer handoffs. */
  onResponders?: (agentIds: string[]) => void
  /** Called with live streaming deltas as each agent's reply is generated. */
  onChunk?: (chunk: GroupTurnChunk) => void
  /** Extra chat context shared with every participant (route, portfolio, etc). */
  baseContext?: Record<string, unknown>
  /** Uses a hidden model pass to choose responders and their order for non-mentioned turns. */
  smartRouting?: boolean
  /** Requests a short, user-displayable selection rationale from the router. */
  includeRoutingRationale?: boolean
  /** Reports the hidden routing pass without exposing its model output in the transcript. */
  onSmartRoutingUpdate?: (update: SmartRoutingUpdate) => void
}

export interface GroupResponderPlan {
  agentIds: string[]
  directlyAddressed: boolean
  source: 'mention' | 'everyone' | 'random' | 'smart' | 'steer'
}

export interface SmartRoutingUpdate {
  phase: 'selecting' | 'selected'
  agentIds: string[]
  fallback?: boolean
  /** Concise model-authored selection rationale; never hidden chain-of-thought. */
  rationale?: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function mentionIndex(message: string, name: string): number {
  const match = new RegExp(
    `(^|\\s)@${escapeRegExp(name.trim())}(?=$|[\\s,.;:!?])`,
    'i',
  ).exec(message)
  return match ? match.index + match[1].length : -1
}

function shuffleAgentIds(agentIds: string[], random: () => number): string[] {
  const shuffled = [...agentIds]
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1))
    ;[shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]]
  }
  return shuffled
}

/**
 * Resolves @mentions in free text to the agents they address, in the order the
 * mentions appear. A full-name mention always matches; a first-name mention
 * matches only when that first name is unique among the available agents,
 * avoiding accidental routing in rooms with duplicate names. This powers both
 * user routing (planGroupResponders) and agent-to-agent handoffs and never
 * matches @everyone / @all, which are user-only broadcast keywords.
 */
export function findMentionedAgentIds(
  text: string,
  availableIds: string[],
  agentById: Map<string, Agent>,
): string[] {
  const firstNameCounts = new Map<string, number>()
  for (const agentId of availableIds) {
    const firstName = agentById.get(agentId)?.name.trim().split(/\s+/)[0]?.toLocaleLowerCase()
    if (firstName) firstNameCounts.set(firstName, (firstNameCounts.get(firstName) ?? 0) + 1)
  }

  return availableIds
    .map((agentId) => {
      const agent = agentById.get(agentId)!
      const fullName = agent.name.trim()
      const firstName = fullName.split(/\s+/)[0]
      const fullNameIndex = mentionIndex(text, fullName)
      const firstNameIndex = firstNameCounts.get(firstName.toLocaleLowerCase()) === 1
        ? mentionIndex(text, firstName)
        : -1
      const indexes = [fullNameIndex, firstNameIndex].filter((index) => index >= 0)
      return { agentId, index: indexes.length > 0 ? Math.min(...indexes) : -1 }
    })
    .filter((mention) => mention.index >= 0)
    .sort((left, right) => left.index - right.index)
    .map((mention) => mention.agentId)
}

export interface PeerMentionResult {
  /** The remaining responder queue after applying peer handoffs. */
  queue: string[]
  /** Agents newly scheduled (promoted or inserted) by this peer mention, in order. */
  scheduled: string[]
}

/**
 * Applies agent-to-agent @mentions to the remaining responder queue without
 * fighting the router's existing schedule. Mentioned peers are moved to the
 * front of the queue in mention order (promoting already-scheduled agents
 * rather than duplicating them, inserting unscheduled ones). Agents that have
 * already spoken this turn and self-mentions are ignored, and the number of
 * additions per reply is capped so one message cannot flood the room.
 */
export function applyPeerMentionsToQueue(params: {
  remaining: string[]
  mentioned: string[]
  spoken: Set<string> | string[]
  speakerId: string
  max?: number
}): PeerMentionResult {
  const { remaining, mentioned, speakerId, max = 2 } = params
  const spoken = params.spoken instanceof Set ? params.spoken : new Set(params.spoken)
  const scheduled: string[] = []
  for (const agentId of mentioned) {
    if (scheduled.length >= max) break
    if (agentId === speakerId) continue
    if (spoken.has(agentId)) continue
    if (scheduled.includes(agentId)) continue
    scheduled.push(agentId)
  }
  const queue = [...scheduled, ...remaining.filter((id) => !scheduled.includes(id))]
  return { queue, scheduled }
}

/**
 * Plans who responds to a group turn. A direct @mention routes the turn only
 * to those agents; otherwise the full group responds in a freshly shuffled
 * order. First-name mentions work only when that first name is unique in the
 * room, avoiding accidental routing in groups with duplicate names.
 */
export function planGroupResponders(
  conversation: Conversation,
  agents: Agent[],
  userText: string,
  random: () => number = Math.random,
): GroupResponderPlan {
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  const availableIds = conversation.participantAgentIds.filter((id) => agentById.has(id))

  if (mentionIndex(userText, 'everyone') >= 0 || mentionIndex(userText, 'all') >= 0) {
    return {
      agentIds: shuffleAgentIds(availableIds, random),
      directlyAddressed: false,
      source: 'everyone',
    }
  }

  const mentioned = findMentionedAgentIds(userText, availableIds, agentById)

  if (mentioned.length > 0) {
    return {
      agentIds: mentioned,
      directlyAddressed: true,
      source: 'mention',
    }
  }

  return {
    agentIds: shuffleAgentIds(availableIds, random),
    directlyAddressed: false,
    source: 'random',
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export interface SmartRoutingDecision {
  agentIds: string[]
  rationale?: string
}

/** Parses and validates the router's JSON against the agents actually in the room. */
export function parseSmartRoutingDecision(raw: string, agents: Agent[]): SmartRoutingDecision {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { agentIds: [] }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return { agentIds: [] }
  }
  if (!isRecord(parsed)) return { agentIds: [] }

  let selections: unknown[] = []
  if (Array.isArray(parsed.routes)) {
    selections = [...parsed.routes].sort((left, right) => {
      const leftPriority = isRecord(left) && typeof left.priority === 'number' ? left.priority : Number.MAX_SAFE_INTEGER
      const rightPriority = isRecord(right) && typeof right.priority === 'number' ? right.priority : Number.MAX_SAFE_INTEGER
      return leftPriority - rightPriority
    })
  } else if (Array.isArray(parsed.selectedAgentIds)) {
    selections = parsed.selectedAgentIds
  } else if (Array.isArray(parsed.agentIds)) {
    selections = parsed.agentIds
  }

  const idByLowercaseId = new Map(agents.map((agent) => [agent.id.toLocaleLowerCase(), agent.id]))
  const idByLowercaseName = new Map(agents.map((agent) => [agent.name.trim().toLocaleLowerCase(), agent.id]))
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  const selected: string[] = []
  const routeReasons: string[] = []

  for (const selection of selections) {
    const candidate = typeof selection === 'string'
      ? selection
      : isRecord(selection)
        ? (typeof selection.agentId === 'string'
            ? selection.agentId
            : typeof selection.name === 'string'
              ? selection.name
              : '')
        : ''
    const normalized = candidate.trim().toLocaleLowerCase()
    const agentId = idByLowercaseId.get(normalized) ?? idByLowercaseName.get(normalized)
    if (agentId && !selected.includes(agentId)) {
      selected.push(agentId)
      if (isRecord(selection) && typeof selection.reason === 'string' && selection.reason.trim()) {
        routeReasons.push(`${agentById.get(agentId)?.name ?? agentId}: ${selection.reason.trim()}`)
      }
    }
  }

  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
  const rationale = (summary || routeReasons.join(' ')).replace(/\s+/g, ' ').slice(0, 600)
  return { agentIds: selected, ...(rationale ? { rationale } : {}) }
}

/** Backward-compatible ID-only parser used by routing tests and callers. */
export function parseSmartRoutingResponse(raw: string, agents: Agent[]): string[] {
  return parseSmartRoutingDecision(raw, agents).agentIds
}

const ROUTING_STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'and', 'are', 'can', 'could', 'for', 'from', 'have',
  'how', 'into', 'its', 'just', 'more', 'please', 'should', 'that', 'the', 'their', 'then',
  'there', 'these', 'they', 'this', 'those', 'what', 'when', 'where', 'which', 'with', 'would',
  'you', 'your',
])

function routingTokens(value: string): Set<string> {
  const tokens = value.toLocaleLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []
  return new Set(tokens.filter((token) => !ROUTING_STOP_WORDS.has(token)))
}

/** Deterministic backup when a provider returns malformed routing JSON. */
export function rankAgentsByRelevance(userText: string, agents: Agent[]): string[] {
  const promptTokens = routingTokens(userText)
  if (promptTokens.size === 0) return []

  const ranked = agents.map((agent, index) => {
    const identityTokens = routingTokens(
      `${agent.name} ${agent.description ?? ''} ${(agent.specialties ?? []).join(' ')}`,
    )
    const personaTokens = routingTokens(agent.systemPrompt)
    let score = 0
    for (const token of promptTokens) {
      if (identityTokens.has(token)) score += 3
      if (personaTokens.has(token)) score += 1
    }
    return { agentId: agent.id, score, index }
  }).sort((left, right) => right.score - left.score || left.index - right.index)

  const topScore = ranked[0]?.score ?? 0
  if (topScore === 0) return []
  return ranked
    .filter((item) => item.score > 0 && item.score >= Math.max(1, topScore * 0.45))
    .slice(0, 3)
    .map((item) => item.agentId)
}

function buildSmartRoutingRequest(
  conversation: Conversation,
  agents: Agent[],
  userMessage: ConversationMessage,
  includeRationale: boolean,
): string {
  const candidates = agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    description: agent.description ?? '',
    specialties: agent.specialties ?? [],
    expertise: agent.systemPrompt.replace(/\s+/g, ' ').trim().slice(0, 1_200),
  }))
  const recentContext = conversation.messages.slice(-6).map((message) => ({
    author: message.senderName,
    role: message.role,
    content: message.content.slice(0, 600),
  }))

  return [
    'Choose which advisors should respond to the latest user prompt and rank them by response priority.',
    'Normally choose one advisor. Choose two or three only when distinct expertise will materially improve the answer. Choose more only when the prompt truly requires the entire room.',
    'The first route leads; later routes should complement or challenge the earlier response. Do not route based on turn-taking fairness.',
    'Use exact candidate IDs. Do not include advisors who should not respond.',
    ...(includeRationale
      ? [
          'Give a concise selection summary, not hidden reasoning or a step-by-step analysis.',
          'Required JSON schema: {"summary":"brief selection rationale","routes":[{"agentId":"exact-id","priority":1,"reason":"brief expertise match"}]}',
        ]
      : ['Required JSON schema: {"routes":[{"agentId":"exact-id","priority":1}]}']),
    `Latest user prompt: ${JSON.stringify(userMessage.content)}`,
    `Recent conversation context: ${JSON.stringify(recentContext)}`,
    `Candidate advisors: ${JSON.stringify(candidates)}`,
  ].join('\n')
}

async function createSmartResponderPlan(
  conversation: Conversation,
  agents: Agent[],
  userMessage: ConversationMessage,
  fallbackPlan: GroupResponderPlan,
  signal?: AbortSignal,
  includeRationale = false,
): Promise<{ plan: GroupResponderPlan; fallback: boolean; rationale?: string } | null> {
  if (!isChatStreamAvailable() || signal?.aborted) return null

  try {
    const response = await streamChat({
      messages: [{
        role: 'user',
        content: buildSmartRoutingRequest(conversation, agents, userMessage, includeRationale),
      }],
      context: { backgroundTask: 'group-routing' },
    }, { signal })
    if (response.aborted || signal?.aborted) return null

    const decision = parseSmartRoutingDecision(response.text, agents)
    if (decision.agentIds.length > 0) {
      return {
        plan: { agentIds: decision.agentIds, directlyAddressed: false, source: 'smart' },
        fallback: false,
        rationale: includeRationale ? decision.rationale : undefined,
      }
    }
  } catch {
    if (signal?.aborted) return null
  }

  const relevantAgentIds = rankAgentsByRelevance(userMessage.content, agents)
  return {
    plan: {
      agentIds: relevantAgentIds.length > 0 ? relevantAgentIds : fallbackPlan.agentIds,
      directlyAddressed: false,
      source: 'smart',
    },
    fallback: true,
    rationale: includeRationale
      ? relevantAgentIds.length > 0
        ? 'Selected the strongest expertise matches for this prompt.'
        : 'No single specialty dominated, so the room will contribute in a fresh order.'
      : undefined,
  }
}

/** Yields each promise's value as soon as it settles, fastest first. Promises must not reject. */
export async function* inCompletionOrder<T>(tasks: Promise<T>[]): AsyncGenerator<T, void, unknown> {
  const pending = new Map(tasks.map((task, index) => [index, task.then((value) => ({ index, value }))]))
  while (pending.size > 0) {
    const { index, value } = await Promise.race(pending.values())
    pending.delete(index)
    yield value
  }
}

function toTranscriptMessage(result: GroupTurnResult, agent: Agent): ConversationMessage {
  return {
    role: 'assistant',
    content: result.text,
    senderAgentId: result.agentId,
    senderName: agent.name,
    senderAvatar: agent.image,
    reasoning: result.reasoning,
    followUps: result.followUps,
    sourceUrl: result.sourceUrl,
    ...(result.a2aSession ? { a2aSession: result.a2aSession } : {}),
  }
}

/**
 * Runs one group turn. Direct @mentions route to the addressed agent(s). General
 * turns either use a hidden smart-routing pass or invite everyone in a shuffled
 * order.
 *
 * Sequential (default): agents reply one after another and each responder sees
 * the transcript so far, including earlier replies from the current turn.
 * Parallel: every selected agent starts at once and replies are yielded in
 * completion order; peer @mentions schedule a follow-up wave.
 *
 * Since the shared ChatMessage/IPC contract has no
 * per-message sender name, replies from other agents are prefixed with
 * "[AgentName]: " when building the transcript sent to the next agent.
 *
 * Renderer-side only (uses window.electronAPI.aiChatStream) — no React/Electron-main imports.
 */
export async function* runGroupTurn(
  conversation: Conversation,
  agents: Agent[],
  userMessage: ConversationMessage,
  options: RunGroupTurnOptions = {},
): AsyncGenerator<GroupTurnResult, void, unknown> {
  if (!isChatStreamAvailable()) return

  const agentById = new Map(agents.map((a) => [a.id, a]))
  const transcript: ConversationMessage[] = [...conversation.messages, userMessage]
  let responderPlan = planGroupResponders(conversation, agents, userMessage.content)
  const steerTargets = (options.responderIds ?? []).filter(
    (agentId) => agentById.has(agentId) && conversation.participantAgentIds.includes(agentId),
  )
  if (responderPlan.source === 'random' && steerTargets.length > 0) {
    responderPlan = { agentIds: steerTargets, directlyAddressed: true, source: 'steer' }
  }
  if (options.smartRouting && responderPlan.source === 'random') {
    options.onSmartRoutingUpdate?.({ phase: 'selecting', agentIds: [] })
    const routed = await createSmartResponderPlan(
      conversation,
      agents,
      userMessage,
      responderPlan,
      options.signal,
      options.includeRoutingRationale,
    )
    if (!routed) return
    responderPlan = routed.plan
    options.onSmartRoutingUpdate?.({
      phase: 'selected',
      agentIds: responderPlan.agentIds,
      fallback: routed.fallback,
      rationale: routed.rationale,
    })
  }
  const availableIds = conversation.participantAgentIds.filter((id) => agentById.has(id))
  const participantNames = conversation.participantAgentIds
    .map((agentId) => agentById.get(agentId)?.name)
    .filter((name): name is string => !!name)

  // `spoken` blocks re-entry (and A<->B loops), and `addressedByPeer` marks
  // agents pulled in by a peer so they are treated as directly addressed for
  // that single turn.
  const spoken = new Set<string>()
  const addressedByPeer = new Set<string>()
  options.onResponders?.([...responderPlan.agentIds])

  /** Streams one agent's reply against a snapshot of the transcript. Never throws. */
  const requestReply = async (
    agent: Agent,
    history: ConversationMessage[],
    parallelWave: boolean,
  ): Promise<GroupTurnResult> => {
    const agentId = agent.id
    const apiMessages = history.map((m) => ({
      role: m.role,
      content:
        m.role === 'assistant' && m.senderAgentId && m.senderAgentId !== agentId
          ? `[${m.senderName}]: ${m.content}`
          : m.content,
      ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
    }))

    // Once another participant has answered, the transcript ends in an
    // assistant turn. Some providers treat that shape as an assistant prefill
    // (Claude/Bedrock rejects it outright), so hand the conversation back to
    // the user role before asking the next agent to contribute. This message is
    // request-only and is never persisted in the visible conversation.
    if (apiMessages[apiMessages.length - 1]?.role === 'assistant') {
      apiMessages.push({
        role: 'user',
        content:
          'Continue the discussion naturally. Respond to the user\'s latest message and any relevant ' +
          'points made by other participants. Add a distinct perspective instead of repeating them, ' +
          'and do not introduce yourself or announce your role.',
      })
    }

    try {
      options.onAgentStart?.(agentId)
      // Everything after this expert's last reply (the user's turn and peers' answers) is new to it.
      const resumeSession = resumeA2ASession(agent, history, apiMessages.length)
      const { text, reasoning, followUps, sourceUrl, a2aContextId, aborted } = await streamChat({
        messages: apiMessages,
        context: {
          ...(options.baseContext ?? {}),
          agentPersona: toChatAgentPersona(agent),
          ...(resumeSession ? { a2aSession: resumeSession } : {}),
          groupChat: {
            participantNames,
            directlyAddressed: responderPlan.directlyAddressed || addressedByPeer.has(agentId),
            ...(parallelWave ? { parallel: true } : {}),
          },
        },
      }, {
        signal: options.signal,
        onChunk: (chunk) => {
          if (chunk.type === 'follow_ups') return
          options.onChunk?.({ agentId, ...chunk })
        },
      })

      const a2aSession = a2aSessionRef(agent, a2aContextId)
      return {
        agentId,
        agentName: agent.name,
        text,
        reasoning,
        followUps,
        sourceUrl,
        ...(a2aSession ? { a2aSession } : {}),
        aborted,
      }
    } catch (err) {
      return {
        agentId,
        agentName: agent.name,
        text: `Error: ${err instanceof Error ? err.message : 'Unknown error'}`,
        error: true,
      }
    }
  }

  /**
   * Applies a reply's peer @mentions to `queue`, promoting/inserting mentioned
   * peers without duplicating scheduled agents or re-running anyone who spoke.
   */
  const scheduleHandoffs = (result: GroupTurnResult, queue: string[]) => {
    const mentioned = findMentionedAgentIds(result.text, availableIds, agentById)
    if (mentioned.length === 0) return
    const { queue: nextQueue, scheduled } = applyPeerMentionsToQueue({
      remaining: queue,
      mentioned,
      spoken,
      speakerId: result.agentId,
    })
    if (scheduled.length === 0) return
    queue.splice(0, queue.length, ...nextQueue)
    for (const scheduledId of scheduled) addressedByPeer.add(scheduledId)
    options.onResponders?.([...spoken, ...queue])
    options.onSmartRoutingUpdate?.({
      phase: 'selected',
      agentIds: [...spoken, ...queue],
    })
  }

  if (options.parallel) {
    let wave = responderPlan.agentIds.filter((agentId) => agentById.has(agentId))
    while (wave.length > 0) {
      if (options.signal?.aborted) return
      const waveAgents = [...new Set(wave)]
        .filter((agentId) => !spoken.has(agentId))
        .map((agentId) => agentById.get(agentId)!)
      if (waveAgents.length === 0) return
      for (const agent of waveAgents) spoken.add(agent.id)

      // Everyone in this wave answers the same snapshot, so nobody waits on a peer.
      const snapshot = [...transcript]
      const nextWave: string[] = []
      for await (const result of inCompletionOrder(
        waveAgents.map((agent) => requestReply(agent, snapshot, waveAgents.length > 1)),
      )) {
        // After a stop or steer, keep draining so every interrupted agent's
        // partial reply still reaches the caller; just schedule nothing new.
        yield result
        if (options.signal?.aborted || result.aborted || result.error) continue
        transcript.push(toTranscriptMessage(result, agentById.get(result.agentId)!))
        scheduleHandoffs(result, nextWave)
      }
      if (options.signal?.aborted) return
      wave = nextWave
    }
    return
  }

  // A mutable queue lets agents hand off to peers mid-turn via @mentions without
  // fighting the router's existing schedule.
  const remaining = [...responderPlan.agentIds]

  while (remaining.length > 0) {
    if (options.signal?.aborted) return
    const agentId = remaining.shift()!
    if (spoken.has(agentId)) continue
    const agent = agentById.get(agentId)
    if (!agent) continue
    spoken.add(agentId)

    const result = await requestReply(agent, transcript, false)
    yield result

    if (result.aborted || options.signal?.aborted) return
    if (result.error) continue

    transcript.push(toTranscriptMessage(result, agent))
    scheduleHandoffs(result, remaining)
  }
}
