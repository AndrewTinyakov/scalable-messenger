package redisroom

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"messenger/ws/internal/latest"
	"messenger/ws/internal/protection"
)

func readLatestFixture(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile("../../../contracts/fixtures/valid/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestLatestEnvelopeDecodesSharedFixtures(t *testing.T) {
	value, err := decodeLatest(readLatestFixture(t, "latest-envelope.json"))
	if err != nil {
		t.Fatal(err)
	}
	if value.Latest.Epoch == "" || value.Latest.StreamID != "1732874130123-0" || value.Latest.PreviousStreamID != "1732874129000-0" || value.Latest.Control != latest.ControlNone {
		t.Fatalf("decoded cursor = %+v", value.Latest)
	}
	var data map[string]string
	if err := json.Unmarshal(value.Latest.Data, &data); err != nil || data["sequence"] != "42" || strings.Contains(string(value.Latest.Data), "\n") {
		t.Fatalf("decoded data = %s (%v)", value.Latest.Data, err)
	}
	revoke, err := decodeLatest(readLatestFixture(t, "latest-envelope-revoke.json"))
	if err != nil || revoke.Latest.Control != latest.ControlRevoke || len(revoke.Latest.UserIDs) != 1 || revoke.Latest.Data != nil {
		t.Fatalf("decoded revocation = %+v (%v)", revoke.Latest, err)
	}
	stale, err := decodeLatest(readLatestFixture(t, "latest-envelope-stale.json"))
	if err != nil || !stale.Latest.Stale || stale.Latest.Data != nil || stale.Latest.Control != latest.ControlNone || stale.Latest.StreamID != "1732874130125-0" {
		t.Fatalf("decoded stale marker = %+v (%v)", stale.Latest, err)
	}
}

func TestSealedLatestAuthenticatesRoomAndRestoresPreview(t *testing.T) {
	raw, err := os.ReadFile("../../../contracts/fixtures/transport.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ Key, Latest string }
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	transport, err := protection.New(true, fixture.Key)
	if err != nil {
		t.Fatal(err)
	}
	const room = "group:01ARZ3NDEKTSV4RRFFQ69G5FAV"
	payload := `{"epoch":"e","streamId":"2-0","previousStreamId":"1-0","sealed":"` + fixture.Latest + `"}`
	live, err := decodeProtectedLatest(room, payload, transport)
	if err != nil {
		t.Fatal(err)
	}
	want, err := decodeLatest(readLatestFixture(t, "latest-envelope.json"))
	if err != nil || string(live.Latest.Data) != string(want.Latest.Data) {
		t.Fatalf("latest preview = %s, expected shared fixture (%v)", live.Latest.Data, err)
	}
	if _, err := decodeProtectedLatest("user:01ARZ3NDEKTSV4RRFFQ69G5FAV", payload, transport); err == nil {
		t.Fatal("accepted latest preview for a different room")
	}
}

func TestLatestEnvelopeRejectsMalformedPublications(t *testing.T) {
	cursor := `"epoch":"e","streamId":"2-0","previousStreamId":"1-0"`
	for name, payload := range map[string]string{
		"missing previous":     `{"epoch":"e","streamId":"2-0"}`,
		"invalid stream":       `{"epoch":"e","streamId":"two","previousStreamId":""}`,
		"data and control":     `{` + cursor + `,"data":{},"control":"CLOSE"}`,
		"revoke without users": `{` + cursor + `,"control":"REVOKE"}`,
		"users without revoke": `{` + cursor + `,"control":"CLOSE","userIds":["01BX5ZZKBKACTAV9WEVGEMMVS0"]}`,
		"invalid user":         `{` + cursor + `,"control":"REVOKE","userIds":["nope"]}`,
		"unknown control":      `{` + cursor + `,"control":"EXPIRE"}`,
		"scalar data":          `{` + cursor + `,"data":"text"}`,
		"unknown field":        `{` + cursor + `,"event":{}}`,
		"null data":            `{` + cursor + `,"data":null}`,
		"zero order":           `{` + cursor + `,"groupPublicationOrder":"0"}`,
		"empty order":          `{` + cursor + `,"groupPublicationOrder":""}`,
		"text order":           `{` + cursor + `,"groupPublicationOrder":"next"}`,
		"repeated user":        `{` + cursor + `,"control":"REVOKE","userIds":["01BX5ZZKBKACTAV9WEVGEMMVS0","01BX5ZZKBKACTAV9WEVGEMMVS0"]}`,
		"false stale":          `{` + cursor + `,"stale":false}`,
		"null stale":           `{` + cursor + `,"stale":null}`,
		"stale data":           `{` + cursor + `,"stale":true,"data":{}}`,
		"stale control":        `{` + cursor + `,"stale":true,"control":"CLOSE"}`,
		"stale revocation":     `{` + cursor + `,"stale":true,"control":"REVOKE","userIds":["01BX5ZZKBKACTAV9WEVGEMMVS0"]}`,
	} {
		if _, err := decodeLatest(payload); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if value, err := decodeLatest(`{` + cursor + `}`); err != nil || value.Latest.Data != nil || value.Latest.Control != latest.ControlNone {
		t.Fatalf("cursor-only envelope = %+v (%v)", value.Latest, err)
	}
	if value, err := decodeLatest(`{` + cursor + `,"control":"CLOSE"}`); err != nil || value.Latest.Control != latest.ControlClose {
		t.Fatalf("close envelope = %+v (%v)", value.Latest, err)
	}
}

func TestLatestFeedReceivesTheCompanionChannelAfterReadiness(t *testing.T) {
	client, _ := connectionTestClients(t)
	room := "group:01ARZ3NDEKTSV4RRFFQ69G5FAV"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ready := make(chan latest.Cursor, 1)
	updates := make(chan latest.Update, 1)
	done := make(chan error, 1)
	if err := client.redis.XAdd(ctx, &redis.XAddArgs{Stream: StreamKey(room), ID: "7-1", Values: []string{"event", "{}"}}).Err(); err != nil {
		t.Fatal(err)
	}
	if err := client.redis.Set(ctx, EpochKey(room), "epoch-tail", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.redis.Del(context.Background(), StreamKey(room), EpochKey(room)) })
	go func() {
		done <- client.RunLatest(ctx, room, func(tail latest.Cursor) { ready <- tail }, func(update latest.Update) { updates <- update })
	}()
	select {
	case tail := <-ready:
		if tail != (latest.Cursor{Epoch: "epoch-tail", StreamID: "7-1"}) {
			t.Fatalf("ready cursor = %+v, want the room's stream tail", tail)
		}
	case <-ctx.Done():
		t.Fatal("latest feed never became ready")
	}
	if count, err := client.redis.SPublish(ctx, LatestChannel(room), readLatestFixture(t, "latest-envelope.json")).Result(); err != nil || count != 1 {
		t.Fatalf("SPUBLISH reached %d subscribers (%v)", count, err)
	}
	select {
	case update := <-updates:
		if update.StreamID != "1732874130123-0" || len(update.Data) == 0 {
			t.Fatalf("update = %+v", update)
		}
	case <-ctx.Done():
		t.Fatal("latest update not received")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("latest feed did not stop")
	}
	if err := client.RunLatest(context.Background(), "group:{01ARZ3NDEKTSV4RRFFQ69G5FAV}", func(latest.Cursor) {}, func(latest.Update) {}); err == nil {
		t.Fatal("accepted a room with a hash tag")
	}
}
