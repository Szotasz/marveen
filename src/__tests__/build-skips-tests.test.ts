import { describe, it, expect, afterAll } from 'vitest'
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { spawnSync, execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

// The production build compiles src/ without the tests (tsconfig.build.json), so an
// untracked local test that imports a local change the update's auto-stash set aside
// can no longer fail the update's build. The typecheck still covers the tests. When
// the build fails anyway, update.sh names the untracked .ts files under src/ that the
// build does compile. These tests run the real tsc file list, and the real
// untracked_src_ts_note() and build-failure block from update.sh against a real git
// tree (npm stubbed).

const ROOT = resolve(__dirname, '..', '..')
const UPDATE = readFileSync(join(ROOT, 'update.sh'), 'utf-8')
const SANDBOX = mkdtempSync(join(tmpdir(), 'upd-untracked-'))
afterAll(() => { rmSync(SANDBOX, { recursive: true, force: true }) })

function fn(name: string): string {
  const m = UPDATE.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm'))
  expect(m, `${name}() not found in update.sh`).not.toBeNull()
  return m![0]
}

// The real call site: the build attempt through the exit 6 that closes its failure branch.
function buildFailureBlock(): string {
  const start = UPDATE.indexOf('  if ! retry 2 3 npm run build --silent; then\n')
  expect(start, 'build call site not found').toBeGreaterThan(-1)
  const end = UPDATE.indexOf('    exit 6\n  fi\n', start)
  expect(end, 'build failure exit not found').toBeGreaterThan(start)
  return UPDATE.slice(start, end + '    exit 6\n  fi\n'.length)
}

function tscFiles(project: string): string[] {
  const out = execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', project, '--listFilesOnly'],
    { cwd: ROOT, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\n').filter((l) => l.includes('/src/'))
}

describe('the production build leaves the tests out, the typecheck keeps them', () => {
  it('package.json: build uses tsconfig.build.json, typecheck the full tsconfig', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts.build).toBe('node scripts/package-api-helper-rules.cjs && tsc -p tsconfig.build.json && node scripts/write-built-commit.cjs')
    expect(pkg.scripts.typecheck).toBe('tsc --noEmit')
    // The excludes themselves: the whole tests directory (fixtures and setup files included) and any *.test.ts
    // elsewhere under src/, which the tree has none of today, so the file list below cannot show that half.
    const build = JSON.parse(readFileSync(join(ROOT, 'tsconfig.build.json'), 'utf8')) as { extends: string; exclude: string[]; include?: string[] }
    expect(build.extends).toBe('./tsconfig.json')
    expect(build.include).toBeUndefined()
    expect(build.exclude).toEqual(['node_modules', 'dist', 'src/__tests__', 'src/**/*.test.ts'])
  })

  it('tsc file lists: the build config holds no test, the full config holds every test', () => {
    const build = tscFiles('tsconfig.build.json')
    const full = tscFiles('tsconfig.json')
    expect(build.some((f) => f.endsWith('/src/index.ts'))).toBe(true)
    expect(build.filter((f) => f.includes('/src/__tests__/') || f.endsWith('.test.ts'))).toEqual([])
    expect(full.filter((f) => f.includes('/src/__tests__/')).length).toBeGreaterThan(100)
    // Everything else is the same: the build drops the tests and nothing more.
    const rest = full.filter((f) => !f.includes('/src/__tests__/') && !f.endsWith('.test.ts'))
    expect(build.sort()).toEqual(rest.sort())
  })
})

interface Run { code: number; out: string; status: string; msg: string; npmLog: string }

function makeTree(untracked: string[]): string {
  const dir = mkdtempSync(join(SANDBOX, 'tree-'))
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  mkdirSync(join(dir, 'src', '__tests__'), { recursive: true })
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const a = 1\n')
  writeFileSync(join(dir, '.gitignore'), 'src/ignored-local.ts\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
  for (const f of untracked) {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), 'export {}\n')
  }
  return dir
}

function note(dir: string, lang: string): string {
  const r = spawnSync('bash', ['-c', [`MARVEEN_LANG=${lang}`, fn('untracked_src_ts_note'), 'untracked_src_ts_note'].join('\n')], { cwd: dir, encoding: 'utf-8' })
  expect(r.status).toBe(0)
  return r.stdout
}

