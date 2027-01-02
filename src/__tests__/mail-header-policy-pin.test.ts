// TARGYTORES1202: every Python sender must build its message with an explicit
// header policy.
//
// Why a source scan and not a behaviour test: the fault is invisible at the
// sending end. With the default policy (max_line_length=78) a long, non-ASCII
// Subject is folded into TWO encoded words, and the space at the fold is lost on
// the way back -- "nélküli küldés" arrives as "nélküliküldés". The send
// succeeds, the message id comes back, and only the recipient ever sees it.
// Measured on 2026-12-02 on a letter that had already gone to a client.
//
// So the guard is on the SHAPE: a bare `EmailMessage()` in a sender is the bug,
// whoever writes it next. Test fixtures that merely quote the bare form (the
// email gate's cases) are not senders and stay out of scope.
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..', '..')
const SCRIPTS = join(ROOT, 'scripts')

function pythonFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    // __tests__ quote the bare form on purpose, node_modules is not ours
    if (name === '__tests__' || name === 'node_modules') continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...pythonFiles(full))
    else if (name.endsWith('.py')) out.push(full)
  }
  return out
}

describe('mail header policy (TARGYTORES1202)', () => {
  it('no Python sender builds an EmailMessage without an explicit policy', () => {
    const offenders: string[] = []
    for (const file of pythonFiles(SCRIPTS)) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (!line.includes('EmailMessage(')) return
        if (line.includes('EmailMessage(policy=')) return
        offenders.push(`${file.slice(ROOT.length + 1)}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders).toEqual([])
  })
})
