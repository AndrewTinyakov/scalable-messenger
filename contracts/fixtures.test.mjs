import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import YAML from 'yaml';

const root = new URL('./', import.meta.url);
const readJSON = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addKeyword({
  keyword: 'x-messenger-group-room',
  type: 'object',
  validate: (enabled, value) => !enabled || value.room === `group:${value.chatId}`,
});
ajv.addSchema(YAML.parse(readFileSync(new URL('schemas/common/chat-kind.yaml', root), 'utf8')), new URL('schemas/common/chat-kind.yaml', root).href);
ajv.addSchema(YAML.parse(readFileSync(new URL('schemas/message/command/send-command-item-v1.yaml', root), 'utf8')), new URL('schemas/message/command/send-command-item-v1.yaml', root).href);
addFormats(ajv);
const validate = (path) => ajv.compile({
  ...YAML.parse(readFileSync(new URL(path, root), 'utf8')),
  $id: new URL(path, root).href,
});

const command = validate('schemas/message/command/send-message-v1.yaml');
const batchCommand = validate('schemas/message/command/send-message-batch-v1.yaml');
const socketSendBatch = validate('schemas/socket/frame/send-batch-v1.yaml');
const saved = validate('schemas/message/event/message-saved-v1.yaml');
const rejected = validate('schemas/message/event/send-rejected-v1.yaml');
const created = validate('schemas/message/event/chat-created-v1.yaml');
const removed = validate('schemas/message/event/member-removed-v1.yaml');
const sessionRevoked = validate('schemas/message/event/session-revoked-v1.yaml');
const socketSend = validate('schemas/socket/frame/send-v1.yaml');
const socketCreated = validate('schemas/socket/frame/chat-created-v1.yaml');
const socketRemoved = validate('schemas/socket/frame/member-removed-v1.yaml');
const socketSubscribe = validate('schemas/socket/frame/subscribe-v1.yaml');
const socketSubscribeMany = validate('schemas/socket/frame/subscribe-many-v1.yaml');
const socketDismissed = validate('schemas/socket/frame/dismissed-v1.yaml');
const socketReceivedMessage = validate('schemas/socket/frame/received-message-v1.yaml');
const socketUnsubscribe = validate('schemas/socket/frame/unsubscribe-v1.yaml');
const socketSubscriptionExpired = validate('schemas/socket/frame/subscription-expired-v1.yaml');
const socketSaved = validate('schemas/socket/frame/message-saved-v1.yaml');
const socketRejected = validate('schemas/socket/frame/send-rejected-v1.yaml');
const socketQueued = validate('schemas/socket/frame/queued-v1.yaml');
const socketSubscribed = validate('schemas/socket/frame/subscribed-v1.yaml');
const socketRecoveryFailed = validate('schemas/socket/frame/recovery-failed-v1.yaml');
const socketError = validate('schemas/socket/frame/error-v1.yaml');

test('shared wire fixtures match their schemas', () => {
  assert.equal(command(readJSON('fixtures/valid/send-command.json')), true, JSON.stringify(command.errors));
  assert.equal(command(readJSON('fixtures/valid/direct-send-command.json')), true, JSON.stringify(command.errors));
  assert.equal(created(readJSON('fixtures/valid/chat-created.json')), true, JSON.stringify(created.errors));
  assert.equal(removed(readJSON('fixtures/valid/member-removed.json')), true, JSON.stringify(removed.errors));
  assert.equal(sessionRevoked(readJSON('fixtures/valid/session-revoked.json')), true, JSON.stringify(sessionRevoked.errors));
  assert.equal(saved(readJSON('fixtures/valid/message-saved.json')), true, JSON.stringify(saved.errors));
  assert.equal(rejected(readJSON('fixtures/valid/send-rejected.json')), true, JSON.stringify(rejected.errors));
});

