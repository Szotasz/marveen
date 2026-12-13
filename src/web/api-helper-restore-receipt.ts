import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWriteFileSync } from '../web/atomic-write.js'

/** Beside a CLAUDE.md; scripts/api-helper-restore.cjs reads the same name. */
export const API_HELPER_RESTORE_FILE = 'CLAUDE.md.api-helper-restore.json'

/** The file's real path, as the restore script resolves it: through a symlinked CLAUDE.md both put the
 *  receipt beside the real file, where the reader looks for it. Never throws. */
function realPath(file: string): string {
  try { return realpathSync(file) } catch { return file }
}

function receiptPathOf(claudeMdPath: string): string {
  return join(dirname(realPath(claudeMdPath)), API_HELPER_RESTORE_FILE)
}

/** Called by the scaffold right after each generated-block pass: maps the generated body that the pass left
 * in the file (`blockBody`, taken from the pass, not from a second read of the file) to the complete one
 * (`completeBlockBody`). No block, or the complete body: the receipt is removed. Never throws.
 * Trust boundary: the receipt is the file beside CLAUDE.md, trusted exactly like that file. */
export function recordApiHelperRestoreReceipt(claudeMdPath: string, completeBlockBody: string, blockBody: string | null): void {
  try {
    const receiptPath = receiptPathOf(claudeMdPath)
    if (blockBody === null || blockBody === completeBlockBody) {
      if (existsSync(receiptPath)) rmSync(receiptPath, { force: true })
      return
    }
    atomicWriteFileSync(receiptPath, JSON.stringify({ version: 1, short: blockBody, full: completeBlockBody }) + '\n', { mode: 0o600 })
  } catch { /* best effort */ }
}

export function removeApiHelperRestoreReceipt(claudeMdPath: string): void {
  try { rmSync(receiptPathOf(claudeMdPath), { force: true }) } catch { /* best effort */ }
}

/** The complete body the restore script put back into the file (the receipt beside it says "restored"), or
 *  undefined: no receipt, one that only maps the shortened body, one of another version, an unreadable one. */
export function restoredApiHelperBody(claudeMdPath: string): string | undefined {
  try {
    const r = JSON.parse(readFileSync(receiptPathOf(claudeMdPath), 'utf-8'))
    return r && r.version === 1 && r.restored === true && typeof r.full === 'string' && r.full ? r.full : undefined
  } catch { return undefined }
}
