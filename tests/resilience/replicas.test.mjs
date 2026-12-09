import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { composeOptions } from '../support/runtime.mjs';

const replica = 'postgres-replica-1';
const slot = 'replica_1';
const replicaCompose = [...composeOptions, '--profile', 'replicas'];

function compose(...args) {
  execFileSync('docker', ['compose', ...replicaCompose, ...args], { stdio: 'pipe' });
}

function replicasRunning() {
  try {
    return execFileSync('docker', ['compose', ...replicaCompose, 'ps', '--status', 'running', '-q', replica])
      .toString().trim() !== '';
  } catch {
    return false;
  }
}

function sql(service, statement) {
  return execFileSync('docker', ['compose', ...replicaCompose, 'exec', '-T', service,
    'psql', '-X', '-A', '-t', '-U', 'postgres', '-d', 'postgres', '-c', statement], { stdio: 'pipe' })
    .toString().trim();
}

async function waitForStreaming() {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const receiver = sql(replica, 'SELECT status FROM pg_stat_wal_receiver');
      const active = sql('postgres', `SELECT active FROM pg_replication_slots WHERE slot_name = '${slot}'`);
      if (receiver === 'streaming' && active === 't') return;
    } catch { }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${replica} did not resume streaming through ${slot}`);
}

const options = {
  skip: process.env.MESSENGER_RESILIENCE !== '1' || !replicasRunning(),
  timeout: 300000,
};

test('a stopped standby catches up from its slot after the primary recycles WAL', options, async (t) => {
  t.after(() => compose('start', replica));
  compose('stop', replica);
  for (let index = 0; index < 4; index++) sql('postgres', 'SELECT pg_switch_wal()');
  sql('postgres', 'CHECKPOINT');

  compose('start', replica);

  await waitForStreaming();
});

test('a standby whose slot was lost rebuilds from a fresh base backup on restart', options, async (t) => {
  t.after(() => compose('start', replica));
  compose('stop', replica);
  sql('postgres', `SELECT pg_drop_replication_slot('${slot}')`);

  compose('start', replica);

  await waitForStreaming();
  const logs = execFileSync('docker', ['compose', ...replicaCompose, 'logs', '--since', '5m', replica]).toString();
  assert.match(logs, new RegExp(`Replication slot ${slot} is missing; rebuilding the standby`));
});
