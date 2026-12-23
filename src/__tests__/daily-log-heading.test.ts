import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../config.js', async () => ({
  ...(await vi.importActual<typeof import('../config.js')>('../config.js')),
  APP_TZ: 'Europe/Budapest',
}))

import { appendDailyLog, getDailyLog, getDb, initDatabase } from '../db.js'
import { stampDailyLogHeading } from '../daily-log-heading.js'

// marveen#3838: the HH:MM an agent writes into a daily-log heading drifts from the real save time.
describe('stampDailyLogHeading', () => {
  it.each([
    ['a small drift is replaced', '## 09:05 -- Topic\nbody 09:05', '## 09:03 -- Topic\nbody 09:05'],
    ['ten minutes off is still replaced silently', '## 09:13 -- Topic', '## 09:03 -- Topic'],
    ['more than ten minutes off stays visible', '## 09:14 -- Topic', '## 09:03 (agent: 09:14) -- Topic'],
    ['a one-digit hour', '## 9:01 -- Topic', '## 09:03 -- Topic'],
    ['a placeholder minute', '## 07:3x -- Topic', '## 09:03 -- Topic'],
    ['a placeholder for both digits', '## 16:xx -- Topic', '## 09:03 -- Topic'],
    ['a time alone on the line', '## 09:01\nbody', '## 09:03\nbody'],
    ['a heading without a time gets one', '## Topic\nbody', '## 09:03 -- Topic\nbody'],
    ['a period keeps its own times', '## 07:00-08:17 -- Topic', '## 07:00-08:17 -- Topic'],
    ['a spaced period with a placeholder', '## 07:0x - 08:17 -- Topic', '## 07:0x - 08:17 -- Topic'],
    ['text without a heading', 'Topic at 07:3x', 'Topic at 07:3x'],
    ['a deeper heading', '### 07:30 Topic', '### 07:30 Topic'],
  ])('%s', (_name, text, want) => {
    expect(stampDailyLogHeading(text, '09:03')).toBe(want)
  })

  it('measures the drift across midnight', () => {
    expect(stampDailyLogHeading('## 23:58 -- Topic', '00:03')).toBe('## 00:03 -- Topic')
    expect(stampDailyLogHeading('## 00:03 -- Topic', '23:58')).toBe('## 23:58 -- Topic')
  })
})

describe('appendDailyLog heading', () => {
  beforeAll(() => { initDatabase(':memory:') })
  afterEach(() => { vi.useRealTimers() })
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)) }

  it('stores the save time in the install zone, the same in the log row and in its memory mirror', () => {
    at('2026-12-23T08:19:37Z')
    const { memoryId } = appendDailyLog('geri', '## 09:2x -- Topic', { mirror: true })
    expect(getDailyLog('geri', '2026-12-23').map((r) => r.content)).toEqual(['## 09:19 -- Topic'])
    expect(getDb().prepare('SELECT content FROM memories WHERE id = ?').get(memoryId)).toEqual({ content: '[Napló 2026-12-23 09:19] ## 09:19 -- Topic' })
  })

  it('leaves an entry backfilled for an earlier day as written', () => {
    at('2026-12-23T08:19:37Z')
    appendDailyLog('orsi', '## 22:15 -- Topic', { date: '2026-12-20' })
    expect(getDailyLog('orsi', '2026-12-20').map((r) => r.content)).toEqual(['## 22:15 -- Topic'])
  })
})
