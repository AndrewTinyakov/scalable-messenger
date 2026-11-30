import { randomBytes } from 'node:crypto';
import { api } from '../support/api-client.mjs';
import { ulid } from '../support/fixtures.mjs';
import { connect } from '../support/socket-client.mjs';

const options = Object.fromEntries(process.argv.slice(2).map((argument) => {
  const [key, value] = argument.replace(/^--/, '').split('=');
  return [key, value];
}));
const conversations = Number(options.conversations ?? 24);
const messages = Number(options.messages ?? 16);
const envelopeSize = Number(options.envelope ?? 8);
const rounds = Number(options.rounds ?? 3);

async function account(prefix) {
  const suffix = randomBytes(5).toString('hex');
  return api('/auth/register', { method: 'POST', body: { username: `${prefix}_${suffix}`, password: 'long-demo-password' } });
}

async function openChat(sender, peer) {
  const socket = await connect(sender.cookie);
  const opening = ulid();
  socket.send({ type: 'send', recipientId: peer.user.id, requestId: opening, body: 'open' });
  const first = await socket.waitFor((frame) => frame.type === 'message_saved' && frame.requestId === opening);
  socket.socket.close();
  return (first.event ?? first).chatId;
}

async function lane(sender, chatId, mode, started) {
  const socket = await connect(sender.cookie, { sendBatch: mode === 'envelope' });
  const queue = Array.from({ length: messages }, (_, index) => ({ requestId: ulid(), body: `burst ${index}` }));
  return { socket, run: async () => {
    const latencies = [];
    let steps = 0;
    while (queue.length) {
      const step = mode === 'envelope' && latencies.length > 0 ? queue.splice(0, envelopeSize) : queue.splice(0, 1);
      const before = socket.frames.length;
      steps += 1;
      if (step.length > 1) socket.send({ type: 'send_batch', chatId, items: step });
      else socket.send({ type: 'send', chatId, requestId: step[0].requestId, body: step[0].body });
      for (const item of step) {
        await socket.waitFor((frame) => frame.type === 'message_saved' && frame.requestId === item.requestId, 30000, before);
        latencies.push(performance.now() - started());
      }
    }
    return { latencies, steps };
  } };
}

const pairs = [];
for (let index = 0; index < conversations; index++) {
  const sender = await account(`burst_a${index}`);
  const peer = await account(`burst_b${index}`);
  pairs.push({ sender, chatId: await openChat(sender, peer) });
}

const report = [];
for (let round = 0; round < rounds; round++) {
  for (const mode of ['single', 'envelope']) {
    let origin = 0;
    const lanes = [];
    for (const { sender, chatId } of pairs) {
      lanes.push(await lane(sender, chatId, mode, () => origin));
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    origin = performance.now();
    const results = await Promise.all(lanes.map((entry) => entry.run()));
    const elapsed = performance.now() - origin;
    const all = results.flatMap((result) => result.latencies).sort((a, b) => a - b);
    const percentile = (p) => all[Math.min(all.length - 1, Math.floor(all.length * p))];
    report.push({
      round,
      mode,
      conversations,
      messagesPerConversation: messages,
      totalMessages: all.length,
      socketFramesPerConversation: results[0].steps,
      elapsedMs: Math.round(elapsed),
      p50Ms: Math.round(percentile(0.5)),
      p95Ms: Math.round(percentile(0.95)),
    });
    for (const entry of lanes) entry.socket.socket.close();
  }
}
for (const row of report) console.log(JSON.stringify(row));
