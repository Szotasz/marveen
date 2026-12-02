import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, shellSegments } from '../../scripts/self-pace-gate.mjs'

// An argument-runner (xargs, GNU parallel) puts its input lines into the command it runs, and a read loop can run
// each line it reads. The command the shell will really run is judged, not the visible words alone.
const deny = (command: string): boolean => gateDecision('Bash', { command }).deny
const SEND = 'send-keys -t agent-dev hi Enter'

describe('self-pace-gate: the input of an argument-runner is part of the command it runs', () => {
  it('DENIES a blocked binary whose arguments come from a heredoc, a here-string or a piped echo/printf', () => {
    for (const cmd of [
      `cat <<'EOF' | xargs tmux\n${SEND}\nEOF`,
      `cat <<'EOF' | xargs -L1 tmux\n${SEND}\nEOF`,
      `xargs -n 9 tmux <<'EOF'\n${SEND}\nEOF`,
      `cat <<'EOF' | xargs -I{} tmux {}\n${SEND}\nEOF`,
      `echo ${SEND} | xargs tmux`,
      `printf '%s\\n' '${SEND}' | xargs tmux`,
      `echo ${SEND} | parallel tmux`,
      'echo -r | xargs crontab',
      `cat <<'EOF' | xargs at\nnow + 1 minute\nEOF`,
    ]) {
      expect(gateDecision('Bash', { command: cmd }), cmd).toMatchObject({ deny: true, reason: 'shell-code' })
    }
  })

  it('still ALLOWS an argument-runner over data: echo/printf, and commands that do not schedule or inject', () => {
    for (const cmd of [
      `cat <<'EOF' | xargs echo\ntmux ${SEND} is the incident\nEOF`,
      "cat <<'EOF' | xargs -n1 printf '%s\\n'\ncrontab -r\nEOF",
      'git ls-files | xargs wc -l',
      "find src -name '*.ts' | xargs grep -l tmux",
      'echo build dist | xargs mkdir -p',
      'ls *.md | xargs -I{} cp {} out/',
      "find logs -name '*.gz' | parallel gunzip",
    ]) {
      expect(deny(cmd), cmd).toBe(false)
    }
  })
})

describe('self-pace-gate: a loop that reads lines and runs them', () => {
  it('DENIES the read lines when the loop runs them through eval, a shell -c, or as the command itself', () => {
    for (const cmd of [
      "while read l; do eval \"$l\"; done <<'EOF'\ncrontab -r\nEOF",
      "while read l; do sh -c \"$l\"; done <<'EOF'\nat now + 1 minute\nEOF",
      `cat <<'EOF' | while read -r l; do eval "$l"; done\ntmux ${SEND}\nEOF`,
      "while read -r l; do $l; done <<'EOF'\ncrontab -r\nEOF",
      "while read -r x; do bash -c \"$x\"; done <<< 'crontab -r'",
      "while IFS= read -r l; do eval \"$l\"; done <<'EOF'\nat now + 1 minute\nEOF",
      "echo 'crontab -r' | while read -r l; do eval \"$l\"; done",
    ]) {
      expect(gateDecision('Bash', { command: cmd }), cmd).toMatchObject({ deny: true, reason: 'shell-code' })
    }
  })

  it('still ALLOWS a read loop that only prints or reads the lines as data', () => {
    for (const cmd of [
      "while read l; do echo \"$l\"; done <<'EOF'\ncrontab -r\nEOF",
      "while read -r f; do grep -c x \"$f\"; done <<'EOF'\na.txt\nEOF",
      "cat <<'EOF' | while read -r l; do printf '%s\\n' \"$l\"; done\nat now + 1 minute\nEOF",
    ]) {
      expect(deny(cmd), cmd).toBe(false)
    }
  })
})

