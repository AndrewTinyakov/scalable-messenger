package socket

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"messenger/ws/internal/config"
	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/presence"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/ticket"
)

type watchLimiterFunc func(context.Context, string) (bool, error)

func (f watchLimiterFunc) AllowPresenceWatch(ctx context.Context, userID string) (bool, error) {
	return f(ctx, userID)
}

type failingWatchers struct {
	serverTestDependencies
	err error
}

func (w failingWatchers) Watch(context.Context, presence.Watcher, []string, []string, bool) error {
	return w.err
}

func (w failingWatchers) WatchOnlineCount(context.Context, presence.Watcher, string) error {
	return w.err
}

func dialCommandErrorSocket(t *testing.T, offered []string) *websocket.Conn {
	t.Helper()
	sessionID := strings.Repeat("a", 64)
	server, secret := newSessionServer(t, &sessionRooms{}, func(context.Context, string) (grpcauth.Session, error) {
		return grpcauth.Session{UserID: sessionTestUser, DeviceID: "device", SessionID: sessionID}, nil
	})
	server.watchLimiter = watchLimiterFunc(func(context.Context, string) (bool, error) { return false, nil })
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

func assertFixtureWire(t *testing.T, name, wire string) {
	t.Helper()
	payload, err := os.ReadFile("../../../contracts/fixtures/valid/" + name + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture, actual any
	if err := json.Unmarshal(payload, &fixture); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(wire), &actual); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(fixture, actual) {
		t.Fatalf("shared fixture %s differs from gateway wire %s", payload, wire)
	}
}

func TestOfferedCommandErrorsNameTheFailedWatchWithoutBeingSelected(t *testing.T) {
	socket := dialCommandErrorSocket(t, []string{messengerSubprotocol, commandErrorsOffer})
	if socket.Subprotocol() != messengerSubprotocol {
		t.Fatalf("selected subprotocol=%q, want the offer to stay unselected", socket.Subprotocol())
	}
	for _, frame := range []string{
		`{"type":"watch_presence","version":1,"add":["` + raceChatID + `"]}`,
		`{"type":"watch_online_count","version":1,"chatId":"` + raceChatID + `"}`,
	} {
		if err := socket.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
	}
	frames := readFrames(t, socket, 2)
	want := []string{
		`{"type":"error","version":1,"code":"RATE_LIMITED","command":"watch_presence"}`,
		`{"type":"error","version":1,"code":"RATE_LIMITED","command":"watch_online_count"}`,
	}
	for index := range want {
		if frames[index] != want[index] {
			t.Fatalf("frame %d=%s, want %s", index, frames[index], want[index])
		}
	}
	assertFixtureWire(t, "socket-watch-presence-error", want[0])
}

func TestConnectionWithoutOfferKeepsLegacyErrorBytes(t *testing.T) {
	socket := dialCommandErrorSocket(t, []string{sendBatchSubprotocol, messengerSubprotocol})
	for _, frame := range []string{
		`{"type":"watch_presence","version":1,"add":["` + raceChatID + `"]}`,
		`{"type":"watch_online_count","version":1,"chatId":"` + raceChatID + `"}`,
	} {
		if err := socket.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
			t.Fatal(err)
		}
	}
	for index, frame := range readFrames(t, socket, 2) {
		if frame != `{"type":"error","version":1,"code":"RATE_LIMITED"}` {
			t.Fatalf("frame %d=%s, want the legacy shape", index, frame)
		}
	}
}

