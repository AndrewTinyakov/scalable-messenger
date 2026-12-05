import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));
const histogramSeries = ['', '_bucket', '_sum', '_count'];
const units = ['', '_seconds', '_bytes', '_rows', '_messages', '_items', '_entries', '_events'];
const micrometerSeries = {
  Counter: ['_total'],
  Timer: ['_seconds_bucket', '_seconds_count', '_seconds_sum', '_seconds_max'],
  Gauge: units,
  DistributionSummary: units.flatMap((unit) => ['_bucket', '_count', '_sum', '_max'].map((series) => `${unit}${series}`)),
};
const micrometerRegistrations = {
  'Counter.builder': 'Counter',
  describedCounter: 'Counter',
  '.counter': 'Counter',
  'Timer.builder': 'Timer',
  histogram: 'Timer',
  'metrics.record': 'Timer',
  'Gauge.builder': 'Gauge',
  'DistributionSummary.builder': 'DistributionSummary',
};
const micrometerCall = new RegExp(
  `(${Object.keys(micrometerRegistrations).map((call) => call.replace('.', '\\.')).join('|')})\\(\\s*(?:registry\\s*,\\s*)?(?:"(messenger\\.[a-z0-9_.]+)"|([A-Z][A-Z0-9_]*))`,
  'g',
);

function tracked(...patterns) {
  return execFileSync('git', ['ls-files', '--', ...patterns], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
}

function read(path) {
  return readFileSync(`${root}${path}`, 'utf8');
}

export function registeredMetrics() {
  const series = new Set();
  const add = (name, suffixes) => suffixes.forEach((suffix) => series.add(`${name}${suffix}`));
  for (const path of tracked('ws/internal/*.go', 'ws/cmd/*.go').filter((path) => !path.endsWith('_test.go'))) {
    const text = read(path);
    const typed = new Set();
    for (const [, kind, name] of text.matchAll(/New(Counter|Gauge|Histogram|Summary)(?:Vec|Func)?\(\s*prometheus\.\w+Opts\{[^}]*?Name:\s*"(messenger_[a-z0-9_]+)"/g)) {
      typed.add(name);
      add(name, kind === 'Histogram' ? histogramSeries : kind === 'Summary' ? ['', '_sum', '_count'] : ['']);
    }
    for (const [, name] of text.matchAll(/"(messenger_[a-z0-9_]+)"/g)) {
      if (!typed.has(name)) {
        add(name, ['']);
      }
    }
  }
  for (const path of tracked('kotlin/*/src/main/*.kt')) {
    const text = read(path);
    const constants = new Map([...text.matchAll(/const val ([A-Z][A-Z0-9_]*) = "(messenger\.[a-z0-9_.]+)"/g)].map(([, name, value]) => [name, value]));
    for (const [, call, literal, constant] of text.matchAll(micrometerCall)) {
      const name = literal ?? constants.get(constant);
      if (name) {
        add(name.replaceAll('.', '_'), micrometerSeries[micrometerRegistrations[call]]);
      }
    }
  }
  for (const [query, { metrics = [] }] of Object.entries(parse(read('deploy/postgres-exporter/queries.yaml')))) {
    for (const [column, { usage }] of metrics.flatMap(Object.entries)) {
      if (usage !== 'LABEL') {
        add(`${query}_${column}`, usage === 'HISTOGRAM' ? histogramSeries : ['']);
      }
    }
  }
  return series;
}

export function queriedMetrics(paths = tracked('deploy/grafana/dashboards/*.json', 'deploy/prometheus/alerts.yaml')) {
  const queried = new Map();
  for (const path of paths) {
    for (const [, name] of read(path).matchAll(/\b(messenger_[a-z0-9_]+)\b/g)) {
      queried.set(name, [...new Set([...(queried.get(name) ?? []), path])]);
    }
  }
  return queried;
}

export function unregisteredMetrics(queried, registered) {
  return [...queried]
    .filter(([name]) => !registered.has(name))
    .map(([name, paths]) => `${name} in ${paths.join(', ')}`);
}
