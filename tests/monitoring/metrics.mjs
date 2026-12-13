import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../', import.meta.url));
const classicHistogram = ['_bucket', '_sum', '_count'];
const goSeries = { Counter: [''], Gauge: [''], Histogram: classicHistogram, Summary: ['', '_sum', '_count'] };
const exporterSeries = { COUNTER: [''], GAUGE: [''], HISTOGRAM: classicHistogram, DURATION: ['_milliseconds'], LABEL: [], DISCARD: [] };
const registrationKinds = {
  'Counter.builder': 'Counter',
  'Timer.builder': 'Timer',
  'Gauge.builder': 'Gauge',
  'DistributionSummary.builder': 'DistributionSummary',
  '.counter': 'Counter',
  describedCounter: 'Counter',
  histogram: 'Timer',
  'metrics.record': 'Timer',
};
const helperDefinitions = { describedCounter: 'describedCounter', histogram: 'histogram', 'metrics.record': 'record' };
const registrationCall = new RegExp(
  `(${Object.keys(registrationKinds).map((call) => call.replace('.', '\\.')).join('|')})\\(\\s*(?:registry\\s*,\\s*)?(?:"(messenger\\.[a-z0-9_.]+)"|([A-Z][A-Z0-9_]*))`,
  'g',
);

function tracked(...patterns) {
  return execFileSync('git', ['ls-files', '--', ...patterns], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
}

function read(path) {
  return readFileSync(`${root}${path}`, 'utf8');
}

function configuredHistograms() {
  const names = [];
  for (const path of tracked('kotlin/*/src/main/resources/application.yaml')) {
    const distribution = parse(read(path))?.management?.metrics?.distribution ?? {};
    names.push(...Object.keys(distribution['percentiles-histogram'] ?? {}), ...Object.keys(distribution.slo ?? {}));
  }
  return names;
}

function micrometerSeries(name, kind, chain, histograms) {
  const baseUnit = kind === 'Timer' ? 'seconds' : chain.match(/\.baseUnit\("([a-z]+)"\)/)?.[1];
  const unit = baseUnit && !name.endsWith(`.${baseUnit}`) ? `_${baseUnit}` : '';
  const histogram = /publishPercentileHistogram|serviceLevelObjectives/.test(chain) ||
    histograms.some((configured) => name === configured || name.startsWith(`${configured}.`));
  switch (kind) {
    case 'Counter':
      return [`${unit}_total`];
    case 'Gauge':
      return [unit];
    default:
      return ['_count', '_sum', '_max', ...(histogram ? ['_bucket'] : [])].map((series) => `${unit}${series}`);
  }
}

export function registeredMetrics() {
  const series = new Set();
  const add = (name, suffixes) => suffixes.forEach((suffix) => series.add(`${name}${suffix}`));
  for (const path of tracked('ws/internal/*.go', 'ws/cmd/*.go').filter((path) => !path.endsWith('_test.go'))) {
    for (const [, kind, name] of read(path).matchAll(/New(Counter|Gauge|Histogram|Summary)(?:Vec|Func)?\(\s*prometheus\.\w+Opts\{[^}]*?Name:\s*"(messenger_[a-z0-9_]+)"/g)) {
      add(name, goSeries[kind]);
    }
  }
  const kotlin = tracked('kotlin/*/src/main/*.kt').map(read);
  const histograms = configuredHistograms();
  const helperChains = Object.fromEntries(Object.entries(helperDefinitions).map(([call, definition]) => {
    const pattern = new RegExp(`fun (?:MeterRegistry\\.)?${definition}\\(`);
    const source = kotlin.find((text) => pattern.test(text) && /Timer|Counter/.test(text)) ?? '';
    const start = source.search(pattern);
    return [call, start < 0 ? '' : source.slice(start, start + 800)];
  }));
  for (const text of kotlin) {
    const constants = new Map([...text.matchAll(/const val ([A-Z][A-Z0-9_]*) = "(messenger\.[a-z0-9_.]+)"/g)].map(([, name, value]) => [name, value]));
    for (const match of text.matchAll(registrationCall)) {
      const [, call, literal, constant] = match;
      const name = literal ?? constants.get(constant);
      if (name) {
        const end = text.indexOf('.register(', match.index);
        const inline = text.slice(match.index, end < 0 ? match.index + 600 : end);
        add(name.replaceAll('.', '_'), micrometerSeries(name, registrationKinds[call], helperChains[call] ?? inline, histograms));
      }
    }
  }
  for (const [query, { metrics = [] }] of Object.entries(parse(read('deploy/postgres-exporter/queries.yaml')))) {
    for (const [column, { usage }] of metrics.flatMap(Object.entries)) {
      if (!(usage in exporterSeries)) {
        throw new Error(`deploy/postgres-exporter/queries.yaml: ${query}.${column} uses unsupported usage ${usage}`);
      }
      add(`${query}_${column}`, exporterSeries[usage]);
    }
  }
  return series;
}

export function queriedMetrics(paths = tracked('deploy/grafana/*/*.json', 'deploy/prometheus/alerts.yaml', 'deploy/prometheus/database/rules.yaml', 'deploy/yugabyte/prometheus/rules.yaml')) {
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
