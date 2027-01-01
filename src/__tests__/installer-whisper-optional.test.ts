import { describe, it, expect } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The 2026-08-03 bug: the macOS installer died with
//
//     Varatlan hiba a(z) 'configuration' lepesben (sor: 982).
//
// Line 982 is the CLOSING `fi` of the whisper block -- nothing fails there.
// Whisper is an OPTIONAL dependency (video transcription); on an Intel Mac
// `pipx install mlx-whisper` cannot work at all (MLX is Apple-Silicon only) and
// the `brew install openai-whisper` fallback is a long source-ish build that can
// fail for a dozen unrelated reasons. Either way the install ended there.
//
// Two defects, both already seen elsewhere in this script (the `claude --print`
// probe at ~line 371 and the service-auth probe at ~line 672 carry the same
// comment: "blaming the enclosing `fi`"):
//
//   1. macOS ships bash 3.2, where a command that fails inside a `{ ... }` group
//      on the RHS of `||` STILL reaches the ERR trap, and $LINENO reports the
//      enclosing `fi`. So an optional dependency killed a mandatory install.
//   2. Every install command in the block was silenced with `2>/dev/null`, so
//      the operator was shown a line number and nothing else -- the actual
//      upstream error ("pipx needs uv>=0.9.17") never reached the screen or the
//      installer's own stderr log.
//
// The behavioural test below executes the REAL block out of the shipped script
// with every installer stubbed to fail, under the REAL ERR trap. The install
// must survive and continue.

const ROOT = join(__dirname, '..', '..')
const MACOS = readFileSync(join(ROOT, 'install-macos.sh'), 'utf-8')

/** Pull the whisper section out of the script so it can be executed for real. */
function whisperBlock(src: string): string {
  const start = src.indexOf('# Whisper (speech-to-text')
  const end = src.indexOf('# ffmpeg (audio/video processing)')

  if (start < 0 || end < 0 || end <= start) throw new Error('whisper block not found')

  return src.slice(start, end)
}

/**
 * Run the REAL whisper block under `set -e` + the REAL ERR trap, with pipx and
 * brew stubbed to the chosen exit code. Returns the script's status and output.
 */
function runWhisperBlock(
  installerRc: number,
  stderrMsg = '',
  { answer = 'y', present = '', arch = 'arm64', missing = [] }: { answer?: string; present?: string; arch?: string; missing?: string[] } = {},
): { code: number; out: string } {
  const script = [
    `MARVEEN_WHISPER='${answer}'`,
    `uname() { echo ${arch}; }`,
    'set -e',
    // The installer's own trap, verbatim in spirit: report and abort.
    'on_error() { echo "TRAP_FIRED line $1"; exit 1; }',
    'trap \'on_error $LINENO\' ERR',
    'GREEN=""; ORANGE=""; RED=""; NC=""; DIM=""',
    '_t() { echo "$1"; }',
    'ok() { echo "ok: $*"; }',
    'warn() { echo "warn: $*"; }',
    // No whisper is installed unless `present` names one; pipx/brew exist, unless
    // `missing` names them, and return the chosen code. A `command` function shadows the builtin, so this
    // holds whatever the test machine happens to have on its PATH.
    'HOME="$(mktemp -d)"',
    present === 'mlx-file' ? 'mkdir -p "$HOME/.local/bin"; : > "$HOME/.local/bin/mlx_whisper"' : ':',
    'command() {',
    '  if [ "$1" = "-v" ]; then',
    `    [ "$2" = "${present}" ] && return 0`,
    ...missing.map((name) => `    [ "$2" = "${name}" ] && return 1`),
    '    case "$2" in mlx_whisper|whisper) return 1 ;; pipx|brew) return 0 ;; esac',
    '  fi',
    '  builtin command "$@"',
    '}',
    `pipx() { echo "RAN pipx $*"; ${stderrMsg ? `echo "${stderrMsg}" >&2;` : ''} return ${installerRc}; }`,
    `brew() { echo "RAN brew $*"; ${stderrMsg ? `echo "${stderrMsg}" >&2;` : ''} return ${installerRc}; }`,
    whisperBlock(MACOS),
    'echo REACHED_THE_END',
  ].join('\n')

  const file = join(mkdtempSync(join(tmpdir(), 'marveen-whisper-')), 'block.sh')
  writeFileSync(file, script)

  try {
    // /bin/bash deliberately: that is bash 3.2 on macOS, the shell the shipped
    // installer actually runs under and the only one that shows defect (1).
    const out = execFileSync('/bin/bash', [file], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { code: 0, out }
  } catch (e: unknown) {
    const err = e as { status?: number; stdout?: string; stderr?: string }
    return { code: err.status ?? -1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
  }
}

describe('install-macos.sh: whisper is an optional dependency', () => {
  it('continues the install when every whisper installer fails', () => {
    const { code, out } = runWhisperBlock(1, 'pipx needs uv>=0.9.17')

    expect(out).not.toContain('TRAP_FIRED')
    expect(out).toContain('REACHED_THE_END')
    expect(code).toBe(0)
  })

  it('tells the operator whisper was skipped instead of failing silently', () => {
    const { out } = runWhisperBlock(1)

    expect(out.toLowerCase()).toMatch(/whisper/)
    expect(out).toContain('warn:')
  })

  it('does not swallow the installer error that explains the skip', () => {
    // `2>/dev/null` on the pipx/brew calls is what reduced a real, actionable
    // upstream message to a bare line number.
    const code = whisperBlock(MACOS)
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))

    expect(code.filter((l) => l.includes('2>/dev/null'))).toEqual([])
  })

  it('still reports success when an installer works', () => {
    const { code, out } = runWhisperBlock(0)

    expect(out).toContain('REACHED_THE_END')
    expect(out).toContain('✓')
    expect(out).not.toContain('warn:')
    expect(code).toBe(0)
  })
})

