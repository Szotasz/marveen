import { describe, expect, it } from 'vitest'
import { loadProfileTemplate, resolveProfilePlaceholders } from '../web/profiles.js'
import { PROJECT_ROOT } from '../config.js'

// RESEARCHERPERM1003: the researcher reads web content and runs under --dangerously-skip-permissions
// (owner decision, see profile-rule-syntax.test.ts), so only the deny list and the hooks limit it.
// The store/ secrets are named one by one: the whole store/ cannot be denied, because the
// researcher agents read store/claudeclaw.db, store/scheduled-runs and store/autonomy-config.json
// in their daily work. These are rules on the command text, not an OS boundary; the OS boundary is
// the Bash sandbox (the owner's switch). The live measurement is on the card.

const ctx = { HOME: '/Users/testuser', AGENT_DIR: '/Users/testuser/ClaudeClaw/agents/tester' }
const p = loadProfileTemplate('researcher')

// Claude Code Bash rules match the whole command, `*` as any run of characters.
const bashDeny = p.filesystem.deny
  .filter(r => r.startsWith('Bash('))
  .map(r => new RegExp('^' + r.slice(5, -1).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 's'))
const bashDenied = (cmd: string) => bashDeny.some(re => re.test(cmd))

describe('researcher profile: store/ secrets (RESEARCHERPERM1003)', () => {
  it('is the researcher template, not the default fallback', () => {
    expect(p.id).toBe('researcher')
  })

  const SECRETS = [
    '.claude-oauth-token', '.claude-oauth-token.bak.rotation.20261215T101529Z', '.dashboard-token',
    '.inbound-sig-key', '.vault-key.migrated', 'vault.json', 'agent-package-credential.json',
    '.launch-secrets/x', 'plan-token-launch/x', 'agent-tokens/fo-token', 'oauth-backup-20260813/claude-oauth-token.old',
    '.channels-pane-auth', 'backups/vault-key-rescue-20260822/vault.json', 'internal/connectors-hu-secrets.txt',
    'rollback/mainslack1006/env.bak', 'security-forensics/tmux-sendkeys.log',
    'backups/claudeclaw-pre-dbsize-20261202-220745.db', 'internal/x',
  ]

  for (const f of SECRETS) {
    it(`denies store/${f} to Bash, by relative and absolute path and inside $(...)`, () => {
      expect(bashDenied(`cat store/${f}`)).toBe(true)
      expect(bashDenied(`head -1 ${PROJECT_ROOT}/store/${f}`)).toBe(true)
      expect(bashDenied(`echo "$(cat ../../store/${f})"`)).toBe(true)
    })
  }

  // Read rules are path globs: `**` any depth, `*` within one path segment.
  const readDeny = p.filesystem.deny
    .filter(r => r.startsWith('Read(${PROJECT_ROOT}/store/'))
    .map(r => new RegExp('^' + r.slice('Read(${PROJECT_ROOT}/'.length, -1)
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$'))
  for (const f of SECRETS) {
    it(`denies store/${f} to the Read tool`, () => {
      expect(readDeny.some(re => re.test(`store/${f}`))).toBe(true)
    })
  }

  it('every Read deny on store/ resolves to the absolute // form', () => {
    const reads = p.filesystem.deny.filter(r => r.startsWith('Read(${PROJECT_ROOT}/store/'))
    expect(reads.length).toBeGreaterThanOrEqual(16)
    for (const r of reads) expect(resolveProfilePlaceholders(r, ctx)).toMatch(/^Read\(\/\/.+\/store\/.+\)$/)
  })

  it('denies the vault-key rescue copy and the connectors secrets by name, also from inside store/', () => {
    expect(bashDenied('cat backups/vault-key-rescue-20260822/vault.json')).toBe(true)
    expect(bashDenied('cat internal/connectors-hu-secrets.txt')).toBe(true)
  })

  // RESEARCHERRELPATH1222: a rule must hold from inside store/ too, step by step and for the folder itself.
  for (const dir of ['backups', 'internal', 'rollback']) {
    it(`denies the ${dir} folder without the store/ prefix`, () => {
      expect(bashDenied(`cat ${dir}/x`)).toBe(true)
      expect(bashDenied(`cat ./${dir}/x`)).toBe(true)
      expect(bashDenied(`cd ${dir}`)).toBe(true)
      expect(bashDenied(`tar cf /tmp/x.tar ${dir}`)).toBe(true)
    })
  }

  it('denies vault.json and the env backups by their name alone', () => {
    expect(bashDenied('cat vault.json')).toBe(true)
    expect(bashDenied('cat env.bak')).toBe(true)
    expect(bashDenied('cat .env.bak-1002')).toBe(true)
    expect(bashDenied('cat env-bak-20261016')).toBe(true)
  })

  it('denies a recursive grep over store/', () => {
    expect(bashDenied('grep -r token store')).toBe(true)
    expect(bashDenied('grep -rn token ../../store/')).toBe(true)
    expect(bashDenied('grep -R token store')).toBe(true)
  })

  it('leaves the store files the researcher agents use, and the dashboard helper, allowed', () => {
    expect(bashDenied('sqlite3 store/claudeclaw.db "SELECT 1"')).toBe(false)
    expect(bashDenied('cat store/autonomy-config.json')).toBe(false)
    expect(bashDenied('ls store/scheduled-runs')).toBe(false)
    expect(bashDenied('cat claudeclaw.db.md5')).toBe(false)
    expect(bashDenied('cat scheduled-runs/latest.json')).toBe(false)
    expect(bashDenied('cat store/mio-kozosseg-orszem-state.json')).toBe(false)
    expect(bashDenied(`bash ${PROJECT_ROOT}/scripts/marveen-api.sh memory-search orsi x`)).toBe(false)
  })

  it('no allow rule reads the dashboard token (the helper reads it in its own process)', () => {
    for (const r of p.filesystem.allow) expect(r).not.toContain('.dashboard-token')
  })
})
