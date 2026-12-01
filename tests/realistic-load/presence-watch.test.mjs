import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { Device } from './device.mjs';
import { Measurements, Socket } from './transport.mjs';

const [a, b, c, other] = [1, 2, 3, 4].map(number => String(number).padStart(26, '0'));
const status = (statuses, unavailable) => ({ type: 'presence', version: 1, statuses, ...(unavailable ? { unavailable } : {}) });
const online = userId => ({ userId, online: true });
const count = chatId => ({ type: 'online_count', version: 1, chatId, online: 2, members: 3 });

function fixture() {
  const metrics = new Measurements();
  const http = { metrics };
  const device = new Device({ metrics, http, sends: new Map() }, { userId: other }, 0);
  const socket = new Socket(http, device.credentials, frame => device.onFrame(frame));
  return { metrics, device, socket, watch: socket.presence };
}

test('presence separates stale watches, invalid shapes, unwatched IDs and known unavailability', () => {
  const { metrics, watch } = fixture();
  watch.sent({ type: 'watch_presence', reset: true, add: [a] }, 0);
  assert.equal(watch.receive(status([], [a]), 1), null);
  watch.sent({ type: 'watch_presence', add: [b], remove: [a] }, 2);
  assert.equal(watch.receive(status([online(a), online(b)]), 12000), null);
  assert.equal(watch.receive(status([], [a]), 12001), null);
  assert.equal(watch.receive(status([online(other)]), 12002), 'unwatchedPresence');
  assert.equal(watch.receive(status([{ ...online(a), online: 'yes' }]), 12003), 'framePresence');
  assert.equal(metrics.counts['presence.staleTargets'], 2);
  assert.equal(metrics.counts['presence.lateFrames'], 1);
  assert.equal(metrics.counts['presence.snapshotUnavailable'], 1);
  assert.equal(metrics.counts['presence.snapshotUnavailableTargets'], 1);
  assert.deepEqual(Object.keys(metrics.failures), []);

  watch.sent({ type: 'watch_online_count', chatId: a }, 12004);
  watch.sent({ type: 'watch_online_count', chatId: b }, 12005);
  watch.sent({ type: 'watch_online_count' }, 12006);
  assert.equal(watch.receive(count(a)), null);
  assert.equal(watch.receive(count(b)), null);
  assert.equal(watch.receive(count(c)), 'unwatchedOnlineCount');
  assert.equal(watch.receive({ ...count(a), online: 4 }), 'frameOnlineCount');
  assert.equal(metrics.counts['presence.lateOnlineCountFrames'], 2);
});

test('an eligible snapshot still fails after five foreground seconds when other targets become ineligible', () => {
  const { metrics, watch } = fixture();
  watch.sent({ type: 'watch_presence', reset: true, add: [a, b, c] }, 0);
  watch.receive(status([], [a]), 1000);
  watch.sent({ type: 'watch_presence', remove: [b] }, 1500);
  watch.sent({ type: 'activity', visible: false }, 2000);
  watch.sent({ type: 'activity', visible: true }, 12000);
  watch.checkDeadline(14999);
  assert.deepEqual(Object.keys(metrics.failures), []);
  assert.equal(watch.receive(status([online(c)]), 15000), null);
  assert.equal(metrics.failures['presence.snapshot/missing'], 1);
  assert.equal(metrics.counts['presence.snapshotInterruptedTargets'], 1);
  assert.equal(metrics.counts['presence.snapshotUnavailableTargets'], 1);
  assert.equal(metrics.counts['presence.snapshotPassed'], undefined);
});

test('browser-retryable watch errors resync both current watches after backoff and stay visible as raw failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { metrics, device, socket } = fixture();
  const wire = [];
  socket.opened = true;
  socket.ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: data => wire.push(JSON.parse(data)) };
  socket.close = async () => { socket.retire(); socket.presence.finish(); };
  device.socket = socket;
  device.offerWatch = frame => device.send(frame);
  device.selected = { id: a, kind: 'GROUP', memberCount: 2, members: [{ id: b }] };
  device.refreshPresence();
  assert.equal(wire.length, 2);
  device.onFrame({ type: 'error', requestId: a, code: 'RATE_LIMITED' });
  device.onFrame({ type: 'error', code: 'UNAUTHORIZED' });
  assert.equal(device.presenceRetry, null);
  device.onFrame({ type: 'error', code: 'RATE_LIMITED' });
  device.onFrame({ type: 'error', code: 'DEPENDENCY_UNAVAILABLE' });
  assert.equal(metrics.counts['presence.snapshotInterrupted'], 1);
  device.selected = { id: b, kind: 'DIRECT', members: [{ id: c }] };
  device.refreshPresence();
  t.mock.timers.tick(2999);
  assert.equal(wire.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(wire.slice(2), [
    { type: 'watch_presence', version: 1, reset: true, add: [c] },
    { type: 'watch_online_count', version: 1 },
  ]);
  assert.equal(metrics.counts['presence.resyncs'], 1);
  assert.equal(metrics.failures['socket.server/RATE_LIMITED'], 2);
  assert.equal(metrics.failures['socket.server/DEPENDENCY_UNAVAILABLE'], 1);
  device.onFrame({ type: 'error', code: 'DEPENDENCY_UNAVAILABLE' });
  t.mock.timers.tick(5999);
  assert.equal(wire.length, 4);
  t.mock.timers.tick(1);
  assert.equal(wire.length, 6);
  device.onFrame({ type: 'error', code: 'DEPENDENCY_UNAVAILABLE' });
  await device.disconnect();
  t.mock.timers.tick(12000);
  assert.equal(wire.length, 6);
  assert.equal(device.presenceRetry, null);
});

test('a same-target reset cannot verify that a status belongs to the new watch', () => {
  const { metrics, watch } = fixture();
  watch.sent({ type: 'watch_presence', reset: true, add: [a] }, 0);
  watch.sent({ type: 'watch_presence', reset: true, add: [a] }, 1);
  assert.equal(watch.receive(status([online(a)]), 2), null);
  assert.equal(metrics.counts['presence.snapshotUnverifiable'], 1);
  assert.equal(metrics.counts['presence.snapshotInterrupted'], 1);
  assert.equal(metrics.counts['presence.snapshotPassed'], undefined);
  watch.sent({ type: 'watch_presence', reset: true, add: [a, b] }, 3);
  assert.equal(watch.receive(status([online(a)]), 4), null);
  assert.equal(metrics.counts['presence.snapshotPassed'], undefined);
  assert.equal(watch.receive(status([online(b)]), 5), null);
  assert.equal(metrics.counts['presence.snapshotPassed'], 1);
});
