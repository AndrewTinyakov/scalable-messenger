import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const root = new URL('../../', import.meta.url);

function readYaml(path) {
  return parse(readFileSync(new URL(path, root), 'utf8'), { merge: true });
}

function resolveVariables(value, env) {
  return String(value).replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name, fallback = '') => env[name] ?? fallback);
}

function serviceNetworks(service) {
  return new Set(Array.isArray(service.networks) ? service.networks : Object.keys(service.networks ?? { default: null }));
}

function composeHosts(compose, env) {
  const hosts = new Map();
  for (const [name, service] of Object.entries(compose.services)) {
    const replicas = Number(resolveVariables(service.deploy?.replicas ?? 1, env));
    const aliases = Array.isArray(service.networks) ? [] : Object.values(service.networks ?? {}).flatMap((network) => network?.aliases ?? []);
    for (const host of [name, service.hostname, ...aliases].filter(Boolean)) {
      hosts.set(host, { replicas, networks: serviceNetworks(service) });
    }
  }
  return hosts;
}

function hostOf(target) {
  return target.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '');
}

function shareNetwork(first, second) {
  return [...first.networks].some((network) => second.networks.has(network));
}

export function expectedScrapeTargets({ compose = readYaml('compose.yaml'), prometheus = readYaml('deploy/prometheus/prometheus.yaml'), env = process.env } = {}) {
  const hosts = composeHosts(compose, env);
  const scraper = hosts.get('prometheus');
  const expected = {};
  const unknownHosts = [];
  const unreachable = [];
  for (const job of prometheus.scrape_configs) {
    const relay = (job.relabel_configs ?? []).find((rule) => rule.target_label === '__address__' && rule.replacement);
    const relayHost = relay ? hosts.get(hostOf(relay.replacement)) : undefined;
    if (relay && !relayHost) {
      unknownHosts.push(`${job.job_name}: ${hostOf(relay.replacement)}`);
    }
    if (relayHost && !shareNetwork(scraper, relayHost)) {
      unreachable.push(`${job.job_name}: prometheus cannot reach ${hostOf(relay.replacement)}`);
    }
    const staticHosts = (job.static_configs ?? []).flatMap((config) => config.targets).map(hostOf);
    const dnsHosts = (job.dns_sd_configs ?? []).flatMap((config) => config.names);
    for (const name of [...staticHosts, ...dnsHosts].filter((name) => name !== 'localhost')) {
      const host = hosts.get(name);
      if (!host) {
        unknownHosts.push(`${job.job_name}: ${name}`);
      } else if (relayHost ? !shareNetwork(relayHost, host) : !shareNetwork(scraper, host)) {
        unreachable.push(`${job.job_name}: ${relay ? hostOf(relay.replacement) : 'prometheus'} cannot reach ${name}`);
      }
    }
    expected[job.job_name] = staticHosts.length + dnsHosts.reduce((count, name) => count + (hosts.get(name)?.replicas ?? 0), 0);
  }
  return { expected, unknownHosts, unreachable };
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