test('strict contracts reject malformed command and event data', () => {
  const validCommand = readJSON('fixtures/valid/send-command.json');
  const validSaved = readJSON('fixtures/valid/message-saved.json');
  const validRejected = readJSON('fixtures/valid/send-rejected.json');
  assert.equal(command(readJSON('fixtures/invalid/unknown-field-command.json')), false);
  assert.equal(command({ ...validCommand, senderId: 'not-an-ulid' }), false);
  assert.equal(command({ ...validCommand, body: null }), false);
  assert.equal(command({ ...validCommand, sentAt: 'yesterday' }), false);
  assert.equal(command({ ...validCommand, requestId: undefined }), false);
  const directCommand = readJSON('fixtures/valid/direct-send-command.json');
  assert.equal(command({ ...directCommand, recipientId: 'not-an-ulid' }), false);
  assert.equal(command({ ...validCommand, chatId: undefined }), false);
  assert.equal(command({ ...validCommand, recipientId: directCommand.recipientId }), false);
  assert.equal(socketSend({ type: 'send', version: 1, recipientId: directCommand.recipientId, requestId: directCommand.requestId, body: directCommand.body }), true, JSON.stringify(socketSend.errors));
  assert.equal(socketSend({ type: 'send', version: 1, chatId: validCommand.chatId, recipientId: directCommand.recipientId, requestId: validCommand.requestId, body: validCommand.body }), false);
  assert.equal(saved({ ...validSaved, sequence: 9007199254740993 }), false);
  assert.equal(saved({ ...validSaved, sequence: '-1' }), false);
  assert.equal(rejected({ ...validRejected, reason: 'MAYBE' }), false);
  assert.equal(rejected(readJSON('fixtures/invalid/send-rejected-both-targets.json')), false);
  assert.equal(rejected({ ...validRejected, chatId: undefined }), false);
  const validRevocation = readJSON('fixtures/valid/session-revoked.json');
  assert.equal(sessionRevoked({ ...validRevocation, sessionId: 'invalid' }), false);
  assert.equal(sessionRevoked({ ...validRevocation, userId: 'extra-field' }), false);
  const validRemoval = readJSON('fixtures/valid/member-removed.json');
  assert.equal(removed({ ...validRemoval, memberId: undefined }), false);
  assert.equal(removed({ ...validRemoval, room: `group:${validRemoval.chatId}` }), true, JSON.stringify(removed.errors));
});

