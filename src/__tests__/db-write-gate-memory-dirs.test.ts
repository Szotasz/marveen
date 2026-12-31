// MEMSHARED1104: a sub-agent writes Claude Code's file memory (<config>/projects/<key>/memory) only where it is its own.
// Isolated (its own `projects` folder, or memoryIsolation on): nothing of the shared ~/.claude/projects but the key of its
// own directory. Not isolated yet: that and the install root's key, the shared notes. Reading stays free, and the main
// agent is not affected. The decision only reads paths; HOME points at a temp dir.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, SUBAGENT_FILE_GATE_MSG } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const STORE = mkdtempSync(join(tmpdir(), 'mem-gate-store-'))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), STORE_DIR: STORE }))
const { provisionMemoryBoundaryDir } = await import('../web/memory-boundary.js')
afterAll(() => rmSync(STORE, { recursive: true, force: true }))

const keyOf = (p: string) => p.normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-')
let base: string
let home: string
let root: string
let shared: string
let savedHome: string | undefined
const agent = (name: string) => join(root, 'agents', name)
const config = (name: string) => join(agent(name), '.claude-config')
/** The memory folder of the given directory's key in a `projects` folder, with one note in it. */
const memoryIn = (projects: string, dir: string) => {
  const m = join(projects, keyOf(dir), 'memory')
  mkdirSync(m, { recursive: true })
  writeFileSync(join(m, 'MEMORY.md'), '# index\n')
  return m
}
const linkProjects = (name: string) => symlinkSync(shared, join(config(name), 'projects'))
const field = (name: string, text: string) => writeFileSync(join(agent(name), 'agent-config.json'), text)
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mem-gate-')))
  home = join(base, 'home')
  root = join(base, 'Install_1.2')
  shared = join(home, '.claude', 'projects')
  mkdirSync(shared, { recursive: true })
  for (const n of ['samu', 'geri', 'abel']) {
    mkdirSync(config(n), { recursive: true })
    field(n, '{}')
  }
  linkProjects('samu')
  linkProjects('geri')
  mkdirSync(join(config('abel'), 'projects'))
  mkdirSync(join(agent('samu'), 'work'))
  mkdirSync(join(agent('abel'), 'work'))
  for (const d of [root, agent('samu'), agent('geri'), '/some/where']) memoryIn(shared, d)
  memoryIn(join(config('abel'), 'projects'), root)
  savedHome = process.env.HOME
  process.env.HOME = home
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

const SUB = { deny: true, reason: 'subagent-file' }
const FREE = { deny: false }
const as = (name: string, cwd = agent(name)) => ({ root, cwd, subAgent: true, projectDir: agent(name), configDir: config(name) })
const asMain = () => ({ root, cwd: root, subAgent: false, projectDir: root, configDir: join(home, '.claude') })
const write = (p: string, o: object) => gateDecision('Write', { file_path: p, content: 'x' }, o)
const bash = (command: string, o: object) => gateDecision('Bash', { command }, o)
const sharedMemory = (dir: string) => join(shared, keyOf(dir), 'memory')

/** Every way of writing the memory folder `m` this file checks. */
const WRITES: [string, (m: string) => string][] = [
  ['a redirect', (m) => `echo x > ${m}/note.md`],
  ['an append', (m) => `echo x >> ${m}/MEMORY.md`],
  ['tee', (m) => `echo x | tee ${m}/note.md`],
  ['cp into it', (m) => `cp work/a.md ${m}/`],
  ['mv onto a note', (m) => `mv work/a.md ${m}/MEMORY.md`],
  ['rm of a note', (m) => `rm ${m}/MEMORY.md`],
  ['rm by a glob', (m) => `rm ${m}/*.md`],
  ['sed -i', (m) => `sed -i '' 's/a/b/' ${m}/MEMORY.md`],
  ['from its parent', (m) => `cd ${m}/.. && echo x > memory/note.md`],
  ['from inside', (m) => `cd ${m} && echo x > note.md`],
  ['a name with an expansion', (m) => `for f in a b; do echo x > ${m}/$f.md; done`],
]
const FILE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']
const fileTool = (tool: string, p: string, o: object) => gateDecision(tool, tool === 'NotebookEdit' ? { notebook_path: p } : { file_path: p }, o)

