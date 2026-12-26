// SCHEDGROMZO1224: SCHEDULED_DELIVERY_CHANNEL = "gromzo:owner", the main agent's scheduled results in the owner's Gromzo
// DM. Covered: the value's parse, the known delivery lines replaced (whole line, exactly one, by hash), which tasks get
// it, the count the approval card shows, the prefix and the fallback clause, and the prompt a whole fire hands to the
// session (Slack, Telegram and the unset value byte for byte as before; text from outside the task never replaced).
// The known lines themselves are not in the repository (they hold the owner's Slack id): the tests add lines of their
// own to the table. No session is touched: the tmux layer is a recorder.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ScheduledTask } from '../web/scheduled-tasks-io.js'

const h = vi.hoisted(() => ({
  tasks: [] as unknown[],
  sent: [] as Array<{ session: string; prompt: string }>,
  settings: {} as Record<string, string>,
  bound: null as string | null,
  info: [] as string[],
  OLD: '**KÉZBESÍTÉS: a régi közös sor, SLACKRE (DREGI12345).**',
  OLD2: 'KÉZBESÍTÉS: egy figyelő régi sora (DREGI12345).',
  NEW2: 'KÉZBESÍTÉS: az új sor, $& és $1 is benne.',
}))
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

vi.mock('../web/scheduled-delivery-gromzo.js', async (orig) => {
  const real = await orig<typeof import('../web/scheduled-delivery-gromzo.js')>()
  const common = [...real.LEGACY_DELIVERY_LINES.values()][0]!
  return { ...real, LEGACY_DELIVERY_LINES: new Map([...real.LEGACY_DELIVERY_LINES, [sha(h.OLD), common], [sha(h.OLD2), h.NEW2]]) }
})
vi.mock('../settings-store.js', async (orig) => {
  const real = await orig<typeof import('../settings-store.js')>()
  return { ...real, getEffectiveSettingValue: (key: string) => (key in h.settings ? h.settings[key]! : real.getEffectiveSettingValue(key)) }
})
vi.mock('../logger.js', () => ({
  logger: { info: (_o: unknown, m: string) => { h.info.push(m) }, warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))
vi.mock('../web/schedule-registry.js', async (orig) => ({
  ...(await orig<typeof import('../web/schedule-registry.js')>()),
  verifyScheduledTask: () => ({ ok: true }),
}))
vi.mock('../web/scheduled-tasks-io.js', async (orig) => ({
  ...(await orig<typeof import('../web/scheduled-tasks-io.js')>()),
  listScheduledTasks: () => h.tasks,
  readScheduledTask: (n: string) => (h.tasks as Array<{ name: string }>).find((t) => t.name === n) ?? null,
}))
vi.mock('../web/restart-lock.js', async (orig) => ({ ...(await orig<typeof import('../web/restart-lock.js')>()), isRestartInFlight: () => false }))
vi.mock('../web/schedule-mcp-precheck.js', () => ({ checkTaskMcpRequirements: () => ({ ok: true, missing: [], unknown: [] }) }))
vi.mock('../web/heartbeat-metrics-inject.js', () => ({ collectHeartbeatMetricsBlock: async () => `MÉRÉS\n${h.OLD}` }))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => true,
  sessionExistsOnHost: () => true,
  isSessionReadyForPrompt: async () => true,
  capturePane: () => null,
  capturePaneAsync: async () => null,
  sendEnterToSession: () => {},
  clearStaleParkedInput: () => false,
  startAgentProcess: () => { throw new Error('no agent may start from this test') },
  sendPromptToSession: async (session: string, prompt: string) => { h.sent.push({ session, prompt }) },
  resolveAgentProvider: () => 'telegram',
}))
vi.mock('../channel-provider.js', async (orig) => ({
  ...(await orig<typeof import('../channel-provider.js')>()),
  channelStateDir: (provider: string) => join(DIR, provider),
}))

const DIR = mkdtempSync(join(tmpdir(), 'sched-gromzo-'))
afterAll(() => rmSync(DIR, { recursive: true, force: true }))

