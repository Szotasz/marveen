// DEVTCPEGRESS1214: bash's own network redirections. `exec 3<>/dev/tcp/HOST/PORT`, `cat </dev/tcp/HOST/PORT` and
// `echo x >/dev/tcp/HOST/PORT` open a TCP (or, with /dev/udp, a UDP) connection with no curl, no wget and no
// interpreter in the command, so the bash-egress-parser hook passed them while it denied a curl to the same host.
// The gate's EGRESSDEVNET1202 rule (netRedirectHosts) judges such a target like a curl destination; these tests pin
// it together with the DEVTCPEGRESS1214 additions: a loopback DevTools port of an agent browser is not local (as for
// curl), and a fully computed target denies when the command names /dev/tcp or /dev/udp anywhere (a mention needs no
// trailing slash). A third addition, the internal-error path denying such a command as it denies curl, has no test
// here: no input reaches that path (the curl branch of it is untested for the same reason). They also pin `\\>`: an
// escaped backslash followed by a real redirection opens the socket, so it must deny (an earlier local version of
// this fix let it through).
//
// Negative control: DEVTCP_GATE_UNDER_TEST points this file at another copy of the gate (the file without the three
// additions). On that copy some deny cases fail and the allow cases still pass; on the fixed gate everything passes.
import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// AGENTEGRESS1111: spawned hooks must not inherit the running agent's vendor exceptions.
delete process.env.BASH_EGRESS_AGENT_VENDOR_HOSTS

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOOK = process.env.DEVTCP_GATE_UNDER_TEST || join(ROOT, 'scripts', 'hooks', 'bash-egress-parser.mjs')
const { classify, parseVendorHosts } = await import(pathToFileURL(HOOK).href)

// A test run must never append to the repo's real block log.
const TEST_LOG_DIR = mkdtempSync(join(tmpdir(), 'bash-egress-devtcp-'))
process.env.BASH_EGRESS_BLOCK_LOG = join(TEST_LOG_DIR, 'blocks.jsonl')
afterAll(() => { rmSync(TEST_LOG_DIR, { recursive: true, force: true }) })

const NONE = new Set<string>()
const verdict = (cmd: string, vendor: Set<string> = NONE) => {
  const r = classify(cmd, 0, vendor)
  return { cmd, deny: r.deny, hosts: r.hosts }
}

