/**
 * Renderer-side wrapper around the `ai-chat-stream` IPC that lets any number of
 * chat requests stream at the same time. Each request gets its own stream id:
 * the main process keeps one abort controller per id and tags every chunk with
 * it, so a single shared listener can route chunks to the right request.
 */

type ElectronChatAPI = NonNullable<Window['electronAPI']>
export type ChatStreamRequest = Omit<Parameters<NonNullable<ElectronChatAPI['aiChatStream']>>[0], 'streamId'>
export type ChatStreamResult = Awaited<ReturnType<NonNullable<ElectronChatAPI['aiChatStream']>>>
export type ChatStreamChunk = Parameters<Parameters<NonNullable<ElectronChatAPI['onAiChatChunk']>>[0]>[0]

export interface StreamChatOptions {
  /** Aborting cancels this stream only; other in-flight streams keep running. */
  signal?: AbortSignal
  /** Live deltas for this stream only. */
  onChunk?: (chunk: ChatStreamChunk) => void
}

let streamCounter = 0
const chunkHandlers = new Map<string, (chunk: ChatStreamChunk) => void>()
let detachSharedListener: (() => void) | null = null
let listenerApi: ElectronChatAPI | null = null

function newStreamId(): string {
  streamCounter += 1
  const random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)
  return `chat-${streamCounter}-${random}`
}

function attachHandler(api: ElectronChatAPI, streamId: string, handler: (chunk: ChatStreamChunk) => void): () => void {
  if (listenerApi !== api) {
    detachSharedListener?.()
    detachSharedListener = null
    listenerApi = api
  }
  if (!detachSharedListener) {
    detachSharedListener = api.onAiChatChunk?.((chunk) => {
      if (chunk.streamId) chunkHandlers.get(chunk.streamId)?.(chunk)
    }) ?? null
  }
  chunkHandlers.set(streamId, handler)
  return () => {
    chunkHandlers.delete(streamId)
    if (chunkHandlers.size === 0 && detachSharedListener) {
      detachSharedListener()
      detachSharedListener = null
      listenerApi = null
    }
  }
}

/** True when the preload bridge exposes chat streaming. */
export function isChatStreamAvailable(): boolean {
  return !!window.electronAPI?.aiChatStream
}

/**
 * Streams one chat request. Safe to call concurrently: requests never cancel
 * each other, and `onChunk` only sees this request's deltas.
 */
export async function streamChat(
  request: ChatStreamRequest,
  options: StreamChatOptions = {},
): Promise<ChatStreamResult> {
  const api = window.electronAPI
  if (!api?.aiChatStream) throw new Error('AI chat is not available.')
  if (options.signal?.aborted) return { text: '', aborted: true }

  const streamId = newStreamId()
  const detach = options.onChunk ? attachHandler(api, streamId, options.onChunk) : undefined
  const cancel = () => {
    void api.aiChatCancel?.({ streamId })
  }
  options.signal?.addEventListener('abort', cancel, { once: true })

  try {
    return await api.aiChatStream({ ...request, streamId })
  } finally {
    options.signal?.removeEventListener('abort', cancel)
    detach?.()
  }
}
