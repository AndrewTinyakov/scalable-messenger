import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

function tracked(...patterns) {
  return execFileSync('git', ['ls-files', '--', ...patterns], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
}

function read(path) {
  return readFileSync(`${root}${path}`, 'utf8');
}

export function registeredMetrics() {
  const goNames = new Set();
  for (const path of tracked('ws/internal/*.go', 'ws/cmd/*.go').filter((path) => !path.endsWith('_test.go'))) {
    for (const [, name] of read(path).matchAll(/"(messenger_[a-z0-9_]+)"/g)) {
      goNames.add(name);
    }
  }
  const familyPrefixes = new Set();
  for (const path of tracked('kotlin/*/src/main/*.kt')) {
    for (const [, name] of read(path).matchAll(/(?<!@ConfigurationProperties\()"(messenger\.[a-z0-9_.]+)"/g)) {
      familyPrefixes.add(name.replaceAll('.', '_'));
    }
  }
  for (const [, name] of read('deploy/postgres-exporter/queries.yaml').matchAll(/^([a-z0-9_]+):/gm)) {
    familyPrefixes.add(name);
  }
  return { goNames, familyPrefixes };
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

export function unregisteredMetrics(queried, { goNames, familyPrefixes }) {
  return [...queried]
    .filter(([name]) => !goNames.has(name.replace(/_(bucket|sum|count)$/, '')))
    .filter(([name]) => ![...familyPrefixes].some((prefix) => name === prefix || name.startsWith(`${prefix}_`)))
    .map(([name, paths]) => `${name} in ${paths.join(', ')}`);
}
