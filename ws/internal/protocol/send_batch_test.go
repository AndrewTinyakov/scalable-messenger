package protocol

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

const (
	batchChat  = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	batchPeer  = "01ARZ3NDEKTSV4RRFFQ69G5FAY"
	batchFirst = "01ARZ3NDEKTSV4RRFFQ69G5FB1"
)

func batchItem(index int) string {
	return fmt.Sprintf(`{"requestId":"01ARZ3NDEKTSV4RRFFQ69G5F%02d","body":"item %d"}`, index, index)
}

func batchItems(count int) string {
	items := make([]string, count)
	for index := range items {
		items[index] = batchItem(index + 10)
	}
	return strings.Join(items, ",")
}

func TestSharedSendBatchFixtureDecodesWithItemIdentity(t *testing.T) {
	payload, err := os.ReadFile("../../../contracts/fixtures/valid/socket-send-batch.json")
	if err != nil {
		t.Fatal(err)
	}
	frame, err := DecodeFrame(payload)
	if err != nil {
		t.Fatal(err)
	}
	ids := frame.RequestIDs()
	if frame.Type != FrameSendBatch || len(ids) != 2 || ids[0] != "01ARZ3NDEKTSV4RRFFQ69G5FB1" || ids[1] != "01ARZ3NDEKTSV4RRFFQ69G5FB2" || frame.Items[1].ReplyToMessageID == "" {
		t.Fatalf("frame=%+v ids=%v", frame, ids)
	}
}

func TestSharedInvalidSendBatchFixturesAreRejected(t *testing.T) {
	for _, name := range []string{"send-batch-empty-items", "send-batch-item-unknown-field"} {
		payload, err := os.ReadFile("../../../contracts/fixtures/invalid/" + name + ".json")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := DecodeFrame(payload); err == nil {
			t.Fatalf("%s decoded", name)
		}
	}
}

func TestSendBatchRoundTripsToTheQueueEnvelope(t *testing.T) {
	frame, err := DecodeFrame([]byte(`{"type":"send_batch","version":1,"recipientId":"` + batchPeer + `","items":[` + batchItems(2) + `]}`))
	if err != nil {
		t.Fatal(err)
	}
	command := SendBatchCommand{Version: 1, RecipientID: frame.RecipientID, SenderID: batchChat, SentAt: "2026-09-26T09:00:00Z", Items: frame.Items}
	encoded, err := json.Marshal(command.Wire())
	if err != nil {
		t.Fatal(err)
	}
	want := `{"version":1,"recipientId":"` + batchPeer + `","senderId":"` + batchChat + `","sentAt":"2026-09-26T09:00:00Z","items":[` +
		`{"requestId":"01ARZ3NDEKTSV4RRFFQ69G5F10","body":"item 10"},{"requestId":"01ARZ3NDEKTSV4RRFFQ69G5F11","body":"item 11"}]}`
	if string(encoded) != want {
		t.Fatalf("envelope=%s", encoded)
	}
}

func TestSendBatchValidationIsPerItemAndBounded(t *testing.T) {
	target := `"chatId":"` + batchChat + `"`
	cases := map[string]string{
		"no items":                `{"type":"send_batch","version":1,` + target + `,"items":[]}`,
		"too many items":          `{"type":"send_batch","version":1,` + target + `,"items":[` + batchItems(MaxSendBatchItems+1) + `]}`,
		"no target":               `{"type":"send_batch","version":1,"items":[` + batchItem(10) + `]}`,
		"both targets":            `{"type":"send_batch","version":1,` + target + `,"recipientId":"` + batchPeer + `","items":[` + batchItem(10) + `]}`,
		"empty body":              `{"type":"send_batch","version":1,` + target + `,"items":[{"requestId":"` + batchFirst + `","body":""}]}`,
		"oversized body":          `{"type":"send_batch","version":1,` + target + `,"items":[{"requestId":"` + batchFirst + `","body":"` + strings.Repeat("x", 4001) + `"}]}`,
		"malformed request":       `{"type":"send_batch","version":1,` + target + `,"items":[{"requestId":"nope","body":"x"}]}`,
		"reply in a draft":        `{"type":"send_batch","version":1,"recipientId":"` + batchPeer + `","items":[{"requestId":"` + batchFirst + `","body":"x","replyToMessageId":"` + batchChat + `"}]}`,
		"forward in a draft":      `{"type":"send_batch","version":1,"recipientId":"` + batchPeer + `","items":[{"requestId":"` + batchFirst + `","body":"x","forwardFromChatId":"` + batchChat + `","forwardFromMessageId":"` + batchChat + `"}]}`,
		"reply and forward":       `{"type":"send_batch","version":1,` + target + `,"items":[{"requestId":"` + batchFirst + `","body":"x","replyToMessageId":"` + batchChat + `","forwardFromChatId":"` + batchChat + `","forwardFromMessageId":"` + batchChat + `"}]}`,
		"half forward":            `{"type":"send_batch","version":1,` + target + `,"items":[{"requestId":"` + batchFirst + `","body":"x","forwardFromChatId":"` + batchChat + `"}]}`,
		"top level request":       `{"type":"send_batch","version":1,` + target + `,"requestId":"` + batchFirst + `","items":[` + batchItem(10) + `]}`,
		"top level body":          `{"type":"send_batch","version":1,` + target + `,"body":"x","items":[` + batchItem(10) + `]}`,
		"unknown item field":      `{"type":"send_batch","version":1,` + target + `,"items":[{"requestId":"` + batchFirst + `","body":"x","chatId":"` + batchChat + `"}]}`,
		"items on another frame":  `{"type":"send","version":1,` + target + `,"requestId":"` + batchFirst + `","body":"x","items":[` + batchItem(10) + `]}`,
		"unsupported frame major": `{"type":"send_batch","version":2,` + target + `,"items":[` + batchItem(10) + `]}`,
	}
	for name, payload := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := DecodeFrame([]byte(payload)); err == nil {
				t.Fatal("invalid envelope decoded")
			}
		})
	}
	full := `{"type":"send_batch","version":1,` + target + `,"items":[` + batchItems(MaxSendBatchItems) + `]}`
	frame, err := DecodeFrame([]byte(full))
	if err != nil || len(frame.Items) != MaxSendBatchItems {
		t.Fatalf("full envelope: %v, %d items", err, len(frame.Items))
	}
}

func TestWhitespaceOnlyItemsPassStructuralValidationForPerItemRejection(t *testing.T) {
	frame, err := DecodeFrame([]byte(`{"type":"send_batch","version":1,"chatId":"` + batchChat + `","items":[{"requestId":"` + batchFirst + `","body":"first"},{"requestId":"01ARZ3NDEKTSV4RRFFQ69G5FB2","body":"   "},{"requestId":"01ARZ3NDEKTSV4RRFFQ69G5FB3","body":"third"}]}`))
	if err != nil || len(frame.Items) != 3 {
		t.Fatalf("whitespace-only item blocked its neighbours: %v", err)
	}
}

func TestRepeatedRequestIDsReachSQLDeduplication(t *testing.T) {
	frame, err := DecodeFrame([]byte(`{"type":"send_batch","version":1,"chatId":"` + batchChat + `","items":[` + batchItem(10) + `,` + batchItem(10) + `]}`))
	if err != nil || len(frame.Items) != 2 {
		t.Fatalf("repeated request ID blocked the envelope: %v", err)
	}
}