test('server socket frame schemas preserve durable and replay metadata', () => {
  const savedEvent = readJSON('fixtures/valid/message-saved.json');
  const rejectedEvent = readJSON('fixtures/valid/send-rejected.json');
  const createdEvent = readJSON('fixtures/valid/chat-created.json');
  const removedEvent = readJSON('fixtures/valid/member-removed.json');
  assert.equal(socketRemoved({ ...removedEvent, room: `group:${removedEvent.chatId}`, epoch: 'epoch', streamId: '1-0' }), true, JSON.stringify(socketRemoved.errors));
  const cursor = { epoch: '01ARZ3NDEKTSV4RRFFQ69G5FAY', streamId: '1758877201000-0' };
  assert.equal(socketSaved({ ...savedEvent, ...cursor }), true, JSON.stringify(socketSaved.errors));
  assert.equal(socketRejected({ ...rejectedEvent, ...cursor }), true, JSON.stringify(socketRejected.errors));
  assert.equal(socketCreated({ ...createdEvent, ...cursor }), true, JSON.stringify(socketCreated.errors));
  assert.equal(socketRemoved({ ...removedEvent, ...cursor }), true, JSON.stringify(socketRemoved.errors));
  assert.equal(socketRemoved({ ...removedEvent, ...cursor, memberId: undefined }), false);
  assert.equal(socketSubscribe({ type: 'subscribe', version: 1, kind: 'GROUP', chatId: createdEvent.chatId }), true, JSON.stringify(socketSubscribe.errors));
  assert.equal(socketSubscribeMany({ type: 'subscribe_many', version: 1, subscriptions: [{ kind: 'GROUP', chatId: createdEvent.chatId }] }), true, JSON.stringify(socketSubscribeMany.errors));
  assert.equal(socketSubscribeMany({ type: 'subscribe_many', version: 1, subscriptions: [] }), false);
  assert.equal(socketSubscribe({ type: 'subscribe', version: 1, chatId: createdEvent.chatId }), false);
  assert.equal(socketUnsubscribe({ type: 'unsubscribe', version: 1, chatId: createdEvent.chatId }), true, JSON.stringify(socketUnsubscribe.errors));
  assert.equal(socketDismissed({ type: 'dismissed', version: 1, chatId: createdEvent.chatId, sequence: '9007199254740993' }), true, JSON.stringify(socketDismissed.errors));
  assert.equal(socketDismissed({ type: 'dismissed', version: 1, chatId: createdEvent.chatId, sequence: '0' }), false);
  assert.equal(socketDismissed({ type: 'dismissed', version: 1, chatId: createdEvent.chatId, sequence: '2', epoch: 'old' }), false);
  assert.equal(socketReceivedMessage({ type: 'received_message', version: 1, chatId: createdEvent.chatId, sequence: '9007199254740993' }), true, JSON.stringify(socketReceivedMessage.errors));
  assert.equal(socketReceivedMessage({ type: 'received_message', version: 1, chatId: createdEvent.chatId, sequence: '0' }), false);
  assert.equal(socketReceivedMessage({ type: 'received_message', version: 1, chatId: createdEvent.chatId, sequence: '2', streamId: 'old' }), false);
  assert.equal(socketSubscriptionExpired({ type: 'subscription_expired', version: 1, chatId: createdEvent.chatId }), true, JSON.stringify(socketSubscriptionExpired.errors));
  assert.equal(socketCreated({ ...createdEvent, ...cursor, room: 'group:' + createdEvent.chatId }), false);
  assert.equal(socketQueued({
    type: 'queued', version: 1, chatId: savedEvent.chatId, requestId: savedEvent.requestId,
  }), true, JSON.stringify(socketQueued.errors));
  assert.equal(socketSubscribed({
    type: 'subscribed', version: 1, chatId: savedEvent.chatId, room: savedEvent.room,
  }), true, JSON.stringify(socketSubscribed.errors));
  assert.equal(socketRecoveryFailed({
    type: 'recovery_failed', version: 1, chatId: savedEvent.chatId,
  }), true, JSON.stringify(socketRecoveryFailed.errors));
  assert.equal(socketError({ type: 'error', version: 1, code: 'INVALID_FRAME' }), true, JSON.stringify(socketError.errors));
  for (const name of ['socket-watch-presence-error', 'socket-watch-online-count-error']) {
    assert.equal(socketError(readJSON(`fixtures/valid/${name}.json`)), true, JSON.stringify(socketError.errors));
  }
  assert.equal(socketError(readJSON('fixtures/invalid/socket-error-unknown-command.json')), false);
  assert.equal(socketSaved({ ...savedEvent, ...cursor, sequence: 9007199254740993 }), false);
  assert.equal(socketRejected({ ...rejectedEvent, ...cursor, reason: 'MAYBE' }), false);
  assert.equal(socketQueued({ type: 'queued', version: 1, requestId: savedEvent.requestId }), false);
});

const membershipChanged = validate('schemas/message/event/membership-changed-v1.yaml');
const socketMembershipChanged = validate('schemas/socket/frame/membership-changed-v1.yaml');

