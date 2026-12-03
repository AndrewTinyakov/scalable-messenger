package redisroom

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"messenger/ws/internal/roomname"
)

const presenceScriptPrelude = `local prefix=ARGV[1]
local t=redis.call('TIME')
local nowMicros=t[1]*1000000+t[2]
local nowMillis=math.floor(nowMicros/1000)
local function online(key)
  for _,field in ipairs(redis.call('HKEYS',key)) do
    if string.sub(field,1,2)=='g:' then return true end
  end
  return false
end
local function contribute(userID,gateway,on)
  local key=prefix..'u:'..userID
  local before=online(key)
  if on then redis.call('HSET',key,'g:'..gateway,1) else redis.call('HDEL',key,'g:'..gateway) end
  local after=online(key)
  if before==after then return 0 end
  local version=math.max((tonumber(redis.call('HGET',key,'v')) or 0)+1,nowMicros)
  redis.call('HSET',key,'v',string.format('%.0f',version))
  local seen=tonumber(redis.call('HGET',key,'ls')) or 0
  if after then
    redis.call('PERSIST',key)
  else
    seen=nowMillis
    redis.call('HSET',key,'ls',seen)
    redis.call('PEXPIRE',key,ARGV[2])
  end
  local seq=redis.call('INCR',prefix..'seq')
  redis.call('SPUBLISH',prefix..'live',cjson.encode({u=userID,v=string.format('%.0f',version),s=seq,o=after,l=seen}))
  return 1
end
local function expire(limit)
  local due=redis.call('ZRANGEBYSCORE',prefix..'leases','-inf',nowMillis,'LIMIT',0,limit)
  for _,member in ipairs(due) do
    redis.call('ZREM',prefix..'leases',member)
    local split=string.find(member,'|',1,true)
    if split then contribute(string.sub(member,split+1),string.sub(member,1,split-1),false) end
  end
  return #due
end
redis.call('ZREMRANGEBYSCORE',prefix..'retired','-inf',nowMillis)
`

var (
	setPresenceScript = redis.NewScript(presenceScriptPrelude + `
local gateway,userID=ARGV[4],ARGV[5]
if redis.call('ZSCORE',prefix..'retired',gateway) then return -1 end
local changed
if ARGV[6]=='1' then
  redis.call('ZADD',prefix..'leases',nowMillis+tonumber(ARGV[7]),gateway..'|'..userID)
  changed=contribute(userID,gateway,true)
else
  redis.call('ZREM',prefix..'leases',gateway..'|'..userID)
  changed=contribute(userID,gateway,false)
end
expire(tonumber(ARGV[3]))
return changed`)
	retirePresenceScript = redis.NewScript(presenceScriptPrelude + `
local gateway=ARGV[4]
redis.call('ZADD',prefix..'retired',nowMillis+tonumber(ARGV[5]),gateway)
for i=6,#ARGV do
  redis.call('ZREM',prefix..'leases',gateway..'|'..ARGV[i])
  contribute(ARGV[i],gateway,false)
end
expire(tonumber(ARGV[3]))
return 1`)
	expirePresenceScript = redis.NewScript(presenceScriptPrelude + `
return expire(tonumber(ARGV[3]))`)
)

const (
	presenceStateTTLMillis = 30 * 24 * 60 * 60 * 1000
	PresenceLease          = 30 * time.Minute
	presenceRetiredFence   = 24 * time.Hour
	presenceExpireLimit    = 16
)

var ErrPresenceFenced = errors.New("presence writer retired")

type PresenceState struct {
	Online   bool
	Version  int64
	LastSeen int64
}

func presenceStateKey(bucket int, userID string) string {
	return presenceBucketPrefix(bucket) + "u:" + userID
}

func presenceSeqKey(bucket int) string {
	return presenceBucketPrefix(bucket) + "seq"
}

func presenceBucketPrefix(bucket int) string {
	return "messenger:{" + roomname.PresenceBucket(bucket) + "}:"
}

func presenceBucketKeys(bucket int) []string {
	prefix := presenceBucketPrefix(bucket)
	return []string{prefix + "seq", prefix + "leases", prefix + "retired"}
}

func presenceScriptArgs(bucket int, extra ...any) []any {
	return append([]any{presenceBucketPrefix(bucket), presenceStateTTLMillis, presenceExpireLimit}, extra...)
}

func presenceGatewayKey(gateway string) string {
	return "messenger:presence:gateway:{" + gateway + "}:users"
}

func (c *Client) SetPresence(ctx context.Context, gateway string, active map[string]bool) map[string]error {
	index := presenceGatewayKey(gateway)
	failed := make(map[string]error)
	var online []any
	for userID, on := range active {
		if on {
			online = append(online, userID)
		}
	}
	if len(online) > 0 {
		if err := c.redis.SAdd(ctx, index, online...).Err(); err != nil {
			for _, userID := range online {
				failed[userID.(string)] = err
			}
		}
	}
	pipe := c.redis.Pipeline()
	commands := make(map[string]*redis.Cmd, len(active))
	for userID, on := range active {
		if failed[userID] != nil {
			continue
		}
		b := roomname.PresenceBucketOf(userID)
		value := "0"
		if on {
			value = "1"
		}
		keys := append([]string{presenceStateKey(b, userID)}, presenceBucketKeys(b)...)
		commands[userID] = setPresenceScript.Eval(ctx, pipe, keys, presenceScriptArgs(b, gateway, userID, value, PresenceLease.Milliseconds())...)
	}
	_, _ = pipe.Exec(ctx)
	var cleared []any
	for userID, command := range commands {
		result, err := command.Int64()
		switch {
		case err != nil && !errors.Is(err, redis.Nil):
			failed[userID] = err
		case result < 0:
			failed[userID] = ErrPresenceFenced
		case !active[userID]:
			cleared = append(cleared, userID)
		}
	}
	if len(cleared) > 0 {
		if err := c.redis.SRem(ctx, index, cleared...).Err(); err != nil {
			for _, userID := range cleared {
				failed[userID.(string)] = err
			}
		}
	}
	return failed
}

