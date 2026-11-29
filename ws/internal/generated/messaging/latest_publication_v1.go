package messaging

type LatestPublicationV1 struct {
	Data    *LatestChatActivityV1 `json:"data,omitempty"`
	Control *LatestControl        `json:"control,omitempty"`
	UserIds []string              `json:"userIds,omitempty"`
}