func TestCommandErrorsNameWatchFailuresAtEveryStage(t *testing.T) {
	expired := time.Now()
	stages := map[string]struct {
		code protocol.ErrorCode
		run  func(*Connection, protocol.Frame)
	}{
		"admission": {protocol.ErrorRateLimited, func(c *Connection, frame protocol.Frame) {
			c.mu.Lock()
			c.commandLoad[commandSubscription].maxItems = 0
			c.mu.Unlock()
			err := c.enqueueCommand(frame, 100)
			if !errors.Is(err, errCommandCapacity) {
				t.Fatalf("admission error=%v", err)
			}
			c.handleError(err, frame)
		}},
		"queue expiry": {protocol.ErrorDependencyUnavailable, func(c *Connection, frame protocol.Frame) {
			c.server.commands.pools[commandPresence].execute(c, queuedCommand{frame: frame, class: commandPresence, admitted: expired.Add(-time.Second), deadline: expired}, expired)
		}},
		"execution": {protocol.ErrorDependencyUnavailable, func(c *Connection, frame protocol.Frame) {
			c.server.commands.pools[commandPresence].execute(c, queuedCommand{frame: frame, class: commandPresence, admitted: time.Now(), deadline: time.Now().Add(time.Second)}, time.Now())
		}},
	}
	for stage, test := range stages {
		for _, frame := range []protocol.Frame{presenceFrame(raceChatID), onlineFrame(raceChatID), onlineFrame("")} {
			for _, offered := range []bool{true, false} {
				t.Run(stage+"/"+string(frame.Type)+"/"+map[bool]string{true: "offered", false: "legacy"}[offered], func(t *testing.T) {
					dependencies := testDependencies(&sessionRooms{})
					dependencies.Watchers = failingWatchers{err: status.Error(codes.DeadlineExceeded, "presence store")}
					server := newTestServer(t, config.Config{MaxGroupAuths: 1, QueueItems: 8, QueueBytes: 4096, APITimeout: time.Second}, dependencies)
					connection := newConnection(server, nil, ticket.Identity{UserID: sessionTestUser})
					connection.commandErrors = offered
					t.Cleanup(connection.Close)
					test.run(connection, frame)
					select {
					case output := <-connection.out:
						event := output.frame.Event()
						wantCommand := protocol.FrameType("")
						if offered {
							wantCommand = frame.Type
						}
						if event.Type != protocol.EventError || event.Code != test.code || event.RequestID != "" || event.Command != wantCommand {
							t.Fatalf("error frame=%s, want code %s command %q", output.frame.Payload(), test.code, wantCommand)
						}
					case <-time.After(time.Second):
						t.Fatal("no error frame")
					}
					if got := frameErrors(t, server, test.code); got != 1 {
						t.Fatalf("raw %s errors=%v, want 1", test.code, got)
					}
				})
			}
		}
	}
}

func TestCommandErrorsNameOtherCommandsAndKeepRequestCorrelation(t *testing.T) {
	server := newTestServer(t, config.Config{MaxGroupAuths: 1, QueueItems: 8, QueueBytes: 4096}, testDependencies(&sessionRooms{}))
	connection := newConnection(server, nil, ticket.Identity{UserID: sessionTestUser})
	connection.commandErrors = true
	t.Cleanup(connection.Close)
	connection.handleError(errCommandCapacity, sendFrame(secondRaceChatID))
	connection.handleError(errCommandCapacity, subscribeFrame())
	connection.errorEach(protocol.ErrorInvalidFrame, protocol.Frame{Type: "presence"})
	connection.error(protocol.ErrorInvalidFrame, "")
	want := []protocol.Event{
		{Type: protocol.EventError, Version: 1, Code: protocol.ErrorRateLimited, RequestID: secondRaceChatID, Command: protocol.FrameSend},
		{Type: protocol.EventError, Version: 1, Code: protocol.ErrorRateLimited, Command: protocol.FrameSubscribe},
		{Type: protocol.EventError, Version: 1, Code: protocol.ErrorInvalidFrame},
		{Type: protocol.EventError, Version: 1, Code: protocol.ErrorInvalidFrame},
	}
	for index, expected := range want {
		select {
		case output := <-connection.out:
			if got := output.frame.Event(); got.Type != expected.Type || got.Code != expected.Code || got.RequestID != expected.RequestID || got.Command != expected.Command {
				t.Fatalf("frame %d=%s, want %+v", index, output.frame.Payload(), expected)
			}
		case <-time.After(time.Second):
			t.Fatalf("missing frame %d", index)
		}
	}
}

func frameErrors(t *testing.T, server *Server, code protocol.ErrorCode) float64 {
	t.Helper()
	families, err := server.registry.Gather()
	if err != nil {
		t.Fatal(err)
	}
	total := 0.0
	for _, family := range families {
		if family.GetName() != "messenger_ws_error_frames_total" {
			continue
		}
		for _, metric := range family.Metric {
			if len(metric.Label) == 1 && metric.Label[0].GetValue() == string(code) {
				total += metric.Counter.GetValue()
			}
		}
	}
	return total
}
