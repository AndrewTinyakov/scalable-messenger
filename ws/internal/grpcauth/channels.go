package grpcauth

import (
	"context"
	"errors"
	"fmt"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	authorization "messenger/ws/internal/generated/grpc"
)

func (c *Client) AuthorizeChannels(ctx context.Context, sessionID string, channels []string) (map[string]bool, error) {
	response, err := c.service.AuthorizeChannels(ctx, &authorization.AuthorizeChannelsRequest{SessionId: sessionID, Channels: channels})
	if err != nil {
		switch status.Code(err) {
		case codes.PermissionDenied, codes.Unauthenticated, codes.NotFound, codes.InvalidArgument:
			return nil, ErrUnauthorized
		}
		return nil, fmt.Errorf("authorize channels: %w", err)
	}
	requested := make(map[string]bool, len(channels))
	for _, channel := range channels {
		requested[channel] = true
	}
	authorized := make(map[string]bool, len(response.AuthorizedChannels))
	for _, channel := range response.AuthorizedChannels {
		if !requested[channel] || authorized[channel] {
			return nil, errors.New("invalid channel authorization response")
		}
		authorized[channel] = true
	}
	return authorized, nil
}
