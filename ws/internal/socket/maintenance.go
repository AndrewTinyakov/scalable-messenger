package socket

import (
	"messenger/ws/internal/monitoring"
)

func (s *Server) startRuntime() {
	s.runtimeOnce.Do(func() {
		items := positiveInt(s.config.CommandQueueItems, 4096)
		bytes := positiveInt(s.config.CommandQueueBytes, 16777216)
		workers := [len(commandClasses)]int{
			commandSend:         positiveInt(s.config.SendWorkers, 2),
			commandSubscription: positiveInt(s.config.SubscriptionWorkers, 2),
			commandPresence:     positiveInt(s.config.PresenceWorkers, 2),
		}
		for resource, limit := range map[monitoring.CapacityResource]int{
			monitoring.CapacityConnections: s.config.MaxConnections, monitoring.CapacityRooms: s.config.MaxRooms, monitoring.CapacityMemberships: s.config.MaxMemberships,
			monitoring.CapacityCommandItems: items, monitoring.CapacityCommandBytes: bytes,
			monitoring.CapacitySendWorkers: workers[commandSend], monitoring.CapacitySubscriptionWorkers: workers[commandSubscription], monitoring.CapacityPresenceWorkers: workers[commandPresence],
			monitoring.CapacityOutboundItemsPerConnection: s.config.QueueItems, monitoring.CapacityOutboundBytesPerConnection: s.config.QueueBytes,
		} {
			s.metrics.SetCapacity(resource, limit)
		}
		s.commands = newCommandScheduler(s, workers, splitBudget(items, bytes))
		s.commands.start(s.ctx, &s.wg)
		activity := newActivityApplier(s)
		s.activity = activity
		s.wg.Add(1)
		go func() { defer s.wg.Done(); activity.run() }()
		s.wg.Add(1)
		go func() { defer s.wg.Done(); s.checkSessions() }()
		if s.latest != nil {
			s.wg.Add(1)
			go func() { defer s.wg.Done(); s.latest.run() }()
		}
	})
}
