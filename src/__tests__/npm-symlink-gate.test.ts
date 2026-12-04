// NPMSYMLINK1020 -- no package install into a node_modules that is a symlink.
//
// The failure it prevents was measured 2026-10-20 18:36: `npm ci` in a PR worktree whose
// node_modules linked to the live install emptied the live node_modules. Every directory and link
// here lives in a scratch dir; the hook is only ever RUN, no package manager is started.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { decide, installCall } from '../../scripts/hooks/npm-symlink-gate.mjs'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'hooks', 'npm-symlink-gate.mjs')

let root: string
let linked: string // a checkout whose node_modules is a symlink to `shared`
let real: string // a checkout with a node_modules of its own
let bare: string // a checkout with no node_modules yet
let shared: string // the directory the link points to (stands in for the live install's)
const ENV = { HOME: '/nonexistent-home' }

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'npm-symlink-gate-'))
  const mk = (...p: string[]) => { const d = join(root, ...p); mkdirSync(d, { recursive: true }); return d }
  shared = mk('live', 'node_modules')
  writeFileSync(join(shared, 'canary'), 'x')
  for (const name of ['linked', 'real', 'bare']) writeFileSync(join(mk(name), 'package.json'), '{}')
  linked = join(root, 'linked'); real = join(root, 'real'); bare = join(root, 'bare')
  symlinkSync(shared, join(linked, 'node_modules'))
  mk('real', 'node_modules')
  mk('linked', 'src', 'deep')
})
afterAll(() => {
  // The canary proves the tests never wrote through the link.
  expect(existsSync(join(shared, 'canary'))).toBe(true)
  rmSync(root, { recursive: true, force: true })
})

const deny = (cmd: string, cwd: string) => !decide(cmd, cwd, ENV).allow

describe('npm-symlink-gate: an install into a symlinked node_modules is denied', () => {
  it('the cases of the request', () => {
    expect(deny('npm ci', linked)).toBe(true)
    expect(deny('npm ci', real)).toBe(false)
    expect(deny('npm ci', bare)).toBe(false)
    expect(deny(`cd ${linked} && npm ci`, real)).toBe(true)
    expect(deny(`npm --prefix ${linked} ci`, real)).toBe(true)
    for (const c of ['ls', 'git status', 'npx vitest run', 'node scripts/x.mjs', 'npm test', 'npm run build', 'cat node_modules/x'])
      expect({ c, deny: deny(c, linked) }).toEqual({ c, deny: false })
  })
  it('every writing subcommand and manager, and the directory as each one names it', () => {
    for (const c of ['npm install', 'npm i', 'npm i -D vitest', 'npm rebuild', 'npm uninstall x', 'npm update', 'npm prune',
      'npm install-clean', 'npm --loglevel silent ci', 'NODE_ENV=x npm ci', 'env -u X npm ci', 'timeout 600 npm ci',
      'pnpm install', 'pnpm i', 'pnpm add x', 'yarn', 'yarn install', 'yarn --frozen-lockfile', 'bun install',
      '/usr/bin/npm ci', 'npm ci --no-audit --no-fund 2>&1 | tail -3',
    ]) expect({ c, deny: deny(c, linked) }).toEqual({ c, deny: true })
    for (const c of [`npm --prefix=${linked} ci`, `pnpm -C ${linked} install`, `pnpm --dir ${linked} i`, `yarn --cwd ${linked} install`,
      `cd ${linked}; npm ci`, `pushd ${linked} && npm ci`, `(cd ${linked} && npm ci)`, `cd ${linked}/src && npm ci`,
      `cd '${linked}' && npm ci`, 'cd ../linked && npm ci', `env -C ${linked} npm ci`, `echo $(cd ${linked} && npm ci)`,
      // a literal this command assigned is read (measured on the fleet corpus: `W=...; cd $W/doc && npm install`)
      `W=${root}; cd $W/linked && npm ci`, `export W=${linked}; npm --prefix "$W" ci`, `W=${root}; cd \${W}/linked && npm ci`,
    ]) expect({ c, deny: deny(c, real) }).toEqual({ c, deny: true })
    // npm acts on the nearest package.json: a subdirectory of a linked checkout is the checkout
    expect(deny('npm ci', join(linked, 'src', 'deep'))).toBe(true)
  })
  it('passes what does not write that node_modules', () => {
    for (const c of ['npm -g install x', 'npm install --global x', 'npm run ci', 'npm help install', 'npm', 'pnpm',
      `cd ${real} && npm ci`, `npm --prefix ${real} ci`, "git commit -m 'npm ci in a linked tree'",
      "cat <<'EOF'\nnpm ci\nEOF",
      // single quotes hold a separator: the text is inert, not a second command
      "echo 'done; npm ci'", "echo 'x && npm ci'",
    ]) expect({ c, deny: deny(c, linked) }).toEqual({ c, deny: false })
  })
  it('fails closed on a directory it cannot read, for installs only', () => {
    for (const c of ['cd "$WT" && npm ci', 'npm --prefix "$WT" ci', 'cd $(mktemp -d) && npm ci', 'cd `mktemp -d` && npm ci',
      'cd "$(mktemp -d)" && npm ci', 'cd - && npm ci', 'cd "$WT" && cd sub && npm ci', 'env -C "$WT" npm ci'])
      expect({ c, deny: deny(c, real) }).toEqual({ c, deny: true })
    // an assignment that is not a literal does not resolve
    for (const c of [`W=$(mktemp -d); cd $W && npm ci`, `W=${real}; W=$X; cd $W && npm ci`])
      expect({ c, deny: deny(c, real) }).toEqual({ c, deny: true })
    expect(deny(`W=${root}; cd $W/real && npm ci`, linked)).toBe(false)
    for (const c of ['cd "$WT" && ls', 'cd "$WT" && npm test'])
      expect({ c, deny: deny(c, real) }).toEqual({ c, deny: false })
  })
  it('installCall reads the subcommand past option values', () => {
    expect(installCall('npm --loglevel silent ci')).toEqual({ dirWord: null })
    expect(installCall('npm run install')).toBe(null)
    expect(installCall('npm -C /x i')).toEqual({ dirWord: '/x' })
  })
  it('the hook process: exit 2 with the way out on stderr, exit 0 otherwise', () => {
    const run = (command: string, cwd: string, tool = 'Bash') =>
      spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_name: tool, cwd, tool_input: { command } }), encoding: 'utf-8' })
    const r = run('npm ci', linked)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain(`${join(linked, 'node_modules')} is a symlink -> ${shared}`)
    expect(r.stderr).toContain(`rm '${join(linked, 'node_modules')}'`)
    expect(run('npm ci', real).status).toBe(0)
    expect(run('ls', linked).status).toBe(0)
    expect(run('npm ci', linked, 'Read').status).toBe(0)
    expect(spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf-8' }).status).toBe(0)
  })
})
