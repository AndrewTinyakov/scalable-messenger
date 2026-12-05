# Messenger terms

- **User** is an account identified by a user ID and username, authenticated with a password. The messenger has no separate profile.
- **Session** is a user's authenticated access from one device until expiry or revocation. One user can have several sessions.

- **Chat** is an ordered durable history shared by members. Chats are direct or group.
- **Direct draft** is a local recipient selection. The first accepted send creates the direct chat and first message together.
- **Chat created** makes a committed chat visible through each member's user room.
- **Room** is a live recipient set, separate from chat history. User rooms contain a user's devices; group rooms contain group members' devices.
- **Send request** is a user's intent identified by a request ID retained across retries.
- **Send lane** is one browser messenger's unresolved send requests for one conversation, in creation order. A direct draft and the direct chat it creates share a lane. The messenger dispatches a request only after every earlier request in its lane is saved or rejected, except that the requests waiting behind one another can travel together in a send envelope. Removing a chat discards the requests addressed to it. Lanes of different chats progress independently, except that requests stored by builds without lanes are sent one at a time in stored order, holding every later request; separate tabs keep separate lanes.
- **Send queue** is one browser messenger's set of send requests, stored on the device under its own key and dispatched only by the tab that owns it. When that tab closes or reloads, another messenger takes the queue over under its original request IDs and lane order.
- **Removal check** pauses a chat's send lanes after an unconfirmed member removal and keeps its requests until a primary read confirms the removal. If the account is still a member, the lanes resume and the chat's stream and latest subscriptions are renewed.
- **Send envelope** carries consecutive requests of one send lane, up to 16 on the wire and at most eight from the browser, to one conversation, in lane order, in one WebSocket frame and one RabbitMQ command. The processor commits its accepted items in one transaction with consecutive chat sequences in item order. Every item keeps its own request ID, validation, duplicate check, queued report and saved or rejected result, so one rejection never consumes a sequence or hides a neighbour. An envelope exists only on a connection whose gateway selected the send envelope capability at the handshake. Other connections send the same requests one at a time.
- **Queued** means RabbitMQ confirmed responsibility for processing the request. It can still be rejected.
- **Saved** means the message committed to SQL history.
- **Rejected** is a recorded terminal result without a saved message.
- **Applied** means one device incorporated a message and acknowledged it.
- **Received message** releases a pending live frame without advancing SQL recovery.
- **Dismissed** advances recovery to an explicitly chosen sequence without claiming the skipped messages were applied.
- **Recovery baseline** is the highest sequence applied or dismissed by a device.
- **Chat sequence** numbers every shared event in one chat: saved messages, edits, deletions for everyone, shared clears, shared pins and membership changes. It is monotonic. Message sequences are chat sequences, so history has gaps where other events took numbers or messages were deleted. A device that sees a number more than one above its last one has missed an event. SQL recovery uses it; Redis replay uses the separate room, epoch, and Stream ID cursor.
- **History coverage** is an authoritative snapshot's examined sequence interval. A device can apply its returned rows and certified absences without treating those absences as human reads.
- **Read through** is an account's declaration that the messages up to a chat sequence have been read. It is shared across devices and does not prove that each message crossed a viewport.
- **First read time** is the server acceptance time when an account first advanced through a message. Timestamp details are available for seven days after that message was created.
- **Active connection** is a connection whose client is currently visible and receiving input. A hidden, unfocused or inactive client is idle.
- **Online** means at least one of a user's connections is active, on any device.
- **Last seen** is the most recent time a user was online. Viewers see either the exact time or a coarse bucket, depending on presence visibility.
- **Presence visibility** is the level at which one account may observe another's presence: full, coarse or none. It is decided per viewer and subject, independently of any particular chat.
- **Presence watch** is a connection's bounded set of user IDs whose presence transitions it receives.
- **Group online count** is the number of a small group's members, visible to the viewer, who are online. Large groups show only their member count.
- **Message version** orders changes to one message while its original chat sequence stays the same.
- **Mutation sequence** is the chat sequence of a chat's latest shared edit, deletion or clear. Changes are retained above the mutation floor.
- **Member sequence** numbers one account's private changes in one chat: personal deletion and clear, hiding the chat, personal pins, mute, the unread mark and its own read-through. Other members never see it.
- **Visibility sequence** is the member sequence of an account's latest personal deletion, clear or hide in one chat. History pages are fenced by it, not by every private change.
- **Account sequence** numbers an account's changes that belong to no single chat: being added to or removed from a chat and chat pin order.
- **Chat state** is one authorized snapshot of a chat's sequences, cutoffs and read positions. Devices compare it with what they hold and fetch only what moved.
- **Personal deletion** hides content for one account across its devices, using a prefix cutoff and merged sequence exclusions. Membership remains an authorization fact.
- **Clear history** removes the accepted prefix at the operation's server snapshot and keeps the chat active. Later accepted messages survive.
- **Hidden chat** has a personal history cutoff and a hidden sidebar entry. A later saved message above the hide cutoff makes it visible again.
- **Purge** permanently removes globally deleted message rows in bounded transactions after immediate visibility denial. Acceptance and physical completion are separate states.
- **Reply** refers to another message in the same chat. Its quote shows a viewer-authorized current preview, or an unavailable target when that message is missing or hidden.
- **Chat deletion** with everyone scope closes the chat identity for all members and schedules permanent history purge. A later direct conversation uses a new chat. Self scope hides the existing chat for one account.
- **Recovery hint** contains durable identifiers and cursors without message or quote text. Redis retains hints; full live message frames are ephemeral.

