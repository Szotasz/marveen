// GITFORMS1224: three git writes the install rule read as harmless. git stops reading `config` options at the key, so
// `config <key> --list` writes "--list" (measured, git 2.43); a here-string's word took the NEXT argument with it
// (`tag <<< q <name>` read as `tag`); a wrapper hid git from the rule (`env -C "$OLDPWD" git checkout`).
// Decisions on a temp install root; nothing here runs git.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let wt: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'git-forms-')))
  root = join(base, 'Install')
  wt = join(base, 'wt')
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(root, 'agents', 'samu'), { recursive: true })
  mkdirSync(join(wt, '.git'), { recursive: true })
  writeFileSync(join(root, '.git', 'config'), '')
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const DENY_GIT = { deny: true, reason: 'git' }
const PASS = { deny: false }
// from an agent's folder inside the install, as the main agent and as a sub-agent
const verdicts = (raw: string) => {
  const command = raw.replaceAll('@R@', root).replaceAll('@W@', wt)
  const cwd = join(root, 'agents', 'samu')
  return [false, true].map((subAgent) =>
    gateDecision('Bash', { command }, { root, cwd, subAgent, projectDir: subAgent ? cwd : root, configDir: null }))
}
const expectBoth = (cmd: string, want: object) => { for (const v of verdicts(cmd)) expect(v, cmd).toEqual(want) }

describe('git config: an option behind the key is a value, not a read', () => {
  it.each([
    'git -C @R@ config user.name --list',
    'git -C @R@ config user.name -l',
    'git -C @R@ config user.name --get',
    'git -C @R@ config user.name --get-all',
    'git -C @R@ config -- user.name --list',
    'cd @R@ && git config user.name --list',
    // a worktree shares the install's .git/config
    'git -C @W@ config core.hooksPath --list',
    'git -C @W@ config remote.origin.url -l',
    'git -C @W@ config -t path core.hooksPath /tmp/x',
  ])('%s is denied', (cmd) => expectBoth(cmd, DENY_GIT))

  it.each([
    'git -C @R@ config --list',
    'git -C @R@ config -l',
    'git -C @R@ config --get user.name',
    'git -C @R@ config --global --get user.name',
    'git -C @R@ config --show-origin --list',
    'git -C @R@ config --file /tmp/x --list',
    'git -C @R@ config -t bool --get core.bare',
    'git -C @R@ config --get remote.origin.url',
    'git -C @W@ config core.hooksPath',
    'git -C @W@ config --get core.hooksPath',
    'git -C @W@ config user.name x',
  ])('%s passes', (cmd) => expectBoth(cmd, PASS))
})

describe('git behind a here-string: the arguments after its word still count', () => {
  it.each([
    'git -C @R@ tag <<< q evil',
    'git -C @R@ tag <<<q evil',
    "git -C @R@ tag <<< 'a b' evil",
    'git -C @R@ tag 0<<< q evil',
    'git -C @R@ tag <<< "$(date)" evil',
    'git -C @R@ branch <<< q evil',
    'git -C @R@ fetch <<< q evil',
    '<<< q git -C @R@ tag evil',
    'timeout 5 git -C @R@ tag <<< q evil',
    'git -C @W@ config core.hooksPath <<< q /tmp/x',
  ])('%s is denied', (cmd) => expectBoth(cmd, DENY_GIT))

  it.each([
    'cd @R@ && git log <<< q',
    'cd @R@ && git tag -l <<< q',
    'cd @R@ && git config --get user.name <<< q',
    'git -C @W@ tag <<< q v1',
    "grep -c tag <<< 'git tag evil'",
  ])('%s passes', (cmd) => expectBoth(cmd, PASS))
})

describe('git behind a wrapper is judged where the wrapper runs it', () => {
  it.each([
    'cd @W@ && r=$(env -C "$OLDPWD" git checkout -q x)',
    'cd @W@ && env -C "$OLDPWD" git checkout -q x',
    'env -C @R@ git checkout -q x',
    'cd @W@ && env -C @R@ git checkout -q x',
    'env -iC @R@ git checkout -q x',
    'env -u X git -C @R@ checkout -q x',
    "env -S 'git -C @R@ checkout -q x'",
    "env -S '-C @R@ git checkout -q x'",
    'sudo -D @R@ git checkout -q x',
    'sudo -u x git -C @R@ checkout -q x',
    'timeout 5 git -C @R@ checkout -q x',
    'nice -n 5 git -C @R@ checkout -q x',
    'nohup git -C @R@ checkout -q x',
    'command git -C @R@ checkout -q x',
    'xargs git -C @R@ checkout -q x',
    'echo "$(timeout 5 git -C @R@ tag evil)"',
    // a wrapper's plain pull does not open the refspec behind a here-string
    'timeout 5 git -C @R@ pull <<< q evil',
  ])('%s is denied', (cmd) => expectBoth(cmd, DENY_GIT))

  // shell code naming the root: the text reading denies it first, under its own reason, as with a plain git
  it("bash -c 'env -C <root> git checkout' is denied", () => {
    for (const v of verdicts("bash -c 'env -C @R@ git checkout -q x'")) expect(v.deny).toBe(true)
  })

  it.each([
    'env -C @W@ git checkout -q x',
    'cd @W@ && timeout 60 git commit -q -m x',
    'timeout 60 git -C @W@ commit -q -m x',
    'timeout 60 git -C @R@ status',
    'nohup git -C @R@ fetch',
    'env -C @R@ git log --oneline -1',
    'timeout 30 git -C @R@ pull --ff-only origin develop',
    'cd @W@ && r=$(env -C "$OLDPWD" git rev-parse HEAD)',
    'command -v git',
  ])('%s passes', (cmd) => expectBoth(cmd, PASS))
})
