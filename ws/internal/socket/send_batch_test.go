package socket

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/protocol"
)

const (
	batchChat     = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	batchRequestA = "01ARZ3NDEKTSV4RRFFQ69G5FB1"
	batchRequestB = "01ARZ3NDEKTSV4RRFFQ69G5FB2"
	batchRequestC = "01ARZ3NDEKTSV4RRFFQ69G5FB3"
)

type recordingBatches struct {
	mu       sync.Mutex
	batches  []protocol.SendBatchCommand
	singles  []protocol.SendCommand
	counts   []int
	failWith error
}

func (r *recordingBatches) Publish(_ context.Context, command protocol.SendCommand) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.singles = append(r.singles, command)
	return r.failWith
}

func (r *recordingBatches) PublishBatch(_ context.Context, command protocol.SendBatchCommand) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.failWith != nil {
		return r.failWith
	}
	r.batches = append(r.batches, command)
	return nil
}

func (r *recordingBatches) AllowSend(_ context.Context, _ string, count int) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.counts = append(r.counts, count)
	return true, nil
}

func (r *recordingBatches) published() ([]protocol.SendBatchCommand, []protocol.SendCommand, []int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]protocol.SendBatchCommand(nil), r.batches...), append([]protocol.SendCommand(nil), r.singles...), append([]int(nil), r.counts...)
}

func batchFrame() string {
	return `{"type":"send_batch","version":1,"chatId":"` + batchChat + `","items":[` +
		`{"requestId":"` + batchRequestA + `","body":"first"},` +
		`{"requestId":"` + batchRequestB + `","body":"second","replyToMessageId":"` + batchRequestC + `"},` +
		`{"requestId":"` + batchRequestC + `","body":"third"}]}`
}

