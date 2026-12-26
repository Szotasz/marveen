// KANBANSTUCKURES916 (#1531 review): the endpoint is only half the fix; the
// kanban-audit skill's step 3 has to CALL it. Reverting the step to the old
// status='in_progress' query used to leave the suite green. This pins the
// shipped SKILL.md: step 3 asks the stuck endpoint (through the helper's
// kanban-stuck verb), the old query is gone from the whole skill, and step 3's
// own Python runs over a real endpoint answer (the fields it reads are the ones
// the endpoint writes).
//
// SEEDNOTOKEN1218: no token and no port in the recipe any more. {{INSTALL_DIR}} is a temp install whose
// scripts/marveen-api.sh is a fake: it logs its argv and answers with the endpoint's real output.
import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase, getDb, getStuckKanbanCards } from '../db.js'

const ROOT = join(__dirname, '..', '..')
/** The shipped recipe, as the repo holds it. */
function recipe(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf-8')
}
const SKILL = recipe('seed-scheduled-tasks/kanban-audit/SKILL.md')

function step3(): string {
  const start = SKILL.indexOf('3. **Beakadt task detection**')
  const end = SKILL.indexOf('\n4. **', start)
  if (start < 0 || end < 0) throw new Error('step 3 not found in kanban-audit SKILL.md')
  return SKILL.slice(start, end)
}

/** The `python3 -I - <<'PY'` heredoc bodies of a text, in order. */
const heredocs = (text: string): string[] =>
  [...text.matchAll(/^[^\n]*python3 -I - <<'PY'\n([\s\S]*?)\nPY$/gm)].map((m) => m[1])

const FAKE_API = `import json, os, sys
here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
answers = json.load(open(os.path.join(here, 'answers.json')))
a = answers.get(sys.argv[1] if len(sys.argv) > 1 else '')
if a is None:
    print('FAIL: no fake answer', file=sys.stderr); sys.exit(2)
if isinstance(a, dict) and '__fail_rc' in a:
    print(a.get('stderr', 'FAIL: fake failure'), file=sys.stderr); sys.exit(a['__fail_rc'])
print(json.dumps(a))
`

function runBlock(code: string, answers: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-audit-stuck-'))
  try {
    mkdirSync(join(dir, 'scripts'))
    writeFileSync(join(dir, 'answers.json'), JSON.stringify(answers))
    writeFileSync(join(dir, 'scripts', 'fake_api.py'), FAKE_API)
    writeFileSync(join(dir, 'scripts', 'marveen-api.sh'),
      '#!/bin/bash\nhere="$(cd "$(dirname "$0")/.." && pwd)"\nprintf \'%s\\n\' "$*" >> "$here/calls.log"\nexec python3 "$here/scripts/fake_api.py" "$@"\n')
    const path = join(dir, 'step3.py')
    writeFileSync(path, code.split('{{INSTALL_DIR}}').join(dir).split('{{MAIN_AGENT_ID}}').join('main'))
    const res = spawnSync('python3', ['-I', path], { encoding: 'utf-8', timeout: 20_000 })
    const log = existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf-8').trim().split('\n') : []
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls: log }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const OLD_QUERY = /status\s*=\s*'in_progress'|status\s*==\s*['"]in_progress['"]/

describe('kanban-audit step 3 is wired to /api/kanban/stuck', () => {
  beforeEach(() => { initDatabase(':memory:') })

  it('step 3 calls the stuck verb once, and the old in_progress-only query is nowhere in the skill', () => {
    // The call itself, not just any mention: the step's heading names the endpoint too, so a bare
    // toContain stayed green with the call rewritten (#1531 review).
    const blocks = heredocs(step3())
    expect(blocks).toHaveLength(1)
    const verbCalls = [...blocks[0].matchAll(/(?<!def )\bapi\(([^)]*)\)/g)].map((m) => m[1])
    expect(verbCalls).toEqual(['"kanban-stuck", "--planned-days", "7", "--active-days", "3", "--json"'])
    expect(step3()).not.toMatch(/^\s*curl\s/m)
    expect(step3()).not.toMatch(OLD_QUERY)
    expect(SKILL).not.toMatch(/WHERE\s+k\.status\s*=\s*'in_progress'/)
  })

  it('no step of the skill reads the token or the port, or curls the dashboard', () => {
    expect(SKILL).not.toMatch(/\.dashboard-token|Authorization: Bearer|\$TOKEN|WEB_PORT|localhost:\$PORT/)
    expect(SKILL).not.toMatch(/^\s*curl\s/m)
  })

  it("step 3's Python reads a real endpoint answer (stuck and waiting groups)", () => {
    const db = getDb()
    const DAY = 86400
    const now = Math.floor(Date.now() / 1000)
    const ins = db.prepare(
      `INSERT INTO kanban_cards (id, title, status, priority, assignee, created_at, updated_at, dispatched_at, due_date)
       VALUES (?, ?, ?, 'normal', 'Dev', ?, ?, ?, ?)`)
    ins.run('st1', 'beragadt', 'planned', now - 20 * DAY, now - 9 * DAY, now - 20 * DAY, null)
    ins.run('wt1', 'kesik', 'waiting', now - 20 * DAY, now - 20 * DAY, null, now - 3 * DAY)
    const answer = getStuckKanbanCards({ plannedDays: 7, activeDays: 3, creatorCommentWindowSec: 600 })

    const res = runBlock(heredocs(step3())[0], { 'kanban-stuck': answer })
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
    expect(res.calls).toEqual(['kanban-stuck --planned-days 7 --active-days 3 --json'])
    expect(res.stdout).toContain('Beakadás: vizsgált=1, találat=1')
    expect(res.stdout).toContain('st1')
    expect(res.stdout).toContain('Várakozó: 1, határidőn túl: 1, határidő nélkül: 0')
    expect(res.stdout).toMatch(/wt1 \| Dev \| 3 nap késés \| kesik/)
  })

  it('a failing helper stops step 3 with a HIBA line, not a zero', () => {
    const res = runBlock(heredocs(step3())[0], { 'kanban-stuck': { __fail_rc: 3, stderr: 'FAIL: the dashboard could not be reached' } })
    expect(res.status).not.toBe(0)
    expect(res.stdout).not.toContain('Beakadás:')
    expect(res.stderr).toMatch(/^HIBA: kanban-stuck .* rc=3/m)
  })
})