- **Last message summary** is the latest viewer-visible message among a chat's newest 256 stored candidates, with its identity, sequence, sender ID and current username, creation time, and a preview of at most 160 Unicode characters. A null summary means no candidate in that window is visible; older visible history can still exist. Summary reads do not advance human reads or device recovery.
- **Window unread count** counts visible messages by other authors above the account's read-through in the newest 256 stored candidates. A saturated window makes the count a lower bound, including when that bound is zero; it does not measure a sequence difference.
- **Chat activity** is the time of the most recent accepted send in a chat. Empty chats use the viewer's membership join time when ordered in the directory.
- **Latest subscription** is a connection's conflated subscription to a channel's newest compact value, such as a group's newest message preview. While its channel is busy it delivers at most one value per window; a value published after a quiet window is eligible at once, subject to the connection's one frame per tick and frame size limit. Each delivery reports how many values it skipped. It never proves application or human reading. Presence is observed through the presence watch.
- **Latest channel** is a room's compact companion, published with the room's live event and cursor. It carries the newest value, a stale marker, or a revocation or closure that applies in room order.
- **Stale marker** is a bodyless latest publication saying that earlier values may no longer describe the channel, as after an edit, a deletion for everyone or a shared clear. A subscription that missed one, or that resumes after a feed gap, receives a stale item without a value, and the client repairs the row from the summary API. It never counts as a skipped value.
- **Skipped values** are value publications a latest subscription did not deliver because a newer value or a stale item replaced them. A feed gap can hide more than the count reports. Skipped values turn a chat row's unread count into an estimate until the exact row is fetched.
- **Preview fence** is a device's knowledge of a personal deletion, clear or personal history change in one chat. Previews at or below it are never applied locally.
- **Lingering stream** is a group stream subscription kept briefly after the chat closes, so returning to it reuses the subscription.

- **Pinned chat** is an account's ordered sidebar shortcut, at most ten per account. Pinned chats lead the first directory page; activity keysets cover only unpinned chats. Hiding a chat for yourself unpins it.
- **Mute** silences an account's alerts for one chat until a time or forever. An expired mute reads as unmuted without cleanup.
- **Unread mark** is an account's reminder to return to a chat. It is separate from read progress and clears when the account opens the chat.
- **Pinned message** is a message shown at the top of a chat for everyone or, in direct chats only, for one participant. Each scope keeps at most 200 pins. Pins follow the viewer's history visibility and disappear when the message row is removed.
- **Forward** saves a new message whose body is copied from a source message visible to the sender at processing time, crediting the source's original author. Forwarded messages cannot be edited.
- **Personal chat event** is a bodyless hint in the account's user room that carries a member sequence. It covers pin, mute and unread-mark changes. Devices refetch the chat summary.

State the actual guarantee instead of calling a message "delivered". Request IDs identify retries, message IDs identify saved messages, and event IDs identify publications.