func dialBatchSocket(t *testing.T, maxItems int, offered []string, publisher *recordingBatches) *websocket.Conn {
	t.Helper()
	sessionID := strings.Repeat("a", 64)
	server, secret := newSessionServer(t, &sessionRooms{}, func(context.Context, string) (grpcauth.Session, error) {
		return grpcauth.Session{UserID: sessionTestUser, DeviceID: "device", SessionID: sessionID}, nil
	})
	server.config.ConfirmTimeout = time.Second
	server.config.MaxFrameBytes = 32768
	server.config.SendBatchMaxItems = maxItems
	server.sendLimiter = publisher
	server.publisher = publisher
	httpServer := httptest.NewServer(http.HandlerFunc(server.upgrade))
	t.Cleanup(httpServer.Close)
	dialer := websocket.Dialer{Subprotocols: append(append([]string(nil), offered...), "messenger-ticket."+testWSToken(secret, sessionID))}
	socket, response, err := dialer.Dial("ws"+strings.TrimPrefix(httpServer.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatalf("dial WS: %v (response: %v)", err, response)
	}
	t.Cleanup(func() { _ = socket.Close() })
	return socket
}

func readFrames(t *testing.T, socket *websocket.Conn, count int) []string {
	t.Helper()
	var frames []string
	_ = socket.SetReadDeadline(time.Now().Add(2 * time.Second))
	for len(frames) < count {
		_, payload, err := socket.ReadMessage()
		if err != nil {
			t.Fatalf("read frame %d of %d: %v", len(frames)+1, count, err)
		}
		if strings.Contains(string(payload), `"type":"presence_config"`) {
			continue
		}
		frames = append(frames, string(payload))
	}
	return frames
}

func TestNegotiatedConnectionPublishesOneOrderedEnvelopeAndQueuesEachItem(t *testing.T) {
	publisher := &recordingBatches{}
	socket := dialBatchSocket(t, 16, []string{sendBatchSubprotocol, messengerSubprotocol}, publisher)
	if socket.Subprotocol() != sendBatchSubprotocol {
		t.Fatalf("negotiated subprotocol=%q", socket.Subprotocol())
	}
	if err := socket.WriteMessage(websocket.TextMessage, []byte(batchFrame())); err != nil {
		t.Fatal(err)
	}
	frames := readFrames(t, socket, 3)
	for index, requestID := range []string{batchRequestA, batchRequestB, batchRequestC} {
		want := `"requestId":"` + requestID + `"`
		if !strings.Contains(frames[index], `"type":"queued"`) || !strings.Contains(frames[index], want) || !strings.Contains(frames[index], `"chatId":"`+batchChat+`"`) {
			t.Fatalf("frame %d=%s, want queued %s", index, frames[index], requestID)
		}
	}
	batches, singles, counts := publisher.published()
	if len(batches) != 1 || len(singles) != 0 {
		t.Fatalf("batches=%d singles=%d", len(batches), len(singles))
	}
	envelope := batches[0]
	if envelope.ChatID != batchChat || envelope.SenderID != sessionTestUser || len(envelope.Items) != 3 || envelope.Items[1].ReplyToMessageID != batchRequestC {
		t.Fatalf("envelope=%+v", envelope)
	}
	for index, requestID := range []string{batchRequestA, batchRequestB, batchRequestC} {
		if envelope.Items[index].RequestID != requestID {
			t.Fatalf("item %d request=%s", index, envelope.Items[index].RequestID)
		}
	}
	if len(counts) != 1 || counts[0] != 3 {
		t.Fatalf("rate limit charged %v, want one charge for 3 items", counts)
	}
}

func TestUnnegotiatedConnectionRejectsEveryBatchItemWithoutPublishing(t *testing.T) {
	for name, offered := range map[string][]string{
		"client without capability": {messengerSubprotocol},
		"disabled gateway":          {sendBatchSubprotocol, messengerSubprotocol},
	} {
		t.Run(name, func(t *testing.T) {
			publisher := &recordingBatches{}
			maxItems := 16
			if name == "disabled gateway" {
				maxItems = 0
			}
			socket := dialBatchSocket(t, maxItems, offered, publisher)
			if socket.Subprotocol() != messengerSubprotocol {
				t.Fatalf("negotiated subprotocol=%q", socket.Subprotocol())
			}
			if err := socket.WriteMessage(websocket.TextMessage, []byte(batchFrame())); err != nil {
				t.Fatal(err)
			}
			frames := readFrames(t, socket, 3)
			for index, requestID := range []string{batchRequestA, batchRequestB, batchRequestC} {
				if !strings.Contains(frames[index], `"code":"INVALID_FRAME"`) || !strings.Contains(frames[index], requestID) {
					t.Fatalf("frame %d=%s", index, frames[index])
				}
			}
			if batches, singles, counts := publisher.published(); len(batches)+len(singles)+len(counts) != 0 {
				t.Fatalf("unnegotiated batch reached the publisher: %d/%d/%v", len(batches), len(singles), counts)
			}
		})
	}
}

func TestNegotiatedLimitBoundsEnvelopeSize(t *testing.T) {
	publisher := &recordingBatches{}
	socket := dialBatchSocket(t, 2, []string{sendBatchSubprotocol, messengerSubprotocol}, publisher)
	if err := socket.WriteMessage(websocket.TextMessage, []byte(batchFrame())); err != nil {
		t.Fatal(err)
	}
	frames := readFrames(t, socket, 3)
	for _, frame := range frames {
		if !strings.Contains(frame, `"code":"INVALID_FRAME"`) {
			t.Fatalf("oversized envelope answered with %s", frame)
		}
	}
	if batches, _, _ := publisher.published(); len(batches) != 0 {
		t.Fatal("oversized envelope reached the publisher")
	}
}

func TestPublishFailureFailsEveryItemInTheEnvelope(t *testing.T) {
	publisher := &recordingBatches{failWith: context.DeadlineExceeded}
	socket := dialBatchSocket(t, 16, []string{sendBatchSubprotocol, messengerSubprotocol}, publisher)
	if err := socket.WriteMessage(websocket.TextMessage, []byte(batchFrame())); err != nil {
		t.Fatal(err)
	}
	frames := readFrames(t, socket, 3)
	for index, requestID := range []string{batchRequestA, batchRequestB, batchRequestC} {
		if !strings.Contains(frames[index], `"type":"error"`) || !strings.Contains(frames[index], `"code":"PUBLISH_FAILED"`) || !strings.Contains(frames[index], requestID) {
			t.Fatalf("frame %d=%s", index, frames[index])
		}
	}
}
