// GHCOMMENTMALWAREFU1220 F21: a case inside a $( ) (and a bare case for self-pace) on every reader that keeps its own
// substitution end: self-pace, the two mail twins (email-send-gate.mjs, outgoing-copy-gate.py) and db-write.
// The egress and download-exec side is in bash-egress-parser.test.ts and download-exec-gate.test.ts.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error plain JS module
import { gateDecision as selfPace } from '../../scripts/self-pace-gate.mjs'
// @ts-expect-error plain JS module
import { isSendInvocation, setKnownAgentsOverride } from '../../scripts/email-send-gate.mjs'
// @ts-expect-error plain JS module
import { gateDecision as dbWrite } from '../../scripts/hooks/db-write-gate.mjs'

const live = (l: string) => [
  `echo "$(case a in a) ${l};; esac)"`,
  `echo "$(case a in *) ${l};; esac)"`,
  `echo "$(case a in (a) ${l};; esac)"`,
  `echo "$(if :; then case a in a) ${l};; esac; fi)"`,
  `echo "$(case a in b) true;; a) ${l};; esac)"`,
  // an `esac` that is an argument does not close the case: the next pattern's `)` is still a pattern's
  `echo "$(case b in a) echo esac;; b) ${l};; esac)"`,
  `x=$(case a in a) ${l};; esac)`,
  `echo $(case a in a) ${l};; esac)`,
]
const data = (l: string) => [
  `echo 'case a in a) ${l};; esac'`,
  `echo "case a in a) ${l};; esac"`,
  `echo "$(echo case) a) ${l}"`,
]

function pyMail(cmds: string[]): boolean[] {
  const gate = join(__dirname, '../../scripts/hooks/outgoing-copy-gate.py')
  const out = execFileSync('python3', ['-I', '-B', '-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(gate)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
g.KNOWN_AGENTS_OVERRIDE = set()
print(json.dumps([bool(g.is_send_invocation(c)) for c in json.load(sys.stdin)]))
`], { encoding: 'utf-8', input: JSON.stringify(cmds) })
  return JSON.parse(out)
}

describe('F21 a case inside a substitution', () => {
  it('self-pace: a scheduler in a case branch is denied, bare or inside a $( ), quoted or not', () => {
    for (const c of [...live('crontab -r'), 'case a in a) crontab -r;; esac', 'case a in b) :;; a) crontab -r;; esac']) {
      expect(selfPace('Bash', { command: c })?.deny, c).toBe(true)
    }
    for (const c of data('crontab -r')) expect(selfPace('Bash', { command: c })?.deny ?? false, c).toBe(false)
  })

  it('mail (js and python twin): a send in a case branch inside a $( ) is a send, alike', () => {
    setKnownAgentsOverride([])
    const l = 'sendmail a@example.com < m.txt'
    const cmds = [...live(l), ...data(l)]
    const js = cmds.map((c) => !!isSendInvocation(c))
    expect(js.slice(0, live(l).length).every(Boolean), JSON.stringify(js)).toBe(true)
    expect(pyMail(cmds)).toEqual(js)
  })

  it('db-write: a git ref write in a case branch inside a $( ) is denied', () => {
    for (const c of live('git update-ref refs/x y')) expect(dbWrite('Bash', { command: c })?.deny, c).toBe(true)
  })

  it('a `|` joining case patterns is no pipe: a fed loop with `a.*|b.*)` passes, a real pipe in the branch is still read', () => {
    const pass = [
      'ls | while read c; do case $c in a.*|b.*) echo "kept $c";; *) echo "skip $c";; esac; done',
      'ls | sort -u | while read c; do case $c in a.*|b.*) grep -q "$c" f && echo kept || echo check;; esac; done',
      'cd /tmp/b && ls | sort -u | while read c; do case $c in a.*|b.*) grep -qE "^${c//./\\.} -> ${c//./\\.}:" f && echo "kept $c" || echo "CHECK $c";; *) echo "skip $c";; esac; done',
    ]
    for (const c of pass) {
      expect(dbWrite('Bash', { command: c })?.deny ?? false, c).toBe(false)
      expect(selfPace('Bash', { command: c })?.deny ?? false, c).toBe(false)
    }
    for (const c of [
      'ls | while read c; do case $c in a|b) echo x | git update-ref refs/x y;; esac; done',
      'case a in a|b) echo x | crontab -;; esac',
    ]) {
      expect(dbWrite('Bash', { command: c })?.deny || selfPace('Bash', { command: c })?.deny, c).toBe(true)
    }
  })
})