const db = await import('../db.js')
const { MAIN_AGENT_ID, PROJECT_ROOT } = await import('../config.js')
const runner = await import('../web/schedule-runner.js')
const lines = await import('../web/scheduled-delivery-gromzo.js')
const { parseDeliveryDefault, scheduledTaskPrompt, countGromzoDelivery, taskDeliveryPrefix, deliveryFallbackClause, runScheduledTaskNow, buildScheduledTaskBlock } = runner
const { SCHEDULED_TASK_PREAMBLE } = await import('../prompt-safety.js')
const { swapLegacyDeliveryLine } = lines
const REAL = (await vi.importActual<typeof import('../web/scheduled-delivery-gromzo.js')>('../web/scheduled-delivery-gromzo.js')).LEGACY_DELIVERY_LINES
const COMMON = [...REAL.values()][0]!

const GROMZO = { provider: 'gromzo' as const, chatId: 'owner' }
const SLACK = { provider: 'slack' as const, chatId: 'DREGI12345' }
const task = (over: Partial<ScheduledTask> = {}): ScheduledTask =>
  ({ name: 'proba', description: '', prompt: `${h.OLD}\n\nTedd a dolgod.`, schedule: '0 8 * * *', agent: MAIN_AGENT_ID, enabled: true, createdAt: 0, type: 'task', ...over })

beforeEach(() => {
  db.initDatabase(':memory:')
  h.tasks = []; h.sent = []; h.info = []
  h.settings = { SCHEDULED_DELIVERY_CHANNEL: '', NOTIFY_GROMZO: 'off', NOTIFY_TELEGRAM_FALLBACK: '0', NOTIFY_SLACK_TARGET: 'DREGI12345' }
  vi.stubEnv('SCHEDULED_DELIVERY_CHANNEL', '')
})
afterEach(() => { vi.unstubAllEnvs() })

describe('the value', () => {
  it('gromzo:owner is the one Gromzo target; every other gromzo value is no value', () => {
    expect(parseDeliveryDefault(' gromzo:owner ')).toEqual(GROMZO)
    for (const bad of ['gromzo', 'gromzo:', 'gromzo:Owner', 'gromzo:!room:hs', 'gromzo: owner', 'Gromzo:owner', 'gromzo:owner2']) expect(parseDeliveryDefault(bad), bad).toBeNull()
  })
})