test('membership invalidation requires matching group room and strict metadata', () => {
  const event = readJSON('fixtures/valid/membership-changed.json');
  const cursor = { epoch: 'epoch', streamId: '1758877201000-0' };
  assert.equal(membershipChanged(event), true, JSON.stringify(membershipChanged.errors));
  assert.equal(socketMembershipChanged({ ...event, ...cursor }), true);
  for (const invalid of [
    { room: `user:${event.chatId}` },
    { room: 'group:01ARZ3NDEKTSV4RRFFQ69G5FAW' },
    { chatId: undefined }, { eventId: 'invalid' }, { version: 2 },
    { sequence: '1' }, { requestId: event.eventId }, { memberId: event.eventId },
  ]) {
    assert.equal(membershipChanged({ ...event, ...invalid }), false);
    assert.equal(socketMembershipChanged({ ...event, ...cursor, ...invalid }), false);
  }
  assert.equal(membershipChanged({ ...event, ...cursor }), false);
  assert.equal(socketMembershipChanged(event), false);
  assert.equal(socketMembershipChanged({ ...event, ...cursor, epoch: '' }), false);
  assert.equal(socketMembershipChanged({ ...event, ...cursor, streamId: 'invalid' }), false);
});

const changed = validate('schemas/message/event/message-changed-v1.yaml');
const chatDeleted = validate('schemas/message/event/chat-deleted-v1.yaml');
const readsChanged = validate('schemas/message/event/reads-changed-v1.yaml');
const socketChanged = validate('schemas/socket/frame/message-changed-v1.yaml');
const socketPresence = validate('schemas/socket/frame/presence-v1.yaml');
const watchPresence = validate('schemas/socket/frame/watch-presence-v1.yaml');

test('feature fixtures preserve versions, reply identity and empty tombstones', () => {
  for (const name of ['message-saved-reply', 'message-saved-deleted-reply']) {
    assert.equal(saved(readJSON(`fixtures/valid/${name}.json`)), true, JSON.stringify(saved.errors));
  }
  for (const name of ['message-changed', 'message-deleted']) {
    const event = readJSON(`fixtures/valid/${name}.json`);
    assert.equal(changed(event), true, JSON.stringify(changed.errors));
    assert.equal(socketChanged({ ...event, epoch: 'epoch', streamId: '1-0' }), true, JSON.stringify(socketChanged.errors));
    assert.equal(changed({ ...event, messageVersion: 2 }), false);
    assert.equal(changed({ ...event, requestId: event.eventId }), false);
  }
  assert.equal(chatDeleted(readJSON('fixtures/valid/chat-deleted.json')), true);
  assert.equal(readsChanged(readJSON('fixtures/valid/reads-changed.json')), true);
  assert.equal(command(readJSON('fixtures/valid/send-reply-command.json')), true);
  assert.equal(changed({ ...readJSON('fixtures/valid/message-deleted.json'), body: undefined }), false);
  const quote = readJSON('fixtures/valid/message-saved-deleted-reply.json');
  assert.equal(saved({ ...quote, replyBody: 'deleted text' }), false);
  assert.equal(saved({ ...readJSON('fixtures/valid/message-saved.json'), replyBody: '' }), false);
});

test('presence frames carry transitions by user and never chat identity', () => {
  const event = readJSON('fixtures/valid/socket-presence.json');
  const [status] = event.statuses;
  assert.equal(socketPresence(event), true, JSON.stringify(socketPresence.errors));
  assert.equal(socketPresence({ ...event, statuses: [] }), true);
  assert.equal(socketPresence({ ...event, chatId: status.userId }), false);
  assert.equal(socketPresence({ ...event, statuses: [{ ...status, online: 'yes' }] }), false);
  assert.equal(socketPresence({ ...event, statuses: [{ ...status, lastSeen: 'yesterday' }] }), false);
  assert.equal(socketPresence({ ...event, statuses: [{ ...status, lastSeen: 'recently', lastSeenAt: '2026-11-04T00:00:00Z' }] }), false);
  const frame = readJSON('fixtures/valid/watch-presence.json');
  assert.equal(watchPresence(frame), true, JSON.stringify(watchPresence.errors));
  assert.equal(watchPresence({ type: 'watch_presence', version: 1 }), true);
  assert.equal(watchPresence({ ...frame, add: [status.userId, status.userId] }), false);
  assert.equal(watchPresence({ ...frame, chatId: status.userId }), false);
  assert.equal(watchPresence({ ...frame, add: Array.from({ length: 501 }, (_, i) => `01ARZ3NDEKTSV4RRFFQ6${String(i).padStart(6, '0')}`) }), false);
  const schemas = Object.fromEntries(['activity', 'watch-online-count', 'online-count', 'presence-config'].map((name) => [name, validate(`schemas/socket/frame/${name}-v1.yaml`)]));
  for (const [name, schema] of Object.entries(schemas)) {
    const fixture = readJSON(`fixtures/valid/${name}.json`);
    assert.equal(schema(fixture), true, JSON.stringify(schema.errors));
    assert.equal(schema({ ...fixture, body: 'forbidden' }), false);
  }
  assert.equal(schemas['online-count']({ ...readJSON('fixtures/valid/online-count.json'), members: 201 }), false);
  assert.equal(chatDeleted({ ...readJSON('fixtures/valid/chat-deleted.json'), observedAt: '' }), false);
});


