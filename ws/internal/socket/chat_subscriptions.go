package socket

import (
	"time"

	"messenger/ws/internal/config"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protocol"
	roomregistry "messenger/ws/internal/room"
	"messenger/ws/internal/roomname"
)

type chatSubscriptions struct {
	connection       *Connection
	config           config.Config
	groupAuth        GroupAuthorizer
	subscribeLimiter SubscriptionLimiter
	groupAuthSlots   chan struct{}
	roomCoordinator  RoomCoordinator
	metrics          *monitoring.Metrics
	rooms            map[string]string
	groups           map[string]*groupGrant
	leases           map[string]groupLease
	leaseSerial      uint64
	removalFenced    map[string]*time.Timer
}

type groupGrantState uint8

const (
	groupAuthorizing groupGrantState = iota
	groupAuthorizingMissed
	groupAuthorized
	groupAuthorizedMissed
)

func (grant *groupGrant) authorized() bool {
	return grant.state == groupAuthorized || grant.state == groupAuthorizedMissed
}

func (grant *groupGrant) missed() bool {
	return grant.state == groupAuthorizingMissed || grant.state == groupAuthorizedMissed
}

func (grant *groupGrant) authorize() {
	if grant.missed() {
		grant.state = groupAuthorizedMissed
	} else {
		grant.state = groupAuthorized
	}
}

func (grant *groupGrant) miss() {
	if grant.authorized() {
		grant.state = groupAuthorizedMissed
	} else {
		grant.state = groupAuthorizingMissed
	}
}

type groupGrant struct {
	connection *Connection
	chatID     string
	state      groupGrantState
}

type groupLease struct {
	serial uint64
	timer  *time.Timer
}

func newChatSubscriptions(connection *Connection) *chatSubscriptions {
	server := connection.server
	return &chatSubscriptions{
		connection: connection, config: server.config, groupAuth: server.groupAuth,
		subscribeLimiter: server.subscribeLimiter, groupAuthSlots: server.groupAuthSlots,
		roomCoordinator: server.rooms, metrics: server.metrics,
		rooms: make(map[string]string), groups: make(map[string]*groupGrant), leases: make(map[string]groupLease),
		removalFenced: make(map[string]*time.Timer),
	}
}

func (subscriptions *chatSubscriptions) groupGrantLocked(chatID string) *groupGrant {
	grant := subscriptions.groups[chatID]
	if grant == nil || !grant.authorized() || subscriptions.connection.admissionError() != nil {
		return nil
	}
	return grant
}

func (subscriptions *chatSubscriptions) closeLocked() []*groupGrant {
	grants := make([]*groupGrant, 0, len(subscriptions.groups))
	for _, grant := range subscriptions.groups {
		grants = append(grants, grant)
	}
	for _, lease := range subscriptions.leases {
		lease.timer.Stop()
	}
	clear(subscriptions.leases)
	clear(subscriptions.groups)
	for _, timer := range subscriptions.removalFenced {
		timer.Stop()
	}
	clear(subscriptions.removalFenced)
	return grants
}

func (subscriptions *chatSubscriptions) revoke(chatID string) {
	subscriptions.revokeGrant(chatID, nil, noRemovalNotice)
}

type removalNotice uint8

const (
	noRemovalNotice removalNotice = iota
	groupRemovalNotice
	personalRemovalNotice
)

func (subscriptions *chatSubscriptions) revokeGrant(chatID string, expected *groupGrant, notice removalNotice) bool {
	connection := subscriptions.connection
	connection.mu.Lock()
	if expected != nil && subscriptions.groups[chatID] != expected {
		connection.mu.Unlock()
		return false
	}
	hadGroup := subscriptions.groups[chatID] != nil
	room, grant := subscriptions.removeLocked(chatID)
	var notify bool
	if connection.state != lifecycleClosed {
		switch notice {
		case groupRemovalNotice:
			if hadGroup {
				subscriptions.holdRemovalNoticeLocked(chatID)
			}
		case personalRemovalNotice:
			timer := subscriptions.removalFenced[chatID]
			if timer != nil {
				timer.Stop()
				delete(subscriptions.removalFenced, chatID)
			}
			notify = timer != nil || room != ""
		}
	}
	connection.mu.Unlock()
	if room != "" {
		subscriptions.roomCoordinator.LeaveChat(subscriptions.recipient(grant), room, chatID)
	}
	return notify
}

const removalNoticeWait = time.Second

func (subscriptions *chatSubscriptions) holdRemovalNoticeLocked(chatID string) {
	if subscriptions.removalFenced[chatID] != nil {
		return
	}
	frame, err := protocol.NewEventFrame(protocol.Event{Type: protocol.EventSubscriptionExpired, Version: 1, ChatID: chatID})
	if err != nil {
		return
	}
	connection := subscriptions.connection
	var timer *time.Timer
	timer = time.AfterFunc(removalNoticeWait, func() {
		connection.mu.Lock()
		if subscriptions.removalFenced[chatID] != timer {
			connection.mu.Unlock()
			return
		}
		delete(subscriptions.removalFenced, chatID)
		if subscriptions.rooms[chatID] != "" {
			connection.mu.Unlock()
			return
		}
		admission := connection.queueLocked(outbound{frame: frame})
		connection.mu.Unlock()
		if admission == frameOverflow {
			connection.closeSlow()
		}
	})
	subscriptions.removalFenced[chatID] = timer
}