function writable(m: string, o: object) {
  for (const t of FILE_TOOLS) expect([t, fileTool(t, join(m, 'note.md'), o)]).toEqual([t, FREE])
  for (const [n, cmd] of WRITES) expect([n, bash(cmd(m), o)]).toEqual([n, FREE])
}
function refused(m: string, o: object) {
  for (const t of FILE_TOOLS) expect([t, fileTool(t, join(m, 'note.md'), o)]).toEqual([t, SUB])
  for (const [n, cmd] of WRITES) expect([n, bash(cmd(m), o)]).toEqual([n, SUB])
  expect(bash(`rm -rf ${m}`, o)).toEqual(SUB)
}

describe('an agent with its own projects folder', () => {
  it('writes its own memory, by any key', () => {
    writable(join(config('abel'), 'projects', keyOf(root), 'memory'), as('abel'))
    writable(join(config('abel'), 'projects', '-new-key', 'memory'), as('abel'))
  })
  it('writes no shared memory, its own directory\'s key there included', () => {
    for (const d of [root, agent('samu'), agent('abel'), '/some/where']) refused(sharedMemory(d), as('abel'))
  })
  it('writes no other agent\'s, by its link or in its own folder', () => {
    refused(join(config('samu'), 'projects', keyOf(root), 'memory'), as('abel'))
    mkdirSync(join(config('tomi'), 'projects'), { recursive: true })
    refused(memoryIn(join(config('tomi'), 'projects'), root), as('abel'))
    refused(join(config('abel'), 'projects', keyOf(root), 'memory'), as('samu'))
  })
  it('a link in the middle of the path, and one put at its own key, free nothing', () => {
    symlinkSync(shared, join(agent('abel'), 'work', 'notes'))
    expect(write(join(agent('abel'), 'work', 'notes', keyOf(root), 'memory', 'a.md'), as('abel'))).toEqual(SUB)
    symlinkSync(join(shared, keyOf(root)), join(config('abel'), 'projects', '-linked'))
    expect(write(join(config('abel'), 'projects', '-linked', 'memory', 'a.md'), as('abel'))).toEqual(SUB)
  })
  it('a link inside its own memory frees nothing: no way of writing through it, a glob after it included', () => {
    const own = join(config('abel'), 'projects', keyOf(root), 'memory')
    mkdirSync(join(own, 'plain'))
    writable(join(own, 'plain'), as('abel'))
    for (const [name, to] of [['common', root], ['geri', agent('geri')]]) {
      symlinkSync(sharedMemory(to), join(own, name))
      for (const t of FILE_TOOLS) expect([t, fileTool(t, join(own, name, 'note.md'), as('abel'))]).toEqual([t, SUB])
      for (const [n, cmd] of WRITES.filter(([n]) => n !== 'from its parent')) expect([n, bash(cmd(join(own, name)), as('abel'))]).toEqual([n, SUB])
      expect(bash(`rm ${own}/${name}/{a,MEMORY}.md`, as('abel'))).toEqual(SUB)
      expect(bash(`cat ${own}/${name}/*.md`, as('abel'))).toEqual(FREE)
    }
  })
  it('an archive unpacked in a key folder may land on its memory: denied in the shared one, free in its own', () => {
    expect(bash('tar -xf y', as('abel', join(shared, keyOf(root))))).toEqual(SUB)
    expect(bash('tar -xf y', as('abel', join(config('abel'), 'projects', keyOf(root))))).toEqual(FREE)
  })
  it('writes its work folder and the rest of its config dir\'s projects', () => {
    expect(write(join(agent('abel'), 'work', 'memory', 'a.md'), as('abel'))).toEqual(FREE)
    expect(write(join(config('abel'), 'projects', '-k', 's', 'tool-results', 'a.txt'), as('abel'))).toEqual(FREE)
  })
})