test('bodyless recovery hints and viewer-resolved live replies share strict fixtures', () => {
  const hint = validate('schemas/message/event/history-changed-v1.yaml');
  const socketHint = validate('schemas/socket/frame/history-changed-v1.yaml');
  const fixture = readJSON('fixtures/valid/history-changed.json');
  assert.equal(hint(fixture), true, JSON.stringify(hint.errors));
  assert.equal(socketHint({ ...fixture, epoch: 'epoch', streamId: '1-0' }), true);
  assert.equal(hint({ ...fixture, body: 'removed text' }), false);
  assert.equal(hint({ ...fixture, mutationRevision: '1' }), false);
  assert.equal(hint({ ...fixture, seq: undefined }), true, 'a replayed saved message carries no counter');
  assert.equal(hint({ ...fixture, seq: undefined, memberSeq: '2' }), true, JSON.stringify(hint.errors));
  assert.equal(hint({ ...fixture, seq: '0' }), false);
  assert.equal(socketHint({ ...fixture, memberSeq: '2', epoch: 'epoch', streamId: '1-0' }), true, 'replay coalescing can merge shared and private hints');
  const reply = readJSON('fixtures/valid/message-saved-reply-identity.json');
  assert.equal(saved(reply), true, JSON.stringify(saved.errors));
  assert.equal(socketSaved({ ...reply, epoch: 'epoch', streamId: '1-0' }), true);
  assert.equal(saved({ ...reply, replyBody: 'unverified preview' }), false);
  const reference = validate('schemas/message/event/saved-message-reference-v1.yaml');
  const { type, version, eventId, room, chatId, requestId, messageId, sequence } = reply;
  const row = { type, version, eventId, room, chatId, requestId, messageId, sequence };
  assert.equal(reference(row), true);
  assert.equal(reference({ ...row, body: 'retained text' }), false);
});

