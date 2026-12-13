import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { generatedBlockBody } from '../web/generated-block-preserve.js'
import { atomicWriteFileSync } from '../web/atomic-write.js'

/** Beside a CLAUDE.md; scripts/api-helper-restore.cjs reads the same name. */
export const API_HELPER_RESTORE_FILE = 'CLAUDE.md.api-helper-restore.json'

/** Called by the scaffold right after each generated-block pass: maps the generated body that
 * stands in the file to the complete one. Never throws. */
export function recordApiHelperRestoreReceipt(claudeMdPath: string, completeBlockBody: string): void {
  try {
    let text: string
    try { text = readFileSync(claudeMdPath, 'utf-8') } catch { return }
    const body = generatedBlockBody(text, 'api-helper')
    const receiptPath = join(dirname(claudeMdPath), API_HELPER_RESTORE_FILE)
    if (body === null || body === completeBlockBody) {
      if (existsSync(receiptPath)) rmSync(receiptPath, { force: true })
      return
    }
    atomicWriteFileSync(receiptPath, JSON.stringify({ version: 1, short: body, full: completeBlockBody }) + '\n', { mode: 0o600 })
  } catch { /* best effort */ }
}

export function removeApiHelperRestoreReceipt(claudeMdPath: string): void {
  try { rmSync(join(dirname(claudeMdPath), API_HELPER_RESTORE_FILE), { force: true }) } catch { /* best effort */ }
}
