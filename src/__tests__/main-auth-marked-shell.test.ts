// SUBMARKER1217: the three shell launch paths honour the subscription marker. The marker gate and the marked config
// branch are RUN as shipped (sliced out of channels.sh, channel-watchdog.sh and stuck-modal-guard.sh) against a
// throwaway install dir, and their place before anything is killed is pinned in the source.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const REPO = process.cwd()
const readSh = (f: string) => readFileSync(join(REPO, 'scripts', f), 'utf-8')
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'mauth-sh-')); dirs.push(d); return d }

/** The text from `start` up to and including the first `end` after it; both must be there exactly once. */
function slice(src: string, start: string, end: string): string {
  const a = src.indexOf(start)
  expect(a, start).toBeGreaterThan(-1)
  expect(src.indexOf(start, a + 1), `${start} (twice)`).toBe(-1)
  const b = src.indexOf(end, a)
  expect(b, end).toBeGreaterThan(a)
  return src.slice(a, b + end.length)
}
const quoteFn = (src: string) => slice(src, 'sh_single_quote() {', '}\n')

type Run = { out: string; rc: number; log: string }
function run(script: string, install: string, args: string[]): Run {
  const store = join(install, 'store')
  let out = ''
  let rc = 0
  try {
    out = execFileSync('/bin/bash', ['-c', script, 'bash', install, store, ...args], {
      encoding: 'utf-8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string }
    rc = err.status
    out = err.stdout + err.stderr
  }
  const logFile = join(store, 'channels-failures.log')
  return { out, rc, log: existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '' }
}
function install(marker: 'none' | 'file' | 'dangling'): string {
  const d = tmp()
  execFileSync('mkdir', ['-p', join(d, 'store')])
  if (marker === 'file') writeFileSync(join(d, '.env.sub-required'), 'a'.repeat(64) + '\n')
  if (marker === 'dangling') symlinkSync(join(d, 'nowhere'), join(d, '.env.sub-required'))
  return d
}

describe('channels.sh', () => {
  const sh = readSh('channels.sh')
  // each slice ends on the next comment line (a no-op in bash), so a mutant of the last statement still runs
  const gate = slice(sh, '# SUBMARKER1217: a subscription marker (<install>/.env.sub-required, the sha256', '# Re-seed hasCompletedOnboarding')
  const rewrite = slice(sh, '  # SUBMARKER1217: a marked launch (see the subscription marker gate below)', '  # SUBMARKER1217: the marker gate below will refuse this launch')
  const refusing = slice(sh, '  # SUBMARKER1217: the marker gate below will refuse this launch', '  # LOUD REGRESSION GUARD')
  const guard = slice(sh, '  # LOUD REGRESSION GUARD', '  # Custom provider env for the main agent')
  // $3 effective, $4 conflict, $5 applied: what the main-auth parse block sets
  const runGate = (inst: string, eff: string, conflict: string, applied: string, kept = '') => run(
    `INSTALL_DIR="$1"; MAIN_AUTH_EFFECTIVE="$3"; MAIN_AUTH_CONFLICT="$4"; MAIN_AUTH_APPLIED="$5"; _ma_kept="$6"\n${gate}\necho reached`,
    inst, [eff, conflict, applied, kept])
  // the kept branch of the main-auth parse block (the vault unreadable in api mode): up to its closing fi
  const kept = slice(sh, '    if [ "$MAIN_AUTH_EFFECTIVE" = kept ]; then\n', '\n    fi\n')
  const prov = slice(sh, '  # SUBMARKER1217: a marked launch runs on its token only', '    unset _cp_env _cp_rc _cp_cfg_dir\n  fi\n')

  it('no marker: the launch goes on whatever main-auth said, and nothing is logged', () => {
    for (const [eff, conflict, applied] of [['', '', ''], ['subscription', '-', '1'], ['stopped', 'marker-token', '']]) {
      const inst = install('none')
      expect(runGate(inst, eff, conflict, applied)).toEqual({ out: 'reached\n', rc: 0, log: '' })
    }
  })
  it('a marked launch whose files landed goes on', () => {
    expect(runGate(install('file'), 'marked', '-', '1')).toEqual({ out: 'reached\n', rc: 0, log: '' })
  })
  const refused: Array<[string, string, string, string, string]> = [
    ['a stop names its reason', 'stopped', 'marker-token', '1', 'marker-token'],
    ['the api-mode stop', 'stopped', 'marker-api-mode', '1', 'marker-api-mode'],
    ['no answer (no node, no dist): undecided', '', '', '', 'marker-undecided'],
    ['an unmarked answer with a non-marker conflict: undecided', 'subscription', 'own-login', '1', 'marker-undecided'],
    ['an answer whose conflict is a bare "marker-": undecided', 'subscription', 'marker-', '1', 'marker-undecided'],
    ['marked, but its files did not land: write-failed', 'marked', '-', '', 'marker-write-failed'],
  ]
  for (const [name, eff, conflict, applied, reason] of refused) {
    it(`refused before anything is touched: ${name}`, () => {
      const r = runGate(install('file'), eff, conflict, applied)
      expect(r.rc).toBe(4)
      expect(r.out).toBe(`channels.sh: subscription marker: launch stopped (${reason}), the main session is not started\n`)
      expect(r.log).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d channels\\.sh: subscription marker: launch stopped \\(${reason}\\), the main session is not started\\n$`))
    })
  }
  it('a dangling symlink is a marker too', () => {
    expect(runGate(install('dangling'), '', '', '').rc).toBe(4)
  })
  it('the guard-quieting test is the gate itself: refusing exactly when the gate exits 4', () => {
    let n = 0
    for (const m of ['none', 'file', 'dangling'] as const) {
      for (const eff of ['', 'marked', 'stopped', 'subscription', 'api']) {
        for (const applied of ['', '1']) {
          for (const k of ['', '1']) {
            const inst = install(m)
            const r = run(`INSTALL_DIR="$1"; MAIN_AUTH_EFFECTIVE="$3"; MAIN_AUTH_APPLIED="$4"; _ma_kept="$5"\n${refusing}\nprintf '%s' "$_sm_refusing"`, inst, [eff, applied, k])
            expect(r.out === '1', `${m}/${eff}/${applied}/${k}`).toBe(runGate(inst, eff, 'marker-token', applied, k).rc === 4)
            n++
          }
        }
      }
    }
    expect(n).toBe(60)
  })
  it('the shared-root guard: quiet on a launch the marker gate refuses, as before otherwise (an isolated dir that was lost)', () => {
    const runGuard = (inst: string, eff: string, applied: string) => {
      mkdirSync(join(inst, '.channels-config'))
      return run(`INSTALL_DIR="$1"; CFG_ENV=""; MAIN_AUTH_EFFECTIVE="$3"; MAIN_AUTH_APPLIED="$4"; _ma_kept=""\n${refusing}\n${guard}\nprintf 'reached|%s' "\${_sm_refusing-unset}"`, inst, [eff, applied])
    }
    const quiet = runGuard(install('file'), 'stopped', '1')
    expect(quiet).toEqual({ out: 'reached|unset', rc: 0, log: '' })
    // the marked launch that goes on, and an unmarked one: the warning as before (and only the api mode is quiet)
    for (const [m, eff] of [['file', 'marked'], ['none', 'subscription'], ['none', 'stopped']] as const) {
      const loud = runGuard(install(m), eff, '1')
      expect(loud.out, `${m}/${eff}`).toBe('reached|unset')
      expect(loud.log).toMatch(/channels\.sh: WARN main-agent starting on SHARED ~\/\.claude although isolated dir .*\.channels-config exists/)
    }
    expect(runGuard(install('none'), 'api', '1').log).toBe('')
    expect(guard.match(/\n  if \[ -z "\$\{_sm_refusing:-\}" \] && \[ -z "\$CFG_ENV" \] && /g)?.length).toBe(2)
  })
  it('a kept answer is refused even when it reads marked back: undecided, not write-failed; unmarked it goes on', () => {
    const r = runGate(install('file'), 'marked', 'vault-unreadable', '1', '1')
    expect(r.rc).toBe(4)
    expect(r.out).toBe('channels.sh: subscription marker: launch stopped (marker-undecided), the main session is not started\n')
    expect(runGate(install('none'), 'marked', 'vault-unreadable', '1', '1')).toEqual({ out: 'reached\n', rc: 0, log: '' })
    const after = run(`INSTALL_DIR="$1"; MAIN_AUTH_EFFECTIVE=marked; MAIN_AUTH_APPLIED=1; _ma_kept=1\n${gate}\nprintf '%s' "\${_ma_kept-unset}"`, install('none'), [])
    expect(after.out).toBe('unset')
  })
  it('EXECUTED: the previous launch was marked, the vault is unreadable now (kept): the marked files are not reused', () => {
    const inst = install('file')
    writeFileSync(join(inst, 'store', '.channels-pane-auth'), 'x\n')
    writeFileSync(join(inst, 'store', '.main-auth-launched'), '{\n  "configured": "api",\n  "effective": "marked"\n}\n')
    const script = `INSTALL_DIR="$1"; _node_bin="$1/node-stub"; _ma_kept=""; MAIN_AUTH_EFFECTIVE=kept; MAIN_AUTH_CONFLICT=vault-unreadable; MAIN_AUTH_APPLIED=1; _cfg_dir=""; CUSTOM_PROVIDER_ENV=""; MODEL_FLAG=""\n`
      + `${kept}\n${prov}\n${gate}\nprintf 'reached|%s\\n' "$CUSTOM_PROVIDER_ENV"`
    provSetup(inst)
    const r = run(script, inst, [])
    expect(r.rc).toBe(4)
    expect(r.out).toBe('channels.sh: subscription marker: launch stopped (marker-undecided), the main session is not started\n')
    expect(r.log).toContain('channels.sh: WARN main-auth: the vault is unreadable in api mode')
    expect(provCalls(inst)).toBe('')
    // CONTROL: the same kept files, no marker on disk: an unmarked launch, the previous launch's answer and the
    // custom provider looked up as before
    const none = install('none')
    writeFileSync(join(none, 'store', '.channels-pane-auth'), 'x\n')
    writeFileSync(join(none, 'store', '.main-auth-launched'), '{\n  "effective": "marked"\n}\n')
    provSetup(none)
    expect(run(script, none, []).out).toBe('reached|export ANTHROPIC_BASE_URL=https://p.invalid && \n')
    expect(provCalls(none)).toBe('called \n')
  })
  // a node stub in place of the custom-provider helper: it records the call and answers a provider prefix on fd 3
  const provSetup = (inst: string) => {
    mkdirSync(join(inst, 'dist', 'web'), { recursive: true })
    writeFileSync(join(inst, 'dist', 'web', 'custom-providers.js'), '')
    const node = join(inst, 'node-stub')
    writeFileSync(node, `#!/bin/sh\necho "called $2" >> "${inst}/provider-calls"\nprintf 'export ANTHROPIC_BASE_URL=https://p.invalid && ' >&3\n`)
    chmodSync(node, 0o755)
    return node
  }
  const provCalls = (inst: string) => existsSync(join(inst, 'provider-calls')) ? readFileSync(join(inst, 'provider-calls'), 'utf-8') : ''
  const runProv = (inst: string, eff: string, keptAnswer = '') => {
    const node = provSetup(inst)
    const r = run(`INSTALL_DIR="$1"; _node_bin="$3"; MAIN_AUTH_EFFECTIVE="$4"; _ma_kept="$5"; _cfg_dir=""; CUSTOM_PROVIDER_ENV=""; MODEL_FLAG="--model m"\n${prov}\nprintf 'reached|%s|%s' "$CUSTOM_PROVIDER_ENV" "$MODEL_FLAG"`, inst, [node, eff, keptAnswer])
    return { ...r, calls: provCalls(inst) }
  }
  it('the custom provider: looked up and injected unmarked; with a fresh marked answer or a marker on disk never looked up', () => {
    // unmarked, and a kept answer re-read as marked with no marker on disk (the previous launch's, not this one's)
    for (const [eff, k] of [['subscription', ''], ['marked', '1']] as const) {
      const on = runProv(install('none'), eff, k)
      expect(on.out, `${eff}/${k}`).toBe('reached|export ANTHROPIC_BASE_URL=https://p.invalid && |')
      expect(on.calls).toBe('called \n')
      expect(on.log).toContain('channels.sh: main-agent custom-provider env injected')
    }
    expect(runProv(install('file'), 'marked', '1')).toEqual({ out: 'reached||--model m', rc: 0, log: '', calls: '' })
    for (const [m, eff] of [['file', 'marked'], ['file', ''], ['file', 'stopped'], ['dangling', ''], ['none', 'marked']] as const) {
      const off = runProv(install(m), eff)
      expect(off, `${m}/${eff}`).toEqual({ out: 'reached||--model m', rc: 0, log: '', calls: '' })
    }
  })
  it('a marked launch keeps only the config dir in CFG_ENV; anything else leaves CFG_ENV as it was', () => {
    const script = `${quoteFn(sh)}CFG_ENV="$3"; _cfg_dir="$4"; MAIN_AUTH_EFFECTIVE="$5"; _ma_kept="$6"\n${rewrite}\nprintf '%s' "$CFG_ENV"`
    const plan = `export CLAUDE_CONFIG_DIR='/cfg dir' && _plan_token="$(node x)" && export CLAUDE_CODE_OAUTH_TOKEN="$_plan_token" && `
    expect(run(script, tmp(), [plan, '/cfg dir', 'marked']).out).toBe(`export CLAUDE_CONFIG_DIR='/cfg dir' && `)
    expect(run(script, tmp(), ['', '', 'marked']).out).toBe('')
    expect(run(script, tmp(), [plan, '/cfg dir', 'subscription']).out).toBe(plan)
    // a kept answer re-read as marked is the previous launch's: the config branch stays as it was
    expect(run(script, tmp(), [plan, '/cfg dir', 'marked', '1']).out).toBe(plan)
  })
  it('order: the rewrite after the main-auth answer, the gate after the node block and before the old session is killed', () => {
    const parse = sh.indexOf('    MAIN_AUTH_APPLIED=1\n')
    expect(parse).toBeGreaterThan(-1)
    expect(sh.indexOf(rewrite)).toBeGreaterThan(parse)
    expect(sh.indexOf(rewrite)).toBeLessThan(sh.indexOf('  # LOUD REGRESSION GUARD'))
    expect(sh.indexOf(refusing)).toBe(sh.indexOf(rewrite) + rewrite.length - '  # SUBMARKER1217: the marker gate below will refuse this launch'.length)
    expect(sh.indexOf(guard)).toBeLessThan(sh.indexOf(prov))
    expect(sh.indexOf(gate)).toBeGreaterThan(sh.indexOf('\nunset _node_bin\n'))
    expect(sh.indexOf(gate)).toBeLessThan(sh.indexOf('$TMUX kill-session -t "=$SESSION:"'))
    expect(sh.indexOf(prov)).toBeGreaterThan(parse)
    expect(sh.indexOf(prov)).toBeLessThan(sh.indexOf(gate))
    expect(sh.indexOf(kept)).toBeGreaterThan(sh.indexOf('  _ma_mode=""; _ma_dir=""; _ma_kept=""\n'))
    expect(sh.indexOf('  _ma_mode=""; _ma_dir=""; _ma_kept=""\n')).toBeGreaterThan(-1)
  })
})

describe.each([
  ['channel-watchdog.sh', '', 'exit 0'],
  ['stuck-modal-guard.sh', '  ', 'return 0'],
])('%s', (file, ind, stop) => {
  const sh = readSh(file)
  // each slice ends on the next comment line (a no-op in bash), so a mutant of the last statement still runs
  const verdict = slice(sh, `${ind}  # SUBMARKER1217: the verdict for the subscription marker gate below`, `${ind}  # SUBMARKER1217: a marked respawn runs on its token only`)
  const prov = slice(sh, `${ind}  # SUBMARKER1217: a marked respawn runs on its token only`, `log "main-agent custom-provider env injected"\n${ind}    fi\n${ind}  fi\n`)
  const gate = file === 'channel-watchdog.sh'
    ? slice(sh, '# SUBMARKER1217: a subscription marker (<install>/.env.sub-required) pins the main pane', 'unset _sm_eff _sm_conflict\n')
    : slice(sh, '  # SUBMARKER1217: the subscription marker gate (see channel-watchdog.sh)', '  # FLEETVENV923')
  const name = file.replace('.sh', '')
  // $3 CFG_ENV, $4 _cfg_dir, $5 the main-auth contract line (or ''); a function, so the guard's `return` works too
  const runBoth = (inst: string, cfg: string, line: string) => run(
    `set -u\nlog() { echo "LOG $*"; }\n${quoteFn(sh)}INSTALL_DIR="$1"; STORE="$2"\n`
    + `f() {\nlocal _sm_eff="" _sm_conflict=""; CFG_ENV="$3"; _cfg_dir="$4"; _ma_line="$5"\n${verdict}\n${gate}\nprintf 'reached|%s\\n' "$CFG_ENV"\n}\nf "$@"`,
    inst, [cfg, '/cfg', line])
  const PLAN = `export CLAUDE_CONFIG_DIR='/cfg' && _plan_token="$(node x)" && `
  const line = (eff: string, conflict: string) => `main-auth\tshared\t${eff}\t${conflict}\t-`

  it('no marker: the respawn goes on with its config branch as it was, nothing logged', () => {
    for (const l of ['', line('subscription', '-'), line('stopped', 'marker-token')]) {
      expect(runBoth(install('none'), PLAN, l)).toEqual({ out: `reached|${PLAN}\n`, rc: 0, log: '' })
    }
  })
  it('marked: the respawn goes on, its config branch is the config dir only', () => {
    expect(runBoth(install('file'), PLAN, line('marked', '-'))).toEqual({ out: `reached|export CLAUDE_CONFIG_DIR='/cfg' && \n`, rc: 0, log: '' })
    expect(runBoth(install('file'), '', line('marked', '-')).out).toBe('reached|\n')
  })
  const refused: Array<[string, string, string]> = [
    ['a stop names its reason', line('stopped', 'marker-own-login'), 'marker-own-login'],
    ['no answer: undecided', '', 'marker-undecided'],
    ['an unmarked answer: undecided', line('subscription', 'plan-token'), 'marker-undecided'],
  ]
  for (const [title, l, reason] of refused) {
    it(`no respawn, the running session kept: ${title}`, () => {
      const r = runBoth(install('file'), PLAN, l)
      expect(r.rc).toBe(0)
      expect(r.out).toBe(`LOG subscription marker: respawn refused (${reason}) -- NO respawn, the running session is left as it is\n`)
      expect(r.log).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d ${name}\\.sh: subscription marker: respawn refused \\(${reason}\\), the running session is kept\\n$`))
    })
  }
  it('a dangling symlink is a marker too', () => {
    expect(runBoth(install('dangling'), PLAN, '').out).toContain('respawn refused (marker-undecided)')
  })
  // a stub provider helper in the install dir: it records the call and answers a provider prefix
  const runProv = (inst: string, eff: string) => {
    mkdirSync(join(inst, 'scripts'), { recursive: true })
    writeFileSync(join(inst, 'scripts', 'main-custom-provider-env.sh'),
      'main_custom_provider_env() { echo "called $3" >> "$1/provider-calls"; printf "export ANTHROPIC_BASE_URL=https://p.invalid && "; }\n')
    const r = run(`set -u\nlog() { echo "LOG $*"; }\nINSTALL_DIR="$1"; STORE="$2"; NODE_BIN=/nonexistent/node; MODEL_FLAG="--model m"; CUSTOM_PROVIDER_ENV=""\n`
      + `f() {\nlocal _sm_eff="$3"; CFG_ENV=""; _cfg_dir=""\n${prov}\nprintf 'reached|%s|%s' "$CUSTOM_PROVIDER_ENV" "$MODEL_FLAG"\n}\nf "$@"`, inst, [eff])
    const calls = existsSync(join(inst, 'provider-calls')) ? readFileSync(join(inst, 'provider-calls'), 'utf-8') : ''
    return { ...r, calls }
  }
  it('the custom provider: looked up and injected unmarked; with a marked verdict or a marker on disk never looked up', () => {
    expect(runProv(install('none'), 'subscription')).toEqual({
      out: 'LOG main-agent custom-provider env injected\nreached|export ANTHROPIC_BASE_URL=https://p.invalid && |', rc: 0, log: '', calls: 'called \n' })
    for (const [m, eff] of [['file', 'marked'], ['file', ''], ['file', 'stopped'], ['dangling', ''], ['none', 'marked']] as const) {
      expect(runProv(install(m), eff), `${m}/${eff}`).toEqual({ out: 'reached||--model m', rc: 0, log: '', calls: '' })
    }
  })
  it(`order: the verdict after the main-auth call, the gate outside the node block and before respawn-pane; it stops with ${stop}`, () => {
    const call = sh.indexOf('"$INSTALL_DIR/scripts/main-agent-auth.mjs" "$_ma_mode" "$_ma_dir"')
    const kill = sh.indexOf('respawn-pane -k -t')
    expect(call).toBeGreaterThan(-1)
    expect(sh.indexOf(verdict)).toBeGreaterThan(call)
    expect(sh.indexOf(gate)).toBeGreaterThan(sh.indexOf('log "main-agent custom-provider env injected"'))
    expect(sh.indexOf(gate)).toBeLessThan(kill)
    expect(sh.indexOf(prov)).toBe(sh.indexOf(verdict) + verdict.length - `${ind}  # SUBMARKER1217: a marked respawn runs on its token only`.length)
    expect(sh.indexOf(prov)).toBeLessThan(sh.indexOf(gate))
    expect(gate).toContain(`the running session is kept" >> "$STORE/channels-failures.log"\n${ind}    ${stop}\n`)
  })
})