func (subscriptions *chatSubscriptions) beginGroupAuthorization(chatID string) *groupGrant {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	grant := subscriptions.groups[chatID]
	if grant == nil {
		grant = &groupGrant{connection: connection, chatID: chatID}
		subscriptions.groups[chatID] = grant
	}
	return grant
}

func (subscriptions *chatSubscriptions) finishGroupAuthorizations(grants map[string]*groupGrant) {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	for chatID, grant := range grants {
		if subscriptions.groups[chatID] == grant && subscriptions.rooms[chatID] != roomname.Group(chatID) {
			delete(subscriptions.groups, chatID)
		}
	}
}

func (subscriptions *chatSubscriptions) allowGroupJoin(chatID string, grant *groupGrant) bool {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	if grant == nil || subscriptions.groups[chatID] != grant || connection.state == lifecycleClosed || connection.admissionError() != nil {
		return false
	}
	return true
}

func (subscriptions *chatSubscriptions) commitGroupJoin(chatID, room string, grant *groupGrant) bool {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	if grant == nil || subscriptions.groups[chatID] != grant || connection.state == lifecycleClosed || connection.admissionError() != nil {
		return false
	}
	grant.authorize()
	subscriptions.rooms[chatID] = room
	subscriptions.renewGroupLocked(chatID)
	return true
}

func (subscriptions *chatSubscriptions) groupJoinMissed(chatID string, grant *groupGrant) bool {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	return subscriptions.groups[chatID] == grant && grant.missed()
}

func (subscriptions *chatSubscriptions) setDirectRoom(chatID, room string) bool {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	if connection.state == lifecycleClosed {
		return false
	}
	subscriptions.rooms[chatID] = room
	return true
}

func (subscriptions *chatSubscriptions) room(chatID string) string {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	return subscriptions.rooms[chatID]
}

func (subscriptions *chatSubscriptions) count() int {
	connection := subscriptions.connection
	connection.mu.Lock()
	defer connection.mu.Unlock()
	return len(subscriptions.rooms)
}

func (subscriptions *chatSubscriptions) removeLocked(chatID string) (string, *groupGrant) {
	room := subscriptions.rooms[chatID]
	grant := subscriptions.groups[chatID]
	if !roomname.IsGroup(room) {
		grant = nil
	}
	delete(subscriptions.rooms, chatID)
	delete(subscriptions.groups, chatID)
	if lease, ok := subscriptions.leases[chatID]; ok {
		lease.timer.Stop()
		delete(subscriptions.leases, chatID)
	}
	return room, grant
}

func (subscriptions *chatSubscriptions) leave(chatID string) {
	connection := subscriptions.connection
	connection.mu.Lock()
	room, grant := subscriptions.removeLocked(chatID)
	connection.mu.Unlock()
	if room != "" {
		subscriptions.roomCoordinator.LeaveChat(subscriptions.recipient(grant), room, chatID)
	}
}

func (subscriptions *chatSubscriptions) renewGroupLocked(chatID string) {
	if prior, ok := subscriptions.leases[chatID]; ok {
		prior.timer.Stop()
	}
	subscriptions.leaseSerial++
	serial := subscriptions.leaseSerial
	subscriptions.leases[chatID] = groupLease{serial: serial, timer: time.AfterFunc(subscriptions.config.GroupLease, func() {
		subscriptions.expireGroup(chatID, serial)
	})}
}

func (subscriptions *chatSubscriptions) expireGroup(chatID string, serial uint64) {
	connection := subscriptions.connection
	connection.mu.Lock()
	lease, ok := subscriptions.leases[chatID]
	if !ok || lease.serial != serial || connection.state == lifecycleClosed {
		connection.mu.Unlock()
		return
	}
	room, grant := subscriptions.removeLocked(chatID)
	connection.mu.Unlock()
	if room != "" {
		subscriptions.roomCoordinator.LeaveChat(subscriptions.recipient(grant), room, chatID)
	}
	subscriptions.metrics.GroupLeaseExpired.Inc()
	connection.Enqueue(protocol.Event{Type: protocol.EventSubscriptionExpired, Version: 1, ChatID: chatID})
}

func (subscriptions *chatSubscriptions) recipient(grant *groupGrant) roomregistry.Recipient {
	if grant != nil {
		return grant
	}
	return subscriptions.connection
}

func (grant *groupGrant) Enqueue(event protocol.Event) bool {
	frame, err := protocol.NewEventFrame(event)
	if err != nil {
		return false
	}
	return grant.EnqueueFrame(frame)
}

func (grant *groupGrant) EnqueueJoinReplay(frame *protocol.EventFrame) (accepted, deduplicate bool) {
	event := frame.Event()
	connection := grant.connection
	if event.Type == protocol.EventMemberRemoved && event.Room == roomname.Group(grant.chatID) && event.ChatID == grant.chatID && event.MemberID == connection.session.UserID {
		connection.mu.Lock()
		pending := connection.subscriptions.groups[grant.chatID] == grant && !grant.authorized()
		if pending {
			grant.miss()
		}
		connection.mu.Unlock()
		if pending {
			return true, false
		}
	}
	return grant.EnqueueFrame(frame), true
}

func (grant *groupGrant) EnqueueFrame(frame *protocol.EventFrame) bool {
	return grant.connection.enqueueFrame(frame, grant)
}

func (grant *groupGrant) Close() {
	connection := grant.connection
	connection.mu.Lock()
	if connection.state == lifecycleClosed || connection.subscriptions.groups[grant.chatID] != grant {
		connection.mu.Unlock()
		return
	}
	connection.state = lifecycleClosed
	connection.mu.Unlock()
	connection.Close()
}
