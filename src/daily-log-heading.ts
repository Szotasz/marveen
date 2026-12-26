// marveen#3838: agents write the HH:MM of a daily-log heading from memory, and it drifts ("## 09:05" saved at 08:40,
// "## 07:3x"). The save time is known here, so the heading carries that instead.

/** An agent's time further than this from the save time stays visible in the heading. */
export const HEADING_DRIFT_MINUTES = 10

const TIME_HEADING_RX = /^## (\d{1,2}):(\d{2}|\dx|xx)(?=\s|$)/
// "## 22:00-23:17 -- ..." names a period, not the moment of writing: left as the agent wrote it.
const RANGE_HEADING_RX = /^## \d{1,2}:[\dx]{2}\s*[-–]\s*\d{1,2}:[\dx]{2}/

/**
 * The entry with the save time (`HH:MM`, install zone) in its `## ` heading: a time the agent wrote is replaced (and
 * kept as "(agent: HH:MM)" when it is an exact time more than HEADING_DRIFT_MINUTES off), a heading without a time gets
 * one. A period heading and an entry that does not start with a `## ` heading are returned unchanged.
 */
export function stampDailyLogHeading(content: string, savedAt: string): string {
  if (!content.startsWith('## ') || RANGE_HEADING_RX.test(content)) return content
  const m = TIME_HEADING_RX.exec(content)
  if (!m) return `## ${savedAt} -- ${content.slice(3).trimStart()}`
  return `## ${savedAt}${driftNote(m[1], m[2], savedAt)}${content.slice(m[0].length)}`
}

function driftNote(hour: string, minute: string, savedAt: string): string {
  if (minute.includes('x')) return ''
  const [h, min] = savedAt.split(':').map(Number)
  const apart = Math.abs(Number(hour) * 60 + Number(minute) - (h * 60 + min))
  // Around midnight 23:58 and 00:03 are five minutes apart.
  return Math.min(apart, 1440 - apart) > HEADING_DRIFT_MINUTES ? ` (agent: ${hour}:${minute})` : ''
}
