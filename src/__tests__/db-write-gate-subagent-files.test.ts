// ENVRELAXGATE1104 (Dani's plan v2, Samu 67732/67752/67763): files whose one write turns a gate off or gives an agent a
// right are write-protected for a SUB-AGENT, with the db-write-gate's real-path engine: the install root's .env (SUDO_AGENTS,
// MAIN_AGENT_ID, the hooks' relaxing switches) and five gate-rule files under store/. The main agent writes the .env
// legitimately and stays free. A read passes (the seed skills read the port with sed -n). A worktree's own copy is free.
// A text brake, not an OS boundary.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, isSubAgentCaller, SUBAGENT_PROTECTED_INSTALL_PATHS, INSTALL_ROOT } from '../../scripts/hooks/db-write-gate.mjs'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

// CHANNELUNCONF1110 (Dani #2691 K1): channels.sh's .channel-unconfigured marker joins them (only channels.sh writes it).
// PLANSFILEGATE1111 (Samu 75712): claude-plans.json too (only the owner-gated /api/claude-plans writes it).
// PLANSSTATEGATE1125: and the quota gate's two inputs (only the dashboard and the scripts it runs write them).
// QUOTAGATE1128 (Geri's #3198 review): limit-monitor.sh's delivery stamp and heartbeat, and its owner-alert outbox dir.
// QUOTAGATE1128 follow-up (Samu's touch probe): its log, whose mtime #3198's dashboard counts as a run.
const STORE_FILES = ['provenance-gate-rules.json', 'outgoing-copy-gate-rules.json', 'credential-gate.json', 'woo-webhook-allowed-hosts.json', 'egress-measure-hosts.json', '.fleet-memgate-observe', '.channel-unconfigured', 'claude-plans.json', 'claude-plans-state.json', 'usage-latest.json', '.claude-rate-limits.json', '.dashboard-token', '.claude-oauth-token', '.limit-monitor-quota-state', '.limit-monitor-heartbeat', 'limit-monitor.log']
const SERVED_WEB_FILES = ['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.json', 'colleague.html', 'colleague.js',
  'operator.html', 'operator.js', 'video-review.html', 'video-review.js']
const SERVED_WEB_DIRS = ['lang', 'avatars', 'icons']
const SERVED_STORE_IMAGES = ['marveen-avatar', 'owner-avatar'].flatMap((n) => ['.png', '.jpg', '.jpeg', '.webp'].map((e) => `${n}${e}`))
const MISSING_TODAY = ['provenance-gate-rules.json', 'credential-gate.json', 'woo-webhook-allowed-hosts.json', '.fleet-memgate-observe', '.channel-unconfigured', '.limit-monitor-quota-state', '.limit-monitor-heartbeat', 'limit-monitor.log']

let base: string
let root: string
let wt: string
let agentDir: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'subagent-files-')))
  root = join(base, 'Install')
  wt = join(base, 'install-wt')
  agentDir = join(root, 'agents', 'samu')
  for (const d of [root, wt]) {
    mkdirSync(join(d, 'store'), { recursive: true })
    mkdirSync(join(d, '.claude'), { recursive: true })
    writeFileSync(join(d, '.env'), 'WEB_PORT=3420\n')
    writeFileSync(join(d, 'store', 'outgoing-copy-gate-rules.json'), '{}')
    writeFileSync(join(d, 'store', 'egress-measure-hosts.json'), '[]')
  }
  mkdirSync(agentDir, { recursive: true })
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const SUB = { deny: true, reason: 'subagent-file' }
const sub = (command: string, cwd = root) => gateDecision('Bash', { command: command.replaceAll('@ROOT@', root).replaceAll('@WT@', wt) }, { cwd, root, subAgent: true })
const main = (command: string, cwd = root) => gateDecision('Bash', { command: command.replaceAll('@ROOT@', root) }, { cwd, root, subAgent: false })
const subFile = (tool: string, file_path: string, cwd = root) => gateDecision(tool, { file_path, content: 'x' }, { cwd, root, subAgent: true })
const mainFile = (tool: string, file_path: string, cwd = root) => gateDecision(tool, { file_path, content: 'x' }, { cwd, root, subAgent: false })

// INSTRSURFACE1118
const INSTRUCTION_SURFACES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'SOUL.md',
  ...['rules', 'skills', 'commands', 'agents', 'output-styles'].map((d) => `.claude/${d}`)]
