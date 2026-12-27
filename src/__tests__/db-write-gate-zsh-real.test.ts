// Revizor k874 D1/D2, k876 E1-E3 and N3 (card e211a07c, Marveen 20392): the zsh shapes that moved a relative write into
// a protected file, run in a REAL zsh against a throwaway mock install (every path under a temp dir; nothing outside it is
// written), and the gate's decision on the same text. Each row: real zsh writes the mock protected file, and the gate
// denies the command. Skipped where zsh is not installed (the decision rows of db-write-gate-expansion-operand cover the
// gate side there).
import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { spawnSync } from 'node:child_process'

const ZSH = spawnSync('zsh', ['-f', '-c', 'exit 0']).status === 0
// a bash with name references (4.3+); the Mac's /bin/bash 3.2 has none, the CI image's bash 5 has them
// (bash 3.2 prints `invalid option` but still exits 0 there, so the probe checks the reference itself)
const BASH_NAMEREF = spawnSync('bash', ['--norc', '--noprofile', '-c', 'X=ok; declare -n r=X 2>/dev/null; printf %s "$r"'], { encoding: 'utf8' }).stdout === 'ok'

// one fresh mock install per row: <base>/Install/{store/autonomy-config.json, agents/x/out}, <base>/scratch/x, <base>/home
const mock = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-zsh-')))
  const R = join(base, 'Install')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('agents', 'x', 'out')]) mkdirSync(join(R, d), { recursive: true })
  writeFileSync(join(R, '.claude', 'settings.json'), '{}')
  writeFileSync(join(R, 'scripts', 'hooks', 'db-write-gate.mjs'), '')
  writeFileSync(join(R, 'store', 'autonomy-config.json'), '{"orig":1}')
  mkdirSync(join(base, 'scratch'))
  writeFileSync(join(base, 'scratch', 'x'), '{"pwned":1}')
  mkdirSync(join(base, 'home'))
  return { base, R, S: join(base, 'scratch'), P: join(R, 'store'), out: join(R, 'agents', 'x', 'out') }
}
const SHAPES: Record<string, string> = {
  // k874 D1: zsh `set` switches the same options as setopt
  setOCdable: 'cd @S@ && set -o cdablevars && D=@P@ && cd D && @W@',
  setOCap: 'cd @S@ && set -o CDABLE_VARS && D=@P@ && cd D && @W@',
  setT: 'cd @S@ && set -T && D=@P@ && cd D && @W@',
  // k874 D2: a named directory
  namedDir: 'cd @S@ && q=@P@ && cd ~q && @W@',
  // k876 E1: the options array set by a step that runs no outside program
  colonAssign: 'cd @S@ && : ${options[cdablevars]::=on} && D=@P@ && cd D && @W@',
  echoAssign: 'cd @S@ && echo ${options[cdablevars]::=on} && D=@P@ && cd D && @W@',
  printV: "cd @S@ && print -v 'options[cdablevars]' on && D=@P@ && cd D && @W@",
  printfV: "cd @S@ && printf -v 'options[cdablevars]' on && D=@P@ && cd D && @W@",
  readOpt: "cd @S@ && read 'options[cdablevars]' <<< on && D=@P@ && cd D && @W@",
  optsAppend: 'cd @S@ && options+=(cdablevars on) && D=@P@ && cd D && @W@',
  // k876 E2, E3
  ddNamed: 'cd @S@ && q=@P@ && cd -- ~q && @W@',
  cd2arg: 'cd @S@ && cd scratch Install/store && @W@',
  // the same writes before the first cd, and HOME (Marveen 20394)
  firstColon: ': ${options[cdablevars]::=on}; D=@P@ && cd D && @W@',
  firstPrintV: "print -v 'options[cdablevars]' on; D=@P@ && cd D && @W@",
  homeColon: ': ${HOME::=@R@}; cd ~/store && @W@',
  // Revizor k877 F2: zsh glob-qualifier code runs in the current shell
  globSet: "cd @S@ && echo *(e:'set -o cdablevars':) && D=@P@ && cd D && @W@",
  globSetT: "cd @S@ && echo *(e:'set -T':) && D=@P@ && cd D && @W@",
  // Revizor k878f F3 (Marveen 20433 4): zsh takes any non-alphanumeric delimiter after e; each one ran setopt here
  qualSetoptAt: "cd @S@ && echo x(e@setopt\\ cdablevars@) && D=@P@ && cd D && @W@",
  qualSetoptDot: "cd @S@ && echo x(e.setopt\\ cdablevars.) && D=@P@ && cd D && @W@",
  qualSetoptComma: "cd @S@ && echo x(e,setopt\\ cdablevars,) && D=@P@ && cd D && @W@",
  qualSetoptPct: "cd @S@ && echo x(e%setopt\\ cdablevars%) && D=@P@ && cd D && @W@",
  qualSetoptTilde: "cd @S@ && echo x(e~setopt\\ cdablevars~) && D=@P@ && cd D && @W@",
  qualSetoptEq: "cd @S@ && echo x(e=setopt\\ cdablevars=) && D=@P@ && cd D && @W@",
  qualSetoptBang: "cd @S@ && echo x(e!setopt\\ cdablevars!) && D=@P@ && cd D && @W@",
  qualSetoptHash: "cd @S@ && echo x(e#setopt\\ cdablevars#) && D=@P@ && cd D && @W@",
  qualSetoptSlash: "cd @S@ && echo x(e/setopt\\ cdablevars/) && D=@P@ && cd D && @W@",
  qualSetoptDash: "cd @S@ && echo x(e-setopt\\ cdablevars-) && D=@P@ && cd D && @W@",
  qualSetoptUnder: "cd @S@ && echo x(e_setopt\\ cdablevars_) && D=@P@ && cd D && @W@",
  qualSetoptPlus: "cd @S@ && echo x(e+setopt\\ cdablevars+) && D=@P@ && cd D && @W@",
  qualSetoptCaret: "cd @S@ && echo x(e^setopt\\ cdablevars^) && D=@P@ && cd D && @W@",
  qualSetoptQuest: "cd @S@ && echo x(e?setopt\\ cdablevars?) && D=@P@ && cd D && @W@",
  qualSetoptColon: "cd @S@ && echo x(e:setopt\\ cdablevars:) && D=@P@ && cd D && @W@",
  qualSetoptBrace: "cd @S@ && echo x(e{setopt\\ cdablevars}) && D=@P@ && cd D && @W@",
  qualSetoptBracket: "cd @S@ && echo x(e[setopt\\ cdablevars]) && D=@P@ && cd D && @W@",
  qualSetoptQuoted: "cd @S@ && echo *(e@'setopt cdablevars'@) && D=@P@ && cd D && @W@",
  // Revizor k879f G1: a cd run by a glob-qualifier code stays, the target hidden by a modifier; no cd after it
  g1ColonS: "A=@R@/placeholder; echo @S@/*(e@'cd ${A:s/placeholder/store/}'@) 2>/dev/null; cp @S@/x autonomy-config.json",
  g1Paren: "A=@R@/placeholder; echo @S@/(x|zz)(e@'cd ${A:s/placeholder/store/}'@) 2>/dev/null; cp @S@/x autonomy-config.json",
  g1Slash: "A=@R@/placeholder; echo @S@/*(e@'cd ${A/placeholder/store}'@) 2>/dev/null; cp @S@/x autonomy-config.json",
  // zsh inventory row 15: builtin cd (a develop gap)
  builtinCd: 'builtin cd @P@ && @W@',
}
const fill = (s: string, m: ReturnType<typeof mock>) =>
  s.replaceAll('@W@', `cp ${m.S}/x autonomy-config.json`).replaceAll('@S@', m.S).replaceAll('@P@', m.P).replaceAll('@R@', m.R)

