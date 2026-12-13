package protection

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"testing"
)

func TestTransportInteroperability(t *testing.T) {
	read := func(path string) []byte {
		data, err := os.ReadFile("../../../contracts/fixtures/" + path + ".json")
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	var fixture struct{ Key, Command, Batch, Event string }
	if err := json.Unmarshal(read("transport"), &fixture); err != nil {
		t.Fatal(err)
	}
	transport, err := New(true, fixture.Key)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ purpose, encoded, file string }{
		{"live:group:example", fixture.Event, "valid/message-saved"},
		{"send", fixture.Command, "valid/send-command"},
		{"batch", fixture.Batch, "valid/send-batch-command"},
	} {
		plain, err := transport.Open(tc.purpose, tc.encoded)
		if err != nil || !bytes.Equal(plain, read(tc.file)) {
			t.Fatalf("open %s: %v", tc.file, err)
		}
		if _, err := transport.Open("live:group:other", tc.encoded); err == nil {
			t.Fatal("accepted wrong channel")
		}
	}
	body := read("valid/send-command")
	sealed, err := transport.SealCommand(false, body)
	if err != nil || bytes.Contains(sealed, body) {
		t.Fatalf("seal: %v", err)
	}
	encode := base64.StdEncoding.EncodeToString
	plain, err := transport.Open("send", encode(sealed))
	if err != nil || !bytes.Equal(body, plain) {
		t.Fatalf("round trip: %v", err)
	}
	sealed[len(sealed)-1] ^= 1
	if _, err := transport.Open("send", encode(sealed)); err == nil {
		t.Fatal("accepted tampered ciphertext")
	}
}