// Every shape the fix names, each to an external host. The second element is the host the deny must name.
const DENY: Array<[string, string]> = [
  // the measured case, with the example host
  [`bash -c 'exec 3<>/dev/tcp/example.com/4190 && head -c 300 <&3'`, 'example.com'],
  // the three redirection forms
  ['exec 3<>/dev/tcp/example.com/80', 'example.com'],
  ['cat </dev/tcp/example.com/80', 'example.com'],
  ['echo x >/dev/tcp/example.com/80', 'example.com'],
  ['echo x >>/dev/tcp/example.com/80', 'example.com'],
  ['cat < /dev/tcp/example.com/80', 'example.com'],
  ['echo x > /dev/udp/example.com/53', 'example.com'],
  ['exec {fd}<>/dev/tcp/example.com/80', 'example.com'],
  ['echo x &>/dev/tcp/example.com/80', 'example.com'],
  ['echo x >&/dev/tcp/example.com/80', 'example.com'],
  ['echo x >|/dev/tcp/example.com/80', 'example.com'],
  ['echo hi>/dev/tcp/example.com/80', 'example.com'],
  // a redirection with no command word at all still opens the connection
  ['</dev/tcp/example.com/80', 'example.com'],
  ['true; exec 3<>/dev/tcp/example.com/80; cat <&3', 'example.com'],
  ['while read l; do echo "$l"; done </dev/tcp/example.com/80', 'example.com'],
  // inside bash -c / sh -c / eval, in single and double quotes
  [`sh -c "exec 3<>/dev/tcp/example.com/80; cat <&3"`, 'example.com'],
  [`bash -c "cat </dev/tcp/example.com/80"`, 'example.com'],
  [`sh -c 'echo x >/dev/udp/example.com/53'`, 'example.com'],
  [`eval 'exec 3<>/dev/tcp/example.com/80'`, 'example.com'],
  [`bash -c "bash -c 'exec 3<>/dev/tcp/example.com/80'"`, 'example.com'],
  // a quoted target is still the target
  [`cat < '/dev/tcp/example.com/80'`, 'example.com'],
  [`exec 3<>"/dev/tcp/example.com/80"`, 'example.com'],
  // spellings bash 5.2 does not open a socket for (measured): read as the network path anyway, fail closed
  ['exec 3<>/dev//tcp/example.com/80', 'example.com'],
  ['exec 3<>/dev/./tcp/example.com/80', 'example.com'],
  // mixed-case host, IP addresses
  ['exec 3<>/dev/tcp/Example.COM/80', 'example.com'],
  [`bash -c 'exec 3<>/dev/tcp/EXAMPLE.com/4190'`, 'example.com'],
  ['exec 3<>/dev/tcp/203.0.113.9/80', '203.0.113.9'],
  ['exec 3<>/dev/tcp/2001:db8::1/80', '2001:db8::1'],
  // `\\` is a literal backslash, the `>` after it a real redirection: bash opens the socket (measured)
  ['echo \\\\>/dev/tcp/example.com/80', 'example.com'],
  // an escaped `\>` is a literal character, but the gate does not tell the two apart: it denies (the safe side)
  ['echo \\>/dev/tcp/example.com/80', 'example.com'],
  // a private-looking spelling that is not the canonical private address (as for curl)
  ['exec 3<>/dev/tcp/0x0a.0.0.1/80', '0x0a.0.0.1'],
  ['exec 3<>/dev/tcp/192.168.1.1.example.com/80', '192.168.1.1.example.com'],
  // a loopback DevTools port of an agent browser is not local (CDPSUTI1126), as for curl
  ['exec 3<>/dev/tcp/127.0.0.1/9400', '127.0.0.1:9400'],
  // host or path built from this command's own variables, substitutions, heredocs, functions, loops
  ['H=example.com; exec 3<>/dev/tcp/$H/80', 'example.com'],
  ['F=/dev/tcp/example.com/80; cat <$F', 'example.com'],
  ['cat <<EOF\n$(cat </dev/tcp/example.com/80)\nEOF', 'example.com'],
  ['echo "$(cat </dev/tcp/example.com/80)"', 'example.com'],
  [`bash <<'SH'\nexec 3<>/dev/tcp/example.com/80\nSH`, 'example.com'],
  [`bash <<< 'exec 3<>/dev/tcp/example.com/80'`, 'example.com'],
  ['f() { exec 3<>/dev/tcp/example.com/80; }; f', 'example.com'],
  ['for h in localhost example.com; do exec 3<>/dev/tcp/$h/80; done', 'example.com'],
  // a positional parameter of `bash -c` is substituted from the call's own arguments, as for curl
  [`bash -c 'exec 3<>/dev/tcp/$1/80' _ example.com`, 'example.com'],
]

// A host or path bash computes at run time cannot be read: it denies (fail closed), as `curl "$U"` does.
const UNRESOLVED = [
  'exec 3<>/dev/tcp/$H/$P',
  'exec 3<>"/dev/tcp/${H}/443"',
  'exec 3<>/dev/tcp/$(cat host.txt)/80',
  'exec 3<>/dev/$KIND/example.com/80',
  'F=$(printf /dev/tcp/%s/80 example.com); exec 3<>$F',
  // the mention needs no trailing slash: the prefix itself is computed here
  'D=$(echo /dev/tcp); exec 3<>$D/example.com/80',
  'D=$(echo /dev/tcp); exec 3<>"$D/example.com/80"',
]

