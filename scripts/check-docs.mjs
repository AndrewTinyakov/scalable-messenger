import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const placements = [
  /^(README|AGENTS|CLAUDE|CONTEXT)\.md$/,
  /^docs\/adr\/\d{4}-[a-z0-9-]+\.md$/,
  /^docs\/benchmarks\/\d{4}-\d{2}-\d{2}(-[a-z0-9-]+)?\.md$/,
  /^docs\/(deployment|monitoring|scalability)\.md$/,
  /^([a-z0-9-]+\/)+README\.md$/,
]
const placementMessage =
  'markdown lives in README.md, AGENTS.md, CONTEXT.md, docs/adr, docs/benchmarks, the operator guides or a directory README; record decisions as an ADR and keep research notes and reports out of the repository'
const machinePath = /(^|[\s(`'"<])(file:\/\/|\/Users\/|\/home\/|\/tmp\/|\/private\/var\/)/
const adrStatus = /^Status: (proposed|accepted|superseded)\b/m
const fencedBlock = /^ {0,3}((`|~)\2{2,})[^\n]*\n[\s\S]*?^ {0,3}\1\2*[ \t]*$/gm
const indentedBlock = /(^|\n[ \t]*\n)((?:(?: {4}|\t)[^\n]*(?:\n|$))+)/g
const inlineCode = /`[^`\n]*`/g
const markdownLink = /!?\[[^\]]*\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)|^ {0,3}\[[^\]]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm
const external = /^([a-z][a-z0-9+.-]*:|#)/i

function blank(text, pattern) {
  return text.replace(pattern, (match) => match.replace(/[^\n]/g, ' '))
}

function location(text, index) {
  const before = text.slice(0, index)
  const line = before.split('\n').length
  return `${line}:${index - before.lastIndexOf('\n')}`
}

export function checkDocs(files, read, exists) {
  const violations = []
  const adrNumbers = new Map()
  for (const path of files) {
    const text = read(path)
    if (!placements.some((pattern) => pattern.test(path))) {
      violations.push(`${path}: ${placementMessage}`)
    }
    const withoutFences = blank(blank(text, fencedBlock), indentedBlock)
    for (const match of blank(withoutFences, inlineCode).matchAll(markdownLink)) {
      const target = match[1] ?? match[2] ?? match[3] ?? match[4]
      const at = `${path}:${location(text, match.index)}`
      if (machinePath.test(` ${target}`)) {
        violations.push(`${at}: link to a repository-relative path instead of the machine-local ${target}`)
        continue
      }
      if (external.test(target)) {
        continue
      }
      let file
      try {
        file = decodeURIComponent(target.replace(/[?#].*$/, '').replace(/:\d+(:\d+)?$/, ''))
      } catch {
        violations.push(`${at}: fix the percent-encoding in ${target}`)
        continue
      }
      const resolved = normalize(join(dirname(path), file))
      if (resolved.startsWith('..') || !exists(resolved)) {
        violations.push(`${at}: broken link to ${target}`)
      }
    }
    const prose = blank(withoutFences, markdownLink)
    const machine = prose.match(machinePath)
    if (machine) {
      violations.push(`${path}:${location(text, machine.index + machine[1].length)}: remove the machine-local path`)
    }
    const adr = path.match(/^docs\/adr\/(\d{4})-/)
    if (adr) {
      adrNumbers.set(adr[1], [...(adrNumbers.get(adr[1]) ?? []), path])
      if (!adrStatus.test(text)) {
        violations.push(`${path}: start the ADR with a "Status: proposed|accepted|superseded" line`)
      }
    }
  }
  for (const [number, paths] of adrNumbers) {
    if (paths.length > 1) {
      violations.push(`docs/adr: ADR ${number} is used by ${paths.join(', ')}; give each decision its own number`)
    }
  }
  const claude = files.includes('CLAUDE.md') ? read('CLAUDE.md') : null
  if (claude !== null && claude.trim() !== '@AGENTS.md') {
    violations.push('CLAUDE.md: keep only "@AGENTS.md" so AGENTS.md stays the single source of agent instructions')
  }
  return violations
}

function main() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.md'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((path) => path && existsSync(join(root, path)))
  const violations = checkDocs(
    files,
    (path) => readFileSync(join(root, path), 'utf8'),
    (path) => existsSync(join(root, path)),
  )
  if (violations.length > 0) {
    console.error(`Documentation rule violations:\n${violations.join('\n')}`)
    process.exit(1)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
