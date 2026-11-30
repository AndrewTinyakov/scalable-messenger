package socket

import (
	"context"
	"errors"
	"time"

	"messenger/ws/internal/monitoring"
	"messenger/ws/internal/protocol"
)

var errCommandCapacity = errors.New("command capacity reached")

type commandClass uint8

const (
	commandSend commandClass = iota
	commandSubscription
	commandPresence
)

var commandClasses = [...]commandClass{commandSend, commandSubscription, commandPresence}

type commandLane uint8

const (
	laneOrdered commandLane = iota
	lanePresence
)

var commandLanes = [...]commandLane{laneOrdered, lanePresence}

type commandLaneState struct {
	commands []queuedCommand
	state    commandState
	queuedIn *commandPool
}

func classifyCommand(frame protocol.FrameType) commandClass {
	switch frame {
	case protocol.FrameSend, protocol.FrameSendBatch:
		return commandSend
	case protocol.FrameWatchPresence, protocol.FrameWatchOnline:
		return commandPresence
	default:
		return commandSubscription
	}
}

func (class commandClass) lane() commandLane {
	if class == commandPresence {
		return lanePresence
	}
	return laneOrdered
}

func (class commandClass) budgetClass() commandClass {
	if class == commandPresence {
		return commandSubscription
	}
	return class
}

func (class commandClass) String() string {
	switch class {
	case commandSend:
		return "send"
	case commandPresence:
		return "presence"
	default:
		return "subscription"
	}
}

type commandBudget struct {
	maxItems int
	maxBytes int
	items    int
	bytes    int
}

func splitBudget(items, bytes int) [len(commandClasses)]commandBudget {
	return [len(commandClasses)]commandBudget{
		commandSend:         {maxItems: items / 2, maxBytes: bytes / 2},
		commandSubscription: {maxItems: items - items/2, maxBytes: bytes - bytes/2},
	}
}

func (budget *commandBudget) fits(bytes int) bool {
	return budget.items < budget.maxItems && bytes <= budget.maxBytes-budget.bytes
}

func (budget *commandBudget) charge(bytes int) {
	budget.items++
	budget.bytes += bytes
}

func (budget *commandBudget) refund(bytes int) {
	budget.items--
	budget.bytes -= bytes
}

type queuedCommand struct {
	frame    protocol.Frame
	class    commandClass
	bytes    int
	deadline time.Time
	admitted time.Time
	readyAt  time.Time
}

func (command queuedCommand) observeWaits(metrics *monitoring.Metrics, outcome monitoring.CommandWaitOutcome, until time.Time) {
	kind := monitoring.CommandKind(command.frame.Type)
	if command.readyAt.IsZero() {
		metrics.ObservePredecessorWait(kind, outcome, until.Sub(command.admitted))
		return
	}
	metrics.ObservePredecessorWait(kind, outcome, command.readyAt.Sub(command.admitted))
	metrics.ObserveReadyWait(kind, outcome, until.Sub(command.readyAt))
}

func (c *Connection) enqueueCommand(frame protocol.Frame, bytes int) error {
	timeout := c.server.config.APITimeout
	if classifyCommand(frame.Type) == commandSend {
		timeout = c.server.config.ConfirmTimeout
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	now := time.Now()
	command := queuedCommand{frame: frame, class: classifyCommand(frame.Type), bytes: bytes, deadline: now.Add(timeout), admitted: now}
	budget := command.class.budgetClass()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == lifecycleClosed {
		return context.Canceled
	}
	command.admitted = time.Now()
	load := &c.commandLoad[budget]
	if !load.fits(bytes) || !c.server.commands.pools[budget].admit(bytes) {
		return errCommandCapacity
	}
	load.charge(bytes)
	lane := &c.lanes[command.class.lane()]
	lane.commands = append(lane.commands, command)
	if lane.state == commandIdle {
		c.scheduleHeadLocked(lane)
	}
	return nil
}

func (c *Connection) scheduleHeadLocked(lane *commandLaneState) {
	pool := c.server.commands.pools[lane.commands[0].class]
	lane.commands[0].readyAt = time.Now()
	lane.state = commandQueued
	lane.queuedIn = pool
	pool.push(c)
}

func (c *Connection) takeHead(pool *commandPool) (queuedCommand, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	lane := &c.lanes[pool.class.lane()]
	if c.state == lifecycleClosed || lane.state != commandQueued || lane.queuedIn != pool {
		return queuedCommand{}, false
	}
	command := lane.commands[0]
	lane.commands[0] = queuedCommand{}
	lane.commands = lane.commands[1:]
	lane.state = commandRunning
	lane.queuedIn = nil
	return command, true
}

func (c *Connection) finishCommand(pool *commandPool, command queuedCommand) {
	c.mu.Lock()
	defer c.mu.Unlock()
	budget := command.class.budgetClass()
	c.commandLoad[budget].refund(command.bytes)
	c.server.commands.pools[budget].refund(command.bytes)
	lane := &c.lanes[pool.class.lane()]
	if c.state == lifecycleActive && len(lane.commands) > 0 {
		c.scheduleHeadLocked(lane)
		return
	}
	lane.state = commandIdle
}

func (c *Connection) clearCommandsLocked() {
	now := time.Now()
	for index := range c.lanes {
		lane := &c.lanes[index]
		if lane.state == commandQueued {
			lane.queuedIn.remove(c)
			lane.queuedIn = nil
			lane.state = commandIdle
		}
		for _, command := range lane.commands {
			budget := command.class.budgetClass()
			c.commandLoad[budget].refund(command.bytes)
			c.server.commands.pools[budget].refund(command.bytes)
			command.observeWaits(c.server.metrics, monitoring.CommandWaitClosed, now)
		}
		lane.commands = nil
	}
}
