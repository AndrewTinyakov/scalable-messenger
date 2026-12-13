import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { privateOutputPath, readPrivate } from '../features-load/http.mjs';
import { mergeReports } from './merge.mjs';
import { buildPlan } from './plan.mjs';
import { defaultSampleEvery } from './send-timings.mjs';
import { collectStageMetrics } from './stage-metrics.mjs';
import { setup } from './setup.mjs';
import { check, Fault, Http, Measurements } from './transport.mjs';

const optionsSpec = {
  help: { type: 'boolean', description: 'Print usage for all commands.' },
  profile: { type: 'string', description: 'Profile JSON. Required for plan.' },
  seed: { type: 'string', description: 'Deterministic plan seed. Required for plan.' },
  output: { type: 'string', description: 'Write plan JSON to this path (default: stdout).' },
  plan: { type: 'string', description: 'Plan JSON. Required for setup and run.' },
  manifest: { type: 'string', description: 'Private session manifest outside the repository. Required for setup (write) and run (read).' },
  report: { type: 'string', description: 'Output report JSON. Required for run and merge.' },
  'seed-via-socket': { type: 'boolean', description: 'Send fixture history through the application for encrypted or distributed databases.' },
  'compose-project': { type: 'string', fallback: 'messenger', description: 'Compose project whose PostgreSQL receives the setup fixture.' },
  api: { type: 'string', fallback: 'http://localhost:8081/api', description: 'API base URL for setup and run.' },
  ws: { type: 'string', fallback: 'ws://localhost:8082/ws', description: 'WebSocket URL for setup and run.' },
  origin: { type: 'string', fallback: 'https://messenger.localhost', description: 'Client origin for setup and run.' },
  remote: { type: 'boolean', fallback: false, description: 'Allow endpoints outside loopback, including Prometheus.' },
  'auth-rate': { type: 'string', fallback: 1, description: 'Authentication requests per second for setup and run (1–200 per process). The coordinator splits an explicit rate. The default applies to each worker.' },
  'ticket-rate': { type: 'string', fallback: 4, description: 'Ticket requests per second for setup and run (1–500 per process). The coordinator splits an explicit rate. The default applies to each worker.' },
  workers: { type: 'string', fallback: 1, description: 'Local processes for run (1–64). Cannot exceed 1 with --shard.' },
  shard: { type: 'string', fallback: '0/1', description: 'Zero-based index/count for a manual run shard, with at most 64 shards.' },
  'start-at': { type: 'string', description: 'Manual shard start time as Unix milliseconds (default: start immediately).' },
  prometheus: { type: 'string', description: 'Collect stage metrics on merge or on run without --shard.' },
  'sample-every': { type: 'string', fallback: defaultSampleEvery, description: 'Sample roughly one in this many request IDs during run (1–65536).' },
  'sidebar-repair': { type: 'string', fallback: 'batched', description: 'Sidebar workload for run: batched or historical.' },
};

async function json(path, limit) {
  const info = await stat(path);
  check(info.isFile() && info.size <= limit, 'inputSize');
  const data = await readFile(path);
  check(data.byteLength <= limit, 'inputSize');
  return JSON.parse(data);
}

function endpoint(raw, protocols, remote) {
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  check(protocols.includes(url.protocol) && (remote || loopback) &&
    !url.username && !url.password && !url.search && !url.hash, 'localhostEndpointRequired');
  return url.href.replace(/\/$/, '');
}

function summarize(plan, report) {
  process.stdout.write(`${plan.profile.name} ${report.passed ? 'passed' : 'failed'}, ${report.correctness.saved} saved, ${report.correctness.missing} missing, ${report.correctness.pending} pending, ${report.metrics.latencies.schedulingLag?.maxMs.toFixed(1)} ms max scheduling lag\n`);
  for (const stage of report.metrics.stages ?? []) {
    const p99 = name => stage.latencies[name]?.p99UpperMs.toFixed(0) ?? '-';
    const failures = Object.values(stage.failures).reduce((a, b) => a + b, 0);
    const saturated = Object.values(stage.generatorSaturation ?? {}).reduce((a, b) => a + b, 0);
    const errors = Object.entries(stage.httpStatuses).filter(([code]) => code >= 500 || code === '429').reduce((a, [, n]) => a + n, 0);
    process.stdout.write(`  ${stage.users} users from ${stage.atMs / 1000}s: p99 own ack ${p99('send.ownAck')} ms, delivery ${p99('send.recipientLive')} ms, chat open ${p99('chatOpen.firstPageReady')} ms, lag ${p99('schedulingLag')} ms, ${failures} failures, ${saturated} generator-saturated, ${errors} HTTP 429/5xx\n`);
  }
}