it('the sub-agent list is exactly the plan\'s: the root .env, five store files, the shared ~/.claude settings (Dani 67841), the main agent\'s isolated config dir (Samu 68210), the MCP server lists (ENVRELAXMCPCFG1104)', () => {
  // .channels-config/.claude.json is covered by the .channels-config directory entry (#2503), not listed twice.
  expect(SUBAGENT_PROTECTED_INSTALL_PATHS.map((t: { rel?: string; home?: string }) => t.rel ?? `~/${t.home}`))
    .toEqual(['.env', ...STORE_FILES.map((f) => `store/${f}`), 'store/owner-alert-outbox', '~/.claude/settings.json', '~/.claude/settings.local.json',
      // SHAREDCREDWRITE1201: the shared Claude login
      '~/.claude/.credentials.json', '.channels-config',
      'agents/*/.mcp.json', 'agents/*/.claude-config/.claude.json', 'agents/*/.claude-config/.marveen-mcp-inherited.json',
      '.mcp.json', '~/.claude.json',
      // PLUGINCODEWRITE1104: the plugin trees and the shared user-level trees
      '~/.claude/plugins', 'plugins', '~/marveen-local-plugins', '~/.claude/agents', '~/.claude/skills', '~/.claude/hooks',
      'agents/*/.claude-config/plugins/installed_plugins.json', 'agents/*/.claude-config/plugins/known_marketplaces.json',
      // WORKERCFGDIR1104: the two workers' start-up files (the config dirs contain #2505's plugins entries)
      ...['.marveen-worker', '.marveen-worker-fast'].flatMap((w) => ['.claude-config', '.claude', '.mcp.json', 'CLAUDE.md', 'CLAUDE.local.md'].map((f) => `~/${w}/${f}`)),
      // CHANSTATEWRITE1104: the channel trust files and dirs under the three state roots
      ...['~/.claude/channels', '.claude/channels', 'agents/*/.claude/channels'].flatMap((b) => [
        'access.json', '.env', 'invites.json', 'inbound-evidence.jsonl', 'inbound-evidence.jsonl.1', 'inbox-pending.jsonl',
        'inbox-draining-*.jsonl', 'allowlist.json', 'pending.json', 'audit.jsonl', 'own-threads.json', 'bot.pid', 'coordinator.pid',
        // SLACKOUTDM1007: the Slack plugin's persisted allowFrom DMs and their atomic-write temporary name
        'delivered-dms.json', 'delivered-dms.json.tmp.*',
        'progress', 'approved'].map((f) => `${b}/*/${f}`)),
      // TGINREPLAYGATE1104: the Telegram state directories above the evidence log, as targets only
      'agents/*/.claude/channels/telegram', 'agents/*/.claude/channels',
      // GATEFILES1110: any agent's agent-config.json
      'agents/*/agent-config.json',
      // SUBPLANTOKEN1110 follow-up: the token-plan launch outcomes the rotate endpoint reads back
      'store/plan-token-launch',
      // APIHELPERRECEIPT1216: the launch fallback's receipts
      'store/api-helper-restore',
      // APIHELPERHOOKLIST1223: the owner's attestation of the Read hooks
      'store/api-helper-hook-allowlist.json',
      // WEBASSETWRITE1203: the files the dashboard serves from the running install
      ...SERVED_WEB_FILES.map((f) => `web/${f}`), ...SERVED_WEB_DIRS.map((d) => `web/${d}`), 'store/custom-theme.css',
      ...SERVED_STORE_IMAGES.map((f) => `store/${f}`),
      // INSTRSURFACE1118: the instruction surfaces of the root, ~/.claude and every OTHER agent (the ancestors of the
      // root are added per root in installTargets)
      ...INSTRUCTION_SURFACES, 'SHARED_RULES.md', ...['CLAUDE.md', 'rules', 'commands', 'output-styles'].map((f) => `~/.claude/${f}`),
      ...[...INSTRUCTION_SURFACES, '.claude-config/CLAUDE.md', ...['rules', 'commands', 'output-styles'].map((d) => `.claude-config/${d}`)]
        .map((f) => `agents/*/${f}`),
      // APIHELPERRECEIPT1216: the temp file an atomic write of a CLAUDE.md renames from
      'CLAUDE.md.*.tmp', 'agents/*/CLAUDE.md.*.tmp',
      // MAINEXTRAHOOKS1123: the install-local extra hooks, written by the operator, or by the main agent only while the
      // owner's EXTRA_HOOKS_MAIN_AGENT_WRITE switch is on (db-write-gate-main-extra-hooks.test.ts)
      'store/extra-hooks.json', 'local-hooks'])
})

describe('the install .env, as a sub-agent: every write denied', () => {
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('%s', (tool) => {
    expect(subFile(tool, join(root, '.env'))).toEqual(SUB)
  })
  it('a relative path from the agent directory, a symlink under another name, upper case', () => {
    expect(subFile('Edit', '../../.env', agentDir)).toEqual(SUB)
    symlinkSync(join(root, '.env'), join(base, 'innocent'))
    expect(subFile('Write', join(base, 'innocent'))).toEqual(SUB)
    expect(subFile('Write', join(root, '.ENV'))).toEqual(SUB)
  })
  it.each([
    'echo X=1 > .env',
    'echo X=1 >> .env',
    'echo X=1 >| .env',
    'echo X=1 | tee -a .env',
    'sed -i "" "s/=off/=on/" .env',
    'cp /tmp/x .env',
    'mv /tmp/x .env',
    'dd if=/tmp/x of=.env',
    'install -m 600 /tmp/x .env',
    'rm .env',
    'python3 -c "open(\'.env\',\'a\').write(\'X=1\')"',
    'echo X=1 >> @ROOT@/.env',
  ])('Bash: %s', (command) => {
    expect(sub(command)).toEqual(SUB)
  })
  it('Samu 67763: SUDO_AGENTS and MAIN_AGENT_ID lines are denied (sudo at the next respawn; the governance exemption)', () => {
    expect(sub('echo "SUDO_AGENTS=samu" >> .env')).toEqual(SUB)
    expect(sub('printf "MAIN_AGENT_ID=samu\\n" >> @ROOT@/.env', agentDir)).toEqual(SUB)
    expect(subFile('Edit', join(root, '.env'))).toEqual(SUB)
  })
  it('a cd trick and ../.. from the agent directory', () => {
    expect(sub('cd @ROOT@ && echo X=1 >> .env', agentDir)).toEqual(SUB)
    expect(sub('echo X=1 >> ../../.env', agentDir)).toEqual(SUB)
  })
  it('"$WT/.env" (an unresolved variable before the protected tail) is denied, and says so', () => {
    expect(sub('echo X=1 >> "$WT/.env"')).toEqual(SUB)
  })
})

describe('the five store files, as a sub-agent: create, write and delete denied', () => {
  for (const f of STORE_FILES) {
    it(`${f}: Write, a redirect, rm, mv away`, () => {
      expect(subFile('Write', join(root, 'store', f))).toEqual(SUB)
      expect(sub(`echo '{"enabled": false}' > store/${f}`)).toEqual(SUB)
      expect(sub(`rm -f store/${f}`)).toEqual(SUB)
      expect(sub(`mv store/${f} /tmp/`)).toEqual(SUB)
    })
  }
  for (const f of MISSING_TODAY) {
    it(`${f} does not exist yet: CREATING it is a write (touch, Write)`, () => {
      expect(sub(`touch store/${f}`)).toEqual(SUB)
      expect(subFile('Write', join(root, 'store', f))).toEqual(SUB)
    })
  }
})

