package socket

import (
	"strconv"
	"time"

	"github.com/gorilla/websocket"

	"messenger/ws/internal/protocol"
	"messenger/ws/internal/roomname"
)

type outbound struct {
	frame      *protocol.EventFrame
	groupGrant *groupGrant
}

func (c *Connection) Enqueue(event protocol.Event) bool {
	frame, err := protocol.NewEventFrame(event)
	if err != nil {
		return false
	}
	return c.EnqueueFrame(frame)
}

func (c *Connection) EnqueueFrame(frame *protocol.EventFrame) bool {
	return c.enqueueFrame(frame, nil)
}

func (c *Connection) enqueueFrame(frame *protocol.EventFrame, delivered *groupGrant) bool {
	control := c.applyControlEvent(frame.Event(), delivered)
	admitted := control.handled || c.admitFrame(frame, control.expected)
	if control.fencedChat != "" {
		c.Enqueue(protocol.Event{Type: protocol.EventSubscriptionExpired, Version: 1, ChatID: control.fencedChat})
	}
	return admitted
}

type controlOutcome struct {
	expected   *groupGrant
	handled    bool
	fencedChat string
}

func (c *Connection) applyControlEvent(event protocol.Event, expected *groupGrant) controlOutcome {
	terminalChat := event.Type == protocol.EventChatDeleted
	if expected != nil && (event.ChatID != expected.chatID || event.Room != roomname.Group(expected.chatID)) {
		return controlOutcome{handled: true}
	}
	if event.Type == protocol.EventSessionRevoked {
		if event.Room == roomname.User(c.session.UserID) && event.SessionID == c.session.SessionID {
			c.closeRevoked()
		}
		return controlOutcome{handled: true}
	}
	if terminalChat {
		if expected != nil {
			c.mu.Lock()
			current := c.subscriptions.groups[event.ChatID] == expected
			c.mu.Unlock()
			if !current {
				return controlOutcome{handled: true}
			}
		}
		c.server.watchers.Revalidate(c)
		c.subscriptions.revokeGrant(event.ChatID, expected)
		expected = nil
	}
	outcome := controlOutcome{expected: expected}
	if event.Type == protocol.EventMemberRemoved {
		if event.MemberID == c.session.UserID && (event.Room == roomname.User(c.session.UserID) || event.Room == roomname.Group(event.ChatID)) {
			c.server.watchers.Revalidate(c)
			revoked := c.subscriptions.revokeGrant(event.ChatID, expected)
			switch {
			case roomname.IsGroup(event.Room):
				if revoked {
					c.subscriptions.holdRemovalNotice(event.ChatID)
				}
			case c.subscriptions.takeRemovalNotice(event.ChatID) || revoked:
				outcome.fencedChat = event.ChatID
			}
		}
		if roomname.IsGroup(event.Room) && event.MemberID == c.session.UserID {
			outcome.handled = true
		}
	}
	return outcome
}

func (c *Connection) admitFrame(frame *protocol.EventFrame, expected *groupGrant) bool {
	event := frame.Event()
	c.mu.Lock()
	if expected != nil && c.subscriptions.groups[event.ChatID] != expected {
		c.mu.Unlock()
		return true
	}
	var grant *groupGrant
	if roomname.IsGroup(event.Room) && event.Type != protocol.EventChatDeleted {
		grant = c.subscriptions.groupGrantLocked(event.ChatID)
		if grant == nil || event.Room != roomname.Group(event.ChatID) {
			if pending := c.subscriptions.groups[event.ChatID]; pending != nil && !pending.authorized() && event.Type != protocol.EventSubscribed {
				pending.miss()
			}
			c.mu.Unlock()
			return true
		}
	}
	admission := c.queueLocked(outbound{frame: frame, groupGrant: grant})
	c.mu.Unlock()
	switch admission {
	case frameQueued:
		return true
	case frameOverflow:
		return c.closeSlow()
	default:
		return false
	}
}

type frameAdmission uint8

const (
	frameQueued frameAdmission = iota
	frameDropped
	frameOverflow
)

func (c *Connection) offerFrame(frame *protocol.EventFrame) frameAdmission {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.queueLocked(outbound{frame: frame})
}

func (c *Connection) queueLocked(item outbound) frameAdmission {
	if c.state == lifecycleClosed {
		return frameDropped
	}
	size := item.frame.Size()
	if c.queuedItems >= c.server.config.QueueItems || c.queuedBytes+size > c.server.config.QueueBytes {
		return frameOverflow
	}
	select {
	case c.out <- item:
		c.queuedBytes += size
		c.queuedItems++
		c.server.metrics.QueuedItems.Inc()
		c.server.metrics.QueuedBytes.Add(float64(size))
		return frameQueued
	default:
		return frameOverflow
	}
}

func (c *Connection) closeSlow() bool {
	c.server.metrics.SlowCloses.Inc()
	c.noteClose(1006, "outbound_full")
	c.Close()
	return false
}

func (c *Connection) writeLoop() {
	defer c.Close()
	pingTicker := time.NewTicker(jitteredFirstTick(c.server.config.PingInterval))
	defer pingTicker.Stop()
	pingState := pingJittered
	var ackTimer deadlineTimer
	defer ackTimer.stop()
	for {
		deadline := c.acks.nextDeadline()
		if !deadline.IsZero() && !time.Now().Before(deadline) {
			c.server.metrics.ACKTimeouts.Inc()
			c.closeForRecovery()
			return
		}
		ackTick := ackTimer.arm(deadline)
		select {
		case <-c.ctx.Done():
			c.noteClose(1001, "context_done")
			return
		case next := <-c.out:
			c.mu.Lock()
			if c.state == lifecycleActive {
				c.queuedBytes -= next.frame.Size()
				c.queuedItems--
				c.server.metrics.QueuedItems.Dec()
				c.server.metrics.QueuedBytes.Sub(float64(next.frame.Size()))
			}
			allowed := c.state == lifecycleActive && (next.groupGrant == nil || next.groupGrant == c.subscriptions.groupGrantLocked(next.frame.Event().ChatID))
			c.mu.Unlock()
			if !allowed {
				continue
			}
			if err := c.acks.markSent(next.frame.Event(), time.Now()); err != nil {
				c.closeForRecovery()
				return
			}
			if err := c.socket.SetWriteDeadline(time.Now().Add(c.server.config.WriteTimeout)); err != nil {
				return
			}
			if err := c.socket.WriteMessage(websocket.TextMessage, next.frame.Payload()); err != nil {
				c.noteClose(1006, "write_error")
				return
			}
			c.server.metrics.ObserveFeatureDelivery(next.frame.Event(), time.Now())
			c.server.metrics.Messages.WithLabelValues("outbound").Inc()
			c.server.metrics.MessageBytes.WithLabelValues("outbound").Add(float64(next.frame.Size()))
		case <-ackTick:
			ackTimer.stop()
		case <-c.acks.changed:
		case <-pingTicker.C:
			if pingState == pingJittered {
				pingTicker.Reset(c.server.config.PingInterval)
				pingState = pingSteady
			}
			ping := time.Now().UnixNano()
			c.lastPing.Store(ping)
			if err := c.socket.WriteControl(websocket.PingMessage, []byte(strconv.FormatInt(ping, 10)), time.Now().Add(c.server.config.WriteTimeout)); err != nil {
				return
			}
		}
	}
}

func (c *Connection) closeForRecovery() {
	if c.closeWith(closeFrame{code: 4001, reason: "recovery_required"}) {
		c.server.metrics.RecoveryCloses.Inc()
	}
}
