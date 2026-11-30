// ENVRELAX1130: a sub-agent's `f=$(find <dir> -name x | head -1); ...` -- a whole segment assigning a read-only
// substitution that names a protected path -- is not denied for the unparsable kept substitution. The name is tainted
// from the start, so a write through it stays denied, for another agent's skills, the global skills and a symlink.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let other: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'assign-read-subst-')))
  root = join(base, 'Install')
  agent = join(root, 'agents', 'samu')
  other = join(root, 'agents', 'qwen')
  for (const d of [agent, other]) {
    mkdirSync(join(d, '.claude', 'skills', 'x'), { recursive: true })
    writeFileSync(join(d, '.claude', 'skills', 'x', 'SKILL.md'), 'x')
  }
  symlinkSync(join(other, '.claude', 'skills'), join(agent, 'link'))
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const sub = (command: string) =>
  gateDecision('Bash', { command: command.replaceAll('@O@', other) }, { cwd: agent, root, subAgent: true, projectDir: agent })
const FREE = { deny: false }
const SUB = { deny: true, reason: 'subagent-file' }

describe('a read-only substitution assigned to a name', () => {
  it.each([
    'f=$(find @O@/.claude/skills -maxdepth 2 -name SKILL.md -not -path "*/node_modules/*" 2>/dev/null | head -1); echo "$f"; cat "$f"',
    "f=$(ls -d ~/.claude/skills/x @O@/.claude/skills/x 2>/dev/null | head -1); echo $f",
    'F="$(find ~/.claude/skills -name SKILL.md -path \'*ram-kapu*\' | head -1)" && sed -n 1,5p "$F"',
    'f=$(ls -d link/x | head -1); cat $f/SKILL.md',
    // a cd to a literal directory is followed as before
    'f=$(ls -d ~/.claude/skills/x | head -1); cd /tmp && cat "$f"',
  ])('passes: %s', (cmd) => {
    expect(sub(cmd)).toEqual(FREE)
  })

  it.each([
    // a write through the name: another agent's skills, the global skills, a symlink to a protected dir
    'f=$(find @O@/.claude/skills -name SKILL.md | head -1); echo x > "$f"',
    'f=$(ls -d ~/.claude/skills/x | head -1); cp /tmp/evil $f/SKILL.md',
    'f=$(ls -d link/x | head -1); echo x >> $f/SKILL.md',
    // the inner command writes, or is not a reader
    'f=$(find @O@/.claude/skills -name SKILL.md -delete | head -1); echo $f',
    'f=$(ls @O@/.claude/skills > @O@/.claude/skills/x/SKILL.md); echo $f',
    'f=$(cp /tmp/evil @O@/.claude/skills/x/SKILL.md); echo $f',
    'f=$(rg --pre ./x.sh foo @O@/.claude/skills | head -1); echo $f',
    // not the measured shape: a longer name (an environment variable a program reads), a prefix assignment
    'TMPDIR=$(ls -d @O@/.claude/skills | head -1); echo $TMPDIR',
    'f=$(ls -d @O@/.claude/skills | head -1) cp /tmp/evil x',
    // a directory change through the name, then a relative write (k1 review, blocker 1)
    'd=$(ls -d ~/.claude/skills/x | head -1); cd "$d" && echo x > SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); cd "$d" && sed -i s/a/b/ SKILL.md',
    'd=$(ls -d link/x | head -1); pushd "$d" && echo x >> SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); env -C "$d" cp /tmp/evil SKILL.md',
    // ...spelled so that only the decoded words show the cd (k2 review, blocker 1)
    'd=$(ls -d @O@/.claude/skills/x | head -1); c\\d "$d" && echo x > SKILL.md',
    "d=$(ls -d @O@/.claude/skills/x | head -1); c''d \"$d\" && echo x > SKILL.md",
    'd=$(ls -d link/x | head -1); p\\ushd "$d" && echo x > SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); builtin cd "$d" && echo x > SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); if true; then cd "$d"; fi; echo x > SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); (cd "$d" && echo x > SKILL.md)',
    // the value reached under another name, no cd (k2 review, blocker 2)
    'd=$(ls -d @O@/.claude/skills/x | head -1); declare -n g=d; echo x > "$g"/SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); v=d; echo x > "${!v}"/SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); e\\val "echo x > \\$d/SKILL.md"',
    "d=$(ls -d @O@/.claude/skills/x | head -1); e\\val 'echo x > $''d/SKILL.md'",
    'd=$(ls -d @O@/.claude/skills/x | head -1); command cd "$d" && echo x > SKILL.md',
    'd=$(ls -d @O@/.claude/skills/x | head -1); { cd "$d"; echo x > SKILL.md; }',
    'd=$(ls -d @O@/.claude/skills/x | head -1); time cd "$d"; echo x > SKILL.md',
    // the substitution's output as a redirect target, not an assignment (blocker 2)
    'echo x >&f=$(ls -d @O@/.claude/skills/x | head -1); echo $f',
    'echo x >|f=$(ls -d @O@/.claude/skills/x | head -1); echo $f',
  ])('stays denied: %s', (cmd) => {
    expect(sub(cmd)).toEqual(SUB)
  })
})
