import { Check, CheckCheck, CircleAlert, Clock3, Pin } from 'lucide-react'
import { memo, useRef, useState, type ReactNode } from 'react'
import { colorIndex } from '../../shared/lib/color'
import { formatMessageTime } from '../../shared/lib/time'
import { Avatar } from '../../shared/ui/Avatar'
import type { MenuPoint } from '../../shared/ui/Menu'
import type { Message, PendingSend } from './model'

interface Props {
  message?: Message
  send?: PendingSend
  mine: boolean
  sender: string
  group: boolean
  connected: boolean
  onRetry: (requestId: string) => void
  read?: boolean
  onActions?: (message: Message, anchor: HTMLElement, keyboard: boolean, point?: MenuPoint) => void
  onReply?: (message: Message) => void
  onQuote?: (messageId: string, keyboard: boolean) => void
  quoteSender?: string
  quoteText?: string
  quoteLoading?: boolean
  forwardedFrom?: string
  pinned?: boolean
  highlighted?: boolean
  runStart?: boolean
  runEnd?: boolean
  selectionMode?: boolean
  selected?: boolean
  entering?: boolean
  aside?: ReactNode
}

const EMOJI_ONLY =
  /^(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|\p{Emoji_Modifier})*\s*){1,3}$/u

function SendStateIcon({ state, read }: { state: PendingSend['status']; read?: boolean }) {
  if (state === 'rejected' || state === 'retryable') return <CircleAlert size={14} />
  if (state === 'saved') return read ? <CheckCheck size={16} /> : <Check size={16} />
  return <Clock3 size={13} />
}

