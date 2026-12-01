import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Device } from './device.mjs';
import { Fault, Measurements } from './transport.mjs';

const wire = name => JSON.parse(readFileSync(new URL('../../contracts/fixtures/valid/' + name + '.json', import.meta.url)));
const stale = wire('latest-stale');
const value = wire('latest');
const revoked = wire('unsubscribed');
const id = stale.items[0].channel.split(':')[1];
const other = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const user = '01BX5ZZKBKACTAV9WEVGEMMVS9';
const row = (id, lastSequence = '41') => ({
  id, kind: 'GROUP', members: [], memberCount: 3, lastSequence, unreadCount: 2, unreadCountCapped: false,
});
const summary = (id, lastSequence = '42') => ({
  id, lastSequence, lastMessage: null, unreadCount: 1, unreadCountCapped: false, mutedForever: false, markedUnread: false,
});
const deferred = () => Promise.withResolvers();
const turn = () => new Promise(resolve => setImmediate(resolve));
const drain = device => Promise.all([...device.state.background]);

function fixture(t, respond, mode = 'batched') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const metrics = new Measurements();
  const controller = new AbortController();
  const device = new Device({
    http: { options: { sidebarRepair: mode }, request: async (_, path, method = 'GET', body) => {
      calls.push([method, path, body]);
      return respond(path, body);
    } },
    metrics, signal: controller.signal, capacity: 1, background: new Set(),
  }, { userId: user }, 0);
  device.phase = 'open';
  device.directory = [row(id), row(other)];
  t.after(async () => {
    controller.abort();
    await device.close();
  });
  return { device, calls, metrics };
}

test('stale items batch loaded rows and retain unread counts until an authoritative repair', async t => {
  const { device, calls, metrics } = fixture(t, () => ({ summaries: [summary(other)] }));
  device.directory[0].unreadEstimated = true;
  device.directory[1].members = [{ id: user }];
  device.onFrame(stale);
  device.onFrame(stale);
  device.onFrame({ type: 'chat_preferences_changed', chatId: other });
  device.onFrame({ ...stale, items: [{ ...stale.items[0], channel: `group:${user}:latest` }] });
  assert.deepEqual(device.directory.map(row => [row.unreadCount, row.unreadEstimated]), [[2, true], [2, undefined]]);
  t.mock.timers.tick(700);
  await drain(device);
  assert.deepEqual(calls, [['POST', '/chats/summaries', { chatIds: [id, other] }]]);
  assert.deepEqual(device.directory.map(row => [row.unreadCount, row.unreadEstimated]), [[2, true], [1, undefined]]);
  assert.deepEqual(device.directory[1].members, [{ id: user }]);
  assert.equal(metrics.counts['sidebar.summaryRepaired'], 1);
});

test('a stale marker fences a running summary and coalesces dirty work during the request', async t => {
  const first = deferred();
  let attempts = 0;
  const { device, calls } = fixture(t, () => ++attempts === 1 ? first.promise : { summaries: [summary(id, '44')] });
  device.onFrame(stale);
  t.mock.timers.tick(700);
  await turn();
  device.onFrame(stale);
  device.onFrame(stale);
  t.mock.timers.tick(5000);
  assert.equal(calls.length, 1);
  first.resolve({ summaries: [summary(id, '43')] });
  await drain(device);
  assert.equal(device.directory[0].lastSequence, '41');
  t.mock.timers.tick(700);
  await drain(device);
  assert.equal(calls.length, 2);
  assert.equal(device.directory[0].lastSequence, '44');
});

test('a newer live value fences a summary, while a newer summary sequence earns another repair', async t => {
  const first = deferred();
  let attempts = 0;
  const { device, calls } = fixture(t, () => ++attempts === 1 ? first.promise : { summaries: [summary(id, '43')] });
  device.onFrame(stale);
  t.mock.timers.tick(700);
  await turn();
  device.onFrame(value);
  assert.equal(device.directory[0].lastMessage.bodyPreview, value.items[0].data.preview);
  first.resolve({ summaries: [summary(id, '43')] });
  await drain(device);
  assert.equal(device.directory[0].lastSequence, '42');
  t.mock.timers.tick(700);
  await drain(device);
  assert.equal(calls.length, 2);
  assert.equal(device.directory[0].lastSequence, '43');
});

test('a sequence hint received during a repair still gets checked against the returned row', async t => {
  const first = deferred();
  let attempts = 0;
  const { device, calls } = fixture(t, () => ++attempts === 1 ? first.promise : { summaries: [summary(id, '44')] });
  device.onFrame(stale);
  t.mock.timers.tick(700);
  await turn();
  const hint = { channel: stale.items[0].channel, skipped: 0, data: { chatId: id, sequence: '44' } };
  device.onFrame({ ...value, items: [hint] });
  device.onFrame({ ...value, items: [hint] });
  first.resolve({ summaries: [summary(id, '42')] });
  await drain(device);
  t.mock.timers.tick(700);
  await drain(device);
  assert.equal(calls.length, 2);
  assert.equal(device.directory[0].lastSequence, '44');
});

