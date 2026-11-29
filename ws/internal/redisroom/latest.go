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
	"messenger/ws/internal/protocol"
)

const maxLatestRevokedUsers = 500

var streamIDPattern = regexp.MustCompile(`^[0-9]+-[0-9]+$`)

func LatestChannel(room string) string { return "messenger:{" + room + "}:latest" }

func validLatestRoom(room string) bool {
	namespace, id, found := strings.Cut(room, ":")
	return found && namespace != "" && !strings.ContainsAny(room, "{} \n\r\t") && protocol.ValidULID(id)
}

func latestFeed(room string) feed {
	return feed{room: room, channel: LatestChannel(room), decode: decodeLatest}
}

func decodeLatest(payload string) (Live, error) {
	envelope, err := messagecodec.Decode[struct {
		Epoch                 string                   `json:"epoch"`
		StreamID              string                   `json:"streamId"`
		PreviousStreamID      *string                  `json:"previousStreamId"`
		GroupPublicationOrder string                   `json:"groupPublicationOrder"`
		Data                  json.RawMessage          `json:"data"`
		Control               *messaging.LatestControl `json:"control"`
		UserIDs               []string                 `json:"userIds"`
	}]([]byte(payload))
	if err != nil {
		return Live{}, fmt.Errorf("decode latest envelope: %w", err)
	}
	if envelope.Epoch == "" || !streamIDPattern.MatchString(envelope.StreamID) || envelope.PreviousStreamID == nil ||
		(*envelope.PreviousStreamID != "" && !streamIDPattern.MatchString(*envelope.PreviousStreamID)) {
		return Live{}, errors.New("incomplete latest envelope")
	}
	update := latest.Update{Epoch: envelope.Epoch, StreamID: envelope.StreamID, PreviousStreamID: *envelope.PreviousStreamID}
	switch {
	case envelope.Control != nil && envelope.Data != nil:
		return Live{}, errors.New("latest envelope carries data and a control")
	case envelope.Control != nil && *envelope.Control == messaging.LatestControlRevoke:
		if len(envelope.UserIDs) == 0 || len(envelope.UserIDs) > maxLatestRevokedUsers {
			return Live{}, errors.New("invalid latest revocation")
		}
		for _, id := range envelope.UserIDs {
			if !protocol.ValidULID(id) {
				return Live{}, errors.New("invalid latest revocation user")
			}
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

func (c *Client) RunLatest(ctx context.Context, room string, ready func(), consume func(latest.Update)) error {
	if !validLatestRoom(room) {
		return errors.New("invalid latest room")
	}
	listener, err := c.subs.Subscribe(ctx, latestFeed(room))
	if err != nil {
		return err
	}
	defer listener.Close()
	ready()
	for {
		live, err := listener.Receive(ctx)
		if err != nil {
			return err
		}
		consume(live.Latest)
	}
}