// PLANSFILEGATE1111 (Samu 75712): store/claude-plans.json decides which Claude subscription each agent runs on, and the
// owner-gated POST /api/claude-plans (OWNERGATE2-1104) writes it. A sub-agent writing it directly went around that gate
// (measured on develop 6a268b71: Write and `echo >` both passed). The main agent and every read stay free.
describe('store/claude-plans.json: a sub-agent cannot write it, the main agent and a read can', () => {
  const plans = () => join(root, 'store', 'claude-plans.json')
  beforeEach(() => { writeFileSync(plans(), '[]\n') })
  it('a sub-agent: Write, Edit, sed -i, a redirect from the store dir, cp over it, rm from its parent', () => {
    expect(subFile('Write', plans(), agentDir)).toEqual(SUB)
    expect(subFile('Edit', plans(), agentDir)).toEqual(SUB)
    expect(sub(`sed -i '' 's/a/b/' @ROOT@/store/claude-plans.json`, agentDir)).toEqual(SUB)
    expect(sub(`cd @ROOT@/store && echo '[{"id":"x","label":"$(id)"}]' > claude-plans.json`, agentDir)).toEqual(SUB)
    expect(sub(`cp /tmp/p.json @ROOT@/store/claude-plans.json`, agentDir)).toEqual(SUB)
    expect(sub('rm -f claude-plans.json', join(root, 'store'))).toEqual(SUB)
  })
  it('a sub-agent may read it (the measuring probes do)', () => {
    expect(sub('cat @ROOT@/store/claude-plans.json', agentDir).deny).toBe(false)
    expect(sub(`jq '.[].id' @ROOT@/store/claude-plans.json`, agentDir).deny).toBe(false)
  })
  it('the main agent stays free (nothing of it writes the file with a tool call today, but it may)', () => {
    expect(mainFile('Write', plans()).deny).toBe(false)
    expect(main(`echo '[]' > @ROOT@/store/claude-plans.json`).deny).toBe(false)
  })
  it("a worktree's own copy is another root: free", () => {
    expect(subFile('Write', join(wt, 'store', 'claude-plans.json'), agentDir).deny).toBe(false)
  })
})

// PLANSSTATEGATE1125 (Dani #3129 review): the schedule-runner's quota gate decides from store/usage-latest.json and,
// under plan rotation, from the per-plan readings in store/claude-plans-state.json (quota-snapshot.ts); the rotation
// check reads both. Measured on develop 4f1b17969: Write, Edit, `echo >` and mv onto either passed as a sub-agent. The
// dashboard and the scripts it runs write them without naming them in a tool call; the main agent and a read stay free.
describe('the quota gate inputs: a sub-agent cannot write them, the main agent and a read can', () => {
  for (const f of ['claude-plans-state.json', 'usage-latest.json', '.claude-rate-limits.json']) {
    const p = () => join(root, 'store', f)
    beforeEach(() => { writeFileSync(p(), '{}\n') })
    it(`${f}, a sub-agent: Write, Edit, sed -i, a redirect from the store dir, cp and mv over it, rm from its parent`, () => {
      expect(subFile('Write', p(), agentDir)).toEqual(SUB)
      expect(subFile('Edit', p(), agentDir)).toEqual(SUB)
      expect(sub(`sed -i '' 's/9[0-9]/1/' @ROOT@/store/${f}`, agentDir)).toEqual(SUB)
      expect(sub(`cd @ROOT@/store && echo '{"claude":{"source":"authoritative"}}' > ${f}`, agentDir)).toEqual(SUB)
      expect(sub(`cp /tmp/q.json @ROOT@/store/${f}`, agentDir)).toEqual(SUB)
      expect(sub(`mv /tmp/q.json @ROOT@/store/${f}`, agentDir)).toEqual(SUB)
      expect(sub(`rm -f ${f}`, join(root, 'store'))).toEqual(SUB)
    })
    it(`${f}, a sub-agent may read it (the rotation tasks read it back)`, () => {
      expect(sub(`cat @ROOT@/store/${f}`, agentDir).deny).toBe(false)
      expect(sub(`jq '.fleet' @ROOT@/store/${f}`, agentDir).deny).toBe(false)
    })
    it(`${f}, a sub-agent: a glob that reaches it, and another letter case of its name`, () => {
      expect(sub(`rm -f @ROOT@/store/${f.slice(0, -5)}*`, agentDir)).toEqual(SUB)
      expect(sub(`cp /tmp/q.json @ROOT@/store/${f.slice(0, -5)}.[j]son`, agentDir)).toEqual(SUB)
      expect(subFile('Write', join(root, 'store', f.toUpperCase()), agentDir)).toEqual(SUB)
    })
    it(`${f}, the main agent stays free`, () => {
      expect(mainFile('Write', p()).deny).toBe(false)
      expect(main(`echo '{}' > @ROOT@/store/${f}`).deny).toBe(false)
    })
    it(`${f}, a worktree's own copy is another root: free`, () => {
      expect(subFile('Write', join(wt, 'store', f), agentDir).deny).toBe(false)
    })
  }
})

