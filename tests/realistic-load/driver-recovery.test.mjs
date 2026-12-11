import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { ulid } from '../support/fixtures.mjs';
import { Run } from './run.mjs';
import { Fault, Measurements } from './transport.mjs';

const deferred = () => Promise.withResolvers();
const action = (type, chat, fields = {}) => ({ type, chat, actor: 0, device: 0, ...fields });

function fixture(request) {
  const metrics = new Measurements();
  const chats = Array.from({ length: 3 }, (_, id) => ({ id, kind: 'DIRECT', members: [0], history: [{}] }));
  const ids = chats.map(() => ulid());
  const state = new Run({ chats, profile: { timing: { lagLimitMs: 1500 } } }, {
    chats: ids, devices: [[{ userId: ulid() }]],
  }, { request, options: {}, controller: new AbortController(), metrics }, metrics);
  const device = state.devices[0][0];
  const rows = ids.map(id => ({ id, kind: 'DIRECT', members: [] }));
  device.directory = rows;
  device.selected = rows[0];
  device.view(ids[0]).changesAfter = '0';
  return { state, device, ids, rows, metrics };
}

function forwardFixture() {
  const result = fixture(async () => { throw new Error('Unexpected HTTP request'); });
  const { state, device } = result;
  const sent = [];
  const page = id => ({ messages: [{ id: ulid(), chatId: id, sequence: '1', messageVersion: '1', senderId: ulid(), body: 'seeded text' }],
    coverageThroughSequence: '1', mutationSeq: '0', visibilitySeq: '0' });
  const attach = () => {
    device.socket = {
      opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {},
      send(frame) {
        sent.push(frame);
        if (frame.type === 'send') state.saved(state.sends.get(frame.requestId), { chatId: frame.chatId, messageId: ulid(), sequence: '2' }, true);
      },
    };
  };
  attach();
  device.refreshFeatures = async () => {};
  device.refreshChanges = () => {};
  device.view(result.ids[0]).messages = page(result.ids[0]).messages;
  return { ...result, sent, page, attach };
}

test('a forward leaves overlapping sends and reads on their planned chat and respects a newer selection', { timeout: 2000 }, async () => {
  const { state, device, ids, sent, page } = forwardFixture();
  const entered = deferred();
  const seeded = deferred();
  const reads = [];
  device.get = async (path, args) => {
    const id = path.split('/')[2];
    if (args.beforeSeq) {
      entered.resolve();
      await seeded.promise;
    }
    return page(id);
  };
  device.change = async (path, method, body) => {
    reads.push({ path, method, body });
    return body;
  };
  const forward = state.perform(action('forward', 0, { source: 1 }), performance.now());
  await entered.promise;
  assert.equal(device.selected.id, ids[1]);
  await Promise.all([
    state.perform(action('send', 0, { bytes: 32, textSeed: 1 }), performance.now()),
    state.perform(action('read', 0), performance.now()),
  ]);
  assert.deepEqual(reads, [{ path: '/chats/' + ids[0] + '/reads', method: 'POST', body: { throughSequence: '1' } }]);
  await state.perform(action('chatOpen', 2), performance.now());
  seeded.resolve();
  await forward;
  assert.equal(device.selected.id, ids[2]);
  assert.deepEqual(sent.filter(frame => frame.type === 'send').map(frame => [frame.chatId, frame.forwardFromChatId]), [
    [ids[0], undefined], [ids[0], ids[1]],
  ]);
  await assert.rejects(state.perform(action('send', 0), performance.now()), { code: 'plannedChatUnavailable' });
  await device.close();
});

test('overlapping forwards release only their own selection and a blip keeps the planned destination', { timeout: 2000 }, async () => {
  const { state, device, ids, rows, sent, page, attach } = forwardFixture();
  const entered = [deferred(), deferred()];
  const seeded = [deferred(), deferred()];
  device.get = async (path, args) => {
    const id = path.split('/')[2];
    if (args.beforeSeq) {
      const index = ids.indexOf(id) - 1;
      entered[index].resolve();
      await seeded[index].promise;
    }
    return page(id);
  };
  const first = state.perform(action('forward', 0, { source: 1 }), performance.now());
  await entered[0].promise;
  const second = state.perform(action('forward', 0, { source: 2 }), performance.now());
  await entered[1].promise;
  seeded[0].resolve();
  await first;
  assert.equal(device.selected, rows[2]);
  await device.disconnect();
  assert.equal(device.selected, rows[0]);
  attach();
  device.subscribe(device.selected);
  seeded[1].resolve();
  await second;
  assert.equal(device.selected, rows[0]);
  assert.deepEqual(sent.filter(frame => frame.type === 'subscribe_many').map(frame => frame.subscriptions[0].chatId), [ids[1], ids[2], ids[0]]);
  await device.close();
});

