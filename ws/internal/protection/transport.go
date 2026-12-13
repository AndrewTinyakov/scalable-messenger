package protection

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
)

const saltBytes = 24
const Overhead = saltBytes + 16

type Transport struct {
	key [32]byte
}

func New(enabled bool, key string) (*Transport, error) {
	if !enabled && key == "" {
		return nil, nil
	}
	raw, err := hex.DecodeString(key)
	if !enabled || err != nil || len(raw) != 32 {
		return nil, errors.New("invalid messenger transport key configuration")
	}
	return &Transport{key: [32]byte(raw)}, nil
}

func (t *Transport) aead(purpose string, salt []byte) (cipher.AEAD, error) {
	mac := hmac.New(sha256.New, t.key[:])
	mac.Write([]byte(purpose + ":" + hex.EncodeToString(salt)))
	block, err := aes.NewCipher(mac.Sum(nil))
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (t *Transport) SealCommand(batch bool, body []byte) ([]byte, error) {
	if t == nil {
		return body, nil
	}
	context := "send"
	if batch {
		context = "batch"
	}
	purpose := "messenger-v1:" + context
	out := make([]byte, saltBytes, len(body)+Overhead)
	if _, err := rand.Read(out); err != nil {
		return nil, err
	}
	aead, err := t.aead(purpose, out)
	if err != nil {
		return nil, err
	}
	return aead.Seal(out, out[:aead.NonceSize()], body, []byte(purpose)), nil
}

func (t *Transport) Open(channel, encoded string) ([]byte, error) {
	data, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(data) < Overhead {
		return nil, errors.New("invalid sealed publication")
	}
	purpose := "messenger-v1:" + channel
	aead, err := t.aead(purpose, data[:saltBytes])
	if err != nil {
		return nil, err
	}
	return aead.Open(nil, data[:aead.NonceSize()], data[saltBytes:], []byte(purpose))
}
