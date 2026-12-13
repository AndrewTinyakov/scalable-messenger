package com.andrewtinyakov.messenger.infrastructure.outbox

import com.andrewtinyakov.messenger.generated.messaging.event.ChatCreatedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.ChatDeletedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.ChatPreferencesChangedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.HistoryChangedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.MemberRemovedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.MembershipChangedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.PinsChangedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.ReadsChangedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.SavedMessageReferenceV1
import com.andrewtinyakov.messenger.generated.messaging.event.SendRejectedEventV1
import com.andrewtinyakov.messenger.generated.messaging.event.SessionRevokedEventV1
import com.andrewtinyakov.messenger.infrastructure.redis.RoomAddress
import tools.jackson.databind.ObjectMapper

fun ChatCreatedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId)

fun ChatDeletedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId, seq, terminal = true)

fun ChatPreferencesChangedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId)

fun HistoryChangedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId, seq ?: sequence)

fun MemberRemovedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId, seq)

fun MembershipChangedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId, seq)

fun PinsChangedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId, seq)

fun ReadsChangedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId)

fun SavedMessageReferenceV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId, sequence)

fun SendRejectedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper, chatId)

fun SessionRevokedEventV1.toOutboxMessage(
    mapper: ObjectMapper,
) = outboxMessage(eventId, room, this, mapper)

private fun outboxMessage(
    eventId: String,
    room: String,
    event: Any,
    mapper: ObjectMapper,
    chatId: String? = null,
    sequence: String? = null,
    terminal: Boolean = false,
): OutboxMessage {
    val order = if (RoomAddress.isGroup(room)) {
        if (event is ReadsChangedEventV1) {
            UNORDERED_GROUP_HINT
        } else {
            val first = Math.multiplyExact(requireNotNull(sequence).toLong(), 2L)
            if (terminal) {
                first + 1
            } else {
                first
            }
        }
    } else {
        null
    }
    return OutboxMessage(
        id = EventId(eventId),
        room = room,
        payload = mapper.writeValueAsString(event),
        groupPublicationOrder = order,
        bucket = OutboxBuckets.forRoom(room, chatId),
    )
}