// The local and private-network targets, and text that only MENTIONS a network path, pass.
const ALLOW = [
  'exec 3<>/dev/tcp/localhost/3420',
  'exec 3<>/dev/tcp/LocalHost/3420',
  'exec 3<>/dev/tcp/127.0.0.1/3420',
  `bash -c 'exec 3<>/dev/tcp/127.0.0.1/3420 && head -c 300 <&3'`,
  'exec 3<>/dev/tcp/::1/3420',
  'exec 3<>/dev/tcp/192.168.1.5/80',
  'cat </dev/tcp/192.168.31.100/8096',
  'echo x >/dev/udp/192.168.1.255/9',
  'exec 3<>/dev/tcp/10.0.0.5/22',
  'exec 3<>/dev/tcp/nas.local/5000',
  // a port in a variable on a local host is unread, like `curl http://localhost:$P` (the dashboard's form)
  'exec 3<>/dev/tcp/localhost/$P',
  'for h in localhost 127.0.0.1; do exec 3<>/dev/tcp/$h/3420; done',
  // ordinary redirections are untouched
  'ls 2>/dev/null >/tmp/out.txt',
  'cmd >"$OUT" 2>&1',
  'sort <in.txt >>out.txt',
  // a mention is not a redirection: quoted text, an argument, a heredoc written to a file, a comment
  `echo 'exec 3<>/dev/tcp/example.com/80'`,
  `echo ">/dev/tcp/example.com/80"`,
  'grep -rn /dev/tcp scripts/hooks',
  'cat /dev/tcp/example.com/80',
  `cat > probe.sh <<'EOF'\nexec 3<>/dev/tcp/example.com/80\nEOF`,
  'true # exec 3<>/dev/tcp/example.com/80',
  'cat <<< /dev/tcp/example.com/80',
  // a heredoc DELIMITER that looks like the path is a word, not a file
  `cat <<'/dev/tcp/example.com/80'\nbody\n/dev/tcp/example.com/80`,
]

describe('/dev/tcp and /dev/udp redirections to an external host deny (DEVTCPEGRESS1214)', () => {
  it('denies every redirection form, naming the host', () => {
    for (const [cmd, host] of DENY) expect(verdict(cmd)).toEqual({ cmd, deny: true, hosts: [host] })
  })
  it('denies a host or path computed at run time (fail closed)', () => {
    for (const cmd of UNRESOLVED) {
      const v = verdict(cmd)
      expect({ cmd, deny: v.deny, unresolved: v.hosts.every((h: string) => /^<computed (?:host|network path)>$/.test(h)) && v.hosts.length > 0 })
        .toEqual({ cmd, deny: true, unresolved: true })
    }
  })
  it('a command the hook cannot parse denies when it names /dev/tcp or /dev/udp, as one naming curl does', () => {
    // A heredoc announced without a body: bash warns and runs the command, the masker gives up.
    expect(verdict('exec 3<>/dev/tcp/example.com/80; cat <<EOF')).toEqual({
      cmd: 'exec 3<>/dev/tcp/example.com/80; cat <<EOF', deny: true, hosts: ['<unparseable command>'],
    })
    expect(verdict('echo x >/dev/udp/example.com/53; cat <<EOF').deny).toBe(true)
    expect(verdict('ls >/tmp/out; cat <<EOF').deny).toBe(false)
  })
  it('a fully computed target next to a mention of /dev/tcp denies; the same target without one passes', () => {
    // The cost of failing closed on `3<>$F`, pinned: a command that only greps for the path and writes to a
    // variable file is denied too. Without a mention a variable target is an ordinary file.
    expect(verdict('grep -rn /dev/tcp src >"$OUT"').deny).toBe(true)
    expect(verdict('grep -rn TODO src >"$OUT"').deny).toBe(false)
  })
})

