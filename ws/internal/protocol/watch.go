package protocol

import (
	"errors"
	"regexp"
	"strings"
)

type WatchMode string

const WatchLatest WatchMode = "latest"

const (
	MaxLatestChannels           = 100
	MaxLatestWindowMilliseconds = 1000
	LatestChannelSuffix         = ":latest"
)

var latestChannelPattern = regexp.MustCompile(`^([a-z]{1,32}):([0-7][0-9A-HJKMNP-TV-Z]{25}):latest$`)

func LatestChannelRoom(channel string) (namespace, room string, valid bool) {
	match := latestChannelPattern.FindStringSubmatch(channel)
	if match == nil {
		return "", "", false
	}
	return match[1], strings.TrimSuffix(channel, LatestChannelSuffix), true
}

func validateWatchFrame(f Frame) error {
	if f.Mode != WatchLatest || f.Channels == nil || len(f.Channels) > MaxLatestChannels || (f.RequestID != "" && !ValidULID(f.RequestID)) {
		return errors.New("invalid watch")
	}
	seen := make(map[string]bool, len(f.Channels))
	for _, channel := range f.Channels {
		if _, _, valid := LatestChannelRoom(channel); !valid || seen[channel] {
			return errors.New("invalid watch channel")
		}
		seen[channel] = true
	}
	return nil
}
