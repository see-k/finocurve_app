import { useState, useEffect, useCallback, useRef } from 'react'
import type { Conversation, ConversationInput, ConversationMessage, GroupResponseMode } from '../types/Conversation'
import {
  CONVERSATIONS_STORAGE_KEY,
  getCoreDataItem,
  setCoreDataItem,
} from '../lib/coreDataStorage'
import { usePreferences } from './usePreferences'

/** Stable id for the signed-in profile; conversations are archived/restored per identity on sign-in/out. */
function currentIdentity(userEmail?: string, isGuest?: boolean): string {
  const email = userEmail?.trim().toLowerCase()
  if (email) return email
  return isGuest ? 'guest' : 'local'
}

function load(): Conversation[] {
  try {
    const stored = getCoreDataItem(CONVERSATIONS_STORAGE_KEY)
    if (stored) return JSON.parse(stored)
  } catch { /* ignore */ }
  return []
}

function save(conversations: Conversation[]) {
  try {
    setCoreDataItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(conversations))
  } catch {
    // Attachment payloads are useful during the live session but can exceed the
    // local compatibility cache. Preserve the transcript and file metadata.
    const withoutAttachmentPayloads = conversations.map((conversation) => ({
      ...conversation,
      messages: conversation.messages.map((message) => (
        !message.attachments?.length
          ? message
          : {
              ...message,
              attachments: message.attachments.map((attachment) => ({
                ...attachment,
                dataBase64: '',
              })),
            }
      )),
    }))
    try {
      setCoreDataItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(withoutAttachmentPayloads))
    } catch { /* ignore */ }
  }
}

function makeId(): string {
  return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/** SQLite-backed CRUD store with a synchronous local compatibility cache. */
export function useConversations() {
  const { prefs } = usePreferences()
  const identity = currentIdentity(prefs.userEmail, prefs.isGuest)
  const [conversations, setConversations] = useState<Conversation[]>(load)
  // When the signed-in profile changes, the active storage key has already been
  // swapped by archive/restore. Reload from it instead of persisting the
  // previous profile's in-memory threads back over the freshly scoped data.
  const lastHandledIdentityRef = useRef(identity)

  useEffect(() => {
    if (lastHandledIdentityRef.current !== identity) {
      lastHandledIdentityRef.current = identity
      setConversations(load())
      return
    }
    save(conversations)
  }, [identity, conversations])

  const getConversation = useCallback(
    (id: string) => conversations.find((c) => c.id === id),
    [conversations],
  )

  /** Returns the existing 1:1 conversation for this agent, if any. */
  const findOneOnOne = useCallback(
    (agentId: string) =>
      conversations.find((c) => c.participantAgentIds.length === 1 && c.participantAgentIds[0] === agentId),
    [conversations],
  )

  const createConversation = useCallback((input: ConversationInput): Conversation => {
    const now = new Date().toISOString()
    const conversation: Conversation = {
      id: makeId(),
      title: input.title,
      participantAgentIds: input.participantAgentIds,
      smartRoutingEnabled: input.smartRoutingEnabled ?? false,
      ...(input.responseMode ? { responseMode: input.responseMode } : {}),
      messages: [],
      createdAt: now,
      updatedAt: now,
    }
    setConversations((prev) => [conversation, ...prev])
    return conversation
  }, [])

  const renameConversation = useCallback((id: string, title: string) => {
    setConversations((prev) => prev.map((c) => (
      c.id === id ? { ...c, title, updatedAt: new Date().toISOString() } : c
    )))
  }, [])

  const appendMessage = useCallback((id: string, message: ConversationMessage) => {
    setConversations((prev) => prev.map((c) => (
      c.id === id
        ? { ...c, messages: [...c.messages, message], updatedAt: new Date().toISOString() }
        : c
    )))
  }, [])

  const replaceMessages = useCallback((id: string, messages: ConversationMessage[]) => {
    setConversations((prev) => prev.map((c) => (
      c.id === id ? { ...c, messages, updatedAt: new Date().toISOString() } : c
    )))
  }, [])

  const deleteMessage = useCallback((id: string, index: number) => {
    setConversations((prev) => prev.map((c) => {
      if (c.id !== id || index < 0 || index >= c.messages.length) return c
      return {
        ...c,
        messages: c.messages.filter((_, i) => i !== index),
        updatedAt: new Date().toISOString(),
      }
    }))
  }, [])

  const setSmartRouting = useCallback((id: string, enabled: boolean) => {
    setConversations((prev) => prev.map((c) => (
      c.id === id
        ? { ...c, smartRoutingEnabled: enabled, updatedAt: new Date().toISOString() }
        : c
    )))
  }, [])

  const setResponseMode = useCallback((id: string, responseMode: GroupResponseMode) => {
    setConversations((prev) => prev.map((c) => (
      c.id === id
        ? { ...c, responseMode, updatedAt: new Date().toISOString() }
        : c
    )))
  }, [])

  const setParticipants = useCallback((id: string, participantAgentIds: string[]) => {
    const uniqueParticipantIds = [...new Set(participantAgentIds)]
    if (uniqueParticipantIds.length === 0) return

    setConversations((prev) => prev.map((c) => (
      c.id === id
        ? {
            ...c,
            participantAgentIds: uniqueParticipantIds,
            smartRoutingEnabled: uniqueParticipantIds.length > 1 && c.smartRoutingEnabled === true,
            updatedAt: new Date().toISOString(),
          }
        : c
    )))
  }, [])

  const deleteConversation = useCallback((id: string) => {
    setConversations((prev) => prev.filter((c) => c.id !== id))
  }, [])

  return {
    conversations,
    getConversation,
    findOneOnOne,
    createConversation,
    renameConversation,
    appendMessage,
    replaceMessages,
    deleteMessage,
    setSmartRouting,
    setResponseMode,
    setParticipants,
    deleteConversation,
  }
}
