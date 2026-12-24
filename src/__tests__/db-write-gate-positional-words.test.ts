// DLGATEHOLES1223: `sh -c 'rm "$1"' _ f` runs `rm f`. The database rule judged the text and the words behind it apart, so a
// file handed over by position was never seen beside the program that writes it.
import { afterAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs script, no types
import { shellCodeStrings } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'positional-words-')))
afterAll(() => rmSync(base, { recursive: true, force: true }))
const root = join(base, 'Install')
for (const d of [join(root, '.git'), join(root, 'store')]) mkdirSync(d, { recursive: true })
writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
writeFileSync(join(root, 'store', 'claudeclaw.db'), '')
const DB = 'store/claudeclaw.db'

const denied = (command: string) => gateDecision('Bash', { command }, { root, cwd: root, subAgent: false, projectDir: root }).deny
const codes = (command: string): string[] => shellCodeStrings(command, { strictStdin: true })

describe('a file a shell text names by position', () => {
  it.each([
    // the spelling of the word
    `sh -c 'rm "$1"' _ ${DB}`,
    `sh -c 'rm $1' _ ${DB}`,
    `sh -c 'rm "\${1}"' _ ${DB}`,
    `sh -c 'rm "\${1:-x}"' _ ${DB}`,
    `sh -c 'rm "$0"' ${DB}`,
    `sh -c 'rm "$2"' _ a ${DB}`,
    `sh -c 'rm "$@"' _ ${DB}`,
    `sh -c 'rm "\${@}"' _ a ${DB}`,
    `sh -c 'rm $*' _ a ${DB}`,
    `bash -c 'rm "\${@:1:1}"' _ ${DB}`,
    `bash -c 'n=1; rm "\${!n}"' _ ${DB}`,
    `zsh -c 'rm $argv' _ ${DB}`,
    `zsh -c 'rm "\${argv[1]}"' _ ${DB}`,
    `sh -c 'rm "$1"' _ 'store/claude*'`,
    // what stands around it in the text
    `sh -c 'ls; cp /tmp/a "$1"; ls' _ ${DB}`,
    `sh -c 'F=$1; rm "$F"' _ ${DB}`,
    `sh -c 'for f in "$@"; do rm "$f"; done' _ ${DB}`,
    `sh -c 'for f; do rm "$f"; done' _ ${DB}`,
    `sh -c 'for f do rm "$f"; done' _ ${DB}`,
    `sh -c 'shift; rm "$1"' _ a ${DB}`,
    `sh -c 'shift; rm "$0"' ${DB} a`,
    `sh -c '"$@"' _ rm ${DB}`,
    `sh -c '$1' _ 'rm ${DB}'`,
    `sh -c 'sh -c "$1"' _ 'rm ${DB}'`,
    `sh -c 'sh -c "rm \\$1" _ "$1"' _ ${DB}`,
    `sh -c 'rm -r "$1"' _ store`,
    `sh -c 'cd "$1" && rm claudeclaw.db' _ store`,
    // a redirect into it
    `sh -c 'cat /tmp/a > "$1"' _ ${DB}`,
    `sh -c 'echo x >> $1' _ ${DB}`,
    `sh -c ': >| "$1"' _ ${DB}`,
    `sh -c 'shift; echo x > "$1"' _ a b ${DB}`,
    `sh -c 'shift; sort -o "$1" x' _ a b ${DB}`,
    // what runs the text
    `bash -lc 'rm "$1"' _ ${DB}`,
    `bash -o pipefail -c 'rm "$1"' _ ${DB}`,
    `/bin/sh -c 'rm "$1"' _ ${DB}`,
    `nice sh -c 'rm "$1"' _ ${DB}`,
    `env A=1 sh -c 'rm "$1"' _ ${DB}`,
    `timeout 5 sh -c 'rm "$1"' _ ${DB}`,
    `flock /tmp/l sh -c 'echo x > "$1"' _ ${DB}`,
    `ls | sh -c 'rm "$1"' _ ${DB}`,
    `bash -s ${DB} <<'E'\nrm "$1"\nE`,
    `bash -o pipefail -s ${DB} <<'E'\nrm "$1"\nE`,
    `echo 'rm "$1"' | bash -s ${DB}`,
    `su x -c 'cat a > "$1"' _ ${DB}`,
    `su x -c'cat a > "$1"' _ ${DB}`,
    `su x --command='cat a > "$1"' _ ${DB}`,
    `runuser x --command 'cat a > "$1"' _ ${DB}`,
  ])('is judged as the command that runs: %s', (c) => {
    expect(denied(c)).toBe(true)
  })

  it.each([
    `set -- ${DB}; rm "$1"`,
    `set ${DB}; rm $1`,
    `set -e -- ${DB}; rm "$1"`,
    `set -o pipefail ${DB}; rm "$1"`,
    `set -- a ${DB} && cp /tmp/a "$2"`,
    `set -- ${DB}\ncat a > "$1"`,
    `set -- -x ${DB}; rm "$2"`,
    `(set -- ${DB}; nice rm "$1")`,
    `set -- ${DB}; watch "rm $@"`,
    `set -- ${DB}; for f; do rm "$f"; done`,
    `set -- a; set -- b ${DB}; rm "$1"`,
    `D=${DB}; set -- $D; rm "$1"`,
  ])('is read behind a set: %s', (c) => {
    expect(denied(c)).toBe(true)
  })

  it.each([
    `parallel 'cat a > {}' ::: ${DB}`,
    `parallel 'cat a > {1}; ls' ::: ${DB}`,
    `parallel 'cat a > {}' ::: b ${DB}`,
    `parallel 'cat a > {}' ::: b ::: ${DB}`,
    `parallel -I% 'cat a > %' ::: ${DB}`,
    `parallel 'sort -o {} x' ::: a ${DB}`,
    `parallel rm ::: ${DB}`,
    `parallel 'sort x -o' ::: ${DB}`,
    `parallel 'sh -c "cat a > \\$1" _' ::: ${DB}`,
  ])('is read in the place parallel puts it: %s', (c) => {
    expect(denied(c)).toBe(true)
  })

  it.each([
    `sh -c 'cat "$1"' _ ${DB}`,
    `sh -c 'ls -l "$1"; stat "$1"' _ ${DB}`,
    `sh -c 'rm /tmp/a; ls "$1"' _ ${DB}`,
    `sh -c 'sqlite3 -readonly "$1" .dump > "$2"' _ ${DB} /tmp/o`,
    `sh -c 'for f; do ls "$f"; done' _ ${DB}`,
    `sh -c 'rm "$1"' _ /tmp/a; ls ${DB}`,
    `set -- ${DB}; ls "$1"`,
    `set -- a b; ls ${DB}; rm "$1"`,
    `set -euo pipefail; ls ${DB}`,
    `set -- $2 $1; echo "$1"; ls ${DB}`,
    `for x in "a 1" "b 2"; do set -- $x; set -- $2; echo "$1"; done; ls ${DB}`,
    `parallel 'wc -c {}' ::: ${DB}`,
    `su x -c 'cat "$1"' _ ${DB}`,
    `bash scripts/a.sh rm ${DB}`,
  ])('may still be read: %s', (c) => {
    expect(denied(c)).toBe(false)
  })
})

describe('the text with its words put in', () => {
  it('keeps a word a name: nothing in it adds code', () => {
    expect(codes(`sh -c 'ls $1' _ 'a;rm b'`)).toContain('ls a_rm b')
    expect(codes(`sh -c 'ls "$1"' _ 'a b'`)).toContain('ls "a b"')
    expect(codes(`sh -c 'ls $1' _ '$2'`)).toContain('ls _2')
    expect(codes(`parallel 'ls {}' ::: 'a;b'`)).toContain('ls a_b')
  })

  it('repeats a redirect and an option for each word that may stand there', () => {
    expect(codes(`sh -c 'ls 2>"$@"' _ a b`)).toContain('ls 2>a 2>b')
    expect(codes(`parallel 'sort -o {} x' ::: a b`)).toContain('sort -o a -o b x')
  })

  it('is asked for by the write gate only', () => {
    expect(shellCodeStrings(`sh -c 'rm "$1"' _ f`)).toEqual(['rm "$1"'])
  })
})
