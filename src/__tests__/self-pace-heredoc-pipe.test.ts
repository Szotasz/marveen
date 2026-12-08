import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, stripHeredocBodies } from '../../scripts/self-pace-gate.mjs'

// A heredoc piped into an interpreter runs its body exactly like the same heredoc
// redirected into it: `cat <<'EOF' | bash` == `bash <<'EOF'`. The redirect form was
// already denied (PR #770 review); the pipe form was read as data and let through.
const deny = (command: string): boolean => gateDecision('Bash', { command }).deny
const TMUX = 'tmux send-keys -t agent-dev hi Enter'
const PY_TMUX = "import subprocess\nsubprocess.run(['tmux', 'send-keys', '-t', 'agent-dev', 'hi', 'Enter'])"

describe('self-pace-gate: heredoc piped into an interpreter', () => {
  it('DENIES pane injection in a heredoc piped into a shell', () => {
    for (const cmd of [
      `cat <<'EOF' | bash\n${TMUX}\nEOF`,
      `cat <<EOF | sh\n${TMUX}\nEOF`,
      `cat <<'EOF' | sudo bash -s\n${TMUX}\nEOF`,
      `cat <<'EOF' |& bash\n${TMUX}\nEOF`,
      `cat <<'EOF' | bash; echo done\n${TMUX}\nEOF`,
    ]) {
      expect(deny(cmd), cmd).toBe(true)
    }
  })

  it('DENIES pane injection in a heredoc piped into python / ssh', () => {
    expect(deny(`cat <<'EOF' | python3\n${PY_TMUX}\nEOF`)).toBe(true)
    expect(deny(`cat <<'EOF' | ssh box\n${TMUX}\nEOF`)).toBe(true)
  })

  it('DENIES pane injection in a heredoc fed through xargs to a shell', () => {
    for (const cmd of [
      `cat <<'EOF' | xargs -I{} sh -c {}\n${TMUX}\nEOF`,
      `cat <<'EOF' | xargs -0 bash -c\n${TMUX}\nEOF`,
      `cat <<'EOF' | xargs -I % /bin/sh -c %\n${TMUX}\nEOF`,
      `xargs -I{} sh -c {} <<'EOF'\n${TMUX}\nEOF`,
    ]) {
      expect(deny(cmd), cmd).toBe(true)
    }
  })

  it('DENIES a scheduler call in a heredoc fed through xargs or parallel to a shell: the body is decided as code', () => {
    for (const body of ['crontab -r', 'at now + 1 minute', 'launchctl load x.plist']) {
      for (const cmd of [
        `cat <<'EOF' | xargs -I{} sh -c {}\n${body}\nEOF`,
        `cat <<'EOF' | xargs -0 bash -c\n${body}\nEOF`,
        `cat <<'EOF' | xargs -I{} env sh -c {}\n${body}\nEOF`,
        `cat <<'EOF' | xargs -I{} timeout 5 sh -c {}\n${body}\nEOF`,
        `xargs -I{} sh -c {} <<'EOF'\n${body}\nEOF`,
        `xargs -0 bash -c <<< '${body}'`,
        `cat <<'EOF' | parallel sh -c\n${body}\nEOF`,
        `cat <<'EOF' | parallel {}\n${body}\nEOF`,
        `parallel <<'EOF'\n${body}\nEOF`,
      ]) {
        expect(gateDecision('Bash', { command: cmd }), cmd).toMatchObject({ deny: true, reason: 'shell-code' })
      }
    }
  })

  it('still ALLOWS xargs without a shell, and xargs as a plain argument', () => {
    for (const cmd of [
      "cat <<'EOF' | xargs -I{} echo {}\ncrontab -r is the incident\nEOF",
      'grep -rn xargs src | head -3',
      "find src -name '*.sh' | xargs grep -l bash",
      'git ls-files | xargs wc -l',
      "cat <<'EOF' > notes.md\nuse xargs sh -c with crontab -r\nEOF",
    ]) {
      expect(deny(cmd), cmd).toBe(false)
    }
  })

  it('still ALLOWS a heredoc fed to xargs with a non-interpreter command', () => {
    expect(deny(`cat <<'EOF' | xargs echo\n${TMUX} is the incident vector\nEOF`)).toBe(false)
    expect(deny(`cat <<'EOF' | xargs -n1 printf '%s\\n'\n${TMUX} is the incident vector\nEOF`)).toBe(false)
  })

  it('DENIES a scheduler call in a heredoc piped into a shell', () => {
    expect(deny("cat <<'EOF' | bash\ncrontab -r\nEOF")).toBe(true)
    expect(deny("cat <<'EOF' | bash\nat now + 1 minute\nEOF")).toBe(true)
  })

  it('still ALLOWS a heredoc that only goes to a file or a non-interpreter', () => {
    for (const cmd of [
      `cat <<'EOF' > notes.txt\n${TMUX} is the incident vector\nEOF`,
      `cat <<'EOF' | tee notes.txt\n${TMUX} is the incident vector\nEOF`,
      `git commit -F - <<'EOF'\nfix: ${TMUX} handling | bash\nEOF`,
    ]) {
      expect(deny(cmd), cmd).toBe(false)
    }
  })

  it('stripHeredocBodies keeps a piped-into-interpreter body, blanks a piped-into-tee one', () => {
    expect(stripHeredocBodies(`cat <<'EOF' | bash\n${TMUX}\nEOF`)).toContain(TMUX)
    expect(stripHeredocBodies(`cat <<'EOF' | tee f\n${TMUX}\nEOF`)).not.toContain(TMUX)
  })
})
