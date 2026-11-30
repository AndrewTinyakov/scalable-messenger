package monitoring

import (
	"context"
	"errors"
	"net"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"messenger/ws/internal/protocol"
)

type CommandStage string

const (
	CommandHandling       CommandStage = "handling"
	CommandQueue          CommandStage = "command_queue"
	SendAdmission         CommandStage = "send_admission"
	WatchAdmission        CommandStage = "watch_admission"
	SubscriptionAdmission CommandStage = "subscription_admission"
	GroupAuthorization    CommandStage = "group_authorization"
	GroupReauthorization  CommandStage = "group_reauthorization"
	RoomJoin              CommandStage = "room_join"
	PresenceAuthorization CommandStage = "presence_authorization"
	PresenceFeed          CommandStage = "presence_feed"
	PresenceSnapshot      CommandStage = "presence_snapshot"
	LatestWatch           CommandStage = "latest_watch"
)

var commandDependencyStages = map[protocol.FrameType][]CommandStage{
	protocol.FrameSend:          {SendAdmission},
	protocol.FrameSendBatch:     {SendAdmission},
	protocol.FrameSubscribe:     {SubscriptionAdmission, GroupAuthorization, GroupReauthorization, RoomJoin},
	protocol.FrameSubscribeMany: {SubscriptionAdmission, GroupAuthorization, GroupReauthorization, RoomJoin},
	protocol.FrameUnsubscribe:   nil,
	protocol.FrameWatch:         {WatchAdmission, LatestWatch},
	protocol.FrameWatchPresence: {WatchAdmission, PresenceAuthorization, PresenceFeed, PresenceSnapshot},
	protocol.FrameWatchOnline:   {WatchAdmission, PresenceAuthorization, PresenceFeed, PresenceSnapshot},
}

type dependencyFailureReason string

const (
	dependencyDeadline    dependencyFailureReason = "deadline_exceeded"
	dependencyCanceled    dependencyFailureReason = "canceled"
	dependencyUnavailable dependencyFailureReason = "unavailable"
	dependencyExhausted   dependencyFailureReason = "resource_exhausted"
	dependencyInternal    dependencyFailureReason = "internal"
	dependencyTimeout     dependencyFailureReason = "network_timeout"
	dependencyOther       dependencyFailureReason = "other"
)

func (m *GatewayMetrics) initializeDependencyFailures() {
	initialize := func(operation string, stages ...CommandStage) {
		for _, stage := range append(stages, CommandQueue, CommandHandling) {
			for _, reason := range [...]dependencyFailureReason{dependencyDeadline, dependencyCanceled, dependencyUnavailable,
				dependencyExhausted, dependencyInternal, dependencyTimeout, dependencyOther} {
				m.dependencyFailures.WithLabelValues(operation, string(stage), string(reason))
			}
		}
	}
	for operation, stages := range commandDependencyStages {
		initialize(string(operation), stages...)
	}
	initialize("other")
}

type commandFailure struct {
	stage CommandStage
	cause error
}

func (failure commandFailure) Error() string { return failure.cause.Error() }

func (failure commandFailure) Unwrap() error { return failure.cause }

func AtCommandStage(stage CommandStage, err error) error {
	if err == nil {
		return nil
	}
	return commandFailure{stage: stage, cause: err}
}

func (m *GatewayMetrics) RecordDependencyFailure(operation protocol.FrameType, err error) {
	stage := CommandHandling
	var failure commandFailure
	if errors.As(err, &failure) {
		stage = failure.stage
	}
	m.dependencyFailures.WithLabelValues(dependencyOperation(operation), string(stage), string(dependencyReason(err))).Inc()
}

func dependencyOperation(operation protocol.FrameType) string {
	if _, known := commandDependencyStages[operation]; known {
		return string(operation)
	}
	return "other"
}

func dependencyReason(err error) dependencyFailureReason {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return dependencyDeadline
	case errors.Is(err, context.Canceled):
		return dependencyCanceled
	}
	switch status.Code(err) {
	case codes.DeadlineExceeded:
		return dependencyDeadline
	case codes.Canceled:
		return dependencyCanceled
	case codes.Unavailable:
		return dependencyUnavailable
	case codes.ResourceExhausted:
		return dependencyExhausted
	case codes.Internal:
		return dependencyInternal
	}
	var network net.Error
	if errors.As(err, &network) && network.Timeout() {
		return dependencyTimeout
	}
	return dependencyOther
}
