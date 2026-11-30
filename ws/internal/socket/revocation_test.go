package socket

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	dto "github.com/prometheus/client_model/go"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/protocol"
	roomregistry "messenger/ws/internal/room"
	"messenger/ws/internal/roomname"
)

type stallingConn struct {
	net.Conn
	stalled   atomic.Bool
	waiting   chan struct{}
	waitOnce  sync.Once
	release   chan struct{}
	closeOnce sync.Once
}

func (conn *stallingConn) Write(payload []byte) (int, error) {
	if conn.stalled.Load() {
		conn.waitOnce.Do(func() { close(conn.waiting) })
		<-conn.release
	}
	return conn.Conn.Write(payload)
}

func (conn *stallingConn) Close() error {
	conn.closeOnce.Do(func() { close(conn.release) })
	return conn.Conn.Close()
}

type stallingListener struct {
	net.Listener
	accepted chan *stallingConn
}

func (listener stallingListener) Accept() (net.Conn, error) {
	conn, err := listener.Listener.Accept()
	if err != nil {
		return nil, err
	}
	stalling := &stallingConn{Conn: conn, waiting: make(chan struct{}), release: make(chan struct{})}
	listener.accepted <- stalling
	return stalling, nil
}

type transportOrderedAdmission struct {
	*trackingAdmission
	transport    func() *stallingConn
	releasedOpen atomic.Bool
}

func (admission *transportOrderedAdmission) Release(userID string) {
	select {
	case <-admission.transport().release:
	default:
		admission.releasedOpen.Store(true)
	}
	admission.trackingAdmission.Release(userID)
}

type revocationFixture struct {
	server     *Server
	connection *Connection
	socket     *websocket.Conn
	transport  *stallingConn
	loggedOut  atomic.Bool
	published  chan context.Context
	admission  *transportOrderedAdmission
}

func newRevocationFixture(t *testing.T) *revocationFixture {
	t.Helper()
	fixture := &revocationFixture{published: make(chan context.Context, 4)}
	fixture.admission = &transportOrderedAdmission{trackingAdmission: &trackingAdmission{release: make(chan struct{}, 4)}, transport: func() *stallingConn { return fixture.transport }}
	sessionID := strings.Repeat("a", 64)
	joined := make(chan *Connection, 1)
	rooms := &sessionRooms{join: func(recipient roomregistry.Recipient) { joined <- recipient.(*Connection) }}
	server, secret := newSessionServer(t, rooms, func(context.Context, string) (grpcauth.Session, error) {
		if fixture.loggedOut.Load() {
			return grpcauth.Session{}, grpcauth.ErrUnauthorized
		}
		return grpcauth.Session{UserID: sessionTestUser, DeviceID: "device", SessionID: sessionID}, nil
	})
	server.config.WriteTimeout = 5 * time.Second
	server.config.ConfirmTimeout = 10 * time.Second
	server.config.MaxFrameBytes = 32768
	server.admission = fixture.admission
	server.sendLimiter = sendLimiterFunc(func(context.Context, string) (bool, error) { return true, nil })
	server.publisher = publisherFunc(func(ctx context.Context, _ protocol.SendCommand) error {
		fixture.published <- ctx
		<-ctx.Done()
		return ctx.Err()
	})
	fixture.server = server
	httpServer := httptest.NewUnstartedServer(http.HandlerFunc(server.upgrade))
	listener := stallingListener{Listener: httpServer.Listener, accepted: make(chan *stallingConn, 1)}
	httpServer.Listener = listener
	httpServer.Start()
	t.Cleanup(httpServer.Close)
	fixture.socket = dialSocketURL(t, httpServer.URL, testWSToken(secret, sessionID))
	fixture.transport = <-listener.accepted
	t.Cleanup(func() { _ = fixture.transport.Close() })
	select {
	case fixture.connection = <-joined:
	case <-time.After(time.Second):
		t.Fatal("socket did not join the user room")
	}
	deadline := time.Now().Add(time.Second)
	for !fixture.registered() {
		if time.Now().After(deadline) {
			t.Fatal("socket was not accepted")
		}
		time.Sleep(time.Millisecond)
	}
	return fixture
}

func (fixture *revocationFixture) registered() bool {
	fixture.server.mu.Lock()
	defer fixture.server.mu.Unlock()
	_, ok := fixture.server.connections[fixture.connection]
	return ok && !fixture.connection.nextSessionCheck.IsZero()
}

func (fixture *revocationFixture) revokeByUserRoomEvent() {
	fixture.connection.Enqueue(protocol.Event{Type: protocol.EventSessionRevoked, Room: roomname.User(sessionTestUser), SessionID: fixture.connection.session.SessionID})
}

func (fixture *revocationFixture) revokeBySessionCheck() {
	fixture.loggedOut.Store(true)
	due := time.Now().Add(time.Hour)
	fixture.server.mu.Lock()
	if _, ok := fixture.server.connections[fixture.connection]; ok {
		fixture.connection.nextSessionCheck = due
	}
	fixture.server.mu.Unlock()
	fixture.server.runSessionChecks(fixture.server.dueSessionChecks(due), due)
}

func (fixture *revocationFixture) send(t *testing.T, requestID string) {
	t.Helper()
	if err := fixture.socket.WriteMessage(websocket.TextMessage, []byte(`{"type":"send","version":1,"chatId":"`+sessionTestUser+`","requestId":"`+requestID+`","body":"test"}`)); err != nil {
		t.Fatal(err)
	}
}

