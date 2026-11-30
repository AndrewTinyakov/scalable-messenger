package socket

import (
	"context"

	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protocol"
)

type activityApplyState uint8

const (
	activityApplied activityApplyState = iota
	activityPending
)

type connectionPresence struct {
	started        bool
	active         bool
	reportedActive bool
	apply          activityApplyState
}

func (c *Connection) PresenceSession() string { return c.session.SessionID }

func (c *Connection) PresenceVisible() bool { return c.visible.Load() }

func (c *Connection) Closed() bool { return c.ctx.Err() != nil }

func (c *Connection) startPresence() {
	c.mu.Lock()
	if c.state == lifecycleClosed {
		c.mu.Unlock()
		return
	}
	c.presence = connectionPresence{started: true, active: true, reportedActive: true}
	c.server.tracker.SetActive(c.session.UserID, true)
	c.mu.Unlock()
	cfg := c.server.config
	c.Enqueue(protocol.Event{Type: protocol.EventPresenceConfig, Version: 1, IdleAfterHiddenMS: int(cfg.IdleAfterHidden.Milliseconds()), IdleAfterInputMS: int(cfg.IdleAfterInput.Milliseconds()), ReleaseAfterHiddenMS: int(cfg.ReleaseAfterHidden.Milliseconds())})
}

func (c *Connection) stopPresence() {
	c.server.activity.forget(c)
	c.server.watchers.Remove(c)
	c.mu.Lock()
	if c.presence.active {
		c.server.tracker.SetActive(c.session.UserID, false)
	}
	c.presence = connectionPresence{}
	c.mu.Unlock()
}

func (c *Connection) reportActivity(active, visible bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == lifecycleClosed || !c.presence.started {
		return
	}
	c.presence.reportedActive = active
	c.visible.Store(visible)
	if c.presence.apply == activityApplied {
		c.presence.apply = activityPending
		c.server.activity.mark(c)
	}
}

func (c *Connection) applyActivity() {
	c.mu.Lock()
	c.presence.apply = activityApplied
	if c.state == lifecycleClosed || !c.presence.started {
		c.mu.Unlock()
		return
	}
	if active := c.presence.reportedActive; c.presence.active != active {
		c.presence.active = active
		c.server.tracker.SetActive(c.session.UserID, active)
	}
	c.mu.Unlock()
	c.server.watchers.ApplyVisibility(c)
}

func (c *Connection) allowWatch(ctx context.Context) error {
	allowed, err := c.server.watchLimiter.AllowPresenceWatch(ctx, c.session.UserID)
	if err != nil {
		return monitoring.AtCommandStage(monitoring.WatchAdmission, err)
	}
	if !allowed {
		return errRateLimited
	}
	return nil
}

func (c *Connection) watchPresence(base context.Context, f protocol.Frame) error {
	ctx, cancel := context.WithTimeout(base, c.server.config.APITimeout)
	defer cancel()
	if len(f.Add) > 0 {
		if err := c.allowWatch(ctx); err != nil {
			return err
		}
	}
	return c.server.watchers.Watch(ctx, c, f.Add, f.Remove, f.Reset)
}

func (c *Connection) watchOnlineCount(base context.Context, chatID string) error {
	ctx, cancel := context.WithTimeout(base, c.server.config.APITimeout)
	defer cancel()
	if chatID != "" {
		if err := c.allowWatch(ctx); err != nil {
			return err
		}
	}
	return c.server.watchers.WatchOnlineCount(ctx, c, chatID)
}
