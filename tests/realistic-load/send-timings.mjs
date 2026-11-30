import { Fault } from './transport.mjs';

export const defaultSampleEvery = 128;

const maxRequests = 1024;
const maxEvents = 16;
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const statusOutcomes = new Set(['SAVED', 'REJECTED', 'UNKNOWN']);

export class SendTimings {
  records = [];
  omitted = 0;

  constructor(sampleEvery) {
    this.sampleEvery = sampleEvery;
  }

  start(record, runStarted) {
    const tail = record.requestId.slice(-4);
    const sample = [...tail].reduce((value, char) => value * 32 + alphabet.indexOf(char), 0);
    if (sample % this.sampleEvery !== 0) return;
    if (this.records.length >= maxRequests) {
      this.omitted++;
      return;
    }
    record.timing = { requestId: record.requestId, sentAtMs: record.sent - runStarted, events: [], dropped: 0 };
    this.records.push(record);
  }

  report() {
    return { sampleEvery: this.sampleEvery, omitted: this.omitted, requests: this.records.map(record => ({
      ...record.timing, outcome: record.saved && record.rejected ? 'conflicting' : record.saved ? 'saved' : record.rejected ? 'rejected' : 'pending',
    })) };
  }
}

export function sendTiming(record, kind, fields = {}, now = performance.now()) {
  const timing = record.timing;
  if (!timing) return;
  if (timing.events.length < maxEvents) timing.events.push({ atMs: now - record.sent, kind, ...fields });
  else timing.dropped++;
}

export async function checkSendStatuses(records, phase, request) {
  const samples = new Map(records.filter(record => record.timing).map(record => [record.requestId, record]));
  if (!samples.size) return request();
  const started = performance.now();
  let response;
  try {
    response = await request();
  } catch (error) {
    const now = performance.now();
    for (const record of samples.values()) sendTiming(record, 'status', {
      phase, durationMs: now - started, outcome: 'error', code: error instanceof Fault ? error.code : 'unexpected',
    }, now);
    throw error;
  }
  const now = performance.now();
  const seen = new Set();
  for (const row of Array.isArray(response?.results) ? response.results : []) {
    const record = samples.get(row?.requestId);
    if (!record) continue;
    seen.add(row.requestId);
    const outcome = row.result?.status;
    sendTiming(record, 'status', { phase, durationMs: now - started, outcome: statusOutcomes.has(outcome) ? outcome : 'invalid' }, now);
  }
  for (const [requestId, record] of samples) {
    if (!seen.has(requestId)) sendTiming(record, 'status', {
      phase, durationMs: now - started, outcome: Array.isArray(response?.results) ? 'missing' : 'invalid',
    }, now);
  }
  return response;
}

export function mergeSendTimings(parts) {
  const timings = parts.map(part => part.sendTimings).filter(Boolean);
  if (!timings.length) return undefined;
  const requests = timings.flatMap(timing => timing.requests).sort((a, b) => a.sentAtMs - b.sentAtMs);
  const sampleEvery = timings.every(timing => timing.sampleEvery === timings[0].sampleEvery) ? timings[0].sampleEvery : null;
  return { sampleEvery, sampledShards: timings.length, omitted: timings.reduce((total, timing) => total + timing.omitted, 0) +
    Math.max(0, requests.length - maxRequests), requests: requests.slice(0, maxRequests) };
}