describe('install-macos.sh: whisper is opt-in', () => {
  it.each(['', 'n'])('MARVEEN_WHISPER=%j installs nothing and says where voice messages are set up', (answer) => {
    const { code, out } = runWhisperBlock(0, '', { answer })

    expect(out).not.toContain('RAN ')
    expect(out).not.toContain('macos.whisper_installing')
    expect(out).not.toContain('warn:')
    for (const key of ['macos.whisper_optional', 'macos.whisper_later_hint', 'macos.whisper_voice_hint']) expect(out).toContain(key)
    expect(out).toContain('REACHED_THE_END')
    expect(code).toBe(0)
  })

  it.each([
    ['y', 'arm64', 'RAN pipx install mlx-whisper'],
    ['i', 'arm64', 'RAN pipx install mlx-whisper'],
    ['y', 'x86_64', 'RAN pipx install openai-whisper'],
  ])('MARVEEN_WHISPER=%s on %s: %s, and nothing else', (answer, arch, ran) => {
    const { code, out } = runWhisperBlock(0, '', { answer, arch })

    expect(out.split('\n').filter((l) => l.startsWith('RAN '))).toEqual([ran])
    expect(out).toContain('macos.whisper_installing')
    expect(out).not.toContain('macos.whisper_optional')
    expect(code).toBe(0)
  })

  it.each([
    ['mlx_whisper', 'macos.mlx_whisper_installed'],
    ['mlx-file', 'macos.mlx_whisper_installed'],
    ['whisper', 'macos.whisper_installed'],
  ])('a copy that is already there (%s) stays and is not called skipped', (present, line) => {
    for (const answer of ['', 'n', 'y']) {
      const { code, out } = runWhisperBlock(0, '', { answer, present })

      expect(out).toContain(line)
      expect(out).not.toContain('RAN ')
      expect(out).not.toContain('macos.whisper_optional')
      expect(code).toBe(0)
    }
  })
})

describe('install-macos.sh: no command is offered that cannot run on this Mac', () => {
  it('skipped, without brew: the brew line is left out, the rest stays', () => {
    const { code, out } = runWhisperBlock(0, '', { answer: '', missing: ['brew'] })

    expect(out).not.toContain('macos.whisper_later_hint')
    for (const key of ['macos.whisper_optional', 'macos.whisper_voice_hint']) expect(out).toContain(key)
    expect(code).toBe(0)
  })

  it.each([
    ['neither pipx nor brew', ['pipx', 'brew'], []],
    ['only pipx', ['brew'], ['macos.whisper_skipped_hint']],
    ['only brew', ['pipx'], ['macos.whisper_later_hint']],
    ['both of them', [], ['macos.whisper_skipped_hint']],
  ])('failed, with %s: the line begins with a command that is there', (_name, missing, printed) => {
    const { code, out } = runWhisperBlock(1, '', { missing })

    expect(out).toContain('warn: macos.whisper_skipped')
    expect(out.match(/macos\.whisper_\w+_hint/g) ?? []).toEqual(printed)
    expect(out).toContain('REACHED_THE_END')
    expect(code).toBe(0)
  })
})