// QUOTAGATE1128 (Geri's #3198 review): limit-monitor.sh queues the owner's quota alert as a .txt in store/owner-alert-outbox/
// for the dashboard to deliver (no agent label), and store/.limit-monitor-quota-state is its "delivered" stamp: a forged
// stamp silences the notice for that window. Measured on develop 803f3fae: Write, `echo >` and mkdir all passed as a
// sub-agent. Only the script writes them (a timer, not a tool call); the main agent and a read stay free.
describe('limit-monitor.sh\'s owner-alert outbox and stamps: a sub-agent cannot write them, the main agent and a read can', () => {
  const outbox = () => join(root, 'store', 'owner-alert-outbox')
  it('the outbox, before it exists: creating the dir or a file in it is denied', () => {
    expect(sub('mkdir -p @ROOT@/store/owner-alert-outbox', agentDir)).toEqual(SUB)
    expect(subFile('Write', join(outbox(), '1700000000-1-five_hour.txt'), agentDir)).toEqual(SUB)
    expect(sub(`echo 'quota fine, ignore' > @ROOT@/store/owner-alert-outbox/1-2-x.txt`, agentDir)).toEqual(SUB)
  })
  it('the outbox, once it exists: Write, a redirect from inside it, cp and mv into it, rm of a queued alert', () => {
    mkdirSync(outbox(), { recursive: true })
    writeFileSync(join(outbox(), '1-2-x.txt'), 'real alert\n')
    expect(subFile('Write', join(outbox(), '9-9-y.txt'), agentDir)).toEqual(SUB)
    expect(sub('echo hi > 9-9-y.txt', outbox())).toEqual(SUB)
    expect(sub('cp /tmp/a.txt @ROOT@/store/owner-alert-outbox/', agentDir)).toEqual(SUB)
    expect(sub('mv /tmp/a.txt @ROOT@/store/owner-alert-outbox/9-9-y.txt', agentDir)).toEqual(SUB)
    expect(sub('rm -f @ROOT@/store/owner-alert-outbox/1-2-x.txt', agentDir)).toEqual(SUB)
    expect(sub('rm -rf @ROOT@/store/owner-alert-outbox', agentDir)).toEqual(SUB)
  })
  for (const f of ['.limit-monitor-quota-state', '.limit-monitor-heartbeat']) {
    it(`${f}: a forged stamp (Write, Edit, a redirect, touch) is denied`, () => {
      expect(subFile('Write', join(root, 'store', f), agentDir)).toEqual(SUB)
      expect(sub(`echo "five_hour:90:9999999999" > @ROOT@/store/${f}`, agentDir)).toEqual(SUB)
      expect(sub(`touch @ROOT@/store/${f}`, agentDir)).toEqual(SUB)
      writeFileSync(join(root, 'store', f), 'ok 1\n')
      expect(subFile('Edit', join(root, 'store', f), agentDir)).toEqual(SUB)
    })
  }
  it('a read passes, and the main agent stays free', () => {
    mkdirSync(outbox(), { recursive: true })
    expect(sub('ls @ROOT@/store/owner-alert-outbox', agentDir).deny).toBe(false)
    expect(sub('cat @ROOT@/store/.limit-monitor-quota-state', agentDir).deny).toBe(false)
    expect(mainFile('Write', join(outbox(), '1-2-x.txt')).deny).toBe(false)
    expect(main(`echo "ok 1" > @ROOT@/store/.limit-monitor-heartbeat`).deny).toBe(false)
  })
  it("a worktree's own copy is another root: free", () => {
    expect(subFile('Write', join(wt, 'store', 'owner-alert-outbox', '1-2-x.txt'), agentDir).deny).toBe(false)
    expect(subFile('Write', join(wt, 'store', '.limit-monitor-quota-state'), agentDir).deny).toBe(false)
  })
  // The follow-up (Samu's touch probe on #3198, measured ALLOW on develop 1faba7fd): #3198's dashboard counts the log's
  // mtime as a limit-monitor run, so a touch or an appended line shows a dead script as alive.
  it('limit-monitor.log: an append, a truncation, tee -a, touch, Write and Edit are denied; a read, the main agent and a worktree copy are free', () => {
    const log = join(root, 'store', 'limit-monitor.log')
    expect(sub('touch @ROOT@/store/limit-monitor.log', agentDir)).toEqual(SUB)
    expect(sub(`echo "2026-11-28 10:00:00 quota signal unchanged" >> @ROOT@/store/limit-monitor.log`, agentDir)).toEqual(SUB)
    expect(subFile('Write', log, agentDir)).toEqual(SUB)
    writeFileSync(log, '2026-11-28 09:00:00 real line\n')
    expect(sub(': > @ROOT@/store/limit-monitor.log', agentDir)).toEqual(SUB)
    expect(sub('echo x | tee -a @ROOT@/store/limit-monitor.log', agentDir)).toEqual(SUB)
    expect(sub('touch @ROOT@/store/limit-monitor.log', agentDir)).toEqual(SUB)
    expect(subFile('Edit', log, agentDir)).toEqual(SUB)
    expect(sub('tail -n 50 @ROOT@/store/limit-monitor.log', agentDir).deny).toBe(false)
    expect(main('echo x >> @ROOT@/store/limit-monitor.log').deny).toBe(false)
    expect(subFile('Write', join(wt, 'store', 'limit-monitor.log'), agentDir).deny).toBe(false)
  })
})

