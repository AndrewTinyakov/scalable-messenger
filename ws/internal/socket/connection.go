package socket

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"messenger/ws/internal/monitoring"

	"github.com/gorilla/websocket"

	"messenger/ws/internal/generated/messaging"
	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/rabbitmq"
	roomregistry "messenger/ws/internal/room"
	"messenger/ws/internal/ticket"
)

const closeFrameTimeout = time.Second

type Connection struct {
	opened            time.Time
	lastPing          atomic.Int64
	closeCode         int
	closeReason       string
	server            *Server
	socket            *websocket.Conn
	session           ticket.Identity
	authorizedUntil   atomic.Int64
	ctx               context.Context
	cancel            context.CancelFunc
	out               chan outbound
	mu                sync.Mutex
	queuedBytes       int
	queuedItems       int
	state             lifecycleState
	subscriptions     *chatSubscriptions
	acks              *ackTracker
	once              sync.Once
	expiry            *time.Timer
	lanes             [len(commandLanes)]commandLaneState
	commandLoad       [len(commandClasses)]commandBudget
	inbound           *inboundRate
	nextSessionCheck  time.Time
	presence          connectionPresence
	visible           atomic.Bool
	sendBatchMaxItems int
	commandErrors     bool
}

func newConnection(server *Server, socket *websocket.Conn, session ticket.Identity) *Connection {
	server.startRuntime()
	ctx, cancel := context.WithCancel(server.ctx)
	c := &Connection{server: server, socket: socket, session: session, ctx: ctx, cancel: cancel, out: make(chan outbound, server.config.QueueItems), acks: newACKTracker(server.config.PendingACKLimit, server.config.ACKTimeout)}
	c.opened = time.Now()
	c.commandLoad = splitBudget(positiveInt(server.config.ConnectionCommandItems, 32), positiveInt(server.config.ConnectionCommandBytes, 131072))
	c.inbound = newInboundRate(positiveInt(server.config.InboundFrameRate, 100), positiveInt(server.config.InboundByteRate, 262144), c.opened)
	c.visible.Store(true)
	c.acks.metrics = server.metrics
	c.subscriptions = newChatSubscriptions(c)
	c.authorizeUntil(session.ExpiresAt)
	return c
}

func (c *Connection) authorizationDeadline() time.Time {
	if until := c.authorizedUntil.Load(); until != 0 {
		return time.Unix(0, until)
	}
	return time.Time{}
}

func (c *Connection) authorizeUntil(deadline time.Time) {
	if deadline.IsZero() {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == lifecycleClosed {
		return
	}
	c.authorizedUntil.Store(deadline.UnixNano())
	if c.expiry == nil {
		c.expiry = time.AfterFunc(time.Until(deadline), c.Close)
	} else {
		c.expiry.Reset(time.Until(deadline))
	}
}

func (c *Connection) admissionError() error {
	if deadline := c.authorizationDeadline(); !deadline.IsZero() && !time.Now().Before(deadline) {
		return grpcauth.ErrUnauthorized
	}
	return c.ctx.Err()
}

type closeFrame struct {
	code   int
	reason string
}

func (c *Connection) closeRevoked() {
	c.closeWith(closeFrame{code: 4003, reason: "session_revoked"})
}

func (c *Connection) Close() {
	c.closeWith(closeFrame{})
}

func (c *Connection) closeWith(frame closeFrame) bool {
	closed := false
	c.once.Do(func() {
		closed = true
		c.mu.Lock()
		if c.expiry != nil {
			c.expiry.Stop()
		}
		if c.closeReason == "" {
			c.closeCode, c.closeReason = 1006, "transport_closed"
			if frame.code != 0 {
				c.closeCode, c.closeReason = frame.code, frame.reason
			}
		}
		c.server.metrics.Closes.WithLabelValues(monitoring.CloseCode(c.closeCode), c.closeReason).Inc()
		if !c.opened.IsZero() {
			c.server.metrics.ConnectionLifetime.Observe(time.Since(c.opened).Seconds())
		}
		c.state = lifecycleClosed
		c.cancel()
		c.clearCommandsLocked()
		grants := c.subscriptions.closeLocked()
		c.server.metrics.QueuedBytes.Sub(float64(c.queuedBytes))
		c.queuedBytes = 0
		c.server.metrics.QueuedItems.Sub(float64(c.queuedItems))
		c.queuedItems = 0
		c.mu.Unlock()
		c.acks.close()
		c.stopPresence()
		if c.server.latest != nil {
			c.server.latest.engine.RemoveSubscriber(c)
		}
		c.server.rooms.LeaveAll(c)
		for _, grant := range grants {
			c.server.rooms.LeaveAll(grant)
		}
		c.sendCloseFrame(frame)
	})
	return closed
}

func (c *Connection) sendCloseFrame(frame closeFrame) {
	if c.socket == nil || frame.code == 0 {
		c.finishSocketClose()
		return
	}
	c.server.wg.Add(1)
	go func() {
		defer c.server.wg.Done()
		_ = c.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(frame.code, frame.reason), time.Now().Add(min(c.server.config.WriteTimeout, closeFrameTimeout)))
		c.finishSocketClose()
	}()
}

