package socket

import (
	"sync"
	"time"
)

const activityApplyInterval = 200 * time.Millisecond

type activityApplier struct {
	server  *Server
	mu      sync.Mutex
	pending map[*Connection]struct{}
}

func newActivityApplier(s *Server) *activityApplier {
	return &activityApplier{server: s, pending: make(map[*Connection]struct{})}
}

func (applier *activityApplier) mark(c *Connection) {
	applier.mu.Lock()
	defer applier.mu.Unlock()
	applier.pending[c] = struct{}{}
}

func (applier *activityApplier) forget(c *Connection) {
	applier.mu.Lock()
	defer applier.mu.Unlock()
	delete(applier.pending, c)
}

func (applier *activityApplier) applyPending() {
	applier.mu.Lock()
	batch := applier.pending
	applier.pending = make(map[*Connection]struct{})
	applier.mu.Unlock()
	for connection := range batch {
		connection.applyActivity()
	}
}

func (applier *activityApplier) run() {
	ticker := time.NewTicker(activityApplyInterval)
	defer ticker.Stop()
	for {
		select {
		case <-applier.server.ctx.Done():
			return
		case <-ticker.C:
			applier.applyPending()
		}
	}
}
