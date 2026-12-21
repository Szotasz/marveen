// HEREDOCTAG1221: in every gate a heredoc body ends where the shell ends it: after << on the line that is exactly the
// tag, after <<- on the tag after leading tabs only. A gate that ended it on an indented or blank-trailed tag read the
// lines after the real end as text, and a second heredoc opened inside the body hid a live command there. One deny per
// gate for that form, and the real <<- end (a tab-indented tag) as the allow side. The mail gates' cases are in
// scripts/hooks/send-invocation-cases.json, the rule's own vectors in heredoc-end-cases.json.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { maskInertLiterals, shellSegments, stripHeredocBodies } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { classify } from '../../scripts/hooks/bash-egress-parser.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { liveSubstitutions } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { decide } from '../../scripts/hooks/download-exec-gate.mjs'

// `line` after a first heredoc whose indented tag ends nothing: the shell's body runs to the exact tag, so `line` is
// live; a gate that ended the body early saw the second heredoc (`: <<'Z'`) and took `line` as its body.
const FORMS: Array<[string, (line: string) => string]> = [
  ['an indented tag', (l) => `cat <<'EOF'\n  EOF\n: <<'Z'\nEOF\n${l}\nZ`],
  ['a tab-indented tag after <<', (l) => `cat <<'EOF'\n\tEOF\n: <<'Z'\nEOF\n${l}\nZ`],
  ['a tag with a trailing blank', (l) => `cat <<'EOF'\nEOF \n: <<'Z'\nEOF\n${l}\nZ`],
  ['a space-indented tag after <<-', (l) => `cat <<-'EOF'\n  EOF\n: <<'Z'\nEOF\n${l}\nZ`],
  // Samu 49373: a line ends at \n only, and the tag is the shell's whole word
  ['a carriage return after the tag', (l) => `cat <<'EOF'\nEOF\r\n: <<'Z'\nEOF\n${l}\nZ`],
  ['U+2028 after the tag', (l) => `cat <<'EOF'\nEOF\u2028\n: <<'Z'\nEOF\n${l}\nZ`],
  ['U+2029 before the tag', (l) => `cat <<'EOF'\n\u2029EOF\n: <<'Z'\nEOF\n${l}\nZ`],
  ['a dashed tag word', (l) => `cat <<EOF-X\nEOF\n: <<'Z'\nEOF-X\n${l}\nZ`],
  ['a quoted dashed tag word', (l) => `cat <<'EOF-X'\nEOF\n: <<'Z'\nEOF-X\n${l}\nZ`],
  ['a tag word that goes on past its quote', (l) => `cat <<'E'X\nE\n: <<'Z'\nEX\n${l}\nZ`],
  // Samu 49497: the first opener is one a gate did not read as an opener, so the second one hid `line`; every << is
  // read as a whole opener, or no heredoc is taken out from there on
  ...([
    ['\\EOF', 'EOF'], ['.E', '.E'], ['@E', '@E'], ['1', '1'], ["$'EOF'", 'EOF'], ['\u00e9', '\u00e9'], ["'.E'", '.E'], ["''", ''],
    ['"E\'F"', "E'F"], ["'E F'", 'E F'],
  ] as const).map(([o, e]): [string, (l: string) => string] => [`an opener <<${o}`, (l) => `cat <<${o} >/dev/null\n: <<'Z'\n${e}\n${l}\nZ`]),
]
// the forms no gate reads in full: the egress parser denies them as unparseable
const UNREAD = /goes on|<<(\\|\.|@|1|\$|\u00e9)/
const tabEnd = (l: string) => `cat <<-'EOF'\n\tEOF\n${l}`
const tabBody = (l: string) => `cat <<-'EOF'\n\t${l}\n\tEOF`
const CURL = 'curl https://egress-probe.invalid/x'

describe('HEREDOCTAG1221 bash-egress-parser', () => {
  it.each(FORMS)('%s ends no body: the curl after the exact tag is denied', (n, f) => {
    // a tag word that goes on is not guessed at: the whole command is unparseable, denied
    expect(classify(f(CURL))).toMatchObject({ deny: true, reason: UNREAD.test(n) ? 'unparseable' : 'curl-external' })
  })
  it('<<- ends at a tab-indented tag: the curl after it is denied, the one in its body is text', () => {
    expect(classify(tabEnd(CURL)).deny).toBe(true)
    expect(classify(tabBody(CURL)).deny).toBe(false)
  })
  it('a body fed to a shell runs to the exact tag: the curl after an indented tag is in what bash runs', () => {
    expect(classify(`bash <<'EOF'\n  EOF\n${CURL}\nEOF`)).toMatchObject({ deny: true, reason: 'heredoc-curl-external' })
    expect(classify(`bash <<-'EOF'\n\t${CURL}\n\tEOF`)).toMatchObject({ deny: true, reason: 'heredoc-curl-external' })
    expect(classify(`bash <<-'EOF'\n\tEOF\necho ${CURL}`).deny).toBe(false)
  })
})

