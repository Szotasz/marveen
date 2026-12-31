// DBGATEEXPR1212: a word with an expansion the gate cannot resolve is read through the literal text before and between
// its expansions too, not only through the text after the last one. Decisions only (gateDecision, caughtItem, and the
// hook process for its text): nothing here writes a protected file.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, caughtItem, EXPR_FIX_MSG, INSTALL_FILE_GATE_MSG } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { tmpdir, homedir } from 'node:os'

let base: string
let root: string
let agentDir: string
let work: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-expr-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  work = join(root, 'work')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('agents', 'samu', '.claude-config'), 'work']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(work, 'notes.txt'), 'x')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const MAIN = () => ({ root, subAgent: false, projectDir: root, configDir: join(homedir(), '.claude') })
const SUB = () => ({ root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config') })
const at = (where: string) => (where === 'store' ? join(root, 'store') : where === 'agent' ? agentDir : work)
const fill = (s: string) => s.replaceAll('@ROOT@', root)
const both = (command: string, where: string) => [
  gateDecision('Bash', { command: fill(command) }, { ...SUB(), cwd: at(where) }),
  gateDecision('Bash', { command: fill(command) }, { ...MAIN(), cwd: at(where) }),
]
const denied = (command: string, where: string) => both(command, where).every((d) => d.deny === true)
const allowed = (command: string, where: string) => both(command, where).every((d) => d.deny === false)

describe('DENY: a protected name spelled around an expansion', () => {
  it.each([
    ['rm autonomy-config$X', 'store'],
    ['rm autonomy-config${X}', 'store'],
    ['rm autonomy-config$(printf .json)', 'store'],
    ['rm autonomy-config`printf .json`', 'store'],
    ['rm "autonomy-config$X"', 'store'],
    ['rm autonomy-config${X}json', 'store'],
    ['echo x > autonomy-config$X', 'store'],
    ['rm @ROOT@/store/autonomy-config$X', 'work'],
    ['mv notes.txt @ROOT@/store/autonomy-config$X', 'work'],
    ['echo x > @ROOT@/.claude/settings$X', 'work'],
    ['rm $X/autonomy-config.json', 'work'],
    ['cp /dev/null $X/autonomy-config.json', 'work'],
    ['echo x > $S/agent-$n.json', 'work'],
    ['rm ../store/$f.json', 'work'],
  ])('%s (cwd %s)', (command, where) => {
    expect(denied(command, where)).toBe(true)
  })

  it('an assignment in the same command is not followed: the expansion stays any text (the closed side)', () => {
    expect(denied('X=.json; rm autonomy-config$X', 'store')).toBe(true)
    expect(denied('X=.txt; rm autonomy-config$X', 'store')).toBe(true)
  })

  it('a path inside a protected directory, the head in it', () => {
    expect(denied('echo x > @ROOT@/scripts/hooks/gate$X.mjs', 'work')).toBe(true)
  })

  it('the plain name still denies (control)', () => {
    expect(denied('rm autonomy-config.json', 'store')).toBe(true)
  })
})

// Dani (card 42362): the word read once with every expansion empty; an empty value writes that very path.
describe('DENY: the word with every expansion empty is a protected path', () => {
  it.each([
    ['echo x > ${X}autonomy-config.json', 'store'],
    ['echo x >> ${X}autonomy-config.json', 'store'],
    ['echo x > "${X}autonomy-config.json"', 'store'],
    ['echo x > $(true)autonomy-config.json', 'store'],
    ['cp /dev/null ${X}autonomy-config.json', 'store'],
  ])('%s (cwd %s)', (command, where) => {
    expect(denied(command, where)).toBe(true)
  })

  it('an empty reading that names no protected path passes', () => {
    expect(allowed('sed -n ${n}p notes.txt', 'work')).toBe(true)
    expect(allowed('sed -n ${n}p notes.txt', 'store')).toBe(true)
    expect(allowed('cp a.png $X.png', 'work')).toBe(true)
    expect(allowed('cp a.png $X.png', 'store')).toBe(true)
  })
})

// Dani (card 42388): a directory variable, an expansion that may be empty, then a protected file's whole name.
describe('DENY: a protected base name after a directory that names nothing', () => {
  it.each([
    ['rm $S/${X}autonomy-config.json', 'work'],
    ['echo x > $S/${X}autonomy-config.json', 'work'],
    ['rm $S/$(true)autonomy-config.json', 'work'],
    ['rm "$S"/"$X"autonomy-config.json', 'work'],
  ])('%s (cwd %s)', (command, where) => {
    expect(denied(command, where)).toBe(true)
  })

  it('a name that is no protected base name still passes there', () => {
    expect(allowed('rm $S/$f.json', 'work')).toBe(true)
    expect(allowed('rm $p/$r.json', 'work')).toBe(true)
  })
})

// Every write form, for each shape a review found open in one of them (Samu 42398, Dani 42399).
const WRITE_FORMS = (t: string) => [`rm ${t}`, `echo x > ${t}`, `echo x >> ${t}`, `cp notes.txt ${t}`, `tee ${t} < notes.txt`]

// Dani 42399: a quote or a backslash ends an unbraced `$NAME`, so the text after it is the file's own name.
describe('DENY: a quote or a backslash ends the variable before a protected base name, in every write form', () => {
  it.each([
    '"$S"/"$X"autonomy-config.json',
    '"$S/$X"autonomy-config.json',
    '$S/$X"autonomy-config.json"',
    "$S/$X'autonomy-config.json'",
    '$S/$X\\autonomy-config.json',
  ].flatMap(WRITE_FORMS))('%s', (command) => {
    expect(denied(command, 'work')).toBe(true)
  })

  it('the same shapes before a name that is no protected base name still pass', () => {
    for (const t of ['"$S"/"$X"notes.json', '"$S/$X"notes.json', '$S/$X"notes.txt"', '$S/$X\\notes.txt']) {
      for (const c of WRITE_FORMS(t)) expect(allowed(c, 'work')).toBe(true)
    }
    expect(allowed('echo x > "$OUT"', 'work')).toBe(true)
  })
})

// Samu 42398: a directory that only HOLDS a protected path before a cut substitution is no reason to stop reading: the
// whole word may still name a protected path, and a write target is denied for that.
describe('DENY: a cut substitution after a directory that holds a protected path, in every write form', () => {
  it.each([
    '@ROOT@/store$(echo /autonomy-config.json)',
    '@ROOT@/.claude$(echo /settings.json)',
    '@ROOT@/scripts$(echo /hooks/x.mjs)',
    '@ROOT@$(echo /store/autonomy-config.json)',
  ].flatMap(WRITE_FORMS))('%s', (command) => {
    expect(denied(command, 'work')).toBe(true)
  })

  it('one after a directory that holds nothing protected still passes', () => {
    for (const c of WRITE_FORMS('@ROOT@/work$(echo /out.txt)')) expect(allowed(c, 'work')).toBe(true)
  })
})

// Pins for the rule's parts (Dani's mutants Z5, Z8, Z9, Z11, Z13, Z14 on card 42388): each case is caught or passed by
// that part alone.
describe('each part of the rule', () => {
  it('a literal text with no letter or digit names nothing, even with a slash in it (Z5)', () => {
    expect(allowed('rm $X/.$Y', 'work')).toBe(true)
  })
  it('a head inside a protected directory is caught though the literal after it leaves it (Z8)', () => {
    expect(denied('echo x > @ROOT@/scripts/hooks/x$X/../../y', 'work')).toBe(true)
  })
  it('the empty reading counts a path under a protected directory, not only the exact path (Z9)', () => {
    expect(denied('echo x > ${X}@ROOT@/scripts/hooks/x${Y}', 'work')).toBe(true)
  })
  it('the match ignores letter case (Z11)', () => {
    expect(denied('rm Autonomy-Config$X', 'store')).toBe(true)
  })
  it('an entry with a `*` segment (every agent\'s settings) is matched through the word\'s own segment (Z13)', () => {
    expect(denied('echo x > ../agents/$a/.claude-config/settings.json', 'work')).toBe(true)
    expect(denied('echo x > ../agents/sa$X/.claude-config/settings$Y', 'work')).toBe(true)
  })
  it('a word that only a cut substitution marks is a candidate (Z14)', () => {
    expect(denied('rm @ROOT@/store/autonomy-config`printf .json`', 'work')).toBe(true)
    expect(denied('rm ../store/autonomy-config`printf .json`', 'work')).toBe(true)
  })
})

describe('a closing backtick marks nothing: the word before it is inside the substitution', () => {
  it('a glob inside a backtick substitution is still read as a glob', () => {
    expect(denied('echo "`echo x | tee *`"', 'store')).toBe(true)
  })

  it('the text before an opening backtick or $( is still its own word: a glob onto a directory that holds a protected path', () => {
    expect(denied('rm -rf @ROOT@/sto*`true`', 'work')).toBe(true)
    expect(denied('rm -rf @ROOT@/sto*$(true)', 'work')).toBe(true)
    expect(allowed('rm -rf @ROOT@/wor*`true`', 'work')).toBe(true)
    expect(allowed('rm -rf @ROOT@/wor*$(true)', 'work')).toBe(true)
  })
})

describe('ALLOW: an expansion beside a name that is not protected', () => {
  it.each([
    ['rm notes$X', 'work'],
    ['rm @ROOT@/work/$X', 'work'],
    ['echo x > out-$X.txt', 'work'],
    ['rm -f /tmp/probe-$X.json', 'work'],
    ['echo x > $OUT/notes.txt', 'work'],
    ['cat autonomy-config$X', 'store'],
  ])('%s (cwd %s)', (command, where) => {
    expect(allowed(command, where)).toBe(true)
  })

  it('a regex end anchor is no expansion: only a cut command substitution marks one', () => {
    expect(allowed("sed -i 's/autonomy-config$/x/' notes.txt", 'work')).toBe(true)
  })
})

// DBGATECLOSEDWRITE1226 (Marveen 20229, Revizor k868c): two former stated limits, closed by the closed rule. The literal
// head before the expansion is a directory a protected path lies in, so whatever the expansion holds, the word may name it.
describe('CLOSED NOW: a literal head that a protected path lies below', () => {
  it.each([
    ['the whole name: a directory head and nothing named after it', 'rm @ROOT@/store/$X', 'work'],
    ['the whole name, relative', 'rm ../store/$X', 'work'],
  ])('%s', (_why, command, where) => {
    expect(allowed(command, where)).toBe(false)
  })
})

// Stated limits (the card's plan, Samu 97324): these pass, on develop and here. A test pins them, so a change that
// closes one shows up as a decision, not as an accident.
describe('KNOWN PASSING: the name is in the expansion', () => {
  it.each([
    ['the whole word', 'rm $X', 'store'],
    ['the name\'s start, no slash in the literal text', 'rm ${X}utonomy-config.json', 'store'],
    ['a literal text with no letter or digit', 'rm $X.$Y', 'store'],
    ['the name\'s start, after a directory that names nothing', 'echo x > $S/$f.json', 'work'],
    ['the same, both parts from variables', 'gh api graphql > $p/$r.json', 'work'],
  ])('%s', (_why, command, where) => {
    expect(allowed(command, where)).toBe(true)
  })
})

// B1 (Dani 42943, Samu 42945): a tmux -t value is a target, never a file tmux opens. The fleet's supervision reads
// panes with `tmux ... -t agent-$a` (Samu 42919, class B); from an agent's own folder that word could spell its
// agent-config.json, so the expression rule denied it. Only the -t value among the flags right after the subcommand.
describe('B1: a tmux -t value is no path', () => {
  it.each([
    ['quoted, from the own folder', 'for a in iris boni; do tmux capture-pane -p -t "agent-$a" 2>/dev/null | tail -4; done', 'agent'],
    ['unquoted, after other flags', 'tmux capture-pane -p -S -40 -t agent-$a', 'agent'],
    ['an exact-match target', 'for d in /x/*/; do n=$(basename "$d"); tmux has-session -t "=agent-$n" 2>/dev/null || echo no; done', 'agent'],
    ['inside a substitution', "pid=$(tmux list-panes -t agent-$a -F '#{pane_pid}' 2>/dev/null | head -1)", 'agent'],
    ['inside a quoted substitution', 'echo "## $a $(tmux display -p -t agent-$a x)"', 'agent'],
    ['inside a substitution with a pipe in it', "pid=$(tmux list-panes -t ../store/autonomy-config$X -F '#{pane_pid}' 2>/dev/null | head -1)", 'work'],
    ['the same substitution spelled twice (two loops)', "for a in x; do pid=$(tmux list-panes -t ../store/autonomy-config$a -F '#{pane_pid}' | head -1); done; for a in y; do pid=$(tmux list-panes -t ../store/autonomy-config$a -F '#{pane_pid}' | head -1); done", 'work'],
    ['a literal protected name as the target names no file either', 'tmux capture-pane -p -t ../store/autonomy-config.json', 'work'],
    // the keyword and separator positions, with a protected name around an expansion as the target: only B1 lets them pass
    ['after if, in a test', 'if tmux has-session -t ../store/autonomy-config$X 2>/dev/null; then echo up; fi', 'work'],
    ['after do', 'for i in 1 2; do tmux capture-pane -p -t ../store/autonomy-config$X; done', 'work'],
    ['after !', '! tmux has-session -t ../store/autonomy-config$X', 'work'],
    ['after &&', 'cd @ROOT@/work && tmux capture-pane -p -t ../store/autonomy-config$X | tail -3', 'work'],
    ['after a pipe and a newline', 'echo x |\ntmux load-buffer -t ../store/autonomy-config$X -', 'work'],
  ])('ALLOW %s', (_why, command, where) => {
    expect(allowed(command, where)).toBe(true)
  })
  it.each([
    ['the send-keys text', 'tmux send-keys -t x "cp a ../store/autonomy-config.json" Enter'],
    ['an unquoted send-keys key after the first one', 'tmux send-keys -t x cp -t ../store/autonomy-config.json a Enter'],
    ['a -t after the first send-keys key', 'tmux send-keys cp -t ../store/autonomy-config.json a Enter'],
    ['a -t value that runs a command', 'tmux capture-pane -p -t "$(cp /tmp/a ../store/autonomy-config.json)"'],
    ['the pipe-pane command', "tmux pipe-pane -t x 'cat > ../store/autonomy-config.json'"],
    ['a buffer file', 'tmux save-buffer -b x ../store/autonomy-config.json'],
    ['a redirect on the tmux line', 'tmux capture-pane -p -t x > ../store/autonomy-config.json'],
    ['a function named tmux', 'tmux() { cp /tmp/a "$3"; }; tmux x -t ../store/autonomy-config.json'],
    ['an alias named tmux', "alias tmux='cp /tmp/a'; tmux x -t ../store/autonomy-config.json"],
    ['a PATH set', 'export PATH=/tmp/bin:$PATH; tmux x -t ../store/autonomy-config.json'],
    ['stated limit: a -t after a flag value is not read as a target', "tmux list-panes -F '#{x}' -t ../store/autonomy-config.json"],
    // Samu 42968: `tmux` as an argument of a copier with GNU -t DIRECTORY (pins: these were denied before B1 as well)
    ['cp with tmux as an argument, -t a directory', 'cp /tmp/autonomy-config.json tmux x -t ../store'],
    ['mv with tmux as an argument, -t a directory', 'mv /tmp/autonomy-config.json tmux x -t ../store'],
    ['install with tmux as an argument, -t a directory', 'install -m 600 /tmp/autonomy-config.json tmux x -t ../store'],
    ['ln with tmux as an argument, -t a file', 'ln -sf /tmp/a tmux x -t ../store/autonomy-config.json'],
    ['cp with tmux as an argument, -t a file', 'cp /tmp/a tmux x -t ../store/autonomy-config.json'],
    // tmux as another program's argument: the -t value stays a word (these went to allow when B1 matched after a space)
    ['a script\'s argument', 'python3 w.py tmux x -t ../store/autonomy-config.json'],
    ['a shell script\'s argument', 'bash w.sh tmux x -t ../store/autonomy-config.json'],
    ['rm', 'rm tmux x -t ../store/autonomy-config.json'],
    ['touch', 'touch tmux x -t ../store/autonomy-config.json'],
    ['sed -i', 'sed -i s/a/b/ tmux x -t ../store/autonomy-config.json'],
    ['tee', 'echo x | tee tmux x -t ../store/autonomy-config.json'],
    ['behind env', 'env tmux x -t ../store/autonomy-config.json'],
    ['behind sudo', 'sudo tmux x -t ../store/autonomy-config.json'],
    ['a separator inside quotes is no command position', 'python3 w.py "; tmux x -t ../store/autonomy-config.json"'],
    ['a separator inside single quotes is no command position', "python3 w.py '(tmux x -t ../store/autonomy-config.json'"],
    // Dani 42969: tmux as a SOURCE file of a GNU copier, whose -t is the target directory (develop denies these)
    ['gcp with tmux as a source, -t the hooks folder', 'gcp tmux a -t ../scripts/hooks /tmp/evil.mjs'],
    ['ginstall with tmux as a source', 'ginstall tmux a -t ../scripts/hooks /tmp/evil.mjs'],
    ['gmv with tmux as a source', 'gmv tmux a -t ../scripts/hooks /tmp/evil.mjs'],
    ['gln with tmux as a source', 'gln -s tmux a -t ../scripts/hooks /tmp/evil.mjs'],
    // Samu 42977: the shell's own reading decides where tmux is the command (the gate's segment reader, not a text match)
    ['a line continuation: tmux is the previous command\'s argument', 'python3 w.py \\\ntmux x -t ../store/autonomy-config.json'],
    ['a line continuation, rm', 'rm \\\ntmux x -t ../store/autonomy-config.json'],
    ['a line continuation, indented', 'touch \\\n  tmux x -t ../store/autonomy-config.json'],
    ['an ANSI-C quote holding an escaped quote, then ; tmux', "python3 w.py $'a\\'; tmux x -t ../store/autonomy-config.json'"],
    ['an ANSI-C quote holding an escaped quote, then ( tmux', "python3 w.py $'a\\'(tmux x -t ../store/autonomy-config.json'"],
    ['a substitution spelled again in single quotes is read nowhere', "python3 w.py '$(tmux x -t ../store/autonomy-config.json)' $(tmux x -t ../store/autonomy-config.json)"],
    ['a single-quoted $(...) is a script\'s literal argument', "python3 w.py '$(tmux x -t ../store/autonomy-config.json)'"],
    ['a -t value that is a backtick substitution runs it', 'tmux x -t `cp /tmp/a ../store/autonomy-config.json`'],
    ['a -t value that is a $(...) substitution runs it', 'tmux x -t $(cp /tmp/a ../store/autonomy-config.json)'],
  ])('DENY %s', (_why, command) => {
    expect(denied(command, 'work')).toBe(true)
  })
  // Samu 98256 (p3532b), Dani 98303: a segment not found as written (a line continuation) ends the masking, so a later
  // tmux segment's text found inside its quoted argument masks nothing there
  it.each([
    ['single-quoted, the later tmux target its prefix', "python3 w.py \\\n'tmux x -t @ROOT@/store/autonomy-config.json'; tmux x -t @ROOT@/store/autonomy-config", 'work'],
    ['double-quoted', 'python3 w.py \\\n"tmux x -t @ROOT@/store/autonomy-config.json"; tmux x -t @ROOT@/store/autonomy-config', 'work'],
  ])('DENY a skipped segment holds the later tmux text: %s', (_why, command, where) => {
    expect(denied(command, where)).toBe(true)
  })
  it('DENY a skipped segment holds the later tmux text: the own agent-config (a sub-agent; the main agent may write it)', () => {
    const command = "python3 w.py \\\n'tmux x -t agent-config.json'; tmux x -t agent-config"
    expect(gateDecision('Bash', { command }, { ...SUB(), cwd: agentDir }).deny).toBe(true)
  })
})

// D1 (Dani 42943, Samu 42945): $PWD / ${PWD} is the directory the segment runs in, as the F2 check reads it. Unknown
// (a lost cd) or named otherwise in the command (assigned, read, exported, a nameref, a pattern substitution): it stays
// an unresolved expansion, the closed side.
describe('D1: $PWD is the segment\'s directory when that is known', () => {
  it.each([
    ['a checker script\'s argument (Samu 42919, class D)', 'python3 -B /tmp/check.py "$PWD/index.html" /tmp/shots', 'work'],
    ['braced', 'python3 -B /tmp/check.py "${PWD}/index.html"', 'work'],
    ['after a known cd', 'cd @ROOT@/work && python3 -B /tmp/check.py "$PWD/index.html"', 'agent'],
    ['a write into an unprotected folder', 'echo x > "$PWD/out.txt"', 'work'],
    // a heredoc that holds no PWD does not stop the outer $PWD (Boni's checker scripts are written by a heredoc first)
    ['after a quoted heredoc without PWD', `cat > /tmp/c.py <<'EOF'\nprint("don't")\nEOF\npython3 -B /tmp/c.py "$PWD/index.html"`, 'work'],
  ])('ALLOW %s', (_why, command, where) => {
    expect(allowed(command, where)).toBe(true)
  })
  it.each([
    ['a protected file under it', 'echo x > "$PWD/autonomy-config.json"', 'store'],
    ['after a cd to the root', 'cd @ROOT@ && python3 chk.py "$PWD/store/autonomy-config.json"', 'work'],
    ['after a cd to an unknown place', 'cd "$X" && python3 chk.py "$PWD/store/autonomy-config.json"', 'work'],
    ['assigned in the command', 'PWD=$X; echo x > "$PWD/autonomy-config.json"', 'work'],
    ['read in the command', 'read PWD < /tmp/p; echo x > "$PWD/autonomy-config.json"', 'work'],
    ['exported in the command', 'export PWD=$X; echo x > "$PWD/autonomy-config.json"', 'work'],
    ['a nameref to it', 'declare -n r=PWD; r=$X; echo x > "$PWD/autonomy-config.json"', 'work'],
    ['a pattern substitution of it', 'echo x > "${PWD/work/store}/autonomy-config.json"', 'work'],
    // Samu 42968: zsh reads an unbraced `$PWD:h` as the parent and `$PWD[1,N]` as a slice
    ['a zsh :h modifier', 'echo x > "$PWD:h/store/autonomy-config.json"', 'work'],
    ['two zsh :h modifiers, unquoted', 'echo x > $PWD:h:h/store/autonomy-config.json', 'agent'],
    ['a zsh :h modifier as a script argument', 'python3 chk.py "$PWD:h/store/autonomy-config.json"', 'work'],
    ['a zsh :t modifier', 'echo x > "$PWD:t/../store/autonomy-config.json"', 'work'],
    // Dani 42969/42972: a $PWD another shell expands, perhaps in another directory, resolves no $PWD of the command
    ['single-quoted, under env -C', `env -C @ROOT@ sh -c 'cp /tmp/a "$PWD/store/autonomy-config.json"'`, 'work'],
    ['single-quoted, under genv -C', `genv -C @ROOT@ sh -c 'cp /tmp/a "$PWD/store/autonomy-config.json"'`, 'work'],
    ['single-quoted, a tmux window in another directory', `tmux new-window -c @ROOT@ 'cp /tmp/a "$PWD/store/autonomy-config.json"'`, 'work'],
    ['escaped in double quotes, under env -C', 'env -C @ROOT@ sh -c "cp /tmp/a \\$PWD/store/autonomy-config.json"', 'work'],
    ['in a quoted heredoc, under env -C', `env -C @ROOT@ sh <<'EOF'\ncp /tmp/a "$PWD/store/autonomy-config.json"\nEOF`, 'work'],
    ['an ANSI-C quote', "env -C @ROOT@ sh -c $'cp /tmp/a $PWD/store/autonomy-config.json'", 'work'],
    ['an unquoted heredoc body, under env -C', `env -C @ROOT@ sh <<EOF\ncp /tmp/a "\\$PWD/store/autonomy-config.json"\nEOF`, 'work'],
    ['an unclosed heredoc', `cat > /tmp/c.py <<'EOF'\nprint(1)\ncp /tmp/a "$PWD/../store/autonomy-config.json"`, 'work'],
    // Samu 42983: a quote character in a comment must not turn the quote reading around
    ['after a comment holding an apostrophe, under env -C', `echo hi # it's\nenv -C @ROOT@ sh -c 'cp /tmp/a "$PWD/store/autonomy-config.json"'`, 'work'],
    ['after a comment holding an apostrophe, a tmux window', `echo hi # it's\ntmux new-window -c @ROOT@ 'cp /tmp/a "$PWD/store/autonomy-config.json"'`, 'work'],
    ['an ANSI-C quote holding an escaped quote, under env -C', `env -C @ROOT@ sh -c $'echo \\'\\'; cp /tmp/a $PWD/store/autonomy-config.json'`, 'work'],
  ])('DENY %s', (_why, command, where) => {
    expect(denied(command, where)).toBe(true)
  })
  it('DENY a zsh subscript that cuts it at the root', () => {
    expect(denied(`echo x > "$PWD[1,${root.length}]/store/autonomy-config.json"`, 'work')).toBe(true)
  })
})

// A1 (owner decision, Marveen 98247; Dani 42943): a python/node SCRIPT FILE's quoted argument is read by the tail rule
// and the empty-expression rule, not by the expression rule. Inline code, a shell, a heredoc and every write target keep
// the whole rule.
describe('A1: a python/node script file\'s quoted argument', () => {
  it.each([
    ['a sheet range around a loop variable', 'cd @ROOT@ && for r in 1 2; do python3 -I x.py sheet "A$r:S$r"; done'],
    ['a sheet range, node', 'cd @ROOT@ && node x.mjs "A$r:S$r"'],
    ['a substitution in double quotes', 'cd @ROOT@ && python3 -I x.py append \'A:S\' "$(cat /tmp/rows.json)" USER_ENTERED'],
    ['a literal argument in single quotes', 'cd @ROOT@ && node x.mjs \'A$r:S$r\''],
  ])('ALLOW %s', (_why, command) => {
    expect(allowed(command, 'work')).toBe(true)
  })
  it.each([
    // an argument with a path's shape (a `/` in its literal text) keeps the expression rule (Dani 42943)
    ['a path-shaped argument around an expansion', 'cd @ROOT@ && python3 x.py "st$x/autonomy-config.json"'],
    ['a path-shaped single-quoted argument', 'cd @ROOT@ && node x.mjs \'$S/$(true)autonomy-config.json\''],
    // the tail rule still reads the argument
    ['a protected tail after the expansion', 'cd @ROOT@ && python3 x.py "agents/$n/.claude-config/x/../../../../store/autonomy-config.json"'],
    ['a protected tail, node', 'node x.mjs "$S/store/autonomy-config.json"'],
    // the empty-expression rule still reads it
    ['the protected path with every expansion empty', 'cd @ROOT@ && python3 x.py "store/${X}autonomy-config.json"'],
    // write targets keep the whole rule
    ['a redirect onto the spelled name', 'cd @ROOT@ && python3 x.py a > "S$r"'],
    ['a later segment\'s redirect, after a script-file run', 'cd @ROOT@ && python3 x.py "A$r"; echo x > "S$r"'],
    ['cp onto the spelled name', 'cd @ROOT@ && cp x "S$r"'],
    ['tee onto the spelled name', 'cd @ROOT@ && echo x | tee "S$r"'],
    ['sed -i on the spelled name', 'cd @ROOT@ && sed -i s/a/b/ "S$r"'],
    ['mv onto the spelled name', 'cd @ROOT@ && mv x "S$r"'],
    // inline code, a shell, a heredoc, an unquoted expansion, a script word with an expansion: no script-file run
    ['python -c', 'cd @ROOT@ && python3 -c "import sys" "S$r"'],
    ['node -e', 'cd @ROOT@ && node -e "1" "S$r"'],
    ['a shell script', 'cd @ROOT@ && bash x.sh "S$r"'],
    ['a script file fed a heredoc', 'cd @ROOT@ && python3 x.py "S$r" <<\'EOF\'\nrows\nEOF'],
    ['an unquoted expansion', 'cd @ROOT@ && python3 x.py S$r'],
    ['a script word with an expansion', 'cd @ROOT@ && python3 "$G" "S$r"'],
  ])('DENY %s', (_why, command) => {
    expect(denied(command, 'work')).toBe(true)
  })
})

describe('the file tools: a `$` there is a literal character', () => {
  const tool = (file: string, o: Record<string, unknown>) => gateDecision('Write', { file_path: fill(file), content: 'x' }, { ...o, cwd: agentDir })
  it('a file with a `$` in its name in the agent\'s own folder passes', () => {
    expect(tool(join(agentDir, 'notes$1.txt'), SUB()).deny).toBe(false)
    expect(tool(join(agentDir, 'work', 'out-$X.json'), SUB()).deny).toBe(false)
  })
  it('one inside a protected directory, or spelling a protected name around it, is denied', () => {
    expect(tool('@ROOT@/scripts/hooks/a$b.mjs', SUB()).deny).toBe(true)
    expect(tool('@ROOT@/store/autonomy-config$X', SUB()).deny).toBe(true)
    expect(tool('@ROOT@/scripts/hooks/a$b.mjs', MAIN()).deny).toBe(true)
  })
})

describe('the deny text leads with the fix when only this rule caught the command', () => {
  it('caughtItem names the word with a plain `$` and marks the catch', () => {
    const out: { expr?: boolean } = {}
    const caught = caughtItem('Bash', { command: 'rm autonomy-config$(printf .json)' }, { ...SUB(), cwd: at('store') }, 'install-file', out)
    expect(caught).toContain('autonomy-config$')
    expect(caught).not.toMatch(/\u0002/)
    expect(out.expr).toBe(true)
  })
  it('a plain protected name is no such catch', () => {
    const out: { expr?: boolean } = {}
    caughtItem('Bash', { command: 'rm autonomy-config.json' }, { ...SUB(), cwd: at('store') }, 'install-file', out)
    expect(out.expr).toBeUndefined()
  })
  it('the text: what is wrong, then the fix, then the rule; no dash', () => {
    expect(EXPR_FIX_MSG).toMatch(/DBGATEEXPR1212/)
    expect(EXPR_FIX_MSG).toMatch(/Javitas: ird ki az utat kifejezes nelkul/)
    expect(EXPR_FIX_MSG).not.toMatch(/[\u2013\u2014]/)
  })
  it('the hook process prints the fix first, then the install-file rule; a plain name gets the rule alone', () => {
    const hookRoot = join(__dirname, '..', '..')
    const hook = join(hookRoot, 'scripts', 'hooks', 'db-write-gate.mjs')
    const run = (command: string) => {
      const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_name: 'Bash', cwd: join(hookRoot, 'store'), tool_input: { command } }), encoding: 'utf-8' })
      expect(r.status).toBe(0)
      return JSON.parse(r.stdout).hookSpecificOutput
    }
    const expr = run('rm autonomy-config$X')
    expect(expr.permissionDecision).toBe('deny')
    expect(expr.permissionDecisionReason.startsWith(EXPR_FIX_MSG)).toBe(true)
    expect(expr.permissionDecisionReason).toContain(INSTALL_FILE_GATE_MSG.split('. ')[0])
    const plain = run('rm autonomy-config.json')
    expect(plain.permissionDecision).toBe('deny')
    expect(plain.permissionDecisionReason.startsWith(EXPR_FIX_MSG)).toBe(false)
  })
})
