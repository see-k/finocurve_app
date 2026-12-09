import { useEffect, type DragEvent, type KeyboardEvent, type RefObject } from 'react'
import { ArrowUp, FileText, Paperclip, Square, Users, X, BrainCircuit, SquareSlash, Navigation, ListPlus, Pencil, Play } from 'lucide-react'
import type { AcpCommand } from '../../../ai/acpConfig'
import UserAvatar, { getInitials } from '../../../components/UserAvatar'
import { renderTextWithMentions } from '../../../components/ai/ChatMessageContent'
import type { Agent } from '../../../types/Agent'
import {
  CHAT_ATTACHMENT_ACCEPT,
  MAX_CHAT_ATTACHMENTS,
  containsMention,
  formatAttachmentSize,
  type MentionDraft,
  type PendingAttachment,
  type QueuedMessage,
} from './chatUtils'

export interface MentionSuggestion {
  id: string
  name: string
  image?: string
  description: string
  everyone: boolean
}

interface ChatComposerProps {
  conversationTitle: string
  participants: Agent[]
  input: string
  mentionNames: string[]
  mentionDraft: MentionDraft | null
  mentionSuggestions: MentionSuggestion[]
  activeMentionIndex: number
  onMentionHover: (index: number) => void
  onMentionSelect: (name: string) => void
  /** A slash command being typed, for an ACP expert. */
  commandDraft: { query: string } | null
  commandSuggestions: AcpCommand[]
  /** The expert offers slash commands at all. */
  commandsAvailable: boolean
  activeCommandIndex: number
  onCommandHover: (index: number) => void
  onCommandSelect: (name: string) => void
  composerRef: RefObject<HTMLTextAreaElement | null>
  composerHighlightRef: RefObject<HTMLDivElement | null>
  fileInputRef: RefObject<HTMLInputElement | null>
  onFileInputChange: (files: File[]) => void
  onInputChange: (value: string, caret: number) => void
  onSelectCaret: (value: string, caret: number) => void
  onPasteFiles: (files: File[]) => void
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  pendingAttachments: PendingAttachment[]
  onRemoveAttachment: (id: string) => void
  attachmentError: string | null
  isReadingAttachments: boolean
  isDraggingFiles: boolean
  loading: boolean
  verboseStreaming: boolean
  onToggleVerbose: () => void
  onDragEnter: (event: DragEvent<HTMLDivElement>) => void
  onDragOver: (event: DragEvent<HTMLDivElement>) => void
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void
  onDrop: (event: DragEvent<HTMLDivElement>) => void
  onAttachClick: () => void
  /** Sends when idle; queues behind the running turn while advisors reply. */
  onSend: () => void
  /** Interrupts the advisors still replying and sends them this message next. */
  onSteer: () => void
  onStop: () => void
  /** This conversation's messages waiting for the running turn to end. */
  queuedMessages: QueuedMessage[]
  queuePaused: boolean
  /** A turn of this conversation is running, so a message can steer it. */
  canSteer: boolean
  onResumeQueue: () => void
  onRemoveQueued: (id: string) => void
  onEditQueued: (id: string) => void
  onSteerQueued: (id: string) => void
}

