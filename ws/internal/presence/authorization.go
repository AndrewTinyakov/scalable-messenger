package presence

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"messenger/ws/internal/grpcauth"
)

const rosterBatchWindow = 2 * time.Millisecond

type rosterAuthorization struct {
	grpcauth.OnlineCountRoster
	err error
}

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
	result, err := h.rosterChecks.call(ctx, key, func(ctx context.Context, sessions []string) (map[string]rosterAuthorization, error) {
		return h.fetchOnlineRosters(ctx, sessions, chatID, limit)
	})
	if err != nil {
		return 0, nil, err
	}
	if result.err == nil && result.Total == 0 {
		return 0, nil, grpcauth.ErrUnauthorized
	}
	return result.Total, result.Members, result.err
}

func (h *Hub) fetchOnlineRosters(ctx context.Context, sessions []string, chatID string, limit int) (map[string]rosterAuthorization, error) {
	if len(sessions) == 1 {
		session := sessions[0]
		return map[string]rosterAuthorization{session: h.fetchOnlineRoster(ctx, session, chatID, limit)}, nil
	}
	rosters, err := h.auth.BatchOnlineCountMembers(ctx, sessions, chatID, limit)
	if errors.Is(err, grpcauth.ErrOnlineCountBatchUnsupported) {
		return h.fetchOnlineRostersIndividually(ctx, sessions, chatID, limit), nil
	}
	results := make(map[string]rosterAuthorization, len(sessions))
	for session, roster := range rosters {
		results[session] = rosterAuthorization{OnlineCountRoster: roster}
	}
	return results, err
}

func (h *Hub) fetchOnlineRostersIndividually(ctx context.Context, sessions []string, chatID string, limit int) map[string]rosterAuthorization {
	rosters := make([]rosterAuthorization, len(sessions))
	var lookups sync.WaitGroup
	for i, session := range sessions {
		lookups.Go(func() {
			rosters[i] = h.fetchOnlineRoster(ctx, session, chatID, limit)
		})
	}
	lookups.Wait()
	results := make(map[string]rosterAuthorization, len(sessions))
	for i, session := range sessions {
		results[session] = rosters[i]
	}
	return results
}

func (h *Hub) fetchOnlineRoster(ctx context.Context, session, chatID string, limit int) rosterAuthorization {
	total, members, err := h.auth.OnlineCountMembers(ctx, session, chatID, limit)
	return rosterAuthorization{OnlineCountRoster: grpcauth.OnlineCountRoster{Total: total, Members: members}, err: err}
}
