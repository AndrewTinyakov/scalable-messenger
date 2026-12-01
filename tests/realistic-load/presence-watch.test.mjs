import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setTimeout as realDelay } from 'node:timers/promises';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import YAML from 'yaml';
import { Device } from './device.mjs';
import { clientCommands, commandErrorsOffer, Measurements, Socket } from './transport.mjs';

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
  device.offerWatch = ({ type }) => { device.presenceWatchRetries[type].queued = false; const frame = device.presenceFrame(type); if (frame) device.send(frame); return true; };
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

function connectedFixture(t, actor = 0) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const tick = ms => {
    clock += ms;
    t.mock.timers.tick(ms);
  };
  const metrics = new Measurements();
  const http = { metrics };
  const device = new Device({ metrics, http, sends: new Map() }, { userId: other }, actor);
  const wire = [];
  const open = () => {
    const socket = new Socket(http, device.credentials, frame => device.onFrame(frame));
    socket.opened = true;
    socket.ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, send: data => wire.push(JSON.parse(data)) };
    socket.close = async () => { socket.retire(); socket.presence.finish(); };
    device.socket = socket;
    return socket;
  };
  open();
  device.offerWatch = ({ type }) => { device.presenceWatchRetries[type].queued = false; const frame = device.presenceFrame(type); if (frame) device.send(frame); return true; };
  device.selected = { id: a, kind: 'GROUP', memberCount: 2, members: [{ id: b }] };
  device.refreshPresence();
  wire.length = 0;
  return { metrics, device, wire, open, tick };
}

const failed = (command, code = 'RATE_LIMITED') => ({ type: 'error', version: 1, code, command });

test('a named presence watch failure retries only that watch with the latest selection', t => {
  const { metrics, device, wire, tick } = connectedFixture(t);
  device.onFrame(failed('watch_presence'));
  device.selected = { id: c, kind: 'GROUP', memberCount: 2, members: [{ id: c }] };
  device.refreshPresence();
  assert.deepEqual(wire, [{ type: 'watch_online_count', version: 1, chatId: c }]);
  tick(2999);
  assert.equal(wire.length, 1);
  tick(1);
  assert.deepEqual(wire.slice(1), [{ type: 'watch_presence', version: 1, reset: true, add: [c] }]);
  tick(60_000);
  assert.equal(wire.length, 2);
  assert.equal(metrics.counts['presence.watchRetries'], 1);
  assert.equal(metrics.counts['presence.onlineCountRetries'], undefined);
  assert.equal(metrics.counts['presence.resyncs'], undefined);
  assert.equal(metrics.counts['presence.snapshotInterrupted'], 1);
  assert.equal(metrics.failures['socket.server/RATE_LIMITED'], 1);
});

test('a named online count failure retries only the count with the current group or clear', t => {
  const { metrics, device, wire, tick } = connectedFixture(t);
  device.onFrame(failed('watch_online_count', 'DEPENDENCY_UNAVAILABLE'));
  device.selected = { id: b, kind: 'DIRECT', members: [{ id: c }] };
  device.refreshPresence();
  assert.deepEqual(wire, [{ type: 'watch_presence', version: 1, add: [c], remove: [b] }]);
  tick(3000);
  assert.deepEqual(wire.slice(1), [{ type: 'watch_online_count', version: 1 }]);
  device.onFrame(failed('watch_online_count'));
  device.selected = { id: a, kind: 'GROUP', memberCount: 2, members: [{ id: c }] };
  tick(6000);
  assert.deepEqual(wire.slice(2), [{ type: 'watch_online_count', version: 1, chatId: a }]);
  assert.equal(metrics.counts['presence.onlineCountRetries'], 2);
  assert.equal(metrics.counts['presence.watchRetries'], undefined);
  assert.equal(metrics.failures['socket.server/DEPENDENCY_UNAVAILABLE'], 1);
  assert.equal(metrics.failures['socket.server/RATE_LIMITED'], 1);
});

