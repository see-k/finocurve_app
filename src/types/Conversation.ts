import type { ChatAttachment, ChatFollowUp } from '../ai/types'
import type { A2ASessionRef } from '../ai/a2aSession'

/** A single turn in a Conversation. Extends the base chat message shape with sender metadata
 *  so the UI can show "who said this" for both the user and any number of agent participants. */
export interface ConversationMessage {
  role: 'user' | 'assistant'
  content: string
  /** User turns only: images (vision) and/or documents inlined as text after extraction. */
  attachments?: ChatAttachment[]
  /** Which agent authored this reply (assistant turns only). Undefined = the user. */
  senderAgentId?: string
  /** Display name for the message author (user's name, or the agent's name). */
  senderName: string
  /** Avatar for the message author (user's profile picture, or the agent's image). */
  senderAvatar?: string
  /** Reasoning/thinking trace for models that support it (o1, o3, llama thinking, etc.) */
  reasoning?: string
  /** Suggested follow-up prompts from suggest_conversation_follow_ups. */
  followUps?: ChatFollowUp[]
  /** Live Slack thread for Slack-wrapped experts. */
  sourceUrl?: string
  /** A2A experts: remote session this reply belongs to, continued on the next turn. */
  a2aSession?: A2ASessionRef
  /** Assistant turns only: the reply was cut short when the user steered the turn. */
  interrupted?: boolean
}

/** How a group's responders reply: all at once (default) or one after another. */
export type GroupResponseMode = 'parallel' | 'sequential'

/**
 * A persistent chat thread with one or more Agents. A 1:1 chat is simply a Conversation
 * with a single participant; group chats have multiple participantAgentIds. A group can
 * either invite everyone or use smart routing to choose the useful responders, and the
 * responders either reply in parallel or in sequence.
 */
export interface Conversation {
  id: string
  title: string
  participantAgentIds: string[]
  /** When enabled, a hidden routing pass chooses which group participants reply and in what order. */
  smartRoutingEnabled?: boolean
  /**
   * Parallel (default when unset): every responder starts at once. Sequential: one at
   * a time, each seeing earlier replies from the same turn.
   */
  responseMode?: GroupResponseMode
  messages: ConversationMessage[]
  createdAt: string
  updatedAt: string
}

export type ConversationInput = Pick<Conversation, 'title' | 'participantAgentIds'> &
  Partial<Pick<Conversation, 'smartRoutingEnabled' | 'responseMode'>>

/** True when a group's responders should reply at the same time. */
export function repliesInParallel(conversation: Pick<Conversation, 'responseMode'>): boolean {
  return conversation.responseMode !== 'sequential'
}
