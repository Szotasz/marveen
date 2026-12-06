/**
 * #2354 security review (F1, F2): two holes in the structural allowlist of the closing-recipe rewrite (plainShellText /
 * resolveJsonDumpSubst).
 *
 * F1: the text around a recipe may hold ONE curl that is not started with `-q` / `--disable` (it could read a ~/.curlrc
 *     with an `output` line and write a file). That is only harmless when that curl runs AFTER the recipe's python3
 *     (the `$(python3 -c ...)` runs while the recipe's own curl command line is expanded). The rule counted the curls
 *     only, so `curl -sS <url>; <recipe curl -q ...>` passed: the first curl may replace the python3 the recipe runs.
 * F2: the rewrite cut the data flag (`--data-binary`, `-d`, `--data`) out of the text it judges, even when that word is
 *     the VALUE of another option: `-K --data-binary "$(python3 ...)" -` was judged as `-K -`, a config read from the
 *     header printf, while curl reads the config from a FILE named `--data-binary`.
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
// the result text names a tmux send: a recipe that is NOT rewritten is denied, a rewritten one passes
const TXT = 'tmux send-keys -t agent hi Enter'
const SAFE = `import json,sys; print(json.dumps({"status":"done","result":sys.argv[1]}))`

let root: string
let tok: string
let OPTS: Record<string, unknown>
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'rccurl-'))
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
// the recipe, with the curl started with -q (so that the curl rule does not count it) and without
const RECQ = () => `${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary ${sub()}`
const REC = () => `${cfg()}curl -sS --fail-with-body -K - -X PUT "${M}" --data-binary ${sub()}`

describe('F1: a curl that may read a ~/.curlrc must not run in front of the recipe python3', () => {
  it('a plain curl in front of a recipe curl that starts with -q is not rewritten', () => {
    kept(`curl -sS ${X}; ${RECQ()}`)
    kept(`curl -sS ${X} && ${RECQ()}`)
    kept(`curl -sS ${X}\n${RECQ()}`)
    kept(`curl -sS --max-time 5 ${X}; ${RECQ()}`)
    kept(`/usr/bin/curl -sS ${X}; ${RECQ()}`)
    // a quoted -q counts as no -q (the word as written, the stricter reading of the existing rule)
    kept(`curl '-q' -sS ${X}; ${RECQ()}`)
    // --disable is the long form of -q, a curl that does not start with it is the one that may read the rc file
    kept(`curl -sS ${X}; ${cfg()}curl --disable -sS --fail-with-body -K - -X PUT "${M}" --data-binary ${sub()}`)
  })

  it('the same inside one pipeline: the stages start together, so the order of the text proves nothing', () => {
    kept(`curl -sS ${X} | ${RECQ()}`)
    kept(`${RECQ()} | curl -sS ${X}`)
    // a command behind `&` starts while the one in front (the recipe) still runs in the background
    kept(`${RECQ()} & curl -sS ${X}`)
    kept(`curl -sS ${X} & ${RECQ()}`)
  })

  // the order of the text proves nothing where commands start together, so a curl that may read the rc file is
  // allowed only as the command that holds the recipe substitution (and the only one that does)
  it('a recipe sent to the background, or inside a group or an if that is piped on, runs beside the curl behind it', () => {
    kept(`${RECQ()} &\ncurl -sS ${X}`)
    kept(`${RECQ()} & true; curl -sS ${X}`)
    kept(`{ ${RECQ()}; } | curl -sS ${X}`)
    kept(`if true; then ${RECQ()}; fi | curl -sS ${X}`)
  })

  // the text behind a heredoc is never read by the rewrite, yet a command in front of it can start together
  // with one behind it, so a command with a heredoc is not rewritten at all
  it('a heredoc in the command: what runs beside the recipe may stand behind it', () => {
    kept(`${RECQ()} & true <<'E'\nE\ncurl -sS ${X}`)
    kept(`${RECQ()} | cat <<'E' | curl -sS ${X}\nbody\nE`)
    kept(`{ ${RECQ()}; true <<'E'\nE\n} | curl -sS ${X}`)
    kept(`${RECQ()} <<'E'\nE\n`)
  })

  it('two recipe substitutions in one pipeline: one python3 runs beside the curl of the other', () => {
    kept(`${cfg()}curl -q -sS -K - -X PUT "${M}" --data-binary ${sub()} | curl -sS -X PUT "${M}" -d ${sub()}`)
    kept(`${REC()} | curl -q -sS -X PUT "${M}" -d ${sub()}`)
  })

  // accepted over-deny of the structural rule: a curl that may read the rc file behind the recipe is harmless, but where it
  // stands cannot be told from a `&` or a pipe in general
  it('a plain curl behind the recipe is denied as well', () => {
    kept(`${RECQ()}; curl -sS ${X}`)
    kept(`${RECQ()} && curl -sS ${X}`)
  })

  it('the equals form of the data flag is the same word for the rule', () => {
    kept(`curl -sS ${X}; ${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary=${sub()}`)
    resolved(`${cfg()}curl -q -sS --fail-with-body -K - -X PUT "${M}" --data-binary=${sub()}`)
  })

  it('a curl that starts with -q, or that comes after the recipe, or the recipe curl itself, is still fine', () => {
    resolved(`curl -q -sS ${X}; ${RECQ()}`)
    resolved(`curl --disable -sS ${X}; ${RECQ()}`)
    resolved(RECQ())
    resolved(REC())
    resolved(`echo ok; ${REC()}`)
    resolved(`${REC()}; curl -q -sS ${X}`)
    resolved(`${REC()} && curl -q -sS ${X}`)
  })

  it('two curl that may read the rc file stay denied (the existing one-curl rule)', () => {
    kept(`curl -sS ${X}; ${REC()}`)
    // two of them behind the recipe python3 are harmless, but the one-curl rule is kept as it was (accepted over-deny)
    kept(`${RECQ()}; curl -sS ${X}; curl -sS ${X}`)
  })
})

describe('F2: a data flag that is the value of another option is no data flag', () => {
  const swallowed = (opt: string, flag: string) =>
    `${cfg()}curl -q -sS ${opt} ${flag} ${sub()} - -X PUT "${M}"`

  it('-K / --config followed by the data flag reads a FILE, it is not `-K -`', () => {
    for (const flag of ['--data-binary', '-d', '--data', '--data-raw']) {
      kept(swallowed('-K', flag))
      kept(swallowed('--config', flag))
      kept(swallowed('-sK', flag))
    }
  })

  it('the cluster and the equals forms of the config option cannot hide it either', () => {
    kept(`${cfg()}curl -q -sS -K --data-binary=${sub()} - -X PUT "${M}"`)
    kept(`${cfg()}curl -q -sS -K -d ${sub()} - -X PUT "${M}"`)
  })

  it('the substitution is the VALUE of a data option, or the text is not plain: another option that swallows the flag', () => {
    for (const opt of ['-H', '-X', '--url', '--header', '--request']) {
      kept(`${cfg()}curl -q -sS -K - ${opt} --data-binary ${sub()} "${M}"`)
      kept(`${cfg()}curl -q -sS -K - ${opt} -d ${sub()} "${M}"`)
    }
  })

  it('the real recipe forms (the flag is an option of its own) are still rewritten', () => {
    resolved(RECQ())
    resolved(REC())
    resolved(`${cfg()}curl -sS --fail-with-body -K - -X PUT "${M}" -d ${sub()}`)
    resolved(`${cfg()}curl -sS --fail-with-body -K - -X PUT "${M}" --data ${sub()}`)
    resolved(`${cfg()}curl -sS --fail-with-body -K - -X PUT "${M}" -H "Content-Type: application/json" --data-binary ${sub()}`)
  })
})