test('each watch backs off on its own with actor jitter and coalesces repeated failures', t => {
  const { device, wire, tick } = connectedFixture(t, 1250);
  const resets = () => wire.filter(frame => frame.type === 'watch_presence').length;
  let expected = 0;
  for (const delay of [3000, 6000, 12_000, 24_000, 48_000, 48_000]) {
    device.onFrame(failed('watch_presence'));
    device.onFrame(failed('watch_presence'));
    tick(delay + 250 - 1);
    assert.equal(resets(), expected);
    tick(1);
    assert.equal(resets(), ++expected);
  }
  device.onFrame(failed('watch_online_count'));
  tick(3250);
  assert.deepEqual(wire.filter(frame => frame.type === 'watch_online_count'), [{ type: 'watch_online_count', version: 1, chatId: a }]);
  tick(60_000);
  device.onFrame(failed('watch_presence'));
  tick(3250);
  assert.equal(resets(), expected + 1);
});

test('a retry for a replaced or closed socket never reaches the new socket', async t => {
  const { device, wire, open, tick } = connectedFixture(t);
  device.onFrame(failed('watch_presence'));
  device.onFrame(failed('watch_online_count'));
  open();
  tick(60_000);
  assert.deepEqual(wire, []);
  device.onFrame(failed('watch_presence'));
  device.onFrame(failed('watch_online_count'));
  await device.disconnect();
  tick(60_000);
  assert.deepEqual(wire, []);
  assert.deepEqual(Object.values(device.presenceWatchRetries).map(retry => retry.timer), [null, null]);
});

test('other named commands leave presence alone while unnamed failures keep the legacy full resync', t => {
  const { metrics, device, wire, tick } = connectedFixture(t);
  device.onFrame(failed('subscribe_many'));
  device.onFrame(failed('watch_presence', 'UNAUTHORIZED'));
  device.onFrame({ ...failed('watch_presence'), requestId: a });
  tick(60_000);
  assert.deepEqual(wire, []);
  device.onFrame(failed('watch_presence'));
  device.onFrame({ type: 'error', version: 1, code: 'RATE_LIMITED' });
  tick(3000);
  assert.deepEqual(wire, [
    { type: 'watch_presence', version: 1, reset: true, add: [b] },
    { type: 'watch_online_count', version: 1, chatId: a },
  ]);
  assert.equal(metrics.counts['presence.resyncs'], 1);
  assert.equal(metrics.counts['presence.watchRetries'], undefined);
  assert.equal(metrics.failures['socket.server/RATE_LIMITED'], 4);
  assert.equal(metrics.failures['socket.server/UNAUTHORIZED'], 1);
});

test('the socket offers command-named errors and decodes only contract commands', { timeout: 5000 }, async t => {
  const schema = YAML.parse(readFileSync(new URL('../../contracts/schemas/socket/frame/error-v1.yaml', import.meta.url), 'utf8'));
  assert.deepEqual([...clientCommands].sort(), [...schema.properties.command.enum].sort());
  const offered = [];
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: protocols => {
    offered.push(...protocols);
    return 'messenger';
  } });
  t.after(() => server.close());
  await once(server, 'listening');
  server.on('connection', ws => {
    for (const command of [undefined, 'watch_online_count', 'presence']) ws.send(JSON.stringify({ type: 'error', version: 1, code: 'RATE_LIMITED', ...(command ? { command } : {}) }));
  });
  const metrics = new Measurements();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const http = { metrics, controller, options: { ws: 'ws://127.0.0.1:' + server.address().port, origin: 'http://localhost' }, request: async () => ({ token: 'fixture' }) };
  const received = [];
  const socket = new Socket(http, {}, frame => received.push(frame));
  await socket.open();
  t.after(() => socket.close());
  for (const deadline = Date.now() + 2000; Date.now() < deadline && (received.length < 2 || !metrics.failures['socket.decode/frameErrorCommand']);) {
    await realDelay(5, undefined, { signal: t.signal });
  }
  assert.deepEqual(offered.slice(0, 2), ['messenger', commandErrorsOffer]);
  assert.equal(socket.ws.protocol, 'messenger');
  assert.deepEqual(received.map(frame => frame.command), [undefined, 'watch_online_count']);
  assert.equal(metrics.failures['socket.decode/frameErrorCommand'], 1);
});

