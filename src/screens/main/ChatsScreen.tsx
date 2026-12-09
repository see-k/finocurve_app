import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { AlertTriangle, MessagesSquare, Plus } from 'lucide-react'
import { usePortfolio } from '../../store/usePortfolio'
import { usePreferences } from '../../store/usePreferences'
import { useAgents } from '../../store/useAgents'
import { useConversations } from '../../store/useConversations'
import { agentsRequiringProviderDataShare } from '../../ai/bedrockRetention'
import { runGroupTurn } from '../../ai/GroupChatOrchestrator'
import { isChatStreamAvailable, streamChat } from '../../ai/chatStream'
import { toChatAgentPersona } from '../../ai/agentPersona'
import { a2aSessionRef, resumeA2ASession } from '../../ai/a2aSession'
import type { Agent } from '../../types/Agent'
import { isAcpAgent, isAgentActive } from '../../types/Agent'
import { findCommandDraft, matchCommands, type AcpCommand } from '../../ai/acpConfig'
import { repliesInParallel, type Conversation, type ConversationMessage } from '../../types/Conversation'
import type { ChatAttachment } from '../../ai/types'
import { aggregateAssetValueProvenance, toFinancialAuditContext } from '../../lib/financialProvenance'
import NewConversationModal from './NewConversationModal'
import ConversationSidebar from './chats/ConversationSidebar'
import ChatHeader from './chats/ChatHeader'
import ChatMessages from './chats/ChatMessages'
import ChatComposer, { type MentionSuggestion } from './chats/ChatComposer'
import DeleteConversationDialog from './chats/DeleteConversationDialog'
import { useChatAttachments } from './chats/useChatAttachments'
import {
  containsMention,
  emptyLiveReply,
  enqueueSteer,
  findMentionDraft,
  pendingResponderIds,
  type QueuedMessage,
  updateLiveReplies,
  type LiveChunk,
  type LiveReply,
  getModelProviderLabel,
  type AgentProviderPresentation,
  type MentionDraft,
  type RouterPresentation,
  type SmartRoutingStatus,
} from './chats/chatUtils'
import './ChatsScreen.css'