func (c *Client) FencePresenceGateway(ctx context.Context, gateway string) error {
	until := time.Now().Add(presenceRetiredFence).UnixMilli()
	pipe := c.redis.Pipeline()
	commands := make([]*redis.IntCmd, 0, roomname.PresenceBuckets)
	for b := range roomname.PresenceBuckets {
		commands = append(commands, pipe.ZAdd(ctx, presenceBucketPrefix(b)+"retired", redis.Z{Score: float64(until), Member: gateway}))
	}
	_, _ = pipe.Exec(ctx)
	for _, command := range commands {
		if err := command.Err(); err != nil {
			return fmt.Errorf("fence presence gateway: %w", err)
		}
	}
	return nil
}

func (c *Client) RetirePresenceGateway(ctx context.Context, gateway string, users []string) error {
	byBucket := make(map[int][]any)
	for _, userID := range users {
		b := roomname.PresenceBucketOf(userID)
		byBucket[b] = append(byBucket[b], userID)
	}
	pipe := c.redis.Pipeline()
	commands := make([]*redis.Cmd, 0, len(byBucket))
	for b, bucketUsers := range byBucket {
		args := append([]any{gateway, presenceRetiredFence.Milliseconds()}, bucketUsers...)
		commands = append(commands, retirePresenceScript.Eval(ctx, pipe, presenceBucketKeys(b), presenceScriptArgs(b, args...)...))
	}
	_, _ = pipe.Exec(ctx)
	for _, command := range commands {
		if err := command.Err(); err != nil {
			return fmt.Errorf("retire presence gateway: %w", err)
		}
	}
	return nil
}

func (c *Client) ExpirePresenceLeases(ctx context.Context, buckets []int) (int64, error) {
	pipe := c.redis.Pipeline()
	commands := make([]*redis.Cmd, 0, len(buckets))
	for _, b := range buckets {
		commands = append(commands, expirePresenceScript.Eval(ctx, pipe, presenceBucketKeys(b), presenceScriptArgs(b)...))
	}
	_, _ = pipe.Exec(ctx)
	var expired int64
	for _, command := range commands {
		count, err := command.Int64()
		if err != nil {
			return expired, fmt.Errorf("expire presence leases: %w", err)
		}
		expired += count
	}
	return expired, nil
}

func (c *Client) PresenceGatewayUsers(ctx context.Context, gateway string, cursor uint64) ([]string, uint64, error) {
	return c.redis.SScan(ctx, presenceGatewayKey(gateway), cursor, "", 500).Result()
}

func (c *Client) ForgetPresenceGateway(ctx context.Context, gateway string) error {
	return c.redis.Del(ctx, presenceGatewayKey(gateway)).Err()
}

func (c *Client) PresenceSnapshot(ctx context.Context, userIDs []string) (map[string]PresenceState, map[int]int64, error) {
	pipe := c.redis.Pipeline()
	states := make(map[string]*redis.MapStringStringCmd, len(userIDs))
	seqs := make(map[int]*redis.StringCmd)
	for _, userID := range userIDs {
		b := roomname.PresenceBucketOf(userID)
		states[userID] = pipe.HGetAll(ctx, presenceStateKey(b, userID))
		if seqs[b] == nil {
			seqs[b] = pipe.Get(ctx, presenceSeqKey(b))
		}
	}
	if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, redis.Nil) {
		return nil, nil, fmt.Errorf("presence snapshot: %w", err)
	}
	result := make(map[string]PresenceState, len(states))
	for userID, command := range states {
		state, err := decodePresenceState(command.Val())
		if err != nil {
			return nil, nil, err
		}
		result[userID] = state
	}
	sequences := make(map[int]int64, len(seqs))
	for b, command := range seqs {
		value, err := command.Int64()
		if err != nil && !errors.Is(err, redis.Nil) {
			return nil, nil, fmt.Errorf("presence sequence: %w", err)
		}
		sequences[b] = value
	}
	return result, sequences, nil
}

func decodePresenceState(fields map[string]string) (PresenceState, error) {
	var state PresenceState
	var err error
	for field, value := range fields {
		switch {
		case strings.HasPrefix(field, "g:"):
			state.Online = true
		case field == "v":
			state.Version, err = strconv.ParseInt(value, 10, 64)
		case field == "ls":
			state.LastSeen, err = strconv.ParseInt(value, 10, 64)
		}
		if err != nil {
			return PresenceState{}, fmt.Errorf("decode presence state: %w", err)
		}
	}
	return state, nil
}

func (c *Client) SubscribePresence(ctx context.Context, bucket int) (*Listener, error) {
	return c.Subscribe(ctx, roomname.PresenceBucket(bucket))
}