// Review round 2: four close relatives in the same two classes, one `it` each so each rule fails on its own.
describe('self-pace-gate: the same classes, through a pass-through stage, a shell stdin, a here-string and mapfile', () => {
  const denied = (cmd: string) => expect(gateDecision('Bash', { command: cmd }), cmd).toMatchObject({ deny: true, reason: 'shell-code' })

  it('DENIES the data reaching the runner or a shell through a stage that passes it on', () => {
    for (const cmd of [
      `echo '${SEND}' | tee /dev/null | xargs tmux`,
      `echo '${SEND}' | cat | xargs tmux`,
      `echo '${SEND}' | grep . | xargs tmux`,
      `cat <<'EOF' | tee /dev/null | xargs tmux\n${SEND}\nEOF`,
      "cat <<'EOF' | tee /dev/null | bash\ncrontab -r\nEOF",
    ]) denied(cmd)
  })

  it('DENIES a read loop that pipes or here-strings the line into a shell', () => {
    for (const cmd of [
      "while read -r l; do echo \"$l\" | sh; done <<'EOF'\ncrontab -r\nEOF",
      "while read -r l; do printf '%s\\n' \"$l\" | bash; done <<'EOF'\ncrontab -r\nEOF",
      "while read -r l; do bash <<<\"$l\"; done <<'EOF'\ncrontab -r\nEOF",
    ]) denied(cmd)
  })

  it('DENIES a read loop that hands the line to an argument-runner', () => {
    for (const cmd of [
      `while read -r l; do xargs tmux <<<"$l"; done <<'EOF'\n${SEND}\nEOF`,
      `while read -r l; do echo "$l" | xargs tmux; done <<'EOF'\n${SEND}\nEOF`,
    ]) denied(cmd)
  })

  it('DENIES mapfile / readarray lines run as the words of one command', () => {
    for (const cmd of [
      `mapfile -t A <<'EOF'\ntmux\n${SEND}\nEOF\n"\${A[@]}"`,
      `readarray -t A <<'EOF'\ntmux\nEOF\n\${A[0]} ${SEND}`,
      "mapfile -t A <<'EOF'\ncrontab\n-r\nEOF\n\"${A[@]}\"",
    ]) denied(cmd)
  })

  it('DENIES a here-string piped into a shell (cat <<<... | bash)', () => {
    denied("cat <<<'crontab -r' | bash")
    denied('cat <<<"crontab -r" | tee /dev/null | sh')
  })

  it('a here-string is one operator: its 2nd and 3rd < start no heredoc, a later heredoc keeps its owner', () => {
    const segs = (c: string) => (shellSegments(c) ?? null)?.map((s: { own: string; bodies?: string[] }) => [s.own, (s.bodies ?? []).length])
    expect(segs(`while read -r l; do xargs tmux <<<"$l"; done <<'EOF'\nx\nEOF`)).toEqual([
      ['while read -r l', 0], ['do xargs tmux <<<"$l"', 0], ["done <<'EOF'", 1],
    ])
    expect(segs("cat <<<x; done <<'EOF'\nx\nEOF")).toEqual([['cat <<<x', 0], ["done <<'EOF'", 1]])
  })

  it('still ALLOWS the same shapes over data', () => {
    for (const cmd of [
      'echo build dist | tee /dev/null | xargs mkdir -p',
      "while read -r l; do echo \"$l\" | wc -c; done <<'EOF'\ncrontab -r\nEOF",
      "while read -r l; do grep -c x <<<\"$l\"; done <<'EOF'\na.txt\nEOF",
      "mapfile -t A <<'EOF'\ntmux\nEOF\necho \"${A[@]}\"",
      'mapfile -t F < <(ls)\nwc -l "${F[@]}"',
      "cat <<<'crontab -r is the incident' | wc -l",
      "cat <<'EOF' | tee /dev/null | xargs echo\ntmux send-keys is the incident\nEOF",
    ]) expect(deny(cmd), cmd).toBe(false)
  })

  // Review round 3: an echo/printf piped into a shell (point 1 for a shell), and a transforming stage before one.
  it('DENIES an echo or printf piped into a shell, directly or through a pass-through stage', () => {
    for (const cmd of [
      "echo 'crontab -r' | bash",
      'echo crontab -r | bash',
      "printf 'crontab -r\\n' | bash",
      "echo 'at now + 1 minute' | bash",
      "echo 'launchctl load x.plist' | sh",
      "echo 'crontab -r' | tee /dev/null | bash",
      "echo 'crontab -r' | cat | bash",
      "echo 'crontab -r' | grep . | bash",
      "echo 'crontab -r' | tee /dev/null | source /dev/stdin",
    ]) denied(cmd)
  })

  it('DENIES a shell that reads its program through a transforming stage (its input cannot be read here)', () => {
    for (const cmd of [
      `echo 'xmux ${SEND}' | sed 's/x/t/' | sh`,
      `echo 'xmux ${SEND}' | tr x t | sh`,
      "echo 'dG11eCBzZW5kLWtleXMgLXQgYSBoaSBFbnRlcg==' | base64 -d | sh",
      `printf 'tmux\\n${SEND}\\n' | paste -sd' ' | sh`,
      "echo x | tr x y | bash -s arg",
      "echo x | rev | source /dev/stdin",
    ]) denied(cmd)
  })

  it('still ALLOWS a transforming stage whose output a shell does not run as its program', () => {
    for (const cmd of [
      "tr '|' ' ' < nums.txt | xargs -P 8 -n 2 bash sweep.sh",
      'tr a b < f | bash script.sh',
      "sed 's/a/b/' f.txt | wc -l",
      "echo 'echo hi' | bash",
      "echo x | bash -c 'cat'",
      "echo 'crontab -r' | tee /dev/null | xargs echo",
    ]) expect(deny(cmd), cmd).toBe(false)
  })

  // Review round 4 (code): an option that takes a value, and the stages as an allowlist.
  const REWRITTEN = "echo 'xmux send-keys -t a hi Enter' | sed 's/xmux/tmux/'"
  it('DENIES a shell whose options take a value, after a rewriting stage: -o, +o, -O, +O, --rcfile, --init-file', () => {
    for (const opts of ['-o pipefail', '+o posix', '-O extglob', '+O extglob', '--rcfile /dev/null', '--init-file x', '-eo pipefail', '-o pipefail -s']) {
      denied(`${REWRITTEN} | bash ${opts}`)
    }
  })

  it('DENIES any stage that is not a known pass-through: an interpreter filter or an unknown tool fails closed', () => {
    for (const cmd of [
      "echo 'xmux a' | python3 -c 'import sys;print(sys.stdin.read())' | sh",
      "echo x | node -e 'process.stdin.pipe(process.stdout)' | sh",
      "echo 'xmux a' | ruby -pe 'gsub(/x/,\"t\")' | sh",
      "echo 'XMUX' | dd conv=lcase | sh",
      "echo 'xmux a' | sd x t | sh",
      `${REWRITTEN} | timeout 5 bash`,
      `${REWRITTEN} | env X=1 sudo -E bash`,
    ]) denied(cmd)
  })

  it('still ALLOWS a shell name as an argument, and a shell given a script after its options', () => {
    for (const cmd of [
      'pgrep -fl adb | grep -v zsh | head',
      "ps ax | grep -c bash",
      'tr a b < f | bash -o pipefail script.sh',
      'tr a b < f | bash --rcfile /dev/null script.sh',
      'cat install-notes.txt | grep -v sh',
    ]) expect(deny(cmd), cmd).toBe(false)
  })

  // Review round 5 (security): escapes an echo or printf decodes, and /dev/stdin as the script operand.
  it('DENIES an echo or printf that decodes an escape into a shell (it prints other text than it shows)', () => {
    for (const cmd of [
      String.raw`printf '\143rontab -r\n' | bash`,
      String.raw`printf '\x63rontab -r\n' | bash`,
      String.raw`echo -e '\x63rontab -r' | bash`,
      String.raw`printf '%b\n' '\x63rontab -r' | bash`,
      String.raw`echo '\0143rontab -r' | sh`,
      String.raw`printf '\143rontab -r' | tee /dev/null | bash`,
    ]) denied(cmd)
  })

  it('DENIES a shell whose script operand is stdin (/dev/stdin, /dev/fd/0, -), after a rewriting stage', () => {
    for (const operand of ['/dev/stdin', '/dev/fd/0', '-', '-- /dev/stdin']) denied(`${REWRITTEN} | bash ${operand}`)
  })

  it('still ALLOWS a plain printf or echo -e, and an escape that no shell runs', () => {
    for (const cmd of [
      "printf '%s\\n' 'echo hi' | bash",
      String.raw`printf 'echo hi\n' | bash`,
      String.raw`echo -e 'echo hi\nls' | bash`,
      String.raw`printf '\143rontab' | wc -c`,
    ]) expect(deny(cmd), cmd).toBe(false)
  })

  // Review round 6 (code): grep, head and tail are pass-through only without the flags that cut inside a line.
  it('DENIES grep -o / --only-matching before a shell: it cuts a token out of a line', () => {
    for (const g of ["grep -o 'tmux.*'", "grep -oE 'tmux.*'", "grep -Eo 'tmux.*'", "grep --only-matching 'tmux.*'", "egrep -o 'tmux.*'", "fgrep -o tmux"]) {
      denied(`echo 'x${SEND}' | ${g} | bash`)
    }
  })

  it('DENIES head -c / --bytes before a shell: it cuts a line short', () => {
    for (const h of ['head -c 7', 'head -c7', 'head -qc 7', 'head --bytes 7', 'head --bytes=7']) denied(`printf 'echo hix' | ${h} | bash`)
  })

  it('DENIES tail -c / --bytes before a shell: it cuts the start of a line', () => {
    for (const t of ['tail -c +3', 'tail -c+3', 'tail -qc +3', 'tail --bytes +3', 'tail --bytes=+3']) denied(`echo 'xxecho hi' | ${t} | bash`)
  })

  it('still ALLOWS grep, head and tail on whole lines, and sort / uniq', () => {
    for (const cmd of [
      "echo 'echo hi' | grep -v x | bash",
      "printf 'echo hi\\nls\\n' | head -n 1 | bash",
      "printf 'ls\\necho hi\\n' | tail -n 1 | bash",
      "printf 'echo b\\necho a\\n' | sort | uniq | bash",
      `echo 'x${SEND}' | grep -o 'tmux.*' | wc -l`,
    ]) expect(deny(cmd), cmd).toBe(false)
  })

  // Review round 7 (code): a long option is taken by any unambiguous prefix (GNU getopt).
  it('DENIES an abbreviated --only-matching, one row per form', () => {
    denied(`echo 'x${SEND}' | grep --o 'tmux.*' | bash`)
    denied(`echo 'x${SEND}' | grep --only 'tmux.*' | bash`)
    denied(`echo 'x${SEND}' | grep --only-match 'tmux.*' | bash`)
  })

  it('DENIES an abbreviated --bytes for head and tail, one row per form', () => {
    denied("printf 'echo hix' | head --b 7 | bash")
    denied("printf 'echo hix' | head --byte 7 | bash")
    denied("printf 'echo hix' | head --by=7 | bash")
    denied("printf 'echo hix' | head --byt=7 | bash")
    denied("echo 'xxecho hi' | tail --b +3 | bash")
    denied("echo 'xxecho hi' | tail --by=+3 | bash")
    denied("echo 'xxecho hi' | tail --byte=+3 | bash")
  })

  it('still ALLOWS other long options of grep and head, and a bare --', () => {
    for (const cmd of [
      "echo 'echo hi' | grep --count x | bash",
      "printf 'echo hi\\n' | head --lines 1 | bash",
      "echo 'echo hi' | grep -- hi | bash",
    ]) expect(deny(cmd), cmd).toBe(false)
  })
})
