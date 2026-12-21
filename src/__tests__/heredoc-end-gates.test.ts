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
]
const tabEnd = (l: string) => `cat <<-'EOF'\n\tEOF\n${l}`
const tabBody = (l: string) => `cat <<-'EOF'\n\t${l}\n\tEOF`
const CURL = 'curl https://egress-probe.invalid/x'

describe('HEREDOCTAG1221 bash-egress-parser', () => {
  it.each(FORMS)('%s ends no body: the curl after the exact tag is denied', (_n, f) => {
    expect(classify(f(CURL))).toMatchObject({ deny: true, reason: 'curl-external' })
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
    expect(maskInertLiterals(f('crontab -r'))).toContain('crontab -r')
    expect(stripHeredocBodies(f('crontab -r'))).toContain('crontab -r')
  })
  it('<<- ends at a tab-indented tag: the body is blanked, the next line is live', () => {
    expect(maskInertLiterals(tabBody('crontab -r'))).not.toContain('crontab -r')
    expect(maskInertLiterals(tabEnd('crontab -r'))).toContain('crontab -r')
  })
  it('a "$(cat <<\'EOF\' ...)" literal whose tag is indented is not resolved (the shell has no end there)', () => {
    expect(shellSegments(`echo "$(cat <<'EOF'\nmsg\n  EOF\n)"\necho tail`)).toBeNull()
    expect(shellSegments(`echo "$(cat <<-'EOF'\nmsg\n\tEOF\n)"`)).toEqual([expect.objectContaining({ own: "echo 'msg'" })])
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
