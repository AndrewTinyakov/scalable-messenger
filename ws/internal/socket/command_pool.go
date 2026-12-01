package socket

import (
	"container/list"
	"context"
	"sync"
	"time"

	"messenger/ws/internal/monitoring"
)

type commandPoolState uint8

const (
	commandPoolOpen commandPoolState = iota
	commandPoolClosed
)

type commandScheduler struct {
	pools [len(commandClasses)]*commandPool
}

type commandPool struct {
	server  *Server
	class   commandClass
	workers int
	mu      sync.Mutex
	wake    sync.Cond
	ready   list.List
	entries map[*Connection]*list.Element
	budget  commandBudget
	state   commandPoolState
}

func newCommandScheduler(s *Server, workers [len(commandClasses)]int, budgets [len(commandClasses)]commandBudget) *commandScheduler {
	scheduler := &commandScheduler{}
	for _, class := range commandClasses {
		pool := &commandPool{server: s, class: class, workers: workers[class], entries: make(map[*Connection]*list.Element), budget: budgets[class]}
		pool.wake.L = &pool.mu
		scheduler.pools[class] = pool
	}
	return scheduler
}

func (scheduler *commandScheduler) start(ctx context.Context, wg *sync.WaitGroup) {
	for _, pool := range scheduler.pools {
		for range pool.workers {
			wg.Add(1)
			go func() { defer wg.Done(); pool.run() }()
		}
		context.AfterFunc(ctx, pool.close)
	}
}

func (pool *commandPool) admit(bytes int) bool {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	if !pool.budget.fits(bytes) {
		return false
	}
	pool.budget.charge(bytes)
	pool.server.metrics.CommandItems.Inc()
	pool.server.metrics.CommandBytes.Add(float64(bytes))
	return true
}

func (pool *commandPool) refund(bytes int) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	pool.budget.refund(bytes)
	pool.server.metrics.CommandItems.Dec()
	pool.server.metrics.CommandBytes.Sub(float64(bytes))
}

func (pool *commandPool) push(connection *Connection) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	pool.entries[connection] = pool.ready.PushBack(connection)
	pool.wake.Signal()
}

func (pool *commandPool) remove(connection *Connection) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	if entry, queued := pool.entries[connection]; queued {
		pool.ready.Remove(entry)
		delete(pool.entries, connection)
	}
}

func (pool *commandPool) next() (*Connection, bool) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	for pool.ready.Len() == 0 && pool.state == commandPoolOpen {
		pool.wake.Wait()
	}
	if pool.state == commandPoolClosed {
		return nil, false
	}
	connection := pool.ready.Remove(pool.ready.Front()).(*Connection)
	delete(pool.entries, connection)
	return connection, true
}

func (pool *commandPool) close() {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	pool.state = commandPoolClosed
	pool.wake.Broadcast()
}

func (pool *commandPool) run() {
	for {
		connection, ok := pool.next()
		if !ok {
			return
		}
		picked := time.Now()
		command, ok := connection.takeHead(pool)
		if !ok {
			continue
		}
		pool.execute(connection, command, picked)
		connection.finishCommand(pool, command)
	}
}

func (pool *commandPool) execute(connection *Connection, command queuedCommand, picked time.Time) {
	metrics := pool.server.metrics
	started := time.Now()
	kind := monitoring.CommandKind(command.frame.Type)
	metrics.CommandWait.WithLabelValues(kind).Observe(started.Sub(command.admitted).Seconds())
	workers := metrics.CommandWorkers.WithLabelValues(pool.class.String())
	workers.Inc()
	ctx, cancel := context.WithDeadline(connection.ctx, command.deadline)
	err := monitoring.AtCommandStage(monitoring.CommandQueue, ctx.Err())
	outcome := monitoring.CommandWaitStarted
	if err != nil {
		outcome = monitoring.CommandWaitExpired
		if connection.ctx.Err() != nil {
			outcome = monitoring.CommandWaitClosed
		}
	}
	command.observeWaits(metrics, outcome, picked)
	if err == nil {
		err = connection.handleContext(ctx, command.frame)
	}
	cancel()
	workers.Dec()
	result := "success"
	if err != nil {
		result = "failed"
	}
	metrics.CommandService.WithLabelValues(kind, result).Observe(time.Since(started).Seconds())
	if err != nil && connection.ctx.Err() == nil {
		connection.handleError(err, command.frame)
	}
}
