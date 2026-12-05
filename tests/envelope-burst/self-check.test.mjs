import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('--help exits successfully and lists the command options', () => {
  const help = execFileSync(process.execPath, ['burst.mjs', '--help'], { cwd: import.meta.dirname, encoding: 'utf8' });
  assert.deepEqual(Array.from(help.matchAll(/^  --([\w-]+)(?: <value>)?  /gm), match => match[1]).sort(), [
    'help', 'conversations', 'messages', 'envelope', 'rounds',
  ].sort());
  assert.match(help, /^Usage: .*burst\.mjs/);
  assert.match(help, /^  --envelope .*\(default: 8\)/m);
});
