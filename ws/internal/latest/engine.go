package latest

import (
	"errors"
	"fmt"
	"hash/fnv"
	"sync"
	"time"

	"messenger/ws/internal/protocol"
)

var (
	ErrInvalidWindow = errors.New("latest window outside the allowed range")
	ErrLimit         = errors.New("latest subscription limit")
	ErrClosed        = errors.New("latest engine closed")
	ErrDenied        = errors.New("latest authorization denied")
)

type Reason string

const (
	ReasonRevoked Reason = "revoked"
	ReasonClosed  Reason = "closed"
)

type Subscriber interface {
	UserID() string
	SessionID() string
	DeliverLatest(*protocol.EventFrame)
}

type Runtime interface {
	StartFeed(channel string, feed uint64)
	StopFeed(channel string, feed uint64)
	Authorize(AuthRequest)
}

type Observer interface {
	ObserveLatest(Outcome, int)
}

type Config struct {
	Tick          time.Duration
	MinWindow     time.Duration
	MaxWindow     time.Duration
	Lease         time.Duration
	PerSubscriber int
	PerNode       int
	MaxDataBytes  int
	MaxFrameBytes int
	RetryMin      time.Duration
	RetryMax      time.Duration
	SweepInterval time.Duration
}

func (config Config) validate() error {
	if config.Tick <= 0 || config.MinWindow < config.Tick || config.MaxWindow < config.MinWindow || config.MaxWindow%config.Tick != 0 ||
		config.Lease <= 0 || config.PerSubscriber <= 0 || config.PerNode < config.PerSubscriber || config.MaxDataBytes <= 0 ||
		config.MaxFrameBytes < config.MaxDataBytes+1024 || config.RetryMin <= 0 || config.RetryMax < config.RetryMin || config.SweepInterval <= 0 {
		return fmt.Errorf("invalid latest configuration %+v", config)
	}
	return nil
}

type subscriptionState uint8

const (
	subscriptionPending subscriptionState = iota
	subscriptionActive
	subscriptionPaused
	subscriptionRemoved
)

type feedState uint8

const (
	feedConnecting feedState = iota
	feedReady
)

type engineState uint8

const (
	engineOpen engineState = iota
	engineClosed
)

type subscription struct {
	subscriber   *subscriber
	channel      *channel
	window       time.Duration
	state        subscriptionState
	sent         uint64
	sentAt       time.Time
	gap          bool
	due          int64
	authorizedAt time.Time
	authQueued   bool
	authRequest  uint64
}

type subscriber struct {
	sink          Subscriber
	subscriptions map[string]*subscription
	frameTick     int64
	authQueue     map[*subscription]struct{}
	inFlight      uint64
	retryAt       time.Time
	retryDelay    time.Duration
}

type channel struct {
	name          string
	phase         uint32
	feed          uint64
	feedState     feedState
	generation    uint64
	epoch         string
	streamID      string
	data          []byte
	counter       uint64
	subscriptions map[*subscription]struct{}
}

type Engine struct {
	mu          sync.Mutex
	config      Config
	runtime     Runtime
	observer    Observer
	state       engineState
	channels    map[string]*channel
	subscribers map[Subscriber]*subscriber
	total       int
	buckets     map[int64][]*subscription
	auths       map[uint64]*pendingAuthorization
	nextFeed    uint64
	nextAuth    uint64
	nextSweep   time.Time
}

func New(config Config, runtime Runtime, observer Observer) (*Engine, error) {
	if err := config.validate(); err != nil {
		return nil, err
	}
	if runtime == nil || observer == nil {
		return nil, errors.New("latest engine needs a runtime and an observer")
	}
	return &Engine{
		config: config, runtime: runtime, observer: observer,
		channels: make(map[string]*channel), subscribers: make(map[Subscriber]*subscriber),
		buckets: make(map[int64][]*subscription), auths: make(map[uint64]*pendingAuthorization),
	}, nil
}

func (e *Engine) Window(requested time.Duration) (time.Duration, error) {
	if requested == 0 {
		requested = e.config.MaxWindow
	}
	if requested < e.config.MinWindow || requested > e.config.MaxWindow {
		return 0, ErrInvalidWindow
	}
	if remainder := requested % e.config.Tick; remainder != 0 {
		requested += e.config.Tick - remainder
	}
	return requested, nil
}

