package redisroom

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"messenger/ws/internal/roomname"
)

func TestPresencePublishesOnlyAccountTransitions(t *testing.T) {
	first, second := connectionTestClients(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	user := fmt.Sprintf("presence-%d", time.Now().UnixNano())
	bucket := roomname.PresenceBucketOf(user)
	t.Cleanup(func() { first.redis.Del(context.Background(), presenceStateKey(bucket, user)) })
	listener, err := second.SubscribePresence(ctx, bucket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	next := func() map[string]any {
		t.Helper()
		for {
			live, err := listener.Receive(ctx)
			if err != nil {
				t.Fatal(err)
			}
			var event map[string]any
			if err := json.Unmarshal([]byte(live.Raw), &event); err != nil {
				t.Fatal(err)
			}
			if event["u"] == user {
				return event
			}
		}
	}
	set := func(gateway string, active bool) {
		t.Helper()
		if failed := first.SetPresence(ctx, gateway, map[string]bool{user: active}); len(failed) > 0 {
			t.Fatal(failed)
		}
	}
	set("a", true)
	online := next()
	if online["o"] != true {
		t.Fatalf("first transition = %v", online)
	}
	set("b", true)
	set("a", false)
	set("a", false)
	if states, _, err := first.PresenceSnapshot(ctx, []string{user}); err != nil || !states[user].Online {
		t.Fatalf("after clearing gateway a = %+v, %v, want still online through gateway b", states[user], err)
	}
	set("b", false)
	offline := next()
	if offline["o"] != false || offline["l"].(float64) <= 0 || offline["s"].(float64) <= online["s"].(float64) || offline["v"].(string) <= online["v"].(string) {
		t.Fatalf("offline transition = %v after %v", offline, online)
	}
	states, sequences, err := first.PresenceSnapshot(ctx, []string{user})
	if err != nil {
		t.Fatal(err)
	}
	if state := states[user]; state.Online || state.LastSeen == 0 || state.Version == 0 || sequences[bucket] != int64(offline["s"].(float64)) {
		t.Fatalf("snapshot = %+v, %v", state, sequences)
	}
	if ttl := first.redis.PTTL(ctx, presenceStateKey(bucket, user)).Val(); ttl <= 0 {
		t.Fatalf("offline state ttl = %v, want expiry", ttl)
	}
}

func presenceTestUsers(t *testing.T, client *Client, count int) ([]string, int) {
	t.Helper()
	prefix := fmt.Sprintf("fence-%d-", time.Now().UnixNano())
	bucket := roomname.PresenceBucketOf(prefix + "0")
	users := []string{prefix + "0"}
	for i := 1; len(users) < count; i++ {
		if candidate := fmt.Sprintf("%s%d", prefix, i); roomname.PresenceBucketOf(candidate) == bucket {
			users = append(users, candidate)
		}
	}
	t.Cleanup(func() {
		ctx := context.Background()
		for _, user := range users {
			client.redis.Del(ctx, presenceStateKey(bucket, user))
		}
	})
	return users, bucket
}

func presenceTestGateway(t *testing.T, client *Client, bucket int) string {
	t.Helper()
	gateway := fmt.Sprintf("gw-%d", time.Now().UnixNano())
	t.Cleanup(func() {
		ctx := context.Background()
		prefix := presenceBucketPrefix(bucket)
		client.redis.ZRem(ctx, prefix+"retired", gateway)
		members, _ := client.redis.ZRange(ctx, prefix+"leases", 0, -1).Result()
		for _, member := range members {
			if len(member) > len(gateway) && member[:len(gateway)+1] == gateway+"|" {
				client.redis.ZRem(ctx, prefix+"leases", member)
			}
		}
		client.redis.Del(ctx, presenceGatewayKey(gateway))
	})
	return gateway
}

func onlineState(t *testing.T, client *Client, user string) bool {
	t.Helper()
	states, _, err := client.PresenceSnapshot(context.Background(), []string{user})
	if err != nil {
		t.Fatal(err)
	}
	return states[user].Online
}

func TestRetiredGatewayCannotRecreatePresenceAndOtherGatewaysKeepTheirs(t *testing.T) {
	client, _ := connectionTestClients(t)
	ctx := context.Background()
	users, bucket := presenceTestUsers(t, client, 2)
	alice, bob := users[0], users[1]
	retired, survivor := presenceTestGateway(t, client, bucket), presenceTestGateway(t, client, bucket)
	if failed := client.SetPresence(ctx, retired, map[string]bool{alice: true, bob: true}); len(failed) > 0 {
		t.Fatal(failed)
	}
	if failed := client.SetPresence(ctx, survivor, map[string]bool{bob: true}); len(failed) > 0 {
		t.Fatal(failed)
	}
	if err := client.RetirePresenceGateway(ctx, retired, []string{alice, bob}); err != nil {
		t.Fatal(err)
	}
	if onlineState(t, client, alice) || !onlineState(t, client, bob) {
		t.Fatal("retirement must clear only the retired gateway's contributions")
	}
	failed := client.SetPresence(ctx, retired, map[string]bool{alice: true})
	if !errors.Is(failed[alice], ErrPresenceFenced) {
		t.Fatalf("delayed write after retirement = %v, want the fence", failed)
	}
	if onlineState(t, client, alice) {
		t.Fatal("a delayed write from a retired gateway brought the user back online")
	}
}

func TestExpiredContributionClearsPresenceWithoutTheGatewayIndex(t *testing.T) {
	client, _ := connectionTestClients(t)
	ctx := context.Background()
	users, bucket := presenceTestUsers(t, client, 2)
	orphan, active := users[0], users[1]
	gone, live := presenceTestGateway(t, client, bucket), presenceTestGateway(t, client, bucket)
	if failed := client.SetPresence(ctx, gone, map[string]bool{orphan: true}); len(failed) > 0 {
		t.Fatal(failed)
	}
	if err := client.ForgetPresenceGateway(ctx, gone); err != nil {
		t.Fatal(err)
	}
	leases := presenceBucketPrefix(bucket) + "leases"
	client.redis.ZAdd(ctx, leases, redis.Z{Score: 1, Member: gone + "|" + orphan})
	if failed := client.SetPresence(ctx, live, map[string]bool{active: true}); len(failed) > 0 {
		t.Fatal(failed)
	}
	if onlineState(t, client, orphan) {
		t.Fatal("a normal write in the bucket left an expired contribution online")
	}
	if !onlineState(t, client, active) {
		t.Fatal("the live gateway's write was lost")
	}
	client.redis.ZAdd(ctx, leases, redis.Z{Score: 1, Member: live + "|" + active})
	expired, err := client.ExpirePresenceLeases(ctx, []int{bucket})
	if err != nil || expired != 1 {
		t.Fatalf("expired = %d, %v, want the one due contribution", expired, err)
	}
	if onlineState(t, client, active) {
		t.Fatal("the lease sweep left an expired contribution online")
	}
}

func TestFencedGatewayCannotWriteAUserItNeverIndexed(t *testing.T) {
	client, _ := connectionTestClients(t)
	ctx := context.Background()
	users, bucket := presenceTestUsers(t, client, 1)
	gateway := presenceTestGateway(t, client, bucket)
	t.Cleanup(func() {
		for b := range roomname.PresenceBuckets {
			client.redis.ZRem(context.Background(), presenceBucketPrefix(b)+"retired", gateway)
		}
	})
	if err := client.FencePresenceGateway(ctx, gateway); err != nil {
		t.Fatal(err)
	}
	failed := client.SetPresence(ctx, gateway, map[string]bool{users[0]: true})
	if !errors.Is(failed[users[0]], ErrPresenceFenced) {
		t.Fatalf("delayed write for an unindexed user = %v, want the fence", failed)
	}
	if onlineState(t, client, users[0]) {
		t.Fatal("a fenced gateway brought an unindexed user online")
	}
}
