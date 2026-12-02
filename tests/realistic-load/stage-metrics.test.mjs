import assert from 'node:assert/strict';
import test from 'node:test';
import { collectStageMetrics } from './stage-metrics.mjs';

test('server metrics use the common traffic windows and distinguish idle, absent and failed measurements', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const { searchParams } = new URL(url);
    const query = searchParams.get('query');
    calls.push([Number(searchParams.get('time')), query]);
    if (query.includes('rabbitmq_detailed_queue_messages_unacked')) return new Response(null, { status: 503 });
    const result = query.includes('messenger_send_batch_transaction_seconds_bucket')
      ? [{ metric: { outcome: 'committed' }, value: [0, 'NaN'] }]
      : query.includes('messenger_ws_command_items') ? [{ metric: {}, value: [0, '0'] }] : [];
    return Response.json({ status: 'success', data: { result } });
  });

  const report = { trafficStartedAt: 100_000, durationMs: 30_000, metrics: {
    stages: [{ atMs: 0, users: 20 }, { atMs: 10_000, users: 40 }],
  } };
  const { stages } = await collectStageMetrics('http://localhost:9090', report);
  assert.deepEqual(stages.map(({ startMs, endMs }) => [startMs, endMs]), [[100_000, 110_000], [110_000, 130_000]]);
  assert.ok(calls.every(([time, query]) => time === 109.999 && query.includes('[10000ms') ||
    time === 129.999 && query.includes('[20000ms')));
  assert.ok(calls.some(([, query]) => query.includes('messenger_database_query_seconds_bucket{job="api"}')));
  assert.ok(calls.some(([, query]) => query.includes('messenger_outbox_publication_age_seconds_bucket')));
  const metrics = stages[0].metrics;
  assert.deepEqual(metrics['messenger_ws_command_items.peak'].series, [{ labels: {}, value: 0 }]);
  assert.deepEqual(metrics['messenger_ws_dependency_failures_total.increase'].series, []);
  assert.deepEqual(metrics['rabbitmq_detailed_queue_messages_unacked.peak'], { error: 'http503' });
  assert.equal(metrics['messenger_send_batch_transaction_seconds.p99'].series[0].value, null);
});

test('stage metrics preserve subscription refusal reasons and RPC budget phases', async t => {
  const refusals = 'messenger_ws_subscription_refusals_total';
  const budget = 'messenger_ws_group_authorization_budget_seconds';
  const rows = {
    [`sum by (reason) (increase(${refusals}[10000ms]))`]: [
      [{ reason: 'user_limit' }, '2'],
      [{ reason: 'auth_slots' }, '3'],
      [{ reason: 'final_auth_slots' }, '5'],
      [{ reason: 'room_limit' }, '0'],
    ],
    [`sum by (kind,phase) (increase(${budget}_count[10000ms]))`]: [
      [{ kind: 'subscribe_many', phase: 'initial' }, '23'],
      [{ kind: 'subscribe_many', phase: 'final' }, '18'],
    ],
    [`histogram_quantile(0.01, sum by (le,kind,phase) (increase(${budget}_bucket[10000ms])))`]: [
      [{ kind: 'subscribe_many', phase: 'initial' }, '2.5'],
      [{ kind: 'subscribe_many', phase: 'final' }, '0.2'],
    ],
    [`histogram_quantile(0.99, sum by (le,kind,phase) (increase(${budget}_bucket[10000ms])))`]: [
      [{ kind: 'subscribe_many', phase: 'initial' }, '3'],
      [{ kind: 'subscribe_many', phase: 'final' }, '2.6'],
    ],
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const query = new URL(url).searchParams.get('query');
    const result = (rows[query] ?? []).map(([metric, value]) => ({ metric, value: [0, value] }));
    return Response.json({ status: 'success', data: { result } });
  });

  const report = { trafficStartedAt: 100_000, durationMs: 10_000, users: 20, metrics: {} };
  const { stages: [{ metrics }] } = await collectStageMetrics('http://localhost:9090', report);
  assert.deepEqual(metrics[refusals + '.increase'].series, [
    { labels: { reason: 'user_limit' }, value: 2 },
    { labels: { reason: 'auth_slots' }, value: 3 },
    { labels: { reason: 'final_auth_slots' }, value: 5 },
    { labels: { reason: 'room_limit' }, value: 0 },
  ]);
  assert.deepEqual(metrics[budget + '.count'].series, [
    { labels: { kind: 'subscribe_many', phase: 'initial' }, value: 23 },
    { labels: { kind: 'subscribe_many', phase: 'final' }, value: 18 },
  ]);
  assert.deepEqual(metrics[budget + '.p01'].series, [
    { labels: { kind: 'subscribe_many', phase: 'initial' }, value: 2.5 },
    { labels: { kind: 'subscribe_many', phase: 'final' }, value: 0.2 },
  ]);
  assert.deepEqual(metrics[budget + '.p99'].series, [
    { labels: { kind: 'subscribe_many', phase: 'initial' }, value: 3 },
    { labels: { kind: 'subscribe_many', phase: 'final' }, value: 2.6 },
  ]);
});

test('stage metrics report authorization slot occupancy by path and sidebar slot waits', async t => {
  const hold = 'messenger_ws_authorization_slot_hold_seconds';
  const wait = 'messenger_ws_latest_authorization_slot_wait_seconds';
  const held = 'messenger_ws_authorization_slots_held';
  const rows = {
    [`sum by (path) (increase(${hold}_sum[10000ms])) / 10`]: [
      [{ path: 'latest' }, '9.5'],
      [{ path: 'subscribe_many_final' }, '1.25'],
    ],
    [`histogram_quantile(0.99, sum by (le,path) (increase(${hold}_bucket[10000ms])))`]: [
      [{ path: 'latest' }, '0.8'],
    ],
    [`sum by (result) (increase(${wait}_count[10000ms]))`]: [
      [{ result: 'acquired' }, '40'],
      [{ result: 'expired' }, '3'],
    ],
    [`max_over_time((max by (path) (${held}))[10000ms:5s])`]: [
      [{ path: 'latest' }, '12'],
      [{ path: 'subscribe' }, '4'],
    ],
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const query = new URL(url).searchParams.get('query');
    const result = (rows[query] ?? []).map(([metric, value]) => ({ metric, value: [0, value] }));
    return Response.json({ status: 'success', data: { result } });
  });

  const report = { trafficStartedAt: 100_000, durationMs: 10_000, users: 20, metrics: {} };
  const { stages: [{ metrics }] } = await collectStageMetrics('http://localhost:9090', report);
  assert.deepEqual(metrics[hold + '.releasedSlotSecondsPerSecond'].series, [
    { labels: { path: 'latest' }, value: 9.5 },
    { labels: { path: 'subscribe_many_final' }, value: 1.25 },
  ]);
  assert.deepEqual(metrics[hold + '.p99'].series, [{ labels: { path: 'latest' }, value: 0.8 }]);
  assert.deepEqual(metrics[wait + '.count'].series, [
    { labels: { result: 'acquired' }, value: 40 },
    { labels: { result: 'expired' }, value: 3 },
  ]);
  assert.deepEqual(metrics[held + '.peak'].series, [
    { labels: { path: 'latest' }, value: 12 },
    { labels: { path: 'subscribe' }, value: 4 },
  ]);
});