test('a count retry queues only the count even when the presence targets changed meanwhile', async t => {
  const { device, wire, tick } = connectedFixture(t);
  delete device.offerWatch;
  Object.assign(device.state, { background: new Set(), capacity: 1 });
  device.onFrame(failed('watch_online_count'));
  device.selected = { id: c, kind: 'GROUP', memberCount: 3, members: [] };
  tick(3000);
  await realDelay(50);
  assert.deepEqual(wire, [{ type: 'watch_online_count', version: 1, chatId: c }]);
  assert.equal(device.watch.size, 0);
});

test('a later error for a queued retry neither restarts its backoff nor counts another retry', async t => {
  const { metrics, device, wire, tick } = connectedFixture(t);
  delete device.offerWatch;
  Object.assign(device.state, { background: new Set(), capacity: 1 });
  device.onFrame(failed('watch_online_count'));
  device.watchPace.nextAt = performance.now() + 3050;
  tick(3000);
  await realDelay(10);
  assert.equal(device.watch.has('watch_online_count'), true);
  device.onFrame(failed('watch_online_count'));
  assert.equal(device.presenceWatchRetries.watch_online_count.timer, null);
  tick(50);
  await realDelay(150);
  assert.deepEqual(wire, [{ type: 'watch_online_count', version: 1, chatId: a }]);
  tick(60_000);
  await realDelay(10);
  assert.equal(wire.length, 1);
  assert.equal(metrics.counts['presence.onlineCountRetries'], 1);
  assert.equal(metrics.failures['socket.server/RATE_LIMITED'], 2);
});

test('a retry that cannot start the pacer schedules itself again without another error', async t => {
  const { metrics, device, wire, tick } = connectedFixture(t);
  delete device.offerWatch;
  Object.assign(device.state, { background: new Set(), capacity: 0 });
  device.onFrame(failed('watch_online_count'));
  tick(3000);
  assert.equal(device.presenceWatchRetries.watch_online_count.queued, false);
  assert.equal(device.watch.has('watch_online_count'), false);
  assert.notEqual(device.presenceWatchRetries.watch_online_count.timer, null);
  assert.equal(metrics.failures['watch.flush/backgroundCapacity'], 1);
  device.state.capacity = 1;
  tick(6000);
  await realDelay(50);
  assert.deepEqual(wire, [{ type: 'watch_online_count', version: 1, chatId: a }]);
  assert.equal(metrics.failures['socket.server/RATE_LIMITED'], 1);
});

for (const [name, next, expected] of [
  ['a newer group', { id: c, kind: 'GROUP', memberCount: 3, members: [] }, { type: 'watch_online_count', version: 1, chatId: c }],
  ['a direct chat', { id: c, kind: 'DIRECT', members: [] }, { type: 'watch_online_count', version: 1 }],
]) {
  test(`a paced count retry sends the target current at dequeue after a switch to ${name}`, async t => {
    const { device, wire, tick } = connectedFixture(t);
    delete device.offerWatch;
    Object.assign(device.state, { background: new Set(), capacity: 1 });
    device.onFrame(failed('watch_online_count'));
    device.watchPace.nextAt = performance.now() + 3050;
    tick(3000);
    await realDelay(10);
    assert.equal(device.watch.has('watch_online_count'), true);
    assert.deepEqual(wire, []);
    device.selected = next;
    tick(50);
    await realDelay(150);
    assert.deepEqual(wire, [expected]);
    assert.equal(device.watch.size, 0);
  });
}