func (fixture *revocationFixture) queuedCommands() int {
	fixture.connection.mu.Lock()
	defer fixture.connection.mu.Unlock()
	return queuedCommandCount(fixture.connection)
}

func (fixture *revocationFixture) commandBudget() (int, int, int) {
	fixture.connection.mu.Lock()
	connectionBytes := 0
	for _, load := range fixture.connection.commandLoad {
		connectionBytes += load.bytes
	}
	fixture.connection.mu.Unlock()
	items, bytes, _ := commandUsage(fixture.server)
	return connectionBytes, items, bytes
}

var revocationSources = []struct {
	name   string
	revoke func(*revocationFixture)
}{
	{"user room event", (*revocationFixture).revokeByUserRoomEvent},
	{"session check", (*revocationFixture).revokeBySessionCheck},
}

func TestRevocationEndsCommandAuthorityWithoutWaitingForStalledWriter(t *testing.T) {
	for _, source := range revocationSources {
		t.Run(source.name, func(t *testing.T) {
			fixture := newRevocationFixture(t)
			fixture.transport.stalled.Store(true)
			fixture.connection.Enqueue(protocol.Event{Type: protocol.EventChatCreated, Version: 1, ChatID: sessionTestUser})
			select {
			case <-fixture.transport.waiting:
			case <-time.After(time.Second):
				t.Fatal("socket writer did not stall")
			}
			fixture.send(t, sessionTestUser)
			var running context.Context
			select {
			case running = <-fixture.published:
			case <-time.After(time.Second):
				t.Fatal("first send did not reach the publisher")
			}
			fixture.send(t, "01ARZ3NDEKTSV4RRFFQ69G5FAW")
			deadline := time.Now().Add(time.Second)
			for fixture.queuedCommands() != 1 {
				if time.Now().After(deadline) {
					t.Fatal("second send was not queued behind the running send")
				}
				time.Sleep(time.Millisecond)
			}

			returned := make(chan struct{})
			go func() {
				defer close(returned)
				source.revoke(fixture)
			}()
			select {
			case <-returned:
			case <-time.After(closeFrameTimeout / 4):
				t.Fatalf("revocation caller waited on the stalled writer (write timeout %v)", fixture.server.config.WriteTimeout)
			}

			if _, released := fixture.admission.counts(); released != 0 || !fixture.registered() {
				t.Fatalf("admission released before the stalled transport closed: releases=%d registered=%v", released, fixture.registered())
			}
			if !errors.Is(running.Err(), context.Canceled) {
				t.Fatalf("running send context after revocation = %v, want canceled", running.Err())
			}
			fixture.connection.mu.Lock()
			state, code, queued := fixture.connection.state, fixture.connection.closeCode, queuedCommandCount(fixture.connection)
			fixture.connection.mu.Unlock()
			if state != lifecycleClosed || code != 4003 || queued != 0 {
				t.Fatalf("after revocation: state=%v close=%d queued=%d", state, code, queued)
			}
			deadline = time.Now().Add(time.Second)
			for {
				connectionBytes, items, bytes := fixture.commandBudget()
				if connectionBytes == 0 && items == 0 && bytes == 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("command budget after revocation: connection bytes=%d node items=%d node bytes=%d", connectionBytes, items, bytes)
				}
				time.Sleep(time.Millisecond)
			}
			select {
			case <-fixture.published:
				t.Fatal("queued send reached the publisher after revocation")
			default:
			}

			fixture.revokeByUserRoomEvent()
			fixture.connection.Close()
			select {
			case <-fixture.transport.release:
			case <-time.After(2 * closeFrameTimeout):
				t.Fatal("stalled transport was not closed after the close frame deadline")
			}
			select {
			case <-fixture.admission.release:
			case <-time.After(closeFrameTimeout):
				t.Fatal("admission was not released after the transport closed")
			}
			if _, released := fixture.admission.counts(); released != 1 || fixture.admission.releasedOpen.Load() {
				t.Fatalf("admission releases = %d, released while transport open = %v; want 1 release after close", released, fixture.admission.releasedOpen.Load())
			}
		})
	}
}

func TestRevocationCloseFrameWinsOverLaterRecovery(t *testing.T) {
	for _, source := range revocationSources {
		t.Run(source.name, func(t *testing.T) {
			fixture := newRevocationFixture(t)
			source.revoke(fixture)
			fixture.connection.closeForRecovery()
			_ = fixture.socket.SetReadDeadline(time.Now().Add(2 * time.Second))
			for {
				_, _, err := fixture.socket.ReadMessage()
				if err == nil {
					continue
				}
				var closeErr *websocket.CloseError
				if !errors.As(err, &closeErr) || closeErr.Code != 4003 || closeErr.Text != "session_revoked" {
					t.Fatalf("read after revocation = %v, want close 4003 session_revoked", err)
				}
				var recoveries dto.Metric
				if err := fixture.server.metrics.RecoveryCloses.Write(&recoveries); err != nil {
					t.Fatal(err)
				}
				if count := recoveries.GetCounter().GetValue(); count != 0 {
					t.Fatalf("recovery closes after revocation = %g, want 0", count)
				}
				return
			}
		})
	}
}

func queuedCommandCount(connection *Connection) int {
	total := 0
	for index := range connection.lanes {
		total += len(connection.lanes[index].commands)
	}
	return total
}
