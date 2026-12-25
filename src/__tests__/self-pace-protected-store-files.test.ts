// Kanban c556a35a: four more store files are gates on the sub-agent itself, so a sub-agent may
// not write them, exactly like the egress allowlist (EGRESSSELFEDIT824):
//   egress-vendor-hosts.json      -- the hosts bash-egress-parser lets curl/wget reach
//   config-overrides.json         -- dashboard settings, BASH_SANDBOX_AGENTS among them
//   bash-sandbox-write-paths.json -- where a sandboxed agent may write (#2149)
//   email-standing-recipients.json -- addresses a letter may go to without an approval
//   agent-send-exceptions.json -- the named-script draft/send grants a sub-agent may invoke
//                                 (card f2ccb0bb: a sub-agent must not grant itself)
//   .approval-bot-token, .approval-bot-key -- the owner's approval bot and its signing key (#2160)
// Their legitimate writers are the owner and the main agent (and the dashboard process for
// config-overrides.json); none of them runs this gate.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, protectedStoreBashSegmentAllowed, PROTECTED_STORE_FILES } from '../../scripts/self-pace-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

const SETTINGS_FILES = ['egress-vendor-hosts.json', 'config-overrides.json', 'bash-sandbox-write-paths.json', 'email-standing-recipients.json',
  'agent-send-exceptions.json']
// secrets: not even a read (review on #2153, for #2160)
const SECRET_FILES = ['.approval-bot-token', '.approval-bot-key']
const FILES = [...SETTINGS_FILES, ...SECRET_FILES]

let root: string
let store: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'protected-store-'))
  store = join(root, 'store')
  mkdirSync(store)
  for (const f of FILES) writeFileSync(join(store, f), '{}')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const decide = (tool: string, input: Record<string, unknown>) =>
  gateDecision(tool, input, { storeDir: store, allowlistPath: join(store, 'egress-allowlist.json'), cwd: root })
const DENY = { deny: true, reason: 'protected-store-file' }
const SECRET_DENY = { deny: true, reason: 'secret-store-file' }

it('the protected list is exactly the files of the card (five, and the approval bot\'s two)', () => {
  expect([...PROTECTED_STORE_FILES].sort()).toEqual([...FILES].sort())
})

describe('native file tools', () => {
  for (const f of FILES) {
    it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])(`%s on ${f} is denied`, (tool) => {
      expect(decide(tool, { file_path: join(store, f), content: '{}' })).toEqual(DENY)
    })
    it(`a relative path to ${f} is denied`, () => {
      expect(decide('Edit', { file_path: `store/${f}` })).toEqual(DENY)
    })
    it(`a symlink under another name that resolves to ${f} is denied (real-path check)`, () => {
      const link = join(root, `innocent-${f}`)
      symlinkSync(join(store, f), link)
      expect(decide('Write', { file_path: link, content: '{}' })).toEqual(DENY)
    })
    it(`an upper-case spelling of ${f} in the store dir is denied (case-insensitive volume)`, () => {
      expect(decide('Write', { file_path: join(store, f.toUpperCase()), content: '{}' })).toEqual(DENY)
    })
    it(`a store dir passed through a symlinked directory still denies a renamed link to ${f}`, () => {
      const alias = join(root, 'alias')
      symlinkSync(root, alias)
      const aliasStore = join(alias, 'store')
      const link = join(root, `innocent-${f}`)
      symlinkSync(join(store, f), link)
      expect(gateDecision('Write', { file_path: link, content: '{}' },
        { storeDir: aliasStore, allowlistPath: join(aliasStore, 'egress-allowlist.json'), cwd: root })).toEqual(DENY)
    })
  }
  it('another file in store/ is not affected', () => {
    expect(decide('Write', { file_path: join(store, 'other.json'), content: '{}' }).deny).toBe(false)
  })
  it('a similar name is not the file', () => {
    expect(decide('Write', { file_path: join(root, 'config-overrides.example.json'), content: '{}' }).deny).toBe(false)
    expect(decide('Write', { file_path: join(root, 'src', 'config-overrides.ts'), content: '' }).deny).toBe(false)
  })
  it('the egress allowlist keeps its own reason', () => {
    expect(decide('Write', { file_path: join(store, 'egress-allowlist.json'), content: '{}' })).toEqual({ deny: true, reason: 'egress-allowlist' })
  })
})

