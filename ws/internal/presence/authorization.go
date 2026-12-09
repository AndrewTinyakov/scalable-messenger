package presence

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"messenger/ws/internal/grpcauth"
)

const rosterBatchWindow = 2 * time.Millisecond

func (h *Hub) presenceVisibility(ctx context.Context, session string, ids []string, epoch uint64, background bool) (map[string]grpcauth.Visibility, error) {
	subjects := slices.Clone(ids)
	slices.Sort(subjects)
	scope := authorizationScope{key: strings.Join(subjects, "\x00"), epoch: epoch, background: background}
	key := authorizationKey{authorizationScope: scope, session: session}
	return h.visibilityChecks.call(ctx, key, func(ctx context.Context, sessions []string) (map[string]map[string]grpcauth.Visibility, error) {
		result, err := h.auth.PresenceVisibility(ctx, sessions[0], subjects)
		return map[string]map[string]grpcauth.Visibility{sessions[0]: result}, err
	})
}

func (h *Hub) onlineCountMembers(ctx context.Context, session, chatID string, epoch uint64, background bool) (int, []string, error) {
	key := authorizationKey{authorizationScope: authorizationScope{key: chatID, epoch: epoch, background: background}, session: session}
	limit := h.config.MaxCountGroup
	roster, err := h.rosterChecks.call(ctx, key, func(ctx context.Context, sessions []string) (map[string]grpcauth.OnlineCountRoster, error) {
		if len(sessions) > 1 {
			return h.auth.BatchOnlineCountMembers(ctx, sessions, chatID, limit)
		}
		total, members, err := h.auth.OnlineCountMembers(ctx, sessions[0], chatID, limit)
		return map[string]grpcauth.OnlineCountRoster{sessions[0]: {Total: total, Members: members}}, err
	})
	if errors.Is(err, grpcauth.ErrOnlineCountBatchUnsupported) {
		return h.auth.OnlineCountMembers(ctx, session, chatID, limit)
	}
	if err == nil && roster.Total == 0 {
		err = grpcauth.ErrUnauthorized
	}
	return roster.Total, roster.Members, err
}
