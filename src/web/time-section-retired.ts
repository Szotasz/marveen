// SCAFFOLDTZBLOCK1206: the time sections the sub-agent scaffold shipped before, kept only so that
// ensureTimeHandlingSection (agent-scaffold.ts) can recognize an unedited old section and replace it. Match text,
// never rendered: the oldest form names the zone literally because the shipped template did, which is why this
// file sits on the no-hardcoded-install-zone allow-list.

// The separator before "a rendszeróra is" as the shipped texts wrote it (an em dash until #3311, a colon after it),
// and as agents' own copies carry it: measured 2026-12-06, every one of the 7 agents on that sentence had " - " there.
const CLAIM_SEPARATORS = [') \u2014 a rendszeróra is', ') - a rendszeróra is', '): a rendszeróra is']

/** The time sections this scaffold shipped before, as a creation prompt rendered them for `appTz` (git history of the
 *  creation prompt: #92, #619, #1833, #1806, #3311). A section equal to one of them was not edited by hand. */
export function timeSectionRetiredHu(appTz: string): string[] {
  const claimForms = [
    `## Időkezelés

MINDIG az install időzónáját használd: **${appTz}** (a teljes telepítés ebben az EGY zónában dolgozik: ütemezés ÉS megjelenítés).

- **Jelenlegi idő**: \`date\` Bash első lépés időponti feladatoknál (heartbeat, naptár-művelet, scheduled-task analízis) \u2014 a rendszeróra is ${appTz}
- **Channel message \`ts\`**: UTC-ben jön (postfix \`Z\`), átkonvertálni ${appTz}-re
- **Google Calendar list_events \`dateTime\`**: már lokál ISO 8601 offszettel, OK
- **SQLite \`unixepoch()\`**: UTC, humán-megjelenítéshez \`localtime\` modifier kell
- **Cron expressions** (scheduled-tasks + fleet-timer): a scheduler ${appTz} időben értelmezi (SCHEDULER_TZ); a fleet-timer \`once --at\` = ${appTz} fali óra

Heartbeat-eknél és minden időpontot kezelő feladatnál kötelező: \`date\` Bash parancs az elemzés ELŐTT.`,
    `## Időkezelés

MINDIG az install időzónáját használd: **${appTz}** (a teljes telepítés ebben az EGY zónában dolgozik: ütemezés ÉS megjelenítés).

- **Jelenlegi idő**: \`date\` Bash első lépés időponti feladatoknál (heartbeat, naptár-művelet, scheduled-task analízis) \u2014 a rendszeróra is ${appTz}
- **Channel message \`ts\`**: UTC-ben jön (postfix \`Z\`), átkonvertálni ${appTz}-re
- **Google Calendar list_events \`dateTime\`**: már lokál ISO 8601 offszettel, OK
- **SQLite \`unixepoch()\`**: UTC, humán-megjelenítéshez \`localtime\` modifier kell
- **Cron expressions** (scheduled-tasks): a scheduler ${appTz} időben értelmezi (SCHEDULER_TZ)

Heartbeat-eknél és minden időpontot kezelő feladatnál kötelező: \`date\` Bash parancs az elemzés ELŐTT.`,
    `## Időkezelés

MINDIG az install időzónáját használd: **${appTz}** (a teljes telepítés ebben az EGY zónában dolgozik: ütemezés ÉS megjelenítés).

- **Jelenlegi idő**: \`date\` Bash első lépés időponti feladatoknál (heartbeat, naptár-művelet, scheduled-task analízis) \u2014 a rendszeróra is ${appTz}
- **Channel message \`ts\`**: UTC-ben jön (postfix \`Z\`), átkonvertálni ${appTz}-re
- **Google Calendar list_events \`dateTime\`**: már lokál ISO 8601 offszettel, OK
- **SQLite \`unixepoch()\`**: UTC, humán-megjelenítéshez \`localtime\` modifier kell
- **Cron expressions** (scheduled-tasks): a scheduler ${appTz} időben értelmezi (SCHEDULER_TZ). Egy dátumos cron (pl. \`0 5 22 9 *\`) évente ismétlődik; egyszeri futáshoz a task-config \`"once": true\` mezője kell: az első sikeres futás után a runner maga kapcsolja ki

Heartbeat-eknél és minden időpontot kezelő feladatnál kötelező: \`date\` Bash parancs az elemzés ELŐTT.`,
  ]
  return [
    // #92: before SCHEDULER_TZ the zone was written out, not rendered.
    `## Időkezelés

MINDIG a megfelelő lokális időt használd (Europe/Budapest CEST/CET).

- **Jelenlegi idő**: \`date\` Bash első lépés időponti feladatoknál (heartbeat, naptár-művelet, scheduled-task analízis)
- **Telegram channel \`ts\`**: UTC-ben jön (postfix \`Z\`), átkonvertálni Europe/Budapest-re (CEST = UTC+2 nyáron, CET = UTC+1 télen)
- **Google Calendar list_events \`dateTime\`**: már lokál ISO 8601 (\`+02:00\` offset Budapestnek), OK
- **SQLite \`unixepoch()\`**: UTC, humán-megjelenítéshez \`localtime\` modifier kell
- **Cron expressions** (scheduled-tasks task-config.json): node lokális TZ, Europe/Budapest

Heartbeat-eknél és minden időpontot kezelő feladatnál kötelező: \`date\` Bash parancs az elemzés ELŐTT.`,
    ...claimForms.flatMap((form) => CLAIM_SEPARATORS.map((sep) => form.replace(CLAIM_SEPARATORS[0], sep))),
  ]
}

/** timeSectionRetiredHu's English twin: the one English time section before #3344 (#2599, unchanged by #3311). */
export function timeSectionRetiredEn(appTz: string): string[] {
  return [`## Time handling

ALWAYS use the install's time zone: **${appTz}** (the whole install works in this ONE zone: scheduling AND display).

- **Current time**: \`date\` in Bash as the first step of time-related tasks (heartbeat, calendar action, scheduled-task analysis); the system clock is ${appTz} too
- **Channel message \`ts\`**: comes in UTC (suffix \`Z\`), convert it to ${appTz}
- **Google Calendar list_events \`dateTime\`**: already local ISO 8601 with an offset, OK
- **SQLite \`unixepoch()\`**: UTC, for human display it needs the \`localtime\` modifier
- **Cron expressions** (scheduled-tasks): the scheduler reads them in ${appTz} time (SCHEDULER_TZ). A dated cron (e.g. \`0 5 22 9 *\`) repeats every year; a one-off run needs the task-config's \`"once": true\` field: after the first successful run the runner switches it off itself

For heartbeats and every task that handles a point in time this is mandatory: the \`date\` Bash command BEFORE the analysis.`]
}
