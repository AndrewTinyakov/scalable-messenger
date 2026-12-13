import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alertExpression, databaseMonitoring, expectedScrapeTargets, minimumScrapeTargets, scrapeConfig } from './topology.mjs';

const { expected, unknownHosts, unreachable, unsupported } = expectedScrapeTargets({ env: {} });
const minimums = minimumScrapeTargets();

test('every scrape target names a Compose service or alias', () => {
  assert.deepEqual(unknownHosts, []);
});

test('Prometheus and relaying exporters share a network with every target', () => {
  assert.deepEqual(unreachable, []);
});

test('a target on a network Prometheus does not join is reported', () => {
  const prometheus = scrapeConfig();
  prometheus.scrape_configs.find((job) => job.job_name === 'postgres').static_configs[0].targets = ['postgres:9187'];
  assert.deepEqual(expectedScrapeTargets({ prometheus, env: {} }).unreachable, ['postgres: prometheus cannot reach postgres']);
});

test('address rewrites are unconditional literal relays', () => {
  assert.deepEqual(unsupported, []);
});

test('an alias declared on another network is unreachable', () => {
  const prometheus = scrapeConfig();
  prometheus.scrape_configs.find((job) => job.job_name === 'api').static_configs[0].targets = ['api-1-grpc:8080', 'api-2-grpc:8080'];
  assert.deepEqual(expectedScrapeTargets({ prometheus, env: {} }).unreachable, [
    'api: prometheus cannot reach api-1-grpc',
    'api: prometheus cannot reach api-2-grpc',
  ]);
});

test('a conditional address rewrite is reported', () => {
  const prometheus = scrapeConfig();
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
  const ysql = expectedScrapeTargets({ env: { COMPOSE_FILE: 'compose.ysql.yaml' } });
  assert.deepEqual(jobs, Object.keys({ ...expected, ...ysql.expected }).filter(job => job !== 'prometheus').sort());
});

test('Compose replica variables resolve from the environment', () => {
  assert.equal(expectedScrapeTargets({ env: { MESSENGER_WS_REPLICAS: '4' } }).expected.ws, 4);
});

for (const nodes of [1, 3]) {
  test(`YugabyteDB monitoring covers three endpoints on each of ${nodes} nodes without a PostgreSQL exporter`, () => {
    const env = { COMPOSE_FILE: nodes === 1 ? 'compose.ysql.yaml' : 'compose.ysql.yaml:compose.ysql-cluster.yaml' };
    const topology = expectedScrapeTargets({ env });
    assert.deepEqual(topology.unknownHosts, []);
    assert.deepEqual(topology.unreachable, []);
    assert.deepEqual(topology.expected, minimumScrapeTargets(env));
    const config = scrapeConfig(env);
    assert.ok(!config.scrape_configs.some(job => job.job_name === 'postgres'));
    const job = config.scrape_configs.find(job => job.job_name === 'yugabyte');
    const targets = job.static_configs.flatMap(({ targets }) => targets);
    const hosts = ['ysql', 'ysql-2', 'ysql-3'].slice(0, nodes);
    assert.deepEqual(targets.sort(), hosts.flatMap(host => [7000, 9000, 13000].map(port => host + ':' + port)).sort());
    assert.equal(minimumScrapeTargets(env).yugabyte, nodes * 3);
    assert.equal(minimumScrapeTargets(env).postgres, undefined);
    const dashboard = JSON.parse(readFileSync(new URL('../../deploy/grafana/yugabyte/messenger-engine.json', import.meta.url)));
    const filter = new RegExp('^(' + job.metric_relabel_configs[0].regex + ')$');
    for (const panel of dashboard.panels) {
      for (const { expr } of panel.targets) {
        assert.doesNotMatch(expr, /postgres|pg_/);
        for (const [, metric] of expr.matchAll(/(\w+)\{job=/g)) {
          assert.ok(metric === 'up' || filter.test(metric), metric);
        }
      }
    }
  });
}

test('dashboard queries only reference declared variables and Grafana time ranges', () => {
  for (const directory of ['dashboards', 'postgres', 'yugabyte']) {
    const root = new URL('../../deploy/grafana/' + directory + '/', import.meta.url);
    for (const name of readdirSync(root).filter(file => file.endsWith('.json'))) {
      const dashboard = JSON.parse(readFileSync(new URL(name, root)));
      const declared = new Set(['__rate_interval', '__range', ...dashboard.templating.list.map(variable => variable.name)]);
      for (const panel of dashboard.panels) {
        for (const { expr } of panel.targets ?? []) {
          for (const [, variable] of expr.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
            assert.ok(declared.has(variable), name + ' has undeclared variable ' + variable);
          }
        }
      }
    }
  }
});

test('external monitoring preserves separate master and tablet server target sets', t => {
  const directory = mkdtempSync(join(tmpdir(), 'messenger-targets-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'targets.yaml');
  const groups = [
    { labels: { component: 'master' }, targets: ['a:7000'] },
    { labels: { component: 'tserver' }, targets: ['a:9000', 'b:9000'] },
    { labels: { component: 'ysql' }, targets: ['a:13000', 'b:13000'] },
  ];
  writeFileSync(file, JSON.stringify(groups));
  const env = { COMPOSE_FILE: 'compose.yaml:compose.ysql-external.yaml', MESSENGER_YSQL_METRICS_TARGETS: file };
  assert.deepEqual(databaseMonitoring(env).targets, groups);
  assert.equal(expectedScrapeTargets({ env }).expected.yugabyte, 5);
});
