import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const script = fileURLToPath(new URL('../owner-words-env.sh', import.meta.url))
test('a missing launcher preserves inherited plugin paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-install-'))
  const observer = join(root, 'state observer')
  const result = spawnSync('bash', ['-c', '. "$1" "$2" "$3"; printf "%s" "$CLAUDE_CODE_PLUGIN_DIRS"', 'test', script, root, 'main-channels'], {
    encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_PLUGIN_DIRS: [observer, join(root, 'plugins', 'owner-words')].join(':') },
  })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, [observer, join(root, 'plugins', 'owner-words')].join(':'))
})

for (const mode of ['empty', 'hang']) test(`a ${mode} launcher preserves the observer and cannot block startup`, () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-timeout-'))
  const bin = join(root, 'bin'); mkdirSync(bin)
  const node = join(bin, 'node')
  writeFileSync(node, mode === 'empty' ? '#!/bin/sh\nexit 0\n' : '#!/bin/sh\nexec sleep 30\n')
  chmodSync(node, 0o700)
  const result = spawnSync('bash', ['-c', '. "$1" "$2" main; printf "%s" "$CLAUDE_CODE_PLUGIN_DIRS"', 'test', script, root], {
    encoding: 'utf8', timeout: 8000, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CODE_PLUGIN_DIRS: '/observer' },
  })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, '/observer')
})