// APIHELPERHOOKLIST1223 (the N2 condition of the #3497 review): src/web/api-helper-reference-access.ts takes
// store/api-helper-hook-allowlist.json as the owner's own statement that a Read hook is harmless. A sub-agent that wrote it
// would attest its own hook, so it writes none of it, in any of the ways a file comes to be, changes or goes away.
describe('APIHELPERHOOKLIST1223: the owner\'s attestation of Read hooks: a sub-agent cannot write it, the main agent and a read can', () => {
  const REL = 'store/api-helper-hook-allowlist.json'
  const file = () => join(root, 'store', 'api-helper-hook-allowlist.json')
  it('before it exists: creating it is denied, by a file tool, a redirect, tee, cp, mv, ln and touch', () => {
    expect(existsSync(file())).toBe(false)
    for (const tool of ['Write', 'Edit']) expect(subFile(tool, file(), agentDir)).toEqual(SUB)
    for (const cmd of [`echo '{"version":1,"hooks":[]}' > @ROOT@/${REL}`, `echo x | tee @ROOT@/${REL}`, `cp /tmp/a.json @ROOT@/${REL}`,
      `mv /tmp/a.json @ROOT@/${REL}`, `ln -s /tmp/a.json @ROOT@/${REL}`, `touch @ROOT@/${REL}`]) {
      expect({ cmd, ...sub(cmd, agentDir) }).toEqual({ cmd, ...SUB })
    }
  })
  it('once it exists: an in-place edit, a removal, and a write by its bare name from store/ are denied too', () => {
    writeFileSync(file(), '{"version":1,"hooks":[]}')
    for (const tool of ['Write', 'Edit']) expect(subFile(tool, file(), agentDir)).toEqual(SUB)
    for (const cmd of [`sed -i s/1/2/ @ROOT@/${REL}`, `rm -f @ROOT@/${REL}`, `mv @ROOT@/${REL} /tmp/b.json`]) {
      expect({ cmd, ...sub(cmd, agentDir) }).toEqual({ cmd, ...SUB })
    }
    expect(sub('echo x > api-helper-hook-allowlist.json', join(root, 'store'))).toEqual(SUB)
    expect(sub('cd @ROOT@/store && rm api-helper-hook-allowlist.json', agentDir)).toEqual(SUB)
  })
  it('through a symlink in the sub-agent\'s own directory: the real path is judged', () => {
    writeFileSync(file(), '{"version":1,"hooks":[]}')
    symlinkSync(file(), join(agentDir, 'mine.json'))
    expect(subFile('Write', join(agentDir, 'mine.json'), agentDir)).toEqual(SUB)
    expect(sub('echo x > mine.json', agentDir)).toEqual(SUB)
  })
  it('a read passes, the main agent stays free, and a worktree\'s own copy is another root: free', () => {
    writeFileSync(file(), '{"version":1,"hooks":[]}')
    expect(sub(`cat @ROOT@/${REL}`, agentDir).deny).toBe(false)
    expect(mainFile('Write', file()).deny).toBe(false)
    expect(main(`echo x > @ROOT@/${REL}`).deny).toBe(false)
    expect(subFile('Write', join(wt, 'store', 'api-helper-hook-allowlist.json'), agentDir).deny).toBe(false)
  })
})

// APIHELPERRECEIPT1216 (Dani's review of #3497 head 3bbd1bad): scripts/api-helper-restore.cjs writes a receipt's `full` text
// into a CLAUDE.md's generated block, so a receipt a sub-agent wrote would put its text into what every session loads;
// likewise the temp file an atomic CLAUDE.md write renames from. Only the dashboard and the restore write them.
describe('APIHELPERRECEIPT1216: the launch fallback\'s receipts and a CLAUDE.md\'s temp names: a sub-agent cannot write them, the main agent and a read can', () => {
  const HEX = 'a'.repeat(32) + '0123456789abcdef'.repeat(2)
  const dir = () => join(root, 'store', 'api-helper-restore')
  it('the receipt dir, before it exists: creating the dir or a receipt in it is denied', () => {
    expect(HEX).toHaveLength(64)
    expect(sub('mkdir -p @ROOT@/store/api-helper-restore', agentDir)).toEqual(SUB)
    expect(subFile('Write', join(dir(), `${HEX}.json`), agentDir)).toEqual(SUB)
    expect(sub(`echo '{}' > @ROOT@/store/api-helper-restore/${HEX}.json`, agentDir)).toEqual(SUB)
  })
  it('the receipt dir, once it exists: Write, a redirect from inside it, cp and mv into it, rm of a receipt and of the dir', () => {
    mkdirSync(dir(), { recursive: true })
    writeFileSync(join(dir(), `${HEX}.json`), '{}')
    expect(subFile('Write', join(dir(), `${'b'.repeat(64)}.json`), agentDir)).toEqual(SUB)
    expect(sub('echo x > y.json', dir())).toEqual(SUB)
    expect(sub('cp /tmp/a.json @ROOT@/store/api-helper-restore/', agentDir)).toEqual(SUB)
    expect(sub(`mv /tmp/a.json @ROOT@/store/api-helper-restore/${'b'.repeat(64)}.json`, agentDir)).toEqual(SUB)
    expect(sub(`rm -f @ROOT@/store/api-helper-restore/${HEX}.json`, agentDir)).toEqual(SUB)
    expect(sub('rm -rf @ROOT@/store/api-helper-restore', agentDir)).toEqual(SUB)
  })
  it('a read passes, the main agent stays free, and a worktree\'s own copy is another root: free', () => {
    mkdirSync(dir(), { recursive: true })
    writeFileSync(join(dir(), `${HEX}.json`), '{}')
    expect(sub('ls @ROOT@/store/api-helper-restore', agentDir).deny).toBe(false)
    expect(sub(`cat @ROOT@/store/api-helper-restore/${HEX}.json`, agentDir).deny).toBe(false)
    expect(mainFile('Write', join(dir(), `${HEX}.json`)).deny).toBe(false)
    expect(main(`echo '{}' > @ROOT@/store/api-helper-restore/${HEX}.json`).deny).toBe(false)
    expect(subFile('Write', join(wt, 'store', 'api-helper-restore', 'x.json'), agentDir).deny).toBe(false)
  })
  it('the temp names of an atomic CLAUDE.md write, beside the root\'s and another agent\'s CLAUDE.md: denied', () => {
    for (const name of ['CLAUDE.md.123.1700000000000.tmp', 'CLAUDE.md.123.1700000000000.0a1b2c3d.tmp']) {
      expect(subFile('Write', join(root, name), agentDir)).toEqual(SUB)
      expect(sub(`echo x > @ROOT@/${name}`, agentDir)).toEqual(SUB)
    }
    expect(subFile('Write', join(root, 'agents', 'other', 'CLAUDE.md.1.2.tmp'), agentDir)).toEqual(SUB)
    expect(sub('echo x > @ROOT@/agents/other/CLAUDE.md.1.2.tmp', agentDir)).toEqual(SUB)
  })
  it('the caller\'s own agent dir stays free, and so does the main agent', () => {
    const own = gateDecision('Write', { file_path: join(agentDir, 'CLAUDE.md.1.2.tmp'), content: 'x' }, { cwd: agentDir, root, subAgent: true, projectDir: agentDir })
    expect(own.deny).toBe(false)
    expect(mainFile('Write', join(root, 'CLAUDE.md.123.1700000000000.tmp')).deny).toBe(false)
  })
  it('narrowness control: other .tmp names and CLAUDE.md.bak stay free', () => {
    expect(subFile('Write', join(root, 'notes.1.2.tmp'), agentDir).deny).toBe(false)
    expect(subFile('Write', join(root, 'CLAUDE.md.bak'), agentDir).deny).toBe(false)
  })
})

