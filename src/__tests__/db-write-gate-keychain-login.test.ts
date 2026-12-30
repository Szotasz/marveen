// KEYCHAINCREDWRITE1201 (Dani, the macOS pair of SHAREDCREDWRITE1201): a sub-agent or a worker may not add, update or
// delete the Claude login's Keychain item ("Claude Code-credentials", and a config dir's "-<hash>" item), nor change who
// may read it; the main agent stays free. ONLY the pure decision runs here: no `security` process is started and no
// Keychain is read (the 2026-12-01 morning case), the commands are text.
import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, keychainLoginWrite } from '../../scripts/hooks/db-write-gate.mjs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = join(tmpdir(), 'keychain-login-gate-root')
const agent = join(root, 'agents', 'samu')
const SUB = { deny: true, reason: 'subagent-keychain' }
const asSub = (command: string) => gateDecision('Bash', { command }, { cwd: agent, root, subAgent: true, projectDir: agent, configDir: null })
const asMain = (command: string) => gateDecision('Bash', { command }, { cwd: root, root, subAgent: false, projectDir: root, configDir: null })

const LOGIN_WRITES = [
  'security add-generic-password -U -s "Claude Code-credentials" -a me -w x',
  "security add-generic-password -U -s 'Claude Code-credentials' -a me -w x",
  'security add-generic-password -U -s Claude\\ Code-credentials -a me -w x',
  'security delete-generic-password -s "Claude Code-credentials"',
  'security delete-generic-password -s "Claude Code-credentials-1a2b3c4d" -a me',
  'security delete-generic-password -s "claude code-credentials"',
  'security delete-generic-password -s"Claude Code-credentials"',
  'security set-generic-password-partition-list -s "Claude Code-credentials" -S apple-tool: -k pw',
  '/usr/bin/security delete-generic-password -s "Claude Code-credentials"',
  'xcrun security delete-generic-password -s "Claude Code-credentials"',
  'env FOO=1 security delete-generic-password -s "Claude Code-credentials"',
  'sudo security delete-generic-password -s "Claude Code-credentials"',
  'true && security delete-generic-password -s "Claude Code-credentials"',
  'bash -c \'security delete-generic-password -s "Claude Code-credentials"\'',
  // no service: a delete matches the first item of the account
  'security delete-generic-password -a me',
  // a service the gate cannot read
  'S="Claude Code-credentials"; security delete-generic-password -s "$S"',
  'security delete-generic-password -s "$(echo Claude Code-credentials)"',
  // a second -s naming the login
  'security add-generic-password -s other -s "Claude Code-credentials" -a me -w x',
  // a heredoc or here-string a shell runs is code (judged by decide())
  'bash <<EOF\nsecurity delete-generic-password -s "Claude Code-credentials"\nEOF',
  'sh -s <<<"security delete-generic-password -s \\"Claude Code-credentials\\""',
  // a segment the word parser cannot split (a brace word): the rough words still read the service
  'security delete-generic-password -s "Claude Code-credentials" -l {a,b}',
  // the same shapes on the login: a redirect tail and a retry loop
  'security delete-generic-password -s "Claude Code-credentials" >/dev/null 2>&1',
  'while security delete-generic-password -s "Claude Code-credentials" 2>&1; do :; done',
  // commands from stdin the gate cannot read: a file, a variable, the login named in a literal feed, a tty
  'security -i < /tmp/cmds',
  'printf "x %s" "$P" | security -i',
  'printf "delete-generic-password -s \\"Claude Code-credentials\\"" | security -i',
  'cat /tmp/cmds | security -i',
  'security -p prompt',
]
const FREE = [
  'security find-generic-password -s "Claude Code-credentials" -a me',
  'security find-generic-password -s "Claude Code-credentials" -w',
  'security add-generic-password -U -s "my-build-signing" -a me -w x',
  'security delete-generic-password -s "my-build-signing" -a me',
  // a glued -sSERVICE is read as the service, not as a missing one
  'security delete-generic-password -smy-build-signing -a me',
  // the fleet's own shapes (replay, 2026-12-01): a spaced service with a redirect tail, a retry loop, a literal printf feed
  'security delete-generic-password -s "marveen-bridge-installer Safe Storage" >/dev/null 2>&1',
  'n=0; while security delete-generic-password -s "marveen-bridge-installer Safe Storage" >/dev/null 2>&1; do n=$((n+1)); done',
  'printf "set-generic-password-partition-list -S apple: -s \\"marveen-bridge-installer Safe Storage\\"\\n" | security -i >/dev/null',
  // a heredoc written to a file is data, not a command
  "cat > /tmp/notes.txt <<'EOF'\nsecurity -i\nsecurity delete-generic-password -a me\nEOF",
  'security find-identity -v -p codesigning',
  'security show-keychain-info ~/Library/Keychains/build.keychain-db',
  'security list-keychains',
  'echo security delete-generic-password -s "Claude Code-credentials"',
  'grep -n "delete-generic-password" docs/x.md',
]

describe('the Claude login Keychain item (KEYCHAINCREDWRITE1201)', () => {
  it('a sub-agent (and a worker, judged as one): every write form on the login is denied', () => {
    for (const c of LOGIN_WRITES) expect(asSub(c), c).toEqual(SUB)
  })
  it('a sub-agent: reads, other services and text that only names the verb pass', () => {
    for (const c of FREE) expect(asSub(c).deny, c).toBe(false)
  })
  it('control: the main agent is free', () => {
    for (const c of LOGIN_WRITES.slice(0, 5)) expect(asMain(c).deny, c).toBe(false)
  })
  it('the predicate itself: a plain read and an unrelated command are no write', () => {
    expect(keychainLoginWrite('security find-generic-password -s "Claude Code-credentials"')).toBe(false)
    expect(keychainLoginWrite('ls -la')).toBe(false)
  })
})
