import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { httpRetryDelay, queuedPollDelay, reconnectDelay, seededRandom, sendBackoff, settleDelay, statusBackoff } from './client-retry.mjs';
import { Http, Measurements } from './transport.mjs';

const fixed = value => () => value;

test('a seeded generator repeats its sequence for the same seed, actor and device', () => {
  const draw = random => Array.from({ length: 8 }, random);
  assert.deepEqual(draw(seededRandom(1118, 3, 0)), draw(seededRandom(1118, 3, 0)));
  assert.notDeepEqual(draw(seededRandom(1118, 3, 0)), draw(seededRandom(1118, 3, 1)));
  assert.notDeepEqual(draw(seededRandom(1118, 3, 0)), draw(seededRandom(1119, 3, 0)));
  assert.ok(draw(seededRandom(7, 0, 0)).every(value => value >= 0 && value < 1));
});

test('send backoff doubles from one second, caps at thirty and adds up to 250 ms', () => {
  assert.equal(sendBackoff(1, fixed(0)), 1000);
  assert.equal(sendBackoff(2, fixed(0)), 2000);
  assert.equal(sendBackoff(5, fixed(0)), 16000);
  assert.equal(sendBackoff(6, fixed(0)), 30000);
  assert.equal(sendBackoff(9, fixed(0)), 30000);
  assert.equal(sendBackoff(1, fixed(0.5)), 1125);
});

test('HTTP retry waits above the larger of Retry-After and the exponential step', () => {
  assert.equal(httpRetryDelay(0, 0, fixed(0)), 500);
  assert.equal(httpRetryDelay(0, 0, fixed(1)), 750);
  assert.equal(httpRetryDelay(2, 0, fixed(0.5)), 2500);
  assert.equal(httpRetryDelay(0, 4000, fixed(0.5)), 5000);
  assert.equal(httpRetryDelay(0, Number.NaN, fixed(0)), 500);
  assert.equal(httpRetryDelay(0, -1000, fixed(0)), 500);
  assert.equal(httpRetryDelay(0, 25000, fixed(1)), 30000);
});

test('reconnect uses full jitter from a two-second ceiling up to thirty seconds', () => {
  assert.equal(reconnectDelay(1, fixed(0)), 0);
  assert.equal(reconnectDelay(1, fixed(0.999)), 1998);
  assert.equal(reconnectDelay(3, fixed(0.5)), 4000);
  assert.equal(reconnectDelay(6, fixed(0.5)), 15000);
  assert.equal(reconnectDelay(20, fixed(0.5)), 15000);
  assert.equal(settleDelay(fixed(0.5)), 500);
});

test('status backoff starts at thirty seconds with twenty percent jitter and caps at two minutes', () => {
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
  near(statusBackoff(1, fixed(0)), 24000);
  near(statusBackoff(1, fixed(1)), 36000);
  near(statusBackoff(2, fixed(0.5)), 60000);
  near(statusBackoff(5, fixed(0.5)), 120000);
});

test('queued polls wait ten, twenty, then thirty seconds with twenty percent jitter', () => {
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
  near(queuedPollDelay(0, fixed(0.5)), 10000);
  near(queuedPollDelay(1, fixed(0.5)), 20000);
  near(queuedPollDelay(2, fixed(0.5)), 30000);
  near(queuedPollDelay(9, fixed(0)), 24000);
  near(queuedPollDelay(9, fixed(1)), 36000);
});

test('HTTP retries chat summaries like the client and never retries other POSTs', { timeout: 8000 }, async t => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.method + ' ' + request.url);
    const summaries = request.url === '/v1/chats/summaries';
    if (summaries && seen.filter(entry => entry.endsWith('/summaries')).length < 2) return response.writeHead(503).end();
    if (request.url === '/v1/chats/groups') return response.writeHead(503).end();
    response.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const metrics = new Measurements();
  const http = new Http({ api: 'http://127.0.0.1:' + server.address().port, origin: 'http://localhost', ticketRate: 10, authRate: 10 }, metrics);
  http.random = fixed(0);
  assert.deepEqual(await http.request(null, '/chats/summaries', 'POST', { chatIds: [] }), { ok: true });
  await assert.rejects(http.request(null, '/chats/groups', 'POST', {}), { code: 'http503' });
  assert.deepEqual(seen, ['POST /v1/chats/summaries', 'POST /v1/chats/summaries', 'POST /v1/chats/groups']);
  assert.equal(metrics.counts['http.retries'], 1);
});
