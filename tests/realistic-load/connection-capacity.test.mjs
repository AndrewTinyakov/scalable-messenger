import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ulid } from '../support/fixtures.mjs';
import { Run, run } from './run.mjs';
import { Http, Measurements } from './transport.mjs';

const sessionPath = '/v1/auth/session';
const ticketPath = '/v1/auth/ws-ticket';
const directoryPath = '/v1/chats?limit=100';
const logoutPath = '/v1/auth/logout';

async function fixture(t, unauthorized) {
  const credentials = { userId: ulid(), deviceId: 'capacity-device', cookie: 'messenger_session=fixture' };
  const chatId = ulid();
  const messages = `/v1/chats/${chatId}/messages?afterSeq=0&limit=50`;
  const chatState = `/v1/chats/${chatId}/state?minSeq=0&minMemberSeq=0`;
  const requests = [];
  const upgrades = [];
  const frames = [];
  const firstSend = Promise.withResolvers();
  const subscription = Promise.withResolvers();
  const attempts = [];
  const holds = new Map();
  const statuses = new Map([
    [sessionPath, { userId: credentials.userId, deviceId: credentials.deviceId }],
    [directoryPath, { chats: [] }],
    [messages, { messages: [], coverageThroughSequence: '0', nextSequence: '0', hasMore: false }],
    [chatState, { lastSeq: '0', mutationSeq: '0', memberSeq: '0', visibilitySeq: '0', pinsSeq: '0', memberPinsSeq: '0', ownReadThrough: '0', otherReadThrough: '0' }],
    ['/v1/hold', {}],
  ]);
  let tickets = 0;
  const server = createServer((request, response) => {
    const path = request.url;
    requests.push(path);
    const finish = () => {
      if (path === unauthorized) return response.writeHead(401).end();
      if (path === logoutPath) return response.writeHead(204).end();
      if (path === ticketPath) return response.end(JSON.stringify({ token: 'fixture-ticket-' + ++tickets }));
      if (!statuses.has(path)) return response.writeHead(404).end();
      response.end(JSON.stringify(statuses.get(path)));
    };
    if (holds.has(path)) holds.get(path).resolve(finish);
    else finish();
  });
  const ws = new WebSocketServer({ server });
  ws.on('connection', (peer, request) => {
    upgrades.push(request.headers['sec-websocket-protocol'].split(',').map(protocol => protocol.trim()));
    peer.on('message', data => {
      const frame = JSON.parse(data);
      frames.push(frame);
      if (frame.type === 'subscribe_many') subscription.resolve(frame);
      if (frame.type === 'send') firstSend.resolve();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const metrics = new Measurements();
  const http = new Http({ api: 'http://' + host, ws: 'ws://' + host, origin: 'http://' + host,
    ticketRate: 10, authRate: 1, sidebarRepair: 'historical' }, metrics);
  const attempt = http.attempt.bind(http);
  http.attempt = (session, path, ...args) => {
    attempts.push('/v1' + path);
    return attempt(session, path, ...args);
  };
  const queued = async (length = 1) => {
    while (http.queue.length < length) await new Promise(resolve => setTimeout(resolve, 2));
  };
  const action = (type, id = 1) => ({ type, id, at: 0, actor: 0, device: 0, chat: null, persona: 'fixture' });
  const plan = { chats: [], actions: [action('appOpen')], sessions: [], population: [{ persona: 'fixture' }],
    profile: { name: 'connection-capacity', durationMs: 1000, personas: [{ name: 'fixture' }], timing: { lagLimitMs: 1500 } } };
  const manifest = { devices: [[credentials]], chats: [] };
  const state = new Run(plan, manifest, http, metrics);
  const device = state.devices[0][0];
  const dispatch = (type, id) => state.dispatch(action(type, id), performance.now());
  const selectChat = (kind = 'DIRECT') => {
    device.selected = { id: chatId, kind, members: [{ id: credentials.userId }] };
    Object.assign(device.view(chatId), { loaded: true, changesAfter: '0' });
  };
  const hold = path => {
    const received = Promise.withResolvers();
    holds.set(path, received);
    return async () => (await received.promise)();
  };
  const fillHttp = () => {
    const release = hold('/v1/hold');
    const work = http.request(null, '/hold');
    work.catch(() => {});
    return async () => { await release(); await work; };
  };
  t.after(async () => {
    http.controller.abort();
    await device.close();
    server.closeAllConnections();
    await new Promise(resolve => ws.close(resolve));
    await new Promise(resolve => server.close(resolve));
    await Promise.all(state.background);
  });
  return { attempts, requests, upgrades, frames, firstSend: firstSend.promise, subscription: subscription.promise, queued,
    http, metrics, device, dispatch, hold, fillHttp, selectChat, chatId, chatState, messages, plan, manifest };
}

const offered = number => ['messenger', 'messenger-command-errors.v1', 'messenger-ticket.fixture-ticket-' + number];

test('app open waits for a local HTTP slot instead of failing', { timeout: 8000 }, async t => {
  const { attempts, requests, upgrades, queued, http, metrics, plan, manifest, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const running = run(plan, manifest, http, metrics);
  await queued();
  await release();
  const report = await running;
  assert.deepEqual(attempts, ['/v1/hold', sessionPath, directoryPath, ticketPath]);
  assert.deepEqual(requests, ['/v1/hold', sessionPath, directoryPath, ticketPath]);
  assert.deepEqual(upgrades, [offered(1)]);
  assert.equal(report.passed, true);
  assert.ok(report.metrics.counts['http.queued'] >= 1);
  assert.equal(report.metrics.counts['completed.appOpen'], 1);
  assert.deepEqual(Object.keys(report.metrics.failures), []);
  assert.deepEqual(Object.keys(report.metrics.generatorSaturation), []);
});

test('queued requests take slots in arrival order', { timeout: 8000 }, async t => {
  const { requests, upgrades, queued, http, metrics, device, dispatch, hold } = await fixture(t);
  http.inflightLimit = 1;
  const release = hold(directoryPath);
  const opening = dispatch('appOpen');
  await queued();
  await release();
  await opening;
  assert.equal(device.connected, true);
  assert.deepEqual(requests, [sessionPath, directoryPath, ticketPath]);
  assert.deepEqual(upgrades, [offered(1)]);
  assert.equal(http.tickets.report().admitted, 1);
  assert.equal(metrics.counts['completed.appOpen'], 1);
  assert.deepEqual(Object.keys(metrics.failures), []);
});

test('app open subscribes to a group before releasing a waiting send', { timeout: 4000 }, async t => {
  const { subscription, queued, http, device, dispatch, hold, selectChat, chatId, frames, firstSend } = await fixture(t);
  http.inflightLimit = 1;
  const release = hold(directoryPath);
  const opening = dispatch('appOpen');
  await queued();
  selectChat('GROUP');
  device.subscribe(device.selected);
  const sending = device.waitForConnection(AbortSignal.timeout(2000)).then(() => {
    device.send({ type: 'send', chatId, requestId: ulid(), body: 'after recovery' });
  });
  await release();
  await opening;
  await sending;
  await firstSend;
  const frame = await Promise.race([subscription, new Promise(resolve => setTimeout(resolve, 1000, null))]);
  assert.deepEqual(frames.map(item => item.type).filter(type => type === 'subscribe_many' || type === 'send'), ['subscribe_many', 'send']);
  assert.deepEqual(frame, {
    version: 1, type: 'subscribe_many', subscriptions: [{ chatId, kind: 'GROUP', lastAppliedSequence: '0' }],
  });
});

test('reconnect queues its fresh ticket and restores the original subscription and catch-up', { timeout: 8000 }, async t => {
  const { requests, upgrades, subscription, queued, http, metrics, device, dispatch, fillHttp, selectChat, chatId, chatState, messages } = await fixture(t);
  await dispatch('appOpen');
  selectChat();
  await dispatch('disconnect');
  http.inflightLimit = 1;
  const release = fillHttp();
  const reconnecting = dispatch('reconnect');
  await queued();
  await release();
  await reconnecting;
  assert.equal(device.connected, true);
  assert.deepEqual(upgrades, [offered(1), offered(2)]);
  assert.deepEqual(requests.slice(0, 5), [sessionPath, directoryPath, ticketPath, '/v1/hold', ticketPath]);
  assert.deepEqual(requests.slice(5).sort(), [messages, chatState].sort());
  assert.deepEqual(await subscription, {
    version: 1, type: 'subscribe_many', subscriptions: [{ chatId, kind: 'DIRECT', lastAppliedSequence: '0' }],
  });
  assert.equal(http.tickets.report().admitted, 2);
  assert.equal(metrics.counts['completed.reconnect'], 1);
  assert.deepEqual(Object.keys(metrics.failures), []);
});

test('a superseded connect cancels its queued ticket before spending admission', { timeout: 4000 }, async t => {
  const { requests, http, device } = await fixture(t);
  const sleeping = Promise.withResolvers();
  const release = Promise.withResolvers();
  http.tickets.nextAt = Infinity;
  http.tickets.sleep = (_, signal) => {
    sleeping.resolve();
    return Promise.race([release.promise, once(signal, 'abort')]);
  };
  const superseded = device.connect();
  const cancelled = assert.rejects(superseded, { code: 'socketClosed' });
  await sleeping.promise;
  const disconnecting = device.disconnect();
  const replacement = device.connect();
  http.tickets.nextAt = 0;
  release.resolve();
  await Promise.all([cancelled, disconnecting, replacement]);
  assert.deepEqual(requests, [ticketPath]);
  assert.equal(http.tickets.report().admitted, 1);
  assert.equal(http.tickets.report().cancelled, 1);
});

test('a slot wait past its bound reports generator saturation apart from server failures', { timeout: 8000 }, async t => {
  const { attempts, requests, http, metrics, plan, manifest, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  http.queueWaitMs = 50;
  const release = fillHttp();
  const report = await run(plan, manifest, http, metrics);
  await release();
  assert.deepEqual(attempts, ['/v1/hold', sessionPath]);
  assert.deepEqual(requests, ['/v1/hold']);
  assert.equal(report.passed, false);
  assert.equal(report.driverRevision, 13);
  assert.equal(report.metrics.generatorSaturation['action.appOpen/generatorSaturated'], 1);
  assert.deepEqual(Object.keys(report.metrics.failures), []);
  assert.equal(report.metrics.counts['completed.appOpen'], undefined);
  assert.deepEqual(report.failedActionSamples, [{ id: 1, type: 'appOpen', code: 'generatorSaturated' }]);
});

for (const path of [sessionPath, ticketPath]) {
  test(`app open exposes credential rejection for ${path} without retrying`, { timeout: 8000 }, async t => {
    const { attempts, upgrades, metrics, dispatch } = await fixture(t, path);
    await dispatch('appOpen');
    assert.equal(attempts.filter(attempt => attempt === path).length, 1);
    assert.deepEqual(upgrades, []);
    assert.equal(metrics.failures['action.appOpen/http401'], 1);
    assert.equal(metrics.counts['completed.appOpen'], undefined);
  });
}

test('app close cancels a queued session request before a directory request or upgrade', { timeout: 8000 }, async t => {
  const { attempts, upgrades, queued, http, metrics, device, dispatch, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const opening = dispatch('appOpen');
  await queued();
  await dispatch('appClose', 2);
  await opening;
  await release();
  assert.equal(device.phase, 'closed');
  assert.equal(http.queue.length, 0);
  assert.deepEqual(attempts, ['/v1/hold', sessionPath]);
  assert.deepEqual(upgrades, []);
  assert.equal(metrics.failures['action.appOpen/socketClosed'], 1);
});

test('disconnect cancels the queued ticket of a superseded connection revision', { timeout: 8000 }, async t => {
  const { attempts, upgrades, queued, http, metrics, device, dispatch, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const stale = dispatch('reconnect');
  await queued();
  const disconnected = dispatch('disconnect', 2);
  const replacement = dispatch('reconnect', 3);
  await Promise.all([stale, disconnected, release(), replacement]);
  assert.equal(device.connected, true);
  assert.deepEqual(attempts, ['/v1/hold', ticketPath, ticketPath]);
  assert.deepEqual(upgrades, [offered(1)]);
  assert.equal(metrics.failures['action.reconnect/socketClosed'], 1);
  assert.equal(metrics.counts['completed.reconnect'], 1);
});
