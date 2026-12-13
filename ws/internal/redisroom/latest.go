package redisroom

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"messenger/ws/internal/generated/messaging"
	"messenger/ws/internal/latest"
	"messenger/ws/internal/messagecodec"
	"messenger/ws/internal/protection"
	"messenger/ws/internal/protocol"
)

const maxLatestRevokedUsers = 500

var (
	streamIDPattern         = regexp.MustCompile(`^[0-9]+-[0-9]+$`)
	publicationOrderPattern = regexp.MustCompile(`^[1-9][0-9]*$`)
)

func LatestChannel(room string) string { return "messenger:{" + room + "}:latest" }

func validLatestRoom(room string) bool {
	namespace, id, found := strings.Cut(room, ":")
	return found && namespace != "" && !strings.ContainsAny(room, "{} \n\r\t") && protocol.ValidULID(id)
}

func latestFeed(room string) feed {
	return feed{room: room, channel: LatestChannel(room), decode: decodeLatest}
}

func decodeLatest(payload string) (Live, error) {
	return decodeProtectedLatest("", payload, nil)
}

func decodeProtectedLatest(room, payload string, transport *protection.Transport) (Live, error) {
	envelope, err := messagecodec.Decode[struct {
		Sealed                string                   `json:"sealed"`
		Epoch                 string                   `json:"epoch"`
		StreamID              string                   `json:"streamId"`
		PreviousStreamID      *string                  `json:"previousStreamId"`
		GroupPublicationOrder *string                  `json:"groupPublicationOrder"`
		Data                  json.RawMessage          `json:"data"`
		Control               *messaging.LatestControl `json:"control"`
		UserIDs               []string                 `json:"userIds"`
		Stale                 json.RawMessage          `json:"stale"`
	}]([]byte(payload))
	if err != nil {
		return Live{}, fmt.Errorf("decode latest envelope: %w", err)
	}
	if envelope.Epoch == "" || !streamIDPattern.MatchString(envelope.StreamID) || envelope.PreviousStreamID == nil ||
		(*envelope.PreviousStreamID != "" && !streamIDPattern.MatchString(*envelope.PreviousStreamID)) ||
		(envelope.GroupPublicationOrder != nil && !publicationOrderPattern.MatchString(*envelope.GroupPublicationOrder)) {
		return Live{}, errors.New("incomplete latest envelope")
	}
	if transport != nil {
		if envelope.Data != nil || envelope.Control != nil || envelope.UserIDs != nil || envelope.Stale != nil {
			return Live{}, errors.New("unexpected plaintext latest fields")
		}
		clear, err := transport.Open("latest:"+room, envelope.Sealed)
		if err != nil {
			return Live{}, err
		}
		compact, err := messagecodec.Decode[struct {
			Data    json.RawMessage          `json:"data"`
			Control *messaging.LatestControl `json:"control"`
			UserIDs []string                 `json:"userIds"`
			Stale   json.RawMessage          `json:"stale"`
		}](clear)
		if err != nil {
			return Live{}, err
		}
		envelope.Data, envelope.Control, envelope.UserIDs, envelope.Stale = compact.Data, compact.Control, compact.UserIDs, compact.Stale
	} else if envelope.Sealed != "" {
		return Live{}, errors.New("unexpected encrypted latest fields")
	}
	update := latest.Update{Epoch: envelope.Epoch, StreamID: envelope.StreamID, PreviousStreamID: *envelope.PreviousStreamID}
	switch {
	case envelope.Control != nil && envelope.Data != nil:
		return Live{}, errors.New("latest envelope carries data and a control")
	case envelope.Stale != nil && (string(envelope.Stale) != "true" || envelope.Data != nil || envelope.Control != nil || envelope.UserIDs != nil):
		return Live{}, errors.New("invalid latest stale marker")
	case envelope.Stale != nil:
		update.Stale = true
	case envelope.Control != nil && *envelope.Control == messaging.LatestControlRevoke:
		if len(envelope.UserIDs) == 0 || len(envelope.UserIDs) > maxLatestRevokedUsers {
			return Live{}, errors.New("invalid latest revocation")
		}
		seen := make(map[string]bool, len(envelope.UserIDs))
		for _, id := range envelope.UserIDs {
			if !protocol.ValidULID(id) || seen[id] {
				return Live{}, errors.New("invalid latest revocation user")
			}
			seen[id] = true
		}
		update.Control, update.UserIDs = latest.ControlRevoke, envelope.UserIDs
	case envelope.UserIDs != nil:
		return Live{}, errors.New("latest user IDs without a revocation")
	case envelope.Control != nil:
		update.Control = latest.ControlClose
	case envelope.Data != nil:
		if trimmed := bytes.TrimSpace(envelope.Data); len(trimmed) == 0 || trimmed[0] != '{' {
			return Live{}, errors.New("latest data must be an object")
		}
		var compact bytes.Buffer
		if err := json.Compact(&compact, envelope.Data); err != nil {
			return Live{}, fmt.Errorf("compact latest data: %w", err)
		}
		update.Data = compact.Bytes()
	}
	return Live{Latest: update}, nil
}

func (c *Client) RunLatest(ctx context.Context, room string, ready func(latest.Cursor), consume func(latest.Update)) error {
	if !validLatestRoom(room) {
		return errors.New("invalid latest room")
	}
	subscription := latestFeed(room)
	subscription.decode = func(payload string) (Live, error) { return decodeProtectedLatest(room, payload, c.protection) }
	listener, err := c.subs.Subscribe(ctx, subscription)
	if err != nil {
		return err
	}
	defer listener.Close()
	tail, err := c.redis.Eval(ctx, tailScript, []string{EpochKey(room), StreamKey(room)}).StringSlice()
	if err != nil {
		return fmt.Errorf("read latest room cursor: %w", err)
	}
	if len(tail) != 2 {
		return errors.New("invalid latest room cursor")
	}
	ready(latest.Cursor{Epoch: tail[0], StreamID: tail[1]})
	for {
		live, err := listener.Receive(ctx)
		if err != nil {
			return err
		}
		consume(live.Latest)
	}
}