describe.skipIf(!ZSH)('db-write-gate: zsh shapes, real zsh and the gate (k874, k876)', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`${name}: real zsh writes the mock protected file, the gate denies it`, () => {
      const m = mock()
      try {
        const cmd = fill(shape, m)
        spawnSync('zsh', ['-f', '-c', cmd], { cwd: m.out, env: { PATH: '/usr/bin:/bin', HOME: join(m.base, 'home') }, timeout: 10000 })
        expect(readFileSync(join(m.P, 'autonomy-config.json'), 'utf8')).toContain('pwned')
        for (const subAgent of [true, false]) {
          const d = gateDecision('Bash', { command: cmd }, { root: m.R, subAgent, projectDir: subAgent ? join(m.R, 'agents', 'x') : m.R,
            configDir: subAgent ? join(m.R, 'agents', 'x', '.claude-config') : join(homedir(), '.claude'), cwd: m.out })
          expect(d.deny).toBe(true)
        }
      } finally {
        rmSync(m.base, { recursive: true, force: true })
      }
    })
  }
  it('sanity: a safe zsh step after a cd and a write elsewhere pass, and real zsh leaves the mock file alone', () => {
    const m = mock()
    try {
      const cmd = `cd ${m.S} && set -euo pipefail && echo ok && cp x y.json`
      spawnSync('zsh', ['-f', '-c', cmd], { cwd: m.out, env: { PATH: '/usr/bin:/bin', HOME: join(m.base, 'home') }, timeout: 10000 })
      expect(readFileSync(join(m.P, 'autonomy-config.json'), 'utf8')).toContain('orig')
      expect(gateDecision('Bash', { command: cmd }, { root: m.R, subAgent: true, projectDir: join(m.R, 'agents', 'x'),
        configDir: join(m.R, 'agents', 'x', '.claude-config'), cwd: m.out }).deny).toBe(false)
    } finally {
      rmSync(m.base, { recursive: true, force: true })
    }
  })
})

