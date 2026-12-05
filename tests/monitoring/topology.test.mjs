import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import { alertExpression, expectedScrapeTargets, minimumScrapeTargets } from './topology.mjs';

const { expected, unknownHosts, unreachable } = expectedScrapeTargets({ env: {} });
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

test('recording-rule minimums match the scrape targets of the default Compose deployment', () => {
  assert.deepEqual(minimums, expected);
});

test('replica alerts use the recorded minimums', () => {
  const thresholds = Object.fromEntries(
    [...alertExpression('MessengerReplicaMissing').matchAll(/count\(up\{job="([^"]+)"\}\) or vector\(0\)\) < (\d+)/g)]
      .map(([, job, minimum]) => [job, Number(minimum)]),
  );
  assert.ok(Object.keys(thresholds).length > 0);
  for (const [job, minimum] of Object.entries(thresholds)) {
    assert.equal(minimum, minimums[job], `MessengerReplicaMissing threshold for ${job}`);
  }
});

test('target-down alert covers every scraped job except Prometheus itself', () => {
  const jobs = alertExpression('MessengerTargetDown').match(/job=~"([^"]+)"/)[1].split('|').sort();
  assert.deepEqual(jobs, Object.keys(expected).filter((job) => job !== 'prometheus').sort());
});

test('Compose replica variables resolve from the environment', () => {
  assert.equal(expectedScrapeTargets({ env: { MESSENGER_WS_REPLICAS: '4' } }).expected.ws, 4);
});
