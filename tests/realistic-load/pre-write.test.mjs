import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { ulid } from '../support/fixtures.mjs';
import { PreWrite } from './pre-write.mjs';
import { Run, run } from './run.mjs';
import { Fault, Http, Measurements } from './transport.mjs';

const deferred = () => Promise.withResolvers();
const action = (type, options = {}) => ({ id: 1, type, at: 0, actor: 0, device: 0, chat: 0, persona: 'fixture', bytes: 12, textSeed: 5, ...options });
const key = (type, ending) => 'send.preWrite.' + type + '.' + ending;

function fixture(actions = []) {
  const credentials = [{ userId: ulid(), username: 'sender' }, { userId: ulid(), username: 'peer' }];
  const plan = {
    actions, chats: [0, 1].map(id => ({ id, kind: 'DIRECT', members: [0, 1], history: [{}] })),
    profile: { name: 'pre-write', durationMs: 1000, personas: [{ name: 'fixture' }], timing: { lagLimitMs: 1500 },
      ramp: { stages: [{ users: 2, atMs: 0 }] } },
    population: credentials.map(() => ({ persona: 'fixture' })), sessions: [],
  };
  const manifest = { devices: credentials.map(user => [user]), chats: plan.chats.map(() => ulid()) };
  return { plan, manifest };
}

function driver(options) {
  const { plan, manifest } = fixture();
  const metrics = new Measurements();
  const http = new Http({ ticketRate: 4, authRate: 4, sidebarRepair: 'historical', ...options }, metrics);
  const state = new Run(plan, manifest, http, metrics);
  const device = state.devices[0][0];
  const [chatId, sourceId] = manifest.chats;
  device.directory = manifest.chats.map(id => ({ id, kind: 'DIRECT', members: [] }));
  device.selected = device.directory[0];
  device.view(chatId).changesAfter = '0';
  return { state, device, http, metrics, chatId, sourceId, manifest };
}

