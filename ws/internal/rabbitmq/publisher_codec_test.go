package rabbitmq

import (
	"strings"
	"testing"

	"messenger/ws/internal/messagecodec"
	"messenger/ws/internal/protocol"
)

func TestEnvelopeWithEscapeHeavyBodiesStaysWithinThePublicationLimit(t *testing.T) {
	items := make([]protocol.SendItem, 8)
	for index := range items {
		items[index] = protocol.SendItem{RequestID: "01ARZ3NDEKTSV4RRFFQ69G5FB1", Body: strings.Repeat("<&>", 1300)}
	}
	command := protocol.SendBatchCommand{Version: 1, ChatID: "01ARZ3NDEKTSV4RRFFQ69G5FAV", SenderID: "01ARZ3NDEKTSV4RRFFQ69G5FAX", SentAt: "2026-09-26T09:00:00Z", Items: items}
	body, err := messagecodec.Encode(command.Wire())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "\\u003c") || len(body) > maxPublishBodyBytes {
		t.Fatalf("encoded %d bytes with HTML escapes=%v", len(body), strings.Contains(string(body), "\\u003c"))
	}
}
