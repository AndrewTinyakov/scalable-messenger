package protocol

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"
)

func TestWatchFrameDecodesSharedFixture(t *testing.T) {
	data, err := os.ReadFile("../../../contracts/fixtures/valid/watch-latest.json")
	if err != nil {
		t.Fatal(err)
	}
	frame, err := DecodeFrame(data)
	if err != nil {
		t.Fatal(err)
	}
	if frame.Type != FrameWatch || frame.Mode != WatchLatest || frame.Window != 1000 || len(frame.Channels) != 1 {
		t.Fatalf("decoded watch = %+v", frame)
	}
	namespace, room, valid := LatestChannelRoom(frame.Channels[0])
	if !valid || namespace != "group" || room != "group:01ARZ3NDEKTSV4RRFFQ69G5FAV" {
		t.Fatalf("channel room = %q %q %v", namespace, room, valid)
	}
}

func TestWatchFrameRejectsInvalidSets(t *testing.T) {
	channel := "group:01ARZ3NDEKTSV4RRFFQ69G5FAV:latest"
	many := make([]string, 101)
	for i := range many {
		many[i] = fmt.Sprintf("group:01ARZ3NDEKTSV4RRFFQ69G5F%02d:latest", i%100)
	}
	many[100] = "group:01ARZ3NDEKTSV4RRFFQ69G6000:latest"
	for name, frame := range map[string]map[string]any{
		"missing channels": {"type": "watch", "version": 1, "mode": "latest"},
		"null channels":    {"type": "watch", "version": 1, "mode": "latest", "channels": nil},
		"stream mode":      {"type": "watch", "version": 1, "mode": "stream", "channels": []string{channel}},
		"window too long":  {"type": "watch", "version": 1, "mode": "latest", "window": 1001, "channels": []string{channel}},
		"zero window":      {"type": "watch", "version": 1, "mode": "latest", "window": 0, "channels": []string{channel}},
		"fractional":       {"type": "watch", "version": 1, "mode": "latest", "window": 500.5, "channels": []string{channel}},
		"duplicate":        {"type": "watch", "version": 1, "mode": "latest", "channels": []string{channel, channel}},
		"live channel":     {"type": "watch", "version": 1, "mode": "latest", "channels": []string{"group:01ARZ3NDEKTSV4RRFFQ69G5FAV:live"}},
		"hash tag":         {"type": "watch", "version": 1, "mode": "latest", "channels": []string{"{group:01ARZ3NDEKTSV4RRFFQ69G5FAV}:latest"}},
		"too many":         {"type": "watch", "version": 1, "mode": "latest", "channels": many},
		"foreign field":    {"type": "watch", "version": 1, "mode": "latest", "channels": []string{channel}, "chatIds": []string{}},
		"bad request ID":   {"type": "watch", "version": 1, "mode": "latest", "channels": []string{channel}, "requestId": "request"},
		"empty request ID": {"type": "watch", "version": 1, "mode": "latest", "channels": []string{channel}, "requestId": ""},
	} {
		data, _ := json.Marshal(frame)
		if _, err := DecodeFrame(data); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if frame, err := DecodeFrame([]byte(`{"type":"watch","version":1,"mode":"latest","channels":[]}`)); err != nil || frame.Window != 0 {
		t.Fatalf("empty replacement set = %+v (%v)", frame, err)
	}
}
