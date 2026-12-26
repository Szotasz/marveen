import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

// What we ship as a RECIPE has to run on the machine we ship it to.
//
// A customer's Linux box reported `sqlite3: command not found` (exit 127) from
// the agent's own activity. It was not that machine: the installer's dependency
// list is ffmpeg, git, tmux, lsof, curl, python3, pipx, unzip (+ toolchain and
// node) -- neither `sqlite3` nor `jq` is in it. Measured on two live Linux hosts
// on 2026-08-04: both missing, `python3` present on both. It never showed up for
// us because our own host is macOS, where sqlite3 ships with the system.
//
// The damage is quiet: the 4-hourly kanban-audit task ran its cleanup and its
// stuck-card detection through `sqlite3` and `jq`, so on every Linux install
// those steps died while the audit still looked like it had run.
//
// The dashboard API covers all of it, so these tests pin three things:
//   1. shipped recipes (fenced shell blocks under seed-*/) call neither binary,
//   2. the files that were fixed actually use the API instead,
//   3. the two seeding paths substitute the SAME placeholders -- otherwise a
//      recipe means different things depending on which script wrote the copy.

const ROOT = join(__dirname, '..', '..')

const read = (file: string): string => readFileSync(file, 'utf-8')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith('.md')) out.push(p)
  }
  return out
}

/** Only fenced shell blocks -- prose that MENTIONS sqlite3 is not a recipe. */
function shellBlocks(src: string): string[] {
  const blocks: string[] = []
  const re = /```(?:bash|sh|shell)\n([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) blocks.push(m[1])
  return blocks
}

// TASKRUNSWINDOW1214: every seed tree, the top-level scheduled-tasks/ (dream-engine lives there) and the English
// copies included. Only seed-skills/ and seed-scheduled-tasks/ were walked, so the nightly dream-engine kept three
// `sqlite3 {{INSTALL_DIR}}/store/claudeclaw.db` calls that no test saw.
const SEED_DIRS = ['seed-skills', 'seed-scheduled-tasks', 'scheduled-tasks',
  join('i18n', 'en', 'seed-skills'), join('i18n', 'en', 'seed-scheduled-tasks'), join('i18n', 'en', 'scheduled-tasks')]
const SHIPPED = SEED_DIRS.flatMap((d) => {
  try { return statSync(join(ROOT, d)).isDirectory() ? walk(join(ROOT, d)) : [] } catch { return [] }
})

describe('shipped recipes only use binaries the installer guarantees', () => {
  it('finds the shipped skill/task files at all (positive control)', () => {
    expect(SHIPPED.length).toBeGreaterThan(3)
    expect(SHIPPED.some((f) => f.includes('kanban-audit'))).toBe(true)
    expect(SHIPPED.some((f) => f.includes('handoff'))).toBe(true)
    // every walked tree is really there (a renamed folder must not silently drop out of the scan)
    for (const d of SEED_DIRS) expect(SHIPPED.some((f) => f.startsWith(join(ROOT, d) + '/')), d).toBe(true)
    expect(SHIPPED.some((f) => f.includes(join('scheduled-tasks', 'dream-engine')))).toBe(true)
  })

  it('no fenced shell block opens the database from python either', () => {
    // TASKRUNSWINDOW1214: the python sqlite3 module needs no binary, but the agent's direct DB access is what the
    // db-write-gate refuses, and nap-zaro read task_runs that way. The dashboard API is the way in.
    const offenders: string[] = []
    for (const file of SHIPPED) {
      for (const block of shellBlocks(read(file))) {
        for (const line of block.split('\n')) {
          if (/\bimport\s+sqlite3\b|\bsqlite3\.connect\s*\(|\bfrom\s+sqlite3\s+import\b/.test(line)) {
            offenders.push(`${file}: ${line.trim().slice(0, 90)}`)
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('no fenced shell block invokes sqlite3 or jq', () => {
    const offenders: string[] = []
    for (const file of SHIPPED) {
      for (const block of shellBlocks(read(file))) {
        for (const line of block.split('\n')) {
          const code = line.replace(/#.*$/, '')
          if (/(^|[|;&(]\s*|\$\()\s*sqlite3\s/.test(code)) offenders.push(`${file}: ${line.trim().slice(0, 90)}`)
          if (/(^|[|;&(]\s*|\$\()\s*jq\s/.test(code)) offenders.push(`${file}: ${line.trim().slice(0, 90)}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('the two fixed recipes go through the dashboard API instead', () => {
    const audit = read(join(ROOT, 'seed-scheduled-tasks', 'kanban-audit', 'SKILL.md'))
    const handoff = read(join(ROOT, 'seed-skills', 'handoff', 'SKILL.md'))
    // SEEDNOTOKEN1218: the audit reaches the board through the helper's verbs (the helper reads the token and the
    // port itself), each read asserted on its own
    expect(audit).toMatch(/"\{\{INSTALL_DIR\}\}\/scripts\/marveen-api\.sh"/)
    expect(audit).toContain('api("kanban-list", "--json")')
    expect(audit).toContain('api("kanban-stuck", ')
    expect(audit).toMatch(/python3/)
    expect(handoff).toMatch(/^bash scripts\/marveen-api\.sh kanban-list --json \| /m)
    expect(handoff).toMatch(/python3/)
  })

  it('no fenced shell block takes the agent id from BOT_NAME, which is empty in a sub-agent shell', () => {
    expect(SHIPPED.filter((f) => shellBlocks(read(f)).some((b) => /\$\{?BOT_NAME/.test(b)))).toEqual([])
  })

  it('the recipes resolve the port instead of hardcoding 3420', () => {
    const handoff = read(join(ROOT, 'seed-skills', 'handoff', 'SKILL.md'))
    // Neither the handoff skill nor the audit (SEEDNOTOKEN1218) builds a URL: the helper resolves the port.
    expect(handoff).not.toMatch(/WEB_PORT=|localhost:\d|localhost:\$PORT/)
    const audit = read(join(ROOT, 'seed-scheduled-tasks', 'kanban-audit', 'SKILL.md'))
    expect(audit).not.toMatch(/WEB_PORT=|localhost:\d|localhost:\$PORT/)
  })

  it('the CLAUDE.md template hands the agent the kanban API, not a table name', () => {
    const tpl = readFileSync(join(ROOT, 'templates', 'CLAUDE.md.template'), 'utf-8')
    const section = tpl.slice(tpl.indexOf('## Kanban tábla'), tpl.indexOf('## Ütemezett feladatok'))
    // each operation asserted on its own: a single toContain('/api/kanban')
    // passed even when the LIST endpoint had been broken, because the move and
    // comment URLs still carried the substring (mutation control, 2026-08-04).
    // The recipes call scripts/marveen-api.sh (it reads the token itself, so none sits on a curl argv).
    expect(section).toMatch(/^bash scripts\/marveen-api\.sh kanban-list$/m)                       // list (on its own line)
    expect(section).toMatch(/^bash scripts\/marveen-api\.sh kanban-create \{\{MAIN_AGENT_ID\}\} /m)  // create
    expect(section).toMatch(/marveen-api\.sh kanban-move KARTYA_ID /)                              // move
    expect(section).toMatch(/marveen-api\.sh kanban-comment KARTYA_ID /)                           // comment
    expect(section).toMatch(/sqlite3/)   // it must WARN about it
  })
})

