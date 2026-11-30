import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { api } from '../support/api-client.mjs';
import { ulid } from '../support/fixtures.mjs';
import { connect, sendBatchProtocol } from '../support/socket-client.mjs';

const password = 'long-demo-password';
const enabled = process.env.MESSENGER_SEND_BATCH === '1';

async function register(prefix) {
  const suffix = randomBytes(5).toString('hex');
  return api('/auth/register', { method: 'POST', body: { username: `${prefix}_${suffix}`, password } });
}

const saved = (socket, requestId) => socket.waitFor((frame) => frame.type === 'message_saved' && frame.requestId === requestId);
const queued = (socket, requestId) => socket.waitFor((frame) => frame.type === 'queued' && frame.requestId === requestId);
const rejected = (socket, requestId) => socket.waitFor((frame) => frame.type === 'send_rejected' && frame.requestId === requestId);

test('a negotiated socket sends ordered same-chat envelopes with per-item outcomes', { timeout: 120000, skip: !enabled }, async (t) => {
  const alice = await register('alice');
  const bob = await register('bob');
  const aliceSocket = await connect(alice.cookie, { sendBatch: true });
  const bobSocket = await connect(bob.cookie);
  t.after(() => { aliceSocket.socket.close(); bobSocket.socket.close(); });
  assert.equal(aliceSocket.socket.protocol, sendBatchProtocol);
  assert.equal(bobSocket.socket.protocol, 'messenger');

  const draft = [ulid(), ulid(), ulid()];
  aliceSocket.send({
    type: 'send_batch',
    recipientId: bob.user.id,
    items: draft.map((requestId, index) => ({ requestId, body: `draft ${index + 1}` })),
  });
  for (const requestId of draft) await queued(aliceSocket, requestId);
  const draftSaved = [];
  for (const requestId of draft) draftSaved.push((await saved(bobSocket, requestId)).event ?? await saved(bobSocket, requestId));
  const chatId = draftSaved[0].chatId;
  assert.deepEqual(draftSaved.map((event) => event.sequence), ['1', '2', '3']);
  assert.deepEqual(draftSaved.map((event) => event.body), ['draft 1', 'draft 2', 'draft 3']);
  assert.equal(new Set(draftSaved.map((event) => event.chatId)).size, 1);
  for (const [index, requestId] of draft.entries()) {
    const status = await api(`/sends/${requestId}`, { cookie: alice.cookie });
    assert.equal(status.status, 'SAVED');
    assert.equal(status.sequence, String(index + 1));
  }

  const first = ulid();
  const broken = ulid();
  const blank = ulid();
  const second = ulid();
  const third = ulid();
  const missingTarget = ulid();
  aliceSocket.send({
    type: 'send_batch',
    chatId,
    items: [
      { requestId: first, body: 'mixed 1' },
      { requestId: blank, body: '   ' },
      { requestId: broken, body: 'reply to nothing', replyToMessageId: missingTarget },
      { requestId: second, body: 'mixed 2' },
      { requestId: third, body: 'mixed 3' },
    ],
  });
  for (const requestId of [first, blank, broken, second, third]) await queued(aliceSocket, requestId);
  assert.equal(((await rejected(aliceSocket, blank)).event ?? await rejected(aliceSocket, blank)).reason, 'EMPTY_BODY');
  const rejection = await rejected(aliceSocket, broken);
  assert.equal((rejection.event ?? rejection).reason, 'INVALID_REPLY_TARGET');
  const mixed = [];
  for (const requestId of [first, second, third]) mixed.push((await saved(bobSocket, requestId)).event ?? await saved(bobSocket, requestId));
  assert.deepEqual(mixed.map((event) => event.sequence), ['4', '5', '6']);
  assert.equal((await api(`/sends/${broken}`, { cookie: alice.cookie })).status, 'REJECTED');

  const messagesBefore = (await api(`/chats/${chatId}/messages?afterSeq=0`, { cookie: bob.cookie })).messages;
  assert.deepEqual(messagesBefore.map((message) => message.body), ['draft 1', 'draft 2', 'draft 3', 'mixed 1', 'mixed 2', 'mixed 3']);
  const resentAt = aliceSocket.frames.length;
  const sentinel = ulid();
  aliceSocket.send({
    type: 'send_batch',
    chatId,
    items: [
      { requestId: first, body: 'mixed 1' },
      { requestId: broken, body: 'reply to nothing', replyToMessageId: missingTarget },
      { requestId: second, body: 'mixed 2' },
      { requestId: sentinel, body: 'sentinel' },
    ],
  });
  for (const requestId of [first, broken, second, sentinel]) await aliceSocket.waitFor((frame) => frame.type === 'queued' && frame.requestId === requestId, 20000, resentAt);
  assert.equal(((await saved(bobSocket, sentinel)).event ?? await saved(bobSocket, sentinel)).sequence, '7');
  const messagesAfter = (await api(`/chats/${chatId}/messages?afterSeq=0`, { cookie: bob.cookie })).messages;
  assert.deepEqual(messagesAfter.map((message) => message.id), [...messagesBefore.map((message) => message.id), messagesAfter.at(-1).id]);
  assert.equal(messagesAfter.at(-1).body, 'sentinel');

  const conflicting = aliceSocket.frames.length;
  aliceSocket.send({ type: 'send_batch', chatId, items: [{ requestId: first, body: 'different text' }, { requestId: ulid(), body: 'neighbour' }] });
  const conflict = await aliceSocket.waitFor((frame) => frame.type === 'send_rejected' && frame.requestId === first, 20000, conflicting);
  assert.equal((conflict.event ?? conflict).reason, 'REQUEST_ID_CONFLICT');
  assert.equal((await api(`/sends/${first}`, { cookie: alice.cookie })).status, 'SAVED');
});

