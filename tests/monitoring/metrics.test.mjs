import assert from 'node:assert/strict';
import test from 'node:test';
import { queriedMetrics, registeredMetrics, unregisteredMetrics } from './metrics.mjs';

const registered = registeredMetrics();

test('dashboards and alerts query only metrics that the services register', () => {
  const queried = queriedMetrics();
  assert.ok(queried.size > 100);
  assert.deepEqual(unregisteredMetrics(queried, registered), []);
});

test('gateway metrics match their registered names, histogram series included', () => {
  const queried = new Map([
    ['messenger_ws_connections', ['a.json']],
    ['messenger_ws_command_queue_wait_seconds_bucket', ['a.json']],
    ['messenger_ws_connectionz', ['a.json']],
    ['messenger_history_body_bytes_total', ['b.json']],
  ]);
  assert.deepEqual(unregisteredMetrics(queried, registered), [
    'messenger_ws_connectionz in a.json',
    'messenger_history_body_bytes_total in b.json',
  ]);
});
