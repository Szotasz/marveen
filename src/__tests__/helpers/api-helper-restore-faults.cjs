// Test faults for scripts/api-helper-restore.cjs, loaded with `node --require` into the child process that runs
// the script. Synthetic: no real full disk and no real concurrent editor. RESTORE_FAULT picks one:
//   enospc      a full disk: the temp file cannot take the text, and an in-place write truncates the file, then fails
//   tmpsymlink  a symlink is waiting at the temp file's name (the clock is frozen, so the name is known)
//   concurrent  an editor appends a line to the file while the temp file is being written
// RESTORE_TARGET is the file as the script names it (its real path); RESTORE_VICTIM is the symlink's target.
'use strict'
const fs = require('node:fs')

const fault = process.env.RESTORE_FAULT
const target = process.env.RESTORE_TARGET
const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })

if (fault === 'tmpsymlink') {
  const fixed = 1700000000000
  Date.now = () => fixed
  fs.symlinkSync(process.env.RESTORE_VICTIM, `${target}.${process.pid}.${fixed}.tmp`)
} else if (fault === 'enospc' || fault === 'concurrent') {
  const realWrite = fs.writeFileSync
  fs.writeFileSync = function (file, data, options) {
    if (fault === 'enospc' && String(file).endsWith('.tmp')) throw enospc()
    if (fault === 'enospc' && file === target) { fs.closeSync(fs.openSync(target, 'w')); throw enospc() }
    const result = realWrite.apply(fs, arguments)
    if (fault === 'concurrent' && String(file).endsWith('.tmp')) fs.appendFileSync(target, 'OWNER RULE ADDED MEANWHILE\n')
    return result
  }
}