test('latest revocation fences pending and running work and prevents an older directory response restoring the row', async t => {
  const oldBatch = deferred();
  const oldDirectory = deferred();
  const newDirectory = deferred();
  let pages = 0;
  const { device, calls } = fixture(t, path => {
    if (path === '/chats/summaries') return oldBatch.promise;
    return ++pages === 1 ? oldDirectory.promise : newDirectory.promise;
  });
  const page = device.refreshDirectory();
  device.onFrame(stale);
  device.onFrame({ type: 'chat_preferences_changed', chatId: other });
  t.mock.timers.tick(700);
  await turn();
  device.onFrame(stale);
  device.onFrame(revoked);
  assert.deepEqual(device.directory.map(row => row.id), [other]);
  oldDirectory.resolve({ chats: [row(id), row(other)] });
  await page;
  oldBatch.resolve({ summaries: [summary(id, '45'), summary(other, '43')] });
  await turn();
  assert.deepEqual(device.directory.map(row => [row.id, row.lastSequence]), [[other, '43']]);
  newDirectory.resolve({ chats: [row(other, '43')] });
  await drain(device);
  t.mock.timers.tick(30_000);
  await drain(device);
  assert.equal(calls.filter(([method]) => method === 'POST').length, 1);
  assert.deepEqual(device.directory.map(row => [row.id, row.lastSequence]), [[other, '43']]);
});

test('latest revocation checks a selected chat and closes it only when the detail request denies access', async t => {
  for (const authorized of [true, false]) {
    await t.test(authorized ? 'authorized' : 'removed', async t => {
      const roster = deferred();
      const { device, calls } = fixture(t, path => {
        if (path.startsWith('/chats?')) return { chats: [row(other)] };
        if (!authorized) throw new Fault('http404');
        return roster.promise;
      });
      const chat = device.directory[0];
      device.selected = chat;
      device.subscribedTo = id;
      device.confirmedStreams.add(id);
      const previousMember = value.items[0].data.senderId;
      const nextMember = value.items[0].data.messageId;
      const watches = [];
      if (authorized) {
        chat.members = [{ id: previousMember }];
        Object.defineProperty(device, 'connected', { value: true });
        device.socket = { presenceTargets: new Map([[previousMember, {}]]), onlineCountChat: id, close: async () => {} };
        device.sidebar = () => {};
        device.offerWatch = ({ type }) => watches.push(device.presenceFrame(type));
      }
      device.onFrame(revoked);
      if (authorized) {
        await turn();
        assert.deepEqual(device.directory.map(row => row.id), [other]);
        assert.deepEqual(watches, []);
        roster.resolve({ id, members: [{ id: nextMember }], memberCount: 3 });
      }
      await drain(device);
      assert.equal(calls.filter(([, path]) => path === '/chats/' + id).length, 1);
      assert.equal(device.selected, authorized ? chat : null);
      assert.equal(device.subscribedTo, authorized ? id : null);
      assert.equal(device.confirmedStreams.has(id), authorized);
      assert.deepEqual(device.directory.map(row => row.id), [other]);
      if (authorized) {
        assert.deepEqual(watches, [{ type: 'watch_presence', add: [nextMember], remove: [previousMember] }]);
      }
    });
  }
});

test('a failed directory refresh releases work for a newer invalidation', async t => {
  const first = deferred();
  let pages = 0;
  const { device, calls } = fixture(t, () => ++pages === 1 ? first.promise : { chats: [row(other, '43')] });
  device.onFrame({ type: 'membership_changed', chatId: other });
  await turn();
  device.onFrame({ type: 'membership_changed', chatId: other });
  first.reject(new Fault('http503'));
  await turn();
  await drain(device);
  assert.deepEqual(calls.map(([, path]) => path), ['/chats?limit=100', '/chats?limit=100']);
  assert.deepEqual(device.directory.map(row => [row.id, row.lastSequence]), [[other, '43']]);
});

test('a still-selected chat rechecks revocation when a membership change supersedes the first attempt', async t => {
  const first = deferred();
  let rosterRequests = 0;
  const { device } = fixture(t, path => {
    if (path.startsWith('/chats?')) return { chats: [row(other)] };
    if (++rosterRequests === 1) return first.promise;
    throw new Fault('http404');
  });
  device.selected = device.directory[0];
  device.subscribedTo = id;
  device.onFrame(revoked);
  await turn();
  device.onFrame({ type: 'membership_changed', chatId: id });
  first.reject(new Fault('http404'));
  await drain(device);
  assert.equal(rosterRequests, 2);
  assert.equal(device.selected, null);
  assert.equal(device.subscribedTo, null);
});