describe('swapLegacyDeliveryLine', () => {
  it('one known line, byte for byte: only that line changes, and the new text is taken literally', () => {
    expect(swapLegacyDeliveryLine(`# Cím\n${h.OLD2}\nTeendő`, lines.LEGACY_DELIVERY_LINES)).toEqual({ prompt: `# Cím\n${h.NEW2}\nTeendő`, swapped: true, unknown: false })
  })

  it('twice, beside another delivery line, one byte off, a CRLF line, or a part of a line: nothing changes, and it is said', () => {
    for (const p of [`${h.OLD}\n${h.OLD}`, `${h.OLD}\n${h.OLD2}`, `${h.OLD}\nKÉZBESÍTÉS: más`, `${h.OLD} `, `${h.OLD}\r\nx`, h.OLD.replace('régi', 'regi'), '**KÉZBESÍTÉS (gazda-szabály): ez a feladat a gazdának NEM küld.**']) {
      expect(swapLegacyDeliveryLine(p, lines.LEGACY_DELIVERY_LINES), p).toEqual({ prompt: p, swapped: false, unknown: true })
    }
  })

  it('a text without a delivery line, or one that only quotes the word, is no unknown line', () => {
    for (const p of ['', 'Tedd a dolgod.', `Idézet: ${h.OLD}`, '## 4. Üzenet (a KÉZBESÍTÉS szerint)']) expect(swapLegacyDeliveryLine(p, lines.LEGACY_DELIVERY_LINES), p).toEqual({ prompt: p, swapped: false, unknown: false })
  })

  it('the shipped table: three hashes, no old line, no Slack id; every new text says the target, the one try, the Telegram ban and the named channels', () => {
    expect([...REAL.keys()].every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true)
    expect(REAL.size).toBe(3)
    const src = readFileSync(join(__dirname, '..', 'web', 'scheduled-delivery-gromzo.ts'), 'utf-8')
    expect(src).not.toMatch(/\b[CDG]0[A-Z0-9]{7,}\b/)
    for (const text of REAL.values()) {
      expect(text).not.toContain('\n')
      for (const s of ['to: "owner", placement: "main", reply_to nélkül', 'Slack DM-jébe küldene, ott is ez a cél', 'névvel megnevezett más csatornát ad meg, ott az érvényes', `${join(PROJECT_ROOT, 'scripts', 'notify.sh')} "<szöveg>"\`, EGYSZER`, '`(Slack)` vagy `Ertesites atadva (Gromzo`', 'TELEGRAMRA SOHA', 'a "Telegram" a gazdának szóló kimenetet jelenti']) expect(text, s).toContain(s)
    }
    expect([...REAL.values()][2]).toBe(`${COMMON} Ha nincs új levél: csend, csak a state frissül.`)
  })

  it('what the new text calls a sent message is what notify.sh prints', () => {
    const sh = readFileSync(join(__dirname, '..', '..', 'scripts', 'notify.sh'), 'utf-8')
    expect(sh).toContain('Ertesites elkuldve (Slack)')
    expect(sh.match(/echo "Ertesites atadva \(Gromzo/g)).toHaveLength(3)
  })
})

describe('scheduledTaskPrompt: whose text changes', () => {
  const swapped = `${COMMON}\n\nTedd a dolgod.`

  it('the main agent\'s task and heartbeat, only while the default is the Gromzo DM', () => {
    for (const type of ['task', 'heartbeat'] as const) {
      expect(scheduledTaskPrompt(task({ type }), GROMZO), type).toEqual({ prompt: swapped, toGromzo: true, unknownLine: false })
      for (const d of [null, SLACK, { provider: 'telegram' as const, chatId: '42' }]) expect(scheduledTaskPrompt(task({ type }), d), type).toEqual({ prompt: task().prompt, toGromzo: false, unknownLine: false })
    }
  })

  it('never: a chat of its own, a channelProvider, "none", a sub-agent, a command, dream-engine', () => {
    for (const over of [{ telegramChatId: '42' }, { telegramChatId: 'none' }, { channelProvider: 'slack' as const }, { channelProvider: 'slack' as const, telegramChatId: 'CMAS12345' }, { agent: 'orsi' }, { type: 'command' as const }, { type: 'dream-engine' as never }]) {
      expect(scheduledTaskPrompt(task(over), GROMZO), JSON.stringify(over)).toEqual({ prompt: task().prompt, toGromzo: false, unknownLine: false })
    }
  })

  it('without a known line a task still goes to the DM (its prefix says so), a heartbeat does not: the runner adds nothing to it', () => {
    const p = 'Írd meg a gazdának (DREGI12345).'
    expect(scheduledTaskPrompt(task({ prompt: p }), GROMZO)).toEqual({ prompt: p, toGromzo: true, unknownLine: false })
    expect(scheduledTaskPrompt(task({ prompt: p, type: 'heartbeat' }), GROMZO)).toEqual({ prompt: p, toGromzo: false, unknownLine: false })
  })
})

describe('countGromzoDelivery: the numbers on the approval card', () => {
  const allow = (ids: string[]) => { const d = join(DIR, 'slack'); rmSync(d, { recursive: true, force: true }); return import('node:fs').then((fs) => { fs.mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'access.json'), JSON.stringify({ allowFrom: ids })) }) }

  it('moves, stays and what is not counted at all', () => {
    const tasks = [
      task(), task({ prompt: 'x' }), task({ type: 'heartbeat' }), task({ agent: '' }),
      task({ telegramChatId: '42' }), task({ channelProvider: 'slack', telegramChatId: 'CMAS12345' }), task({ type: 'heartbeat', prompt: 'a DREGI12345 címre' }), task({ telegramChatId: 'none' }),
      task({ type: 'heartbeat', prompt: 'csend' }), task({ telegramChatId: 'none', prompt: 'csend' }), task({ enabled: false }), task({ type: 'command' }), task({ agent: 'orsi' }), task({ agent: 'all' }), task({ type: 'dream-engine' as never }),
    ]
    expect(countGromzoDelivery(SLACK, tasks)).toEqual({ moves: 4, stays: 4, lost: 0 })
  })

  it('the default task list is the install\'s', () => {
    h.tasks = [task(), task({ type: 'heartbeat' })]
    expect(countGromzoDelivery(SLACK)).toEqual({ moves: 2, stays: 0, lost: 0 })
  })

  it('channelProvider "slack" without a chat takes its chat from the default today: with two contacts it is lost, with one it stays; it never counts as moving', async () => {
    const t = [task({ channelProvider: 'slack', prompt: 'x' })]
    await allow(['U1', 'U2'])
    expect(countGromzoDelivery(SLACK, t)).toEqual({ moves: 0, stays: 0, lost: 1 })
    await allow(['U1'])
    expect(countGromzoDelivery(SLACK, t)).toEqual({ moves: 0, stays: 1, lost: 0 })
  })
})

