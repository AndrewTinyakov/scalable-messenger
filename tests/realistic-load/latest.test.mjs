import assert from 'node:assert/strict';
import test from 'node:test';
import { Device } from './device.mjs';
import { Measurements } from './transport.mjs';

const group = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const other = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const sender = '01BX5ZZKBKACTAV9WEVGEMMVS0';

function device() {
  const metrics = new Measurements();
  const controller = new AbortController();
  const state = { http: { options: {}, controller, metrics, request: async () => ({}) }, metrics, signal: controller.signal, background: new Set() };
  const result = new Device(state, { userId: '01BX5ZZKBKACTAV9WEVGEMMVS9' }, 0);
  const sent = [];
  Object.defineProperty(result, 'connected', { value: true });
  result.send = frame => sent.push(frame);
  result.offerWatch = frame => sent.push(frame);
  result.summaryLater = id => sent.push({ type: 'summary', chatId: id });
  result.directory = [{ id: group, kind: 'GROUP', lastSequence: '10', unreadCount: 0, members: [] }];
  return { device: result, sent, controller };
}

function latest(sequence, skipped = 0) {
  return { type: 'latest', version: 1, items: [{ channel: `group:${group}:latest`, skipped, data: {
    chatId: group, sequence, messageId: '01BX5ZZKBKACTAV9WEVGEMMVR0', senderId: sender, senderUsername: 'katya',
    createdAt: '2026-11-19T10:00:00Z', preview: 'Hello',
  } }] };
}

test('latest previews apply exactly only when contiguous and unskipped', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device: d, controller } = device();
  d.phase = 'open';
  d.onFrame(latest('11'));
  assert.deepEqual([d.directory[0].lastSequence, d.directory[0].unreadCount, d.directory[0].unreadEstimated], ['11', 1, undefined]);
  d.onFrame(latest('15'));
  assert.deepEqual([d.directory[0].unreadCount, d.directory[0].unreadEstimated], [2, true]);
  d.onFrame(latest('16', 3));
  assert.deepEqual([d.directory[0].unreadCount, d.directory[0].unreadEstimated], [6, true]);
  controller.abort();
  d.close();
});

test('a personal history change fences previews at or below its sequence', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device: d, sent, controller } = device();
  d.onFrame({ type: 'history_changed', version: 1, chatId: group, sequence: '20', memberSeq: '3' });
  sent.length = 0;
  d.onFrame(latest('12'));
  assert.equal(d.directory[0].lastSequence, '10');
  assert.deepEqual(sent, [{ type: 'summary', chatId: group }]);
  d.onFrame(latest('21'));
  assert.equal(d.directory[0].lastSequence, '21');
  controller.abort();
});

test('confirmed group streams linger, are reused and expire after two minutes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device: d, sent, controller } = device();
  d.onFrame({ type: 'subscribed', version: 1, chatId: group, room: `group:${group}` });
  d.leaveStream({ id: group, kind: 'GROUP' });
  d.leaveStream({ id: other, kind: 'GROUP' });
  assert.deepEqual(sent, [{ type: 'unsubscribe', chatId: other }]);
  assert.equal(d.resumeStream(group), true);
  d.leaveStream({ id: group, kind: 'GROUP' });
  t.mock.timers.tick(120_000);
  assert.deepEqual(sent.at(-1), { type: 'unsubscribe', chatId: group });
  controller.abort();
});

test('the latest watch is resent only when the watched groups change', () => {
  const { device: d, sent, controller } = device();
  d.sidebar();
  d.sidebar();
  d.directory = [...d.directory, { id: other, kind: 'GROUP', lastSequence: '1', members: [] }];
  d.sidebar();
  assert.deepEqual(sent.map(frame => frame.channels), [[`group:${group}:latest`], [`group:${group}:latest`, `group:${other}:latest`].sort()]);
  controller.abort();
});

test('a rejected watch set is retried with a fresh request ID and other errors are not', async () => {
  const { device: d, sent, controller } = device();
  d.phase = 'open';
  d.sidebar();
  const first = sent.at(-1);
  d.onFrame({ type: 'error', version: 1, requestId: first.requestId, code: 'RATE_LIMITED' });
  await new Promise(resolve => setTimeout(resolve, 1100));
  const retry = sent.at(-1);
  assert.equal(sent.length, 2);
  assert.deepEqual(retry.channels, first.channels);
  assert.notEqual(retry.requestId, first.requestId);
  d.onFrame({ type: 'error', version: 1, requestId: retry.requestId, code: 'INVALID_FRAME' });
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(sent.length, 2);
  controller.abort();
});

test('an expired lingering stream is forgotten instead of reused', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device: d, sent, controller } = device();
  d.onFrame({ type: 'subscribed', version: 1, chatId: group, room: `group:${group}` });
  d.leaveStream({ id: group, kind: 'GROUP' });
  d.onFrame({ type: 'subscription_expired', version: 1, chatId: group });
  assert.equal(d.resumeStream(group), false);
  d.leaveStream({ id: group, kind: 'GROUP' });
  assert.deepEqual(sent.at(-1), { type: 'unsubscribe', chatId: group });
  controller.abort();
});

test('a pending watch retry owns resends and a permanent rejection is not resent by refreshes', async () => {
  const { device: d, sent, controller } = device();
  d.phase = 'open';
  d.sidebar();
  d.onFrame({ type: 'error', version: 1, requestId: sent.at(-1).requestId, code: 'ROOM_LIMIT' });
  d.sidebar();
  assert.equal(sent.length, 1);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(sent.length, 2);
  d.onFrame({ type: 'error', version: 1, requestId: sent.at(-1).requestId, code: 'INVALID_FRAME' });
  d.sidebar();
  assert.equal(sent.length, 2);
  controller.abort();
});

test('a capped row still counts skipped values as an estimate', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device: d, controller } = device();
  d.directory[0] = { ...d.directory[0], unreadCount: 0, unreadCountCapped: true };
  d.onFrame(latest('13', 2));
  assert.deepEqual([d.directory[0].unreadCount, d.directory[0].unreadEstimated], [3, true]);
  controller.abort();
});

test('a pending watch retry belongs to one watch set and one connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { device: d, sent, controller } = device();
  d.phase = 'open';
  d.sidebar();
  d.onFrame({ type: 'error', version: 1, requestId: sent.at(-1).requestId, code: 'ROOM_LIMIT' });
  d.directory = [...d.directory, { id: other, kind: 'GROUP', lastSequence: '1', members: [] }];
  d.sidebar();
  assert.equal(sent.length, 2);
  assert.equal(sent.at(-1).channels.length, 2);
  d.onFrame({ type: 'error', version: 1, requestId: sent.at(-1).requestId, code: 'ROOM_LIMIT' });
  t.mock.timers.tick(5000);
  assert.equal(sent.length, 3);
  assert.equal(sent.at(-1).channels.length, 2);
  d.onFrame({ type: 'error', version: 1, requestId: sent.at(-1).requestId, code: 'ROOM_LIMIT' });
  d.connection++;
  d.watchedChannels = null;
  d.sidebar();
  assert.equal(sent.length, 4);
  t.mock.timers.tick(60_000);
  assert.equal(sent.length, 4);
  controller.abort();
});