test('personal chat preferences, message pins and forwards share strict wire fixtures', () => {
  const preferences = validate('schemas/message/event/chat-preferences-changed-v1.yaml');
  const socketPreferences = validate('schemas/socket/frame/chat-preferences-changed-v1.yaml');
  const pins = validate('schemas/message/event/pins-changed-v1.yaml');
  const socketPins = validate('schemas/socket/frame/pins-changed-v1.yaml');
  const changed = readJSON('fixtures/valid/chat-preferences-changed.json');
  const pinned = readJSON('fixtures/valid/pins-changed.json');
  const live = { epoch: 'epoch-1', streamId: '1-0' };
  assert.equal(preferences(changed), true, JSON.stringify(preferences.errors));
  assert.equal(socketPreferences({ ...changed, ...live }), true, JSON.stringify(socketPreferences.errors));
  assert.equal(preferences({ ...changed, room: `group:${changed.chatId}` }), false);
  assert.equal(preferences({ ...changed, mutedUntil: '2026-11-05T10:00:00Z' }), false);
  assert.equal(pins(pinned), true, JSON.stringify(pins.errors));
  assert.equal(pins({ ...pinned, room: 'user:01ARZ3NDEKTSV4RRFFQ69G5FAX' }), true, JSON.stringify(pins.errors));
  assert.equal(socketPins({ ...pinned, ...live }), true, JSON.stringify(socketPins.errors));
  assert.equal(socketPins(pinned), false);

  const forward = readJSON('fixtures/valid/send-forward-command.json');
  assert.equal(command(forward), true, JSON.stringify(command.errors));
  assert.equal(command({ ...forward, forwardFromMessageId: undefined }), false);
  assert.equal(command({ ...forward, replyToMessageId: forward.forwardFromMessageId }), false);
  const { chatId, ...withoutChat } = forward;
  assert.equal(command({ ...withoutChat, recipientId: chatId }), false);
  const frame = { type: 'send', version: 1, chatId, requestId: forward.requestId, body: forward.body, forwardFromChatId: forward.forwardFromChatId, forwardFromMessageId: forward.forwardFromMessageId };
  assert.equal(socketSend(frame), true, JSON.stringify(socketSend.errors));
  assert.equal(socketSend({ ...frame, forwardFromChatId: undefined }), false);

  const forwarded = readJSON('fixtures/valid/message-saved-forward.json');
  assert.equal(saved(forwarded), true, JSON.stringify(saved.errors));
  assert.equal(socketSaved({ ...forwarded, ...live }), true, JSON.stringify(socketSaved.errors));
  assert.equal(saved({ ...forwarded, forwardedFromUserId: 'nobody' }), false);
  assert.equal(rejected({ ...readJSON('fixtures/valid/send-rejected.json'), reason: 'INVALID_FORWARD_SOURCE' }), true, JSON.stringify(rejected.errors));
});

const compiled = (path) => ajv.getSchema(new URL(path, root).href) ?? validate(path);

test('hints carry the counter of the audience that saw the change', () => {
  const cursor = { epoch: 'epoch', streamId: '1-0' };
  const counters = [
    ['membership-changed', 'membership-changed', { seq: undefined }],
    ['chat-deleted', 'chat-deleted', { seq: undefined }],
    ['chat-created', 'chat-created', { userSeq: undefined }],
    ['member-removed', 'member-removed', { userSeq: undefined }],
    ['member-removed', 'member-removed', { seq: '2' }],
    ['pins-changed', 'pins-changed', { seq: undefined }],
    ['pins-changed', 'pins-changed', { memberSeq: '2' }],
    ['chat-preferences-changed', 'chat-preferences-changed', { memberSeq: undefined }],
    ['chat-preferences-changed', 'chat-preferences-changed', { userSeq: '2' }],
    ['message-changed', 'message-changed', { seq: undefined }],
    ['reads-changed', 'reads-changed', { seq: '2' }],
  ];
  for (const [schema, fixture, change] of counters) {
    const event = readJSON(`fixtures/valid/${fixture}.json`);
    const broker = compiled(`schemas/message/event/${schema}-v1.yaml`);
    const socket = compiled(`schemas/socket/frame/${schema}-v1.yaml`);
    assert.equal(broker(event), true, `${fixture}: ${JSON.stringify(broker.errors)}`);
    assert.equal(socket({ ...event, ...cursor }), true, `${fixture}: ${JSON.stringify(socket.errors)}`);
    assert.equal(broker({ ...event, ...change }), false, `${fixture} with ${JSON.stringify(change)}`);
    assert.equal(socket({ ...event, ...change, ...cursor }), false, `${fixture} frame with ${JSON.stringify(change)}`);
  }
  const removal = readJSON('fixtures/valid/member-removed.json');
  assert.equal(compiled('schemas/message/event/member-removed-v1.yaml')({ ...removal, room: `group:${removal.chatId}`, userSeq: undefined, seq: '7' }), true);
  const preferences = readJSON('fixtures/valid/chat-preferences-changed.json');
  assert.equal(compiled('schemas/message/event/chat-preferences-changed-v1.yaml')({ ...preferences, memberSeq: undefined, userSeq: '9' }), true);
  const pins = readJSON('fixtures/valid/pins-changed.json');
  assert.equal(compiled('schemas/message/event/pins-changed-v1.yaml')({ ...pins, seq: undefined, memberSeq: '9' }), true);
  const reads = readJSON('fixtures/valid/reads-changed.json');
  assert.equal(compiled('schemas/message/event/reads-changed-v1.yaml')({ ...reads, memberSeq: undefined }), true, 'shared read receipts take no number');
});