test('the first socket wait follows queued changes, ticket pacing, ticket HTTP and upgrade until a write', { timeout: 5000 }, async t => {
  const paced = deferred();
  const releasePacing = deferred();
  const releaseConnectionChange = deferred();
  const tickets = Array.from({ length: 3 }, deferred);
  let ticketCalls = 0;
  const upgrade = deferred();
  const server = createServer((request, response) => tickets[ticketCalls++].resolve({ request, response }));
  const ws = new WebSocketServer({ noServer: true });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('upgrade', (request, socket, head) => upgrade.resolve({ request, socket, head }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const { state, device, http, metrics, chatId } = driver({ api: 'http://' + host, ws: 'ws://' + host, origin: 'http://' + host });
  t.after(async () => {
    http.controller.abort();
    releasePacing.resolve();
    releaseConnectionChange.resolve();
    for (const socket of sockets) socket.destroy();
    await device.close();
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => ws.close(resolve));
  });

  const exitAt = async (id, phase) => {
    const result = await state.dispatch(action('send', { id }), performance.now() - 7800);
    assert.equal(result, null);
    assert.equal(metrics.counts[key('send', 'noWrite.initialSocketDeadline.' + phase)], 1);
    assert.ok(metrics.latencies.get(key('send', 'noWrite.' + phase)).max > 0);
    assert.equal(state.sends.size, 0);
  };

  const sent = state.dispatch(action('send'), performance.now());
  await exitAt(2, 'noConnectionAttempt');

  const old = device.connect();
  old.catch(() => {});
  const oldTicket = await tickets[0].promise;
  const blocked = device.connectionChange(() => releaseConnectionChange.promise);
  const disconnecting = device.disconnect();
  const replacement = device.connect();
  replacement.catch(() => {});
  await exitAt(3, 'connectionChange');

  let time = 0;
  http.tickets.now = () => time;
  http.tickets.nextAt = 1;
  http.tickets.sleep = async ms => {
    paced.resolve();
    await releasePacing.promise;
    time += ms;
  };
  oldTicket.response.writeHead(401).end();
  await assert.rejects(old, { code: 'socketClosed' });
  releaseConnectionChange.resolve();
  await blocked;
  await disconnecting;
  await paced.promise;
  await exitAt(4, 'ticketPacing');

  releasePacing.resolve();
  const { request, response } = await tickets[1].promise;
  assert.equal(request.url, '/v1/auth/ws-ticket');
  await exitAt(5, 'ticketHttp');
  const backoff = deferred();
  const stopWatching = device.observeConnection(phase => {
    if (phase === 'ticketBackoff') backoff.resolve();
  });
  response.writeHead(429, { 'Retry-After': '1' }).end();
  await backoff.promise;
  stopWatching();
  await exitAt(6, 'ticketBackoff');
  (await tickets[2].promise).response.end(JSON.stringify({ token: 'fixture-ticket' }));

  const pending = await upgrade.promise;
  await exitAt(7, 'websocketUpgrade');
  const savedId = ulid();
  const received = deferred();
  ws.handleUpgrade(pending.request, pending.socket, pending.head, peer => {
    peer.on('message', data => {
      const frame = JSON.parse(data);
      if (frame.type !== 'send') return;
      received.resolve(frame);
      peer.send(JSON.stringify({ version: 1, type: 'message_saved', requestId: frame.requestId, chatId,
        messageId: savedId, senderId: device.credentials.userId, sequence: '1', messageVersion: '1' }));
    });
  });
  await replacement;
  assert.equal((await received.promise).type, 'send');
  assert.equal((await sent).id, savedId);
  const report = metrics.report();
  assert.equal(report.counts[key('send', 'firstWrite')], 1);
  assert.equal(report.counts[key('send', 'noWrite')], 6);
  assert.equal(report.counts['send.initialSocketTimeouts'], 6);
  assert.equal(report.counts['send.wireAttempts'], 1);
  const timing = Object.entries(report.latencies).filter(([name]) => name.startsWith(key('send', 'firstWrite.')));
  const phases = timing.map(([name]) => name.split('.').at(-1));
  for (const phase of ['noConnectionAttempt', 'connectionChange', 'ticketPacing', 'ticketHttp', 'ticketBackoff', 'websocketUpgrade', 'write']) {
    assert.ok(phases.includes(phase));
  }
  const dueToWrite = report.latencies[key('send', 'firstWrite.dueToOutcome')].meanMs;
  const total = timing.filter(([name]) => !name.endsWith('.dueToOutcome')).reduce((sum, [, histogram]) => {
    assert.equal(histogram.count, 1);
    return sum + histogram.meanMs;
  }, 0);
  assert.ok(Math.abs(total - dueToWrite) < 0.001);
  assert.equal(device.connectionObservers.size, 0);
  assert.equal(device.connectionWaiters.size, 0);
});

test('preparation can exhaust the initial deadline and app close cancels a socket wait', async () => {
  const { state, device, metrics, chatId } = driver();
  const history = deferred();
  device.view(chatId).ready = history.promise;
  const preparing = state.dispatch(action('send'), performance.now() - 8100);
  device.socket = { opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {} };
  history.resolve();
  assert.equal(await preparing, null);
  assert.equal(metrics.counts[key('send', 'noWrite.initialSocketDeadline.preparation')], 1);
  assert.equal(metrics.latencies.has(key('send', 'noWrite.noConnectionAttempt')), false);

  await device.disconnect();
  const waiting = state.dispatch(action('send', { id: 2 }), performance.now());
  await Promise.resolve();
  assert.equal(device.connectionWaiters.size, 1);
  await device.close();
  assert.equal(await waiting, null);
  assert.equal(metrics.counts[key('send', 'noWrite.socketClosed.noConnectionAttempt')], 1);
  assert.equal(device.connectionWaiters.size, 0);
  assert.equal(device.connectionObservers.size, 0);
  assert.equal(state.sends.size, 0);
});

test('send, direct and forward classify preparation exits and count a first write once', async t => {
  const { state, device, metrics, chatId, sourceId, manifest } = driver();
  t.after(() => device.close());
  const senderId = device.credentials.userId;
  const frames = [];
  device.socket = {
    opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {},
    send(frame) {
      frames.push(frame);
      if (frame.type === 'send') {
        state.saved(state.sends.get(frame.requestId), { chatId, messageId: ulid(), sequence: '1' }, true);
      }
    },
  };
  const failure = new Fault('http503');
  device.get = async path => {
    if (path === '/users') return [{ id: manifest.devices[1][0].userId }];
    return { messages: [{ id: ulid(), chatId: sourceId, senderId, body: 'seed', sequence: '1', messageVersion: '1' }] };
  };
  device.refreshDirectory = async () => { throw failure; };
  device.openForwardSource = async () => {};
  const direct = action('direct', { id: 2, chat: null, peer: 1 });
  const forward = action('forward', { id: 3, source: 1 });
  assert.ok(await state.dispatch(action('send'), performance.now()));
  assert.equal(await state.dispatch(direct, performance.now()), null);
  assert.ok(await state.dispatch(forward, performance.now()));
  assert.equal(frames[1].recipientId, manifest.devices[1][0].userId);
  assert.equal(frames[2].forwardFromChatId, sourceId);

  device.get = async () => { throw failure; };
  await state.dispatch({ ...direct, id: 4 }, performance.now());
  const restoreStarted = deferred();
  const restore = deferred();
  device.restoreForward = () => {
    restoreStarted.resolve();
    return restore.promise;
  };
  const forwarding = state.dispatch({ ...forward, id: 5 }, performance.now());
  await restoreStarted.promise;
  try {
    assert.equal(metrics.counts[key('forward', 'noWrite.preparationFailed.preparation')], 1);
  } finally {
    restore.resolve();
    await forwarding;
  }
  await state.dispatch(action('send', { id: 6, reference: { back: 1 } }), performance.now());
  const report = metrics.report();
  for (const type of ['send', 'direct', 'forward']) {
    assert.equal(report.counts[key(type, 'firstWrite')], 1);
    assert.equal(report.counts[key(type, 'noWrite')], 1);
    assert.equal(report.counts[key(type, 'noWrite.preparationFailed.preparation')], 1);
    assert.equal(report.latencies[key(type, 'firstWrite.preparation')].count, 1);
    assert.equal(report.latencies[key(type, 'noWrite.preparation')].count, 1);
  }
  assert.equal(report.counts['send.wireAttempts'], 3);
  assert.equal(state.sends.size, 3);
});

test('writer refusals keep the recovery interval separate and unexplained exits are explicit', async t => {
  const { state, device, metrics, chatId } = driver();
  t.after(() => device.close());
  let fail = true;
  device.socket = {
    opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {},
    send(frame) {
      if (fail) throw new Fault('writerCapacity');
      state.saved(state.sends.get(frame.requestId), { chatId, messageId: ulid(), sequence: '1' }, true);
    },
  };
  device.reconcile = async () => 'REJECTED';
  assert.equal(await state.dispatch(action('send'), performance.now()), null);
  assert.equal(metrics.counts[key('send', 'noWrite.writerCapacity.recovery')], 1);
  let checks = 0;
  device.reconcile = async () => {
    checks++;
    fail = false;
    return 'UNKNOWN';
  };
  assert.ok(await state.dispatch(action('send', { id: 2 }), performance.now()));
  assert.equal(checks, 1);
  assert.equal(metrics.counts[key('send', 'firstWrite')], 1);
  assert.equal(metrics.counts[key('send', 'noWrite')], 1);
  assert.equal(metrics.latencies.get(key('send', 'firstWrite.recovery')).count, 1);
  assert.equal(metrics.counts['send.wireAttempts'], 1);
  assert.equal(metrics.counts['send.retries'], 1);
  device.requireSocket = () => { throw new Error('test-only unclassified error'); };
  await state.dispatch(action('send', { id: 3 }), performance.now());
  assert.equal(metrics.counts[key('send', 'noWrite.unknown.write')], 1);
  assert.doesNotMatch(JSON.stringify(metrics.report()), /test-only/);
});

test('retry cancellation and deadline take precedence over the original writer refusal', { timeout: 5000 }, async t => {
  for (const reason of ['socketClosed', 'recoveryDeadline']) {
    await t.test(reason, async t => {
      const { state, device, metrics } = driver();
      t.after(() => device.close());
      const timeout = new AbortController();
      t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
      device.socket = {
        opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {},
        send() { throw new Fault('writerCapacity'); },
      };
      device.reconcile = async () => {
        await device.disconnect();
        return 'UNKNOWN';
      };
      const waiting = deferred();
      const waitForConnection = device.waitForConnection.bind(device);
      device.waitForConnection = signal => {
        const ready = waitForConnection(signal);
        waiting.resolve();
        return ready;
      };
      const sent = state.dispatch(action('send'), performance.now());
      await waiting.promise;
      if (reason === 'socketClosed') await device.close();
      else timeout.abort();
      assert.equal(await sent, null);
      assert.equal(metrics.counts[key('send', 'noWrite')], 1);
      assert.equal(metrics.counts[key('send', 'noWrite.' + reason + '.noConnectionAttempt')], 1);
      assert.equal(metrics.counts[key('send', 'noWrite.writerCapacity.noConnectionAttempt')], undefined);
      assert.equal(metrics.failures['action.send/sendPending'], 1);
      assert.equal(metrics.failures['send.write/writerCapacity'], 1);
      assert.equal(device.connectionObservers.size, 0);
    });
  }
});

test('app close during a failed status lookup preserves the raw failure and records cancellation', async () => {
  const { state, device, metrics } = driver();
  const statusStarted = deferred();
  const status = deferred();
  device.socket = {
    opened: true, ws: { readyState: WebSocket.OPEN }, close: async () => {},
    send() { throw new Fault('writerCapacity'); },
  };
  device.reconcile = () => {
    statusStarted.resolve();
    return status.promise;
  };
  const sending = state.dispatch(action('send'), performance.now());
  await statusStarted.promise;
  await device.close();
  status.reject(new Fault('http503'));
  assert.equal(await sending, null);
  assert.equal(metrics.counts[key('send', 'noWrite.socketClosed.recovery')], 1);
  assert.equal(metrics.counts[key('send', 'noWrite.writerCapacity.recovery')], undefined);
  assert.equal(metrics.counts['send.wireAttempts'], undefined);
  assert.equal(metrics.failures['action.send/http503'], 1);
  assert.equal(metrics.failures['send.write/writerCapacity'], 1);
});

test('scheduled and sharded reports retain pre-write counts and histograms through the merge CLI', { timeout: 5000 }, async t => {
  const sidebar = Array.from({ length: 512 }, (_, id) => action('sidebar', { id, chat: null }));
  const runReport = async (actions, options = {}) => {
    const { plan, manifest } = fixture(actions);
    const metrics = new Measurements();
    const http = new Http({ ticketRate: 4, authRate: 4, sidebarRepair: 'historical' }, metrics);
    return run(plan, manifest, http, metrics, options);
  };
  const capacity = await runReport([...sidebar, action('send', { id: 512 })]);
  assert.equal(capacity.correctness.plannedSends, 1);
  assert.equal(capacity.metrics.counts[key('send', 'noWrite.scheduleCapacity.scheduler')], 1);
  assert.equal(capacity.metrics.latencies[key('send', 'noWrite.scheduler')].count, 1);
  const actions = [action('send'), action('send', { actor: 1, id: 2 }), action('forward', { actor: 1, id: 3, source: 1 })];
  const whole = await runReport(actions);
  const startAt = Date.now();
  const directory = await mkdtemp(join(tmpdir(), 'realistic-load-pre-write-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parts = await Promise.all([0, 1].map(async index => {
    const report = await runReport(actions, { shard: { index, count: 2 }, startAt });
    const path = join(directory, 'shard-' + index + '.json');
    await writeFile(path, JSON.stringify({ ...report, startAt, fingerprint: 'plan', manifestFingerprint: 'manifest' }));
    return path;
  }));
  const mergedPath = join(directory, 'merged.json');
  await assert.rejects(promisify(execFile)(process.execPath, ['tests/realistic-load/main.mjs', 'merge', '--report', mergedPath, ...parts]), error =>
    error.code === 1 && /merged 2 shards.*failed/.test(error.stdout));
  const merged = JSON.parse(await readFile(mergedPath, 'utf8'));
  assert.equal(merged.driverRevision, whole.driverRevision);
  assert.equal(merged.correctness.plannedSends, whole.correctness.plannedSends);
  for (const report of [whole.metrics, whole.metrics.stages[0], merged.metrics, merged.metrics.stages[0]]) {
    assert.equal(report.counts[key('send', 'noWrite.preparationFailed.preparation')], 2);
    assert.equal(report.counts[key('forward', 'noWrite.preparationFailed.preparation')], 1);
    assert.equal(report.latencies[key('send', 'noWrite.dueToOutcome')].count, 2);
    assert.equal(report.latencies[key('forward', 'noWrite.preparation')].count, 1);
  }
});

test('all parts of an outcome use the ramp stage of its recorded timestamp', () => {
  const metrics = new Measurements();
  const start = performance.now() - 1000;
  metrics.startStages([{ users: 1, atMs: 0 }, { users: 2, atMs: 500 }], start);
  const preWrite = new PreWrite(metrics, 'send', start + 10, start + 20);
  preWrite.transition('ticketHttp', start + 30);
  preWrite.finish('noWrite', 'initialSocketDeadline', start + 40);
  const [first, second] = metrics.report().stages;
  assert.equal(first.counts[key('send', 'noWrite')], 1);
  assert.equal(first.counts[key('send', 'noWrite.initialSocketDeadline.ticketHttp')], 1);
  assert.equal(first.latencies[key('send', 'noWrite.dueToOutcome')].meanMs, 30);
  assert.equal(first.latencies[key('send', 'noWrite.preparation')].meanMs, 10);
  assert.equal(first.latencies[key('send', 'noWrite.ticketHttp')].meanMs, 10);
  assert.deepEqual(Object.keys(second.counts), []);
  assert.deepEqual(Object.keys(second.latencies), []);
});
