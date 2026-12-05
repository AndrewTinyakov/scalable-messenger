package socket

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	dto "github.com/prometheus/client_model/go"

	"messenger/ws/internal/grpcauth"
	roomregistry "messenger/ws/internal/room"
)

func TestInboundRateChargesFramesAndBytes(t *testing.T) {
	start := time.Unix(0, 0)
	rate := newInboundRate(2, 1000, start)
	for i, step := range []struct {
		size int
		at   time.Duration
		wait time.Duration
	}{
		{size: 100, wait: 0},
		{size: 100, wait: 0},
		{size: 100, wait: 500 * time.Millisecond},
		{size: 100, at: 500 * time.Millisecond, wait: 500 * time.Millisecond},
		{size: 100, at: 2 * time.Second, wait: 0},
		{size: 1000, at: 2 * time.Second, wait: 100 * time.Millisecond},
		{size: 10, at: 10 * time.Second, wait: 0},
	} {
		if wait := rate.reserve(step.size, start.Add(step.at)); wait != step.wait {
			t.Fatalf("step %d: wait=%v, want %v", i, wait, step.wait)
		}
	}
}

func TestReaderPacesInlineFramesBeforeHandlingThem(t *testing.T) {
	const frames = 14
	sessionID := strings.Repeat("a", 64)
	joined := make(chan struct{}, 1)
	rooms := &sessionRooms{join: func(roomregistry.Recipient) { joined <- struct{}{} }}
	server, secret := newSessionServer(t, rooms, func(context.Context, string) (grpcauth.Session, error) {
		return grpcauth.Session{UserID: sessionTestUser, DeviceID: "device", SessionID: sessionID}, nil
	})
	server.config.InboundFrameRate = 10
	server.config.QueueItems = frames + 1
	server.config.MaxFrameBytes = 4096
	socket := dialSessionSocket(t, http.HandlerFunc(server.upgrade), testWSToken(secret, sessionID))
	<-joined
	started := time.Now()
	for range frames {
		if err := socket.WriteMessage(websocket.TextMessage, []byte(`{"type":"dismissed","version":1,"chatId":"`+sessionTestUser+`","sequence":"0"}`)); err != nil {
			t.Fatal(err)
		}
	}
	_ = socket.SetReadDeadline(time.Now().Add(3 * time.Second))
	for answered := 0; answered < frames; {
		_, payload, err := socket.ReadMessage()
		if err != nil {
			t.Fatalf("after %d answers: %v", answered, err)
		}
		if strings.Contains(string(payload), `"type":"error"`) {
			answered++
		}
	}
	if elapsed := time.Since(started); elapsed < 300*time.Millisecond {
		t.Fatalf("%d rejected acknowledgements beyond a burst of 10 were handled in %v", frames, elapsed)
	}
	var paced dto.Metric
	if err := server.metrics.InboundPaced.Write(&paced); err != nil {
		t.Fatal(err)
	}
	if got := paced.GetCounter().GetValue(); got != frames-10 {
		t.Fatalf("paced frames=%g, want %d", got, frames-10)
	}
}