test('a failed source request restores the destination if the forward still owns the selection', async () => {
  const { state, device, rows, page } = forwardFixture();
  device.get = async (path, args) => {
    if (args.beforeSeq) throw new Fault('http503');
    return page(path.split('/')[2]);
  };
  await assert.rejects(state.perform(action('forward', 0, { source: 1 }), performance.now()), { code: 'http503' });
  assert.equal(device.selected, rows[0]);
  await device.close();
});

test('a send waits for its first socket and retries the identical frame after a lost acknowledgement', { timeout: 4000 }, async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const signal = AbortSignal.timeout(3500);
  await once(server, 'listening', { signal });
  const checked = deferred();
  const requests = [];
  const { state, device, ids, metrics } = fixture(async (_, path, method, body) => {
    if (path === '/auth/ws-ticket') return { token: 'fixture' };
    assert.equal(path, '/sends/status');
    requests.push(body.requestIds);
    checked.resolve();
    return { results: body.requestIds.map(requestId => ({ requestId, result: { status: 'UNKNOWN' } })) };
  });
  Object.assign(state.http.options, { ws: 'ws://127.0.0.1:' + server.address().port, origin: 'http://localhost' });
  t.after(async () => {
    state.http.controller.abort();
    await device.close();
    for (const peer of server.clients) peer.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  const connect = async () => {
    const incoming = once(server, 'connection', { signal });
    await device.connect();
    return (await incoming)[0];
  };
  const nextWireSend = async ([peer]) => {
    for await (const frame of on(peer, 'message', { signal })) {
      if (JSON.parse(frame[0]).type === 'send') return frame;
    }
  };
  const received = once(server, 'connection', { signal }).then(nextWireSend);
  const due = performance.now() - 1500;
  const payload = { chatId: ids[0], body: 'exact\ntext', forwardFromChatId: ids[1], forwardFromMessageId: ulid() };
  const recipient = new device.constructor(state, { userId: ulid() }, 0);
  const recipientConnection = recipient.connection;
  const sending = state.send(device, due, ids[0], payload, [recipient]);
  const firstFrame = Promise.race([received, sending]);
  assert.equal(state.sends.size, 0);
  assert.equal(device.pendingSends.size, 0);
  device.selected = { id: ids[2], kind: 'DIRECT' };
  await recipient.disconnect();
  const openingAt = performance.now();
  const [, [original]] = await Promise.all([connect(), firstFrame]);
  const { requestId, ...frame } = JSON.parse(original);
  assert.deepEqual(frame, { type: 'send', version: 1, ...payload });
  assert.equal(state.sends.get(requestId).lifecycles.get(recipient), recipientConnection);
  await device.disconnect();
  await checked.promise;
  assert.deepEqual(requests, [[requestId]]);
  const receivingRetry = once(server, 'connection', { signal }).then(nextWireSend);
  const replacement = await connect();
  const [retried] = await receivingRetry;
  assert.deepEqual(retried, original);
  const messageId = ulid();
  replacement.send(JSON.stringify({ type: 'message_saved', version: 1, chatId: ids[0], requestId,
    senderId: device.credentials.userId, messageId, sequence: '1', messageVersion: '1' }));
  assert.equal((await sending).id, messageId);
  assert.equal(state.sends.size, 1);
  assert.equal(metrics.counts['send.wireAttempts'], 2);
  assert.equal(metrics.counts['send.retries'], 1);
  const lag = metrics.raw().latencies['send.wireSchedulingLag'];
  assert.equal(lag.count, 1);
  assert.ok(lag.max >= openingAt - due);
  assert.equal(metrics.latencies.get('send.initialSocketWait').report().count, 1);
  assert.equal(metrics.counts['send.initialSocketTimeouts'], undefined);
});

test('a send started disconnected cannot write after history preparation runs past its deadline', async () => {
  const { state, device, ids, sent, attach, metrics } = forwardFixture();
  const history = deferred();
  device.view(ids[0]).ready = history.promise;
  device.socket = null;
  const sending = state.perform(action('send', 0, { bytes: 12, textSeed: 5 }), performance.now() - 8001);
  attach();
  history.resolve();
  await assert.rejects(sending, { code: 'socketUnavailable' });
  assert.equal(metrics.counts['send.initialSocketTimeouts'], 1);
  assert.equal(sent.length, 0);
  assert.equal(state.sends.size, 0);
});

test('a sharded send stamps its body after the first socket wait', async () => {
  const { state, device, ids, sent, attach } = forwardFixture();
  state.shard = { index: 0, count: 2 };
  const socketReady = deferred();
  device.socket = null;
  device.waitForConnection = () => socketReady.promise;
  const times = [];
  const stamp = state.stamped.bind(state);
  state.stamped = body => { times.push(device.connected); return stamp(body); };
  const sending = state.send(device, performance.now(), ids[0], { chatId: ids[0], body: 'fixture' }, []);
  assert.deepEqual(times, []);
  attach();
  socketReady.resolve();
  await sending;
  assert.deepEqual(times, [true]);
  assert.match(sent[0].body, /^fixture\u2060t\d+$/);
});

test('the initial connection wait expires eight seconds from the original due time', { timeout: 1500 }, async t => {
  const { state, device, ids, metrics } = fixture(async () => { throw new Error('Unexpected HTTP request'); });
  const guard = setTimeout(() => state.http.controller.abort(), 1000);
  t.after(() => clearTimeout(guard));
  const sending = state.send(device, performance.now() - 7900, ids[0], { chatId: ids[0], body: 'fixture' }, []);
  await assert.rejects(sending, { code: 'socketUnavailable' });
  assert.equal(metrics.counts['send.initialSocketTimeouts'], 1);
  assert.equal(metrics.latencies.get('send.initialSocketWait').report().count, 1);
  assert.equal(metrics.latencies.has('send.wireSchedulingLag'), false);
  assert.equal(device.connectionWaiters.size, 0);
  assert.equal(device.pendingSends.size, 0);
  assert.equal(state.sends.size, 0);
  assert.equal(metrics.counts['send.wireAttempts'], undefined);
  assert.equal(metrics.counts['send.retries'], undefined);
});

test('app closure and run termination cancel an initial send before it can register or write', { timeout: 2000 }, async () => {
  for (const cancel of ['app', 'run', 'runAfterWake']) {
    const { state, device, ids, metrics } = fixture(async () => { throw new Error('Unexpected HTTP request'); });
    const sending = state.send(device, performance.now(), ids[0], { chatId: ids[0], body: 'fixture' }, []);
    const rejected = assert.rejects(sending, { code: 'socketClosed' });
    if (cancel === 'app') await device.close();
    if (cancel === 'run') state.http.controller.abort();
    if (cancel !== 'runAfterWake') await rejected;
    let writes = 0;
    device.socket = { opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {}, send() { writes++; } };
    for (const ready of device.connectionWaiters) ready();
    if (cancel === 'runAfterWake') state.http.controller.abort();
    await rejected;
    await device.reconcile();
    assert.equal(writes, 0, cancel);
    assert.equal(device.pendingSends.size, 0, cancel);
    assert.equal(state.sends.size, 0, cancel);
    assert.equal(device.connectionWaiters.size, 0, cancel);
    assert.equal(metrics.latencies.get('send.initialSocketWait').report().count, 1, cancel);
    assert.equal(metrics.counts['send.initialSocketTimeouts'], undefined, cancel);
    await device.close();
  }
});

test('transient gateway errors resend the same frame after client backoff without a status poll', { timeout: 6000 }, async () => {
  for (const outcome of ['saved', 'windowExpired']) {
    const messageId = ulid();
    const requests = [];
    const { state, device, ids, metrics } = fixture(async (_, path, method, body) => {
      requests.push(path);
      return body;
    });
    device.random = () => 0;
    state.sendWindowMs = 2500;
    const frames = [];
    const sentAt = [];
    device.socket = { opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {}, send(frame) {
      frames.push(frame);
      sentAt.push(performance.now());
      if (outcome === 'saved' && frames.length === 2) {
        state.saved(state.sends.get(frame.requestId), { chatId: ids[0], messageId, sequence: '1' }, true);
      } else device.onFrame({ type: 'error', requestId: frame.requestId, code: 'DEPENDENCY_UNAVAILABLE' });
    } };
    const sending = state.send(device, performance.now(), ids[0], { chatId: ids[0], body: 'exact text' }, []);
    if (outcome === 'saved') assert.equal((await sending).id, messageId, outcome);
    else await assert.rejects(sending, { code: 'sendPending' });
    assert.equal(frames.length, 2, outcome);
    assert.ok(frames.every(frame => frame === frames[0]), outcome);
    assert.ok(sentAt[1] - sentAt[0] >= 990, outcome);
    assert.deepEqual(requests, [], outcome);
    assert.equal(metrics.counts['send.transientBackoffs'], 1, outcome);
    assert.equal(metrics.counts['send.windowExpired'], outcome === 'saved' ? undefined : 1, outcome);
    assert.equal(metrics.failures['socket.server/DEPENDENCY_UNAVAILABLE'], outcome === 'saved' ? 1 : 2, outcome);
    await device.close();
  }
});

test('an UNKNOWN status after a refused write authorizes at most three resends', { timeout: 4000 }, async () => {
  const requests = [];
  const { state, device, ids, metrics } = fixture(async (_, path, method, body) => {
    assert.equal(path, '/sends/status');
    requests.push(body.requestIds);
    return { results: [{ requestId: body.requestIds[0], result: { status: 'UNKNOWN' } }] };
  });
  const frames = [];
  device.socket = { opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {}, send(frame) {
    frames.push(frame);
    throw new Fault('writerCapacity');
  } };
  await assert.rejects(state.send(device, performance.now(), ids[0], { chatId: ids[0], body: 'exact text' }, []), { code: 'sendPending' });
  assert.equal(frames.length, 4);
  assert.equal(requests.length, 4);
  assert.equal(metrics.failures['send.write/writerCapacity'], 4);
  await device.close();
});

test('a planned read keeps its original navigation and connection through the history wait', async () => {
  for (const interruption of ['navigate', 'disconnect']) {
    const { state, device, ids, page, attach } = forwardFixture();
    const ready = deferred();
    device.view(ids[0]).ready = ready.promise;
    device.get = async path => page(path.split('/')[2]);
    const posted = [];
    device.change = async (path, method, body) => { posted.push(path); return body; };
    const read = state.perform(action('read', 0), performance.now());
    if (interruption === 'navigate') {
      await state.perform(action('chatOpen', 1), performance.now());
      await state.perform(action('chatOpen', 0), performance.now());
    } else {
      await device.disconnect();
      attach();
    }
    ready.resolve();
    await read;
    assert.deepEqual(posted, [], interruption);
    await device.close();
  }
});

test('a direct save leaves a newer selection alone and cannot reopen a closed app', async () => {
  for (const interruption of ['navigate', 'close']) {
    const { state, device, ids, rows, page } = forwardFixture();
    const peer = { username: 'other', userId: ulid() };
    state.manifest.devices.push([peer]);
    state.devices.push([]);
    device.get = async path => path === '/users' ? [{ id: peer.userId, username: peer.username }] : page(path.split('/')[2]);
    const saved = { chatId: ids[1], id: ulid() };
    const send = deferred();
    const refresh = deferred();
    const sending = deferred();
    const refreshing = deferred();
    state.send = async () => { sending.resolve(); return send.promise; };
    device.refreshDirectory = async () => { refreshing.resolve(); await refresh.promise; };
    const direct = state.perform(action('direct', null, { peer: 1, bytes: 32, textSeed: 1 }), performance.now());
    await sending.promise;
    if (interruption === 'navigate') {
      await state.perform(action('chatOpen', 2), performance.now());
      refresh.resolve();
      send.resolve(saved);
    } else {
      send.resolve(saved);
      await refreshing.promise;
      await device.close();
      refresh.resolve();
    }
    assert.equal(await direct, saved);
    assert.equal(device.selected, interruption === 'navigate' ? rows[2] : null);
    await device.close();
  }
});

test('an UNKNOWN status started before the retry cannot settle the later attempt', { timeout: 2000 }, async () => {
  const firstStarted = deferred();
  const original = deferred();
  const stale = deferred();
  const retried = deferred();
  const messageId = ulid();
  let requests = 0;
  const { state, device, ids } = fixture(async (_, path, method, body) => {
    assert.equal(path, '/sends/status');
    const [requestId] = body.requestIds;
    if (++requests === 1) {
      firstStarted.resolve();
      await original.promise;
    } else if (requests === 2) await stale.promise;
    else return { results: [{ requestId, result: { status: 'SAVED', messageId, chatId: ids[0], sequence: '1' } }] };
    return { results: [{ requestId, result: { status: 'UNKNOWN' } }] };
  });
  let attempts = 0;
  device.socket = { opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {}, send() {
    if (++attempts === 2) retried.resolve();
    else this.ws.readyState = WebSocket.CLOSED;
    throw new Fault('writerCapacity');
  } };
  const sending = state.send(device, performance.now(), ids[0], { chatId: ids[0], body: 'fixture' }, []);
  await firstStarted.promise;
  const originalStatus = device.reconcile();
  original.resolve();
  await originalStatus;
  const staleStatus = device.reconcile();
  assert.equal(requests, 2);
  device.socket.ws.readyState = WebSocket.OPEN;
  for (const ready of device.connectionWaiters) ready();
  await retried.promise;
  stale.resolve();
  await staleStatus;
  assert.equal((await sending).id, messageId);
  assert.equal(requests, 3);
  assert.equal(attempts, 2);
  await device.close();
});

test('a socket closed by the peer invalidates a waiting read and reconnects like the client', { timeout: 3000 }, async t => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const signal = AbortSignal.timeout(2500);
  await once(server, 'listening', { signal });
  const posted = [];
  const { state, device, ids, metrics } = fixture(async (_, path, method, body) => {
    if (path === '/auth/ws-ticket') return { token: 'fixture' };
    posted.push({ path, method });
    return body;
  });
  Object.assign(state.http.options, { ws: 'ws://127.0.0.1:' + server.address().port, origin: 'http://localhost' });
  t.after(async () => {
    state.http.controller.abort();
    await device.close();
    for (const peer of server.clients) peer.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  const incoming = once(server, 'connection', { signal });
  await device.connect();
  const [peer] = await incoming;
  const ready = deferred();
  const view = device.view(ids[0]);
  view.ready = ready.promise;
  view.messages = [{ senderId: ulid(), sequence: '1' }];
  const read = state.perform(action('read', 0), performance.now());
  const connection = device.connection;
  device.random = () => 0;
  let restored = 0;
  device.restoreAfterReconnect = async () => { restored++; };
  const closed = once(device.socket.ws, 'close', { signal });
  const reconnected = once(server, 'connection', { signal });
  peer.close(1011);
  await closed;
  assert.equal(device.connection, connection);
  ready.resolve();
  await read;
  assert.deepEqual(posted, []);
  await reconnected;
  while (!device.connected) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(metrics.counts['socket.unexpectedCloses'], 1);
  while (!restored) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(metrics.counts['socket.reconnects'], 1);
  assert.deepEqual(Object.keys(metrics.failures), []);
});

function queuedFixture(t, statuses, { queue = true, durationMs, dispatched = false, random = 0.5 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  t.mock.method(performance, 'now', () => Date.now());
  const polls = [];
  const started = Date.now();
  const { state, device, ids, metrics } = fixture(async (_, path, method, body) => {
    assert.equal(path, '/sends/status');
    polls.push(Date.now() - started);
    const status = statuses(polls.length);
    return { results: body.requestIds.map(requestId => ({ requestId, result: status === 'SAVED'
      ? { status, chatId: ids[0], messageId: ulid(), sequence: '1' } : { status } })) };
  });
  if (durationMs !== undefined) state.plan.profile.durationMs = durationMs;
  device.random = () => random;
  device.refreshFeatures = async () => {};
  const frames = [];
  const lost = new AbortController();
  device.socket = { opened: true, ws: { readyState: WebSocket.OPEN }, signal: lost.signal, close: async () => {}, send(frame) {
    frames.push(frame);
    if (queue) queueMicrotask(() => device.onFrame({ type: 'queued', requestId: frame.requestId }));
  } };
  const advance = async ms => {
    const settle = async () => {
      for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    };
    await settle();
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      t.mock.timers.tick(500);
      await settle();
    }
  };
  const sending = dispatched
    ? state.dispatch(action('send', 0, { id: 1, persona: 'regular', bytes: 32, textSeed: 1 }), performance.now())
    : state.send(device, performance.now(), ids[0], { chatId: ids[0], body: 'exact text' }, []);
  sending.catch(() => {});
  return { state, device, metrics, frames, polls, lost, advance, sending };
}

test('a queued send is polled after a jittered first delay and growing intervals instead of resent', async t => {
  const { device, metrics, frames, polls, advance, sending } = queuedFixture(t, poll => poll < 3 ? 'UNKNOWN' : 'SAVED');
  await advance(61000);
  assert.ok(await sending);
  assert.equal(frames.length, 1);
  assert.deepEqual(polls, [10000, 30000, 60000]);
  assert.equal(metrics.counts['send.queuedPolls'], 3);
  assert.equal(metrics.counts['send.confirmationTimeouts'], undefined);
  assert.equal(metrics.counts['send.retries'], undefined);
  await device.close();
});

test('the first queued poll follows the jittered delay from the queued frame', async t => {
  const { device, polls, advance, sending } = queuedFixture(t, () => 'SAVED', { random: 0 });
  await advance(8500);
  assert.ok(await sending);
  assert.deepEqual(polls, [8000]);
  await device.close();
});

test('an unqueued send whose status is UNKNOWN is still resent', async t => {
  const { device, metrics, frames, polls, advance, state } = queuedFixture(t, () => 'UNKNOWN', { queue: false });
  await advance(8500);
  assert.equal(frames.length, 2);
  assert.ok(frames.every(frame => frame === frames[0]));
  assert.deepEqual(polls, [8000]);
  assert.equal(metrics.counts['send.queuedPolls'], undefined);
  state.http.controller.abort();
  await device.close();
});

test('a queued send keeps polling without a resend when its socket is lost', async t => {
  const { device, metrics, frames, polls, lost, advance, sending } = queuedFixture(t, poll => poll < 2 ? 'UNKNOWN' : 'SAVED');
  await advance(500);
  lost.abort();
  await advance(31000);
  assert.ok(await sending);
  assert.equal(frames.length, 1);
  assert.deepEqual(polls, [10000, 30000]);
  assert.equal(metrics.counts['send.queuedPolls'], 2);
  await device.close();
});

test('a queued send saved after the confirmation window counts as a success with one wire attempt', async t => {
  const { state, device, metrics, frames, polls, advance, sending } =
    queuedFixture(t, poll => poll < 4 ? 'UNKNOWN' : 'SAVED', { durationMs: 600000, dispatched: true });
  await advance(91000);
  assert.ok(await sending);
  assert.equal(frames.filter(frame => frame.type === 'send').length, 1);
  assert.deepEqual(polls, [10000, 30000, 60000, 90000]);
  assert.equal(metrics.counts['send.wireAttempts'], 1);
  assert.equal(metrics.counts['completed.send'], 1);
  assert.equal(state.failedActions, 0);
  assert.deepEqual(Object.keys(metrics.failures), []);
  await device.close();
});

test('a queued send still unresolved when traffic ends is reported apart from failures', async t => {
  const { state, device, metrics, frames, polls, advance, sending } =
    queuedFixture(t, () => 'UNKNOWN', { durationMs: 70000, dispatched: true });
  await advance(91000);
  assert.equal(await sending, null);
  assert.equal(frames.filter(frame => frame.type === 'send').length, 1);
  assert.deepEqual(polls, [10000, 30000, 60000]);
  assert.equal(metrics.counts['send.queuedUnresolvedAtCutoff'], 1);
  assert.equal(state.failedActions, 0);
  assert.deepEqual(Object.keys(metrics.failures), []);
  await device.close();
});

test('a queued send interrupted by a planned app close is left for verification, not failed', async t => {
  const { state, device, metrics, frames, advance, sending } =
    queuedFixture(t, () => 'UNKNOWN', { durationMs: 600000, dispatched: true });
  await advance(15000);
  device.sendLifetime.abort();
  await advance(1000);
  assert.equal(await sending, null);
  assert.equal(frames.filter(frame => frame.type === 'send').length, 1);
  assert.equal(state.failedActions, 0);
  assert.deepEqual(Object.keys(metrics.failures), []);
  assert.equal(metrics.counts['send.queuedUnresolvedAtCutoff'], undefined);
  await device.close();
});

test('a queued send saved between its last poll and the traffic cutoff is not counted unresolved', async t => {
  const { state, device, metrics, polls, advance, sending } =
    queuedFixture(t, poll => poll < 4 ? 'UNKNOWN' : 'SAVED', { durationMs: 70000, dispatched: true });
  await advance(65000);
  const record = [...state.sends.values()][0];
  state.saved(record, { status: 'SAVED', chatId: record.chatId, messageId: ulid(), sequence: '1' }, false);
  await advance(10000);
  await sending;
  assert.deepEqual(polls, [10000, 30000, 60000]);
  assert.equal(metrics.counts['send.queuedUnresolvedAtCutoff'], undefined);
  await device.close();
});

test('a queued send whose status check fails near the cutoff is counted only if still pending then', async t => {
  const { state, device, metrics, advance, sending } = queuedFixture(t, poll => {
    if (poll === 3) throw new Fault('http503');
    return 'UNKNOWN';
  }, { durationMs: 70000, dispatched: true });
  await advance(65000);
  const record = [...state.sends.values()][0];
  state.saved(record, { status: 'SAVED', chatId: record.chatId, messageId: ulid(), sequence: '1' }, false);
  await advance(10000);
  await sending;
  assert.equal(metrics.counts['send.queuedUnresolvedAtCutoff'], undefined);
  assert.equal(state.failedActions, 0);
  await device.close();
});

test('a planned app close during a queued status retry leaves the send for verification', async t => {
  const { state, device, metrics, advance, sending } = queuedFixture(t, poll => {
    if (poll === 2) throw new Fault('http503');
    return 'UNKNOWN';
  }, { durationMs: 600000, dispatched: true });
  await advance(35000);
  device.sendLifetime.abort();
  await advance(1000);
  assert.equal(await sending, null);
  assert.equal(state.failedActions, 0);
  assert.deepEqual(Object.keys(metrics.failures), []);
  await device.close();
});

test('a send acknowledged as queued during a status retry and then closed is left for verification', async t => {
  const { state, device, metrics, advance, sending } = queuedFixture(t, poll => {
    if (poll === 1) throw new Fault('http503');
    return 'UNKNOWN';
  }, { queue: false, durationMs: 600000, dispatched: true });
  await advance(9000);
  const record = [...state.sends.values()][0];
  device.onFrame({ type: 'queued', requestId: record.requestId });
  device.sendLifetime.abort();
  await advance(1000);
  assert.equal(await sending, null);
  assert.equal(state.failedActions, 0);
  assert.deepEqual(Object.keys(metrics.failures), []);
  await device.close();
});

test('a reply selects its visible target after waiting for its first socket', { timeout: 2000 }, async () => {
  const { state, device, ids, sent, attach } = forwardFixture();
  const chat = ids[0];
  const visible = device.view(chat).messages[0];
  const hidden = { ...visible, id: ulid(), sequence: '2' };
  device.view(chat).messages.push(hidden);
  device.socket = null;
  const waiting = deferred();
  const ready = deferred();
  device.waitForConnection = async () => {
    waiting.resolve();
    await ready.promise;
  };
  const reply = state.perform(action('send', 0, { reference: { back: 1 }, bytes: 24, textSeed: 1 }), performance.now());
  await waiting.promise;
  state.mutations.set(hidden.id, { kind: 'SELF', device: { actor: device.actor }, status: 'pending' });
  attach();
  ready.resolve();
  await reply;
  assert.equal(sent.find(frame => frame.type === 'send').replyToMessageId, visible.id);
  await device.close();
});

test('a scheduled read waits for its chat lookup to finish', async () => {
  const { state, device, ids, rows } = fixture();
  const available = deferred();
  const reading = [];
  state.knownChat = () => available.promise;
  device.selectChat = async chat => { device.selected = chat; };
  state.read = async (_, id) => reading.push(id);
  const opening = state.perform(action('chatOpen', 1), performance.now());
  const read = state.perform(action('read', 1), performance.now());
  assert.deepEqual(reading, []);
  available.resolve(rows[1]);
  await Promise.all([opening, read]);
  assert.deepEqual(reading, [ids[1]]);
});
