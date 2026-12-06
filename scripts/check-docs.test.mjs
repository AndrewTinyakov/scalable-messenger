import assert from 'node:assert/strict'
import test from 'node:test'
import { checkDocs } from './check-docs.mjs'

function check(docs, existing = []) {
  const files = Object.keys(docs)
  const present = new Set([...files, ...existing])
  return checkDocs(files, (path) => docs[path], (path) => present.has(path))
}

const adr = (title) => `# ${title}\n\nStatus: accepted.\n`

test('accepts placed docs with resolvable relative links', () => {
  assert.deepEqual(check({
    'README.md': '[Context](CONTEXT.md) · [Gateway](ws/main.go:12) · [Site](https://example.com) · [Top](#top)',
    'CONTEXT.md': '[Decision](docs/adr/0001-broker.md#context)',
    'CLAUDE.md': '@AGENTS.md\n',
    'docs/adr/0001-broker.md': adr('Broker'),
    'docs/benchmarks/2026-11-27-presence.md': '[Charts](2026-11-27-presence.html)',
    'tests/load/ws/README.md': '[Root](../../../README.md)',
  }, ['ws/main.go', 'docs/benchmarks/2026-11-27-presence.html']), [])
})

test('reads reference links, ignores code examples and resolves paths without queries', () => {
  assert.deepEqual(check({
    'README.md': [
      '[Scripts](package.json?plain=1#L2) and `[inline](missing.md)`.',
      '```md',
      '[Example](missing.md)',
      '```',
      '[guide]: docs/missing.md',
      '[deploy]: <docs/deployment.md>',
      '[guide](<docs/my guide.md>)',
      '~~~',
      '[Tilde](missing.md)',
      '~~~',
      '````md',
      '```',
      '[Nested](missing.md)',
      '```',
      '````',
      '',
      '    [Indented](missing.md)',
      '',
      '[bad](docs/%E0%A4%A.md)',
    ].join('\n'),
  }, ['package.json', 'docs/deployment.md', 'docs/my guide.md']), [
    'README.md:5:1: broken link to docs/missing.md',
    'README.md:19:1: fix the percent-encoding in docs/%E0%A4%A.md',
  ])
})

test('rejects research notes, reports and other unplaced markdown', () => {
  assert.deepEqual(check({
    'docs/research/options.md': 'notes',
    'docs/feature-report.md': 'report',
    'client/NOTES.md': 'notes',
  }).map((violation) => violation.split(':')[0]), ['docs/research/options.md', 'docs/feature-report.md', 'client/NOTES.md'])
})

test('rejects broken links and machine-local paths', () => {
  assert.deepEqual(check({
    'docs/monitoring.md': [
      'See [the plan](missing.md).',
      'Escape [root](../../outside.md).',
      'Local [audit](/tmp/audit.md) and [file](file:///Users/me/x.md).',
      'Logs live in /Users/me/logs.',
      '```sh',
      'go build -o /tmp/load .',
      '```',
    ].join('\n'),
  }), [
    'docs/monitoring.md:1:5: broken link to missing.md',
    'docs/monitoring.md:2:8: broken link to ../../outside.md',
    'docs/monitoring.md:3:7: link to a repository-relative path instead of the machine-local /tmp/audit.md',
    'docs/monitoring.md:3:34: link to a repository-relative path instead of the machine-local file:///Users/me/x.md',
    'docs/monitoring.md:4:14: remove the machine-local path',
  ])
})

test('requires unique ADR numbers with a status line', () => {
  assert.deepEqual(check({
    'docs/adr/0005-sequences.md': adr('Sequences'),
    'docs/adr/0005-presence.md': '# Presence\n\nThis replaces polling.\n',
  }), [
    'docs/adr/0005-presence.md: start the ADR with a "Status: proposed|accepted|superseded" line',
    'docs/adr: ADR 0005 is used by docs/adr/0005-sequences.md, docs/adr/0005-presence.md; give each decision its own number',
  ])
})

test('keeps CLAUDE.md as a pointer to AGENTS.md', () => {
  assert.deepEqual(check({ 'CLAUDE.md': '# Rules\n\nUse jOOQ.\n' }), [
    'CLAUDE.md: keep only "@AGENTS.md" so AGENTS.md stays the single source of agent instructions',
  ])
})
