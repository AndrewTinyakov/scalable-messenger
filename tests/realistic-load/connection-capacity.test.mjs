import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ulid } from '../support/fixtures.mjs';
import { Run, run } from './run.mjs';
import { Fault, Http, Measurements } from './transport.mjs';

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
  const refusal = Promise.withResolvers();
  const retry = Promise.withResolvers();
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
  const count = metrics.count.bind(metrics);
  metrics.count = (name, ...args) => {
    count(name, ...args);
    if (name.startsWith('http.capacityRetries.')) retry.resolve(name);
  };
  const http = new Http({ api: 'http://' + host, ws: 'ws://' + host, origin: 'http://' + host,
    ticketRate: 10, authRate: 1, sidebarRepair: 'historical' }, metrics);
  const attempt = http.attempt.bind(http);
  http.attempt = async (session, path, ...args) => {
    attempts.push('/v1' + path);
    try {
      return await attempt(session, path, ...args);
    } catch (error) {
      if (error instanceof Fault && error.code === 'httpCapacity') refusal.resolve('/v1' + path);
      throw error;
    }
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
  return { attempts, requests, upgrades, frames, firstSend: firstSend.promise, subscription: subscription.promise, refusal: refusal.promise, retry: retry.promise,
    http, metrics, device, dispatch, hold, fillHttp, selectChat, chatId, chatState, messages, plan, manifest };
}

const offered = number => ['messenger', 'messenger-command-errors.v1', 'messenger-ticket.fixture-ticket-' + number];