func (e *Engine) Watch(sink Subscriber, requested time.Duration, channels []string, now time.Time) error {
	window, err := e.Window(requested)
	if err != nil {
		return err
	}
	if len(channels) > e.config.PerSubscriber {
		return ErrLimit
	}
	wanted := make(map[string]bool, len(channels))
	for _, name := range channels {
		wanted[name] = true
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.state == engineClosed {
		return ErrClosed
	}
	s := e.subscribers[sink]
	if s == nil {
		if len(wanted) == 0 {
			return nil
		}
		s = &subscriber{sink: sink, subscriptions: make(map[string]*subscription), frameTick: -1, authQueue: make(map[*subscription]struct{})}
	}
	removed, added := 0, 0
	for name := range s.subscriptions {
		if !wanted[name] {
			removed++
		}
	}
	for name := range wanted {
		if s.subscriptions[name] == nil {
			added++
		}
	}
	if e.total-removed+added > e.config.PerNode {
		return ErrLimit
	}
	e.subscribers[sink] = s
	for name, sub := range s.subscriptions {
		if !wanted[name] {
			e.removeLocked(sub, "")
		}
	}
	for name := range wanted {
		if sub := s.subscriptions[name]; sub != nil {
			if sub.window != window {
				sub.window = window
				if sub.due != 0 {
					sub.due = 0
					e.scheduleLocked(sub, now)
				}
			}
			continue
		}
		e.addLocked(s, name, window)
	}
	if len(s.subscriptions) == 0 {
		delete(e.subscribers, sink)
		return nil
	}
	e.subscribers[sink] = s
	e.dispatchLocked(s, now)
	return nil
}

func (e *Engine) addLocked(s *subscriber, name string, window time.Duration) {
	ch := e.channels[name]
	if ch == nil {
		e.nextFeed++
		hash := fnv.New32a()
		_, _ = hash.Write([]byte(name))
		ch = &channel{name: name, phase: hash.Sum32(), feed: e.nextFeed, subscriptions: make(map[*subscription]struct{})}
		e.channels[name] = ch
		e.runtime.StartFeed(name, ch.feed)
	}
	sub := &subscription{subscriber: s, channel: ch, window: window, state: subscriptionPending, sent: ch.counter}
	ch.subscriptions[sub] = struct{}{}
	s.subscriptions[name] = sub
	e.total++
	if ch.feedState == feedReady {
		e.queueLocked(sub)
	}
}

func (e *Engine) RemoveSubscriber(sink Subscriber) {
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.subscribers[sink]
	if s == nil {
		return
	}
	for _, sub := range s.subscriptions {
		e.removeLocked(sub, "")
	}
	delete(e.subscribers, sink)
}

func (e *Engine) removeLocked(sub *subscription, reason Reason) {
	if sub.state == subscriptionRemoved {
		return
	}
	sub.state = subscriptionRemoved
	sub.due = 0
	s, ch := sub.subscriber, sub.channel
	delete(ch.subscriptions, sub)
	delete(s.subscriptions, ch.name)
	delete(s.authQueue, sub)
	e.total--
	if reason != "" {
		e.observer.ObserveLatest(outcomeForReason(reason), 1)
		if frame, err := unsubscribedFrame(ch.name, reason); err == nil {
			s.sink.DeliverLatest(frame)
		}
	}
	if len(ch.subscriptions) == 0 && e.channels[ch.name] == ch {
		delete(e.channels, ch.name)
		e.runtime.StopFeed(ch.name, ch.feed)
	}
	if len(s.subscriptions) == 0 && e.subscribers[s.sink] == s {
		delete(e.subscribers, s.sink)
	}
}

func (e *Engine) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.state = engineClosed
	for _, ch := range e.channels {
		e.runtime.StopFeed(ch.name, ch.feed)
	}
	clear(e.channels)
	clear(e.subscribers)
	clear(e.buckets)
	clear(e.auths)
	e.total = 0
}

type Counts struct {
	Pending int
	Active  int
	Paused  int
}

func (e *Engine) Counts() Counts {
	e.mu.Lock()
	defer e.mu.Unlock()
	var counts Counts
	for _, s := range e.subscribers {
		for _, sub := range s.subscriptions {
			switch sub.state {
			case subscriptionPending:
				counts.Pending++
			case subscriptionActive:
				counts.Active++
			case subscriptionPaused:
				counts.Paused++
			}
		}
	}
	return counts
}