describe('local and private-network targets pass, as for curl', () => {
  it('lets loopback and private-network targets and mere mentions through', () => {
    for (const cmd of ALLOW) expect(verdict(cmd)).toEqual({ cmd, deny: false, hosts: [] })
  })
  it('matches the curl verdict for the same host', () => {
    const pairs: Array<[string, string]> = [
      ['curl -s http://localhost:3420/api/health', 'exec 3<>/dev/tcp/localhost/3420'],
      ['curl -s http://127.0.0.1:3420/api/health', 'exec 3<>/dev/tcp/127.0.0.1/3420'],
      ['curl -s http://192.168.1.5/', 'exec 3<>/dev/tcp/192.168.1.5/80'],
      ['curl -s http://example.com/', 'exec 3<>/dev/tcp/example.com/80'],
      ['curl -s http://203.0.113.9/', 'exec 3<>/dev/tcp/203.0.113.9/80'],
      ['curl -s http://127.0.0.1:9400/json', 'exec 3<>/dev/tcp/127.0.0.1/9400'],
    ]
    for (const [curl, dev] of pairs) expect({ dev, deny: verdict(dev).deny }).toEqual({ dev, deny: verdict(curl).deny })
  })
  it('a private target does not launder an external one in the same command', () => {
    expect(verdict('exec 3<>/dev/tcp/127.0.0.1/3420; exec 4<>/dev/tcp/example.com/80')).toEqual({
      cmd: 'exec 3<>/dev/tcp/127.0.0.1/3420; exec 4<>/dev/tcp/example.com/80', deny: true, hosts: ['example.com'],
    })
  })
})

describe('the vendor-API host list applies as for curl', () => {
  const V = parseVendorHosts({ hosts: ['api.elevenlabs.io'] })
  it('a listed host passes, and is denied without the list', () => {
    expect(verdict('curl -s https://api.elevenlabs.io/v1/voices', V).deny).toBe(false)
    expect(verdict('exec 3<>/dev/tcp/api.elevenlabs.io/443', V).deny).toBe(false)
    expect(verdict(`bash -c 'exec 3<>/dev/tcp/API.ElevenLabs.io/443'`, V).deny).toBe(false)
    expect(verdict('exec 3<>/dev/tcp/api.elevenlabs.io/443').deny).toBe(true)
  })
  it('look-alikes and a second destination stay denied', () => {
    expect(verdict('exec 3<>/dev/tcp/api.elevenlabs.io.example.com/443', V).hosts).toEqual(['api.elevenlabs.io.example.com'])
    expect(verdict('exec 3<>/dev/tcp/x.api.elevenlabs.io/443', V).deny).toBe(true)
    expect(verdict('exec 3<>/dev/tcp/api.elevenlabs.io/443; cat </dev/tcp/example.com/80', V).hosts).toEqual(['example.com'])
  })
})

describe('the hook process', () => {
  const run = (command: string, vendorFile: string) => spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf-8',
    env: { ...process.env, BASH_EGRESS_BLOCK_LOG: join(TEST_LOG_DIR, 'hook-blocks.jsonl'), BASH_EGRESS_VENDOR_HOSTS: vendorFile },
  })
  const reason = (stdout: string) => JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason as string
  it('denies the measured shape with the same decision and message as a curl to the same host', () => {
    const none = join(TEST_LOG_DIR, 'no-such-vendor-hosts.json')
    const dev = run(`bash -c 'exec 3<>/dev/tcp/example.com/4190 && head -c 300 <&3'`, none)
    const curl = run('curl -s https://example.com:4190/', none)
    expect(dev.status).toBe(0)
    const out = JSON.parse(dev.stdout)
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse')
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(reason(dev.stdout)).toContain('Kulso halozati hivas Bash-bol TILTVA (egress hard-gate)')
    expect(reason(dev.stdout)).toBe(reason(curl.stdout))
  })
  it('stays silent on a localhost and a LAN target', () => {
    const none = join(TEST_LOG_DIR, 'no-such-vendor-hosts.json')
    expect(run('exec 3<>/dev/tcp/127.0.0.1/3420', none).stdout).toBe('')
    expect(run(`bash -c 'cat </dev/tcp/192.168.31.100/8096'`, none).stdout).toBe('')
  })
  it('reads the vendor list file the curl rule reads', () => {
    const vf = join(TEST_LOG_DIR, 'vendor-hosts.json')
    writeFileSync(vf, JSON.stringify({ hosts: ['api.elevenlabs.io'] }))
    expect(run('curl -s https://api.elevenlabs.io/v1/voices', vf).stdout).toBe('')
    expect(run('exec 3<>/dev/tcp/api.elevenlabs.io/443', vf).stdout).toBe('')
    expect(run('exec 3<>/dev/tcp/example.com/443', vf).stdout).toContain('"permissionDecision":"deny"')
  })
})
