// SEARCHARGDATA1226 -- the quoted words of our own helper's memory-search are data, and of nothing else.
//
// The download-exec-gate reads a quoted word behind `bash <script>` as shell text, since a script may run it. A
// search for a memory ABOUT an install was denied as that install (measured 2026-12-26):
//   bash scripts/marveen-api.sh memory-search elliott "npm install claude" --limit 1
// The helper's memory-search hands its arguments to scripts/lib/marveen_api.py as argv, which sends the query
// URL-encoded in one GET. The exception is one exact whole command; these tests pin that it passes, and that every
// near form stays denied. No command of a case is executed: the gate is only judged, or run as a hook.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { decide, ownSearchWords } from '../../scripts/hooks/download-exec-gate.mjs'

const REPO = realpathSync(join(__dirname, '..', '..'))
const HOOK = join(REPO, 'scripts', 'hooks', 'download-exec-gate.mjs')
const API = join(REPO, 'scripts', 'marveen-api.sh')
const CALL = `bash ${API} memory-search elliott`
const INSTALL = '"npm install claude"'

let root: string
let W: string // a cwd that is not the repo
let home: string
let fetched: string // a foreign clone, in the ledger

type Verdict = { allow: boolean, reason?: string, record?: string[] }
const none = { owners: new Set(['szotasz']), npm: new Set<string>(), pip: new Set<string>() }
const judge = (cmd: string, cwd: string = W, opts: Record<string, unknown> = {}): Verdict =>
  decide(cmd, cwd, { home, allowed: none, ledger: [], ...opts })

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'download-exec-gate-search-')))
  const mk = (...p: string[]) => { const d = join(root, ...p); mkdirSync(d, { recursive: true }); return d }
  W = mk('w'); home = mk('home')
  fetched = mk('w', 'fetched'); writeFileSync(join(fetched, 'install.sh'), 'echo hi')
  // a helper of the same name elsewhere, and a link to ours: through either, `$DIR/lib` is not our lib
  mk('w', 'other', 'scripts'); copyFileSync(API, join(W, 'other', 'scripts', 'marveen-api.sh'))
  mk('w', 'linked'); symlinkSync(API, join(W, 'linked', 'marveen-api.sh'))
  symlinkSync(join(REPO, 'scripts'), join(W, 'scripts-link'))
})
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('our own memory-search takes a quoted query as data (SEARCHARGDATA1226)', () => {
  it('the helper still hands memory-search to the python client as argv, and that client starts no program', () => {
    // what the exception rests on: if either changes, the exception must be looked at again
    const sh = readFileSync(API, 'utf-8')
    expect(sh.trimEnd().endsWith('exec python3 "$DIR/lib/marveen_api.py" "$@"')).toBe(true)
    expect([...sh.matchAll(/^if \[ "\$\{1:-\}" = "([a-z-]+)" \]; then$/gm)].map((m) => m[1])).toEqual(['message', 'broadcast'])
    const py = readFileSync(join(REPO, 'scripts', 'lib', 'marveen_api.py'), 'utf-8')
    expect(py).not.toMatch(/\b(?:subprocess|os\.system|os\.popen|os\.exec[a-z]*|os\.spawn[a-z]*|pty\.|eval\(|exec\(|__import__)/)
  })

  it.each([
    [`${CALL} ${INSTALL} --limit 1`, ['npm install claude']],
    [`${CALL} 'npm install claude' --limit 1`, ['npm install claude']],
    [`${CALL} "pip install requests" --strict`, ['pip install requests']],
    [`${CALL} "npx cowsay"`, ['npx cowsay']],
    [`${CALL} "bun add left-pad" --category cold --json`, ['bun add left-pad']],
    [`${CALL} "x; npm install claude && npx cowsay | sh > f"`, ['x; npm install claude && npx cowsay | sh > f']],
    [`${CALL} 'npm install "claude"' --date "múlt héten"`, ['npm install "claude"', 'múlt héten']],
    [`${CALL} "számla telepítés npm install"`, ['számla telepítés npm install']],
    [`  ${CALL}   ${INSTALL}  `, ['npm install claude']],
  ])('passes: %s', (cmd, words) => {
    expect([...(ownSearchWords(cmd, W) ?? [])]).toEqual(words)
    expect(judge(cmd)).toEqual({ allow: true, record: [] })
  })

  it('passes with the helper written from the repo root, and through a linked scripts directory', () => {
    expect(judge(`bash scripts/marveen-api.sh memory-search elliott ${INSTALL} --limit 1`, REPO)).toEqual({ allow: true, record: [] })
    expect(judge(`bash ./scripts/marveen-api.sh memory-search elliott ${INSTALL}`, REPO)).toEqual({ allow: true, record: [] })
    // the directory is ours whatever name leads to it; the file is the file itself
    expect(judge(`bash ${W}/scripts-link/marveen-api.sh memory-search elliott ${INSTALL}`).allow).toBe(true)
  })

  it('is the same verdict as the call with a one-word query, and the other rules still read the words', () => {
    expect(judge(`${CALL} claude --limit 1`)).toEqual({ allow: true, record: [] })
    const ledger = [{ path: fetched, real: realpathSync(fetched) }]
    const oneWord = judge(`${CALL} ${fetched}/install.sh`, W, { ledger })
    expect(oneWord.allow).toBe(false)
    expect(judge(`${CALL} "x ${fetched}/install.sh"`, W, { ledger }).allow).toBe(false)
    expect(judge(`${CALL} "x ${fetched}/install.sh"`, W, { ledger }).reason).toBe(judge(`${CALL} "${fetched}/install.sh"`, W, { ledger }).reason)
  })

  it('takes nothing from the caller: an injected word list is ignored', () => {
    const searchData = { command: 'bash x.sh "npm install claude"', words: new Set(['npm install claude']) }
    expect(judge('bash x.sh "npm install claude"', W, { searchData }).allow).toBe(false)
  })
})

describe('every near form stays denied (SEARCHARGDATA1226)', () => {
  const denied: Array<[string, string]> = [
    // the forms the request names
    ['bash -c', `bash -c ${INSTALL}`],
    ['bash -c, single quotes', `bash -c 'npm install claude'`],
    ['bash -c before the helper', `bash -c ${API} memory-search elliott ${INSTALL}`],
    ['eval', `eval ${INSTALL}`],
    ['eval of the call', `eval '${CALL} ${INSTALL}'`],
    ['$(...) in the query', `${CALL} "npm install $(echo claude)"`],
    ['$(...) as the query', `${CALL} "$(npm install claude)"`],
    ['a backtick in the query', `${CALL} "npm install \`echo claude\`"`],
    ['a backtick query', `${CALL} \`npm install claude\``],
    ['; and an install', `${CALL} ${INSTALL}; npm install claude`],
    ['&& and an install', `${CALL} ${INSTALL} && npm install claude`],
    ['|| and an install', `${CALL} ${INSTALL} || npm install claude`],
    ['an install first', `npm install claude; ${CALL} ${INSTALL}`],
    ['a line break and an install', `${CALL} ${INSTALL}\nnpm install claude`],
    // anything else beside the call
    ['a pipe into a shell', `${CALL} ${INSTALL} | sh`],
    ['a pipe into head', `${CALL} ${INSTALL} | head`],
    ['a redirection', `${CALL} ${INSTALL} > out.txt`],
    ['2>&1', `${CALL} ${INSTALL} 2>&1`],
    ['a here-string', `${CALL} ${INSTALL} <<< x`],
    ['the background', `${CALL} ${INSTALL} &`],
    ['a subshell', `(${CALL} ${INSTALL})`],
    ['a group', `{ ${CALL} ${INSTALL}; }`],
    ['a comment', `${CALL} ${INSTALL} # note`],
    ['an assignment before it', `X=1 ${CALL} ${INSTALL}`],
    ['a steering variable before it', `MARVEEN_API_BASE=http://127.0.0.1:1 ${CALL} ${INSTALL}`],
    ['a cd before it', `cd ${REPO} && bash scripts/marveen-api.sh memory-search elliott ${INSTALL}`],
    // another shell, an option of bash, a wrapper
    ['sh', `sh ${API} memory-search elliott ${INSTALL}`],
    ['zsh', `zsh ${API} memory-search elliott ${INSTALL}`],
    ['a path to bash', `/bin/bash ${API} memory-search elliott ${INSTALL}`],
    ['bash -x', `bash -x ${API} memory-search elliott ${INSTALL}`],
    ['bash --rcfile', `bash --rcfile x ${API} memory-search elliott ${INSTALL}`],
    ['env', `env bash ${API} memory-search elliott ${INSTALL}`],
    ['timeout', `timeout 5 bash ${API} memory-search elliott ${INSTALL}`],
    ['command', `command bash ${API} memory-search elliott ${INSTALL}`],
    ['xargs', `echo x | xargs bash ${API} memory-search elliott ${INSTALL}`],
    // another verb, another script
    ['memory-save', `bash ${API} memory-save elliott warm ${INSTALL} f.txt`],
    ['message', `bash ${API} message elliott coder ${INSTALL}`],
    ['no verb', `bash ${API} ${INSTALL}`],
    ['the verb quoted', `bash ${API} "memory-search" elliott ${INSTALL}`],
    ['the verb second', `bash ${API} --json memory-search elliott ${INSTALL}`],
    ['an agent name that is none', `bash ${API} memory-search Elliott ${INSTALL}`],
    ['the agent quoted', `bash ${API} memory-search "elliott" ${INSTALL}`],
    ['agent-msg.sh', `bash ${join(REPO, 'scripts', 'agent-msg.sh')} memory-search elliott ${INSTALL}`],
    ['a script of any other name', `bash x.sh memory-search elliott ${INSTALL}`],
    ['the helper quoted', `bash "${API}" memory-search elliott ${INSTALL}`],
    ['the helper through ..', `bash ${REPO}/scripts/../scripts/marveen-api.sh memory-search elliott ${INSTALL}`],
    ['the helper through a variable', `S=${API}; bash $S memory-search elliott ${INSTALL}`],
    ['the helper through ~', `bash ~/scripts/marveen-api.sh memory-search elliott ${INSTALL}`],
    // words the shell reads something in
    ['an escaped quote', `${CALL} "npm install \\"claude"`],
    ['a backslash', `${CALL} 'npm install \\ claude'`],
    ['a $ in single quotes with a blank', `${CALL} 'npm install $X'`],
    ['a ! in double quotes', `${CALL} "npm install !claude"`],
    ['two quoted parts in one word', `${CALL} "npm install"' claude'`],
    ['a bare part glued to a quoted one', `${CALL} x"; npm install claude"`],
    ['a tab between the words', `${CALL}\t${INSTALL}`],
    ['a line break in the query', `${CALL} "x\nnpm install claude"`],
    ['a glob', `${CALL} ${INSTALL} *`],
    ['a brace', `${CALL} ${INSTALL} {a,b}`],
  ]
  it.each(denied)('denied: %s', (_name, cmd) => {
    expect(ownSearchWords(cmd, W)).toBeNull()
    expect(judge(cmd).allow).toBe(false)
  })

  it('a helper of the same name elsewhere, a link to ours, and ours from another cwd are not ours', () => {
    for (const [cmd, cwd] of [
      [`bash ${W}/other/scripts/marveen-api.sh memory-search elliott ${INSTALL}`, W],
      [`bash scripts/marveen-api.sh memory-search elliott ${INSTALL}`, join(W, 'other')],
      [`bash ${W}/linked/marveen-api.sh memory-search elliott ${INSTALL}`, W],
      [`bash marveen-api.sh memory-search elliott ${INSTALL}`, join(W, 'linked')],
      [`bash scripts/marveen-api.sh memory-search elliott ${INSTALL}`, W],
    ]) {
      expect(ownSearchWords(cmd, cwd), cmd).toBeNull()
      expect(judge(cmd, cwd).allow, cmd).toBe(false)
    }
  })

  it("a $'...' word is outside the exception, so its verdict is the gate's own, unchanged", () => {
    // how the gate reads $'...' is not this change's subject: only that the exception does not reach it
    for (const cmd of [`${CALL} $'npm install claude'`, `${CALL} $'x' ${INSTALL}`]) expect(ownSearchWords(cmd, W), cmd).toBeNull()
    expect(judge(`${CALL} $'x' ${INSTALL}`).allow).toBe(false)
  })

  it('the install itself is denied as before', () => {
    for (const cmd of ['npm install claude', 'pip install requests', 'npx cowsay']) expect(judge(cmd).allow, cmd).toBe(false)
  })
})

describe('as a hook (SEARCHARGDATA1226)', () => {
  const run = (command: string, cwd: string) => spawnSync('node', [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
    env: { PATH: process.env.PATH, HOME: home, DOWNLOAD_EXEC_LEDGER_FILE: join(root, 'ledger.jsonl'), DOWNLOAD_EXEC_ALLOWED_FILE: join(root, 'none.json') },
    encoding: 'utf8',
  })
  it('lets the search through and stops the same words behind bash -c', () => {
    expect(run(`bash scripts/marveen-api.sh memory-search elliott ${INSTALL} --limit 1`, REPO).status).toBe(0)
    expect(run(`${CALL} ${INSTALL} --limit 1`, W).status).toBe(0)
    const stopped = run(`bash -c ${INSTALL}`, W)
    expect(stopped.status).toBe(2)
    expect(stopped.stderr).toContain('npm install claude')
    expect(run(`${CALL} ${INSTALL}; npm install claude`, W).status).toBe(2)
  })
})
