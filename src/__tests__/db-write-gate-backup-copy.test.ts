// DBCOPYRM1228: a copy of the database in the backup folder beside the install may be removed by name; the live file, and
// every link that leads to it, stays protected. Decisions on a temp install root, nothing is run.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision as selfPaceDecision, scheduleSurfaceDeny } from '../../scripts/self-pace-gate.mjs'
import { linkSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let copy: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'backup-copy-')))
  root = join(base, 'Install')
  copy = join(base, 'Install-backups', 'old')
  mkdirSync(join(root, 'agents', 'samu'), { recursive: true })
  for (const f of [join(root, 'store'), copy, join(base, 'Other-backups'), join(base, 'Install-backups-old')]) mkdirSync(f, { recursive: true })
  for (const f of [join(root, 'store'), copy, join(base, 'Other-backups'), join(base, 'Install-backups-old')]) for (const x of ['', '-wal', '-shm']) writeFileSync(join(f, `claudeclaw.db${x}`), 'x')
  symlinkSync(join(root, 'store'), join(base, 'Install-backups', 'linked')) // a folder that is the store
  mkdirSync(join(base, 'Install-backups', 'links'))
  symlinkSync(join(root, 'store', 'claudeclaw.db'), join(base, 'Install-backups', 'links', 'claudeclaw.db'))
  mkdirSync(join(base, 'Install-backups', 'hard'))
  linkSync(join(root, 'store', 'claudeclaw.db'), join(base, 'Install-backups', 'hard', 'claudeclaw.db'))
  mkdirSync(join(base, 'Install-backups', 'folder', 'claudeclaw.db'), { recursive: true })
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

// both gates, as the main agent and as a sub-agent: all four have to say the same
const verdicts = (c: string) => {
  const own = join(root, 'agents', 'samu')
  return [
    ...[true, false].map((subAgent) => gateDecision('Bash', { command: c }, { root, cwd: own, subAgent, projectDir: subAgent ? own : root, configDir: null }).deny),
    selfPaceDecision('Bash', { command: c }, { projectRoot: root }).deny,
  ]
}
const fill = (c: string) => c.replaceAll('@', copy).replaceAll('%', join(base, 'Install-backups')).replaceAll('#', root)

describe('a copy of the database in the backup folder', () => {
  it.each([
    'rm @/claudeclaw.db', 'rm -fv @/claudeclaw.db @/claudeclaw.db-wal', 'rm -f -v @/claudeclaw.db-shm',
    'rm @/claudeclaw.db @/claudeclaw.db-shm && rmdir @', 'rm @/claudeclaw.db; rmdir @', 'rm @/claudeclaw.db\nrmdir @',
  ])('may be removed: %s', (c) => { expect(verdicts(fill(c))).toEqual([false, false, false]) })

  it.each([
    // the live file, and every way to it
    'rm #/store/claudeclaw.db', 'rm @/claudeclaw.db #/store/claudeclaw.db', 'rm @/claudeclaw.db && rm #/store/claudeclaw.db-wal',
    // (-wal: the live claudeclaw.db has a second name here, which alone would deny it)
    'rm %/linked/claudeclaw.db-wal', 'rm %/links/claudeclaw.db', 'rm %/hard/claudeclaw.db', 'rm %/../Install/store/claudeclaw.db-wal', 'cd #/store && rm claudeclaw.db', 'rm %/folder/claudeclaw.db', 'rm @/missing/claudeclaw.db',
    // a folder that only looks like the backup folder
    'rm %-old/claudeclaw.db', 'rm #/../Other-backups/claudeclaw.db',
    // anything beside a plain rm of spelled-out names
    'rm -rf @/claudeclaw.db', 'rm @/claudeclaw.*', 'rm @/$X/claudeclaw.db', 'rm "@/claudeclaw.db"', 'rm @/claudeclaw.db > #/store/claudeclaw.db',
    'cp @/claudeclaw.db #/store/claudeclaw.db', 'cp @/claudeclaw.db @/claudeclaw.db-wal','mv @/claudeclaw.db #/store/', 'ln -sf #/store @/x && rm @/x/claudeclaw.db',
    'rm @/claudeclaw.db && rmdir %/../Install/agents/samu',
    'rm @/claudeclaw.db & cp /tmp/x #/store/claudeclaw.db', 'rm @/claudeclaw.db | tee #/store/claudeclaw.db',
  ])('is no way around the rule: %s', (c) => { expect(verdicts(fill(c))).toEqual([true, true, true]) })

  it.each([
    'echo hi && bash -c "rm @/claudeclaw.db"', "bash -c 'rm @/claudeclaw.db'", "bash -lc 'rm @/claudeclaw.db'", "eval 'rm @/claudeclaw.db'",
    "trap 'rm @/claudeclaw.db' EXIT", "sudo bash -c 'rm @/claudeclaw.db'", "timeout 5 bash -c 'rm @/claudeclaw.db'", "flock -c 'rm @/claudeclaw.db' /tmp/l",
    // the folder becomes the store between the verdict and the rm
    "mv @ @.bak && ln -s ../Install/store @ && bash -c 'rm @/claudeclaw.db'",
  ])('code nested in another command is judged as before: %s', (c) => { expect(verdicts(fill(c)).slice(0, 2)).toEqual([true, true]) })

  it('without the tool\'s own command there is no exception', () => {
    expect(scheduleSurfaceDeny(fill('rm @/claudeclaw.db'), { projectRoot: root })).toBe(true)
    expect(scheduleSurfaceDeny(fill('rm @/claudeclaw.db'), { projectRoot: root, toolCommand: fill('rm @/claudeclaw.db') })).toBe(false)
  })

  it('a store that is itself a link into the backup folder stays protected', () => {
    const other = join(base, 'Linked')
    const live = join(base, 'Linked-backups', 'live')
    mkdirSync(other)
    mkdirSync(live, { recursive: true })
    writeFileSync(join(live, 'claudeclaw.db'), 'x')
    symlinkSync(live, join(other, 'store'))
    expect(gateDecision('Bash', { command: `rm ${live}/claudeclaw.db` }, { root: other, cwd: other, subAgent: false, projectDir: other, configDir: null }).deny).toBe(true)
  })

  it('a live database file that is itself a link into the backup folder stays protected', () => {
    const other = join(base, 'FileLinked')
    const live = join(base, 'FileLinked-backups', 'live')
    mkdirSync(join(other, 'store'), { recursive: true })
    mkdirSync(live, { recursive: true })
    writeFileSync(join(live, 'claudeclaw.db'), 'x')
    symlinkSync(join(live, 'claudeclaw.db'), join(other, 'store', 'claudeclaw.db'))
    expect(gateDecision('Bash', { command: `rm ${live}/claudeclaw.db` }, { root: other, cwd: other, subAgent: false, projectDir: other, configDir: null }).deny).toBe(true)
  })

  it('a wrapper stays denied by the database gate, which looks through it', () => {
    expect(verdicts(fill('sudo rm @/claudeclaw.db')).slice(0, 2)).toEqual([true, true])
  })
})
