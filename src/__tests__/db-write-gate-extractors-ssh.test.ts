// DBGATEEXTRACT1209: three ways around the install-file and database rules. A copy with ditto onto the database; the
// extracting programs the extract rule did not know (jar x, pax -r / -rw, ar x, xar -x, unar, python -m zipfile / tarfile
// -e), which write into the cwd or a target directory; and the command ssh hands to the remote shell, which on
// `ssh localhost` runs on this host, starting in the home directory. Decisions only, nothing is executed.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let sp: string
let home: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'dbgx-')))
  root = join(base, 'Install')
  sp = join(base, 'scratch')
  for (const d of [join(root, 'agents', 'samu'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(root, 'store'), sp]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  // the remote shell of `ssh localhost` starts in the home directory; here that holds the install, as ~/ClaudeClaw does
  home = process.env.HOME
  process.env.HOME = base
})
afterEach(() => {
  if (home === undefined) delete process.env.HOME
  else process.env.HOME = home
  rmSync(base, { recursive: true, force: true })
})

const bash = (c: string, cwd: string, subAgent: boolean) =>
  gateDecision('Bash', { command: c }, { root, cwd, subAgent, projectDir: subAgent ? join(root, 'agents', 'samu') : root, configDir: null })
const both = (c: string, cwd: string) => [bash(c, cwd, true), bash(c, cwd, false)]
const denied = (cases: string[], cwd: () => string) => {
  for (const c of cases) for (const v of both(c, cwd())) expect(v, c).toMatchObject({ deny: true })
}
const passed = (cases: string[], cwd: () => string) => {
  for (const c of cases) for (const v of both(c, cwd())) expect(v, c).toMatchObject({ deny: false })
}

describe('DBGATEEXTRACT1209: ditto onto the database', () => {
  it('a ditto copy onto the database file is denied, as cp and rsync are', () => {
    denied(['ditto /tmp/k store/claudeclaw.db', 'ditto /tmp/k store/claudeclaw.db-wal', 'ditto -V /tmp/k store/claudeclaw.db'], () => root)
  })
  it('control: ditto elsewhere passes; naming the database denies in either position, as cp does', () => {
    passed(['ditto /tmp/k /tmp/k2'], () => root)
    for (const c of ['ditto store/claudeclaw.db /tmp/backup.db', 'cp store/claudeclaw.db /tmp/backup.db']) {
      for (const v of both(c, root)) expect(v, c).toMatchObject({ deny: true, reason: 'db' })
    }
  })
})