export const MessageItem = memo(function MessageItem({
  message,
  send,
  mine,
  sender,
  group,
  connected,
  onRetry,
  read,
  onActions,
  onReply,
  onQuote,
  quoteSender,
  quoteText,
  quoteLoading,
  forwardedFrom,
  pinned = false,
  highlighted,
  runStart = true,
  runEnd = true,
  selectionMode = false,
  selected = false,
  entering = false,
  aside,
}: Props) {
  const [animating, setAnimating] = useState(entering)
  const bubbleRef = useRef<HTMLDivElement>(null)
  const pointer = useRef({ x: 0, y: 0, moved: false, touch: false })
  const state = send?.status || (mine ? 'saved' : undefined)
  const timestamp = useRef(send?.createdAt ?? message?.createdAt ?? '')
  const statusLabel =
    state === 'saved'
      ? read
        ? 'Read by another member'
        : 'Sent'
      : state === 'rejected' || state === 'retryable'
        ? 'Not sent'
        : 'Pending'
  const deleted = Boolean(message?.deletedAt)
  const senderId = message?.senderId ?? sender
  const text = message ? (deleted ? 'Message deleted' : message.body) : (send?.body ?? '')
  const forwarded = !deleted && Boolean(message?.forwardedFromUserId ?? send?.forwardedFromUserId)
  const emojiOnly =
    !deleted && !forwarded && !message?.replyToMessageId && EMOJI_ONLY.test(text.trim())
  const unavailableQuote = Boolean(
    message?.replyToMessageId &&
    (message.replyDeleted || message.replySenderId == null || message.replyBody == null),
  )
  function onBubble(target: EventTarget) {
    return Boolean(bubbleRef.current?.contains(target as Node))
  }
  function openActions(keyboard: boolean, point?: MenuPoint) {
    if (message && !deleted && !selectionMode && bubbleRef.current)
      onActions?.(message, bubbleRef.current, keyboard, point)
  }
  return (
    <div
      className={`message-row ${mine ? 'mine' : ''} ${highlighted ? 'message-revealed' : ''} ${runStart ? 'run-start' : 'run-continued'} ${runEnd ? 'run-end' : ''} ${selected ? 'message-selected' : ''} ${animating ? 'message-enter' : ''}`}
      onAnimationEnd={(event) => {
        if (event.animationName === 'bubble-in') setAnimating(false)
      }}
      data-message-id={message?.id}
      data-message-sequence={message?.sequence}
      tabIndex={message && !deleted ? 0 : -1}
      role={selectionMode && message && !deleted ? 'checkbox' : undefined}
      aria-checked={selectionMode && message && !deleted ? selected : undefined}
      aria-label={message && !deleted ? `Message from ${sender}` : undefined}
      aria-haspopup={!selectionMode && onActions && !deleted ? 'menu' : undefined}
      onPointerDown={(event) => {
        if (event.button === 0)
          pointer.current = {
            x: event.clientX,
            y: event.clientY,
            moved: false,
            touch: event.pointerType === 'touch',
          }
      }}
      onPointerMove={(event) => {
        if (
          event.buttons &&
          Math.hypot(event.clientX - pointer.current.x, event.clientY - pointer.current.y) > 5
        )
          pointer.current.moved = true
      }}
      onClick={(event) => {
        if (!pointer.current.touch || pointer.current.moved || !onBubble(event.target)) return
        if ((event.target as HTMLElement).closest('button, a')) return
        openActions(false)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        if (!message || deleted || !onBubble(event.target)) return
        openActions(false, { x: event.clientX, y: event.clientY })
      }}
      onDoubleClick={(event) => {
        if (selectionMode || !message || deleted || !onBubble(event.target)) return
        if (pointer.current.moved || (event.target as HTMLElement).closest('button, a')) return
        onReply?.(message)
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || selectionMode) return
        if (
          ['Enter', ' ', 'ContextMenu'].includes(event.key) ||
          (event.key === 'F10' && event.shiftKey)
        ) {
          event.preventDefault()
          openActions(true)
        }
      }}
    >
      {selectionMode && message && !deleted && (
        <span className="message-selection-mark" aria-hidden="true">
          {selected && <Check size={14} strokeWidth={3} />}
        </span>
      )}
      {!mine && (
        <span className={`message-avatar ${runEnd ? '' : 'avatar-spacer'}`}>
          {runEnd && <Avatar seed={senderId} name={sender} size={36} />}
        </span>
      )}
      <div className="message-stack">
        <div
          ref={bubbleRef}
          className={`message-bubble ${deleted ? 'message-deleted' : ''} ${emojiOnly ? 'emoji-only' : ''} ${send?.status === 'rejected' || send?.status === 'retryable' ? 'rejected' : ''}`}
        >
          {group && !mine && runStart && (
            <span className={`message-sender peer-tone-${colorIndex(senderId)}`}>{sender}</span>
          )}
          {forwarded && (
            <span
              className={`message-forwarded peer-tone-${colorIndex(message?.forwardedFromUserId ?? send?.forwardedFromUserId ?? '')}`}
            >
              Forwarded from <strong>{forwardedFrom ?? 'Member'}</strong>
            </span>
          )}
          {send && !message && send.replyToMessageId && (
            <button
              className={`message-quote peer-tone-${colorIndex(quoteSender ?? '')}`}
              disabled
              aria-label={`Replying to ${quoteSender ?? 'Member'}`}
            >
              <strong>{quoteSender ?? 'Member'}</strong>
              <span>{quoteText ?? 'Original message'}</span>
            </button>
          )}
          {message?.replyToMessageId && !deleted && (
            <button
              className={`message-quote peer-tone-${colorIndex(message.replySenderId ?? '')}`}
              disabled={quoteLoading || unavailableQuote}
              onClick={(event) => onQuote?.(message.replyToMessageId!, event.detail === 0)}
              aria-label={`Show original message from ${quoteSender ?? 'Member'}`}
            >
              <strong>{quoteLoading ? 'Finding original…' : (quoteSender ?? 'Member')}</strong>
              <span>{unavailableQuote ? 'Original message unavailable' : message.replyBody}</span>
            </button>
          )}
          <span className="message-text">{text}</span>
          <span className="message-meta">
            {pinned && !deleted && (
              <span className="message-pinned" role="img" aria-label="Pinned" title="Pinned">
                <Pin size={12} />
              </span>
            )}
            {message?.editedAt && !deleted && <span>edited</span>}
            <time dateTime={timestamp.current} title={new Date(timestamp.current).toLocaleString()}>
              {formatMessageTime(timestamp.current)}
            </time>
            {state && (
              <span
                className={`send-state ${state} ${read ? 'read' : ''}`}
                role="img"
                aria-label={statusLabel}
                title={statusLabel}
              >
                <SendStateIcon state={state} read={read} />
              </span>
            )}
          </span>
        </div>
        {send?.status === 'rejected' && (
          <div className="rejection-reason">
            {send.reason || 'This message could not be saved.'}
          </div>
        )}
        {send?.status === 'retryable' && (
          <div className="retry-wrap">
            <span>{send.reason}</span>
            <button
              className="retry-send"
              type="button"
              onClick={() => onRetry(send.requestId)}
              disabled={!connected}
            >
              Try again
            </button>
          </div>
        )}
        {send?.status === 'queued' && send.overdue && (
          <div className="retry-wrap overdue">
            <span>Not saved yet.</span>
            <button
              className="retry-send"
              type="button"
              onClick={() => onRetry(send.requestId)}
              disabled={!connected}
            >
              Send again
            </button>
          </div>
        )}
      </div>
      {aside}
    </div>
  )
})