// The check sits at the top of the script, before the first step, so the real
// head of the installer runs here up to the end of the check.
describe('install-macos.sh: a wrong MARVEEN_WHISPER stops before the first step', () => {
  const start = MACOS.indexOf('# MARVEEN_WHISPER: the same values')
  const end = MACOS.indexOf('esac\n', start) + 'esac\n'.length
  const check = MACOS.slice(start, end)
  const run = (env: Record<string, string>) => {
    const file = join(mkdtempSync(join(tmpdir(), 'marveen-whisper-')), 'check.sh')
    writeFileSync(file, ['set -e', 'RED=""; NC=""', `source "${join(ROOT, 'install-lang.sh')}"`, check, 'echo WENT_ON'].join('\n'))
    return spawnSync('/bin/bash', [file], { encoding: 'utf-8', env: { PATH: process.env.PATH ?? '', ...env } })
  }

  it('is there, and comes before the first step', () => {
    expect(start).toBeGreaterThan(0)
    expect(start).toBeLessThan(MACOS.indexOf('INSTALL_STEP="prerequisites"'))
  })

  it.each([{}, { MARVEEN_WHISPER: '' }, { MARVEEN_WHISPER: 'i' }, { MARVEEN_WHISPER: 'y' }, { MARVEEN_WHISPER: 'n' }])('%j goes on', (env) => {
    const r = run(env as Record<string, string>)
    expect([r.status, r.stdout, r.stderr]).toEqual([0, 'WENT_ON\n', ''])
  })

  it.each(['yes', 'Y', '1', 'true', 'n '])('%j stops with exit 1 and names the variable', (value) => {
    for (const MARVEEN_LANG of ['hu', 'en']) {
      const r = run({ MARVEEN_WHISPER: value, MARVEEN_LANG })
      expect(r.status).toBe(1)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain(MARVEEN_LANG === 'hu' ? 'érvénytelen érték' : 'invalid value')
      expect(r.stderr).toContain('MARVEEN_WHISPER (i|y|n)')
    }
  })

  it('takes the same values as install-linux.sh', () => {
    const linux = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
    expect(linux).toContain('for __s in MARVEEN_SWAP MARVEEN_WHISPER; do\n    case "${!__s:-}" in ""|i|y|n) ;;')
    expect(check).toContain('case "${MARVEEN_WHISPER:-}" in\n  ""|i|y|n) ;;')
  })
})

describe('the skip lines name places that exist on the dashboard', () => {
  const text = (lang: string, key: string) =>
    execFileSync('/bin/bash', ['-c', `source "${join(ROOT, 'install-lang.sh')}"; _t "$1"`, '_', key], {
      encoding: 'utf-8',
      env: { PATH: process.env.PATH ?? '', MARVEEN_LANG: lang },
    }).trim()
  const label = (lang: string, key: string) => {
    const m = readFileSync(join(ROOT, 'web', 'lang', `${lang}.js`), 'utf-8').match(new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*'([^']+)'`))
    if (!m) throw new Error(`${key} not found in ${lang}.js`)
    return m[1]
  }

  it.each(['hu', 'en'])('%s', (lang) => {
    const hint = text(lang, 'macos.whisper_voice_hint')
    expect(hint).toContain(label(lang, 'agents.tab.settings'))
    expect(hint).toContain(label(lang, 'agents.voice.response_mode'))
    expect(text(lang, 'macos.whisper_optional')).toContain('Whisper')
    // pipx is not installed when the package is skipped, so the line installs it first.
    expect(text(lang, 'macos.whisper_later_hint')).toMatch(/brew install pipx, .*pipx install openai-whisper$/)
  })
})
