// The denial counter: how often each gate rule denied a call, per day and agent, read from
// the transcripts. The one hard rule is that nothing of the denied command gets out.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

import { knownRuleCodes, parseHookDenialLine, ruleOf, scanHookDenials, UNKNOWN_RULE } from '../web/hook-denial-scan.js'
import { countDenials, renderDenials } from '../hook-denial-report.js'
import { encodeClaudeProjectDir } from '../claude-project-dir.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'
// @ts-expect-error -- plain .mjs without type declarations
import { DB_GATE_MSG } from '../../scripts/hooks/db-write-gate.mjs'

const CODES = new Set(['APPROVALDBGATE1030', 'ENVRELAXGATE1104'])
const NOW = Date.parse('2030-01-10T12:00:00.000Z')
const SECRET = 'HUNTER2SECRET9999'

const denial = (id: string, text: string, timestamp = '2030-01-10T10:00:00.000Z', content: unknown = `PreToolUse:Bash hook error: ${text}`) =>
  JSON.stringify({
    type: 'user', timestamp,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content }] },
  })

describe('the rule name', () => {
  it('is the first code that the gate sources know', () => {
    expect(ruleOf('Iras TILTOTT (ENVRELAXGATE1104, sub-agensre). Lasd APPROVALDBGATE1030', CODES)).toBe('ENVRELAXGATE1104')
  })
  it('a code-shaped word of the denied command is never printed', () => {
    expect(ruleOf(`TILTOTT. Elkapva: echo ${SECRET}`, CODES)).toBe(UNKNOWN_RULE)
    expect(ruleOf(`Elkapva: ${SECRET} (APPROVALDBGATE1030)`, CODES)).toBe('APPROVALDBGATE1030')
  })
  it('a text with no code of its own gets its label, not a code it merely mentions', () => {
    expect(ruleOf('DB-iro kapu: belso hiba (GROMZODONTES1030, APPROVALDBGATE1030)', CODES)).toBe('db-write-gate (fail-closed)')
    expect(ruleOf('Self-pace TILTOTT: APPROVALDBGATE1030', CODES)).toBe('self-pace-gate')
  })
  it('the codes come from the shipped gate sources', () => {
    const codes = knownRuleCodes()
    expect(ruleOf(DB_GATE_MSG, codes)).toBe('APPROVALDBGATE1030')
    expect(codes.has(SECRET)).toBe(false)
  })
})

describe('parseHookDenialLine', () => {
  it('reads a denied call, with the text as a string or as blocks', () => {
    const want = [{ id: 't1', rule: 'APPROVALDBGATE1030', timestamp: '2030-01-10T10:00:00.000Z' }]
    expect(parseHookDenialLine(denial('t1', 'X (APPROVALDBGATE1030)'), CODES)).toEqual(want)
    const blocks = [{ type: 'text', text: 'PreToolUse:mcp__a__b hook error: X (APPROVALDBGATE1030)' }]
    expect(parseHookDenialLine(denial('t1', '', undefined, blocks), CODES)).toEqual(want)
  })
  it('a result that quotes a denial, a successful result and other records are not denials', () => {
    expect(parseHookDenialLine(denial('t', '', undefined, 'log: PreToolUse:Bash hook error: (APPROVALDBGATE1030)'), CODES)).toEqual([])
    expect(parseHookDenialLine(denial('t', 'APPROVALDBGATE1030').replace('"is_error":true', '"is_error":false'), CODES)).toEqual([])
    expect(parseHookDenialLine(denial('t', 'APPROVALDBGATE1030').replace('"type":"user"', '"type":"api-request-blob"'), CODES)).toEqual([])
    expect(parseHookDenialLine('PreToolUse: {not json', CODES)).toEqual([])
    expect(parseHookDenialLine('null // PreToolUse:', CODES)).toEqual([])
  })
})