test('latest watch replaces a bounded set of namespaced channels', () => {
  const watch = validate('schemas/socket/frame/watch-v1.yaml');
  const fixture = readJSON('fixtures/valid/watch-latest.json');
  assert.equal(watch(fixture), true, JSON.stringify(watch.errors));
  const { window, ...withoutWindow } = fixture;
  assert.equal(watch(withoutWindow), true);
  assert.equal(watch({ ...fixture, channels: [] }), true);
  assert.equal(watch({ ...fixture, window: 1001 }), false);
  assert.equal(watch({ ...fixture, window: 0 }), false);
  assert.equal(watch({ ...fixture, mode: 'stream' }), false);
  assert.equal(watch({ ...fixture, requestId: 'request' }), false);
  assert.equal(watch({ ...fixture, channels: [fixture.channels[0], fixture.channels[0]] }), false);
  assert.equal(watch({ ...fixture, channels: ['group:01ARZ3NDEKTSV4RRFFQ69G5FAV:live'] }), false);
  assert.equal(watch({ ...fixture, channels: ['group:01ARZ3NDEKTSV4RRFFQ69G5FAV'] }), false);
  const many = Array.from({ length: 101 }, (_, i) => `group:${String(i).padStart(26, '0')}:latest`);
  assert.equal(watch({ ...fixture, channels: many }), false);
});

test('latest and unsubscribed frames carry channel values and removal reasons', () => {
  const latest = validate('schemas/socket/frame/latest-v1.yaml');
  const unsubscribed = validate('schemas/socket/frame/unsubscribed-v1.yaml');
  const frame = readJSON('fixtures/valid/latest.json');
  assert.equal(latest(frame), true, JSON.stringify(latest.errors));
  assert.equal(latest({ ...frame, items: [] }), false);
  assert.equal(latest({ ...frame, items: [{ ...frame.items[0], skipped: -1 }] }), false);
  assert.equal(latest({ ...frame, items: [{ ...frame.items[0], data: 'text' }] }), false);
  const stale = readJSON('fixtures/valid/latest-stale.json');
  assert.equal(latest(stale), true, JSON.stringify(latest.errors));
  assert.equal(latest({ ...stale, items: [{ ...stale.items[0], data: frame.items[0].data }] }), false);
  assert.equal(latest({ ...stale, items: [{ ...stale.items[0], stale: false }] }), false);
  const { data: _, ...bodyless } = frame.items[0];
  assert.equal(latest({ ...frame, items: [bodyless] }), false);
  const removal = readJSON('fixtures/valid/unsubscribed.json');
  assert.equal(unsubscribed(removal), true, JSON.stringify(unsubscribed.errors));
  assert.equal(unsubscribed({ ...removal, reason: 'closed' }), true);
  assert.equal(unsubscribed({ ...removal, reason: 'expired' }), false);
});

