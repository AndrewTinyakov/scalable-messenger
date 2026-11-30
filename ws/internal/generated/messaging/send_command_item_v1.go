package messaging

type SendCommandItemV1 struct {
	RequestId            string `json:"requestId" binding:"required"`
	Body                 string `json:"body" binding:"required"`
	ReplyToMessageId     string `json:"replyToMessageId,omitempty"`
	ForwardFromChatId    string `json:"forwardFromChatId,omitempty"`
	ForwardFromMessageId string `json:"forwardFromMessageId,omitempty"`
}