test('envelopes stay unavailable to sockets that did not select the capability', { timeout: 60000 }, async (t) => {
  const alice = await register('alice');
  const bob = await register('bob');
  const plain = await connect(alice.cookie);
  t.after(() => plain.socket.close());
  assert.equal(plain.socket.protocol, 'messenger');
  const ids = [ulid(), ulid()];
  plain.send({ type: 'send_batch', recipientId: bob.user.id, items: ids.map((requestId) => ({ requestId, body: 'x' })) });
  for (const requestId of ids) await plain.waitFor((frame) => frame.type === 'error' && frame.code === 'INVALID_FRAME' && frame.requestId === requestId);
  assert.equal(plain.frames.some((frame) => frame.type === 'queued'), false);
  for (const requestId of ids) assert.equal((await api(`/sends/${requestId}`, { cookie: alice.cookie })).status, 'UNKNOWN');
});

test('an envelope from a removed member is rejected per item without consuming sequences', { timeout: 120000, skip: !enabled }, async (t) => {
  const owner = await register('owner');
  const member = await register('member');
  const ownerSocket = await connect(owner.cookie, { sendBatch: true });
  const memberSocket = await connect(member.cookie, { sendBatch: true });
  t.after(() => { ownerSocket.socket.close(); memberSocket.socket.close(); });
  const group = await api('/chats/groups', { cookie: owner.cookie, method: 'POST', body: { name: 'Envelope group', memberIds: [member.user.id] } });
  for (const client of [ownerSocket, memberSocket]) {
    await client.waitFor((frame) => frame.type === 'chat_created' && frame.chatId === group.id);
    client.send({ type: 'subscribe', kind: 'GROUP', chatId: group.id, lastAppliedSequence: '0' });
    await client.waitFor((frame) => frame.type === 'subscribed' && frame.chatId === group.id);
  }
  const before = [ulid(), ulid()];
  memberSocket.send({ type: 'send_batch', chatId: group.id, items: before.map((requestId, index) => ({ requestId, body: `member ${index + 1}` })) });
  for (const requestId of before) await saved(ownerSocket, requestId);

  await api(`/chats/${group.id}/members/${member.user.id}`, { cookie: owner.cookie, method: 'DELETE' });
  await memberSocket.waitFor((frame) => frame.type === 'member_removed' && frame.chatId === group.id, 15000);
  const after = [ulid(), ulid(), ulid()];
  memberSocket.send({ type: 'send_batch', chatId: group.id, items: after.map((requestId, index) => ({ requestId, body: `removed ${index + 1}` })) });
  for (const requestId of after) {
    await queued(memberSocket, requestId);
    const rejection = await rejected(memberSocket, requestId);
    assert.equal((rejection.event ?? rejection).reason, 'NOT_A_MEMBER');
  }
  const owned = ulid();
  ownerSocket.send({ type: 'send_batch', chatId: group.id, items: [{ requestId: owned, body: 'owner after' }] });
  const next = await saved(ownerSocket, owned);
  assert.equal((next.event ?? next).sequence, '4');
});

test('an envelope of escape-heavy bodies stays publishable and saves in order', { timeout: 60000, skip: !enabled }, async (t) => {
  const alice = await register('alice');
  const bob = await register('bob');
  const aliceSocket = await connect(alice.cookie, { sendBatch: true });
  const bobSocket = await connect(bob.cookie);
  t.after(() => { aliceSocket.socket.close(); bobSocket.socket.close(); });
  const ids = Array.from({ length: 6 }, () => ulid());
  aliceSocket.send({
    type: 'send_batch',
    recipientId: bob.user.id,
    items: ids.map((requestId, index) => ({ requestId, body: `${index}${'<&>'.repeat(1300)}` })),
  });
  for (const requestId of ids) await queued(aliceSocket, requestId);
  const events = [];
  for (const requestId of ids) events.push((await saved(bobSocket, requestId)).event ?? await saved(bobSocket, requestId));
  assert.deepEqual(events.map((event) => event.sequence), ['1', '2', '3', '4', '5', '6']);
  assert.equal(aliceSocket.frames.some((frame) => frame.type === 'error'), false);
});