test('latest envelopes carry the room cursor with data, a control, a stale marker or none', () => {
  const activity = validate('schemas/message/event/latest-chat-activity-v1.yaml');
  const envelope = validate('schemas/message/event/latest-envelope-v1.yaml');
  const publication = validate('schemas/message/event/latest-publication-v1.yaml');
  const value = readJSON('fixtures/valid/latest-envelope.json');
  const revoke = readJSON('fixtures/valid/latest-envelope-revoke.json');
  const stale = readJSON('fixtures/valid/latest-envelope-stale.json');
  assert.equal(envelope(value), true, JSON.stringify(envelope.errors));
  assert.equal(envelope(revoke), true, JSON.stringify(envelope.errors));
  assert.equal(envelope(stale), true, JSON.stringify(envelope.errors));
  assert.equal(envelope({ ...stale, data: value.data }), false);
  assert.equal(envelope({ ...stale, control: 'CLOSE' }), false);
  assert.equal(envelope({ ...stale, stale: false }), false);
  const { data, ...cursor } = value;
  assert.equal(envelope(cursor), true);
  assert.equal(envelope({ ...cursor, previousStreamId: '' }), true);
  assert.equal(envelope({ ...cursor, control: 'CLOSE' }), true);
  assert.equal(envelope({ ...cursor, control: 'CLOSE', userIds: revoke.userIds }), false);
  assert.equal(envelope({ ...cursor, control: 'REVOKE' }), false);
  assert.equal(envelope({ ...value, control: 'CLOSE' }), false);
  assert.equal(envelope({ ...value, body: 'forbidden' }), false);
  assert.equal(publication({ data }), true, JSON.stringify(publication.errors));
  assert.equal(publication({}), true);
  assert.equal(publication({ control: 'REVOKE', userIds: revoke.userIds }), true);
  assert.equal(publication({ stale: true }), true, JSON.stringify(publication.errors));
  assert.equal(publication({ stale: true, data }), false);
  assert.equal(publication({ stale: true, control: 'CLOSE' }), false);
  assert.equal(publication({ stale: false }), false);
  assert.equal(publication({ data, epoch: 'not-publisher-owned' }), false);
  const { preview, ...partial } = data;
  assert.equal(activity(partial), false);
  assert.equal(activity({ chatId: data.chatId, sequence: data.sequence }), true);
  assert.equal(activity({ ...data, preview: 'x'.repeat(161) }), false);
});

test('ordered same-conversation send envelopes carry per-item identity', () => {
  const batch = readJSON('fixtures/valid/send-batch-command.json');
  assert.equal(batchCommand(batch), true, JSON.stringify(batchCommand.errors));
  assert.equal(batchCommand(readJSON('fixtures/valid/direct-send-batch-command.json')), true, JSON.stringify(batchCommand.errors));
  const frame = readJSON('fixtures/valid/socket-send-batch.json');
  assert.equal(socketSendBatch(frame), true, JSON.stringify(socketSendBatch.errors));
  assert.equal(socketSendBatch(readJSON('fixtures/invalid/send-batch-empty-items.json')), false);
  assert.equal(socketSendBatch(readJSON('fixtures/invalid/send-batch-item-unknown-field.json')), false);
  assert.equal(socketSendBatch({ ...frame, recipientId: batch.senderId }), false);
  const { chatId, ...withoutTarget } = frame;
  assert.equal(socketSendBatch(withoutTarget), false);
  assert.equal(socketSendBatch({ ...frame, items: Array.from({ length: 17 }, (_, index) => ({ requestId: `01ARZ3NDEKTSV4RRFFQ69G5F${String(index).padStart(2, '0')}`, body: 'x' })) }), false);
  assert.equal(socketSendBatch({ ...frame, items: [{ requestId: frame.items[0].requestId, body: 'x', forwardFromChatId: batch.chatId }] }), false);
  assert.equal(batchCommand({ ...batch, items: [] }), false);
  assert.equal(batchCommand({ ...batch, items: [{ ...batch.items[0], extra: true }] }), false);
});

test('socket error commands name exactly the client frame types', () => {
  const frames = readdirSync(new URL('schemas/socket/frame/', root))
    .map((file) => YAML.parse(readFileSync(new URL(`schemas/socket/frame/${file}`, root), 'utf8')))
    .filter((schema) => schema['x-messenger-direction'] === 'client')
    .map((schema) => schema.properties.type.const);
  const commands = YAML.parse(readFileSync(new URL('schemas/socket/frame/error-v1.yaml', root), 'utf8')).properties.command.enum;
  assert.deepEqual([...commands].sort(), [...frames].sort());
  assert.equal(new Set(commands).size, commands.length);
});
