#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { Metrics } from './metrics.mjs';
import { Http, writePrivate, privateOutputPath } from './http.mjs';
import { Socket } from './socket.mjs';
import { topology, loadSource } from './topology.mjs';
import { Driver } from './driver.mjs';
import { bounded } from './plan.mjs';
import { ticketAdmission } from './tickets.mjs';
import { assess } from './assessment.mjs';

const phases = ['setup', 'measure'];
const scenarios = ['mixed', 'direct', 'small', 'large'];
const maxOffered = 20000;
const endpoint = (env, fallback, description) => ({
  type: 'string', default: process.env[env] ?? fallback, description: `${description} Reads ${env} when omitted.`,
});
const optionsSpec = {
  help: { type: 'boolean', description: 'Print usage for both phases.' },
  phase: { type: 'string', default: 'measure', description: `Phase: ${phases.join(', ')}.` },
  manifest: { type: 'string', description: 'Private Go-driver session manifest or saved feature topology. Required in both phases.' },
  output: { type: 'string', description: 'Private topology output outside the repository. Required for setup.' },
  report: { type: 'string', description: 'Private report output outside the repository. Required for measure.' },
  seed: { type: 'string', default: '1103', range: [0, 4294967295], integer: true, description: 'Deterministic topology seed.' },
  users: { type: 'string', default: '100', range: [4, 1000], integer: true, description: 'Number of existing sessions.' },
  duration: { type: 'string', default: '120', range: [5, 3600], description: 'Measurement duration in seconds.' },
  'send-rate': { type: 'string', default: '2', range: [.01, 100], key: 'sendRate', description: 'Aggregate offered messages per second during measurement.' },
  scenario: { type: 'string', default: 'mixed', description: `Topology: ${scenarios.join(', ')}.` },
  'reconnect-fraction': { type: 'string', default: '0.1', range: [0, 1], key: 'reconnectFraction', description: 'Fraction of sockets to disconnect at the measurement midpoint.' },
  drain: { type: 'string', default: '20', range: [1, 60], description: 'Time in seconds to wait for outstanding work after measurement.' },
  api: endpoint('MESSENGER_API_BASE_URL', 'http://localhost:8081/api', 'API base URL.'),
  ws: endpoint('MESSENGER_WS_URL', 'ws://localhost:8082/ws', 'WebSocket URL.'),
  origin: endpoint('MESSENGER_CLIENT_ORIGIN', 'https://messenger.localhost', 'Client origin.'),
};
const entries = Object.entries(optionsSpec);
const { values } = parseArgs({ options: optionsSpec });

if (values.help) {
  const lines = entries.map(([name, { type, description, range, integer, default: fallback }]) => {
    const argument = type === 'string' ? ' <value>' : '';
    const bounds = range ? ` (${integer ? 'integer ' : ''}${range.join('–')})` : '';
    return `  --${name}${argument}  ${description}${bounds}${fallback === undefined ? '' : ` (default: ${fallback})`}`;
  });
  writeFileSync(process.stdout.fd,
    `Usage: node tests/features-load/main.mjs [options]\nDuration times send rate must be at most ${maxOffered}.\n\nOptions:\n${lines.join('\n')}\n`);
  process.exit(0);
}
const options = { ...values };
if (!options.manifest || !phases.includes(options.phase) || !scenarios.includes(options.scenario)) throw new Error('A manifest and valid phase/scenario are required');
for (const [name, { key = name, range, integer }] of entries) {
  if (!range) continue;
  const [minimum, maximum] = range;
  const number = Number(values[name]);
  if (!Number.isFinite(number) || number < minimum || number > maximum || integer && !Number.isInteger(number)) throw new Error(`Invalid ${key}`);
  options[key] = number;
}
if (options.sendRate * options.duration > maxOffered) throw new Error(`At most ${maxOffered} offered sends per run`);
options.maxSends = Math.floor(options.sendRate * options.duration);
if (options.phase === 'setup' && !options.output) throw new Error('Setup requires --output outside the repository');
if (options.output && resolve(options.output) === resolve(options.manifest)) throw new Error('Do not overwrite the input manifest');
if (options.phase === 'measure' && !options.report) throw new Error('Measurement requires --report outside the repository');
if (options.output) privateOutputPath(options.output);
if (options.report) privateOutputPath(options.report);
if (options.report && resolve(options.report) === resolve(options.manifest)) throw new Error('Do not overwrite the input manifest');
const metrics = new Metrics();
const http = new Http(options, metrics);
const driver = new Driver(options, metrics, http);
const sockets = [];
let fatal = null;
const startedAt = new Date().toISOString();
process.once('SIGINT', () => {
  fatal = new Error('Interrupted');
  driver.stopping = true;
  http.controller.abort(fatal);
  void Promise.allSettled(sockets.map(socket => socket.close()));
});
try {
  const source = await loadSource(options);
  source.sessions.forEach((session, index) => sockets.push(new Socket(index, session, http, options, metrics, (socket, event, at) => driver.receive(socket, event, at))));
  console.error(`Opening ${sockets.length} existing sessions during setup`);
  await bounded(sockets, 8, socket => socket.connect());
  const chats = await topology(options, http, sockets, source);
  if (options.phase === 'setup') {
    console.log(JSON.stringify({ phase: 'setup', chats: chats.length, users: sockets.length, topology: options.output, ticketAdmission: ticketAdmission.report() }));
  } else {
    console.error(`Warming ${chats.length} owned chats before measurement`);
    await driver.prepare(chats, sockets);
    console.error(`Measuring ${options.duration}s at ${options.sendRate} offered messages/s`);
    await driver.run();
  }
} catch (error) {
  fatal = error;
  metrics.failure('driver.fatal', error);
} finally {
  await Promise.allSettled([...driver.tasks]);
  await ticketAdmission.join();
  await bounded(sockets, 16, socket => socket.close());
}
if (options.phase === 'measure' || fatal) {
  const counts = metrics.counts;
  const assessment = assess(counts);
  const traffic = { scheduling: 'bounded-deferred-v1', sendBacklogLimit: 64, activeSenderFractionPerChat: .1, foregroundDwellMs: 700, readMinimumIntervalMs: 1000, lookupIntervalMs: 2000, mutationIntervalMs: 5000, replyEvery: 5, maxPresenceTargets: 100, activeSenderUsers: new Set([...driver.records.values()].map(record => record.sender)).size };
  const report = { traffic, assessment, ticketAdmission: ticketAdmission.report(), format: 'messenger-features-report-v1', startedAt, endedAt: new Date().toISOString(), runtime: process.version, parameters: { seed: options.seed, users: options.users, duration: options.duration, sendRate: options.sendRate, scenario: options.scenario, reconnectFraction: options.reconnectFraction, drain: options.drain }, phases: { setupExcluded: true, measurementMs: driver.measurementMs ?? 0, drainIncludedInRequestHistograms: true }, topology: driver.chats.map(chat => ({ id: chat.id, cohort: chat.cohort, members: chat.members.length, baseline: chat.baseline })), rates: { offeredMessagesPerSecond: options.sendRate, dispatchedMessagesPerSecond: (counts['send.dispatched'] ?? 0) / ((driver.measurementMs ?? 1) / 1000), savedMessagesPerSecond: (counts['send.saved'] ?? 0) / ((driver.measurementMs ?? 1) / 1000) }, retained: driver.retained(), metrics: metrics.report(), passed: assessment.passed, fatal: fatal?.message ?? null };
  if (options.report) await writePrivate(options.report, report);
  console.log(JSON.stringify(report, null, 2));
  if (!assessment.passed) process.exitCode = 1;
}