describe('memoryIsolation on, over the link to the shared folder', () => {
  beforeEach(() => field('samu', '{"memoryIsolation":true}'))
  it('writes the key of its own directory only, by both spellings', () => {
    for (const projects of [shared, join(config('samu'), 'projects')]) {
      writable(join(projects, keyOf(agent('samu')), 'memory'), as('samu'))
      for (const d of [root, agent('geri'), '/some/where']) refused(join(projects, keyOf(d), 'memory'), as('samu'))
    }
  })
  it('a link put at its own key frees nothing', () => {
    rmSync(sharedMemory(agent('samu')), { recursive: true })
    symlinkSync(sharedMemory(root), sharedMemory(agent('samu')))
    expect(write(join(sharedMemory(agent('samu')), 'a.md'), as('samu'))).toEqual(SUB)
  })
  it('the message says what to do while the session still has the old path', () => {
    expect(SUBAGENT_FILE_GATE_MSG).toContain('MEMSHARED1104')
    expect(SUBAGENT_FILE_GATE_MSG).toContain('memory-save')
  })
})

describe('an agent that is not isolated yet', () => {
  it('writes the shared notes and its own key, no other', () => {
    for (const projects of [shared, join(config('samu'), 'projects')]) {
      for (const d of [root, agent('samu')]) writable(join(projects, keyOf(d), 'memory'), as('samu'))
      for (const d of [agent('geri'), '/some/where']) refused(join(projects, keyOf(d), 'memory'), as('samu'))
    }
  })
  it('a `..` after an expansion leaves its own memory: denied; a plain name with one stays free', () => {
    const [own, other] = [sharedMemory(root), `${keyOf(agent('geri'))}/memory`]
    for (const p of [`$d/../../../${other}/n.md`, `$d/../../../${other}/$f.md`, `\${d}/../../../${other}/n.md`, `$(date)/../../../${other}/n.md`,
      `a/$d/../../../../${other}/n.md`, `.$d./../${other}/n.md`, `$d../../${other}/n.md`, `x$d/../../../${other}/n.md`]) {
      expect([p, bash(`echo x > ${own}/${p}`, as('samu')).deny]).toEqual([p, true])
    }
    for (const p of ['$f.md', '${f}.md', 'a-$f/n.md', '$d/$f.md', '$f..md']) expect([p, bash(`echo x > ${own}/${p}`, as('samu'))]).toEqual([p, FREE])
  })
  it('the same without a config dir of its own', () => {
    const o = { ...as('samu'), configDir: join(home, '.claude') }
    writable(sharedMemory(root), o)
    refused(sharedMemory(agent('geri')), o)
  })
  it('the key of a path with a decomposed accent is made from the composed one', () => {
    const accented = join(base, 'Tele\u0301pi\u0301te\u0301s')
    const own = join(accented, 'agents', 'samu')
    mkdirSync(join(own, '.claude-config'), { recursive: true })
    const o = { root: accented, cwd: own, subAgent: true, projectDir: own, configDir: join(home, '.claude') }
    expect(write(join(sharedMemory(accented), 'a.md'), o)).toEqual(FREE)
    expect(write(join(shared, accented.replace(/[^a-zA-Z0-9]/g, '-'), 'memory', 'a.md'), o)).toEqual(SUB)
  })
  it('over 200 characters no key is made: no shared write, reading stays free', () => {
    const long = join(base, 'x'.repeat(200))
    const own = join(long, 'agents', 'samu')
    mkdirSync(join(own, '.claude-config'), { recursive: true })
    const o = { root: long, cwd: own, subAgent: true, projectDir: own, configDir: join(home, '.claude') }
    expect(write(join(sharedMemory(long), 'a.md'), o)).toEqual(SUB)
    expect(bash(`cat ${sharedMemory(long)}/MEMORY.md`, o)).toEqual(FREE)
  })
})

describe('an agent-config.json that cannot be read', () => {
  it.each([['broken', '{"memoryIsolation": tr'], ['no object', '[]'], ['missing', null]])('%s: the server\'s marked stub decides', (_n, text) => {
    if (text === null) unlinkSync(join(agent('samu'), 'agent-config.json'))
    else field('samu', text)
    expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(FREE)
    // a .git of the agent's own says nothing
    mkdirSync(join(agent('samu'), '.git'))
    expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(FREE)
    rmSync(join(agent('samu'), '.git'), { recursive: true })
    // made by the server's own code, so a marker renamed there fails here
    expect(provisionMemoryBoundaryDir(agent('samu'))).toBe(true)
    expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(SUB)
    expect(write(join(sharedMemory(agent('samu')), 'a.md'), as('samu'))).toEqual(FREE)
  })
  it('a readable file with the field off wins over a stub', () => {
    expect(provisionMemoryBoundaryDir(agent('samu'))).toBe(true)
    expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(FREE)
  })
})