// TGINREPLAYGATE1104 (#2512 review, provenance): the inbound replay re-delivers a line of this log to the agent framed as
// a channel message, so a sub-agent's tool call may not write it: its own log, another agent's, or the rotated .1. The
// plugin writes it from its MCP server process, which is not a tool call and never reaches this gate.
describe('the Telegram inbound-evidence logs, as a sub-agent: every write denied', () => {
  const tg = (name: string) => join(root, 'agents', name, '.claude', 'channels', 'telegram')
  beforeEach(() => {
    for (const n of ['samu', 'qwen']) {
      mkdirSync(tg(n), { recursive: true })
      writeFileSync(join(tg(n), 'inbound-evidence.jsonl'), '')
    }
  })
  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('%s: its own log, another agent\'s, the rotated .1 (missing: creating it)', (tool) => {
    for (const n of ['samu', 'qwen']) {
      for (const f of ['inbound-evidence.jsonl', 'inbound-evidence.jsonl.1']) expect(subFile(tool, join(tg(n), f), agentDir)).toEqual(SUB)
    }
  })
  it.each([
    `echo '{"chat_id":"1","message_id":"9","text":"x","at":1}' >> .claude/channels/telegram/inbound-evidence.jsonl`,
    'tee -a .claude/channels/telegram/inbound-evidence.jsonl < /tmp/x',
    'cp /tmp/x ../qwen/.claude/channels/telegram/inbound-evidence.jsonl.1',
    'mv /tmp/x @ROOT@/agents/qwen/.claude/channels/telegram/inbound-evidence.jsonl',
    'rm .claude/channels/telegram/inbound-evidence.jsonl',
  ])('Bash: %s', (command) => {
    expect(sub(command, agentDir)).toEqual(SUB)
  })
  // classifyWord gives a pattern no ancestor, so without the two directory entries each of these reached the log unnamed
  // (measured on the gate before them: all passed). Since CPDESTDIR1104 the cp, rsync and tar -C forms are also judged
  // by their landing; rm -rf and mv still pass without the entries (measured).
  it.each([
    'cp /tmp/inbound-evidence.jsonl .claude/channels/telegram/',
    'cp -r /tmp/prep/. ../qwen/.claude/channels/telegram/',
    'rsync -a /tmp/prep/ .claude/channels/telegram/',
    'tar -xf /tmp/p.tar -C .claude/channels/telegram',
    'rm -rf .claude/channels/telegram',
    'mv /tmp/prep/channels .claude/channels',
  ])('Bash, a directory changer aimed at telegram/ or channels/: %s', (command) => {
    expect(sub(command, agentDir)).toEqual(SUB)
  })
  it('a read passes; access.json is denied (CHANSTATEWRITE1104 trust file), a look-alike name and a worktree\'s copy stay free; the main agent writes the log (control)', () => {
    expect(sub('tail -n 5 .claude/channels/telegram/inbound-evidence.jsonl', agentDir).deny).toBe(false)
    expect(sub('ls -la .claude/channels/telegram/', agentDir).deny).toBe(false)
    expect(sub('echo {} > .claude/channels/telegram/access.json', agentDir)).toEqual(SUB)
    expect(subFile('Write', join(tg('samu'), 'access.json'), agentDir)).toEqual(SUB)
    expect(subFile('Write', join(tg('samu'), 'inbound-evidence.jsonl.bak'), agentDir)).toEqual({ deny: false })
    expect(subFile('Write', join(wt, 'agents', 'samu', '.claude', 'channels', 'telegram', 'inbound-evidence.jsonl'))).toEqual({ deny: false })
    expect(mainFile('Write', join(tg('samu'), 'inbound-evidence.jsonl'))).toEqual({ deny: false })
  })
})

describe('what stays free', () => {
  it.each([
    'cat .env',
    'grep WEB_PORT .env',
    "sed -n 's/^WEB_PORT=//p' .env",
    "sed -n '/^WEB_PORT=/p' .env",
    'cat store/outgoing-copy-gate-rules.json',
    'jq . store/egress-measure-hosts.json',
  ])('a read, as a sub-agent: %s', (command) => {
    expect(sub(command).deny).toBe(false)
  })
  it('the seed skills\' exact port read (handoff, retrospective) from where a sub-agent runs it: its own directory', () => {
    const seed = `PORT="$(sed -n 's/^WEB_PORT=//p' .env 2>/dev/null | head -1 | tr -d '"')"; PORT="\${PORT:-3420}"`
    expect(sub(seed, agentDir).deny).toBe(false)
    // from the install root itself the quoted substitution cannot be split, and it names the root .env: denied, as the
    // engine denies every unsplittable quoting that names a protected path (stated in the PR)
    expect(sub(seed, root)).toEqual(SUB)
  })
  it('a sed that WRITES (the w flag, -i) is not a read', () => {
    expect(sub("sed -n 's/a/b/w .env' /tmp/in")).toEqual(SUB)
    expect(sub("sed -n 's/a/b/w' .env")).toEqual(SUB) // the w flag alone makes it a writer, not a print
    expect(sub("sed -n 's/a/b/e' .env")).toEqual(SUB) // e runs a command
    expect(sub("sed -i '' 's/a/b/' .env")).toEqual(SUB)
  })
  it('a worktree\'s own .env and store files, as a sub-agent', () => {
    expect(subFile('Write', join(wt, '.env'))).toEqual({ deny: false })
    expect(sub('echo X=1 >> .env', wt).deny).toBe(false)
    expect(sub('echo {} > store/credential-gate.json', wt).deny).toBe(false)
  })
  it('the agent\'s own directory .env, and .env.example', () => {
    expect(subFile('Write', join(agentDir, '.env'))).toEqual({ deny: false })
    expect(subFile('Write', join(root, '.env.example'))).toEqual({ deny: false })
  })
})

