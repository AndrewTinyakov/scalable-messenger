import assert from 'node:assert/strict';
import test from 'node:test';
import { queriedMetrics, registeredMetrics, unregisteredMetrics } from './metrics.mjs';

const registered = registeredMetrics();

test('dashboards and alerts query only metrics that the services register', () => {
  const queried = queriedMetrics();
  assert.ok(queried.size > 0);
  assert.deepEqual(unregisteredMetrics(queried, registered), []);
});

test('queried series must match the registered meter type', () => {
  const queried = new Map([
    ['messenger_ws_connections', ['a.json']],
    ['messenger_ws_command_queue_wait_seconds_bucket', ['a.json']],
    ['messenger_database_query_seconds_bucket', ['a.json']],
    ['messenger_ws_connectionz', ['a.json']],
    ['messenger_ws_connections_count', ['a.json']],
    ['messenger_database_query_secodns_bucket', ['a.json']],
    ['messenger_history_body_bytes_total', ['b.json']],
    ['messenger_scheduling_enabled_total', ['b.json']],
    ['messenger_outbox_publish_seconds_bucket', ['b.json']],
    ['messenger_commands_dead_seconds_bucket', ['b.json']],
    ['messenger_read_cleanup_backlog_bytes', ['b.json']],
    ['messenger_read_cleanup_oldest_age', ['b.json']],
    ['messenger_ws_command_queue_wait_seconds', ['b.json']],
  ]);
  assert.deepEqual(unregisteredMetrics(queried, registered), [
    'messenger_ws_connectionz in a.json',
    'messenger_ws_connections_count in a.json',
    'messenger_database_query_secodns_bucket in a.json',
    'messenger_history_body_bytes_total in b.json',
    'messenger_scheduling_enabled_total in b.json',
    'messenger_outbox_publish_seconds_bucket in b.json',
    'messenger_commands_dead_seconds_bucket in b.json',
    'messenger_read_cleanup_backlog_bytes in b.json',
    'messenger_read_cleanup_oldest_age in b.json',
    'messenger_ws_command_queue_wait_seconds in b.json',
  ]);
});