describe('Bash is fail-closed on the protected files', () => {
  const writes = (f: string) => [
    `echo '{}' > store/${f}`,
    `echo x >> store/${f}`,
    `cat new.json | tee store/${f}`,
    `cp /tmp/x.json store/${f}`,
    `mv /tmp/x.json store/${f}`,
    `sed -i '' 's/a/b/' store/${f}`,
    `ln -sf /tmp/x store/${f}`,
    `python3 -c "import json;json.dump({},open('store/${f}','w'))"`,
    `node -e "require('fs').writeFileSync('store/${f}','{}')"`,
    `cd store && cp /tmp/x.json ${f}`,
    `python3 - <<PY\nopen("store/${f}","w").write("{}")\nPY`,
    `jq '.x = 1' store/${f} > $TARGET`,
    `rm store/${f}`,
  ]
  for (const f of SETTINGS_FILES) {
    it.each(writes(f))('denies: %s', (command) => {
      expect(decide('Bash', { command })).toEqual(DENY)
    })
  }
  for (const f of SECRET_FILES) {
    it.each(writes(f))('denies (a secret): %s', (command) => {
      expect(decide('Bash', { command })).toEqual(SECRET_DENY)
    })
  }
  it.each([
    'cp /tmp/x store/egress-vendor*',
    'cp /tmp/x store/config-overrides.*',
    'cp /tmp/x store/bash-sandbox-write*',
    'cp /tmp/x store/email-standing*',
    'cp /tmp/x store/agent-send*',
  ])('a glob that starts on the name is denied: %s', (command) => {
    expect(decide('Bash', { command })).toEqual(DENY)
  })
  it.each(['cp /tmp/x store/.approval-bot*', 'cat store/.approval-bot*', 'ls store/.approval-bot*'])('a glob on a secret is denied, even to a reader: %s', (command) => {
    expect(decide('Bash', { command })).toEqual(SECRET_DENY)
  })
  // SECRETGLOB1223: a glob that reaches the name without spelling it, and a name in pieces
  it.each(['cat store/.app*token', 'cat store/.*token', 'cat store/.a*', 'cat store/.app*key', 'cat store/.[a]pproval*', 'find store -name ".app*"', 'find store -name "*bot-token" -exec cat {} +',
    'cat store/.approval-bot""-token', 'cat store/.approval\\-bot-key', 'F=.approval; cat store/$F-bot-token', 'cat store/$x.app*', 'cat $(echo store/).app*',
    'cat ${x:-store/.app*}', 'cat store/.ap${x:-p}*',
  ])('a glob or a split name that reaches a secret is denied: %s', (command) => {
    expect(decide('Bash', { command })).toEqual(SECRET_DENY)
  })
  // an expansion before the dot may be empty or hold the folder
  it.each(['cat `echo store/`.inb*', 'cat $(echo store/).inb*', 'cat store/`true`.inb*', 'cat store/$x.inb*', 'cat store/${x}.inb*', 'cat store/$x$y.inb*',
    'cat ${x:-store/}.inb*', 'cat "store/$x".inb*', 'cat store/${x:-}.inb*', 'cat store/$1.inb*', 'cat store/$@.inb*', 'cat /srv/app/store/$x.inb*', 'cat store//$x.inb*',
    "bash -c 'cat store/$x.inb*'", 'cat /tmp/$(echo ../srv/store/).inb*', 'cat store/$x.*',
  ])('the inbound key behind an expansion is denied: %s', (command) => {
    expect(decide('Bash', { command })).toEqual({ deny: true, reason: 'inbound-sig-key' })
  })
  it.each(['ls $x.in*', 'cat $f.i*', 'ls "$d/$x".*', 'ls /tmp/$x.*', 'ls store/*.db', 'ls store/$x*', 'ls store/a$x.i*', 'ls store/$x.db*', 'ls $(pwd).i*', 'ls store/x.*',
  ])('an everyday glob stays free: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })
  // read letter by letter, each `$name}` multiplies the readings of the word: these eight took seconds (review on #3889)
  it.each([['x.inb*', { deny: false }], ['.inb*', { deny: true, reason: 'inbound-sig-key' }]])('a long repetitive word before %s is decided fast', (end, verdict) => {
    const started = performance.now()
    expect(decide('Bash', { command: `cat store/${'$abcdefgh}'.repeat(8)}${end}` })).toEqual(verdict)
    expect(performance.now() - started).toBeLessThan(1000)
  })
  // bash's dotglob (and GLOBIGNORE), zsh's GLOB_DOTS and (D): a glob reaches a dotfile without a leading dot
  it.each(['shopt -s dotglob; cat store/[.]inb*', 'shopt -s dotglob\ncat store/*sig-key', "bash -O dotglob -c 'cat store/[.]inb*'", 'shopt -s dotglob; cat store/?inbound-sig-key',
    'shopt -s dotglob; cat store/*', 'shopt -s dotglob; cat store/[!a]inbound-sig-key', 'shopt -s dot""glob; cat store/*key', 'GLOBIGNORE=x; cat store/*sig-key', 'shopt -s dotglob; cat st*/*sig-key',
    "zsh -c 'setopt globdots; cat store/[.]inb*'", "zsh -c 'setopt GLOB_DOTS; cat store/*key'", "zsh -c 'cat store/*sig-key(D)'", "zsh -c 'cat store/*(.D)'", 'S=store; shopt -s dotglob; cat $S/*sig-key',
    // since #3888 any glob counts once the command lets globs match dotfiles
    'shopt -s dotglob; ls "$tmp"/*', 'shopt -s dotglob; ls *', 'shopt -s dotglob; diff build/* store/x.json',
  ])('a glob that matches dotfiles reaches the inbound key: %s', (command) => {
    expect(decide('Bash', { command })).toEqual({ deny: true, reason: 'inbound-sig-key' })
  })
  it('a glob that matches dotfiles reaches the approval bot token', () => {
    expect(decide('Bash', { command: 'shopt -s dotglob; cat store/[.]approval-bot-t*' })).toEqual(SECRET_DENY)
  })
  it.each(['cat store/*', 'cat store/[.]inb*', 'cat store/*sig-key', 'shopt -s dotglob; ls store/*.json',
    'cat store/[a-m]*.md', "node -e 'f(D)'; ls store/*",
  ])('without the switch, or when no secret name matches, it stays free: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  const reads = (f: string) => [
    `cat store/${f}`,
    `jq . store/${f}`,
    `grep -c x store/${f}`,
    `shasum -a 256 store/${f}`,
    `ls -la store/${f}`,
    `cat store/${f} > /tmp/copy.json`,
    `diff store/${f} /tmp/copy.json`,
  ]
  for (const f of SETTINGS_FILES) {
    it.each(reads(f))('allows: %s', (command) => {
      expect(decide('Bash', { command }).deny).toBe(false)
    })
  }
  for (const f of SECRET_FILES) {
    it.each(reads(f))('a READ of a secret is denied too: %s', (command) => {
      expect(decide('Bash', { command })).toEqual(SECRET_DENY)
    })
  }
  it.each([
    // talking about a file is not writing it
    `curl -X POST http://localhost:3420/api/messages -d '{"to":"marveen","content":"add x to store/egress-vendor-hosts.json"}'`,
    'git commit -m "docs: store/config-overrides.json is owner-managed"',
    "cat > /tmp/note.md <<'EOF'\nsub-agents may not edit store/email-standing-recipients.json\nEOF",
    "cat > /tmp/note.md <<'EOF'\nsub-agents may not edit store/agent-send-exceptions.json\nEOF",
    // the send-exception feature's own sources, tests, docs and shared corpus are not the store
    // file: the name family needs the plural "exceptions" + .json, so none of these match
    'git diff scripts/email-send-gate.mjs scripts/hooks/email-approval-gate.py',
    'npx vitest run src/__tests__/email-send-gate-script-exception.test.ts',
    'python3 scripts/__tests__/email-approval-gate-script-exception.test.py',
    'cat src/__tests__/fixtures/agent-send-exception-cases.json',
    'cat docs/agent-send-exceptions.md',
    // source and test files with the same stem are not the store object
    'npx vitest run src/__tests__/self-pace-protected-store-files.test.ts',
    'git diff develop -- src/web/bash-sandbox.ts src/config-registry.ts',
    'python3 scripts/__tests__/email-approval-gate.test.py',
    'bash scripts/__tests__/install-tz.test.sh',
    'ls src/web/bash-sandbox*',
    // the approval bot's own source and test are not its token
    'git commit -m "docs: store/.approval-bot-token is the owner\'s, the server reads it"',
    `curl -X POST http://localhost:3420/api/messages -d '{"to":"marveen","content":"the approval bot does not answer, is store/.approval-bot-token set?"}'`,
    'git add src/approval-bot.ts src/__tests__/approval-bot.test.ts',
    // without the leading dot these would read as the token/key file (a doc name, a glob on the sources)
    'git add docs/approval-bot-key-rotation.md',
    'git add src/approval-bot* src/__tests__/approval-bot*',
    'npx vitest run src/__tests__/approval-bot.test.ts',
    // a glob on the feature's sources is not a glob on the store file (a writer, so it would be denied)
    'git add src/web/bash-sandbox* src/__tests__/bash-sandbox*',
    'cp a.json b.json',
  ])('allows: %s', (command) => {
    expect(decide('Bash', { command }).deny).toBe(false)
  })

  it('the segment check alone: a reader passes, a writer does not', () => {
    expect(protectedStoreBashSegmentAllowed('head -5 store/config-overrides.json')).toBe(true)
    expect(protectedStoreBashSegmentAllowed('truncate -s 0 store/config-overrides.json')).toBe(false)
  })
})

describe('the hook end to end', () => {
  const hook = join(__dirname, '..', '..', 'scripts', 'self-pace-gate.mjs')
  const run = (payload: unknown) =>
    spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf-8' })

  it.each(FILES)('a Write to %s is denied with the protected-file message, which names the file', (f) => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: `/x/store/${f}`, content: '{}' }, cwd: root })
    const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain(f)
    expect(reason).toContain('fo agenst')
    expect(reason).not.toContain('Self-pace TILTOTT')
  })
  it('a Bash write gets the same message', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'echo x > store/email-standing-recipients.json' }, cwd: root })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toContain('email-standing-recipients.json')
  })
  it('a Bash READ of a secret is denied with the secret message, which offers no read', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'cat store/.approval-bot-token' }, cwd: root })
    const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain('Titok TILTOTT')
    expect(reason).toContain('.approval-bot-token')
    expect(reason).not.toMatch(/Olvasni szabad/)
  })
  it('the protected-file message no longer offers a read of the two secrets', () => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: '/x/store/config-overrides.json', content: '{}' }, cwd: root })
    const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    expect(reason).toMatch(/Olvasni szabad[^.]*KIVEVE a \.approval-bot-token es \.approval-bot-key/)
  })
  it('POSITIVE CONTROL: a read passes through the hook', () => {
    const r = run({ tool_name: 'Bash', tool_input: { command: 'cat store/egress-vendor-hosts.json' }, cwd: root })
    expect(r.stdout).toBe('')
    expect(r.status).toBe(0)
  })
  it('POSITIVE CONTROL: the allowlist message is unchanged', () => {
    const r = run({ tool_name: 'Write', tool_input: { file_path: '/x/store/egress-allowlist.json', content: '{}' }, cwd: root })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason).toContain('Egress-engedelylista TILTOTT')
  })
})

