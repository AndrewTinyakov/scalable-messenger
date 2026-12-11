package grpcauth

import (
	"context"
	"errors"
	"fmt"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	authorization "messenger/ws/internal/generated/grpc"
	"messenger/ws/internal/protocol"
)

type PresenceLevel uint8

const (
	PresenceNone PresenceLevel = iota
	PresenceCoarse
	PresenceFull
)

type Visibility struct {
	Level    PresenceLevel
	LastSeen time.Time
}

type LastSeen struct {
	UserID string
	SeenAt time.Time
}

const presenceBatch = 200

const OnlineCountBatchSize = 32

var ErrOnlineCountBatchUnsupported = errors.New("batch online count is unsupported")

type OnlineCountRoster struct {
	Total   int
	Members []string
}

func (c *Client) PresenceVisibility(ctx context.Context, sessionID string, userIDs []string) (map[string]Visibility, error) {
	result := make(map[string]Visibility, len(userIDs))
	for start := 0; start < len(userIDs); start += presenceBatch {
		batch := userIDs[start:min(start+presenceBatch, len(userIDs))]
		if err := c.presenceVisibility(ctx, sessionID, batch, result); err != nil {
			return nil, err
		}
	}
	return result, nil
}

func (c *Client) presenceVisibility(ctx context.Context, sessionID string, userIDs []string, result map[string]Visibility) error {
	response, err := c.service.PresenceVisibility(ctx, &authorization.PresenceVisibilityRequest{SessionId: sessionID, UserIds: userIDs})
	if err != nil {
		if code := status.Code(err); code == codes.Unauthenticated || code == codes.InvalidArgument {
			return ErrUnauthorized
		}
		return fmt.Errorf("presence visibility: %w", err)
	}
	requested := make(map[string]bool, len(userIDs))
	for _, id := range userIDs {
		requested[id] = true
	}
	for _, subject := range response.GetSubjects() {
		if _, seen := result[subject.GetUserId()]; seen || !requested[subject.GetUserId()] {
			return errors.New("invalid presence visibility response")
		}
		visibility := Visibility{}
		switch subject.GetLevel() {
		case authorization.PresenceLevel_PRESENCE_LEVEL_FULL:
			visibility.Level = PresenceFull
		case authorization.PresenceLevel_PRESENCE_LEVEL_COARSE:
			visibility.Level = PresenceCoarse
		}
		if seen := subject.GetLastSeenUnixMs(); seen > 0 {
			visibility.LastSeen = time.UnixMilli(seen)
		}
		result[subject.GetUserId()] = visibility
	}
	return nil
}

func (c *Client) OnlineCountMembers(ctx context.Context, sessionID, chatID string, limit int) (int, []string, error) {
	response, err := c.service.OnlineCountMembers(ctx, &authorization.OnlineCountMembersRequest{SessionId: sessionID, ChatId: chatID, Limit: int32(limit)})
	if err != nil {
		if code := status.Code(err); code == codes.PermissionDenied || code == codes.Unauthenticated || code == codes.NotFound || code == codes.InvalidArgument {
			return 0, nil, ErrUnauthorized
		}
		return 0, nil, fmt.Errorf("online count members: %w", err)
	}
	roster, err := decodeOnlineCountRoster(response, limit)
	return roster.Total, roster.Members, err
}

func (c *Client) BatchOnlineCountMembers(ctx context.Context, sessions []string, chatID string, limit int) (map[string]OnlineCountRoster, error) {
	response, err := c.service.BatchOnlineCountMembers(ctx, &authorization.BatchOnlineCountMembersRequest{SessionIds: sessions, ChatId: chatID, Limit: int32(limit)})
	if status.Code(err) == codes.Unimplemented {
		return nil, ErrOnlineCountBatchUnsupported
	}
	if err != nil {
		return nil, fmt.Errorf("batch online count members: %w", err)
	}
	authorized := response.GetAuthorizedSessionIds()
	if len(authorized) == 0 && response.GetRoster() == nil {
		return nil, nil
	}
	roster, err := decodeOnlineCountRoster(response.GetRoster(), limit)
	if err != nil || len(authorized) == 0 {
		return nil, errors.New("invalid batch online count members response")
	}
	return rostersBySession(sessions, authorized, roster)
}

func rostersBySession(requestedSessions, authorized []string, roster OnlineCountRoster) (map[string]OnlineCountRoster, error) {
	requested := make(map[string]bool, len(requestedSessions))
	for _, session := range requestedSessions {
		requested[session] = true
	}
	result := make(map[string]OnlineCountRoster, len(requestedSessions))
	for _, session := range authorized {
		if !requested[session] {
			return nil, errors.New("invalid batch online count authorized session")
		}
		delete(requested, session)
		result[session] = roster
	}
	return result, nil
}

func decodeOnlineCountRoster(response *authorization.OnlineCountMembersResponse, limit int) (OnlineCountRoster, error) {
	total, members := int(response.GetMemberCount()), response.GetMemberIds()
	if total < 1 || (total <= limit && len(members) != total) || (total > limit && len(members) != 0) {
		return OnlineCountRoster{}, errors.New("invalid online count members response")
	}
	seen := make(map[string]bool, len(members))
	for _, member := range members {
		if !protocol.ValidULID(member) || seen[member] {
			return OnlineCountRoster{}, errors.New("invalid online count member ID")
		}
		seen[member] = true
	}
	return OnlineCountRoster{Total: total, Members: members}, nil
}

func (c *Client) RecordLastSeen(ctx context.Context, entries []LastSeen) error {
	request := &authorization.RecordLastSeenRequest{Entries: make([]*authorization.LastSeen, len(entries))}
	for index, entry := range entries {
		request.Entries[index] = &authorization.LastSeen{UserId: entry.UserID, SeenUnixMs: entry.SeenAt.UnixMilli()}
	}
	if _, err := c.service.RecordLastSeen(ctx, request); err != nil {
		return fmt.Errorf("record last seen: %w", err)
	}
	return nil
}
