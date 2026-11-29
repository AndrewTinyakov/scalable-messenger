package messaging

type WireShape struct {
	Required []string
	Optional []string
}

var FrameShapes = map[FrameType]WireShape{
	"send":               {Required: []string{"type", "version", "requestId", "body"}, Optional: []string{"chatId", "recipientId", "replyToMessageId", "forwardFromChatId", "forwardFromMessageId"}},
	"subscribe":          {Required: []string{"type", "version", "chatId", "kind"}, Optional: []string{"epoch", "streamId", "lastAppliedSequence"}},
	"subscribe_many":     {Required: []string{"type", "version", "subscriptions"}, Optional: []string{}},
	"unsubscribe":        {Required: []string{"type", "version", "chatId"}, Optional: []string{}},
	"applied":            {Required: []string{"type", "version", "chatId", "sequence"}, Optional: []string{"epoch", "streamId"}},
	"dismissed":          {Required: []string{"type", "version", "chatId", "sequence"}, Optional: []string{}},
	"received_message":   {Required: []string{"type", "version", "chatId", "sequence"}, Optional: []string{}},
	"watch_presence":     {Required: []string{"type", "version"}, Optional: []string{"reset", "add", "remove"}},
	"activity":           {Required: []string{"type", "version", "active", "visible"}, Optional: []string{}},
	"watch_online_count": {Required: []string{"type", "version"}, Optional: []string{"chatId"}},
	"watch_sidebar":      {Required: []string{"type", "version", "chatIds"}, Optional: []string{}},
	"watch":              {Required: []string{"type", "version", "mode", "channels"}, Optional: []string{"window"}},
}

var RoomShapes = map[EventType]WireShape{
	"chat_created":             {Required: []string{"type", "version", "eventId", "room", "chatId", "userSeq"}, Optional: []string{"requestId"}},
	"member_removed":           {Required: []string{"type", "version", "eventId", "room", "chatId", "memberId"}, Optional: []string{"seq", "userSeq"}},
	"session_revoked":          {Required: []string{"type", "version", "eventId", "room", "sessionId"}, Optional: []string{}},
	"message_saved":            {Required: []string{"type", "version", "eventId", "room", "chatId", "requestId", "messageId", "sequence", "senderId", "body", "createdAt"}, Optional: []string{"messageVersion", "replyToMessageId", "replySenderId", "replyBody", "replyDeleted", "replyVersion", "forwardedFromUserId"}},
	"send_rejected":            {Required: []string{"type", "version", "eventId", "room", "requestId", "reason"}, Optional: []string{"chatId", "recipientId"}},
	"membership_changed":       {Required: []string{"type", "version", "eventId", "room", "chatId", "seq"}, Optional: []string{}},
	"message_changed":          {Required: []string{"type", "version", "eventId", "room", "chatId", "messageId", "sequence", "senderId", "body", "createdAt", "messageVersion", "seq"}, Optional: []string{"editedAt", "deletedAt", "replyToMessageId", "replySenderId", "replyBody", "replyDeleted", "replyVersion"}},
	"chat_deleted":             {Required: []string{"type", "version", "eventId", "room", "chatId", "seq"}, Optional: []string{}},
	"reads_changed":            {Required: []string{"type", "version", "eventId", "room", "chatId"}, Optional: []string{"memberSeq"}},
	"chat_preferences_changed": {Required: []string{"type", "version", "eventId", "room", "chatId"}, Optional: []string{"memberSeq", "userSeq"}},
	"pins_changed":             {Required: []string{"type", "version", "eventId", "room", "chatId"}, Optional: []string{"seq", "memberSeq"}},
	"history_changed":          {Required: []string{"type", "version", "eventId", "room", "chatId", "sequence"}, Optional: []string{"seq", "memberSeq"}},
	"sidebar_activity":         {Required: []string{"type", "version", "chatId", "sequence"}, Optional: []string{"messageId", "senderId", "senderUsername", "createdAt", "preview"}},
}
