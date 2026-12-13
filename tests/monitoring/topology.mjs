import { readFileSync } from 'node:fs';
import { delimiter } from 'node:path';
import { parse } from 'yaml';

const root = new URL('../../', import.meta.url);

function readYaml(path) {
  return parse(readFileSync(new URL(path, root), 'utf8'), { merge: true });
}

export function databaseMonitoring(env = {}) {
  const files = (env.COMPOSE_FILE ?? '').split(delimiter).map(path => path.split('/').at(-1));
  const external = files.includes('compose.ysql-external.yaml');
  const cluster = external || files.includes('compose.ysql-cluster.yaml');
  if (!cluster && !files.includes('compose.ysql.yaml')) {
    return { files, engine: 'postgres', path: 'deploy/prometheus/database' };
  }
  const path = 'deploy/yugabyte/prometheus';
  const topology = cluster ? 'deploy/yugabyte/cluster' : path;
  const targets = external && env.MESSENGER_YSQL_METRICS_TARGETS || topology + '/targets.yaml';
  const minimum = external && env.MESSENGER_YSQL_METRICS_MINIMUM || topology + '/minimum.yaml';
  return { files, engine: 'yugabyte', path, targets: readYaml(targets), minimum };
}

export function scrapeConfig(env = {}) {
  const config = readYaml('deploy/prometheus/prometheus.yaml');
  const { path, targets } = databaseMonitoring(env);
  const { scrape_configs: jobs } = readYaml(path + '/scrape.yaml');
  if (targets) jobs[0].static_configs = targets;
  config.scrape_configs.push(...jobs);
  return config;
}

function resolveVariables(value, env) {
  return String(value).replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name, fallback = '') => env[name] ?? fallback);
}

function serviceNetworks(service) {
  return Array.isArray(service.networks) ? service.networks : Object.keys(service.networks ?? { default: null });
}

function monitoringCompose(env) {
  const compose = readYaml('compose.yaml');
  const { engine, files } = databaseMonitoring(env);
  if (engine === 'postgres') return compose;
  for (const file of ['compose.ysql.yaml', 'compose.ysql-cluster.yaml']) {
    if (!files.includes(file)) continue;
    const { services } = parse(readFileSync(new URL(file, root), 'utf8'), { merge: true, logLevel: 'silent' });
    for (const [name, service] of Object.entries(services)) {
      if (name.startsWith('ysql') && service.networks) compose.services[name] = service;
    }
    if (services.prometheus.networks) compose.services.prometheus.networks.push(...services.prometheus.networks);
  }
  return compose;
}

function composeHosts(compose, env) {
  const hosts = new Map();
  const own = (host, owner) => hosts.set(host, [...(hosts.get(host) ?? []), owner]);
  for (const [name, service] of Object.entries(compose.services)) {
    const replicas = Number(resolveVariables(service.deploy?.replicas ?? 1, env));
    const networks = serviceNetworks(service);
    for (const host of [name, service.hostname].filter(Boolean)) {
      own(host, { replicas, networks: new Set(networks) });
    }
    if (!Array.isArray(service.networks)) {
      for (const [network, settings] of Object.entries(service.networks ?? {})) {
        for (const alias of settings?.aliases ?? []) {
          own(alias, { replicas, networks: new Set([network]) });
        }
      }
    }
  }
  return hosts;
}

function hostOf(target) {
  return target.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '');
}

function visibleOwners(hosts, name, viewer) {
  return (hosts.get(name) ?? []).filter((owner) => [...owner.networks].some((network) => viewer.networks.has(network)));
}

function literalRelay(rule) {
  return !rule.source_labels && !rule.regex && !String(rule.replacement).includes('$');
}

export function expectedScrapeTargets({ env = {}, compose = monitoringCompose(env), prometheus = scrapeConfig(env) } = {}) {
  const hosts = composeHosts(compose, env);
  const [scraper] = hosts.get('prometheus');
  const expected = {};
  const unknownHosts = [];
  const unreachable = [];
  const unsupported = [];
  const resolve = (job, name, viewer, viewerName) => {
    if (!hosts.has(name)) {
      unknownHosts.push(`${job}: ${name}`);
      return [];
    }
    const owners = visibleOwners(hosts, name, viewer);
    if (owners.length === 0) {
      unreachable.push(`${job}: ${viewerName} cannot reach ${name}`);
    }
    return owners;
  };
  for (const job of prometheus.scrape_configs) {
    const rewrites = (job.relabel_configs ?? []).filter((rule) => rule.target_label === '__address__');
    for (const rule of rewrites.filter((rule) => !literalRelay(rule))) {
      unsupported.push(`${job.job_name}: describe the __address__ rewrite to the topology check or replace it with an unconditional literal relay`);
    }
    const relay = rewrites.find(literalRelay);
    const relayName = relay && hostOf(relay.replacement);
    const [relayHost] = relay ? resolve(job.job_name, relayName, scraper, 'prometheus') : [];
    for (const name of (job.static_configs ?? []).flatMap((config) => config.targets).map(hostOf).filter((name) => name !== 'localhost')) {
      if (relayHost) {
        resolve(job.job_name, name, relayHost, relayName);
      } else if (!relay) {
        resolve(job.job_name, name, scraper, 'prometheus');
      }
    }
    const staticCount = (job.static_configs ?? []).flatMap((config) => config.targets).length;
    const dnsCount = (job.dns_sd_configs ?? []).flatMap((config) => config.names)
      .reduce((count, name) => count + resolve(job.job_name, name, scraper, 'prometheus').reduce((sum, owner) => sum + owner.replicas, 0), 0);
    expected[job.job_name] = staticCount + dnsCount;
  }
  return { expected, unknownHosts, unreachable, unsupported };
}

export function minimumScrapeTargets(env = {}) {
  const { path, minimum } = databaseMonitoring(env);
  const groups = [...readYaml('deploy/prometheus/alerts.yaml').groups, ...readYaml(minimum ?? path + '/minimum.yaml').groups];
  const minimums = {};
  for (const rule of groups.flatMap((group) => group.rules)) {
    if (rule.record === 'messenger:minimum_scrape_targets') {
      minimums[rule.labels.job] = Number(rule.expr.match(/^vector\((\d+)\)$/)?.[1]);
    }
  }
  return minimums;
}

export function alertExpression(name, rules = readYaml('deploy/prometheus/alerts.yaml')) {
  return rules.groups.flatMap((group) => group.rules).find((rule) => rule.alert === name)?.expr ?? '';
}
