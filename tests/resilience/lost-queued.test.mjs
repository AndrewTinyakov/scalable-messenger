import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { api } from '../support/api-client.mjs';
import { ulid } from '../support/fixtures.mjs';
import { connect } from '../support/socket-client.mjs';
import { wsUrl } from '../support/runtime.mjs';
import { compose, pendingSendCommands, startWorkers } from '../support/compose.mjs';
import { establishDirect } from '../support/chat-fixtures.mjs';

const resilience = process.env.MESSENGER_RESILIENCE !== '1';

async function until(description, read, accept, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= deadline) throw new Error(`${description}: last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function directConversation(prefix, t) {
  const suffix = randomBytes(5).toString('hex');
  const sender = await api('/auth/register', { method: 'POST', body: { username: `${prefix}_s_${suffix}`, password: 'long-demo-password' } });
  const recipient = await api('/auth/register', { method: 'POST', body: { username: `${prefix}_r_${suffix}`, password: 'long-demo-password' } });
  const senderSocket = await connect(sender.cookie);
  const recipientSocket = await connect(recipient.cookie);
  t.after(() => { senderSocket.socket.close(); recipientSocket.socket.close(); });
  const chat = await establishDirect(sender, recipient, senderSocket, recipientSocket);
  recipientSocket.send({ type: 'applied', chatId: chat.id, sequence: '1' });
  senderSocket.send({ type: 'applied', chatId: chat.id, sequence: '1' });
  return { sender, recipient, recipientSocket, chat };
}

async function connectWithoutReceipts(cookie, t) {
  const ticket = await api('/auth/ws-ticket', { cookie, method: 'POST' });
  const socket = new WebSocket(wsUrl, ['messenger', `messenger-ticket.${ticket.token}`]);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.close(); reject(new Error('WebSocket open timed out')); }, 15000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('WebSocket open failed')); }, { once: true });
  });
  const closed = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }));
  const close = () => { socket.close(); return closed; };
  t.after(close);
  return { send: (frame) => socket.send(JSON.stringify({ version: 1, ...frame })), close };
}

const sendStatus = (sender, requestId) => api(`/sends/${requestId}`, { cookie: sender.cookie });

async function assertSavedOnce({ sender, recipient, recipientSocket, chat }, requestId, body) {
  const status = await until('saved status', () => sendStatus(sender, requestId), (value) => value.status === 'SAVED');
  await until('consumed send commands', pendingSendCommands, (depth) => depth === 0);
  const history = await api(`/chats/${chat.id}/messages?afterSeq=0`, { cookie: recipient.cookie });
  const saved = history.messages.filter((message) => message.body === body);
  assert.equal(saved.length, 1, `history ${JSON.stringify(history.messages)}`);
  assert.equal(saved[0].id, status.messageId);
  assert.equal(saved[0].sequence, status.sequence);
  assert.deepEqual(history.messages.map((message) => message.sequence), ['1', '2']);
  await recipientSocket.waitFor((frame) => frame.type === 'message_saved' && frame.requestId === requestId);
  const deliveries = recipientSocket.frames.filter((frame) => (frame.event ?? frame).type === 'message_saved' && (frame.event ?? frame).requestId === requestId);
  assert.equal(deliveries.length, 1);
  return status;
}

test('a send RabbitMQ accepted is saved once after its socket missed queued and the replacement retried it', {
  skip: resilience,
  timeout: 120000,
}, async (t) => {
  const conversation = await directConversation('lost_queued', t);
  const { sender, chat } = conversation;
  compose('stop', 'messenger-command-processor');
  t.after(() => startWorkers('messenger-command-processor'));
  assert.equal(pendingSendCommands(), 0);

  const requestId = ulid();
  const body = 'Accepted by the broker, queued never seen';
  const lost = await connectWithoutReceipts(sender.cookie, t);
  lost.send({ type: 'send', chatId: chat.id, requestId, body });
  await until('broker acceptance', pendingSendCommands, (depth) => depth === 1);
  await lost.close();

  const replacement = await connect(sender.cookie);
  t.after(() => replacement.socket.close());
  assert.equal((await sendStatus(sender, requestId)).status, 'UNKNOWN');
  replacement.send({ type: 'send', chatId: chat.id, requestId, body });
  await replacement.waitFor((frame) => frame.type === 'queued' && frame.requestId === requestId);
  await until('both attempts held by the broker', pendingSendCommands, (depth) => depth === 2);

  await startWorkers('messenger-command-processor');
  const status = await assertSavedOnce(conversation, requestId, body);
  assert.equal(status.sequence, '2');
});

test('a committed send its socket never confirmed resolves by status and a same-ID retry saves nothing new', {
  skip: resilience,
  timeout: 120000,
}, async (t) => {
  const conversation = await directConversation('lost_saved', t);
  const { sender, chat } = conversation;

  const requestId = ulid();
  const body = 'Committed while the socket was gone';
  const lost = await connectWithoutReceipts(sender.cookie, t);
  lost.send({ type: 'send', chatId: chat.id, requestId, body });
  const committed = await until('committed status', () => sendStatus(sender, requestId), (value) => value.status === 'SAVED');
  await lost.close();

  const replacement = await connect(sender.cookie);
  t.after(() => replacement.socket.close());
  assert.deepEqual(await sendStatus(sender, requestId), committed);
  replacement.send({ type: 'send', chatId: chat.id, requestId, body });
  await replacement.waitFor((frame) => frame.type === 'queued' && frame.requestId === requestId);

  const status = await assertSavedOnce(conversation, requestId, body);
  assert.deepEqual(status, committed);
});
