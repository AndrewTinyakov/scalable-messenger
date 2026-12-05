import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const root = new URL('../../', import.meta.url);

function readYaml(path) {
  return parse(readFileSync(new URL(path, root), 'utf8'), { merge: true });
}

function resolveVariables(value, env) {
  return String(value).replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name, fallback = '') => env[name] ?? fallback);
}

function composeHosts(compose, env) {
  const hosts = new Map();
  for (const [name, service] of Object.entries(compose.services)) {
    const replicas = Number(resolveVariables(service.deploy?.replicas ?? 1, env));
    const aliases = Object.values(service.networks ?? {}).flatMap((network) => network?.aliases ?? []);
    for (const host of [name, service.hostname, ...aliases].filter(Boolean)) {
      hosts.set(host, replicas);
    }
  }
  return hosts;
}

export function expectedScrapeTargets({ compose = readYaml('compose.yaml'), prometheus = readYaml('deploy/prometheus/prometheus.yaml'), env = process.env } = {}) {
  const hosts = composeHosts(compose, env);
  const expected = {};
  const unknownHosts = [];
  for (const job of prometheus.scrape_configs) {
    let count = 0;
    for (const target of (job.static_configs ?? []).flatMap((config) => config.targets)) {
      const host = target.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '');
      if (host !== 'localhost' && !hosts.has(host)) {
        unknownHosts.push(`${job.job_name}: ${host}`);
      }
      count += 1;
    }
    for (const name of (job.dns_sd_configs ?? []).flatMap((config) => config.names)) {
      if (!hosts.has(name)) {
        unknownHosts.push(`${job.job_name}: ${name}`);
      }
      count += hosts.get(name) ?? 0;
    }
    expected[job.job_name] = count;
  }
  return { expected, unknownHosts };
}

export function minimumScrapeTargets(rules = readYaml('deploy/prometheus/alerts.yaml')) {
  const minimums = {};
  for (const rule of rules.groups.flatMap((group) => group.rules)) {
    if (rule.record === 'messenger:minimum_scrape_targets') {
      minimums[rule.labels.job] = Number(rule.expr.match(/^vector\((\d+)\)$/)?.[1]);
    }
  }
  return minimums;
}

export function alertExpression(name, rules = readYaml('deploy/prometheus/alerts.yaml')) {
  return rules.groups.flatMap((group) => group.rules).find((rule) => rule.alert === name)?.expr ?? '';
}