export default function ChatComposer({
  conversationTitle,
  participants,
  input,
  mentionNames,
  mentionDraft,
  mentionSuggestions,
  activeMentionIndex,
  onMentionHover,
  onMentionSelect,
  commandDraft,
  commandSuggestions,
  commandsAvailable,
  activeCommandIndex,
  onCommandHover,
  onCommandSelect,
  composerRef,
  composerHighlightRef,
  fileInputRef,
  onFileInputChange,
  onInputChange,
  onSelectCaret,
  onPasteFiles,
  onKeyDown,
  pendingAttachments,
  onRemoveAttachment,
  attachmentError,
  isReadingAttachments,
  isDraggingFiles,
  loading,
  verboseStreaming,
  onToggleVerbose,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  onAttachClick,
  onSend,
  onSteer,
  onStop,
  queuedMessages,
  queuePaused,
  canSteer,
  onResumeQueue,
  onRemoveQueued,
  onEditQueued,
  onSteerQueued,
}: ChatComposerProps) {
  const hasDraft = !!input.trim() || pendingAttachments.length > 0
  const canSubmit = hasDraft && participants.length > 0 && !isReadingAttachments
  const firstNameCounts = new Map<string, number>()
  participants.forEach((participant) => {
    const firstName = participant.name.trim().split(/\s+/)[0].toLocaleLowerCase()
    firstNameCounts.set(firstName, (firstNameCounts.get(firstName) ?? 0) + 1)
  })

  const showCommands = !!commandDraft && commandSuggestions.length > 0
  useEffect(() => {
    if (!showCommands) return
    document.getElementById(`chat-command-option-${activeCommandIndex}`)?.scrollIntoView({ block: 'nearest' })
  }, [showCommands, activeCommandIndex])

  return (
    <footer className="chats-screen__composer-shell">
      {showCommands && (
        <div
          className="chats-screen__mention-popover chats-screen__mention-popover--commands"
          role="listbox"
          id="chat-command-suggestions"
          aria-label="Slash commands"
        >
          <div className="chats-screen__mention-popover-header">
            <span>Commands</span>
            <small>↑↓ navigate · Tab complete · Enter send</small>
          </div>
          {commandSuggestions.map((command, index) => (
            <button
              key={command.name}
              id={`chat-command-option-${index}`}
              type="button"
              role="option"
              aria-selected={index === activeCommandIndex}
              className={index === activeCommandIndex ? 'chats-screen__mention-option--active' : ''}
              onMouseEnter={() => onCommandHover(index)}
              onMouseDown={(event) => {
                event.preventDefault()
                onCommandSelect(command.name)
              }}
            >
              <span className="chats-screen__mention-everyone"><SquareSlash size={15} /></span>
              <span className="chats-screen__mention-option-copy">
                <strong>/{command.name}{command.hint ? <small> {command.hint}</small> : null}</strong>
                {command.description && <small>{command.description}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
      {!showCommands && mentionDraft && mentionSuggestions.length > 0 && (
        <div
          className="chats-screen__mention-popover"
          role="listbox"
          id="chat-mention-suggestions"
          aria-label="Mention suggestions"
        >
          <div className="chats-screen__mention-popover-header">
            <span>Address someone</span>
            <small>↑↓ navigate · Enter select</small>
          </div>
          {mentionSuggestions.map((option, index) => (
            <button
              key={option.id}
              id={`chat-mention-option-${option.id}`}
              type="button"
              role="option"
              aria-selected={index === activeMentionIndex}
              className={index === activeMentionIndex ? 'chats-screen__mention-option--active' : ''}
              onMouseEnter={() => onMentionHover(index)}
              onMouseDown={(event) => {
                event.preventDefault()
                onMentionSelect(option.name)
              }}
            >
              {option.everyone ? (
                <span className="chats-screen__mention-everyone"><Users size={15} /></span>
              ) : (
                <UserAvatar src={option.image} initials={getInitials(option.name)} size={30} />
              )}
              <span className="chats-screen__mention-option-copy">
                <strong>@{option.name}</strong>
                <small>{option.description}</small>
              </span>
              <span className="chats-screen__mention-route">
                {option.everyone ? 'Group' : 'Direct'}
              </span>
            </button>
          ))}
        </div>
      )}
      {participants.length > 1 && (
        <div className="chats-screen__mentions" aria-label="Address an advisor">
          <span>To</span>
          {participants.map((participant) => (
            <button
              key={participant.id}
              type="button"
              className={
                containsMention(input, participant.name) ||
                (firstNameCounts.get(participant.name.trim().split(/\s+/)[0].toLocaleLowerCase()) === 1 &&
                  containsMention(input, participant.name.trim().split(/\s+/)[0]))
                  ? 'chats-screen__mention-chip--active'
                  : ''
              }
              onClick={() => onMentionSelect(participant.name)}
              title={`Only ${participant.name} will respond`}
            >
              @{participant.name}
            </button>
          ))}
          <button
            type="button"
            className={containsMention(input, 'everyone') || containsMention(input, 'all')
              ? 'chats-screen__mention-chip--active'
              : ''}
            onClick={() => onMentionSelect('everyone')}
            title="Invite every advisor in a fresh order"
          >
            @everyone
          </button>
        </div>
      )}
      {queuedMessages.length > 0 && (
        <div className="chats-screen__queue" aria-label="Queued messages">
          <div className="chats-screen__queue-heading">
            <strong>{queuedMessages.length === 1 ? '1 queued message' : `${queuedMessages.length} queued messages`}</strong>
            <small>
              {queuePaused
                ? 'Paused after stop'
                : loading
                ? 'Sends when the current replies finish'
                : 'Sending next'}
            </small>
            {queuePaused && (
              <button type="button" className="chats-screen__queue-resume" onClick={onResumeQueue} title="Send queued messages">
                <Play size={11} /> Resume
              </button>
            )}
          </div>
          <ol>
            {queuedMessages.map((item) => (
              <li key={item.id} className={item.steerResponderIds ? 'chats-screen__queue-item--steer' : ''}>
                <span className="chats-screen__queue-text">
                  {item.steerResponderIds && <b>Steer</b>}
                  {item.text || '(See attached files)'}
                  {item.attachments.length > 0 && (
                    <small> · {item.attachments.length} file{item.attachments.length === 1 ? '' : 's'}</small>
                  )}
                </span>
                {canSteer && !item.steerResponderIds && (
                  <button type="button" onClick={() => onSteerQueued(item.id)} aria-label="Steer with this message now" title="Steer now">
                    <Navigation size={12} />
                  </button>
                )}
                <button type="button" onClick={() => onEditQueued(item.id)} aria-label="Edit queued message" title="Edit">
                  <Pencil size={12} />
                </button>
                <button type="button" onClick={() => onRemoveQueued(item.id)} aria-label="Remove queued message" title="Remove">
                  <X size={12} />
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div
        className={`chats-screen__composer ${isDraggingFiles ? 'chats-screen__composer--dragging' : ''}`}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          className="chats-screen__file-input"
          accept={CHAT_ATTACHMENT_ACCEPT}
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = event.currentTarget.files
              ? Array.from(event.currentTarget.files)
              : []
            event.currentTarget.value = ''
            onFileInputChange(files)
          }}
        />
        {pendingAttachments.length > 0 && (
          <div className="chats-screen__pending-files" aria-label="Files ready to send">
            {pendingAttachments.map((attachment) => (
              <div key={attachment.id} className="chats-screen__pending-file">
                {attachment.objectUrl ? (
                  <img src={attachment.objectUrl} alt="" />
                ) : (
                  <span className="chats-screen__pending-file-icon" aria-hidden="true">
                    <FileText size={16} />
                  </span>
                )}
                <span className="chats-screen__pending-file-copy">
                  <strong>{attachment.name}</strong>
                  <small>{attachment.objectUrl ? 'Image' : 'Document'} · {formatAttachmentSize(attachment.size)}</small>
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(attachment.id)}
                  aria-label={`Remove ${attachment.name}`}
                  title="Remove attachment"
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="chats-screen__composer-row">
          <button
            type="button"
            className="chats-screen__attach"
            onClick={onAttachClick}
            disabled={
              isReadingAttachments ||
              pendingAttachments.length >= MAX_CHAT_ATTACHMENTS ||
              participants.length === 0
            }
            aria-label="Attach files or images"
            title="Attach files or images"
          >
            <Paperclip size={18} />
          </button>
          <div className={`chats-screen__composer-input ${input ? 'chats-screen__composer-input--has-value' : ''}`}>
            <div
              ref={composerHighlightRef}
              className="chats-screen__composer-highlight"
              aria-hidden="true"
            >
              {input ? renderTextWithMentions(input, mentionNames) : '\u200b'}
            </div>
            <textarea
              ref={composerRef}
              value={input}
              onChange={(event) => {
                const nextValue = event.target.value
                onInputChange(nextValue, event.target.selectionStart ?? nextValue.length)
              }}
              onSelect={(event) => {
                onSelectCaret(
                  event.currentTarget.value,
                  event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                )
              }}
              onScroll={(event) => {
                if (composerHighlightRef.current) {
                  composerHighlightRef.current.scrollTop = event.currentTarget.scrollTop
                }
              }}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files)
                if (files.length === 0) return
                event.preventDefault()
                onPasteFiles(files)
              }}
              placeholder={participants.length === 0
                ? 'Reactivate or add an expert to continue…'
                : loading
                ? 'Queue a follow-up, or steer the advisors replying now…'
                : participants.length > 1
                ? 'Message everyone, or @ an advisor directly…'
                : commandsAvailable
                ? `Message ${conversationTitle}, or / for commands…`
                : `Message ${conversationTitle}…`}
              rows={1}
              disabled={participants.length === 0}
              aria-label={`Message ${conversationTitle}`}
              aria-autocomplete="list"
              aria-expanded={showCommands || (!!mentionDraft && mentionSuggestions.length > 0)}
              aria-controls={showCommands ? 'chat-command-suggestions' : mentionDraft ? 'chat-mention-suggestions' : undefined}
              aria-activedescendant={showCommands
                ? `chat-command-option-${activeCommandIndex}`
                : mentionDraft && mentionSuggestions[activeMentionIndex]
                ? `chat-mention-option-${mentionSuggestions[activeMentionIndex].id}`
                : undefined}
              onKeyDown={onKeyDown}
            />
          </div>
          {loading && canSteer && (
            <button
              type="button"
              className="chats-screen__send chats-screen__send--secondary"
              onClick={onSteer}
              disabled={!canSubmit}
              aria-label="Steer the advisors replying now"
              title="Steer: interrupt the advisors still replying and send this to them now (⌘/Ctrl + Enter)"
            >
              <Navigation size={15} />
            </button>
          )}
          {loading && (
            <button
              type="button"
              className="chats-screen__send chats-screen__send--secondary"
              onClick={onSend}
              disabled={!canSubmit}
              aria-label="Queue message"
              title="Queue: send this when the current replies finish (Enter)"
            >
              <ListPlus size={16} />
            </button>
          )}
          <button
            type="button"
            className={`chats-screen__send ${loading ? 'chats-screen__send--stop' : ''}`}
            onClick={loading ? onStop : onSend}
            disabled={!loading && !canSubmit}
            aria-label={loading ? 'Stop response' : 'Send message'}
            title={loading ? 'Stop response' : 'Send message'}
          >
            {loading ? <Square size={15} fill="currentColor" /> : <ArrowUp size={19} />}
          </button>
        </div>
      </div>
      {attachmentError && <div className="chats-screen__attachment-error" role="alert">{attachmentError}</div>}
      <p>
        <button
          type="button"
          className={`chats-screen__verbose-toggle ${verboseStreaming ? 'chats-screen__verbose-toggle--active' : ''}`}
          onClick={onToggleVerbose}
          aria-pressed={verboseStreaming}
          title="Show live reasoning and tool activity while responses generate"
        >
          <BrainCircuit size={13} /> Verbose {verboseStreaming ? 'on' : 'off'}
        </button>
        <span>·</span>
        {participants.length > 1 && <><b>@mention for a direct reply</b><span>·</span></>}
        <b>Attach, paste, or drop files</b><span>·</span>
        {loading
          ? <>Enter to queue <span>·</span> {canSteer ? <>⌘/Ctrl + Enter to steer <span>·</span> </> : null}</>
          : <>Enter to send <span>·</span> </>}
        Shift + Enter for a new line
      </p>
    </footer>
  )
}
