import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ownerWordsPaths } from '../owner-words-launch.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ow-paths-'))
  const config = join(root, 'config'), durable = join(root, 'install', 'plugins', 'owner-words')
  const plugin = (dir, name = 'owner-words') => {
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    mkdirSync(join(dir, 'hooks'), { recursive: true })
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }))
    writeFileSync(join(dir, 'hooks', 'hooks.json'), '{"modules":["./register.ts"]}')
    writeFileSync(join(dir, 'hooks', 'register.ts'), '// synthetic')
  }
  mkdirSync(config); plugin(durable)
  return { root, config, durable, plugin }
}

for (const kind of ['absent', 'incomplete']) test(`${kind} private installation preserves other plugins and reports only an incomplete copy`, () => {
  const { root, config } = fixture()
  const durable = join(root, 'optional')
  if (kind === 'incomplete') mkdirSync(durable)
  let log = ''
  const previous = process.stderr.write
  process.stderr.write = chunk => { log += String(chunk); return true }
  try { assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer']) }
  finally { process.stderr.write = previous }
  if (kind === 'absent') assert.equal(log, '')
  else assert.match(log, /durable copy skipped/)
})

test('fresh session includes the durable plugin and preserves the observer', () => {
  const { config, durable } = fixture()
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer', durable])
})

test('a symlink alias of the durable plugin cannot load a second copy', () => {
  const { root, config, durable } = fixture()
  const alias = join(root, 'plugin-alias')
  symlinkSync(durable, alias)
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer', alias]), ['/observer', durable])
})

for (const mode of ['fresh', 'continue']) test(`${mode}: move matching legacy copies, keep other plugin untouched`, () => {
  const { config, durable, plugin } = fixture()
  const first = join(config, 'dev-mods', 'session-a', 'owner-words')
  const other = join(config, 'dev-mods', 'session-a', 'other')
  const second = join(config, 'dev-mods', 'session-b', 'owner-words')
  plugin(first); plugin(second); plugin(other, 'other')
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer', durable])
  assert.equal(existsSync(first), false); assert.equal(existsSync(second), false)
  assert.equal(existsSync(join(other, '.claude-plugin', 'plugin.json')), true)
  assert.equal(readdirSync(join(config, 'owner-words-backup')).length, 2)
})

test('a failed legacy move leaves it in place and does not add the durable plugin', () => {
  const { config, durable, plugin } = fixture()
  const old = join(config, 'dev-mods', 'session-a', 'owner-words')
  plugin(old); writeFileSync(join(config, 'owner-words-backup'), 'not a directory')
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer', durable]), ['/observer'])
  assert.equal(existsSync(old), true)
})

test('a different plugin at the legacy path is left untouched', () => {
  const { config, durable, plugin } = fixture()
  const other = join(config, 'dev-mods', 'session', 'owner-words')
  plugin(other, 'other')
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer', durable])
  assert.equal(existsSync(other), true)
})

test('a symbolic link at the legacy path is left untouched and blocks the durable copy', () => {
  const { config, durable } = fixture()
  const session = join(config, 'dev-mods', 'session'); mkdirSync(session, { recursive: true })
  symlinkSync(durable, join(session, 'owner-words'))
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer'])
  assert.equal(existsSync(join(session, 'owner-words')), true)
})

test('a symbolic link at the backup path cannot redirect the legacy move', () => {
  const { config, durable, plugin } = fixture()
  const old = join(config, 'dev-mods', 'session', 'owner-words'); plugin(old)
  symlinkSync(join(config, 'dev-mods'), join(config, 'owner-words-backup'))
  assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer'])
  assert.equal(existsSync(old), true)
})

test('a missing file or malformed manifest skips the plugin and preserves the observer', () => {
  for (const kind of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.ts', 'invalid']) {
    const { config, durable } = fixture()
    if (kind === 'invalid') writeFileSync(join(durable, '.claude-plugin/plugin.json'), '{invalid')
    else unlinkSync(join(durable, kind))
    assert.deepEqual(ownerWordsPaths(config, durable, ['/observer']), ['/observer'])
  }
})
