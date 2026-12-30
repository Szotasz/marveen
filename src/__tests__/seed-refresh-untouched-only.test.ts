import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Refreshing a shipped file on an existing machine is a WRITE into someone
// else's install, so the rule that makes it acceptable has to hold under test.
//
// Why the refresh exists: seeding is skip-if-exists, so a fix to a file we ship
// reaches new installs only. That is how the kanban-audit task kept calling
// sqlite3/jq -- absent on a stock Linux box -- four times a day on every
// existing machine, with two of its steps dying silently.
//
// The rule: refresh ONLY a copy that is byte-identical to SOME version we
// shipped (any point in that path's history, not just the newest), because then
// the operator provably never edited it. The direction that matters most is the
// NEGATIVE one: a locally modified file must survive untouched. Its failure
// would be silent -- the operator's edit would simply be gone -- so it gets the
// most explicit assertions here.

const ROOT = join(__dirname, '..', '..')
const UPDATE = readFileSync(join(ROOT, 'update.sh'), 'utf-8')
// DOCKERSEEDREFRESH1108: the refresh rules moved to scripts/lib/seed-refresh.sh (update.sh sources it); the functions
// are sliced from both, the update.sh-only checks below still read UPDATE.
const SHELL_SRC = UPDATE + '\n' + readFileSync(join(ROOT, 'scripts', 'lib', 'seed-refresh.sh'), 'utf-8')

function sliceShellFn(src: string, name: string): string {
  const start = src.indexOf(`${name}() {`)
  if (start < 0) throw new Error(`function ${name}() not found`)
  const end = src.indexOf('\n}', start)
  if (end < 0) throw new Error(`unterminated ${name}()`)
  return src.slice(start, end + 2)
}

// The scheduled-task registry hooks are called from the refresh
// loop; with no built CLI in the fixture they only print a warning.
const FUNCS = ['_seed_report', 'render_seed_template', 'render_seeded_task_config', 'render_seed_stream', 'seed_copy_is_untouched', 'render_seed_file', 'seed_en_file', 'seed_copy_is_untouched_any', 'seed_refresh_dir_lang', 'sched_pre_verify_once',
  'refresh_one_seed_file', 'refresh_untouched_seeds', 'run_seed_refresh', 'seed_refresh_groups', 'seed_tracked_files',
  'register_seeded_schedules', 'sched_task_verified_ok', 'sched_task_all_shipped', 'register_refreshed_schedule']
  .map((n) => sliceShellFn(SHELL_SRC, n))
  .join('\n')

function git(dir: string, args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
}

/** A throwaway install: a git repo with a seed history, plus a ~/.claude tree. */
function makeFixture() {
  const base = mkdtempSync(join(tmpdir(), 'seedrefresh-'))
  const install = join(base, 'install')
  const home = join(base, 'home')
  mkdirSync(join(install, 'seed-skills', 'demo'), { recursive: true })
  mkdirSync(join(install, 'seed-scheduled-tasks', 'demo-task'), { recursive: true })
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
  mkdirSync(join(home, '.claude', 'scheduled-tasks'), { recursive: true })
  writeFileSync(join(install, '.env'), 'MAIN_AGENT_ID=marveen\nBOT_NAME=Marveen\nOWNER_NAME=Szabolcs\nWEB_PORT=3420\n')

  git(install, ['init', '-q'])
  git(install, ['config', 'user.email', 'test@example.invalid'])
  git(install, ['config', 'user.name', 'test'])

  const skill = join(install, 'seed-skills', 'demo', 'SKILL.md')
  const task = join(install, 'seed-scheduled-tasks', 'demo-task', 'SKILL.md')
  const versions = ['v1 shipped\n', 'v2 shipped\n', 'v3 shipped (current)\n']
  const taskVersions = ['task v1 {{MAIN_AGENT_ID}}\n', 'task v2 {{MAIN_AGENT_ID}}\n', 'task v3 {{MAIN_AGENT_ID}}\n']
  for (let i = 0; i < versions.length; i++) {
    writeFileSync(skill, versions[i])
    writeFileSync(task, taskVersions[i])
    git(install, ['add', 'seed-skills/demo/SKILL.md', 'seed-scheduled-tasks/demo-task/SKILL.md'])
    git(install, ['commit', '-q', '-m', `v${i + 1}`])
  }
  return { base, install, home, versions, taskVersions }
}