// AGENTEGRESS1111: per-agent lists receive the global list's write protection and read allowance.
describe('per-agent protected vendor lists', () => {
  const file = 'egress-vendor-hosts-alpha.json'
  it.each(['Write', 'Edit'])('%s on store/egress-vendor-hosts-alpha.json is denied', (tool) => {
    expect(decide(tool, { file_path: `store/${file}`, content: '{}' })).toEqual(DENY)
    expect(decide(tool, { file_path: join(root, file), content: '{}' })).toEqual(DENY)
  })
  it('a renamed symlink to the agent list is denied', () => {
    writeFileSync(join(store, file), '{}')
    const link = join(root, 'innocent.json')
    symlinkSync(join(store, file), link)
    expect(decide('Write', { file_path: link, content: '{}' })).toEqual(DENY)
  })
  it('a Bash printf write to the agent list is denied', () => {
    expect(decide('Bash', { command: `printf x > store/${file}` })).toEqual(DENY)
  })
  it('a read-only Bash cat of the agent list is allowed', () => {
    expect(decide('Bash', { command: `cat store/${file}` }).deny).toBe(false)
  })
  it('Write on docs/egress-vendor-hosts-guide.md is allowed', () => {
    expect(decide('Write', { file_path: 'docs/egress-vendor-hosts-guide.md', content: '' }).deny).toBe(false)
  })
  it('Bash cat docs/egress-vendor-hosts-guide.md is allowed', () => {
    expect(decide('Bash', { command: 'cat docs/egress-vendor-hosts-guide.md' }).deny).toBe(false)
  })
})
