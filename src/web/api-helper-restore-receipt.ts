import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from '../web/atomic-write.js'

/** The subdirectory of the store directory that holds the receipts; scripts/api-helper-restore.cjs reads the same one. */
export const API_HELPER_RESTORE_DIR = 'api-helper-restore'

/** The old beside-name of a receipt. Used only to remove a stale file, never read. */
export const LEGACY_API_HELPER_RESTORE_FILE = 'CLAUDE.md.api-helper-restore.json'

/** The file's real path, as the restore script resolves it, so a symlinked CLAUDE.md and its target share one
 *  receipt. Never throws. */
function realPath(file: string): string {
  try { return realpathSync(file) } catch { return file }
}

/** Where the receipt of a CLAUDE.md lives: store/api-helper-restore/<sha256 of its real path>.json. */
export function apiHelperRestoreReceiptPath(storeDir: string, claudeMdPath: string): string {
  return join(storeDir, API_HELPER_RESTORE_DIR, createHash('sha256').update(realPath(claudeMdPath), 'utf-8').digest('hex') + '.json')
}

function legacyReceiptPathOf(claudeMdPath: string): string {
  return join(dirname(realPath(claudeMdPath)), LEGACY_API_HELPER_RESTORE_FILE)
}

/** Called by the scaffold right after each generated-block pass: maps the generated body that the pass left
 * in the file (`blockBody`, taken from the pass, not from a second read of the file) to the complete one
 * (`completeBlockBody`). No block, or the complete body: the receipt is removed. Never throws.
 * Trust boundary: the receipt lives in the install's store/api-helper-restore/, which the db-write-gate keeps
 * from sub-agents (APIHELPERRECEIPT1216, Dani's review of #3497 head 3bbd1bad: a receipt beside a CLAUDE.md was
 * an instruction source a sub-agent could write). Only the dashboard writes it. */
export function recordApiHelperRestoreReceipt(storeDir: string, claudeMdPath: string, completeBlockBody: string, blockBody: string | null): void {
  try {
    try { rmSync(legacyReceiptPathOf(claudeMdPath), { force: true }) } catch { /* best effort */ }
    const receiptPath = apiHelperRestoreReceiptPath(storeDir, claudeMdPath)
    if (blockBody === null || blockBody === completeBlockBody) {
      if (existsSync(receiptPath)) rmSync(receiptPath, { force: true })
      return
    }
    mkdirSync(join(storeDir, API_HELPER_RESTORE_DIR), { recursive: true, mode: 0o700 })
    atomicWriteFileSync(receiptPath, JSON.stringify({ version: 1, path: realPath(claudeMdPath), short: blockBody, full: completeBlockBody }) + '\n', { mode: 0o600 })
  } catch { /* best effort */ }
}

/** Removes the store receipt and a stale legacy beside-file. Best effort, never throws. */
export function removeApiHelperRestoreReceipt(storeDir: string, claudeMdPath: string): void {
  try { rmSync(apiHelperRestoreReceiptPath(storeDir, claudeMdPath), { force: true }) } catch { /* best effort */ }
  try { rmSync(legacyReceiptPathOf(claudeMdPath), { force: true }) } catch { /* best effort */ }
}

/** The complete body the restore script put back into the file (the store receipt says "restored" and names
 *  this file), or undefined: no receipt, one that only maps the shortened body, one of another version or file,
 *  an unreadable one. Reads only the store receipt, never a file beside the CLAUDE.md. */
export function restoredApiHelperBody(storeDir: string, claudeMdPath: string): string | undefined {
  try {
    const r = JSON.parse(readFileSync(apiHelperRestoreReceiptPath(storeDir, claudeMdPath), 'utf-8'))
    return r && r.version === 1 && r.restored === true && typeof r.full === 'string' && r.full && r.path === realPath(claudeMdPath) ? r.full : undefined
  } catch { return undefined }
}
