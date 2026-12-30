import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, isSendInvocation, scriptRunSends } from '../../scripts/email-send-gate.mjs'

// Every directory a test makes under tmpdir() is removed once this file's tests are done.
const tmpDirs: string[] = []
function trackTmp(dir: string): string {
  tmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// SCRIPTSENDGATE1020: the sub-agent hard gate recognised a Python sender only
// by the file name send.py, so a self-written SMTP script under any other name
// (`python3 helden_send.py --to x@y.hu < body.txt`) went straight through.
// The narrowing lives in gateDecision only, NOT in isSendInvocation: that
// function is the shared contract with the main agent's python gates, where
// the owner's single chat approval is the rule.

const SMTP_SCRIPT = [
  'import argparse, smtplib',
  'from email.message import EmailMessage',
  'with smtplib.SMTP("mail.example.invalid", 587) as s:',
  '    s.send_message(EmailMessage())',
].join('\n')
// telethon's client.send_message is a Telegram call, not a mail: no SMTP import
const TELETHON_SCRIPT = [
  'from telethon import TelegramClient',
  'client = TelegramClient("s", 1, "h")',
  'client.send_message("me", "__wd_ping")',
].join('\n')

function workdir(files: Record<string, string>): string {
  const dir = trackTmp(mkdtempSync(join(tmpdir(), 'script-send-gate-')))
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
}

const bash = (command: string, cwd: string) => gateDecision('Bash', { command }, null, cwd)

describe('a sender script under any name (SCRIPTSENDGATE1020)', () => {
  it('denies an interpreter-run script given an address after --to/--cc/--bcc, file or no file', () => {
    const cwd = workdir({})
    for (const cmd of [
      'python3 helden_send.py --to a@example.invalid --subject X --attach f.pdf < body.txt',
      'python3 /nowhere/x.py --to=a@example.invalid',
      'python3.12 -u x.py --cc b@example.invalid',
      'python3 x.py --subject S --bcc c@example.invalid',
      'node mailer.mjs --to a@example.invalid',
    ]) {
      const v = bash(cmd, cwd)
      expect(v.deny, cmd).toBe(true)
      expect(v.kind, cmd).toBe('script-send')
    }
  })

  it('denies a script whose file uses an SMTP library, resolved against the session cwd', () => {
    const cwd = workdir({ 'helden_send.py': SMTP_SCRIPT, 'aio.py': 'import aiosmtplib\n', 'y.py': 'import yagmail\n' })
    for (const cmd of [
      'python3 helden_send.py < body.txt',
      `python3 ${join(cwd, 'helden_send.py')}`,
      'python3 -I aio.py',
      'timeout 60 python3 y.py',
      'cd /tmp && python3 helden_send.py',
      './helden_send.py',
    ]) {
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
  })

  it('denies a node script that uses nodemailer', () => {
    const cwd = workdir({ 'm.mjs': "import nodemailer from 'nodemailer'\n" })
    expect(bash('node m.mjs', cwd).deny).toBe(true)
    expect(bash('tsx m.mjs', cwd).deny).toBe(true)
  })

  it('lets through what is not a mail send', () => {
    const cwd = workdir({
      'prober.py': TELETHON_SCRIPT,
      'kreta_heti.py': 'print("weekly page")\n',
      // JSCDSEND1104: a missing script is a send now (as in the python twin), so this control names a real file
      'ncore.py': 'print("search")\n',
      'plain.mjs': 'console.log(1)\n',
      'notes.txt': 'smtplib is mentioned here, but this is no script',
    })
    for (const cmd of [
      'python3 prober.py',
      // a Telegram chat id after --to is no address
      'python3 kreta_heti.py --to 8224042443',
      'python3 ncore.py search "x" --top 40 --json',
      'node plain.mjs',
      'cat notes.txt',
      'grep -rn smtplib scripts/',
      'python3 -c "print(1)"',
    ]) {
      expect(bash(cmd, cwd).deny, cmd).toBe(false)
    }
  })

  it('stays out of isSendInvocation, the contract shared with the main agent gates', () => {
    const cwd = workdir({ 'helden_send.py': SMTP_SCRIPT })
    const cmd = 'python3 helden_send.py --to a@example.invalid < body.txt'
    expect(isSendInvocation(cmd)).toBe(false)
    expect(scriptRunSends(cmd, cwd)).toBe(true)
  })

  it('the hook entrypoint resolves the script against the payload cwd', () => {
    const cwd = workdir({ 'helden_send.py': SMTP_SCRIPT, 'other.py': 'print(1)\n' })
    const hook = join(__dirname, '..', '..', 'scripts', 'email-send-gate.mjs')
    const run = (command: string) => spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
      encoding: 'utf-8', timeout: 15_000,
    })
    const sent = run('python3 helden_send.py')
    expect(sent.status).toBe(0)
    expect(JSON.parse(sent.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    const other = run('python3 other.py')
    expect(other.status).toBe(0)
    expect(other.stdout).toBe('')
    // JSCDSEND1104 (Samu 69516/69538): an ADDRESSED run of a missing script is denied, and the message says the
    // script must exist at run time; without an address it passes
    const missing = run('python3 missing.py --to a@example.invalid')
    expect(missing.status).toBe(0)
    const reason = JSON.parse(missing.stdout).hookSpecificOutput.permissionDecisionReason as string
    expect(reason).toContain('NEM LETEZIK')
    expect(reason).toContain('literalis uttal')
    const unaddressed = run('python3 missing.py')
    expect(unaddressed.status).toBe(0)
    expect(unaddressed.stdout).toBe('')
    // ISSUE2582 TIGHTENING (Samu 72403 / 72415): an undecidable script path is denied without an address too, and the
    // reason names the way out (a literal path, or a literal assignment in the same command)
    const undecidable = run('python3 $S/other.py')
    expect(undecidable.status).toBe(0)
    const why = JSON.parse(undecidable.stdout).hookSpecificOutput.permissionDecisionReason as string
    expect(why).toContain('VALTOZOBOL')
    expect(why).toContain('literalis uttal')
    expect(why).toContain('D=/abszolut/ut; python3 $D/x.py')
    // the way out works: the same run with the variable set to a literal in the command (the measured fleet shape,
    // a for loop after the assignment) passes
    const bound = run(`S=${cwd}; for i in 1 2; do python3 $S/other.py $i; done`)
    expect(bound.status).toBe(0)
    expect(bound.stdout).toBe('')
  })
})

// First-round review of #2087 (Szotasz, 2026-10-20): two stated claims did not
// hold (an extensionless file run through its #!, an address under -m), shell
// -c strings and one level of helper modules were not seen, and the bare-word
// content match denied files that only NAME a mail library.
describe('sender scripts, review round 1 (SCRIPTSENDGATE1020)', () => {
  const NOEXT_PY = '#!/usr/bin/env python3\nimport smtplib\nsmtplib.SMTP("h")\n'

  it('reads an extensionless, directly executed file by its #! line', () => {
    const cwd = workdir({
      noext_sender: NOEXT_PY,
      node_sender: "#!/usr/bin/env -S node --no-warnings\nconst m = require('nodemailer')\n",
      py_by_path: '#!/usr/bin/python3.12\nfrom smtplib import SMTP_SSL\n',
      shell_tool: '#!/bin/sh\n# smtplib\nimport smtplib\n',
    })
    chmodSync(join(cwd, 'noext_sender'), 0o755)
    for (const cmd of ['./noext_sender', `${join(cwd, 'noext_sender')} --subject S`, './node_sender', './py_by_path']) {
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    // no python/node #! line: not judged, even with the word inside
    expect(bash('./shell_tool', cwd).deny).toBe(false)
    expect(bash('/bin/ls -la', cwd).deny).toBe(false)
  })

  it('an address flag counts under python -m / -c and on a directly run file', () => {
    const cwd = workdir({ 'tool.py': 'print(1)\n' })
    for (const cmd of [
      'python3 -m pkg --to someone@example.invalid',
      'python3 -m pkg.sender --cc=someone@example.invalid',
      'python3 -c "import sys" --bcc someone@example.invalid',
      './tool.py --to someone@example.invalid',
    ]) {
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    expect(bash('python3 -m pkg --to 8224042443', cwd).deny).toBe(false)
  })

  it('judges the string of a shell -c the same way', () => {
    const cwd = workdir({ 'smtp_send.py': SMTP_SCRIPT, 'other.py': 'print(1)\n' })
    for (const cmd of [
      'sh -c "python3 smtp_send.py"',
      "bash -lc 'timeout 30 python3 smtp_send.py'",
      'zsh -c "python3 -m x --to a@example.invalid"',
    ]) {
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    expect(bash('sh -c "python3 other.py"', cwd).deny).toBe(false)
  })

  it('follows one level of local helper modules', () => {
    const cwd = workdir({
      'via_helper.py': 'from mailhelper import send_mail\nsend_mail()\n',
      'mailhelper.py': 'import smtplib\ndef send_mail(): pass\n',
      'via_pkg.py': 'import os, mailpkg.core as core\n',
      'mailpkg/__init__.py': '',
      'mailpkg/core.py': 'import aiosmtplib\n',
      'via_node.mjs': "import { send } from './mh.js'\n",
      'mh.js': "const nm = require('nodemailer')\n",
      'two_levels.py': 'import via_helper\n',
      'plain_helper.py': 'import json, helperless\n',
      'helperless.py': 'print(1)\n',
    })
    for (const cmd of ['python3 via_helper.py', 'python3 via_pkg.py', 'node via_node.mjs']) {
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    // past the first level is a documented limit; a helper without a mail import passes
    expect(bash('python3 two_levels.py', cwd).deny).toBe(false)
    expect(bash('python3 plain_helper.py', cwd).deny).toBe(false)
  })

  it('matches an import, not a bare mention of the library', () => {
    const cwd = workdir({
      'alias.py': 'import smtplib as s\n',
      'from_import.py': 'from smtplib import SMTP_SSL\n',
      'dyn.py': 'import importlib\nm = importlib.import_module("smtplib")\n',
      'mocks.py': '# runs send.py in-process with smtplib replaced\nsend.smtplib.SMTP_SSL = object\n',
      'commented.py': 'import os  # smtplib is not used here\n',
      'regex.mjs': 'const R = /\\bnodemailer\\b/\n// the fork tests import nodemailer\n',
      'dyn.mjs': "const nm = await import('nodemailer')\n",
    })
    for (const cmd of ['python3 alias.py', 'python3 from_import.py', 'python3 dyn.py', 'node dyn.mjs']) {
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    for (const cmd of ['python3 mocks.py', 'python3 commented.py', 'node regex.mjs']) {
      expect(bash(cmd, cwd).deny, cmd).toBe(false)
    }
  })

  it('no longer denies the repo files that only name a mail library', () => {
    const repo = join(__dirname, '..', '..')
    for (const cmd of [
      'node scripts/email-send-gate.mjs',
      'python3 scripts/__tests__/support-mail-rcpt-list.test.py',
      'tsx vitest.config.ts',
    ]) {
      expect(bash(cmd, repo).deny, cmd).toBe(false)
    }
  })
})

describe('Microsoft Graph sends in a script (MAILGATESCRIPT1027)', () => {
  const GRAPH_SEND = "const id = process.argv[2]\nawait fetch('https://graph.microsoft.com/v1.0/me/messages/' + id + '/send', { method: 'POST' })\n"
  const GRAPH_REPLY = "const u = 'x'\nawait fetch(`https://graph.microsoft.com/v1.0/users/${u}/messages/1/reply`, { method: 'POST' })\n"
  const GRAPH_READ = "await fetch('https://graph.microsoft.com/v1.0/me/messages?top=5')\n"
  const cwd = workdir({
    'graph-send.mjs': GRAPH_SEND,
    'graph-reply.ts': GRAPH_REPLY,
    'graph-read.mjs': GRAPH_READ,
    'harmless.mjs': "console.log('hello')\n",
    'main.mjs': "import './lib.mjs'\nconsole.log('main')\n",
    'lib.mjs': "await fetch('https://graph.microsoft.com/v1.0/me/sendMail', { method: 'POST' })\n",
    'reexp.mjs': "export * from './transport2.mjs'\n",
    'transport2.mjs': GRAPH_SEND,
    'escaped.mjs': 'await fetch("https:\\/\\/graph.microsoft.com\\/v1.0\\/me\\/sendMail", { method: "POST" })\n',
    'routes.mjs': "app.get('/me/messages/:id/reply', showReplyPage)\n",
    'preview.mjs': "await fetch('https://graph.microsoft.com/v1.0/me/messages/1/send-preview')\n",
    'real/main.mjs': "import './transport.mjs'\n",
    'real/transport.mjs': GRAPH_SEND,
    'link/.keep': '',
    // MAILGATESCRIPT1027 R2: fixtures of the second-round review fixes
    'r2real/main.mjs': [0, 1, 2, 3, 4].map((n) => `import './h${n}.mjs'`).join('\n') + '\n',
    'r2real/h0.mjs': "const n = require('nodemailer')\n",
    'r2real/h1.mjs': 'console.log(1)\n',
    'r2real/h2.mjs': 'console.log(1)\n',
    'r2real/h3.mjs': 'console.log(1)\n',
    'r2real/h4.mjs': 'console.log(1)\n',
    'r2link/.keep': '',
    'r2types.ts': "export type { T } from './r2sender.mjs'\nimport type { U } from './r2sender.mjs'\nconsole.log(1)\n",
    'r2sender.mjs': GRAPH_SEND,
    'r2uni.mjs': "await fetch('https://graph.microsoft.com/v1.0/me/messages/1/reply\u00e9')\n",
    'r2pkg/__init__.py': '',
    'r2pkg/__main__.py': 'from . import mailer\n',
    'r2pkg/mailer.py': 'import smtplib\n',
    'r3esc.mjs': 'const u = "https://graph.microsoft.com/v1.0/me/sendMail\\"; await fetch(u)\n',
    'r3sender.mjs': "import nodemailer from 'nodemailer'\nexport default 1\n",
    'r3typedefault.mjs': "import type from './r3sender.mjs'\nvoid type\n",
    'r3mailer.py': 'import smtplib\n',
    'r3star.py': 'from r3mailer import *\n',
  })
  symlinkSync(join(cwd, 'real', 'main.mjs'), join(cwd, 'link', 'main.mjs'))
  symlinkSync(join(cwd, 'r2real', 'main.mjs'), join(cwd, 'r2link', 'main.mjs'))

  it('is a send for a node file, a .ts file and a file whose helper sends', () => {
    for (const cmd of ['node graph-send.mjs AAMk1', 'tsx graph-reply.ts', 'node main.mjs']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
  })

  it('is no send for a Graph read or a harmless file', () => {
    for (const cmd of ['node graph-read.mjs', 'node harmless.mjs']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(false)
    }
  })

  it('reads the script after bun run and npx tsx, and not after another npx package', () => {
    expect(scriptRunSends('bun run graph-send.mjs', cwd)).toBe(true)
    expect(scriptRunSends('npx tsx graph-send.mjs', cwd)).toBe(true)
    expect(scriptRunSends('npx vitest run', cwd)).toBe(false)
  })

  it('follows an ESM re-export to the helper', () => {
    expect(scriptRunSends('node reexp.mjs', cwd)).toBe(true)
  })

  it('sees a Graph URL with escaped slashes', () => {
    expect(scriptRunSends('node escaped.mjs', cwd)).toBe(true)
  })

  it('is no send for an application route of the same shape or for send-preview', () => {
    expect(scriptRunSends('node routes.mjs', cwd)).toBe(false)
    expect(scriptRunSends('node preview.mjs', cwd)).toBe(false)
  })

  it('resolves helpers next to the real path of a symlinked entry', () => {
    expect(scriptRunSends('node link/main.mjs', cwd)).toBe(true)
  })

  // MAILGATESCRIPT1027 R2
  it('reads the real-path helpers of a symlinked entry with five imports', () => {
    expect(scriptRunSends('node r2link/main.mjs', cwd)).toBe(true)
  })

  it('loads nothing for a type-only export or import', () => {
    expect(scriptRunSends('tsx r2types.ts', cwd)).toBe(false)
  })

  it('ends no action word at a letter outside ASCII', () => {
    expect(scriptRunSends('node r2uni.mjs', cwd)).toBe(false)
    // MAILGATESCRIPT1027 R3: the forms the round-2 commit lost, and a value import named `type`
    expect(scriptRunSends('node r3esc.mjs', cwd)).toBe(true)
    expect(scriptRunSends('node r3typedefault.mjs', cwd)).toBe(true)
    expect(scriptRunSends('python3 r3star.py', cwd)).toBe(true)
  })

  it('follows a package-relative python import', () => {
    expect(scriptRunSends(`python3 ${cwd}/r2pkg/__main__.py`, cwd)).toBe(true)
  })

  it('is no script run for npx with another package, even with an address', () => {
    expect(scriptRunSends('npx harmless-report --to qa@example.test', cwd)).toBe(false)
  })
})

// MAILGATEDIRZIP1027: a real zip app (stored, __main__.py = print(1)); python runs it, the gate does not unpack it
const HARMLESS_ZIP = Buffer.from(
  'UEsDBBQAAAAAAEd9W10GHuE8CQAAAAkAAAALAAAAX19tYWluX18ucHlwcmludCgxKQpQSwECFAMUAAAAAABHfVtdBh7hPAkAAAAJAAAACwAAAAAAAAAAAAAAgAEAAAAAX19tYWluX18ucHlQSwUGAAAAAAEAAQA5AAAAMgAAAAAA',
  'base64',
)

describe('python runs a directory or a zip app (MAILGATEDIRZIP1027)', () => {
  it("reads a directory's __main__.py, and a zip app run by python is a send", () => {
    const cwd = workdir({
      'mdir/__main__.py': SMTP_SCRIPT,
      'cdir/__main__.py': 'print(1)\n',
      'edir/notes.txt': 'x\n',
      'plain.py': 'print(1)\n',
    })
    writeFileSync(join(cwd, 'app.zip'), HARMLESS_ZIP)
    writeFileSync(join(cwd, 'app.pyz'), HARMLESS_ZIP)
    writeFileSync(join(cwd, 'shebang.pyz'), Buffer.concat([Buffer.from('#!/usr/bin/env python3\n'), HARMLESS_ZIP]))
    chmodSync(join(cwd, 'shebang.pyz'), 0o755)
    for (const cmd of ['python3 mdir', 'python3 mdir/', `python3 ${join(cwd, 'mdir')}`, 'python3 app.zip', 'python3 app.pyz', './shebang.pyz']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    for (const cmd of ['python3 cdir', 'python3 edir', 'python3 cdir/__main__.py', 'python3 plain.py']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(false)
      expect(bash(cmd, cwd).deny, cmd).toBe(false)
    }
  })
})

describe('python -m a local module, and node DIR (MAILGATEDIRZIP1027)', () => {
  it('reads MOD.py or MOD/__main__.py for python -m', () => {
    const cwd = workdir({
      'mpkg/__init__.py': '',
      'mpkg/main.py': SMTP_SCRIPT,
      'mrun/__main__.py': SMTP_SCRIPT,
      'mclean/__main__.py': 'print(1)\n',
    })
    for (const cmd of ['python3 -m mpkg.main', 'python3 -m mrun', 'python3 -mmrun', 'python3 -u -m mrun', 'python3 -um mpkg.main', 'python3 -BImmpkg.main']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    for (const cmd of ['python3 -m mclean', 'python3 -um mclean', 'python3 -m json.tool', 'python3 -m nosuchmodule']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(false)
      expect(bash(cmd, cwd).deny, cmd).toBe(false)
    }
  })

  it('reads package.json main, else index.js, for node DIR', () => {
    const cwd = workdir({
      'nmain/package.json': '{"main": "lib/start.js"}',
      'nmain/lib/start.js': "const m = require('nodemailer')\n",
      'nidx/index.js': "const m = require('nodemailer')\n",
      'nclean/index.js': 'console.log(1)\n',
      'nbadmain/package.json': '{"main": "lib/start"}',
      'nbadjson/package.json': '{ not json',
      'nempty/notes.txt': 'x\n',
      'nidxmain/package.json': '{"main": "index.js"}',
      'ndirmain/package.json': '{"main": "index.js"}',
      'ndirmain/index.js/index.js': "const m = require('nodemailer')\n",
    })
    for (const cmd of ['node nmain', 'node nidx', 'node nidx/', 'node nbadmain', 'node nbadjson', 'node nidxmain', 'node ndirmain']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
      expect(bash(cmd, cwd).deny, cmd).toBe(true)
    }
    for (const cmd of ['node nclean', 'node nempty', 'node nclean/index.js']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(false)
      expect(bash(cmd, cwd).deny, cmd).toBe(false)
    }
  })
})

describe('env value options in front of the sender (ENVOPTHEAD1104)', () => {
  it('a #! line env -P/-u/-C DIR python3 is read as python3; env -P / -S in the command line run the sender', () => {
    const SMTP = 'import smtplib\nsmtplib.SMTP("h")\n'
    const cwd = workdir({
      p_sender: '#!/usr/bin/env -P /usr/bin python3\n' + SMTP,
      u_sender: '#!/usr/bin/env -u FOO python3\n' + SMTP,
      c_sender: '#!/usr/bin/env -C /tmp python3\n' + SMTP,
      'send.py': SMTP,
      harmless: '#!/usr/bin/env -P /usr/bin python3\nprint(1)\n',
    })
    for (const f of ['p_sender', 'u_sender', 'c_sender', 'harmless']) chmodSync(join(cwd, f), 0o755)
    for (const cmd of ['./p_sender', './u_sender', './c_sender', 'env -P /tmp/x python3 send.py', 'env -S "python3 send.py"']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
    expect(scriptRunSends('./harmless', cwd)).toBe(false)
  })
})

describe('a cd before the run, and a missing script (JSCDSEND1104, Bence 69475)', () => {
  it('the script is resolved under every literal cd target too; an addressed undecidable cd or missing script is a send', () => {
    const SMTP = 'import smtplib\nsmtplib.SMTP("h")\n'
    const cwd = workdir({ 'send.py': 'print(1)\n' })
    mkdirSync(join(cwd, 'evil'))
    writeFileSync(join(cwd, 'evil', 'send.py'), SMTP)
    mkdirSync(join(cwd, 'evil', 'pkg'))
    writeFileSync(join(cwd, 'evil', 'pkg', '__init__.py'), '')
    writeFileSync(join(cwd, 'evil', 'pkg', 'main.py'), SMTP)
    for (const cmd of [`cd ${cwd}/evil && python3 send.py`, 'cd evil && python3 send.py', 'cd evil; python3 send.py',
      'cd -- evil && python3 send.py', 'cd -P evil && python3 send.py', 'cd $DEST && python3 send.py a@example.invalid',
      'cd evil && python3 -m pkg.main', 'cd $DEST && python3 -m pkg.main a@example.invalid', 'cd evil && ./send.py',
      'python3 missing.py a@example.invalid', 'python3 $S a@example.invalid', 'node missing.mjs a@example.invalid',
      'pushd evil && python3 send.py', 'cd $(pwd)/x && python3 send.py a@example.invalid']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
    // controls: the cwd's own harmless script, a cd into a dir without a sender, a non-script run; and (Samu 69538)
    // the fail-closed forms without an address
    for (const cmd of ['python3 send.py', `cd ${cwd} && python3 send.py`, 'cd evil && ls', 'bun test', 'node --version',
      'python3 missing.py', 'node missing.mjs']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(false)
    }
    // MAILGATEBASHC1209: an undecidable cd is a send without an address too (a relative script or -m after it)
    for (const cmd of ['cd $DEST && python3 send.py', 'cd $DEST && python3 -m pkg.main']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
    // ISSUE2582 TIGHTENING (Samu 72403): an undecidable script path is a send without an address too
    for (const cmd of ['python3 $S', 'node $X', 'D=$(pwd)/x; python3 $D/send.py']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
    // Samu 69648 (3a): after a cd $(...) what runs is out of sight, so the fail-closed branches fire without an address
    for (const cmd of ['cd $(pwd)/x && python3 send.py', 'cd `pwd`/x && python3 missing.py']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
  })
})

describe('env -C and the launchers in front of the sender (ENVOPTHEAD1104, Bence 69475/69481)', () => {
  it('env -C DIR resolves the relative script under DIR; stdbuf / ionice / chrt / caffeinate run the command behind them', () => {
    const SMTP = 'import smtplib\nsmtplib.SMTP("h")\n'
    const cwd = workdir({ 'send.py': 'print(1)\n' })
    mkdirSync(join(cwd, 'evil'))
    writeFileSync(join(cwd, 'evil', 'send.py'), SMTP)
    writeFileSync(join(cwd, 'sender.py'), SMTP)
    for (const cmd of [`env -C ${cwd}/evil python3 send.py`, `env --chdir=${cwd}/evil python3 send.py`,
      `env --chdir ${cwd}/evil python3 send.py`, `env -C${cwd}/evil python3 send.py`, 'env -C evil python3 send.py',
      'env -C $X python3 send.py a@example.invalid', `env -a x -C ${cwd}/evil python3 send.py`, `env --c=${cwd}/evil python3 send.py`,
      `env --chd ${cwd}/evil python3 send.py`, 'stdbuf -o0 python3 sender.py', 'ionice -c 3 python3 sender.py',
      'chrt -r 1 python3 sender.py', 'caffeinate -i python3 sender.py']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
    expect(scriptRunSends('python3 send.py', cwd)).toBe(false)
    expect(scriptRunSends(`env -C ${cwd} python3 send.py`, cwd)).toBe(false)
  })

  it('GNU env parses the options at the start of an -S value too, on the command line and on a #! line (Bence 69552)', () => {
    const SMTP = 'import smtplib\nsmtplib.SMTP("h")\n'
    const cwd = workdir({
      'send.py': 'print(1)\n',
      sa: '#!/usr/bin/env -S -a x python3\n' + SMTP,
      sc: '#!/usr/bin/env -S --c /tmp python3\n' + SMTP,
      su: '#!/usr/bin/env -S -u X python3\n' + SMTP,
      si: '#!/usr/bin/env -S -i python3\n' + SMTP,
    })
    for (const f of ['sa', 'sc', 'su', 'si']) chmodSync(join(cwd, f), 0o755)
    mkdirSync(join(cwd, 'evil'))
    writeFileSync(join(cwd, 'evil', 'send.py'), SMTP)
    for (const cmd of [`env -S "-C ${cwd}/evil python3 send.py"`, `env -S "--chdir=${cwd}/evil python3 send.py"`,
      `env -S "-u X python3 ${cwd}/evil/send.py"`, `env -S "-a x python3 ${cwd}/evil/send.py"`,
      `env -S "--c ${cwd}/evil" python3 send.py`, `env -S "-S '-C ${cwd}/evil python3 send.py'"`,
      `env --split-string="-C ${cwd}/evil python3 send.py"`,
      './sa', './sc', './su', './si']) {
      expect(scriptRunSends(cmd, cwd), cmd).toBe(true)
    }
    expect(scriptRunSends(`env -S "-C ${cwd} python3 send.py"`, cwd)).toBe(false)
  })
})
