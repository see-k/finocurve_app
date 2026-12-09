import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inCompletionOrder, runGroupTurn, type GroupTurnResult } from '../src/ai/GroupChatOrchestrator'
import { streamChat } from '../src/ai/chatStream'
import {
  emptyLiveReply,
  enqueueSteer,
  pendingResponderIds,
  updateLiveReplies,
  type QueuedMessage,
} from '../src/screens/main/chats/chatUtils'
import type { Agent } from '../src/types/Agent'
import type { Conversation, ConversationMessage } from '../src/types/Conversation'

type Chunk = { type: string; content?: string; streamId?: string }
type StreamPayload = {
  messages: { role: string; content: string }[]
  context: { agentPersona?: { name: string }; groupChat?: { parallel?: boolean } }
  streamId?: string
}

/**
 * Fake preload bridge: each agent's stream emits one chunk right away and
 * resolves after that agent's delay, unless it is cancelled first.
 */
function installFakeApi(options: { delays?: Record<string, number>; replies?: Record<string, string> } = {}) {
  const listeners = new Set<(chunk: Chunk) => void>()
  const events: string[] = []
  const requests: StreamPayload[] = []
  const cancellers = new Map<string, () => void>()

  const api = {
    aiChatStream: vi.fn((payload: StreamPayload) => {
      const name = payload.context.agentPersona?.name ?? 'router'
      requests.push(payload)
      events.push(`start:${name}`)
      for (const listener of listeners) listener({ type: 'answer', content: `${name}-chunk`, streamId: payload.streamId })
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          events.push(`end:${name}`)
          resolve({ text: options.replies?.[name] ?? `${name} reply` })
        }, options.delays?.[name] ?? 0)
        cancellers.set(payload.streamId ?? 'default', () => {
          clearTimeout(timer)
          events.push(`cancel:${name}`)
          resolve({ text: `${name} partial`, aborted: true })
        })
      })
    }),
    aiChatCancel: vi.fn(async (payload?: { streamId?: string }) => {
      cancellers.get(payload?.streamId ?? 'default')?.()
      return { ok: true }
    }),
    onAiChatChunk: vi.fn((callback: (chunk: Chunk) => void) => {
      listeners.add(callback)
      return () => listeners.delete(callback)
    }),
  }
  ;(globalThis as unknown as { window: unknown }).window = { electronAPI: api }
  return { api, events, requests, listeners }
}

