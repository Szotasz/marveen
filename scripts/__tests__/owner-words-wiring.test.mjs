import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = fileURLToPath(new URL('../', import.meta.url))
test('both main channel launches and their watchdog carry the owner plugin step', () => {
  const channels = readFileSync(process.env.OW_CHANNELS_SOURCE || root + 'channels.sh', 'utf8')
  const watchdog = readFileSync(process.env.OW_WATCHDOG_SOURCE || root + 'channel-watchdog.sh', 'utf8')
  const mainCalls = channels.split('\n').filter(line => line.includes('${AUTH_PANE_ENV}${STATE_DIR_ENV}') && line.includes('$CLAUDE --dangerously-skip-permissions'))
  assert.equal(mainCalls.length, 2)
  for (const call of mainCalls) assert.match(call, /\$\{CFG_ENV\}.*\$\{OWNER_WORDS_ENV\}\$CLAUDE/)
  const restart = watchdog.split('\n').find(line => line.startsWith('RESPAWN_CMD='))
  assert.match(watchdog, /GROMZO_NA_STEP="\$\{OWNER_WORDS_ENV\}\$\{GROMZO_NA_STEP\}"/)
  assert.match(restart, /\$\{CFG_ENV\}.*\$\{GROMZO_NA_STEP\}\$CLAUDE/)
})