function runBuildFailure(dir: string, lang: string): Run {
  const script = [
    'set -e',
    `INSTALL_DIR='${dir}'`,
    `BUILT_COMMIT_FILE='${dir}/dist/.built-commit'`,
    `MARVEEN_LANG=${lang}`,
    "RED=''; NC=''; DIM=''",
    'OLD_VERSION=abc1234; OLD_VERSION_FULL=""',
    'STASHED_AUTO=0',
    'RESULT_STATUS=failed; RESULT_MSG=""',
    `trap 'printf "%s" "$RESULT_STATUS" > "${dir}/.status"; printf "%s" "$RESULT_MSG" > "${dir}/.msg"' EXIT`,
    `npm() { echo "npm $*" >> '${dir}/.npm.log'; [ "$1" = run ] && [ "$2" = build ] && return 2; return 0; }`,
    'sleep() { :; }',
    fn('retry'),
    fn('pop_auto_stash'),
    fn('restore_stash_before_exit'),
    fn('untracked_src_ts_note'),
    buildFailureBlock(),
    'echo UNREACHED',
  ].join('\n')
  const r = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf-8' })
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf-8') : '')
  return { code: r.status ?? -1, out: r.stdout + r.stderr, status: read('.status'), msg: read('.msg'), npmLog: read('.npm.log') }
}

describe('update.sh: a failed build names the untracked .ts files the build compiles', () => {
  const files = ['src/local-helper.ts', 'src/sub/deep-local.ts', 'src/view.tsx', 'src/__tests__/local.test.ts', 'src/other.test.ts',
    'src/sub/nested.test.ts', 'src/__tests__/fixtures/local-fixture.ts', 'src/ignored-local.ts', 'src/notes.json', 'scripts/local.ts']
  const listed = 'src/ignored-local.ts, src/local-helper.ts, src/sub/deep-local.ts, src/view.tsx'

  it('lists the untracked .ts/.tsx under src/ that tsc compiles (gitignored ones too, tests not), with the count', () => {
    const dir = makeTree(files)
    const hu = note(dir, 'hu')
    expect(hu).toContain('4 nem követett .ts/.tsx fájl')
    expect(hu).toContain(listed)
    for (const f of ['local.test.ts', 'other.test.ts', 'nested.test.ts', 'local-fixture.ts', 'notes.json', 'scripts/local.ts']) expect(hu).not.toContain(f)
    const en = note(dir, 'en')
    expect(en).toContain('4 untracked .ts/.tsx file(s) under src/')
    expect(en).toContain(listed)
  })

  it('an accented name stays readable; a control character never reaches the note or the log raw', () => {
    const dir = makeTree(['src/ékezet.ts', 'src/a\nb.ts', 'src/\u001b[31mred.ts'])
    const en = note(dir, 'en')
    expect(en).toContain('3 untracked .ts/.tsx file(s)')
    expect(en).toContain('src/ékezet.ts')
    expect(en).not.toMatch(/[\u0000-\u001f\u007f]/)
    const r = runBuildFailure(dir, 'en')
    expect(r.code).toBe(6)
    expect(r.out).toContain('src/ékezet.ts')
    expect(r.out).not.toContain('\u001b')
    expect(r.msg).not.toMatch(/[\u0000-\u001f\u007f]/)
  })

  it('prints nothing when there is none (tests and non-.ts files alone do not count)', () => {
    const dir = makeTree(['src/__tests__/local.test.ts', 'src/notes.json'])
    expect(note(dir, 'hu')).toBe('')
    expect(note(dir, 'en')).toBe('')
  })

  it('names at most five, with the full count', () => {
    const dir = makeTree(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => `src/l-${x}.ts`))
    const en = note(dir, 'en')
    expect(en).toContain('7 untracked .ts/.tsx file(s)')
    expect(en).toContain('src/l-a.ts, src/l-b.ts, src/l-c.ts, src/l-d.ts, src/l-e.ts, ...')
    expect(en).not.toContain('src/l-f.ts')
  })

  it('the build-failure branch carries the note in RESULT_MSG, in both languages, and still rolls back', () => {
    const dir = makeTree(files)
    const hu = runBuildFailure(dir, 'hu')
    expect(hu.code).toBe(6)
    expect(hu.out).not.toContain('UNREACHED')
    expect(hu.status).toBe('rolled-back')
    expect(hu.msg).toContain('A build elbukott')
    expect(hu.msg).toContain(listed)
    expect(hu.out).toContain('src/local-helper.ts')
    const en = runBuildFailure(makeTree(files), 'en')
    expect(en.code).toBe(6)
    expect(en.msg).toContain('The build failed; the system rolled back to the previous working version (abc1234).')
    expect(en.msg).toContain('4 untracked .ts/.tsx file(s) under src/')
  })

  it('without untracked files the message is the plain rollback text', () => {
    const r = runBuildFailure(makeTree([]), 'hu')
    expect(r.code).toBe(6)
    expect(r.msg).toBe('A build elbukott; a rendszer visszaallt a korabbi mukodo verziora (abc1234). A frissites nem ment ki.')
  })
})
