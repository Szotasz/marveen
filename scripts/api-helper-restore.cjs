#!/usr/bin/env node
'use strict'
// PR 3497: launch fallback. Usage: node api-helper-restore.cjs <CLAUDE.md>
// Puts the complete inline api-helper body back from the receipt the dashboard wrote for the file under the install's store/api-helper-restore/.
// Always exits 0. The file is replaced only through a temp file this process created; whenever anything is
// not as expected the file is left byte for byte as it is and the next launch tries again. There is no
// in-place write: on a full disk it would truncate the file.
// Declared limit: without a usable receipt (a block shortened before the receipt existed, or a receipt the
// scaffold could not write) the shortened guidance stays for that launch. This script loads nothing but
// Node's builtins, so it cannot generate the complete text itself.
// Trust boundary: the receipt is read only from the install's store/api-helper-restore/, which the db-write-gate
// keeps from sub-agents (APIHELPERRECEIPT1216); a file beside the CLAUDE.md is never read, and a receipt that
// names another file is not used.
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// The scaffold's generated-block markers.
const BEGIN = '<!-- BEGIN GENERATED: api-helper (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: api-helper -->'
// The receipts, as src/web/api-helper-restore-receipt.ts writes them, are
// <install root>/store/api-helper-restore/<sha256 hex of the CLAUDE.md real path>.json; the install root is this
// script's own parent directory.
const RECEIPT_DIR = path.join(__dirname, '..', 'store', 'api-helper-restore')

function say(msg) { process.stderr.write(`api-helper: ${msg}\n`) }

function removeQuietly(file) { try { fs.rmSync(file, { force: true }) } catch { /* ignore */ } }

/** A new temp file beside `file` holding `text`, in `mode`; returns its name. 'wx' refuses a name that exists
 *  already (a planted symlink too): what stands there is not ours and is left alone. A temp file this write
 *  could not finish is removed before the error is passed on. */
function makeTemp(file, text, mode) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode, flag: 'wx' })
  } catch (err) {
    if (!err || err.code !== 'EEXIST') removeQuietly(tmp)
    throw err
  }
  return tmp
}

/** Moves the temp file onto `file` when `file` still reads as `expected`, the text its caller acted on. */
function replaceWith(tmp, file, expected) {
  try {
    fs.chmodSync(tmp, fs.statSync(file).mode & 0o7777)
    // A line written to the file since it was read stays: this launch does without the restore.
    if (fs.readFileSync(file, 'utf-8') !== expected) throw new Error('the file changed meanwhile')
    fs.renameSync(tmp, file)
  } finally {
    removeQuietly(tmp)
  }
}

function main() {
  if (process.argv.length !== 3) return say('the file was left as it is (usage: api-helper-restore.cjs <CLAUDE.md>)')
  const arg = process.argv[2]
  let claudeMd = arg
  try { claudeMd = fs.realpathSync(arg) } catch { /* use as given */ }
  let text
  try { text = fs.readFileSync(claudeMd, 'utf-8') } catch { return say(`the file was left as it is (${claudeMd} is unreadable)`) }
  const receiptFile = path.join(RECEIPT_DIR, crypto.createHash('sha256').update(claudeMd, 'utf8').digest('hex') + '.json')
  let receipt
  let receiptText
  try {
    receiptText = fs.readFileSync(receiptFile, 'utf-8')
    const r = JSON.parse(receiptText)
    if (r && r.version === 1 && r.path === claudeMd && typeof r.short === 'string' && typeof r.full === 'string' && r.short.trim() && r.full.trim()) receipt = r
  } catch { /* no receipt */ }
  if (!receipt) return say(`the file was left as it is (no usable receipt for ${claudeMd})`)
  const begin = text.indexOf(BEGIN)
  const end = begin < 0 ? -1 : text.indexOf(END, begin)
  if (begin < 0 || end < 0) return say(`the file was left as it is (no api-helper block in ${claudeMd})`)
  const body = text.slice(begin + BEGIN.length, end)
  if (body !== receipt.short) return say(`the file was left as it is (the block is not the shortened one in ${claudeMd})`)
  replaceWith(makeTemp(claudeMd, text.slice(0, begin + BEGIN.length) + receipt.full + text.slice(end), fs.statSync(claudeMd).mode & 0o7777), claudeMd, text)
  // The block is the complete body again, put back outside the scaffold's writer, whose stored record still
  // names the shortened body. The mark tells the next pass which lines of this block are generated.
  try {
    replaceWith(makeTemp(receiptFile, `${JSON.stringify({ ...receipt, restored: true })}\n`, 0o600), receiptFile, receiptText)
  } catch { say(`the receipt for ${claudeMd} could not be marked as restored`) }
  say(`the preflight could not run; the complete inline Dashboard guidance was put back from the receipt (${claudeMd})`)
}

try { main() } catch (err) { try { say(`the file was left as it is (${err && err.message})`) } catch { /* ignore */ } }
process.exit(0)
