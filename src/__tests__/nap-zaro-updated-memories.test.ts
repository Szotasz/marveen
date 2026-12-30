import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// NAPZAROFRISS918: the nap-zaro SKILL.md's step-2 Python block (heredoc `<<'PY'`)
// reports updated memories separately from new ones (spec 17-18. döntés). This
// test cuts that exact block out of the shipped SKILL.md and runs it as a real
// python3 process -- so the assertion is against the shipped skill text, not a
// hand-copied re-implementation of it.
//
// SEEDNOTOKEN1218: the round no longer reads the dashboard token or resolves the port. Every call goes
// through `bash {{INSTALL_DIR}}/scripts/marveen-api.sh <verb>`; here {{INSTALL_DIR}} is a temp install whose
// marveen-api.sh is a fake that logs its argv and answers from a fixture, so the block's real calls are checked.

const ROOT = join(__dirname, '..', '..')
const FIXTURE_PATH = join(__dirname, 'fixtures', 'nap-zaro-memories.json')
const TIERS = ['hot', 'warm', 'cold', 'shared'] as const

/** The shipped recipe, as the repo holds it. */
function recipe(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf-8')
}
const HU_REL = 'seed-scheduled-tasks/nap-zaro/SKILL.md'
const EN_REL = 'i18n/en/seed-scheduled-tasks/nap-zaro/SKILL.md'

type Answer = unknown | { __fail_rc: number; stderr?: string }
const FAKE_API = `import json, os, sys
here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
answers = json.load(open(os.path.join(here, 'answers.json')))
args = sys.argv[1:]
verb = args[0] if args else ''
a = answers.get(verb)
if a is None:
    print(f'FAIL: no fake answer for {verb}', file=sys.stderr); sys.exit(2)
if isinstance(a, dict) and '__fail_rc' in a:
    print(a.get('stderr', 'FAIL: fake failure'), file=sys.stderr); sys.exit(a['__fail_rc'])
if verb == 'memory-list':
    opt = lambda n, d: int(args[args.index(n) + 1]) if n in args else d
    off, lim = opt('--offset', 0), opt('--limit', 40)
    print(json.dumps(a.get(args[2], [])[off:off + lim])); sys.exit(0)
print(json.dumps(a))
`

/** A temp install whose scripts/marveen-api.sh logs every call to calls.log and answers from answers.json. */
function fakeInstall(answers: Record<string, Answer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'nap-zaro-api-'))
  mkdirSync(join(dir, 'scripts'))
  writeFileSync(join(dir, 'answers.json'), JSON.stringify(answers))
  writeFileSync(join(dir, 'scripts', 'fake_api.py'), FAKE_API)
  writeFileSync(join(dir, 'scripts', 'marveen-api.sh'),
    '#!/bin/bash\nhere="$(cd "$(dirname "$0")/.." && pwd)"\nprintf \'%s\\n\' "$*" >> "$here/calls.log"\nexec python3 "$here/scripts/fake_api.py" "$@"\n')
  return dir
}
const calls = (dir: string): string[] =>
  existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf-8').trim().split('\n') : []

/** The step-2 heredoc: the `python3 -I - <<'PY'` block that lists the memories. */
function extractPyBlock(text: string): { open: string; code: string } {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().endsWith("python3 -I - <<'PY'")) continue
    const end = lines.findIndex((l, j) => j > i && l.trim() === 'PY')
    if (end < 0) break
    const code = lines.slice(i + 1, end).join('\n')
    if (code.includes('"memory-list"')) return { open: lines[i].trim(), code }
  }
  throw new Error('nap-zaro SKILL.md: step-2 memory-list PY heredoc not found')
}

function fixture() {
  const f = JSON.parse(readFileSync(FIXTURE_PATH, 'utf-8')) as {
    agent_id: string; memories: Array<Record<string, unknown>>; kanban: unknown[]
  }
  // the fixture's rows spread over the four tiers, so a block that read only one tier would miss some
  const byTier: Record<string, unknown[]> = { hot: [], warm: [], cold: [], shared: [] }
  f.memories.forEach((m, i) => byTier[TIERS[i % 4]].push({ ...m, category: TIERS[i % 4] }))
  return { agent: f.agent_id, byTier, kanban: f.kanban }
}

