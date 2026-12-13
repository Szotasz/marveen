#!/usr/bin/env node
'use strict'
// PR 3497: launch fallback. Usage: node api-helper-restore.cjs <CLAUDE.md>
// Puts the complete inline api-helper body back from the receipt written beside the file.
// Always exits 0.
const fs = require('node:fs')
const path = require('node:path')

// The scaffold's generated-block markers.
const BEGIN = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: api-helper -->'

function say(msg) { process.stderr.write(`api-helper: ${msg}\n`) }

function writeKeepingMode(file, text) {
  const mode = fs.statSync(file).mode & 0o7777
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode })
    fs.chmodSync(tmp, mode)
    fs.renameSync(tmp, file)
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    fs.writeFileSync(file, text)
  }
}

function main() {
  if (process.argv.length !== 3) return say('the file was left as it is (usage: api-helper-restore.cjs <CLAUDE.md>)')
  const arg = process.argv[2]
  let claudeMd = arg
  try { claudeMd = fs.realpathSync(arg) } catch { /* use as given */ }
  let text
  try { text = fs.readFileSync(claudeMd, 'utf-8') } catch { return say(`the file was left as it is (${claudeMd} is unreadable)`) }
  let receipt
  try {
    const r = JSON.parse(fs.readFileSync(path.join(path.dirname(claudeMd), 'CLAUDE.md.api-helper-restore.json'), 'utf-8'))
    if (r && typeof r.short === 'string' && typeof r.full === 'string' && r.short.trim() && r.full.trim()) receipt = r
  } catch { /* no receipt */ }
  if (!receipt) return say(`the file was left as it is (no usable receipt beside ${claudeMd})`)
  const begin = text.indexOf(BEGIN)
  const end = begin < 0 ? -1 : text.indexOf(END, begin)
  if (begin < 0 || end < 0) return say(`the file was left as it is (no api-helper block in ${claudeMd})`)
  const body = text.slice(begin + BEGIN.length, end)
  if (body !== receipt.short) return say(`the file was left as it is (the block is not the shortened one in ${claudeMd})`)
  writeKeepingMode(claudeMd, text.slice(0, begin + BEGIN.length) + receipt.full + text.slice(end))
  say(`the preflight could not run; the complete inline Dashboard guidance was put back from the receipt (${claudeMd})`)
}

try { main() } catch (err) { try { say(`the file was left as it is (${err && err.message})`) } catch { /* ignore */ } }
process.exit(0)