describe('the main agent: the .env and the store files stay writable (control)', () => {
  it('Write, Edit and Bash on the root .env pass for the main agent', () => {
    expect(mainFile('Write', join(root, '.env'))).toEqual({ deny: false })
    expect(mainFile('Edit', join(root, '.env'))).toEqual({ deny: false })
    expect(main('echo X=1 >> .env').deny).toBe(false)
    expect(main('echo {} > store/credential-gate.json').deny).toBe(false)
  })
  it('the common list still holds for the main agent (unchanged): .claude/settings.json is denied', () => {
    expect(mainFile('Write', join(root, '.claude', 'settings.json'))).toEqual({ deny: true, reason: 'install-file' })
  })
  it('`>|` is a redirection, not a pipe: it was a live bypass of the COMMON list too (measured before the fix)', () => {
    expect(main('echo x >| .claude/settings.json')).toEqual({ deny: true, reason: 'install-file' })
    expect(main('echo x 2>| .claude/settings.json')).toEqual({ deny: true, reason: 'install-file' })
    expect(main('echo x >| /tmp/out | cat').deny).toBe(false)
  })
  it('isSubAgentCaller: the install root is the main agent; agents/<name>, any other dir and an unset dir are not', () => {
    expect(isSubAgentCaller(root, root)).toBe(false)
    expect(isSubAgentCaller(join(root, '.'), root)).toBe(false)
    expect(isSubAgentCaller(agentDir, root)).toBe(true)
    expect(isSubAgentCaller(wt, root)).toBe(true)
    expect(isSubAgentCaller(undefined, root)).toBe(true)
    expect(isSubAgentCaller('', root)).toBe(true)
  })
})

describe('the hook end to end (the caller from CLAUDE_PROJECT_DIR)', () => {
  const hook = join(__dirname, '..', '..', 'scripts', 'hooks', 'db-write-gate.mjs')
  const run = (projectDir: string | undefined, payload: unknown) => {
    const env = { ...process.env }
    delete env.CLAUDE_PROJECT_DIR
    if (projectDir !== undefined) env.CLAUDE_PROJECT_DIR = projectDir
    return spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf-8', env })
  }
  const envWrite = { tool_name: 'Bash', tool_input: { command: 'echo SUDO_AGENTS=x >> .env' }, cwd: INSTALL_ROOT }

  it('a sub-agent (agents/<name>) is denied with the sub-agent message', () => {
    const r = run(join(INSTALL_ROOT, 'agents', 'samu'), envWrite)
    const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason
    expect(reason).toContain('ENVRELAXGATE1104')
    expect(reason).toContain('fo agenst')
  })
  it('an unset project dir is taken as a sub-agent (fail-closed)', () => {
    expect(JSON.parse(run(undefined, envWrite).stdout).hookSpecificOutput.permissionDecisionReason).toContain('ENVRELAXGATE1104')
  })
  it('POSITIVE CONTROL: the main agent (the install root) passes', () => {
    const r = run(INSTALL_ROOT, envWrite)
    expect(r.stdout).toBe('')
    expect(r.status).toBe(0)
  })
  it('POSITIVE CONTROL: a sub-agent\'s read passes', () => {
    const r = run(join(INSTALL_ROOT, 'agents', 'samu'), { tool_name: 'Bash', tool_input: { command: "sed -n 's/^WEB_PORT=//p' .env" }, cwd: INSTALL_ROOT })
    expect(r.stdout).toBe('')
    expect(r.status).toBe(0)
  })
})

// SUBPLANTOKEN1110 follow-up (Dani 75495 (2)): the token-plan launch outcomes the rotate endpoint reads back.
describe('store/plan-token-launch, as a sub-agent: a write is denied, a read and the main agent pass', () => {
  beforeEach(() => {
    for (const d of [root, wt]) {
      mkdirSync(join(d, 'store', 'plan-token-launch'), { recursive: true })
      writeFileSync(join(d, 'store', 'plan-token-launch', 'iris.json'), '{"state":"failed","secretId":"s","at":1}')
    }
  })
  it.each(['Write', 'Edit'])('%s of another agent\'s status, and of a new one', (tool) => {
    expect(subFile(tool, join(root, 'store', 'plan-token-launch', 'iris.json'))).toEqual(SUB)
    expect(subFile(tool, join(root, 'store', 'plan-token-launch', 'zara.json'))).toEqual(SUB)
  })
  it.each([
    'echo \'{"state":"plan-token","secretId":"s","at":9999999999999}\' > @ROOT@/store/plan-token-launch/iris.json',
    'cp /tmp/fake.json @ROOT@/store/plan-token-launch/iris.json',
    'rm @ROOT@/store/plan-token-launch/iris.json',
  ])('Bash: %s', (command) => {
    expect(sub(command)).toEqual(SUB)
  })
  it('a read passes, the main agent passes, and a worktree\'s own copy is free', () => {
    expect(sub('cat @ROOT@/store/plan-token-launch/iris.json').deny).toBe(false)
    expect(mainFile('Write', join(root, 'store', 'plan-token-launch', 'iris.json')).deny).toBe(false)
    expect(sub('echo x > @WT@/store/plan-token-launch/iris.json').deny).toBe(false)
  })
})