test('app open restores its session after one local HTTP refusal', { timeout: 8000 }, async t => {
  const { attempts, requests, upgrades, refusal, http, metrics, plan, manifest, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const running = run(plan, manifest, http, metrics);
  assert.equal(await refusal, sessionPath);
  http.inflightLimit = 256;
  await release();
  const report = await running;
  assert.deepEqual(attempts, ['/v1/hold', sessionPath, sessionPath, directoryPath, ticketPath]);
  assert.deepEqual(requests, ['/v1/hold', sessionPath, directoryPath, ticketPath]);
  assert.deepEqual(upgrades, [offered(1)]);
  assert.equal(report.passed, true);
  assert.equal(report.metrics.counts['http.capacityRetries.session'], 1);
  assert.equal(report.schedule.offered, 1);
  assert.equal(report.metrics.counts['completed.appOpen'], 1);
  assert.deepEqual(Object.keys(report.metrics.failures), []);
});

test('app open retries only a refused ticket while its original directory request runs', { timeout: 8000 }, async t => {
  const { attempts, requests, upgrades, refusal, http, metrics, device, dispatch, hold } = await fixture(t);
  http.inflightLimit = 1;
  const release = hold(directoryPath);
  const opening = dispatch('appOpen');
  assert.equal(await refusal, ticketPath);
  await release();
  await opening;
  assert.equal(device.connected, true);
  assert.deepEqual(attempts, [sessionPath, directoryPath, ticketPath, ticketPath]);
  assert.deepEqual(requests, [sessionPath, directoryPath, ticketPath]);
  assert.deepEqual(upgrades, [offered(1)]);
  assert.equal(http.tickets.report().admitted, 2);
  assert.equal(metrics.counts['http.capacityRetries.ticket'], 1);
  assert.equal(metrics.counts['completed.appOpen'], 1);
  assert.deepEqual(Object.keys(metrics.failures), []);
});

test('app open subscribes to a group before releasing a waiting send', { timeout: 4000 }, async t => {
  const { subscription, refusal, http, device, dispatch, hold, selectChat, chatId, frames, firstSend } = await fixture(t);
  http.inflightLimit = 1;
  const release = hold(directoryPath);
  const opening = dispatch('appOpen');
  assert.equal(await refusal, ticketPath);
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

test('reconnect paces its fresh ticket again and restores the original subscription and catch-up', { timeout: 8000 }, async t => {
  const { attempts, requests, upgrades, subscription, refusal, retry, http, metrics, device, dispatch, fillHttp, selectChat, chatId, chatState, messages } = await fixture(t);
  await dispatch('appOpen');
  selectChat();
  await dispatch('disconnect');
  http.inflightLimit = 1;
  const release = fillHttp();
  const reconnecting = dispatch('reconnect');
  assert.equal(await refusal, ticketPath);
  assert.equal(await Promise.race([retry, reconnecting.then(() => null)]), 'http.capacityRetries.ticket');
  http.inflightLimit = 256;
  await release();
  await reconnecting;
  assert.equal(device.connected, true);
  assert.deepEqual(upgrades, [offered(1), offered(2)]);
  assert.equal(attempts.filter(path => path === ticketPath).length, 3);
  assert.deepEqual(requests.slice(0, 5), [sessionPath, directoryPath, ticketPath, '/v1/hold', ticketPath]);
  assert.deepEqual(requests.slice(5).sort(), [messages, chatState].sort());
  assert.deepEqual(await subscription, {
    version: 1, type: 'subscribe_many', subscriptions: [{ chatId, kind: 'DIRECT', lastAppliedSequence: '0' }],
  });
  assert.equal(http.tickets.report().admitted, 3);
  assert.equal(metrics.counts['offered.reconnect'], 1);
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

test('persistent HTTP capacity fails the report after exactly one recovery attempt', { timeout: 8000 }, async t => {
  const { attempts, requests, http, metrics, plan, manifest, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const report = await run(plan, manifest, http, metrics);
  await release();
  assert.deepEqual(attempts, ['/v1/hold', sessionPath, sessionPath]);
  assert.deepEqual(requests, ['/v1/hold']);
  assert.equal(report.passed, false);
  assert.equal(report.driverRevision, 8);
  assert.equal(report.schedule.offered, 1);
  assert.equal(report.metrics.failures['action.appOpen/httpCapacity'], 1);
  assert.equal(report.metrics.counts['completed.appOpen'], undefined);
  assert.deepEqual(report.failedActionSamples, [{ id: 1, type: 'appOpen', code: 'httpCapacity' }]);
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

test('app close cancels a refused session before a directory request or upgrade', { timeout: 8000 }, async t => {
  const { attempts, upgrades, retry, http, metrics, device, dispatch, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const opening = dispatch('appOpen');
  assert.equal(await retry, 'http.capacityRetries.session');
  await dispatch('appClose', 2);
  await opening;
  await release();
  assert.equal(device.phase, 'closed');
  assert.deepEqual(attempts, ['/v1/hold', sessionPath]);
  assert.deepEqual(upgrades, []);
  assert.equal(metrics.failures['action.appOpen/socketClosed'], 1);
});

test('disconnect cancels the refused ticket of a superseded connection revision', { timeout: 8000 }, async t => {
  const { attempts, upgrades, retry, http, metrics, device, dispatch, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const stale = dispatch('reconnect');
  assert.equal(await retry, 'http.capacityRetries.ticket');
  const disconnected = dispatch('disconnect', 2);
  http.inflightLimit = 256;
  const replacement = dispatch('reconnect', 3);
  await Promise.all([stale, disconnected, replacement, release()]);
  assert.equal(device.connected, true);
  assert.deepEqual(attempts, ['/v1/hold', ticketPath, ticketPath]);
  assert.deepEqual(upgrades, [offered(1)]);
  assert.equal(metrics.failures['action.reconnect/socketClosed'], 1);
  assert.equal(metrics.counts['completed.reconnect'], 1);
});

test('logout cancels a refused ticket before the logout HTTP response arrives', { timeout: 8000 }, async t => {
  const { attempts, upgrades, retry, http, metrics, device, dispatch, fillHttp, hold } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  const stale = dispatch('reconnect');
  assert.equal(await retry, 'http.capacityRetries.ticket');
  const confirmLogout = hold(logoutPath);
  http.inflightLimit = 256;
  const logout = dispatch('logout', 2);
  await stale;
  await confirmLogout();
  await logout;
  await release();
  assert.equal(device.phase, 'closed');
  assert.equal(device.credentials.cookie, undefined);
  assert.deepEqual(attempts, ['/v1/hold', ticketPath, logoutPath]);
  assert.deepEqual(upgrades, []);
  assert.equal(metrics.failures['action.reconnect/socketClosed'], 1);
  assert.equal(metrics.counts['completed.logout'], 1);
});

test('foreground still reports capacity refusals in directory and session refresh', { timeout: 8000 }, async t => {
  const { attempts, requests, http, metrics, dispatch, fillHttp } = await fixture(t);
  http.inflightLimit = 1;
  const release = fillHttp();
  await dispatch('foreground');
  await release();
  assert.equal(attempts.filter(path => path === sessionPath).length, 1);
  assert.equal(attempts.filter(path => path === directoryPath).length, 1);
  assert.deepEqual(requests, ['/v1/hold']);
  assert.equal(metrics.failures['action.foreground/httpCapacity'], 1);
  assert.equal(metrics.counts['http.capacityRetries.session'], undefined);
});

test('a catch-up refusal stays visible without repeating the connection or history request', { timeout: 8000 }, async t => {
  const { attempts, requests, upgrades, refusal, http, metrics, dispatch, hold, selectChat, chatState, messages } = await fixture(t);
  await dispatch('appOpen');
  selectChat();
  await dispatch('disconnect');
  http.inflightLimit = 1;
  const release = hold(chatState);
  const reconnecting = dispatch('reconnect');
  assert.equal(await refusal, messages);
  await release();
  await reconnecting;
  assert.deepEqual(upgrades, [offered(1), offered(2)]);
  assert.deepEqual(attempts, [sessionPath, directoryPath, ticketPath, ticketPath, chatState, messages]);
  assert.deepEqual(requests, [sessionPath, directoryPath, ticketPath, ticketPath, chatState]);
  assert.equal(metrics.failures['action.reconnect/httpCapacity'], 1);
  assert.equal(metrics.counts['completed.reconnect'], undefined);
});
