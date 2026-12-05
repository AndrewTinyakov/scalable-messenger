import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { alertExpression, expectedScrapeTargets, minimumScrapeTargets } from './topology.mjs';

const { expected, unknownHosts, unreachable, unsupported } = expectedScrapeTargets({ env: {} });
const minimums = minimumScrapeTargets();

test('every scrape target names a Compose service or alias', () => {
  assert.deepEqual(unknownHosts, []);
});

test('Prometheus and relaying exporters share a network with every target', () => {
  assert.deepEqual(unreachable, []);
});

test('a target on a network Prometheus does not join is reported', () => {
  const prometheus = parse(readFileSync(new URL('../../deploy/prometheus/prometheus.yaml', import.meta.url), 'utf8'));
  prometheus.scrape_configs.find((job) => job.job_name === 'postgres').static_configs[0].targets = ['postgres:9187'];
  assert.deepEqual(expectedScrapeTargets({ prometheus, env: {} }).unreachable, ['postgres: prometheus cannot reach postgres']);
});

test('address rewrites are unconditional literal relays', () => {
  assert.deepEqual(unsupported, []);
});

test('an alias declared on another network is unreachable', () => {
  const prometheus = parse(readFileSync(new URL('../../deploy/prometheus/prometheus.yaml', import.meta.url), 'utf8'));
  prometheus.scrape_configs.find((job) => job.job_name === 'api').static_configs[0].targets = ['api-1-grpc:8080', 'api-2-grpc:8080'];
  assert.deepEqual(expectedScrapeTargets({ prometheus, env: {} }).unreachable, [
    'api: prometheus cannot reach api-1-grpc',
    'api: prometheus cannot reach api-2-grpc',
  ]);
});

test('a conditional address rewrite is reported', () => {
  const prometheus = parse(readFileSync(new URL('../../deploy/prometheus/prometheus.yaml', import.meta.url), 'utf8'));
  prometheus.scrape_configs.find((job) => job.job_name === 'redis').relabel_configs.at(-1).regex = 'redis-1:6379';
  assert.equal(expectedScrapeTargets({ prometheus, env: {} }).unsupported.length, 1);
});

test('recording-rule minimums match the scrape targets of the default Compose deployment', () => {
  assert.deepEqual(minimums, expected);
});

test('replica alerts use the recorded minimums', () => {
  const thresholds = Object.fromEntries(
    [...alertExpression('MessengerReplicaMissing').matchAll(/count\(up\{job="([^"]+)"\}\) or vector\(0\)\) < (\d+)/g)]
      .map(([, job, minimum]) => [job, Number(minimum)]),
  );
  const applicationJobs = ['api', 'command-processor', 'outbox-publisher', 'ws'];
  assert.deepEqual(thresholds, Object.fromEntries(applicationJobs.map((job) => [job, minimums[job]])));
});

test('target-down alert covers every scraped job except Prometheus itself', () => {
  const jobs = alertExpression('MessengerTargetDown').match(/job=~"([^"]+)"/)[1].split('|').sort();
  assert.deepEqual(jobs, Object.keys(expected).filter((job) => job !== 'prometheus').sort());
});

test('Compose replica variables resolve from the environment', () => {
  assert.equal(expectedScrapeTargets({ env: { MESSENGER_WS_REPLICAS: '4' } }).expected.ws, 4);
});