test('an exact estimate repair keeps its quiet delay and detail request', async t => {
  const { device, calls } = fixture(t, () => ({ ...row(id), ...summary(id, '44'), members: [{ id: user }] }));
  device.onFrame({ ...value, items: [{ ...value.items[0], skipped: 2, data: { ...value.items[0].data, sequence: '44' } }] });
  assert.equal(device.directory[0].unreadEstimated, true);
  t.mock.timers.tick(4999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  await drain(device);
  assert.deepEqual(calls, [['GET', '/chats/' + id, undefined]]);
  assert.equal(device.directory[0].unreadCount, 1);
  assert.equal(device.directory[0].unreadEstimated, undefined);
  assert.deepEqual(device.directory[0].members, []);
});

test('a transient batch failure backs off and a rejected batch releases the queue', async t => {
  const first = deferred();
  let attempts = 0;
  const { device, calls, metrics } = fixture(t, () => {
    if (++attempts === 1) return first.promise;
    if (attempts === 2) throw new Fault('http400');
    return { summaries: [summary(other)] };
  });
  device.onFrame(stale);
  t.mock.timers.tick(700);
  await turn();
  device.onFrame(stale);
  first.reject(new Fault('http503'));
  await drain(device);
  t.mock.timers.tick(999);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await drain(device);
  t.mock.timers.tick(30_000);
  assert.equal(calls.length, 2);
  assert.equal(metrics.counts['sidebar.summaryRetry'], 1);
  assert.equal(metrics.failures['sidebar.summary/http400'], 1);
  device.onFrame({ type: 'chat_preferences_changed', chatId: other });
  t.mock.timers.tick(500);
  await drain(device);
  assert.equal(device.directory[1].unreadCount, 1);
});

test('overflow falls back to the directory and keeps the next batch within the API limit', async t => {
  const rows = Array.from({ length: 101 }, (_, index) => row(String(index).padStart(26, '0')));
  let pages = 0;
  const { device, calls, metrics } = fixture(t, path => path === '/chats/summaries'
    ? { summaries: [] } : { chats: ++pages === 1 ? rows.slice(0, 100) : rows.slice(1) });
  await device.refreshDirectory();
  for (const row of rows) device.onFrame({ ...stale, items: [{ ...stale.items[0], channel: `group:${row.id}:latest` }] });
  t.mock.timers.tick(700);
  await drain(device);
  t.mock.timers.tick(700);
  await drain(device);
  assert.deepEqual(calls, [
    ['GET', '/chats?limit=100', undefined],
    ['GET', '/chats?limit=100', undefined],
    ['POST', '/chats/summaries', { chatIds: rows.slice(1, 100).map(row => row.id) }],
  ]);
  assert.equal(metrics.counts['sidebar.summaryOverflow'], 1);
});

test('a superseded batch still reports terminal HTTP failures', async t => {
  const first = deferred();
  let attempts = 0;
  const { device, metrics } = fixture(t, () => ++attempts === 1 ? first.promise : { summaries: [summary(id)] });
  device.onFrame(stale);
  t.mock.timers.tick(700);
  await turn();
  device.onFrame(stale);
  first.reject(new Fault('http400'));
  await drain(device);
  t.mock.timers.tick(700);
  await drain(device);
  assert.equal(device.directory[0].unreadCount, 1);
  assert.equal(metrics.failures['sidebar.summary/http400'], 1);
});

test('roster details from an old selection or membership generation cannot install', async t => {
  const oldSelection = deferred();
  const oldMembership = deferred();
  let requests = 0;
  const { device, calls } = fixture(t, path => {
    if (path.startsWith('/chats?')) return { chats: [row(id), row(other)] };
    return [oldSelection.promise, oldMembership.promise, { id, members: [{ id: user }], memberCount: 3 }][requests++];
  });
  Object.defineProperty(device, 'connected', { value: true });
  device.refreshPresence = device.sidebar = () => {};
  const stateChecks = [];
  device.sync = async id => { stateChecks.push(id); };
  const chat = device.directory[0];
  device.selected = chat;
  const first = device.refreshFeatures(chat, true);
  device.endSelection();
  device.selected = device.directory[1];
  device.endSelection();
  device.selected = chat;
  oldSelection.resolve({ id, members: [{ id: other }], memberCount: 3 });
  await first;
  assert.deepEqual(chat.members, []);
  assert.deepEqual(stateChecks, []);
  const second = device.refreshFeatures(chat, true);
  device.onFrame({ type: 'membership_changed', chatId: id });
  oldMembership.resolve({ id, members: [{ id: other }], memberCount: 3 });
  await second;
  assert.deepEqual(chat.members, []);
  assert.deepEqual(stateChecks, [id]);
  chat.members = [{ id: other }];
  await device.refreshFeatures(chat, true);
  assert.deepEqual(chat.members, [{ id: user }]);
  assert.equal(calls.filter(([, path]) => path === '/chats/' + id).length, 3);
});

test('historical mode ignores stale markers and still repairs with per-chat detail requests', async t => {
  const { device, calls } = fixture(t, () => ({ ...row(id), ...summary(id) }), 'historical');
  device.onFrame(stale);
  assert.equal(device.state.background.size, 0);
  device.onFrame({ type: 'chat_preferences_changed', chatId: id });
  await turn();
  t.mock.timers.tick(500);
  await drain(device);
  assert.deepEqual(calls, [['GET', '/chats/' + id, undefined]]);
});
