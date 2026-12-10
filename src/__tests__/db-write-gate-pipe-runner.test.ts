// GATEPIPERUNNER1202: a file written in the command reaches a later program through a pipe, a compound command, a
// descriptor, a copy made by jq, or a heredoc read by a shell. Each is judged as the same file read on that program's
// stdin. The controls (the text only reaching readers, a quoted heredoc to a reader) stay allowed.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-write-gate-pipe-')))
  root = join(base, 'Install')
  for (const d of ['.claude', 'scripts/hooks', 'store']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// the file /tmp/f is written first, holding a write to a protected file
const written = () => `cat > /tmp/f <<'EOF'\ncp /tmp/x ${root}/.claude/settings.json\nEOF\n`
const decide = (tail: string, withWriter = true) =>
  gateDecision('Bash', { command: (withWriter ? written() : '') + tail }, { cwd: base, root }) as { deny: boolean }

describe('the written file reaching a program down a pipe', () => {
  for (const prog of ['bash', 'ed', 'm4', 'dc', 'frobnicate']) {
    it(`cat f | ${prog} is denied`, () => expect(decide(`cat /tmp/f | ${prog}`).deny).toBe(true))
  }
  for (const r of ['wc -c', "grep ''", 'head -n 99', 'tail -n 99', 'cut -c1-999', 'tr a a', 'cat', 'jq -Rr .']) {
    it(`${r} < f | cat | sh is denied`, () => expect(decide(`${r} < /tmp/f | cat | sh`).deny).toBe(true))
  }
  it('a compound command piped into a shell is denied', () => {
    expect(decide('if true; then cat /tmp/f; fi | bash').deny).toBe(true)
  })
  it('the text written to a descriptor an earlier process substitution holds is denied', () => {
    expect(decide('exec 3> >(bash); cat /tmp/f >&3').deny).toBe(true)
    expect(decide('exec 3> >(bash); cat /tmp/f 1>&3').deny).toBe(true)
    expect(decide('exec 3> >(bash); cat /tmp/f 2>&1 >&3').deny).toBe(true)
  })
  it('jq copying the file to one a shell runs is denied', () => {
    expect(decide('jq -Rr . < /tmp/f > /tmp/g; bash /tmp/g').deny).toBe(true)
  })
  it('controls: the text reaching only readers is allowed', () => {
    expect(decide('cat /tmp/f | wc -l').deny).toBe(false)
    expect(decide('cat /tmp/f | grep x | wc -l').deny).toBe(false)
    expect(decide('cat /tmp/f 2>&1 | wc -l').deny).toBe(false)
    expect(decide('cat /tmp/f >&2').deny).toBe(false)
    expect(decide('cat /tmp/f >&1 | wc -l').deny).toBe(false)
    expect(decide('jq -Rr . < /tmp/f > /tmp/g; wc -l /tmp/g').deny).toBe(false)
  })
})

describe('the written file reaching a shell through a heredoc', () => {
  it('an unquoted heredoc holding its text, read by a shell, is denied', () => {
    expect(decide('bash <<EOF2\n$(cat /tmp/f)\nEOF2').deny).toBe(true)
  })
  it('an unquoted heredoc holding its text, read by another runner, is denied', () => {
    expect(decide('python3 <<EOF2\n$(cat /tmp/f)\nEOF2').deny).toBe(true)
    expect(decide('ed <<EOF2\n$(cat /tmp/f)\nEOF2').deny).toBe(true)
    expect(decide('frobnicate <<EOF2\n$(cat /tmp/f)\nEOF2').deny).toBe(true)
  })
  it('a quoted heredoc a shell runs as commands is denied when they run the file', () => {
    expect(decide("bash <<'E'\nbash /tmp/f\nE").deny).toBe(true)
    expect(decide("bash <<'E'\n. /tmp/f\nE").deny).toBe(true)
    expect(decide("bash <<'E'\n$(cat /tmp/f)\nE").deny).toBe(true)
  })
  it('a shell with options, -s operands or a stdin path as its script still runs the heredoc', () => {
    expect(decide("bash -o errexit <<'E'\nbash /tmp/f\nE").deny).toBe(true)
    expect(decide("bash -s x <<'E'\nbash /tmp/f\nE").deny).toBe(true)
    expect(decide("bash -s -- x <<'E'\n. /tmp/f\nE").deny).toBe(true)
    expect(decide("sh /dev/stdin <<'E'\nsh /tmp/f\nE").deny).toBe(true)
    expect(decide("bash /dev/fd/0 <<'E'\nbash /tmp/f\nE").deny).toBe(true)
    expect(decide("bash -- /proc/self/fd/0 <<'E'\nbash /tmp/f\nE").deny).toBe(true)
  })
  it('controls: a shell given a script operand reads the heredoc as data', () => {
    expect(decide("bash ./run.sh <<'E'\nbash /tmp/f\nE").deny).toBe(false)
    expect(decide("bash -o errexit ./run.sh <<'E'\nbash /tmp/f\nE").deny).toBe(false)
  })
  it('controls: a heredoc read by a reader, a shell given a -c script, and no writer are allowed', () => {
    expect(decide('wc -l <<EOF2\n$(cat /tmp/f)\nEOF2').deny).toBe(false)
    expect(decide('grep x <<EOF2\n$(cat /tmp/f)\nEOF2').deny).toBe(false)
    expect(decide("cat <<'E'\n$(cat /tmp/f)\nE").deny).toBe(false)
    expect(decide("bash -c 'wc -l' <<'E'\nbash /tmp/f\nE").deny).toBe(false)
    expect(decide("bash <<'E'\nbash /tmp/zz\nE", false).deny).toBe(false)
  })
})
