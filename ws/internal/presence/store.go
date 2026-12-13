package presence

import (
	"context"
	"time"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/protocol"
	"messenger/ws/internal/redisroom"
)

type Store interface {
	SetPresence(context.Context, string, map[string]bool) map[string]error
	PresenceSnapshot(context.Context, []string) (map[string]redisroom.PresenceState, map[int]int64, error)
	SubscribePresence(context.Context, int) (Feed, error)
	PresenceGatewayUsers(context.Context, string, uint64) ([]string, uint64, error)
	ForgetPresenceGateway(context.Context, string) error
	FencePresenceGateway(context.Context, string) error
	RetirePresenceGateway(context.Context, string, []string) error
	ExpirePresenceLeases(context.Context, []int) (int64, error)
}

type Feed interface {
	Receive(context.Context) (redisroom.Live, error)
	Close() error
}

type Authorizer interface {
	PresenceVisibility(context.Context, string, []string) (map[string]grpcauth.Visibility, error)
	OnlineCountMembers(context.Context, string, string, int) (int, []string, error)
	BatchOnlineCountMembers(context.Context, []string, string, int) (map[string]grpcauth.OnlineCountRoster, error)
}

type LastSeenRecorder interface {
	RecordLastSeen(context.Context, []grpcauth.LastSeen) error
}

type Watcher interface {
	Enqueue(protocol.Event) bool
	PresenceSession() string
	PresenceVisible() bool
	Closed() bool
}

type Config struct {
	Grace          time.Duration
	Timeout        time.Duration
	GrantTTL       time.Duration
	Linger         time.Duration
	FlushInterval  time.Duration
	HotWatchers    int
	HotInterval    time.Duration
	MaxWatched     int
	MaxCountGroup  int
	Background     int
	LastSeenFlush  time.Duration
	LastSeenMinGap time.Duration
	LastSeenActive time.Duration
	LeaseSweep     time.Duration
	LeaseBuckets   int
}

func DefaultConfig() Config {
	return Config{
		Grace: 2 * time.Second, Timeout: 3 * time.Second, GrantTTL: 15 * time.Minute, Linger: 30 * time.Second,
		FlushInterval: 200 * time.Millisecond, HotWatchers: 500, HotInterval: 3 * time.Second,
		MaxWatched: 500, MaxCountGroup: 200, Background: 16,
		LastSeenFlush: 5 * time.Second, LastSeenMinGap: time.Minute, LastSeenActive: 10 * time.Minute,
		LeaseSweep: 5 * time.Second, LeaseBuckets: 16,
	}
}

type redisStore struct{ *redisroom.Client }

func RedisStore(client *redisroom.Client) Store { return redisStore{client} }

func (s redisStore) SubscribePresence(ctx context.Context, bucket int) (Feed, error) {
	feed, err := s.Client.SubscribePresence(ctx, bucket)
	if err != nil {
		return nil, err
	}
	return feed, nil
}
