package socket

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"messenger/ws/internal/grpcauth"
	"messenger/ws/internal/protocol"
	roomregistry "messenger/ws/internal/room"
	"messenger/ws/internal/roomname"
)

type removalReplayRooms struct{ raceRooms }

func (r *removalReplayRooms) Join(ctx context.Context, recipient roomregistry.Recipient, room, chatID, epoch, stream string) error {
	if epoch != "" && stream != "" {
		event := protocol.Event{Type: protocol.EventMemberRemoved, Version: 1, Room: room, ChatID: chatID, MemberID: raceChatID}
		frame, err := protocol.NewEventFrame(event)
		if err != nil {
			return err
		}
		if sink, ok := recipient.(interface {
			EnqueueJoinReplay(*protocol.EventFrame) (accepted, deduplicate bool)
		}); ok {
			sink.EnqueueJoinReplay(frame)
		} else {
			recipient.Enqueue(event)
		}
	}
	return r.raceRooms.Join(ctx, recipient, room, chatID, epoch, stream)
}

func TestGroupRemovalInJoinReplayDefersToFinalAuthorization(t *testing.T) {
	for _, allowed := range []bool{true, false} {
		name := "still authorized"
		if !allowed {
			name = "removed during catchup"
		}
		t.Run(name, func(t *testing.T) {
			rooms := &removalReplayRooms{}
			calls := 0
			connection := newRaceConnection(t, rooms, func(context.Context, string, string) (string, error) {
				calls++
				if calls == 2 && !allowed {
					return "", grpcauth.ErrUnauthorized
				}
				return roomname.Group(raceChatID), nil
			})
			subscription := protocol.Subscription{ChatID: raceChatID, Kind: protocol.ChatGroup, Epoch: "epoch", StreamID: "1-0"}
			err := connection.subscriptions.subscribeOne(subscription)
			if calls != 2 {
				t.Fatalf("authorization calls = %d, want a final check after replay", calls)
			}
			if !allowed {
				if !errors.Is(err, grpcauth.ErrUnauthorized) || connection.subscriptions.room(raceChatID) != "" || len(connection.out) != 0 {
					t.Fatalf("denied join: error=%v, room=%q, frames=%d", err, connection.subscriptions.room(raceChatID), len(connection.out))
				}
				return
			}
			if err != nil || len(connection.out) != 2 {
				t.Fatalf("authorized join: error=%v, frames=%d, want SQL recovery and subscribed", err, len(connection.out))
			}
			if first, second := (<-connection.out).frame.Event().Type, (<-connection.out).frame.Event().Type; first != protocol.EventRecoveryFailed || second != protocol.EventSubscribed {
				t.Fatalf("authorized join: %s then %s, want recovery_failed then subscribed", first, second)
			}
		})
	}
}

func TestLiveGroupRemovalOfAProvisionalGrantStillSignalsRecovery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		rooms := &raceRooms{}
		room := roomname.Group(raceChatID)
		connection := newRaceConnection(t, rooms, func(context.Context, string, string) (string, error) {
			return room, nil
		})
		rooms.onJoin = func() {
			grant := connection.subscriptions.groups[raceChatID]
			grant.Enqueue(protocol.Event{Type: protocol.EventMemberRemoved, Version: 1, Room: room, ChatID: raceChatID, MemberID: raceChatID})
		}
		frame := protocol.Frame{Type: protocol.FrameSubscribe, Kind: protocol.ChatGroup, ChatID: raceChatID}
		if err := connection.handle(frame); !errors.Is(err, grpcauth.ErrUnauthorized) || len(connection.out) != 0 {
			t.Fatalf("live removal during join: error=%v frames=%d", err, len(connection.out))
		}
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if len(connection.out) != 1 {
			t.Fatalf("queued %d frames, want one recovery signal", len(connection.out))
		}
		if event := (<-connection.out).frame.Event(); event.Type != protocol.EventSubscriptionExpired {
			t.Fatalf("queued frame = %s, want subscription_expired", event.Type)
		}
	})
}