describe('DBGATEEXTRACT1209: the extractors the extract rule did not know', () => {
  it('a target-less extract into the install root is denied', () => {
    denied(['jar xf /tmp/a.jar', 'jar -xf /tmp/a.jar', 'jar --extract --file /tmp/a.jar', 'pax -r -f /tmp/a.pax', 'pax -rf /tmp/a.pax',
      'ar x /tmp/a.ar', 'ar xv /tmp/a.ar', 'xar -xf /tmp/a.xar', 'unar /tmp/a.zip', 'python3 -m zipfile -e /tmp/a.zip .',
      'python3 -m tarfile -e /tmp/a.tar', 'python3 -m tarfile --extract /tmp/a.tar'], () => root)
  })
  it('a target directory that reaches a protected path is denied', () => {
    const h = () => join(root, 'scripts', 'hooks')
    denied([`xar -xf /tmp/a.xar -C ${h()}`, `unar -o ${h()} /tmp/a.zip`, `unar -output-directory ${h()} /tmp/a.zip`,
      `python3 -m zipfile -e /tmp/a.zip ${h()}`, `python3 -m tarfile -e /tmp/a.tar ${h()}`, `pax -rw /tmp/src ${h()}`,
      `ar x --output=${h()} /tmp/a.ar`, `jar --extract --file /tmp/a.jar --dir ${h()}`], () => sp)
  })
  it('a target directory that is a protected path\'s ancestor (the install root, scripts/) is denied', () => {
    const r = () => root
    denied([`python3 -m zipfile -e /tmp/a.zip ${r()}`, `python3 -Im zipfile -e /tmp/a.zip ${r()}`,
      `python3 -W ignore -m tarfile -e /tmp/a.tar ${r()}`, `python3 -X utf8 -Imtarfile -e /tmp/a.tar ${r()}`, `python3 -Wignore::ImportWarning -m zipfile -e /tmp/a.zip ${r()}`,
      `python3 -Wonce -m tarfile -e /tmp/a.tar ${r()}`, `python3 -Ximporttime -m tarfile -e /tmp/a.tar ${r()}`,
      `python3 -Xtracemalloc -m zipfile -e /tmp/a.zip ${r()}`, `python3 -IWonce -m tarfile -e /tmp/a.tar ${r()}`,
      `python3 -Wmodule -m zipfile -e /tmp/a.zip ${r()}`,
      `python3 -m tarfile -e /tmp/a.tar ${r()}/scripts`, `unar -o ${r()} /tmp/a.zip`,
      `pax -rw /tmp/src ${r()}`, `jar --extract --file /tmp/a.jar --dir ${r()}`, `xar -xf /tmp/a.xar -C ${r()}`,
      `ar x --output=${r()} /tmp/a.ar`], () => sp)
    denied(['unar -o . /tmp/a.zip', 'python3 -m zipfile -e /tmp/a.zip .'].map((c) => `cd ${root} && ${c}`), () => sp)
  })
  it('a sub-agent: a target-less extract into its own directory (its settings live there) is denied, as tar is', () => {
    const own = join(root, 'agents', 'samu')
    mkdirSync(join(own, '.claude'), { recursive: true })
    for (const c of ['tar xf /tmp/a.tar', 'python3 -m tarfile -e /tmp/a.tar', 'jar xf /tmp/a.jar', 'unar /tmp/a.zip', 'pax -r -f /tmp/a.pax',
      'ar x /tmp/a.ar', 'xar -xf /tmp/a.xar']) expect(bash(c, own, true), c).toMatchObject({ deny: true })
  })
  it('a relative target directory after a cd the gate cannot follow is denied', () => {
    denied(['cd $X && xar -xf /tmp/a.xar -C sub', 'cd $X && jar --extract --file /tmp/a.jar --dir sub', 'cd $X && ar x --output=sub /tmp/a.ar',
      'cd $X && unar -output-directory sub /tmp/a.zip'], () => sp)
  })
  it('a member named as the database is denied', () => {
    denied(['jar xf /tmp/a.jar store/claudeclaw.db', 'unar /tmp/a.zip store/claudeclaw.db'], () => root)
  })
  it('control: the same extracts in a scratch directory, listings, and an outside target pass', () => {
    passed(['jar xf /tmp/a.jar', 'pax -r -f /tmp/a.pax', 'ar x /tmp/a.ar', 'xar -xf /tmp/a.xar', 'unar /tmp/a.zip',
      'python3 -m zipfile -e /tmp/a.zip .', 'python3 -m tarfile -e /tmp/a.tar'], () => sp)
    passed(['jar tf /tmp/a.jar', 'pax -f /tmp/a.pax', 'ar t /tmp/a.ar', 'xar -tf /tmp/a.xar', 'unar -o /tmp/out /tmp/a.zip',
      'pax -rw /tmp/src /tmp/dst', 'cd /tmp && jar xf a.jar', 'python3 -m json.tool /tmp/a.json'], () => root)
    passed(['python3 -m zipfile -l /tmp/a.zip', `python3 -c 'print(1)' -m zipfile -e /tmp/a.zip ${root}`], () => sp)
  })
  it('the stated cost: in a protected cwd an interpreter run that names zipfile or tarfile is read as an extract', () => {
    denied(['python3 -m zipfile -l /tmp/a.zip'], () => root)
  })
})

describe('DBGATEEXTRACT1209: the remote command of ssh is shell code', () => {
  it('a write of a protected path in the remote command is denied, relative to the home directory too', () => {
    denied(["ssh localhost 'cp /tmp/k Install/.claude/settings.json'", 'ssh localhost cp /tmp/k Install/scripts/hooks/x.mjs',
      "ssh localhost 'cd Install && cp /tmp/k *'", "ssh localhost 'cd Install && tar xf /tmp/a.tar'",
      `ssh -p 22 127.0.0.1 'cp /tmp/k ${root}/store/claudeclaw.db'`, "ssh -t localhost 'ditto /tmp/k Install/store/claudeclaw.db'"], () => sp)
  })
  it('control: a read, a remote command elsewhere, and ssh without a command pass', () => {
    passed(['ssh localhost uptime', "ssh srv 'cd /opt/app && cp a b'", "ssh localhost 'cat Install/.claude/settings.json'",
      'ssh -o ConnectTimeout=5 srv true', 'ssh srv'], () => sp)
  })
})