function runBlock(code: string, answers: Record<string, Answer>, agent: string, since: number) {
  const dir = fakeInstall(answers)
  try {
    const script = code.split('{{MAIN_AGENT_ID}}').join(agent).split('{{INSTALL_DIR}}').join(dir)
    const path = join(dir, 'napzaro.py')
    writeFileSync(path, script)
    const res = spawnSync('python3', ['-I', path], { encoding: 'utf-8', env: { ...process.env, SINCE: String(since) }, timeout: 20_000 })
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls: calls(dir) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('nap-zaro SKILL.md step-2: uj + frissitett emlekek (NAPZAROFRISS918)', () => {
  const HU = recipe(HU_REL)
  const { open, code } = extractPyBlock(HU)
  const f = fixture()
  const answers = { 'memory-list': f.byTier, 'kanban-list': f.kanban }

  it('the block takes SINCE from the environment and goes through the helper, no token, no port', () => {
    expect(open).toBe(`SINCE="$SINCE" python3 -I - <<'PY'`)
    expect(code).toContain('"{{INSTALL_DIR}}/scripts/marveen-api.sh"')
    expect(code).not.toMatch(/TOKEN|Bearer|urllib|localhost|PORT/)
  })

  it('lists new and updated memories separately, no duplication, tail shown for updated', () => {
    const { status, stdout, stderr, calls: log } = runBlock(code, answers, f.agent, 1000)
    if (status !== 0) console.error(stderr)
    expect(status).toBe(0)

    expect(stdout).toContain('-- uj emlekek: 2')
    expect(stdout).toContain('-- frissitett emlekek: 1')

    // m2 (new) and m4 (created+updated in window -> only among the new ones)
    expect(stdout).toContain('brand new memory created inside the window')
    expect(stdout).toContain('created and updated both inside the window')

    // m3 (old, updated in window) appears once, in the updated section, tail shown.
    const updatedSection = stdout.split('-- frissitett emlekek:')[1] ?? ''
    expect(updatedSection).toContain('TAIL-MARKER-XYZ-END-OF-CONTENT')
    expect(updatedSection).not.toContain('this old memory got updated inside the window and the summary')

    // m4 must not also appear in the updated section (no duplication)
    expect(updatedSection).not.toContain('created and updated both inside the window')

    // m1 (old, untouched), m5 (null updated_at), m7 (maintenance-only), m8 (other agent)
    for (const marker of [
      'old memory, never touched',
      'updated_at is NULL',
      'only maintenance fields changed',
      'belongs to a different agent',
    ]) {
      expect(stdout).not.toContain(marker)
    }

    // every tier was read, as JSON, from the first page; the cards came from kanban-list
    for (const tier of TIERS) expect(log).toContain(`memory-list ${f.agent} ${tier} --limit 200 --offset 0 --json`)
    expect(log).toContain('kanban-list --json')
  })

  it('null updated_at does not crash the script (m5)', () => {
    const { status, stderr } = runBlock(code, answers, f.agent, 1000)
    expect(status).toBe(0)
    expect(stderr).not.toContain('TypeError')
  })

  it('pages past the 200-row cap of a tier: every row is read once', () => {
    const many = Array.from({ length: 450 }, (_, i) => ({
      id: `p${i}`, agent_id: f.agent, created_at: 2000 + i, updated_at: 2000 + i, category: 'cold', content: `paged row ${i}`,
    }))
    const { status, stdout, calls: log } = runBlock(code, { 'memory-list': { cold: many }, 'kanban-list': [] }, f.agent, 1000)
    expect(status).toBe(0)
    expect(stdout).toContain('-- uj emlekek: 450')
    expect(stdout).not.toMatch(/FIGYELEM|CSONKA/)
    expect(log).toContain(`memory-list ${f.agent} cold --limit 200 --offset 199 --json`)
    expect(log).toContain(`memory-list ${f.agent} cold --limit 200 --offset 398 --json`)
  })

  it('a failing helper (dashboard unreachable, exit 3) fails loudly instead of reporting zero', () => {
    const { status, stdout, stderr } = runBlock(code, { 'memory-list': { __fail_rc: 3, stderr: 'FAIL: the dashboard could not be reached' }, 'kanban-list': [] }, f.agent, 1000)
    expect(status).not.toBe(0)
    expect(stdout).not.toContain('-- uj emlekek: 0')
    expect(stderr).toMatch(/^HIBA: memory-list .* rc=3/m)
  })
})

describe('nap-zaro: steps 1, 3 and 4 use the helper verbs (both languages)', () => {
  for (const rel of [HU_REL, EN_REL]) {
    const text = recipe(rel)
    const step = (n: number) => {
      const start = text.search(new RegExp(`^${n}\\. \\*\\*`, 'm'))
      const rest = text.slice(start + 1)
      const end = rest.search(/^\d+\. \*\*/m)
      return text.slice(start, end < 0 ? undefined : start + 1 + end)
    }

    it(`${rel}: no token, no port, no curl anywhere in the round`, () => {
      expect(text).not.toMatch(/\.dashboard-token|Authorization: Bearer|\$TOKEN|WEB_PORT|localhost:\$PORT|\bcurl\s/)
    })

    it(`${rel}: step 1 reads today's log with daily-log-read --date, and the guard runs on the helper's answer`, () => {
      const block = step(1).match(/```bash\n([\s\S]*?)```/)?.[1]
      expect(block).toBeTruthy()
      expect(block).toContain('bash {{INSTALL_DIR}}/scripts/marveen-api.sh daily-log-read {{MAIN_AGENT_ID}} --date "$TODAY"')
      const dir = fakeInstall({ 'daily-log-read': [{ content: '## 07:10 -- reggeli', created_at: 5 }, { content: '## 21:30 -- Day close\n...', created_at: 9 }] })
      try {
        const sh = block!.split('{{INSTALL_DIR}}').join(dir).split('{{MAIN_AGENT_ID}}').join('main-agent')
        const res = spawnSync('bash', ['-c', sh], { encoding: 'utf-8', timeout: 20_000 })
        expect(res.stdout.trim()).toBe('MAR_LEFUTOTT')
        expect(calls(dir)).toEqual([`daily-log-read main-agent --date ${new Date().toLocaleDateString('en-CA')}`])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it(`${rel}: step 3 sends the entry from a file with the daily-log verb, step 4 reads it back`, () => {
      expect(step(3)).toContain('bash {{INSTALL_DIR}}/scripts/marveen-api.sh daily-log {{MAIN_AGENT_ID}} {{INSTALL_DIR}}/api-naplo.txt')
      expect(step(4)).toContain('bash {{INSTALL_DIR}}/scripts/marveen-api.sh daily-log-read {{MAIN_AGENT_ID}} --date "$TODAY"')
    })
  }
})
