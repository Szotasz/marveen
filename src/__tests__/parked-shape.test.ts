import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parkedShapeForLog } from '../web/parked-shape.js'

const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const pane = (...rows: string[]): string => ['', SEP, ...rows, SEP, FOOTER].join('\n')

describe('parkedShapeForLog', () => {
  it('names the kind, the rows and the length', () => {
    expect(parkedShapeForLog(pane('❯ <channel source="plugin:telegram" chat_id="123">first row', '  second row')))
      .toEqual({ kind: 'channel', rowCount: 2, chars: 68 })
    expect(parkedShapeForLog(pane('❯ SCHEDULED TASK NOTICE -- the next', '  block is one of your own')).kind).toBe('scheduled-task')
    expect(parkedShapeForLog(pane('❯ [Uzenet @worker-tol -- trusted team member]: first row', '  second row')).kind).toBe('machine')
    expect(parkedShapeForLog(pane('❯ half a sentence', '  and the rest'))).toEqual({ kind: 'unidentified', rowCount: 2, chars: 28 })
  })

  it('carries no text: not a draft, not a secret wrapped over two rows', () => {
    // A fake value with a real shape, built at runtime so this file carries no key-shaped literal.
    const secret = ['1234567890', 'AA' + 'x'.repeat(33)].join(':')
    const out = JSON.stringify(parkedShapeForLog(pane(`❯ my private draft ${secret.slice(0, 20)}`, `  ${secret.slice(20)}`)))
    expect(out).toBe('{"kind":"unidentified","rowCount":2,"chars":64}')
  })

  it('an empty box: no length', () => {
    expect(parkedShapeForLog(pane('❯ ')).chars).toBeNull()
  })
})

describe('wiring (source pin, comments stripped)', () => {
  it("the 'hold' log carries the shape of the parked line and no pane text", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'channel-monitor.ts'), 'utf-8')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n')
    const from = src.indexOf("case 'hold':")
    const hold = src.slice(from, src.indexOf('break', from))
    expect(hold).toContain('{ session, attempt, parked: parkedShapeForLog(paneBefore) }')
    expect(hold).not.toContain('parkedInputText')
  })
})