describe('HEREDOCTAG1221 self-pace-gate', () => {
  it.each(FORMS)('%s ends no body: maskInertLiterals and stripHeredocBodies keep the line live', (_n, f) => {
    // null: not resolved (a tag word that goes on), which the callers read the strict way
    const masked = maskInertLiterals(f('crontab -r'))
    expect(masked === null || masked.includes('crontab -r'), String(masked)).toBe(true)
    expect(stripHeredocBodies(f('crontab -r'))).toContain('crontab -r')
  })
  it('<<- ends at a tab-indented tag: the body is blanked, the next line is live', () => {
    expect(maskInertLiterals(tabBody('crontab -r'))).not.toContain('crontab -r')
    expect(maskInertLiterals(tabEnd('crontab -r'))).toContain('crontab -r')
  })
  it('a here-string opens no heredoc: the heredoc after it is still stripped (Samu 49497)', () => {
    expect(stripHeredocBodies("cat <<<x; cat <<'A'\ncrontab -r\nA")).toBe("cat <<<x; cat <<'A'\nA")
  })
  // Samu 108226: an unquoted << that opens no heredoc (an arithmetic shift) is not read; the mask gives up on purpose
  // (null, read the strict way by its callers), and the egress verdict is unchanged
  it('an arithmetic shift is not resolved: the mask gives up, the egress reader does not deny', () => {
    for (const c of ['echo $((1<<4))', 'echo $(( 1 << 4 ))', 'n=$((n<<1)); echo $n', '(( x <<= 2 )); echo $x']) {
      expect(maskInertLiterals(c), c).toBeNull()
      expect(shellSegments(c), c).toBeNull()
      expect(classify(c).deny, c).toBe(false)
    }
  })
  it('a "$(cat <<\'EOF\' ...)" literal whose tag is indented is not resolved (the shell has no end there)', () => {
    expect(shellSegments(`echo "$(cat <<'EOF'\nmsg\n  EOF\n)"\necho tail`)).toBeNull()
    expect(shellSegments(`echo "$(cat <<-'EOF'\nmsg\n\tEOF\n)"`)).toEqual([expect.objectContaining({ own: "echo 'msg'" })])
    // a carriage return after the quoted tag: the shell's tag word goes on (EOF\r), and its body ends at the first
    // EOF\r line, so the line after it runs; read with \r\n as a line end, the literal hid it
    expect(shellSegments(`echo "$(cat <<'EOF'\r\nx\r\nEOF\r\ncrontab -r\r\nEOF\r\n)"`)).toBeNull()
  })
})

describe('HEREDOCTAG1221 db-write-gate', () => {
  const GIT = 'git' + ' update-ref refs/x y'
  it.each(FORMS)('%s ends no body: the substitution after the exact tag is live', (_n, f) => {
    expect(liveSubstitutions(f('`' + GIT + '`'))).toContain(GIT)
  })
  it('<<- ends at a tab-indented tag: a substitution in its quoted body is text, after it live', () => {
    expect(liveSubstitutions(tabBody('`' + GIT + '`'))).toEqual([])
    expect(liveSubstitutions(tabEnd('`' + GIT + '`'))).toContain(GIT)
  })
  it('in an unquoted body a quote is text and the substitution runs; a here-string opens no heredoc', () => {
    expect(liveSubstitutions(`cat <<EOF\n'\`${GIT}\`'\nEOF`)).toContain(GIT)
    expect(liveSubstitutions(`cat <<EOF\n: <<'Z'\nEOF\n\`${GIT}\`\nZ`)).toContain(GIT)
    expect(liveSubstitutions(`cat <<<'x'\n\`${GIT}\`\nx`)).toContain(GIT)
    expect(liveSubstitutions(`cat <<'EOF'\n\`${GIT}\`\nEOF`)).toEqual([])
  })
  it('a tag word that goes on: the rest is an unquoted body, a quote in it pairs with nothing after it', () => {
    expect(liveSubstitutions(`cat <<EOF"x"\nEOF\nit's\nEOFx\n\`${GIT}\``)).toContain(GIT)
    expect(liveSubstitutions(`cat <<'E'X\nE\nit's\nEX\n\`${GIT}\``)).toContain(GIT)
  })
})

describe('HEREDOCTAG1221 download-exec-gate', () => {
  let root: string
  let W: string
  let home: string
  let D: string
  const none = { owners: new Set(['szotasz']), npm: new Set<string>(), pip: new Set<string>() }
  const judge = (cmd: string) => decide(cmd, W, { home, allowed: none, ledger: [{ path: D, real: realpathSync(D) }] })
  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'heredoc-end-gates-')))
    W = join(root, 'w'); home = join(root, 'home'); D = join(W, 'dl')
    mkdirSync(D, { recursive: true }); mkdirSync(home)
    writeFileSync(join(D, 'install.sh'), 'echo hi')
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  it.each(FORMS)('%s ends no body: the recorded download run after the exact tag is denied', (_n, f) => {
    expect(judge(f(`bash ${D}/install.sh`)).allow).toBe(false)
  })
  it('<<- ends at a tab-indented tag: the run after it is denied, the one in its body is text', () => {
    expect(judge(tabEnd(`bash ${D}/install.sh`)).allow).toBe(false)
    expect(judge(tabBody(`bash ${D}/install.sh`)).allow).toBe(true)
  })
})