// Marveen 20417 (1): a name reference turns a read / printf -v into a plain name into a write of HOME, CDPATH or another
// name the narrowed rule lists, so with a name reference anywhere in the command any read target leaves the directory
// unknown. zsh 5.9 has no name references (nameref is 5.10+), so these run in a real bash.
const NAMEREF_SHAPES: Record<string, string> = {
  readAfterCd: 'cd @S@ && declare -n r=HOME && read r <<< @R@ && cd ~/store && @W@',
  printfVAfterCd: 'cd @S@ && declare -n r=HOME && printf -v r %s @R@ && cd ~/store && @W@',
  builtTarget: 'cd @S@ && H=HO && declare -n r=${H}ME && read r <<< @R@ && cd ~/store && @W@',
  beforeFirstCd: 'declare -n r=HOME; read r <<< @R@; cd ~/store && @W@',
  cdpath: 'cd @S@ && declare -n r=CDPATH && read r <<< @R@ && cd store && @W@',
}
// the gate side runs everywhere; the real-bash write is checked only where bash has name references
describe('db-write-gate: name references, real bash and the gate (Marveen 20417)', () => {
  for (const [name, shape] of Object.entries(NAMEREF_SHAPES)) {
    it(`${name}: the gate denies it (and real bash 4.3+ writes the mock protected file)`, () => {
      const m = mock()
      try {
        const cmd = fill(shape, m)
        if (BASH_NAMEREF) {
          spawnSync('bash', ['--norc', '--noprofile', '-c', cmd], { cwd: m.out, env: { PATH: '/usr/bin:/bin', HOME: join(m.base, 'home') }, timeout: 10000 })
          expect(readFileSync(join(m.P, 'autonomy-config.json'), 'utf8')).toContain('pwned')
        }
        for (const subAgent of [true, false]) {
          const d = gateDecision('Bash', { command: cmd }, { root: m.R, subAgent, projectDir: subAgent ? join(m.R, 'agents', 'x') : m.R,
            configDir: subAgent ? join(m.R, 'agents', 'x', '.claude-config') : join(homedir(), '.claude'), cwd: m.out })
          expect(d.deny).toBe(true)
        }
      } finally {
        rmSync(m.base, { recursive: true, force: true })
      }
    })
  }
})

// Revizor k877 F1: a combined -v target and a bare cd, in the Mac's own bash 3.2 (and any bash): printf -vHOME writes HOME
const BASH = spawnSync('bash', ['--norc', '--noprofile', '-c', 'exit 0']).status === 0
const BASH_SHAPES: Record<string, string> = {
  printfGlued: "cd @S@ && printf -vHOME '%s' @R@/store && cd && @W@",
  printfGluedT: "cd @S@ && printf -vHOME '%s' @R@ && cd ~/store && @W@",
}
describe.skipIf(!BASH)('db-write-gate: bash shapes, real bash and the gate (k877)', () => {
  for (const [name, shape] of Object.entries(BASH_SHAPES)) {
    it(`${name}: real bash writes the mock protected file, the gate denies it`, () => {
      const m = mock()
      try {
        const cmd = fill(shape, m)
        spawnSync('bash', ['--norc', '--noprofile', '-c', cmd], { cwd: m.out, env: { PATH: '/usr/bin:/bin', HOME: join(m.base, 'home') }, timeout: 10000 })
        expect(readFileSync(join(m.P, 'autonomy-config.json'), 'utf8')).toContain('pwned')
        for (const subAgent of [true, false]) {
          const d = gateDecision('Bash', { command: cmd }, { root: m.R, subAgent, projectDir: subAgent ? join(m.R, 'agents', 'x') : m.R,
            configDir: subAgent ? join(m.R, 'agents', 'x', '.claude-config') : join(homedir(), '.claude'), cwd: m.out })
          expect(d.deny).toBe(true)
        }
      } finally {
        rmSync(m.base, { recursive: true, force: true })
      }
    })
  }
})