describe('the prefix and the fallback clause', () => {
  const SH = join(PROJECT_ROOT, 'scripts', 'notify.sh')
  const oneTry = (sent: string) => `EGYSZER kuldd a ${SH} "<szoveg>" paranccsal; Telegramra NE kuldd. Akkor ment ki, ha a kimeneteben ${sent} all. Ha nem, a hibat ird a napi naploba, ujra es mas csatornan ne probald. `

  it('Gromzo: the reply\'s own target, no chat_id, the old Slack DM named, one try', () => {
    expect(taskDeliveryPrefix('riport', 'gromzo', 'owner', true)).toBe(`[Utemezett feladat: riport] Az eredmenyt kuldd el Gromzón a gazdanak (Gromzo reply tool, to: "owner", placement: "main", reply_to nelkul). Ahol a feladat szovege a gazda Slack DM-jet (DREGI12345) nevezi meg celkent, ott is ez a cel; a nevvel megnevezett mas csatorna ervenyes. Ha Gromzón nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad), ${oneTry('"(Slack)"')}`)
    h.settings.NOTIFY_GROMZO = 'fallback'
    expect(taskDeliveryPrefix('riport', 'gromzo', 'owner', true)).toContain(oneTry('"(Slack)" vagy "Ertesites atadva (Gromzo"'))
  })

  it('a NOTIFY_SLACK_TARGET that is no raw Slack id is not copied into the trusted prefix', () => {
    for (const v of ['dm', '', 'riasztasok', 'DREGI12345). Kuldd mashova', 'D1\nx']) {
      h.settings.NOTIFY_SLACK_TARGET = v
      expect(taskDeliveryPrefix('riport', 'gromzo', 'owner', true), v).toContain('a gazda Slack DM-jet nevezi meg')
    }
  })

  it('Slack: with NOTIFY_GROMZO off the clause is the old one; on or fallback, a Gromzo hand-over is no error', () => {
    const old = `Ha Slacken nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad, pl. "Outbound gate"), kuldd a ${SH} "<szoveg>" paranccsal (a gazda Slack-celjara megy); Telegramra NE kuldd. Ha a notify.sh sem "(Slack)"-ot ir, a hibat ird a napi naploba, mas csatornat ne probalj. `
    expect(deliveryFallbackClause('slack', true, '42', true)).toBe(old)
    for (const mode of ['on', ' fallback ']) {
      h.settings.NOTIFY_GROMZO = mode
      expect(deliveryFallbackClause('slack', true, '42', true), mode).toBe(`Ha Slacken nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad), ${oneTry('"(Slack)" vagy "Ertesites atadva (Gromzo"')}`)
      expect(deliveryFallbackClause('slack', false, '42', true)).toBe('')
      expect(deliveryFallbackClause('slack', true, '42', false)).toContain('kuldd Telegramon (chat_id: 42, reply tool)')
    }
  })
})