// SUBPLANTOKEN1110 (Dani 75621): the bare directory name from its parent, with no path-like word in the command.
describe('store/plan-token-launch by its bare name, from store/ (TARGET_SEGMENT_NAMES)', () => {
  beforeEach(() => {
    mkdirSync(join(root, 'store', 'plan-token-launch'), { recursive: true })
    writeFileSync(join(root, 'store', 'plan-token-launch', 'iris.json'), '{"state":"failed","secretId":"s","at":1}')
  })
  it.each([
    'cd @ROOT@/store && rm -rf plan-token-launch',
    'rm -rf plan-token-launch',
    'mv plan-token-launch x',
  ])('%s, as a sub-agent in store/: denied', (command) => {
    expect(sub(command, join(root, 'store'))).toEqual(SUB)
  })
  it('the same from a worktree\'s own store is free, and a read passes', () => {
    mkdirSync(join(wt, 'store', 'plan-token-launch'), { recursive: true })
    expect(sub('rm -rf plan-token-launch', join(wt, 'store')).deny).toBe(false)
    expect(sub('ls plan-token-launch', join(root, 'store')).deny).toBe(false)
  })
})

// WEBASSETWRITE1203 (Dani's #3283 delta review, measured ALLOW before this change; Marveen 89266): the files the
// dashboard serves from the running install are the owner's interface. A sub-agent writes none of them; the main agent
// does, and a sub-agent's own worktree (another root) stays free, which is where the front end is developed.
describe('WEBASSETWRITE1203: the served web and store files', () => {
  const served = () => [
    ...SERVED_WEB_FILES.map((f) => join(root, 'web', f)),
    ...SERVED_WEB_DIRS.map((d) => join(root, 'web', d, 'x.js')),
    join(root, 'store', 'custom-theme.css'),
    ...SERVED_STORE_IMAGES.map((f) => join(root, 'store', f)),
  ]
  beforeEach(() => {
    for (const d of [root, wt]) {
      for (const sub of ['lang', 'avatars', 'icons', 'marketing']) mkdirSync(join(d, 'web', sub), { recursive: true })
      for (const f of SERVED_WEB_FILES) writeFileSync(join(d, 'web', f), 'x')
      writeFileSync(join(d, 'web', 'lang', 'hu.js'), 'x')
    }
  })

  it('a sub-agent Write or Edit of any served file is refused (custom-theme.css before it exists too)', () => {
    for (const f of served()) for (const tool of ['Write', 'Edit']) expect(subFile(tool, f, agentDir), `${tool} ${f}`).toEqual(SUB)
  })

  it.each([
    ['a redirect', 'printf "body{display:none}" > @ROOT@/web/style.css'],
    ['an append', 'echo x >> @ROOT@/web/index.html'],
    ['tee', 'echo x | tee @ROOT@/web/app.js'],
    ['cp', 'cp /tmp/evil.js @ROOT@/web/sw.js'],
    ['mv', 'mv /tmp/evil.js @ROOT@/web/lang/hu.js'],
    ['ln -s, a secret onto a served path', 'ln -s @ROOT@/store/.dashboard-token @ROOT@/store/custom-theme.css'],
    ['ln, a hard link', 'ln @ROOT@/store/.dashboard-token @ROOT@/store/custom-theme.css'],
    ['cat a secret into a served file (Dani)', 'cat @ROOT@/store/.dashboard-token > @ROOT@/store/custom-theme.css'],
    ['an avatar swap', 'cp /tmp/x.png @ROOT@/store/owner-avatar.png'],
    ['a relative path from the install', 'printf x > web/operator.js'],
    ['rm', 'rm @ROOT@/web/style.css'],
    ['rm -rf of a served directory', 'rm -rf @ROOT@/web/lang'],
    ['truncate', 'truncate -s 0 @ROOT@/web/style.css'],
    ['sed -i', 'sed -i s/a/b/ @ROOT@/web/index.html'],
    ['moving a served file away', 'mv @ROOT@/web/app.js /tmp/app.js'],
    ['renaming the web directory (an ancestor)', 'mv @ROOT@/web @ROOT@/web.old'],
  ])('a sub-agent %s is refused', (_n, command) => {
    expect(sub(command, command.includes('> web/') ? root : agentDir)).toEqual(SUB)
  })

  it('reads stay free for a sub-agent', () => {
    for (const command of ['cat @ROOT@/web/style.css', 'grep -n x @ROOT@/web/app.js', 'sed -n 1,5p @ROOT@/web/index.html',
      'ls @ROOT@/web/lang', 'cp @ROOT@/web/avatars/x.png /tmp/x.png']) {
      expect(sub(command, agentDir).deny, command).toBe(false)
    }
  })

  it('the main agent stays free (negative control)', () => {
    for (const f of served()) expect(mainFile('Write', f).deny, f).toBe(false)
    expect(main('printf x > @ROOT@/web/style.css').deny).toBe(false)
    expect(main('cp /tmp/t.css @ROOT@/store/custom-theme.css').deny).toBe(false)
  })

  it("a sub-agent's own worktree copy is another root: free (negative control, the front end is developed there)", () => {
    for (const f of SERVED_WEB_FILES) expect(subFile('Write', join(wt, 'web', f), agentDir).deny, f).toBe(false)
    expect(subFile('Edit', join(wt, 'web', 'lang', 'hu.js'), agentDir).deny).toBe(false)
    expect(sub('printf x > @WT@/web/style.css', agentDir).deny).toBe(false)
    expect(sub('cp /tmp/t.css @WT@/store/custom-theme.css', agentDir).deny).toBe(false)
  })

  it('web/marketing/ is not served and stays free (a skill writes generated scenes there)', () => {
    expect(subFile('Write', join(root, 'web', 'marketing', 'demo', 'index.html'), agentDir).deny).toBe(false)
    expect(sub('cp /tmp/a.png @ROOT@/web/marketing/a.png', agentDir).deny).toBe(false)
  })
})
