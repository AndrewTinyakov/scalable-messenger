package socket

import (
	"context"
	"errors"
	"time"

	"messenger/ws/internal/protocol"
)

var errCommandCapacity = errors.New("command capacity reached")

type commandClass uint8

const (
	commandSend commandClass = iota
	commandSubscription
)

var commandClasses = [...]commandClass{commandSend, commandSubscription}

func classifyCommand(frame protocol.FrameType) commandClass {
	if frame == protocol.FrameSend || frame == protocol.FrameSendBatch {
		return commandSend
	}
	return commandSubscription
}

func (class commandClass) String() string {
	if class == commandSend {
		return "send"
	}
	return "subscription"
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
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == lifecycleClosed {
		return context.Canceled
	}
	load := &c.commandLoad[command.class]
	if !load.fits(bytes) || !c.server.commands.pools[command.class].admit(bytes) {
		return errCommandCapacity
	}
	load.charge(bytes)
	c.commands = append(c.commands, command)
	if c.commandState == commandIdle {
		c.scheduleHeadLocked()
	}
	return nil
}

func (c *Connection) scheduleHeadLocked() {
	pool := c.server.commands.pools[c.commands[0].class]
	c.commandState = commandQueued
	c.queuedIn = pool
	pool.push(c)
}

func (c *Connection) takeHead(pool *commandPool) (queuedCommand, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.state == lifecycleClosed || c.commandState != commandQueued || c.queuedIn != pool {
		return queuedCommand{}, false
	}
	command := c.commands[0]
	c.commands[0] = queuedCommand{}
	c.commands = c.commands[1:]
	c.commandState = commandRunning
	c.queuedIn = nil
	return command, true
}

func (c *Connection) finishCommand(pool *commandPool, command queuedCommand) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.commandLoad[command.class].refund(command.bytes)
	pool.refund(command.bytes)
	if c.state == lifecycleActive && len(c.commands) > 0 {
		c.scheduleHeadLocked()
		return
	}
	c.commandState = commandIdle
}

func (c *Connection) clearCommandsLocked() {
	if c.commandState == commandQueued {
		c.queuedIn.remove(c)
		c.queuedIn = nil
		c.commandState = commandIdle
	}
	for _, command := range c.commands {
		c.commandLoad[command.class].refund(command.bytes)
		c.server.commands.pools[command.class].refund(command.bytes)
	}
	c.commands = nil
}
