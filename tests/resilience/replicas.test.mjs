import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { before, test } from 'node:test';
import { composeOptions } from '../support/runtime.mjs';

const replica = 'postgres-replica-1';
const slot = 'replica_1';
const replicaCompose = [...composeOptions, '--profile', 'replicas'];

function compose(...args) {
  return execFileSync('docker', ['compose', ...replicaCompose, ...args], { stdio: 'pipe' }).toString();
}

function sql(service, statement) {
  return compose('exec', '-T', service,
    'psql', '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres', '-c', statement).trim();
}

function writeWal() {
  return sql('postgres', "SELECT pg_logical_emit_message(false, 'replica-resilience', 'probe')");
}

function rotateWal(files) {
  const segments = new Set();
  for (let index = 0; index < files; index++) {
    writeWal();
    sql('postgres', 'SELECT pg_switch_wal()');
    segments.add(sql('postgres', 'SELECT pg_walfile_name(pg_current_wal_lsn())'));
  }
  assert.equal(segments.size, files, 'the primary did not rotate to a new WAL segment on every switch');
}

function rebuildMessages() {
  return compose('logs', '--no-color', replica)
    .split('\n').filter((line) => line.includes(`Replication slot ${slot} is missing; rebuilding the standby`)).length;
}

async function waitForReplay(lsn) {
  const deadline = Date.now() + 120000;
  let last;
  while (Date.now() < deadline) {
    try {
      const receiver = sql(replica, 'SELECT status FROM pg_stat_wal_receiver');
      const active = sql('postgres', `SELECT active FROM pg_replication_slots WHERE slot_name = '${slot}'`);
      const replayed = sql(replica, `SELECT pg_last_wal_replay_lsn() >= '${lsn}'::pg_lsn`);
      if (receiver === 'streaming' && active === 't' && replayed === 't') return;
      last = `receiver=${receiver} active=${active} replayed=${replayed}`;
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${replica} did not replay through ${lsn} via ${slot}: ${last}`);
}

const options = {
  skip: process.env.MESSENGER_RESILIENCE !== '1' || process.env.MESSENGER_DB_REPLICAS !== '2',
  timeout: 300000,
};

before(() => {
  if (options.skip) return;
  const running = compose('ps', '--status', 'running', '-q', replica).trim();
  assert.notEqual(running, '', `MESSENGER_DB_REPLICAS=2 but ${replica} is not running`);
});

test('a stopped standby catches up from its slot after the primary recycles WAL', options, async (t) => {
  t.after(() => compose('start', replica));
  compose('stop', replica);
  rotateWal(4);
  sql('postgres', 'CHECKPOINT');
  writeWal();
  const target = sql('postgres', 'SELECT pg_current_wal_lsn()');

  compose('start', replica);

  await waitForReplay(target);
});

test('a standby whose slot was lost rebuilds from a fresh base backup on restart', options, async (t) => {
  t.after(() => compose('start', replica));
  const rebuildsBefore = rebuildMessages();
  compose('stop', replica);
  sql('postgres', `SELECT pg_drop_replication_slot('${slot}')`);
  writeWal();
  const target = sql('postgres', 'SELECT pg_current_wal_lsn()');

  compose('start', replica);

  await waitForReplay(target);
  assert.equal(rebuildMessages(), rebuildsBefore + 1);
});