async function coordinate(values, workers) {
  const startAt = Date.now() + 10_000;
  const script = fileURLToPath(import.meta.url);
  const parts = Array.from({ length: workers }, (_, index) => `${values.report}.${startAt}.shard-${index}.json`);
  await Promise.all(parts.map(path => rm(path, { force: true })));
  const share = (raw, fallback, index) => {
    if (raw === undefined) return String(fallback);
    const total = Number(raw);
    check(total >= workers, 'rateBelowWorkers');
    return String(Math.max(1, Math.floor(total / workers) + (index < total % workers ? 1 : 0)));
  };
  const pass = ['plan', 'manifest', 'api', 'ws', 'origin', 'compose-project', 'sample-every'].flatMap(name =>
    values[name] === undefined ? [] : ['--' + name, values[name]]).concat(values.remote ? ['--remote'] : []);
  if (values['sidebar-repair'] !== undefined) pass.push('--sidebar-repair', values['sidebar-repair']);
  const codes = await Promise.all(parts.map((report, index) => new Promise(resolve => {
    const child = spawn(process.execPath, [script, 'run', ...pass, '--report', report, '--shard', `${index}/${workers}`,
      '--start-at', String(startAt), '--auth-rate', share(values['auth-rate'], optionsSpec['auth-rate'].fallback, index),
      '--ticket-rate', share(values['ticket-rate'], optionsSpec['ticket-rate'].fallback, index)],
    { stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('exit', code => resolve(code));
  })));
  const reports = await Promise.all(parts.map(path => json(path, 512 * 2 ** 20).catch(() => null)));
  check(reports.every((report, index) => report && codes[index] === (report.passed ? 0 : 1)), `shardFailed:${codes.join(',')}`);
  const merged = mergeReports(reports);
  return { merged, parts };
}

async function main() {
  const { positionals: [command, ...rest], values } = parseArgs({ options: optionsSpec, allowPositionals: true });
  if (values.help) {
    console.log('Usage: node tests/realistic-load/main.mjs <plan|setup|run|merge> [options] [shard-report.json ...]');
    console.log('Merge requires one or more shard report paths.\n\nOptions:');
    for (const [name, { type, description, fallback }] of Object.entries(optionsSpec)) {
      const argument = type === 'string' ? ' <value>' : '';
      console.log(`  --${name}${argument}  ${description}${fallback === undefined ? '' : ` (default: ${fallback})`}`);
    }
    return;
  }
  const sidebarRepair = values['sidebar-repair'] ?? optionsSpec['sidebar-repair'].fallback;
  check(values['sidebar-repair'] === undefined || command === 'run' && ['batched', 'historical'].includes(sidebarRepair), 'sidebarRepair');
  check(['plan', 'setup', 'run', 'merge'].includes(command) && (command === 'merge' || rest.length === 0), 'command');
  const prometheus = values.prometheus && endpoint(values.prometheus, ['http:', 'https:'], values.remote);
  check(!prometheus || command === 'merge' || command === 'run' && !values.shard, 'prometheusNeedsCoordinator');
  if (command === 'merge') {
    check(values.report && rest.length > 0, 'reportAndShards');
    const report = mergeReports(await Promise.all(rest.map(path => json(path, 512 * 2 ** 20))));
    report.serverMetrics = await collectStageMetrics(prometheus, report);
    await writeFile(values.report, JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(`merged ${rest.length} shards into ${values.report}: ${report.passed ? 'passed' : 'failed'}\n`);
    if (!report.passed) process.exitCode = 1;
    return;
  }
  if (command === 'plan') {
    check(values.profile && values.seed !== undefined, 'profileAndSeed');
    const plan = buildPlan(await json(values.profile, 16384), Number(values.seed));
    const encoded = JSON.stringify(plan) + '\n';
    if (values.output) await writeFile(values.output, encoded);
    else process.stdout.write(encoded);
    return;
  }
  check(values.plan && values.manifest, 'planAndManifest');
  const input = await json(values.plan, 512 * 2 ** 20);
  const plan = buildPlan(input.profile, input.seed);
  check(JSON.stringify(input) === JSON.stringify(plan), 'planMismatch');
  const fingerprint = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  const workers = Number(values.workers ?? optionsSpec.workers.fallback);
  check(Number.isInteger(workers) && workers >= 1 && workers <= 64 && !(workers > 1 && values.shard), 'workers');
  if (command === 'run' && workers > 1) {
    check(values.report, 'reportRequired');
    const { merged: report, parts } = await coordinate(values, workers);
    report.serverMetrics = await collectStageMetrics(prometheus, report);
    await writeFile(values.report, JSON.stringify(report, null, 2) + '\n');
    await Promise.all(parts.map(path => rm(path, { force: true })));
    summarize(plan, report);
    if (!report.passed) process.exitCode = 1;
    return;
  }
  const [shardIndex, shardCount] = (values.shard ?? optionsSpec.shard.fallback).split('/').map(Number);
  check(Number.isInteger(shardIndex) && Number.isInteger(shardCount) && shardCount >= 1 && shardCount <= 64 &&
    shardIndex >= 0 && shardIndex < shardCount, 'shard');
  const startAt = values['start-at'] === undefined ? undefined : Number(values['start-at']);
  check(startAt === undefined || Number.isSafeInteger(startAt), 'startAt');
  const options = {
    api: endpoint(values.api ?? optionsSpec.api.fallback, ['http:', 'https:'], values.remote),
    ws: endpoint(values.ws ?? optionsSpec.ws.fallback, ['ws:', 'wss:'], values.remote),
    origin: endpoint(values.origin ?? optionsSpec.origin.fallback, ['http:', 'https:'], values.remote),
    manifest: privateOutputPath(values.manifest),
    seedViaSocket: values['seed-via-socket'],
    composeProject: values['compose-project'] ?? optionsSpec['compose-project'].fallback,
    authRate: Number(values['auth-rate'] ?? optionsSpec['auth-rate'].fallback),
    ticketRate: Number(values['ticket-rate'] ?? optionsSpec['ticket-rate'].fallback),
    sampleEvery: Number(values['sample-every'] ?? optionsSpec['sample-every'].fallback),
    capacity: Math.ceil(plan.population.length / shardCount / 1000),
    sidebarRepair,
  };
  check(Number.isInteger(options.sampleEvery) && options.sampleEvery >= 1 && options.sampleEvery <= 65536, 'sampleEvery');
  check(options.authRate >= 1 && options.authRate <= 200 && options.ticketRate >= 1 && options.ticketRate <= 500, 'rateBounds');
  const metrics = new Measurements();
  const http = new Http(options, metrics);
  const halt = () => http.controller.abort(new Fault('interrupted'));
  process.on('SIGINT', halt);
  process.on('SIGTERM', halt);
  try {
    if (command === 'setup') {
      check(/^[a-z0-9][a-z0-9_-]*$/.test(options.composeProject), 'composeProject');
      await setup(plan, options, http, fingerprint);
    } else {
      check(values.report, 'reportRequired');
      const manifest = await readPrivate(options.manifest);
      const manifestFingerprint = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
      check(manifest.format === 'realistic-load-session-v1' && manifest.fingerprint === fingerprint, 'manifestMismatch');
      const { run } = await import('./run.mjs');
      const report = {
        ...await run(plan, manifest, http, metrics, { shard: { index: shardIndex, count: shardCount }, startAt }),
        fingerprint, startAt: startAt ?? null, sidebarRepair,
        manifestFingerprint,
      };
      report.serverMetrics = await collectStageMetrics(prometheus, report);
      await writeFile(values.report, JSON.stringify(report, null, 2) + '\n');
      summarize(plan, report);
      if (!report.passed) process.exitCode = 1;
    }
  } catch (error) {
    metrics.failure(command, error);
    process.stderr.write(JSON.stringify(metrics.failures) + '\n');
    process.exitCode = 1;
  } finally {
    http.controller.abort();
    await Promise.all([http.auth.join(), http.tickets.join()]);
    process.off('SIGINT', halt);
    process.off('SIGTERM', halt);
  }
}

main().catch(error => {
  process.stderr.write(`realistic-load: ${error instanceof Fault ? error.code : 'invalid input or local I/O failure'}\n`);
  process.exitCode = 1;
});