describe('both seeding paths substitute the same placeholders', () => {
  const INSTALL = readFileSync(join(ROOT, 'install-linux.sh'), 'utf-8')
  const UPDATE = readFileSync(join(ROOT, 'update.sh'), 'utf-8')

  /** The render the seeding loop after `anchor` writes its files with (SEEDRENDERLITERAL1108: the shared lib's). */
  function renderAfter(src: string, anchor: string): string {
    const start = src.indexOf(anchor)
    if (start < 0) throw new Error(`anchor not found: ${anchor}`)
    const end = src.indexOf('> "$target/$sub$(basename "$f")"', start)
    if (end < 0) throw new Error(`no seeding write after ${anchor}`)
    const line = src.slice(src.lastIndexOf('\n', end) + 1, end).trim()
    return line.split(' ')[0]
  }

  it('the scheduled-task seeder in update.sh matches the installer (one shared render)', () => {
    // SEEDRENDERLITERAL1108: both seeding paths call scripts/lib/seed-refresh.sh render_seed_template, so their
    // placeholder sets cannot drift apart any more (this test used to compare two sed blocks).
    const anchor = 'SEED_SCHED_DIR="$INSTALL_DIR/seed-scheduled-tasks"'
    expect(renderAfter(INSTALL, anchor)).toBe('render_seed_template')
    expect(renderAfter(UPDATE, anchor)).toBe('render_seed_template')
    // and WEB_PORT specifically, since that is the one that was missing: the shared render substitutes it
    const out = execFileSync('bash', ['-c', `. ${JSON.stringify(join(ROOT, 'scripts', 'lib', 'seed-refresh.sh'))}; INSTALL_DIR=/i; WEB_PORT=3421; printf '{{WEB_PORT}} {{MAIN_AGENT_ID}}' | MAIN_AGENT_ID=m render_seed_template`], { encoding: 'utf-8' })
    expect(out).toBe('3421 m')
  })
})