export default function ChatsScreen() {
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { agents } = useAgents()
  const {
    conversations,
    createConversation,
    appendMessage,
    renameConversation,
    setParticipants,
    setSmartRouting,
    setResponseMode,
    deleteMessage,
    deleteConversation,
  } = useConversations()
  const { portfolio, totalValue, totalGainLossPercent } = usePortfolio()
  const { prefs } = usePreferences()

  const [showNewModal, setShowNewModal] = useState(false)
  const [showChatSettings, setShowChatSettings] = useState(false)
  const [draftParticipantIds, setDraftParticipantIds] = useState<string[]>([])
  const [draftConversationTitle, setDraftConversationTitle] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null)
  const [conversationQuery, setConversationQuery] = useState('')
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  /** Replies still streaming, in the order the advisors started. */
  const [liveReplies, setLiveReplies] = useState<LiveReply[]>([])
  /** The conversation the running turn belongs to, so its live replies only show there. */
  const [liveConversationId, setLiveConversationId] = useState<string | null>(null)
  const [verboseStreaming, setVerboseStreaming] = useState(() => localStorage.getItem('finocurve-chat-verbose') === 'true')
  const [smartRoutingStatus, setSmartRoutingStatus] = useState<SmartRoutingStatus | null>(null)
  const [routerPresentation, setRouterPresentation] = useState<RouterPresentation>({
    showProvider: false,
    verbose: false,
    providerLabel: '',
    model: '',
  })
  const [agentProviderPresentation, setAgentProviderPresentation] = useState<AgentProviderPresentation>({
    showProvider: false,
    primaryProvider: 'ollama',
    primaryModel: 'llama3.2',
  })
  const [mentionDraft, setMentionDraft] = useState<MentionDraft | null>(null)
  const [activeMentionIndex, setActiveMentionIndex] = useState(0)
  /** Slash commands of the ACP expert in a one-to-one chat. */
  const [acpCommands, setAcpCommands] = useState<AcpCommand[]>([])
  const [commandDraft, setCommandDraft] = useState<{ query: string } | null>(null)
  const [activeCommandIndex, setActiveCommandIndex] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  /** The running turn: its conversation, who is scheduled to answer, and who has finished. */
  const turnRef = useRef<{ conversationId: string; scheduled: string[]; finished: Set<string> } | null>(null)
  /** Set while a steer interrupts the turn, so partial replies are kept instead of dropped. */
  const steeringRef = useRef(false)
  /** Messages typed while advisors were replying, sent in order once each turn ends. */
  const [queue, setQueue] = useState<QueuedMessage[]>([])
  /** Stop pauses the queue so nothing goes out unexpectedly after the user halts a turn. */
  const [queuePaused, setQueuePaused] = useState(false)
  const stoppedRef = useRef(false)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const composerHighlightRef = useRef<HTMLDivElement>(null)
  const pendingCaretRef = useRef<number | null>(null)
  const chatSettingsRef = useRef<HTMLDivElement>(null)

  // Attachments stay available while advisors reply, for queued and steering messages.
  const {
    pendingAttachments,
    attachmentError,
    isReadingAttachments,
    isDraggingFiles,
    fileInputRef,
    clearAttachments,
    addAttachmentFiles,
    removePendingAttachment,
    restoreAttachments,
    handleComposerDragEnter,
    handleComposerDragOver,
    handleComposerDragLeave,
    handleComposerDrop,
  } = useChatAttachments(false)

  const selectedId = searchParams.get('conversationId')
  const selected = useMemo(
    () => conversations.find((c) => c.id === selectedId) ?? conversations[0],
    [conversations, selectedId],
  )

  useEffect(() => {
    if (selected && searchParams.get('conversationId') !== selected.id) {
      setSearchParams({ tab: 'chats', conversationId: selected.id }, { replace: true })
    }
  }, [selected, searchParams, setSearchParams])

  useEffect(() => {
    clearAttachments()
    setShowChatSettings(false)
    setDraftParticipantIds(selected?.participantAgentIds ?? [])
    setDraftConversationTitle(selected?.title ?? '')
  }, [selected?.id, clearAttachments])

  useEffect(() => {
    const getConfig = window.electronAPI?.aiConfigGet
    if (!getConfig) return
    let current = true
    void getConfig().then((config) => {
      if (!current) return
      const provider = config.routerProvider === 'ollama' ? 'ollama' : config.provider
      const model = config.routerProvider === 'ollama'
        ? (config.routerModel || 'llama3.2')
        : config.model
      setRouterPresentation({
        showProvider: config.routerShowProvider ?? false,
        verbose: config.routerVerbose ?? false,
        providerLabel: getModelProviderLabel(provider, model),
        model,
      })
      setAgentProviderPresentation({
        showProvider: config.agentShowProvider ?? false,
        primaryProvider: config.provider,
        primaryModel: config.provider === 'azure'
          ? (config.azureDeployment || config.model)
          : config.model,
      })
    }).catch(() => {
      // Display preferences are optional; routing itself remains available.
    })
    return () => { current = false }
  }, [])

  const renderAgentProvider = (agentId?: string) => {
    if (!agentProviderPresentation.showProvider || !agentId) return null
    const agent = agents.find((candidate) => candidate.id === agentId)
    if (!agent) return null
    const provider = agent.provider || agentProviderPresentation.primaryProvider
    const model = agent.provider === 'slack'
      ? (agent.slackBotUserId || 'Slack bot')
      : agent.provider === 'a2a'
        ? (agent.model || agent.a2aAgentId || 'A2A agent')
        : agent.provider === 'acp'
          ? (agent.model || agent.acpMode || 'ACP agent')
        : (agent.model || agentProviderPresentation.primaryModel)
    const providerLabel = getModelProviderLabel(provider, model)
    return (
      <span
        className="chats-screen__agent-provider"
        title={`${providerLabel} · ${model}`}
      >
        <b>{providerLabel}</b>
        <em>{model}</em>
      </span>
    )
  }

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'end' })
  }, [selected?.id, selected?.messages.length, liveReplies, smartRoutingStatus?.phase])

  const toggleVerboseStreaming = () => {
    setVerboseStreaming((current) => {
      const next = !current
      localStorage.setItem('finocurve-chat-verbose', String(next))
      return next
    })
  }

  const startLiveReply = (agentId: string) => {
    setLiveReplies((previous) => [
      ...previous.filter((reply) => reply.agentId !== agentId),
      emptyLiveReply(agentId),
    ])
  }

  const finishLiveReply = (agentId: string) => {
    setLiveReplies((previous) => previous.filter((reply) => reply.agentId !== agentId))
  }

  const handleLiveChunk = (agentId: string, chunk: LiveChunk) => {
    if (chunk.type === 'follow_ups') return
    setLiveReplies((previous) => updateLiveReplies(previous, agentId, chunk))
  }

  useEffect(() => {
    const textarea = composerRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 128)}px`
  }, [input])

  useLayoutEffect(() => {
    const requestedCaret = pendingCaretRef.current
    const textarea = composerRef.current
    if (requestedCaret === null || !textarea) return

    pendingCaretRef.current = null
    const caret = Math.min(requestedCaret, textarea.value.length)
    textarea.focus({ preventScroll: true })
    textarea.setSelectionRange(caret, caret)
  }, [input])

  useEffect(() => {
    if (!deleteTarget) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDeleteTarget(null)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [deleteTarget])

  useEffect(() => {
    if (!showChatSettings) return

    const handlePointerDown = (event: MouseEvent) => {
      if (!chatSettingsRef.current?.contains(event.target as Node)) setShowChatSettings(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowChatSettings(false)
    }

    document.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [showChatSettings])

  const selectConversation = (id: string) => {
    setSearchParams({ tab: 'chats', conversationId: id }, { replace: true })
  }

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents])
  const userName = prefs.userName || prefs.userEmail?.split('@')[0] || 'You'

  const conversationTitle = (conversation: Conversation) =>
    conversation.title ||
    conversation.participantAgentIds
      .map((id) => agentById.get(id)?.name)
      .filter(Boolean)
      .join(', ') ||
    'Chat'

  const visibleConversations = conversations.filter((conversation) => {
    const query = conversationQuery.trim().toLocaleLowerCase()
    if (!query) return true
    const lastMessage = conversation.messages[conversation.messages.length - 1]
    return `${conversationTitle(conversation)} ${lastMessage?.content ?? ''}`
      .toLocaleLowerCase()
      .includes(query)
  })

  const selectedParticipants: Agent[] = selected
    ? selected.participantAgentIds
        .map((id) => agentById.get(id))
        .filter((agent): agent is Agent => !!agent && isAgentActive(agent))
    : []
  const acpExpert = selectedParticipants.length === 1 && isAcpAgent(selectedParticipants[0]!)
    ? selectedParticipants[0]!
    : null
  const commandSuggestions = commandDraft && acpExpert ? matchCommands(acpCommands, commandDraft.query) : []
  /** The ACP session this conversation continues: its commands follow modes switched inside it. */
  const acpSessionId = acpExpert && selected
    ? resumeA2ASession(acpExpert, selected.messages, selected.messages.length)?.contextId
    : undefined

  // The agent's commands, fetched for each conversation and again after each
  // reply (an agent may only report its own once it has run).
  // Another conversation's list never shows while this one's is fetched.
  useEffect(() => setAcpCommands([]), [selected?.id, acpExpert?.id])
  useEffect(() => {
    if (!acpExpert || loading || !window.electronAPI?.aiAcpCommands) return
    let current = true
    window.electronAPI.aiAcpCommands({
      acpCommand: acpExpert.acpCommand,
      acpCwd: acpExpert.acpCwd,
      acpMode: acpExpert.acpMode,
      ...(acpSessionId ? { sessionId: acpSessionId } : {}),
    }).then((result) => {
      if (current) setAcpCommands(result.commands ?? [])
    }).catch(() => undefined)
    return () => { current = false }
  }, [selected?.id, acpSessionId, acpExpert?.id, acpExpert?.acpCommand, acpExpert?.acpCwd, acpExpert?.acpMode, loading])

  const retentionRiskAgents = agentsRequiringProviderDataShare(
    selectedParticipants,
    agentProviderPresentation.primaryProvider,
    agentProviderPresentation.primaryModel,
  )
  const latestUserMessageIndex = selected
    ? selected.messages.reduce(
        (latestIndex, message, index) => message.role === 'user' ? index : latestIndex,
        -1,
      )
    : -1

  const firstNameCounts = new Map<string, number>()
  selectedParticipants.forEach((participant) => {
    const firstName = participant.name.trim().split(/\s+/)[0].toLocaleLowerCase()
    firstNameCounts.set(firstName, (firstNameCounts.get(firstName) ?? 0) + 1)
  })
  const mentionNames = [
    ...selectedParticipants.map((participant) => participant.name),
    ...selectedParticipants
      .map((participant) => participant.name.trim().split(/\s+/)[0])
      .filter((firstName) => firstNameCounts.get(firstName.toLocaleLowerCase()) === 1),
    'everyone',
    'all',
  ]
  const mentionSuggestions: MentionSuggestion[] = mentionDraft
    ? [
        ...selectedParticipants.map((participant) => ({
          id: participant.id,
          name: participant.name,
          image: participant.image,
          description: participant.description || 'Private AI advisor',
          everyone: false,
        })),
        {
          id: 'everyone',
          name: 'everyone',
          image: undefined,
          description: 'Invite every advisor in a fresh order',
          everyone: true,
        },
      ].filter((option) => {
        const query = mentionDraft.query.toLocaleLowerCase()
        return !query || option.name.toLocaleLowerCase().includes(query)
      })
    : []

  const portfolioAudit = portfolio
    ? toFinancialAuditContext(aggregateAssetValueProvenance(portfolio.assets))
    : undefined
  // Portfolio totals are no longer preloaded into the model system prompt.
  // Agents must call tools (e.g. get_portfolio_summary); portfolioContext stays
  // available only as the backend for those tools.
  const portfolioContext = portfolio && totalValue >= 0
    ? {
        portfolioName: portfolio.name || 'Portfolio',
        totalValue,
        totalGainLossPercent: totalGainLossPercent ?? 0,
        assetCount: portfolio.assets?.length ?? 0,
        valuationAudit: portfolioAudit,
      }
    : undefined
  const userProfile = {
    name: prefs.userName?.trim() || undefined,
    email: prefs.userEmail?.trim() || undefined,
    companyName: prefs.companyName?.trim() || undefined,
    companyRole: prefs.companyRole?.trim() || undefined,
    companyWebsite: prefs.companyWebsite?.trim() || undefined,
    linkedInUrl: prefs.linkedInUrl?.trim() || undefined,
    socialMediaUrl: prefs.socialMediaUrl?.trim() || undefined,
    personalBio: prefs.personalBio?.trim() || undefined,
  }
  const baseContext = { currentRoute: location.pathname, portfolioContext, userProfile }

  /**
   * Hard stop: cancels this screen's streams and pauses the queue so nothing
   * queued goes out until the user resumes it or sends again.
   */
  const handleStop = () => {
    stoppedRef.current = true
    steeringRef.current = false
    setQueuePaused(true)
    setSmartRoutingStatus(null)
    // Cancels only this screen's streams (each one listens to the signal).
    abortRef.current?.abort()
  }

  /** Takes what is in the composer as a message, clearing the composer. */
  const takeComposerMessage = (conversationId: string): QueuedMessage | null => {
    if ((!input.trim() && pendingAttachments.length === 0) || isReadingAttachments) return null
    const message: QueuedMessage = {
      id: `queued-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      conversationId,
      text: input.trim(),
      attachments: pendingAttachments.map((attachment) => ({
        name: attachment.name,
        mimeType: attachment.mimeType,
        dataBase64: attachment.dataBase64,
      })),
    }
    clearAttachments()
    setInput('')
    setMentionDraft(null)
    return message
  }

  /**
   * Steers the running turn: interrupts the advisors still working (keeping
   * what they wrote so far) and sends `message` to them next. ACP and A2A
   * experts continue the same remote session, so they keep their context.
   */
  const steerWith = (message: QueuedMessage) => {
    const turn = turnRef.current
    const steerResponderIds = turn && turn.conversationId === message.conversationId
      ? pendingResponderIds(turn.scheduled, turn.finished)
      : []
    setQueue((previous) => enqueueSteer(previous, { ...message, steerResponderIds }))
    setQueuePaused(false)
    if (turn && turn.conversationId === message.conversationId) {
      steeringRef.current = true
      abortRef.current?.abort()
    }
  }

  /** Enter: sends now when idle, otherwise queues behind the running turn. */
  const handleSend = () => {
    if (!selected || selectedParticipants.length === 0) return
    const message = takeComposerMessage(selected.id)
    if (!message) return
    setQueuePaused(false)
    if (loading) {
      setQueue((previous) => [...previous, message])
    } else {
      void runTurn(selected, message)
    }
  }

  /** Cmd/Ctrl+Enter or the steer button while advisors are replying. */
  const handleSteer = () => {
    if (!selected || selectedParticipants.length === 0) return
    if (!loading) {
      handleSend()
      return
    }
    const message = takeComposerMessage(selected.id)
    if (message) steerWith(message)
  }

  const runTurn = async (conversation: Conversation, queued: QueuedMessage) => {
    if (turnRef.current) return
    const participants = conversation.participantAgentIds
      .map((agentId) => agentById.get(agentId))
      .filter((agent): agent is Agent => !!agent && isAgentActive(agent))
    if (participants.length === 0) return

    const apiAttachments = queued.attachments
    const displayContent = queued.text || '(See attached files)'
    const turn = { conversationId: conversation.id, scheduled: [] as string[], finished: new Set<string>() }
    turnRef.current = turn

    setLiveConversationId(conversation.id)
    setSmartRoutingStatus(null)
    setLoading(true)
    stoppedRef.current = false
    steeringRef.current = false
    const controller = new AbortController()
    abortRef.current = controller

    const userMessage: ConversationMessage = {
      role: 'user',
      content: displayContent,
      senderName: userName,
      senderAvatar: prefs.profilePicturePath ?? undefined,
      ...(apiAttachments.length > 0 ? { attachments: apiAttachments } : {}),
    }
    appendMessage(conversation.id, userMessage)

    /** Keeps an interrupted reply when steering so the advisor (and the user) see where it left off. */
    const keepReply = (aborted: boolean | undefined, text: string) =>
      !stoppedRef.current && (!aborted || (steeringRef.current && text.trim().length > 0))

    try {
      if (participants.length === 1) {
        const agent = participants[0]
        if (!isChatStreamAvailable()) return
        turn.scheduled = [agent.id]
        startLiveReply(agent.id)

        const chatMessages = [...conversation.messages, userMessage].map((message) => {
          const messageAttachments = message.role === 'user'
            ? message.attachments?.filter((attachment) => attachment.dataBase64.length > 0)
            : undefined
          return {
            role: message.role,
            content: message.content,
            ...(messageAttachments?.length ? { attachments: messageAttachments } : {}),
          }
        })
        const a2aSession = resumeA2ASession(agent, conversation.messages, chatMessages.length)
        const {
          text: reply,
          reasoning,
          followUps,
          sourceUrl,
          a2aContextId,
          aborted,
        } = await streamChat({
          messages: chatMessages,
          context: {
            ...baseContext,
            agentPersona: toChatAgentPersona(agent),
            ...(a2aSession ? { a2aSession } : {}),
          },
        }, {
          signal: controller.signal,
          onChunk: (chunk) => handleLiveChunk(agent.id, chunk),
        })
        const replySession = a2aSessionRef(agent, a2aContextId)

        if (keepReply(aborted, reply)) {
          appendMessage(conversation.id, {
            role: 'assistant',
            content: reply || 'No response.',
            senderAgentId: agent.id,
            senderName: agent.name,
            senderAvatar: agent.image,
            reasoning,
            ...(aborted ? { interrupted: true } : { followUps }),
            sourceUrl,
            ...(replySession ? { a2aSession: replySession } : {}),
          })
        }
        if (!aborted) turn.finished.add(agent.id)
      } else {
        for await (const result of runGroupTurn(conversation, participants, userMessage, {
          signal: controller.signal,
          baseContext,
          smartRouting: conversation.smartRoutingEnabled === true,
          parallel: repliesInParallel(conversation),
          responderIds: queued.steerResponderIds,
          includeRoutingRationale: routerPresentation.verbose,
          onSmartRoutingUpdate: (update) => {
            setSmartRoutingStatus({ ...update, conversationId: conversation.id })
          },
          onResponders: (agentIds) => {
            turn.scheduled = agentIds
          },
          onAgentStart: startLiveReply,
          onChunk: ({ agentId, ...chunk }) => handleLiveChunk(agentId, chunk),
        })) {
          if (stoppedRef.current) break
          finishLiveReply(result.agentId)
          if (!result.aborted) turn.finished.add(result.agentId)
          if (!keepReply(result.aborted, result.text)) continue
          appendMessage(conversation.id, {
            role: 'assistant',
            content: result.text,
            senderAgentId: result.agentId,
            senderName: result.agentName,
            senderAvatar: agentById.get(result.agentId)?.image,
            reasoning: result.reasoning,
            ...(result.aborted ? { interrupted: true } : { followUps: result.followUps }),
            sourceUrl: result.sourceUrl,
            ...(result.a2aSession ? { a2aSession: result.a2aSession } : {}),
          })
        }
      }
    } finally {
      turnRef.current = null
      steeringRef.current = false
      setLiveReplies([])
      setLiveConversationId(null)
      setSmartRoutingStatus(null)
      setLoading(false)
      abortRef.current = null
    }
  }

  // Sends the next queued (or steering) message once the current turn ends.
  // Runs after the turn's replies are committed, so `selected` is up to date.
  useEffect(() => {
    if (loading || queuePaused || !selected || turnRef.current) return
    const next = queue.find((item) => item.conversationId === selected.id)
    if (!next) return
    setQueue((previous) => previous.filter((item) => item.id !== next.id))
    void runTurn(selected, next)
    // runTurn reads the latest render's values; re-running on its identity would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, queuePaused, queue, selected])

  /** True while the running turn belongs to the selected conversation. */
  const selectedIsLive = !!selected && loading && liveConversationId === selected.id

  const queuedForSelected = selected ? queue.filter((item) => item.conversationId === selected.id) : []

  const removeQueued = (id: string) => {
    setQueue((previous) => previous.filter((item) => item.id !== id))
  }

  /** Pulls a queued message back into the composer for editing. */
  const editQueued = (id: string) => {
    const item = queue.find((queued) => queued.id === id)
    if (!item) return
    removeQueued(id)
    setInput((current) => (current.trim() ? `${item.text}\n${current}` : item.text))
    restoreAttachments(item.attachments)
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  const steerQueued = (id: string) => {
    const item = queue.find((queued) => queued.id === id)
    if (item) steerWith(item)
  }

  const handleFollowUp = (prompt: string) => {
    setInput(prompt)
    setMentionDraft(null)
    requestAnimationFrame(() => composerRef.current?.focus())
  }

  const selectMention = (name: string) => {
    const mention = `@${name}`
    const textarea = composerRef.current
    const currentInput = textarea?.value ?? input
    const currentCaret = textarea?.selectionStart ?? currentInput.length
    const currentMentionDraft = textarea
      ? findMentionDraft(currentInput, currentCaret)
      : mentionDraft
    let nextInput: string
    let nextCaret: number

    if (currentMentionDraft) {
      nextInput = `${currentInput.slice(0, currentMentionDraft.start)}${mention} ${currentInput.slice(currentMentionDraft.end)}`
      nextCaret = currentMentionDraft.start + mention.length + 1
    } else {
      if (containsMention(currentInput, name)) {
        requestAnimationFrame(() => composerRef.current?.focus())
        return
      }
      const withoutTrailingSpace = currentInput.trimEnd()
      nextInput = `${withoutTrailingSpace}${withoutTrailingSpace ? ' ' : ''}${mention} `
      nextCaret = nextInput.length
    }

    pendingCaretRef.current = nextCaret
    setInput(nextInput)
    setMentionDraft(null)
    setActiveMentionIndex(0)
  }

  const updateMentionDraft = (value: string, caret: number) => {
    setMentionDraft(findMentionDraft(value, caret))
    setActiveMentionIndex(0)
    setCommandDraft(findCommandDraft(value, caret))
    setActiveCommandIndex(0)
  }

  const selectCommand = (name: string) => {
    const textarea = composerRef.current
    const currentInput = textarea?.value ?? input
    // The whole command word is replaced, wherever the caret is in it; only its input stays.
    const args = currentInput.replace(/^\s*\/\S*/, '').trimStart()
    const nextInput = `/${name} ${args}`
    pendingCaretRef.current = name.length + 2
    setInput(nextInput)
    setCommandDraft(null)
    setActiveCommandIndex(0)
  }

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (commandDraft && commandSuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveCommandIndex((current) => (current + 1) % commandSuggestions.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveCommandIndex((current) => (current - 1 + commandSuggestions.length) % commandSuggestions.length)
        return
      }
      const active = commandSuggestions[activeCommandIndex]
      // Enter on a fully typed command sends it; otherwise it completes the name.
      if (active && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && commandDraft.query !== active.name))) {
        event.preventDefault()
        selectCommand(active.name)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setCommandDraft(null)
        return
      }
    }
    if (mentionDraft && mentionSuggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveMentionIndex((current) => (current + 1) % mentionSuggestions.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveMentionIndex((current) =>
          (current - 1 + mentionSuggestions.length) % mentionSuggestions.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        selectMention(mentionSuggestions[activeMentionIndex].name)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setMentionDraft(null)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (loading && (event.metaKey || event.ctrlKey)) handleSteer()
      else handleSend()
    }
  }

  const handleDeleteConversation = () => {
    if (!deleteTarget) return

    if (deleteTarget.id === selected?.id) {
      if (loading) handleStop()
      const nextConversation = conversations.find((conversation) => conversation.id !== deleteTarget.id)
      setSearchParams(
        nextConversation
          ? { tab: 'chats', conversationId: nextConversation.id }
          : { tab: 'chats' },
        { replace: true },
      )
    }

    const deletedId = deleteTarget.id
    setQueue((previous) => previous.filter((item) => item.conversationId !== deletedId))
    deleteConversation(deletedId)
    setDeleteTarget(null)
  }

  const toggleChatSettings = () => {
    if (!selected) return
    setShowChatSettings((isOpen) => {
      if (!isOpen) {
        setDraftParticipantIds(selected.participantAgentIds)
        setDraftConversationTitle(selected.title)
      }
      return !isOpen
    })
  }

  const toggleDraftParticipant = (agentId: string) => {
    setDraftParticipantIds((current) => (
      current.includes(agentId)
        ? current.filter((id) => id !== agentId)
        : [...current, agentId]
    ))
  }

  const availableDraftParticipantIds = draftParticipantIds.filter((id) => agentById.has(id))
  const participantDraftChanged = selected
    ? availableDraftParticipantIds.length !== selected.participantAgentIds.length ||
      availableDraftParticipantIds.some((id, index) => id !== selected.participantAgentIds[index])
    : false
  const titleDraftChanged = selected
    ? draftConversationTitle.trim() !== selected.title
    : false

  const saveChatSettings = () => {
    if (!selected || availableDraftParticipantIds.length === 0 || loading) return

    const currentDefaultTitle = selected.participantAgentIds
      .map((id) => agentById.get(id)?.name)
      .filter(Boolean)
      .join(', ')
    const nextDefaultTitle = availableDraftParticipantIds
      .map((id) => agentById.get(id)?.name)
      .filter(Boolean)
      .join(', ')
    const requestedTitle = draftConversationTitle.trim()
    const nextTitle = !requestedTitle || requestedTitle === currentDefaultTitle
      ? nextDefaultTitle || 'Chat'
      : requestedTitle

    setParticipants(selected.id, availableDraftParticipantIds)
    if (nextTitle !== selected.title) renameConversation(selected.id, nextTitle)
    setDraftConversationTitle(nextTitle)
  }

  return (
    <div className="chats-screen">
      <ConversationSidebar
        conversations={conversations}
        visibleConversations={visibleConversations}
        selectedId={selected?.id}
        agentById={agentById}
        conversationQuery={conversationQuery}
        onQueryChange={setConversationQuery}
        conversationTitle={conversationTitle}
        onSelect={selectConversation}
        onNew={() => setShowNewModal(true)}
        onRequestDelete={setDeleteTarget}
      />

      {selected ? (
        <section className="chats-screen__conversation-pane" aria-label={conversationTitle(selected)}>
          <ChatHeader
            title={conversationTitle(selected)}
            participants={selectedParticipants}
            userName={userName}
            profilePicturePath={prefs.profilePicturePath}
            agents={agents}
            showChatSettings={showChatSettings}
            chatSettingsRef={chatSettingsRef}
            onToggleSettings={toggleChatSettings}
            draftTitle={draftConversationTitle}
            onDraftTitleChange={setDraftConversationTitle}
            availableDraftParticipantIds={availableDraftParticipantIds}
            onToggleParticipant={toggleDraftParticipant}
            onSaveSettings={saveChatSettings}
            participantDraftChanged={participantDraftChanged}
            titleDraftChanged={titleDraftChanged}
            loading={loading}
            smartRoutingEnabled={selected.smartRoutingEnabled === true}
            onToggleSmartRouting={() => setSmartRouting(selected.id, !selected.smartRoutingEnabled)}
            parallelReplies={repliesInParallel(selected)}
            onToggleParallelReplies={() => setResponseMode(
              selected.id,
              repliesInParallel(selected) ? 'sequential' : 'parallel',
            )}
            onNavigate={navigate}
            onEditAgent={(agentId) => navigate(`/settings/agents/${agentId}`)}
            onRequestDeleteSelected={() => {
              setShowChatSettings(false)
              setDeleteTarget(selected)
            }}
          />

          {retentionRiskAgents.length > 0 && (
            <div className="chats-screen__retention-banner" role="status">
              <AlertTriangle size={16} aria-hidden />
              <div className="chats-screen__retention-banner-copy">
                <strong>Provider data retention</strong>
                <span>
                  {retentionRiskAgents.length === 1
                    ? `${retentionRiskAgents[0].name} uses`
                    : `${retentionRiskAgents.map((agent) => agent.name).join(', ')} use`}{' '}
                  a model that shares prompts and replies with the model provider (typically up to 30 days)
                  for trust and safety. Avoid highly sensitive data, or switch these experts to another model
                  in Settings.
                </span>
              </div>
            </div>
          )}

          <ChatMessages
            conversation={selected}
            liveReplies={selectedIsLive ? liveReplies : []}
            parallelReplies={selectedParticipants.length > 1 && repliesInParallel(selected)}
            verboseStreaming={verboseStreaming}
            smartRoutingStatus={smartRoutingStatus}
            routerPresentation={routerPresentation}
            agentById={agentById}
            userName={userName}
            profilePicturePath={prefs.profilePicturePath}
            latestUserMessageIndex={latestUserMessageIndex}
            mentionNames={mentionNames}
            loading={selectedIsLive}
            onFollowUp={handleFollowUp}
            onDeleteMessage={(index) => {
              if (!selected || selectedIsLive) return
              deleteMessage(selected.id, index)
            }}
            onEditAgent={(agentId) => navigate(`/settings/agents/${agentId}`)}
            renderAgentProvider={renderAgentProvider}
            messagesEndRef={messagesEndRef}
          />

          <ChatComposer
            conversationTitle={conversationTitle(selected)}
            participants={selectedParticipants}
            input={input}
            mentionNames={mentionNames}
            mentionDraft={mentionDraft}
            mentionSuggestions={mentionSuggestions}
            activeMentionIndex={activeMentionIndex}
            onMentionHover={setActiveMentionIndex}
            onMentionSelect={selectMention}
            commandDraft={acpExpert ? commandDraft : null}
            commandSuggestions={commandSuggestions}
            commandsAvailable={!!acpExpert && acpCommands.length > 0}
            activeCommandIndex={activeCommandIndex}
            onCommandHover={setActiveCommandIndex}
            onCommandSelect={selectCommand}
            composerRef={composerRef}
            composerHighlightRef={composerHighlightRef}
            fileInputRef={fileInputRef}
            onFileInputChange={(files) => void addAttachmentFiles(files)}
            onInputChange={(value, caret) => {
              setInput(value)
              updateMentionDraft(value, caret)
            }}
            onSelectCaret={updateMentionDraft}
            onPasteFiles={(files) => void addAttachmentFiles(files)}
            onKeyDown={handleComposerKeyDown}
            pendingAttachments={pendingAttachments}
            onRemoveAttachment={removePendingAttachment}
            attachmentError={attachmentError}
            isReadingAttachments={isReadingAttachments}
            isDraggingFiles={isDraggingFiles}
            loading={loading}
            verboseStreaming={verboseStreaming}
            onToggleVerbose={toggleVerboseStreaming}
            onDragEnter={handleComposerDragEnter}
            onDragOver={handleComposerDragOver}
            onDragLeave={handleComposerDragLeave}
            onDrop={handleComposerDrop}
            onAttachClick={() => fileInputRef.current?.click()}
            onSend={handleSend}
            onSteer={handleSteer}
            onStop={handleStop}
            queuedMessages={queuedForSelected}
            queuePaused={queuePaused}
            canSteer={loading && turnRef.current?.conversationId === selected.id}
            onResumeQueue={() => setQueuePaused(false)}
            onRemoveQueued={removeQueued}
            onEditQueued={editQueued}
            onSteerQueued={steerQueued}
          />
        </section>
      ) : (
        <section className="chats-screen__placeholder">
          <span><MessagesSquare size={28} /></span>
          <h2>Your private advisory room</h2>
          <p>Start a focused conversation with one or more AI advisors.</p>
          <button type="button" onClick={() => setShowNewModal(true)} title="New conversation" aria-label="New conversation">
            <Plus size={16} aria-hidden />
          </button>
        </section>
      )}

      {showNewModal && (
        <NewConversationModal
          onClose={() => setShowNewModal(false)}
          onCreate={(title, participantAgentIds) => createConversation({ title, participantAgentIds })}
          onCreated={(conversation) => {
            setShowNewModal(false)
            selectConversation(conversation.id)
          }}
        />
      )}

      {deleteTarget && (
        <DeleteConversationDialog
          target={deleteTarget}
          title={conversationTitle(deleteTarget)}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={handleDeleteConversation}
        />
      )}
    </div>
  )
}