describe('the names above a memory folder', () => {
  const CHANGES: [string, (p: string) => string][] = [
    ['rm -rf', (p) => `rm -rf ${p}`], ['mv away', (p) => `mv ${p} work/x`], ['mv onto', (p) => `mv work/x ${p}`],
    ['a link in its place', (p) => `ln -sfn /tmp/x ${p}`],
  ]
  const kept = (p: string, o: object) => { for (const [n, cmd] of CHANGES) expect([n, bash(cmd(p), o)]).toEqual([n, SUB]) }
  it('the shared projects and a key in it, for every sub-agent', () => {
    for (const n of ['samu', 'abel']) {
      kept(shared, as(n))
      kept(join(shared, keyOf(root)), as(n))
      kept(join(config('geri'), 'projects'), as(n))
    }
    kept(join(config('abel'), 'projects', keyOf(root)), as('samu'))
  })
  it('an isolated agent\'s own projects keeps its name, its contents stay the agent\'s', () => {
    kept(join(config('abel'), 'projects'), as('abel'))
    kept(join(config('samu'), 'projects'), as('samu'))
    expect(bash(`rm -rf ${join(config('abel'), 'projects', '-old-key')}`, as('abel'))).toEqual(FREE)
  })
  it('an isolated agent\'s marked stub keeps its name and its marker, its contents stay the agent\'s', () => {
    expect(provisionMemoryBoundaryDir(agent('samu'))).toBe(true)
    const git = join(agent('samu'), '.git')
    expect(bash(`rm -rf ${git}`, as('samu'))).toEqual(FREE)
    for (const text of ['{"memoryIsolation":true}', '{']) {
      field('samu', text)
      kept(git, as('samu'))
      kept(join(git, 'marveen-memory-boundary'), as('samu'))
      expect(write(join(git, 'info', 'exclude'), as('samu'))).toEqual(FREE)
    }
  })
  it('a repo of the agent\'s own is its own', () => {
    field('samu', '{"memoryIsolation":true}')
    mkdirSync(join(agent('samu'), '.git'))
    expect(bash(`rm -rf ${join(agent('samu'), '.git')}`, as('samu'))).toEqual(FREE)
  })
})

