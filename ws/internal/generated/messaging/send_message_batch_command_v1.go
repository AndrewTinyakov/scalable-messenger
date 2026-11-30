package messaging

type SendMessageBatchCommandV1 struct {
	Version     int                 `json:"version" binding:"required"`
	ChatId      string              `json:"chatId,omitempty"`
	RecipientId string              `json:"recipientId,omitempty"`
	SenderId    string              `json:"senderId" binding:"required"`
	SentAt      string              `json:"sentAt" binding:"required"`
	Items       []SendCommandItemV1 `json:"items" binding:"required"`
}
