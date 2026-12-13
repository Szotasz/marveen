// CODEXLAUNCHDASH1213: the Codex model and effort pattern lives in three languages (the server, the launcher script and
// the form). The server is the source; this test holds the other two to the same literal, so no copy drifts, and holds
// the shared shape to its rule: a letter or digit first, so no value can read as an option on the launch argv.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODEX_LAUNCH_VALUE_RE } from '../web/agent-engine.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCRIPT = readFileSync(join(__dirname, '../../scripts/codex-agent.sh'), 'utf-8')
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')

describe('one Codex launch value pattern in the server, the launcher and the form', () => {
  it('the launcher and the form carry the server pattern, character for character', () => {
    const script = SCRIPT.match(/^ {2}local re='([^']+)'$/m)
    const app = APP.match(/^const CODEX_LAUNCH_VALUE_RE = \/(.+)\/$/m)
    expect(script?.[1]).toBe(CODEX_LAUNCH_VALUE_RE.source)
    expect(app?.[1]).toBe(CODEX_LAUNCH_VALUE_RE.source)
    expect(CODEX_LAUNCH_VALUE_RE.flags).toBe('')
  })

  it('a letter or digit first, then letters, digits, dot, dash, underscore, at most 64 in all', () => {
    for (const good of ['a', '9', 'gpt-5.1-codex', 'x_HIGH.2', 'a-', 'a'.repeat(64)]) expect(CODEX_LAUNCH_VALUE_RE.test(good)).toBe(true)
    for (const bad of ['', '-', '-m', '--version', '.a', '_a', 'a b', 'a'.repeat(65)]) expect(CODEX_LAUNCH_VALUE_RE.test(bad)).toBe(false)
  })
})
