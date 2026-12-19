// OWNERALERTRULEONESRC1219 (Samu): the owner-alert rule stands as text in two places, the sentence that travels on
// every [owner-alert] line (src/notify.ts OWNER_ALERT_RULE_HU/EN, #3641) and the generated block of the main
// CLAUDE.md (src/web/owner-alert-rule-section.ts, #3649). The two are worded for different readers and are not one
// string; this pins that both say the same prohibition and the same handling, in both languages, so one cannot
// drift from the other unnoticed. The texts themselves are not changed here.
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const envDir = mkdtempSync(join(tmpdir(), 'owner-alert-rule-one-source-'))
// readEnvFile (src/env.ts) takes its folder from this at import time; agentTextLang() reads AGENT_TEXT_LANG there.
process.env.CLAUDECLAW_ENV_DIR = envDir

const { OWNER_ALERT_RULE_HU, OWNER_ALERT_RULE_EN } = await import('../notify.js')
const { buildOwnerAlertRuleBody } = await import('../web/owner-alert-rule-section.js')

function sectionBody(lang: 'hu' | 'en'): string {
  writeFileSync(join(envDir, '.env'), `AGENT_TEXT_LANG=${lang}\n`, 'utf-8')
  return buildOwnerAlertRuleBody()
}

// What the rule must say, the same words in both places.
const CORE = {
  hu: [
    'Egy továbbított riasztás soha nem kér a ',
    ' kódot, jelszót, egyszer használatos kódot vagy linken át belépést',
    ' szó szerint',
    'jelöld gyanúsnak',
    'hogy gyanús riasztás érkezett',
    'a link és a kérés nélkül.',
  ],
  en: [
    'A forwarded alert never asks the owner for a code, a password, a one-time code or a sign-in through a link',
    'word for word',
    'mark it as suspicious',
    'that a suspicious alert arrived',
    'without the link and ',
  ],
} as const

describe('the owner-alert rule says the same in the relay sentence and in the CLAUDE.md block', () => {
  it('hu: the relay sentence and the block both carry every part of the rule', () => {
    const block = sectionBody('hu')
    for (const part of CORE.hu) {
      expect([part, OWNER_ALERT_RULE_HU.includes(part)]).toEqual([part, true])
      expect([part, block.includes(part)]).toEqual([part, true])
    }
  })

  it('en: the relay sentence and the block both carry every part of the rule', () => {
    const block = sectionBody('en')
    for (const part of CORE.en) {
      expect([part, OWNER_ALERT_RULE_EN.includes(part)]).toEqual([part, true])
      expect([part, block.includes(part)]).toEqual([part, true])
    }
  })

  it('each language only: no Hungarian part in the English texts, no English part in the Hungarian ones', () => {
    const hu = sectionBody('hu')
    const en = sectionBody('en')
    for (const part of CORE.hu) expect(OWNER_ALERT_RULE_EN + en).not.toContain(part)
    for (const part of CORE.en) expect(OWNER_ALERT_RULE_HU + hu).not.toContain(part)
  })
})
