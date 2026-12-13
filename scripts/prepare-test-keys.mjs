import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const project = process.env.COMPOSE_PROJECT_NAME
if (!/^(benchmark|test)--scalable-messenger--[a-z0-9-]+$/.test(project)) {
  throw new Error('Select an isolated messenger test or benchmark project')
}
const directory = `.local/${project}`
mkdirSync(directory, { recursive: true, mode: 0o700 })
const state = `${directory}/bao.json`
const env = `${directory}/keys.env`
const save = (path, value) => writeFileSync(path, value, { flag: 'wx', mode: 0o600 })
function bao(args, token = '', input = '') {
  const result = spawnSync('docker', ['compose', 'exec', '-T', 'bao', 'sh', '-ec',
    'read -r BAO_TOKEN; export BAO_TOKEN; exec bao "$@"', 'bao', ...args],
  { encoding: 'utf8', input: token + '\n' + input })
  if (result.status !== 0 && !(args[0] === 'status' && result.status === 2)) {
    throw new Error(`OpenBao ${args[0]} failed. Check the test server and project.`)
  }
  return result.stdout.trim()
}
const status = JSON.parse(bao(['status', '-format=json']))
if (!status.initialized) {
  if (existsSync(state) || existsSync(env)) throw new Error('The project has existing key material. Use a fresh project.')
  save(state, bao(['operator', 'init', '-key-shares=1', '-key-threshold=1', '-format=json']))
}
const { root_token: root, unseal_keys_b64: [unseal] } = JSON.parse(readFileSync(state, 'utf8'))
if (status.sealed) bao(['write', 'sys/unseal', 'key=-'], '', unseal)
if (!existsSync(env)) {
  if (!JSON.parse(bao(['secrets', 'list', '-format=json'], root))['transit/']) {
    bao(['secrets', 'enable', 'transit'], root)
  }
  bao(['write', '-f', 'transit/keys/messenger'], root)
  const key = bao(['write', '-f', '-field=ciphertext', 'transit/datakey/wrapped/messenger'], root)
  bao(['policy', 'write', 'messenger', '-'], root, 'path "transit/decrypt/messenger" { capabilities = ["update"] }')
  const token = bao(['token', 'create', '-field=token', '-policy=messenger', '-no-default-policy'], root)
  save(env, [
    `MESSENGER_BAO_TOKEN=${token}`,
    `MESSENGER_WRAPPED_KEYS=1=${key}`,
    `MESSENGER_TRANSPORT_KEY=${randomBytes(32).toString('hex')}`,
    '',
  ].join('\n'))
}
console.log(`Test credentials prepared in ${env}`)