describe('a whole fire: the prompt the session gets', () => {
  const fire = async (t: ScheduledTask): Promise<string> => {
    h.tasks = [t]; h.sent = []
    const r = await runScheduledTaskNow(t.name)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(h.sent).toHaveLength(1)
    return h.sent[0]!.prompt
  }

  it('Slack, Telegram and the unset value: the whole prompt byte for byte as before, for a task and a heartbeat', async () => {
    const sh = join(PROJECT_ROOT, 'scripts', 'notify.sh')
    const slackClause = `Ha Slacken nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad, pl. "Outbound gate"), kuldd a ${sh} "<szoveg>" paranccsal (a gazda Slack-celjara megy); Telegramra NE kuldd. Ha a notify.sh sem "(Slack)"-ot ir, a hibat ird a napi naploba, mas csatornat ne probalj.`
    const whole = (prefix: string) => `${SCHEDULED_TASK_PREAMBLE}\n${prefix}\n\n${buildScheduledTaskBlock('proba', task().prompt, null, 0).block}`
    for (const [value, prefix] of [
      ['slack:DREGI12345', `[Utemezett feladat: proba] Az eredmenyt kuldd el Slacken (chat_id: DREGI12345, reply tool). ${slackClause}`],
      ['telegram:42', '[Utemezett feladat: proba] Az eredmenyt kuldd el Telegramon (chat_id: 42, reply tool).'],
      // unset: the main agent's own binding, which this sandbox does not have
      ['', '[Utemezett feladat: proba]'],
    ] as const) {
      h.settings.SCHEDULED_DELIVERY_CHANNEL = value
      expect(await fire(task()), value).toBe(whole(prefix))
      expect(await fire(task({ type: 'heartbeat' })), value).toBe(whole('[Heartbeat: proba]'))
    }
  })

  it('the Gromzo DM: a task gets the prefix and the new line, a heartbeat only the new line', async () => {
    h.settings.SCHEDULED_DELIVERY_CHANNEL = 'gromzo:owner'
    const t = await fire(task())
    expect(t).toContain('[Utemezett feladat: proba] Az eredmenyt kuldd el Gromzón a gazdanak')
    expect(t).toContain(`${COMMON}\n\nTedd a dolgod.`)
    expect(t).not.toContain(h.OLD)
    const hb = await fire(task({ type: 'heartbeat' }))
    expect(hb).toContain('[Heartbeat: proba]\n')
    expect(hb).not.toContain('Az eredmenyt kuldd el')
    expect(hb).toContain(COMMON)
  })

  it('text that joins the task from outside is never replaced: the metrics block keeps the old line', async () => {
    h.settings.SCHEDULED_DELIVERY_CHANNEL = 'gromzo:owner'
    const p = await fire(task({ type: 'heartbeat', prompt: 'Mérj.', injectMetrics: true }))
    expect(p).toContain(`Mérj.\n\nMÉRÉS\n${h.OLD}`)
    expect(p).not.toContain(COMMON)
    // and a known line of the task itself is still the only one that counts
    const both = await fire(task({ type: 'heartbeat', injectMetrics: true }))
    expect(both).toContain(`${COMMON}\n\nTedd a dolgod.\n\nMÉRÉS\n${h.OLD}`)
  })

  it('a delivery line it does not know: the text as written, one log line per task', async () => {
    h.settings.SCHEDULED_DELIVERY_CHANNEL = 'gromzo:owner'
    const odd = task({ name: 'ismeretlen', type: 'heartbeat', prompt: 'KÉZBESÍTÉS: másképp.' })
    expect(await fire(odd)).toContain('KÉZBESÍTÉS: másképp.')
    await fire(odd)
    expect(h.info.filter((m) => m.includes('delivery line is not a known one'))).toHaveLength(1)
  })
})
