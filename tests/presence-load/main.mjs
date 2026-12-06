import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { buildPlan, DEFAULTS } from './plan.mjs';
import { Bench, score } from './run.mjs';
import { SCENARIOS } from './scenarios.mjs';
import { detectCookieName, fetchTickets, readManifest, refreshTickets, seedDatabase, ticketClient, writeManifest } from './seed.mjs';

const protocols = ['legacy', 'current'];
const options = {
  help: { type: 'boolean', description: 'Print usage for both commands.' },
  project: { type: 'string', requiredFor: ['seed'], description: 'Compose project whose PostgreSQL receives the fixture.' },
  api: { type: 'string', requiredFor: ['seed'], description: 'API base URL, saved in the manifest.' },
  origin: { type: 'string', requiredFor: ['seed'], description: 'Client origin, saved in the manifest.' },
  manifest: { type: 'string', requiredFor: ['seed', 'run'], description: 'Private session manifest (seed writes it, run reads it).' },
  ws: { type: 'string', requiredFor: ['run'], description: 'WebSocket URL.' },
  protocol: { type: 'string', requiredFor: ['run'], description: `Presence protocol: ${protocols.join(', ')}.` },
  scenario: { type: 'string', requiredFor: ['run'], description: `Workload (minimum seeded users): ${Object.entries(SCENARIOS).map(([name, { users }]) => `${name} (${users})`).join(', ')}.` },
  report: { type: 'string', requiredFor: ['run'], description: 'Output report JSON.' },
  prometheus: { type: 'string', description: 'Prometheus URL for per-window server metrics during run.' },
  'fault-container': { type: 'string', description: 'Docker container to stop. Required for gateway-kill and redis-kill.' },
  users: { type: 'string', default: String(DEFAULTS.users), description: 'Population size for seed.' },
  degree: { type: 'string', default: String(DEFAULTS.degree), description: 'Approximate direct chats per user for seed.' },
  seed: { type: 'string', default: String(DEFAULTS.seed), description: 'Deterministic population seed.' },
  'ticket-rate': { type: 'string', default: '150', description: 'Ticket requests per second for seed and run.' },
  'connect-rate': { type: 'string', default: '100', description: 'Scheduled WebSocket connections per second during run.' },
};
const entries = Object.entries(options);
const { positionals: [command], values } = parseArgs({ options, allowPositionals: true });
const usage = 'Usage: node tests/presence-load/main.mjs <seed|run> [options]';

if (!values.help) {
  for (const [name, { requiredFor }] of entries) {
    if (requiredFor?.includes(command) && !values[name]) throw new Error(`--${name} is required`);
  }
}
const number = name => Number(values[name]);

if (values.help) {
  console.log(usage + '\n\nOptions:');
  for (const [name, { type, description, requiredFor, default: fallback }] of entries) {
    const argument = type === 'string' ? ' <value>' : '';
    const requirement = requiredFor ? ` Required for ${requiredFor.join(' and ')}.` : '';
    console.log(`  --${name}${argument}  ${description}${requirement}${fallback === undefined ? '' : ` (default: ${fallback})`}`);
  }
} else if (command === 'seed') {
  const params = { seed: number('seed'), users: number('users'), degree: number('degree') };
  const plan = buildPlan(params);
  console.error(`Seeding ${plan.users.length} users, ${plan.directs.length} direct chats, ${plan.groups.length} groups into ${values.project}`);
  const tokens = await seedDatabase(plan, values.project);
  const manifest = { project: values.project, api: values.api, origin: values.origin, params, tokens };
  const http = ticketClient({ api: values.api, origin: values.origin, ticketRate: number('ticket-rate') });
  manifest.cookieName = await detectCookieName(http, manifest, plan);
  await writeManifest(values.manifest, manifest);
  console.error(`Seeded; session cookie ${manifest.cookieName}; manifest ${values.manifest}`);
} else if (command === 'run') {
  if (!protocols.includes(values.protocol)) throw new Error(`--protocol must be ${protocols.join(' or ')}`);
  const scenario = SCENARIOS[values.scenario];
  if (!scenario) throw new Error(`--scenario must be one of ${Object.keys(SCENARIOS).join(', ')}`);
  const manifest = await readManifest(values.manifest);
  const plan = buildPlan(manifest.params);
  const http = ticketClient({ api: manifest.api, origin: manifest.origin, ticketRate: number('ticket-rate') });
  console.error(`Fetching ${scenario.users} tickets`);
  const tickets = await fetchTickets(http, manifest, plan, plan.order.slice(0, scenario.users));
  const stopRefresh = refreshTickets(http, manifest, plan, tickets, console.error);
  const bench = new Bench({
    plan, protocol: values.protocol, url: values.ws, origin: manifest.origin, prometheus: values.prometheus,
    ticket: user => tickets.get(user).token, connectRate: number('connect-rate'),
  });
  const startedAt = Date.now();
  try {
    const windows = await scenario.run(bench, { container: values['fault-container'] });
    await bench.drain();
    score(windows);
    const { failures } = bench;
    const report = {
      protocol: values.protocol, scenario: values.scenario, project: manifest.project, params: manifest.params,
      startedAt, endedAt: Date.now(), connectRate: bench.connectRate, failures, windows,
    };
    await writeFile(values.report, JSON.stringify(report, null, 2) + '\n');
    console.error(`Report: ${values.report}`);
    if (failures.length) {
      console.error(`Failed checks:\n- ${failures.join('\n- ')}`);
      process.exitCode = 1;
    }
  } finally {
    stopRefresh();
    bench.close();
    http.controller.abort();
  }
} else {
  console.error(usage);
  process.exitCode = 2;
}
