package rabbitmq

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"messenger/ws/internal/messagecodec"
	"messenger/ws/internal/messaging"
	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protection"
	"messenger/ws/internal/protocol"
)

var ErrUnknownOutcome = errors.New("publish outcome unknown")
var ErrRejected = errors.New("publish rejected")
var ErrClosed = errors.New("publisher closed")

const maxPublishBodyBytes = 64 << 10
const maxPublisherBytes = 8 << 20

const (
	requestQueued int32 = iota
	requestPublishing
	requestCancelled
)

type publishRequest struct {
	ctx       context.Context
	route     string
	messageID string
	kind      string
	body      []byte
	bytes     int
	result    chan error
	state     atomic.Int32
	queuedAt  time.Time
}

type publisherState uint8

const (
	publisherOpen publisherState = iota
	publisherClosed
)

type Publisher struct {
	protection     *protection.Transport
	reservation    int
	topology       messaging.Topology
	metrics        atomic.Pointer[monitoring.Metrics]
	urls           []string
	nextURL        int
	reconnect      *reconnectGate
	workers        []*publishWorker
	confirmTimeout time.Duration
	itemLimit      int
	byteLimit      int
	mu             sync.Mutex
	state          publisherState
	pendingItems   int
	pendingBytes   int
	capacity       chan struct{}
	ctx            context.Context
	cancel         context.CancelFunc
	active         sync.WaitGroup
	owned          sync.WaitGroup
	sequence       atomic.Uint64
	nextWorker     atomic.Uint64
	closeOnce      sync.Once
}

func New(urls []string, concurrency int, confirmTimeout time.Duration) (*Publisher, error) {
	return NewConfigured(urls, concurrency, confirmTimeout, messaging.DefaultPartitions, nil)
}

func NewConfigured(urls []string, concurrency int, confirmTimeout time.Duration, partitions int, transport *protection.Transport) (*Publisher, error) {
	if partitions < 1 || partitions > messaging.MaxPartitions || len(urls) == 0 || concurrency < 1 || confirmTimeout <= 0 {
		return nil, errors.New("invalid RabbitMQ publisher configuration")
	}
	ctx, cancel := context.WithCancel(context.Background())
	reservation := maxPublishBodyBytes
	if transport != nil {
		reservation += protection.Overhead
	}
	byteLimit := maxPublisherBytes
	if concurrency < maxPublisherBytes/reservation {
		byteLimit = concurrency * reservation
	}
	p := &Publisher{
		protection: transport, reservation: reservation,
		topology: messaging.Topology{Partitions: partitions},
		urls:     append([]string(nil), urls...), reconnect: newReconnectGate(), confirmTimeout: confirmTimeout,
		itemLimit: concurrency, byteLimit: byteLimit, capacity: make(chan struct{}), ctx: ctx, cancel: cancel,
	}
	setupCtx, stop := context.WithTimeout(ctx, confirmTimeout)
	defer stop()
	slot, err := p.newChannel(setupCtx)
	if err != nil {
		cancel()
		return nil, err
	}
	for i := range min(3, concurrency) {
		worker := &publishWorker{publisher: p, jobs: make(chan *publishRequest, concurrency)}
		if i == 0 {
			worker.connect(slot)
		}
		p.workers = append(p.workers, worker)
	}
	for _, worker := range p.workers {
		p.owned.Add(1)
		go worker.run()
	}
	return p, nil
}

func (p *Publisher) Publish(ctx context.Context, command protocol.SendCommand) error {
	route := p.topology.RouteForTarget(command.SenderID, command.ChatID, command.RecipientID)
	return p.publish(ctx, route, command.RequestID, "", len(command.Body), command.Wire())
}

func (p *Publisher) PublishBatch(ctx context.Context, command protocol.SendBatchCommand) error {
	if len(command.Items) == 0 {
		return fmt.Errorf("%w: empty send batch", ErrRejected)
	}
	bodyBytes := 0
	for _, item := range command.Items {
		bodyBytes += len(item.Body)
	}
	route := p.topology.RouteForTarget(command.SenderID, command.ChatID, command.RecipientID)
	return p.publish(ctx, route, command.Items[0].RequestID, messaging.SendBatchMessageType, bodyBytes, command.Wire())
}