function agent(id: string, name: string): Agent {
  return {
    id,
    name,
    systemPrompt: `${name} persona`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

const agents = [agent('a', 'Anna Brown'), agent('b', 'Josh Miller'), agent('c', 'Priya Shah')]

function room(participantAgentIds: string[]): Conversation {
  return {
    id: 'room',
    title: 'Room',
    participantAgentIds,
    messages: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

const userMessage = (content: string): ConversationMessage => ({ role: 'user', content, senderName: 'You' })

async function collect(generator: AsyncGenerator<GroupTurnResult>): Promise<GroupTurnResult[]> {
  const results: GroupTurnResult[] = []
  for await (const result of generator) results.push(result)
  return results
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  delete (globalThis as { window?: unknown }).window
})

describe('parallel group turns', () => {
  it('starts every addressed agent at once and yields replies fastest first', async () => {
    const { events, requests } = installFakeApi({ delays: { 'Anna Brown': 300, 'Josh Miller': 100 } })
    const started: string[] = []
    const chunks: string[] = []

    const run = collect(runGroupTurn(room(['a', 'b']), agents, userMessage('@Anna Brown @Josh Miller thoughts?'), {
      parallel: true,
      onAgentStart: (agentId) => started.push(agentId),
      onChunk: (chunk) => chunks.push(`${chunk.agentId}:${chunk.content}`),
    }))
    await vi.runAllTimersAsync()
    const results = await run

    expect(events).toEqual(['start:Anna Brown', 'start:Josh Miller', 'end:Josh Miller', 'end:Anna Brown'])
    expect(started).toEqual(['a', 'b'])
    expect(results.map((result) => result.agentId)).toEqual(['b', 'a'])
    // Chunks are routed to the agent whose stream produced them.
    expect(chunks).toEqual(['a:Anna Brown-chunk', 'b:Josh Miller-chunk'])
    // Neither sees the other's reply, and both are told peers answer simultaneously.
    for (const request of requests) {
      expect(request.messages.map((message) => message.role)).toEqual(['user'])
      expect(request.context.groupChat?.parallel).toBe(true)
    }
    expect(new Set(requests.map((request) => request.streamId)).size).toBe(2)
  })

  it('runs peer handoffs as a follow-up wave that sees the first wave', async () => {
    const { events, requests } = installFakeApi({
      replies: { 'Anna Brown': 'Rates matter here. @Priya Shah can you check the filings?' },
    })

    const run = collect(runGroupTurn(room(['a', 'b', 'c']), agents, userMessage('@Anna Brown @Josh Miller help'), {
      parallel: true,
    }))
    await vi.runAllTimersAsync()
    const results = await run

    expect(results.map((result) => result.agentId).sort()).toEqual(['a', 'b', 'c'])
    expect(events.indexOf('start:Priya Shah')).toBeGreaterThan(events.indexOf('end:Josh Miller'))
    const priyaRequest = requests.find((request) => request.context.agentPersona?.name === 'Priya Shah')!
    const seen = priyaRequest.messages.map((message) => message.content).join('\n')
    expect(seen).toContain('[Anna Brown]: Rates matter here.')
    expect(seen).toContain('[Josh Miller]: Josh Miller reply')
    // A lone follow-up responder is not told peers are answering alongside it.
    expect(priyaRequest.context.groupChat?.parallel).toBeUndefined()
  })

  it('stop cancels every in-flight stream by its own id', async () => {
    const { api, events } = installFakeApi({ delays: { 'Anna Brown': 1_000, 'Josh Miller': 1_000 } })
    const controller = new AbortController()

    const run = collect(runGroupTurn(room(['a', 'b']), agents, userMessage('@everyone go'), {
      parallel: true,
      signal: controller.signal,
    }))
    await vi.advanceTimersByTimeAsync(10)
    controller.abort()
    await vi.runAllTimersAsync()
    const results = await run

    expect(api.aiChatCancel).toHaveBeenCalledTimes(2)
    for (const [payload] of api.aiChatCancel.mock.calls) expect(payload?.streamId).toBeTruthy()
    expect(events.filter((event) => event.startsWith('end:'))).toEqual([])
    // Every interrupted agent's partial reply is still handed back (for steering).
    expect(results.map((result) => [result.agentId, result.aborted, result.text]).sort()).toEqual([
      ['a', true, 'Anna Brown partial'],
      ['b', true, 'Josh Miller partial'],
    ])
  })

  it('starts no handoff wave after an abort', async () => {
    const { events } = installFakeApi({
      delays: { 'Anna Brown': 10, 'Josh Miller': 1_000 },
      replies: { 'Anna Brown': '@Priya Shah please weigh in' },
    })
    const controller = new AbortController()
    const run = collect(runGroupTurn(room(['a', 'b', 'c']), agents, userMessage('@Anna Brown @Josh Miller go'), {
      parallel: true,
      signal: controller.signal,
    }))
    await vi.advanceTimersByTimeAsync(20)
    controller.abort()
    await vi.runAllTimersAsync()
    await run
    expect(events).not.toContain('start:Priya Shah')
  })

  it('keeps sequential mode one-at-a-time with earlier replies visible', async () => {
    const { events, requests } = installFakeApi({ delays: { 'Anna Brown': 300, 'Josh Miller': 100 } })

    const run = collect(runGroupTurn(room(['a', 'b']), agents, userMessage('@Anna Brown @Josh Miller thoughts?')))
    await vi.runAllTimersAsync()
    const results = await run

    expect(events).toEqual(['start:Anna Brown', 'end:Anna Brown', 'start:Josh Miller', 'end:Josh Miller'])
    expect(results.map((result) => result.agentId)).toEqual(['a', 'b'])
    expect(requests[1].messages.map((message) => message.content)).toContain('[Anna Brown]: Anna Brown reply')
  })

  it('reports a failed agent without stopping the others', async () => {
    const { api } = installFakeApi()
    const original = api.aiChatStream.getMockImplementation()!
    api.aiChatStream.mockImplementation((payload: StreamPayload) =>
      payload.context.agentPersona?.name === 'Anna Brown'
        ? Promise.reject(new Error('provider down'))
        : original(payload))

    const run = collect(runGroupTurn(room(['a', 'b']), agents, userMessage('@everyone hi'), { parallel: true }))
    await vi.runAllTimersAsync()
    const results = await run

    expect(results.find((result) => result.agentId === 'a')).toMatchObject({ error: true, text: 'Error: provider down' })
    expect(results.find((result) => result.agentId === 'b')).toMatchObject({ text: 'Josh Miller reply' })
  })
})

describe('steering', () => {
  it('sends an unaddressed steering message only to the interrupted agents', async () => {
    const { requests } = installFakeApi()
    const responders: string[][] = []
    const run = collect(runGroupTurn(room(['a', 'b', 'c']), agents, userMessage('Actually focus on fees'), {
      parallel: true,
      smartRouting: true,
      responderIds: ['b', 'c'],
      onResponders: (agentIds) => responders.push(agentIds),
    }))
    await vi.runAllTimersAsync()
    const results = await run

    // No routing pass: the steer goes straight to the interrupted agents, as a direct address.
    expect(requests.map((request) => request.context.agentPersona?.name ?? 'router')).toEqual(['Josh Miller', 'Priya Shah'])
    expect(results.map((result) => result.agentId).sort()).toEqual(['b', 'c'])
    expect(responders[0]).toEqual(['b', 'c'])
    for (const request of requests) {
      expect((request.context.groupChat as { directlyAddressed?: boolean }).directlyAddressed).toBe(true)
    }
  })

  it('lets explicit @mentions in a steering message override the interrupted set', async () => {
    const { requests } = installFakeApi()
    const run = collect(runGroupTurn(room(['a', 'b', 'c']), agents, userMessage('@Anna Brown take this instead'), {
      parallel: true,
      responderIds: ['b'],
    }))
    await vi.runAllTimersAsync()
    await run
    expect(requests.map((request) => request.context.agentPersona?.name)).toEqual(['Anna Brown'])
  })

  it('ignores steer targets that are not in the room', async () => {
    const { requests } = installFakeApi()
    const run = collect(runGroupTurn(room(['a', 'b']), agents, userMessage('redirect'), {
      parallel: true,
      responderIds: ['c', 'ghost'],
    }))
    await vi.runAllTimersAsync()
    await run
    // Falls back to the whole room.
    expect(requests.map((request) => request.context.agentPersona?.name).sort()).toEqual(['Anna Brown', 'Josh Miller'])
  })

  it('reports peer handoffs as newly scheduled responders', async () => {
    installFakeApi({ replies: { 'Anna Brown': '@Priya Shah over to you' } })
    const responders: string[][] = []
    const run = collect(runGroupTurn(room(['a', 'b', 'c']), agents, userMessage('@Anna Brown hi'), {
      onResponders: (agentIds) => responders.push(agentIds),
    }))
    await vi.runAllTimersAsync()
    await run
    expect(responders).toEqual([['a'], ['a', 'c']])
  })

  it('computes who is still owed a reply and puts steers first in the queue', () => {
    expect(pendingResponderIds(['a', 'b', 'c', 'b'], new Set(['b']))).toEqual(['a', 'c'])
    const queued = (id: string): QueuedMessage => ({ id, conversationId: 'room', text: id, attachments: [] })
    const queue = [queued('q1'), queued('q2')]
    expect(enqueueSteer(queue, { ...queued('s'), steerResponderIds: ['a'] }).map((item) => item.id)).toEqual(['s', 'q1', 'q2'])
    // Promoting an already-queued message moves it rather than duplicating it.
    expect(enqueueSteer(queue, { ...queued('q2'), steerResponderIds: [] }).map((item) => item.id)).toEqual(['q2', 'q1'])
  })
})

describe('concurrent chat streams', () => {
  it('routes chunks per stream through one shared listener', async () => {
    const { api, listeners } = installFakeApi({ delays: { 'Anna Brown': 50, 'Josh Miller': 50 } })
    const annaChunks: string[] = []
    const joshChunks: string[] = []

    const first = streamChat(
      { messages: [], context: { agentPersona: { name: 'Anna Brown' } } },
      { onChunk: (chunk) => annaChunks.push(String('content' in chunk ? chunk.content : '')) },
    )
    const second = streamChat(
      { messages: [], context: { agentPersona: { name: 'Josh Miller' } } },
      { onChunk: (chunk) => joshChunks.push(String('content' in chunk ? chunk.content : '')) },
    )
    expect(api.onAiChatChunk).toHaveBeenCalledTimes(1)
    await vi.runAllTimersAsync()
    await Promise.all([first, second])

    expect(annaChunks).toEqual(['Anna Brown-chunk'])
    expect(joshChunks).toEqual(['Josh Miller-chunk'])
    expect(listeners.size).toBe(0)
  })
})

describe('completion-order and live reply helpers', () => {
  it('yields values in settle order', async () => {
    const delayed = (value: string, ms: number) => new Promise<string>((resolve) => setTimeout(() => resolve(value), ms))
    const run = (async () => {
      const values: string[] = []
      for await (const value of inCompletionOrder([delayed('slow', 30), delayed('fast', 10), delayed('mid', 20)])) {
        values.push(value)
      }
      return values
    })()
    await vi.runAllTimersAsync()
    expect(await run).toEqual(['fast', 'mid', 'slow'])
  })

  it('updates only the addressed live reply', () => {
    const replies = [emptyLiveReply('a'), emptyLiveReply('b')]
    const next = updateLiveReplies(replies, 'b', { type: 'answer', content: 'hi' })
    expect(next[0]).toBe(replies[0])
    expect(next[1].text).toBe('hi')
    const withTool = updateLiveReplies(next, 'a', { type: 'tool_start', toolName: 'get_portfolio' })
    const done = updateLiveReplies(withTool, 'a', { type: 'tool_end', toolName: 'get_portfolio', status: 'error' })
    expect(done[0].tools).toEqual([{ name: 'get_portfolio', status: 'error' }])
    expect(updateLiveReplies(done, 'c', { type: 'answer', content: 'late' }).map((reply) => reply.agentId)).toEqual(['a', 'b', 'c'])
  })
})