describe('scanHookDenials', () => {
  let dir = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'denialscan-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function transcript(folder: string, name: string, lines: string[]): void {
    mkdirSync(join(dir, folder), { recursive: true })
    writeFileSync(join(dir, folder, name), lines.join('\n') + '\n')
    utimesSync(join(dir, folder, name), NOW / 1000, NOW / 1000)
  }
  const scan = () => scanHookDenials({
    now: NOW, sinceMs: 2 * 86400_000, roots: [{ agent: 'main', dir }], codes: CODES, agentNames: ['ana'],
  })

  it('a call copied into a second transcript counts once; a record older than the window does not', () => {
    transcript('-w', 'a.jsonl', [denial('t1', 'APPROVALDBGATE1030'), denial('old', 'APPROVALDBGATE1030', '2030-01-08T11:59:59.999Z')])
    transcript('-w', 'b.jsonl', [denial('t1', 'APPROVALDBGATE1030'), denial('edge', 'ENVRELAXGATE1104', '2030-01-08T12:00:00.000Z')])
    expect(scan().denials).toEqual([
      { rule: 'ENVRELAXGATE1104', agent: 'main', timestamp: '2030-01-08T12:00:00.000Z' },
      { rule: 'APPROVALDBGATE1030', agent: 'main', timestamp: '2030-01-10T10:00:00.000Z' },
    ])
  })

  it('in a shared root the working-directory folder names the agent, in a sub-agent transcript too', () => {
    const ana = encodeClaudeProjectDir(join(AGENTS_BASE_DIR, 'ana'))
    transcript(ana, 'a.jsonl', [denial('t1', 'APPROVALDBGATE1030')])
    transcript(join(ana, 'sess', 'subagents'), 'agent-x.jsonl', [denial('t2', 'APPROVALDBGATE1030')])
    transcript('-w', 'b.jsonl', [denial('t3', 'APPROVALDBGATE1030')])
    expect(scan().denials.map((d) => d.agent).sort()).toEqual(['ana', 'ana', 'main'])
  })

  it('no part of the denied command is in the scan or in the report', () => {
    transcript('-w', 'a.jsonl', [
      denial('t1', `TILTOTT (APPROVALDBGATE1030). Elkapva: curl -H ${SECRET}`),
      denial('t2', `TILTOTT. Elkapva: curl -H ${SECRET}`),
    ])
    const s = scan()
    expect(s.denials).toHaveLength(2)
    expect(JSON.stringify(s) + renderDenials(s, 86400_000) + JSON.stringify(countDenials(s.denials))).not.toMatch(/HUNTER2|curl|Elkapva/)
  })
})

describe('the daily table', () => {
  // Local times: the day is the reader's calendar day.
  const at = (day: number, hour: number) => new Date(2030, 0, day, hour).toISOString()
  const denials = [
    { rule: 'B', agent: 'ana', timestamp: at(9, 23) },
    { rule: 'A', agent: 'ana', timestamp: at(10, 0) },
    { rule: 'B', agent: 'dex', timestamp: at(10, 1) },
    { rule: 'B', agent: 'ana', timestamp: at(10, 2) },
    { rule: 'B', agent: 'dex', timestamp: at(10, 3) },
  ]
  it('one row per local day and rule, newest day first, most frequent first', () => {
    expect(countDenials(denials)).toEqual([
      { day: '2030-01-10', rule: 'B', count: 3, agents: { dex: 2, ana: 1 } },
      { day: '2030-01-10', rule: 'A', count: 1, agents: { ana: 1 } },
      { day: '2030-01-09', rule: 'B', count: 1, agents: { ana: 1 } },
    ])
  })
  it('prints the totals, each day once and the agents behind a rule', () => {
    const text = renderDenials({ denials, rootsScanned: 2, filesScanned: 5, filesSkippedByAge: 1, filesUnreadable: 0 }, 7 * 86400_000)
    expect(text).toContain('gate denials in the last 7d: 5 (5 transcripts read, 1 older than the window, 0 unreadable, 2 transcript roots)')
    expect(text).toContain('3  B  (dex 2, ana 1)')
    expect(text.match(/^2030-01-10$/gm)).toHaveLength(1)
  })
})