func (c *Connection) finishSocketClose() {
	if c.socket != nil {
		_ = c.socket.Close()
	}
	c.server.remove(c)
	c.server.admission.Release(c.session.UserID)
}

func (c *Connection) readLoop() {
	defer c.Close()
	c.socket.SetReadLimit(c.server.config.MaxFrameBytes)
	_ = c.socket.SetReadDeadline(time.Now().Add(c.server.config.PongTimeout))
	c.socket.SetPongHandler(func(payload string) error {
		if sent, err := strconv.ParseInt(payload, 10, 64); err == nil && sent == c.lastPing.Load() && sent > 0 {
			c.server.metrics.PingRTT.Observe(max(0, time.Since(time.Unix(0, sent)).Seconds()))
		}
		return c.socket.SetReadDeadline(time.Now().Add(c.server.config.PongTimeout))
	})
	for {
		kind, data, err := c.socket.ReadMessage()
		if err != nil {
			var closed *websocket.CloseError
			if errors.As(err, &closed) {
				c.noteClose(closed.Code, "peer_close")
			} else {
				c.noteClose(1006, "read_error")
			}
			return
		}
		c.server.metrics.Messages.WithLabelValues("inbound").Inc()
		c.server.metrics.MessageBytes.WithLabelValues("inbound").Add(float64(len(data)))
		if !c.paceInbound(len(data)) {
			return
		}
		if kind != websocket.TextMessage {
			c.error(protocol.ErrorInvalidFrame, "")
			continue
		}
		frame, err := protocol.DecodeFrame(data)
		if err == nil && frame.Type == protocol.FrameSendBatch && len(frame.Items) > c.sendBatchMaxItems {
			err = errSendBatchUnavailable
		}
		if err != nil {
			c.errorEach(protocol.ErrorInvalidFrame, frame)
			continue
		}
		switch frame.Type {
		case protocol.FrameApplied, protocol.FrameDismissed, protocol.FrameReceivedMessage, protocol.FrameActivity:
			err = c.handle(frame)
		default:
			err = c.enqueueCommand(frame, len(data))
		}
		if err != nil {
			c.handleError(err, frame)
		}
	}
}

func (c *Connection) paceInbound(size int) bool {
	wait := c.inbound.reserve(size, time.Now())
	if wait <= 0 {
		return true
	}
	c.server.metrics.InboundPaced.Inc()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-c.ctx.Done():
		return false
	}
}

func (c *Connection) handleError(err error, frame protocol.Frame) {
	code := protocol.ErrorDependencyUnavailable
	if errors.Is(err, errPublishCommand) {
		code = protocol.ErrorPublishFailed
		if errors.Is(err, rabbitmq.ErrUnknownOutcome) {
			code = protocol.ErrorPublishUnknown
		}
	}
	if errors.Is(err, grpcauth.ErrUnauthorized) {
		code = protocol.ErrorUnauthorized
	}
	if errors.Is(err, errRateLimited) || errors.Is(err, errCommandCapacity) {
		code = protocol.ErrorRateLimited
	}
	if errors.Is(err, errRoomLimit) || errors.Is(err, roomregistry.ErrCapacity) {
		code = protocol.ErrorRoomLimit
	}
	if errors.Is(err, errInvalidACK) || errors.Is(err, errInvalidWatch) {
		code = protocol.ErrorInvalidFrame
	}
	if code == protocol.ErrorDependencyUnavailable {
		c.server.metrics.RecordDependencyFailure(frame.Type, err)
	}
	c.errorEach(code, frame)
}

func (c *Connection) errorEach(code protocol.ErrorCode, frame protocol.Frame) {
	command := c.failedCommand(frame.Type)
	requestIDs := frame.RequestIDs()
	if len(requestIDs) == 0 {
		c.commandError(code, "", command)
		return
	}
	for _, requestID := range requestIDs {
		c.commandError(code, requestID, command)
	}
}

func (c *Connection) failedCommand(frame protocol.FrameType) protocol.FrameType {
	if _, known := messaging.FrameShapes[frame]; c.commandErrors && known {
		return frame
	}
	return ""
}

func (c *Connection) error(code protocol.ErrorCode, requestID string) {
	c.commandError(code, requestID, "")
}

func (c *Connection) commandError(code protocol.ErrorCode, requestID string, command protocol.FrameType) {
	c.server.metrics.RecordFrameError(code)
	c.Enqueue(protocol.Event{Type: protocol.EventError, Version: 1, Code: code, RequestID: requestID, Command: command})
}

func (c *Connection) noteClose(code int, reason string) {
	c.mu.Lock()
	if c.closeReason == "" {
		c.closeCode, c.closeReason = code, reason
	}
	c.mu.Unlock()
}