function runRefresh(install: string, home: string): { out: string; code: number } {
  const script = join(install, 'probe.sh')
  writeFileSync(script, [
    'set -u',
    'GREEN=""; NC=""; ORANGE=""',
    `INSTALL_DIR="${install}"`,
    `HOME="${home}"`,
    'MAIN_AGENT_ID=""; BOT_NAME=""; OWNER_NAME=""; WEB_PORT=""',
    FUNCS,
    'run_seed_refresh',
  ].join('\n') + '\n')
  try {
    return { out: execFileSync('bash', [script], { encoding: 'utf-8' }).trim(), code: 0 }
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number }
    return { out: `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim(), code: err.status ?? -1 }
  }
}

describe('seed refresh touches only provably untouched copies', () => {
  it('refreshes a copy that matches the CURRENT shipped version', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[2])
      expect(runRefresh(f.install, f.home).code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('refreshes a copy that matches an OLDER shipped version (two releases behind)', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[0])   // untouched, but ancient
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
      expect(r.out).toMatch(/frissitve: 1/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('NEVER overwrites a locally modified copy -- the failure that would be silent', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      const edited = f.versions[1] + '# the operator added this line\n'
      writeFileSync(join(dir, 'SKILL.md'), edited)
      const r = runRefresh(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)   // byte-for-byte
      expect(r.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('a one-character edit is enough to be left alone', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      const edited = f.versions[2].replace('current', 'currenT')
      writeFileSync(join(dir, 'SKILL.md'), edited)
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('handles the TEMPLATED task copies in rendered form', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), 'task v1 marveen\n')          // rendered v1, untouched
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe('task v3 marveen\n')
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('without MAIN_AGENT_ID the templated groups are skipped, the verbatim skills are still refreshed', () => {
    // DOCKERSEEDREFRESH1108 (a mutant of the gate survived): a copy rendered with an EMPTY agent id would compare equal
    // to an empty-id render, so only the gate keeps it from being rewritten.
    const f = makeFixture()
    try {
      writeFileSync(join(f.install, '.env'), 'BOT_NAME=Marveen\nOWNER_NAME=Szabolcs\nWEB_PORT=3420\n')
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), 'task v1 \n')
      const skill = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), f.versions[0])
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe('task v1 \n')
      expect(readFileSync(join(skill, 'SKILL.md'), 'utf-8')).toBe(f.versions[2])
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('leaves a modified TEMPLATED copy alone too', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'scheduled-tasks', 'demo-task')
      mkdirSync(dir, { recursive: true })
      const edited = 'task v1 marveen\n# operator note\n'
      writeFileSync(join(dir, 'SKILL.md'), edited)
      runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('never visits a skill the operator authored (no seed source)', () => {
    const f = makeFixture()
    try {
      const mine = join(f.home, '.claude', 'skills', 'my-own-skill')
      mkdirSync(mine, { recursive: true })
      writeFileSync(join(mine, 'SKILL.md'), 'my own content\n')
      runRefresh(f.install, f.home)
      expect(readFileSync(join(mine, 'SKILL.md'), 'utf-8')).toBe('my own content\n')
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('does not create a directory that was never seeded here', () => {
    const f = makeFixture()
    try {
      runRefresh(f.install, f.home)   // no demo/ in the target at all
      // assert on the DIRECTORY, not just the file: a mutation that mkdir -p'd
      // the target still left the file absent, so a file-only check passed
      // while the guard was gone (mutation control, 2026-08-04).
      expect(existsSync(join(f.home, '.claude', 'skills', 'demo'))).toBe(false)
      expect(existsSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(false)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('is idempotent: a second pass changes nothing and reports nothing', () => {
    const f = makeFixture()
    try {
      const dir = join(f.home, '.claude', 'skills', 'demo')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), f.versions[0])
      runRefresh(f.install, f.home)
      const after1 = readFileSync(join(dir, 'SKILL.md'), 'utf-8')
      const second = runRefresh(f.install, f.home)
      expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(after1)
      expect(second.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})

describe('the refresh runs where it can reach an already-current machine', () => {
  it('is called before the up-to-date early exit', () => {
    const lines = UPDATE.split('\n')
    const call = lines.findIndex((l) => /^run_seed_refresh$/.test(l)) + 1
    const branch = lines.findIndex((l) => l.includes('if [ "$OLD_VERSION" = "$NEW_VERSION" ]')) + 1
    expect(call).toBeGreaterThan(0)
    expect(call).toBeLessThan(branch)
  })

  it('does not touch CLAUDE.md -- that refresh stays behind its own flag', () => {
    const fn = sliceShellFn(SHELL_SRC, 'run_seed_refresh') + sliceShellFn(SHELL_SRC, 'seed_refresh_groups') + sliceShellFn(SHELL_SRC, 'refresh_untouched_seeds')
    expect(fn).not.toMatch(/CLAUDE\.md/)
    expect(UPDATE).toMatch(/REGEN_CLAUDEMD/)   // the flag still exists, unchanged
  })
})

// DOCKERSEEDREFRESH1108: the rules live in scripts/lib/seed-refresh.sh. update.sh loads it BEFORE the pull, so the run
// that pulls keeps the old update.sh with the old lib (the pull-run invariant of seed-lang-en); a torn checkout without
// the lib skips the refresh only, with one line, instead of dying under set -e.
describe('the shared seed-refresh lib (DOCKERSEEDREFRESH1108)', () => {
  it('update.sh sources the lib before the pull, guarded, and the lib defines functions only', () => {
    const lines = UPDATE.split('\n')
    const src = lines.findIndex((l) => l.trim() === '. "$INSTALL_DIR/scripts/lib/seed-refresh.sh" || true')
    const guard = lines.findIndex((l) => l === 'if [ -f "$INSTALL_DIR/scripts/lib/seed-refresh.sh" ]; then')
    const pull = lines.findIndex((l) => l.includes('git pull --ff-only origin "$CURRENT_BRANCH"'))
    expect(guard).toBeGreaterThan(0)
    expect(src).toBe(guard + 2)
    expect(pull).toBeGreaterThan(src)
    // Sourcing it sets no variable and prints nothing, under set -eu (measured by execution, not by reading the text).
    const lib = join(ROOT, 'scripts', 'lib', 'seed-refresh.sh')
    const probe = `set -eu\nb="$(compgen -v | grep -v '^_$' | sort)"\n. ${JSON.stringify(lib)}\na="$(compgen -v | grep -v '^_$' | grep -vx 'b' | sort)"\n[ "$a" = "$b" ] && echo same\ndeclare -F | awk '{print $3}' | sort | tr '\\n' ' '`
    // LC_ALL=C: `sort` collates by locale, and under e.g. hu_HU.UTF-8 or en_US.UTF-8 the leading underscore is
    // ignored, so '_seed_report' lands after 'seed_refresh_groups' and the expected (byte-order) list mismatches.
    const out = execFileSync('bash', ['-c', probe], { encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C' } })
    expect(out.split('\n')[0]).toBe('same')
    expect(out.split('\n')[1].trim().split(' ')).toEqual(['_seed_report' /* DOCKERUX1118: the optional report hook's caller */, 'refresh_one_seed_file', 'refresh_untouched_seeds', 'register_refreshed_schedule', 'render_persona_file', 'render_seed_file', 'render_seed_stream',
      'render_seed_template', 'render_seeded_task_config', 'sched_pre_verify_once', 'sched_task_all_shipped', 'seed_copy_is_untouched_any', 'seed_en_file',
      'seed_refresh_dir_lang', 'seed_refresh_groups'])
  })

  it('without the lib run_seed_refresh prints one line and returns 0; nothing under ~/.claude changes', () => {
    const f = makeFixture()
    try {
      mkdirSync(join(f.home, '.claude', 'skills', 'demo'), { recursive: true })
      writeFileSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'), f.versions[0])
      const before = readFileSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf-8')
      const fn = sliceShellFn(UPDATE, 'run_seed_refresh')
      const out = execFileSync('bash', ['-c', `set -eu\nGREEN=""; NC=""; ORANGE=""\nINSTALL_DIR=${JSON.stringify(f.install)}\n${fn}\nrun_seed_refresh\necho rc=$?`],
        { env: { ...process.env, HOME: f.home }, encoding: 'utf-8' })
      expect(out).toBe(`  seed refresh skipped: ${f.install}/scripts/lib/seed-refresh.sh is missing\nrc=0\n`)
      expect(readFileSync(join(f.home, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf-8')).toBe(before)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})

// SEEDREFRESH826: the TOP-LEVEL scheduled-tasks/ dir was a one-shot seed --
// ensureDefaultScheduledTasks copies missing dirs at boot, update.sh never
// refreshed them, so every shipped fix reached new installs only (measured:
// 5/5 live seeded copies drifted on the reference host). Same untouched-only
// rule, plus the {{PROJECT_ROOT}} alias the node seeder resolves.
describe('top-level scheduled-tasks/ refresh (SEEDREFRESH826)', () => {
  function makeTopLevelFixture() {
    const base = mkdtempSync(join(tmpdir(), 'seedrefresh-top-'))
    const install = join(base, 'install')
    const home = join(base, 'home')
    mkdirSync(join(install, 'scheduled-tasks', 'demo-top'), { recursive: true })
    mkdirSync(join(home, '.claude', 'scheduled-tasks'), { recursive: true })
    git(install, ['init', '-q'])
    git(install, ['config', 'user.email', 'test@example.invalid'])
    git(install, ['config', 'user.name', 'test'])
    const task = join(install, 'scheduled-tasks', 'demo-top', 'SKILL.md')
    const versions = [
      'top v1: cat {{PROJECT_ROOT}}/DREAM.md ({{MAIN_AGENT_ID}})\n',
      'top v2: cat {{PROJECT_ROOT}}/DREAM.md ({{MAIN_AGENT_ID}})\n',
    ]
    for (let i = 0; i < versions.length; i++) {
      writeFileSync(task, versions[i])
      git(install, ['add', 'scheduled-tasks/demo-top/SKILL.md'])
      git(install, ['commit', '-q', '-m', `top v${i + 1}`])
    }
    // What the NODE seeder wrote at install time: v1 with PROJECT_ROOT and
    // MAIN_AGENT_ID resolved -- exactly the on-disk shape update.sh meets.
    const rendered = (s: string) => s.replaceAll('{{PROJECT_ROOT}}', install).replaceAll('{{MAIN_AGENT_ID}}', 'marveen')
    const liveDir = join(home, '.claude', 'scheduled-tasks', 'demo-top')
    mkdirSync(liveDir, { recursive: true })
    return { base, install, home, versions, rendered, livePath: join(liveDir, 'SKILL.md') }
  }

  function runRefreshAsMain(install: string, home: string): { out: string; code: number } {
    const script = join(install, 'probe-top.sh')
    writeFileSync(script, [
      'set -u',
      'GREEN=""; NC=""; ORANGE=""',
      `INSTALL_DIR="${install}"`,
      `HOME="${home}"`,
      'MAIN_AGENT_ID="marveen"; BOT_NAME="Bot"; OWNER_NAME="Owner"; WEB_PORT="3420"',
      FUNCS,
      'run_seed_refresh',
    ].join('\n') + '\n')
    try {
      return { out: execFileSync('bash', [script], { encoding: 'utf-8' }).trim(), code: 0 }
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      return { out: `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim(), code: err.status ?? -1 }
    }
  }

  it('an untouched node-seeded copy (old version, PROJECT_ROOT resolved) is refreshed to current', () => {
    const f = makeTopLevelFixture()
    try {
      writeFileSync(f.livePath, f.rendered(f.versions[0]))
      const r = runRefreshAsMain(f.install, f.home)
      expect(r.code).toBe(0)
      const after = readFileSync(f.livePath, 'utf-8')
      expect(after).toBe(f.rendered(f.versions[1]))
      expect(after).not.toContain('{{PROJECT_ROOT}}') // the alias renders, not leaks
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('a locally modified top-level task copy survives byte-for-byte', () => {
    const f = makeTopLevelFixture()
    try {
      const edited = f.rendered(f.versions[0]) + '# helyi tanulsag, nem veszhet el\n'
      writeFileSync(f.livePath, edited)
      const r = runRefreshAsMain(f.install, f.home)
      expect(r.code).toBe(0)
      expect(readFileSync(f.livePath, 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('RED-BEFORE property: without the new source line, the top-level dir is out of scope', () => {
    // The pre-fix run_seed_refresh listed only seed-skills + seed-scheduled-tasks;
    // this pins that the fix is the source line, not an accident of the fixture.
    expect(FUNCS).toContain('refresh_untouched_seeds "scheduled-tasks"')
  })
})

// #2285: the dashboard seeder (copyTaskConfigWithAgentRewrite) writes a top-level
// task-config.json with "agent" set to MAIN_AGENT_ID, re-serialised, and no
// placeholder substitution. The refresh compared against the placeholder render,
// which kept the shipped literal "agent": "marveen": on any other MAIN_AGENT_ID an
// untouched config never matched, so a shipped config fix never arrived while its
// SKILL.md did.
describe('top-level task-config.json on a non-default MAIN_AGENT_ID (#2285)', () => {
  const v1 = { name: 'demo-cfg', type: 'dream-engine', schedule: '7 2 * * *', agent: 'marveen', note: '{{PROJECT_ROOT}}/x' }
  const v2 = { ...v1, type: 'heartbeat' }
  // Exactly what copyTaskConfigWithAgentRewrite writes.
  const seeded = (cfg: Record<string, unknown>, agent: string) => JSON.stringify({ ...cfg, agent }, null, 2) + '\n'

  function makeCfgFixture() {
    const base = mkdtempSync(join(tmpdir(), 'seedrefresh-cfg-'))
    const install = join(base, 'install')
    const home = join(base, 'home')
    const src = join(install, 'scheduled-tasks', 'demo-cfg')
    mkdirSync(src, { recursive: true })
    git(install, ['init', '-q'])
    git(install, ['config', 'user.email', 'test@example.invalid'])
    git(install, ['config', 'user.name', 'test'])
    for (const [i, cfg] of [v1, v2].entries()) {
      // The shipped files are 2-space JSON with the literal default agent.
      writeFileSync(join(src, 'task-config.json'), JSON.stringify(cfg, null, 2) + '\n')
      git(install, ['add', 'scheduled-tasks/demo-cfg/task-config.json'])
      git(install, ['commit', '-q', '-m', `cfg v${i + 1}`])
    }
    const liveDir = join(home, '.claude', 'scheduled-tasks', 'demo-cfg')
    mkdirSync(liveDir, { recursive: true })
    return { base, install, home, livePath: join(liveDir, 'task-config.json') }
  }

  function runAs(install: string, home: string, agent: string): { out: string; code: number } {
    const script = join(install, 'probe-cfg.sh')
    writeFileSync(script, [
      'set -u',
      'GREEN=""; NC=""; ORANGE=""',
      `INSTALL_DIR="${install}"`,
      `HOME="${home}"`,
      `MAIN_AGENT_ID="${agent}"; BOT_NAME="Bot"; OWNER_NAME="Owner"; WEB_PORT="3420"`,
      FUNCS,
      'run_seed_refresh',
    ].join('\n') + '\n')
    try {
      return { out: execFileSync('bash', [script], { encoding: 'utf-8' }).trim(), code: 0 }
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number }
      return { out: `${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim(), code: err.status ?? -1 }
    }
  }

  for (const agent of ['jarvis', 'marveen']) {
    it(`an untouched seeded config is refreshed on MAIN_AGENT_ID=${agent}, agent kept, nothing substituted`, () => {
      const f = makeCfgFixture()
      try {
        writeFileSync(f.livePath, seeded(v1, agent))
        const r = runAs(f.install, f.home, agent)
        expect(r.code).toBe(0)
        const after = readFileSync(f.livePath, 'utf-8')
        expect(after).toBe(seeded(v2, agent))
        expect(JSON.parse(after).agent).toBe(agent)
        expect(after).toContain('{{PROJECT_ROOT}}/x') // the node seeder substitutes nothing in a config
      } finally {
        rmSync(f.base, { recursive: true, force: true })
      }
    })
  }

  it('a hand-edited config (schedule changed) stays byte-for-byte on a non-default MAIN_AGENT_ID', () => {
    const f = makeCfgFixture()
    try {
      const edited = seeded({ ...v1, schedule: '30 3 * * *' }, 'jarvis')
      writeFileSync(f.livePath, edited)
      const r = runAs(f.install, f.home, 'jarvis')
      expect(r.code).toBe(0)
      expect(readFileSync(f.livePath, 'utf-8')).toBe(edited)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })

  it('an already-current config is not rewritten (idempotent, no refresh counted)', () => {
    const f = makeCfgFixture()
    try {
      writeFileSync(f.livePath, seeded(v2, 'jarvis'))
      const r = runAs(f.install, f.home, 'jarvis')
      expect(r.code).toBe(0)
      expect(r.out).not.toMatch(/frissitve: [1-9]/)
    } finally {
      rmSync(f.base, { recursive: true, force: true })
    }
  })
})