func (p *Publisher) publish(ctx context.Context, route, messageID, kind string, bodyBytes int, wire any) error {
	p.mu.Lock()
	if p.state == publisherClosed {
		p.mu.Unlock()
		return ErrClosed
	}
	p.active.Add(1)
	p.mu.Unlock()
	defer p.active.Done()
	ctx, cancel := context.WithTimeout(ctx, p.confirmTimeout)
	defer cancel()
	if bodyBytes > maxPublishBodyBytes {
		return fmt.Errorf("%w: command exceeds publication byte limit", ErrRejected)
	}
	request := &publishRequest{
		ctx: ctx, route: route, messageID: messageID, kind: kind, bytes: p.reservation, result: make(chan error, 1),
	}
	reserveStarted := time.Now()
	reserveErr := p.reserve(request)
	if metrics := p.metrics.Load(); metrics != nil {
		outcome := monitoring.PublishStageReady
		if reserveErr != nil {
			outcome = monitoring.PublishStageFailed
		}
		metrics.ObservePublishCapacityWait(time.Since(reserveStarted), outcome)
	}
	if reserveErr != nil {
		return reserveErr
	}
	body, err := messagecodec.Encode(wire)
	if err != nil {
		p.finish(request, err)
		return err
	}
	if len(body) > maxPublishBodyBytes {
		err := fmt.Errorf("%w: command exceeds publication byte limit", ErrRejected)
		p.finish(request, err)
		return err
	}
	body, err = p.protection.SealCommand(kind == messaging.SendBatchMessageType, body)
	if err != nil {
		p.finish(request, err)
		return err
	}
	request.body = body
	p.mu.Lock()
	p.pendingBytes -= request.bytes - len(body)
	request.bytes = len(body)
	close(p.capacity)
	p.capacity = make(chan struct{})
	if p.state == publisherClosed {
		p.mu.Unlock()
		p.finish(request, ErrClosed)
		return ErrClosed
	}
	worker := p.workers[(p.nextWorker.Add(1)-1)%uint64(len(p.workers))]
	request.queuedAt = time.Now()
	worker.jobs <- request
	p.mu.Unlock()
	select {
	case err := <-request.result:
		return err
	case <-ctx.Done():
		if request.state.CompareAndSwap(requestQueued, requestCancelled) {
			return ctx.Err()
		}
		return fmt.Errorf("%w: %w", ErrUnknownOutcome, ctx.Err())
	case <-p.ctx.Done():
		if request.state.CompareAndSwap(requestQueued, requestCancelled) {
			return ErrClosed
		}
		return fmt.Errorf("%w: %w", ErrUnknownOutcome, p.ctx.Err())
	}
}

func (p *Publisher) reserve(request *publishRequest) error {
	for {
		p.mu.Lock()
		if p.state == publisherClosed {
			p.mu.Unlock()
			return ErrClosed
		}
		if err := request.ctx.Err(); err != nil {
			p.mu.Unlock()
			return err
		}
		if p.pendingItems < p.itemLimit && p.pendingBytes+request.bytes <= p.byteLimit {
			p.pendingItems++
			p.pendingBytes += request.bytes
			p.mu.Unlock()
			return nil
		}
		capacity := p.capacity
		p.mu.Unlock()
		select {
		case <-capacity:
		case <-request.ctx.Done():
			return request.ctx.Err()
		case <-p.ctx.Done():
			return ErrClosed
		}
	}
}

func (p *Publisher) finish(request *publishRequest, err error) {
	p.mu.Lock()
	p.pendingItems--
	p.pendingBytes -= request.bytes
	close(p.capacity)
	p.capacity = make(chan struct{})
	p.mu.Unlock()
	request.result <- err
}

func (p *Publisher) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		p.state = publisherClosed
		p.cancel()
		p.mu.Unlock()
		p.owned.Wait()
		p.active.Wait()
	})
	return nil
}

func (p *Publisher) SetMetrics(metrics *monitoring.Metrics) { p.metrics.Store(metrics) }

type brokerEvent string

const (
	brokerConnectAttempt  brokerEvent = "rabbit_connect_attempt"
	brokerConnected       brokerEvent = "rabbit_connected"
	brokerConnectFailed   brokerEvent = "rabbit_connect_failed"
	brokerConnectDeferred brokerEvent = "rabbit_connect_deferred"
	brokerChannelFailed   brokerEvent = "rabbit_channel_failed"
)

func (p *Publisher) recordBroker(event brokerEvent) {
	if metrics := p.metrics.Load(); metrics != nil {
		metrics.BrokerEvents.WithLabelValues(string(event)).Inc()
	}
}

func (p *Publisher) observeQueueWait(request *publishRequest, outcome monitoring.PublishStageOutcome) {
	if metrics := p.metrics.Load(); metrics != nil {
		metrics.ObservePublishQueueWait(time.Since(request.queuedAt), outcome)
	}
}
