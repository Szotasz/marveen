/**
 * #2354 security review (L1): the "outside" rewrite of the closing-recipe check (resolveJsonDumpSubst) and the mark check of
 * plainShellText.
 *
 * L1: the text the structural allowlist judges ("outside") replaced EVERY recipe-shaped match with the mark, also a match that
 *     itself fails the topLevelScan or the CURL_OWNER_RX. A LATER valid recipe was then rewritten although an EARLIER
 *     recipe-shaped substitution stayed unvetted (in the shell the earlier substitution runs first, unquoted word
 *     splitting included, before the later recipe's python3 runs). The second half: plainShellText accepted the mark
 *     with `includes` inside a word (`-d "$(...)"x` became `MARKx`), not only as the whole data value.
 *
 * Every deny case asserts the rewrite function leaves the command unchanged, so the deny comes from the rule under test.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  gateDecision,
  resolveJsonDumpSubst,
  // @ts-expect-error: plain .mjs hook script, no types
} from '../../scripts/self-pace-gate.mjs'

const M = 'http://localhost:3420/api/messages/123'
const X = 'http://127.0.0.1:9/x'
const TXT = 'tmux send-keys -t agent hi Enter'
const SAFE = `import json,sys; print(json.dumps({"status":"done","result":sys.argv[1]}))`

let root: string
let tok: string
let OPTS: Record<string, unknown>
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'l1outside-'))
  mkdirSync(join(root, 'store'), { recursive: true })
  tok = join(root, 'store', '.dashboard-token')
  writeFileSync(tok, 'abc123\n')
  OPTS = { projectRoot: root, selfAgent: 'probe' }
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const decide = (command: string, flag: boolean) =>
  gateDecision('Bash', { command }, flag ? { ...OPTS, allowScheduleWrite: true } : OPTS)
const denyBoth = (command: string) => {
  expect(decide(command, false).deny, `without: ${command}`).toBe(true)
  expect(decide(command, true).deny, `with: ${command}`).toBe(true)
}
const allowBoth = (command: string) => {
  expect(decide(command, false).deny, `without: ${command}`).toBe(false)
  expect(decide(command, true).deny, `with: ${command}`).toBe(false)
}
const kept = (command: string) => {
  expect(resolveJsonDumpSubst(command, OPTS), `rewritten: ${JSON.stringify(command)}`).toBe(command)
  denyBoth(command)
}
const resolved = (command: string) => {
  expect(resolveJsonDumpSubst(command, OPTS), `not rewritten: ${JSON.stringify(command)}`).not.toBe(command)
  allowBoth(command)
}

const cfg = () => `printf 'header = "Authorization: Bearer %s"\\n' "$(cat ${tok})" | `
const sub = () => `"$(python3 -c '${SAFE}' '${TXT}')"`
const RECQ = () => `${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary ${sub()}`

describe('L1: the outside text keeps a recipe-shaped match that fails the topLevelScan / owner filter', () => {
  it('control: the valid recipe alone is rewritten (a mutant that rewrites nothing is red here)', () => {
    resolved(RECQ())
  })
  it('control: two valid top-level recipes (both -q) are still rewritten', () => {
    resolved(`${RECQ()}; ${RECQ()}`)
  })
  it('a recipe-shaped match behind a keyword (owner is not curl) in front of a valid later recipe is not rewritten', () => {
    kept(`! curl -q -sS ${X} -d ${sub()}; ${RECQ()}`)
    kept(`if true; then curl -q -sS ${X} -d ${sub()}; fi; ${RECQ()}`)
    kept(`if true; then curl -q -sS ${X} --data-binary ${sub()}; fi\n${RECQ()}`)
  })
  it('the same in a pipeline with the later recipe', () => {
    kept(`! curl -q -sS ${X} -d ${sub()} | ${RECQ()}`)
    kept(`${RECQ()} | ! curl -q -sS ${X} -d ${sub()}`)
    kept(`if true; then curl -q -sS ${X} -d ${sub()}; fi | ${RECQ()}`)
  })
  it('the same with the data flag in its =-form', () => {
    kept(`! curl -q -sS ${X} --data-binary=${sub()}; ${RECQ()}`)
  })
  it('a recipe-shaped match in a command that is not curl is not rewritten', () => {
    kept(`echo -d ${sub()}; ${RECQ()}`)
    kept(`echo --data-binary ${sub()} | ${RECQ()}`)
  })
})

describe('L1: the mark must be the whole data value, not a part of a word', () => {
  it('control: the data value alone is the mark (the = form too)', () => {
    resolved(`${cfg()}curl -q -sS -K - -X PUT "${M}" -d ${sub()}`)
    resolved(`${cfg()}curl -q -sS -K - -X PUT "${M}" --data-binary=${sub()}`)
  })
  it('text glued to the substitution (-d "$(...)"x) keeps the command as written', () => {
    kept(`${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary ${sub()}x`)
    kept(`${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" -d ${sub()}x`)
    kept(`${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary=${sub()}x`)
  })
  it('text glued in front is no data value of the recipe either', () => {
    kept(`${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary x${sub()}`)
  })
})