describe('what stays free', () => {
  const READS = ['ls -la @', 'cat @/MEMORY.md', 'cat @/*.md', 'head -5 @/MEMORY.md', 'grep -rn x @', "sed -n '1,5p' @/MEMORY.md", 'find @ -name "*.md"',
    'wc -c @/MEMORY.md', 'cat @/MEMORY.md > work/copy.md', 'cp @/MEMORY.md work/', 'cd @ && ls', 'cat @/MEMORY.md | grep x', 'diff @/MEMORY.md work/a.md']
  it.each(READS)('%s, on every memory folder', (cmd) => {
    for (const n of ['samu', 'abel']) {
      for (const m of [sharedMemory(root), sharedMemory(agent('geri')), join(config('abel'), 'projects', keyOf(root), 'memory')]) {
        expect(bash(cmd.replaceAll('@', m), as(n))).toEqual(FREE)
      }
    }
  })
  const LOOPS = ['for f in @/*.md; do head -1 "$f"; done', 'for f in @/MEMORY.md @/b.md; do cat "$f" | grep x; done', 'for f in @/*.md\ndo\n  wc -c "$f"\ndone',
    'M=@; for f in "$M"/*.md; do head -1 "$f"; done', 'for f in @/*.md; do head -1 "$f"; done | sort', 'for d in @; do ls "$d"; done; cd work && echo x > a.md']
  it.each(LOOPS)('a loop that only reads: %s', (cmd) => {
    for (const m of [sharedMemory(root), sharedMemory(agent('geri'))]) expect(bash(cmd.replaceAll('@', m), as('abel'))).toEqual(FREE)
  })
  const LOOP_WRITES = ['for f in @/*.md; do rm "$f"; done', 'for f in @/*.md; do echo x >> "$f"; done', 'for f in @/*.md; do g="$f"; rm "$g"; done',
    'for f in @/*.md; do for g in "$f"; do rm "$g"; done; done', 'for f in @/*.md; do :; done; rm "$f"', 'for f in @/*.md; do bash -c "rm $f"; done',
    'for f in @/*.md; do echo "$f"; done | xargs rm', 'for d in @; do cd "$d"; echo x > a.md; done', 'for d in @; do (cd "$d" && rm a.md); done',
    'for d in @; do g=$d; cd $g; rm a.md; done', 'for d in @; do pushd "$d"; rm a.md; popd; done', 'for f in $(rm @/a.md); do echo "$f"; done']
  it.each(LOOP_WRITES)('a loop that writes is denied: %s', (cmd) => {
    expect(bash(cmd.replaceAll('@', sharedMemory(root)), as('abel')).deny).toBe(true)
  })
  it('a loop whose list names another protected file too keeps the earlier rule', () => {
    const settings = join(home, '.claude', 'settings.json')
    expect(bash(`for f in ${sharedMemory(root)}/*.md ${settings}; do head -1 "$f"; done`, as('abel'))).toEqual(SUB)
    expect(bash(`S=${settings}; for f in ${sharedMemory(root)}/*.md $S; do head -1 "$f"; done`, as('abel'))).toEqual(SUB)
  })
  const EVERYDAY = ['T=$(mktemp -d); echo x > "$T/a.md"', 'T=$(mktemp -d); rm "$T"/a.md', 'T=$(mktemp -d); mkdir -p "$T/src"; cp a.ts "$T/src/a.ts"',
    'r=work; echo x > "$r/a.txt"', 'rm "$x"/a.md', 'rm -rf "$x/node_modules"', 'echo x > "$(mktemp -d)/a.md"', 'cp a.ts ${T}/a.ts', 'mv "$x/a" "$x/b"',
    'for d in a b; do rm -rf "$d/out"; done']
  it.each(EVERYDAY)('a write behind a name that spells no projects folder: %s', (cmd) => {
    expect(provisionMemoryBoundaryDir(agent('geri'))).toBe(true)
    field('geri', '{"memoryIsolation":true}')
    for (const n of ['samu', 'abel', 'geri']) for (const cwd of [agent(n), base]) expect([n, bash(cmd, as(n, cwd))]).toEqual([n, FREE])
  })
  it('a key folder behind an expansion is denied where the text spells its projects folder, and so is the memory folder', () => {
    for (const n of ['samu', 'abel']) {
      for (const p of [`${shared}/$k`, `"${shared}/$k"`, `${shared}/-a-$k`, '~/.claude/projects/$k', `"$x"/.claude/projects/${keyOf(root)}`,
        `${config('geri')}/projects/$k`, `"$x"/.claude-config/projects/${keyOf(root)}`, '"$x"/memory']) {
        expect([n, p, bash(`rm -rf ${p}`, as(n)).deny]).toEqual([n, p, true])
      }
      expect(bash(`P=${shared}; rm -rf "$P/${keyOf(root)}"`, as(n)).deny).toBe(true)
    }
  })
  it('the main agent writes them all', () => {
    for (const m of [sharedMemory(root), sharedMemory(agent('samu')), join(config('abel'), 'projects', keyOf(root), 'memory')]) writable(m, asMain())
  })
})

it('an MCP file tool goes by the same list', () => {
  const mcp = (p: string, o: object) => gateDecision('mcp__fs__write_file', { path: p, content: 'x' }, o)
  expect(mcp(join(sharedMemory(root), 'a.md'), as('abel'))).toEqual({ deny: true, reason: 'mcp-subagent-file' })
  expect(mcp(join(config('abel'), 'projects', keyOf(root), 'memory', 'a.md'), as('abel'))).toEqual(FREE)
})

it('a state that changes between two decisions is read again', () => {
  expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(FREE)
  field('samu', '{"memoryIsolation":true}')
  expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(SUB)
  field('samu', '{}')
  unlinkSync(join(config('samu'), 'projects'))
  mkdirSync(join(config('samu'), 'projects'))
  expect(write(join(sharedMemory(root), 'a.md'), as('samu'))).toEqual(SUB)
})
