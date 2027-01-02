// GSETTINGGROMZO1220: the stored spec behind a setting_change approval, which the owner approves on the Gromzo app only
// and the server then writes: OWNER_DRIVE_FOLDER (the owner's work folder) set to a new value or cleared, or ONE agent
// put on AGENT_TOKENS_FOR or taken off it (AGENTTOKENS1104), or NOTIFY_GROMZO moved between off, fallback and on
// (NOTIFYGROMZOPROPOSE1224, SLACKNOTIFYON1228), or SCHEDULED_DELIVERY_CHANNEL moved to the owner's Gromzo DM and back (SCHEDGROMZO1224),
// or DRIVE_WORK_WITHOUT_ASKING moved between off, on and subfolders (DRIVEALTALANOS1229),
// or one web login's program and lock (VAULT_PROGRAM_LOGIN, web-login-change.ts), or the secrets one agent may read
// (VAULT_ACL, vault-readers-change.ts), or named agents' own note memory (AGENT_MEMORY_ISOLATION,
// memory-isolation-change.ts). This file holds what the Gromzo post, the filing and the consumer all need (the content check, the
// owner's text, the verified read of the stored spec); the filing, the consumer and the sweep are in
// setting-change-approval.ts.
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'
import { DRIVE_FOLDER_ID_RX } from '../config-registry.js'
import { isRequesterName } from './permission-change-spec.js'
import type { AgentTokenOp } from './agent-tokens-for.js'
import { GROMZO_OWNER_DELIVERY } from './scheduled-delivery-gromzo.js'
import { PROGRAM_LOGIN_KEY, renderWebLoginChange, webLoginChangeProblem, webLoginChangeTitle, type WebLoginChangeSpec } from './web-login-change.js'
import { VAULT_READERS_KEY, renderVaultReaders, vaultReadersProblem, vaultReadersTitle, type VaultReadersSpec } from './vault-readers-change.js'
import { MEMORY_ISOLATION_KEY, memoryIsolationProblem, memoryIsolationTitle, renderMemoryIsolation, type MemoryIsolationSpec } from './memory-isolation-change.js'

export const SETTING_CHANGE_CATEGORY = 'setting_change'
/** The keys, with PROGRAM_LOGIN_KEY (web-login-change.ts), VAULT_READERS_KEY (vault-readers-change.ts) and MEMORY_ISOLATION_KEY (memory-isolation-change.ts), a setting_change may change. Another key comes with its own spec and texts, not before. */
export const SETTING_CHANGE_KEY = 'OWNER_DRIVE_FOLDER'
export const AGENT_TOKENS_KEY = 'AGENT_TOKENS_FOR'
export const NOTIFY_GROMZO_KEY = 'NOTIFY_GROMZO'
export const SCHEDULED_DELIVERY_KEY = 'SCHEDULED_DELIVERY_CHANNEL'
export const DRIVE_WORK_KEY = 'DRIVE_WORK_WITHOUT_ASKING'

/** from: the effective value at filing ('' when unset); to: the new value, '' to clear the setting. */
export interface WorkFolderChangeSpec { key: typeof SETTING_CHANGE_KEY; from: string; to: string; requested_by: string }
/** One agent (lower case) put on the list or taken off it. No list in it: the change starts from the list at approval. */
export interface AgentTokensChangeSpec { key: typeof AGENT_TOKENS_KEY; op: AgentTokenOp; agent: string; requested_by: string }
/** The Gromzo route of the owner's alerts: off, after Slack and Telegram, or first. */
export type NotifyGromzoValue = 'off' | 'fallback' | 'on'
export interface NotifyGromzoChangeSpec { key: typeof NOTIFY_GROMZO_KEY; from: NotifyGromzoValue; to: NotifyGromzoValue; requested_by: string }
/** Whether agents work in the owner's allowed Drive folders without asking per file; subfolders: inside them too. */
export type DriveWorkValue = 'off' | 'on' | 'subfolders'
export interface DriveWorkChangeSpec { key: typeof DRIVE_WORK_KEY; from: DriveWorkValue; to: DriveWorkValue; requested_by: string }
/** gromzo: to the owner's Gromzo DM; restore: back to the value before the last applied gromzo. */
export type ScheduledDeliveryOp = 'gromzo' | 'restore'
/** Where the main agent's scheduled results go. The requester names the op, never a value. The three numbers are the tasks
 *  as counted at the filing (countGromzoDelivery), shown to the owner; the consumer does not compare them. */
export interface ScheduledDeliveryChangeSpec { key: typeof SCHEDULED_DELIVERY_KEY; op: ScheduledDeliveryOp; from: string; to: string; moves: number; stays: number; lost: number; requested_by: string }
export type SettingChangeSpec = WorkFolderChangeSpec | AgentTokensChangeSpec | NotifyGromzoChangeSpec | DriveWorkChangeSpec | ScheduledDeliveryChangeSpec | WebLoginChangeSpec | VaultReadersSpec | MemoryIsolationSpec

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const SPEC_FIELDS = ['from', 'key', 'requested_by', 'to']
const AGENT_SPEC_FIELDS = ['agent', 'key', 'op', 'requested_by']
const DELIVERY_SPEC_FIELDS = ['from', 'key', 'lost', 'moves', 'op', 'requested_by', 'stays', 'to']
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000
/** A value the move may start from and the restore may go back to: unset, or a channel other than Gromzo with a printable chat. */
const isOtherDelivery = (v: unknown): v is string => typeof v === 'string' && (v === '' || /^(telegram|slack|discord|googlechat|teams):[\x21-\x7e]{1,200}$/.test(v))
export const isNotifyGromzoValue = (v: unknown): v is NotifyGromzoValue => v === 'off' || v === 'fallback' || v === 'on'
export const isDriveWorkValue = (v: unknown): v is DriveWorkValue => v === 'off' || v === 'on' || v === 'subfolders'
/** The stored setting as the gate reads it: trimmed, any case, and anything it does not know is off. */
export const driveWorkValueNow = (stored: string): DriveWorkValue => {
  const v = stored.trim().toLowerCase()
  return isDriveWorkValue(v) ? v : 'off'
}
const AGENT_NAME_RX =/^[a-z0-9][a-z0-9._-]{0,63}$/

export const driveFolderUrl = (id: string): string => `https://drive.google.com/drive/folders/${id}`

/** The first problem of a spec's CONTENT as an error text; null when it may be filed or applied (Samu F1: the consumer
 *  checks this after the hash too, so a stored row with a valid hash still changes only one of the known keys, each in
 *  its own way). */
export function settingChangeSpecProblem(spec: unknown): string | null {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return 'spec must be an object'
  const s = spec as Record<string, unknown>
  if (s.key === PROGRAM_LOGIN_KEY) return webLoginChangeProblem(s)
  if (s.key === VAULT_READERS_KEY) return vaultReadersProblem(s)
  if (s.key === MEMORY_ISOLATION_KEY) return memoryIsolationProblem(s)
  if (s.key === AGENT_TOKENS_KEY) {
    if (Object.keys(s).sort().join(',') !== AGENT_SPEC_FIELDS.join(',')) return 'spec must have exactly key, op, agent and requested_by'
    if (s.op !== 'add' && s.op !== 'remove') return 'op must be add or remove'
    if (typeof s.agent !== 'string' || !AGENT_NAME_RX.test(s.agent)) return 'agent must be one agent name'
    if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
    return null
  }
  if (s.key === SCHEDULED_DELIVERY_KEY) {
    if (Object.keys(s).sort().join(',') !== DELIVERY_SPEC_FIELDS.join(',')) return 'spec must have exactly key, op, from, to, moves, stays, lost and requested_by'
    if (s.op !== 'gromzo' && s.op !== 'restore') return 'op must be gromzo or restore'
    const [other, gromzo] = s.op === 'gromzo' ? [s.from, s.to] : [s.to, s.from]
    if (gromzo !== GROMZO_OWNER_DELIVERY || !isOtherDelivery(other)) return `${s.op} must go ${s.op === 'gromzo' ? 'to' : 'from'} ${GROMZO_OWNER_DELIVERY}, and the other value must be empty or another channel`
    if (!isCount(s.moves) || !isCount(s.stays) || !isCount(s.lost)) return 'moves, stays and lost must be counts'
    if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
    return null
  }
  if (Object.keys(s).sort().join(',') !== SPEC_FIELDS.join(',')) return 'spec must have exactly key, from, to and requested_by'
  if (s.key === NOTIFY_GROMZO_KEY) {
    if (!isNotifyGromzoValue(s.from) || !isNotifyGromzoValue(s.to)) return 'from and to must be off, fallback or on'
    if (s.from === s.to) return 'to must differ from from'
    if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
    return null
  }
  if (s.key === DRIVE_WORK_KEY) {
    if (!isDriveWorkValue(s.from) || !isDriveWorkValue(s.to)) return 'from and to must be off, on or subfolders'
    if (s.from === s.to) return 'to must differ from from'
    if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
    return null
  }
  if (s.key !== SETTING_CHANGE_KEY) return `key must be ${SETTING_CHANGE_KEY}`
  if (typeof s.to !== 'string' || (s.to !== '' && !DRIVE_FOLDER_ID_RX.test(s.to))) return 'to must be empty (clear) or a Google Drive folder ID'
  if (typeof s.from !== 'string') return 'from must be a string'
  if (s.from === s.to) return 'to must differ from from'
  if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
  return null
}

/** A folder value on the card: the ID and its link, or a plain word when there is none. A value that is not a folder
 *  ID (one saved before the registry checked the shape) is named, never printed: the gate ignores it anyway. */
function folderLines(label: string, id: string, hu: boolean): string[] {
  if (id === '') return [`${label}: ${hu ? 'nincs beállítva' : 'not set'}`]
  if (!DRIVE_FOLDER_ID_RX.test(id)) return [`${label}: ${hu ? 'nem mappa-azonosító alakú érték (a kapu figyelmen kívül hagyja)' : 'a value that is not a folder ID (the gate ignores it)'}`]
  return [`${label}: ${id}`, `${hu ? 'Megnyitás' : 'Open'}: ${driveFolderUrl(id)}`]
}

/** The title of the owner's Gromzo card. */
export function settingChangeTitle(spec: SettingChangeSpec, lang: 'hu' | 'en'): string {
  if (spec.key === PROGRAM_LOGIN_KEY) return webLoginChangeTitle(spec, lang)
  if (spec.key === VAULT_READERS_KEY) return vaultReadersTitle(lang)
  if (spec.key === MEMORY_ISOLATION_KEY) return memoryIsolationTitle(lang)
  if (spec.key === AGENT_TOKENS_KEY) return lang === 'hu' ? 'Ügynök saját kulcsa' : "An agent's own key"
  if (spec.key === NOTIFY_GROMZO_KEY) {
    if (spec.from === 'on' || spec.to === 'on') return lang === 'hu' ? 'Riasztások útja' : 'The route of your alerts'
    return lang === 'hu' ? 'Riasztások tartalék útja' : 'The fallback route of your alerts'
  }
  if (spec.key === DRIVE_WORK_KEY) return lang === 'hu' ? 'Munka a Drive-odon kérdés nélkül' : 'Work on your Drive without asking'
  if (spec.key === SCHEDULED_DELIVERY_KEY) return lang === 'hu' ?'Ütemezett feladatok eredménye' : 'The results of scheduled tasks'
  return lang === 'hu' ? 'Munkamappa módosítása' : 'Change the work folder'
}

/** The owner's text for one agent put on AGENT_TOKENS_FOR or taken off it. What the own token may do is
 *  AGENT_TOKEN_ALLOWLIST (auth-gate.ts), when it takes effect and what refuses the start is prepareAgentToken. */
function renderAgentTokensChange(spec: AgentTokensChangeSpec, hash: string, hu: boolean): string {
  const a = spec.agent
  const add = spec.op === 'add'
  const lines = hu
    ? [
        add ? `Saját kulcs bekapcsolása egy ügynöknek: ${a}` : `Saját kulcs kikapcsolása egy ügynöknél: ${a}`,
        `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
        ...(add
          ? [
              `Ha jóváhagyod: ${a} a következő indulásától saját, szűkebb kulccsal éri el a rendszerünket a közös kulcs helyett. Addig a közös kulccsal megy tovább. A többi ügynököt nem érinti.`,
              `Mit nyersz: ${a} továbbra is tud üzenni, kártyát és emléket írni, de ütemezést és beállítást nem módosíthat, emléket nem törölhet, és a széfből (alapbeállítás mellett) csak azt olvashatja, amit külön engedünk neki. Amit ezzel a kulccsal kér, arról tudjuk, hogy ő kérte.`,
              `Mit kockáztatsz: ha egy parancsát a szűkebb kulcs nem engedi (például jegyzet vagy PDF készítése), az a parancs hibát ad. Ha a kulcsával baj van, ${a} nem indul el.`,
              `Ez önmagában nem teljes védelem: ha ${a} nem elzárva fut, a közös kulcs fájlját el tudja olvasni.`,
              'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel vagy a dashboard Beállítások oldalán. Az ügynök a következő indulásakor kapja vissza a közös kulcsot.',
            ]
          : [
              `Ha jóváhagyod: ${a} a következő indulásakor visszakapja a közös kulcsot, a saját kulcsa pedig törlődik. Addig a saját kulcsával megy tovább. A többi ügynököt nem érinti.`,
              `Mit nyersz: ${a} parancsait nem akadályozza többé a szűkebb kulcs.`,
              `Mit kockáztatsz: a közös kulccsal ${a} mindent elér, amit a többi ügynök, az ütemezések módosítását és az emlékek törlését is. Ha elzárva fut, előbb azt kell kikapcsolni, különben a közös kulcsot nem tudja elolvasni.`,
              'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel vagy a dashboard Beállítások oldalán.',
            ]),
      ]
    : [
        add ? `Turn on an own key for one agent: ${a}` : `Turn off the own key of one agent: ${a}`,
        `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
        ...(add
          ? [
              `If you approve: from its next start ${a} reaches our system with its own, narrower key instead of the shared one. Until then it goes on with the shared key. No other agent is affected.`,
              `What you gain: ${a} can still send messages and write cards and memories, but it cannot change schedules or settings, cannot delete memories, and (with the default setting) reads only what we allow it from the vault. What is asked with this key, we know ${a} asked.`,
              `What you risk: a command the narrower key does not allow (making a note or a PDF, for example) fails. If something is wrong with its key, ${a} does not start.`,
              `This alone is not full protection: unless ${a} runs in a sandbox, it can read the file of the shared key.`,
              'To undo: any time, with another request like this in Gromzo or on the Settings page of the dashboard. The agent gets the shared key back at its next start.',
            ]
          : [
              `If you approve: at its next start ${a} gets the shared key back, and its own key is deleted. Until then it goes on with its own key. No other agent is affected.`,
              `What you gain: the narrower key no longer stops any command of ${a}.`,
              `What you risk: with the shared key ${a} reaches everything the other agents do, changing schedules and deleting memories included. If it runs in a sandbox, turn that off first, or it cannot read the shared key.`,
              'To undo: any time, with another request like this in Gromzo or on the Settings page of the dashboard.',
            ]),
      ]
  return [...lines, `${hu ? 'Beállítás' : 'Setting'}: ${spec.key}`, `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`].join('\n')
}

/** The owner's text for the Gromzo route of the owner alerts. What it promises is deliverWithSlack (notify.ts). fallback:
 *  Slack, then Telegram when its fallback is on, then the main agent's Gromzo channel; an alert waits while that channel
 *  is down, and the dashboard's own waiting alerts live in its memory only. on: Gromzo first, what waits is in a file. */
function renderNotifyGromzoChange(spec: NotifyGromzoChangeSpec, hash: string, hu: boolean): string {
  const on = spec.to === 'fallback'
  const wasFirst = spec.from === 'on'
  const lines = hu
    ? [
        spec.to === 'on' ? 'A riasztásaid elsőként a Gromzóra mennek'
          : wasFirst ? (on ? 'A riasztásaid újra elsőként a Slackre mennek, a Gromzo a tartalék' : 'A riasztásaid Gromzo-útjának kikapcsolása')
            : on ? 'A riasztásaid Gromzo-tartalékának bekapcsolása' : 'A riasztásaid Gromzo-tartalékának kikapcsolása',
        `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
        ...(spec.to === 'on'
          ? [
              'Ha jóváhagyod: a riasztásaidat a Gromzóban kapod meg, a Slackre nem mennek. Azonnal él.',
              'Ha a Gromzo éppen nem él, a riasztás sorban vár, és akkor kapod meg, amikor újra él. Slackre vagy Telegramra csak akkor megy, ha a várakozó sor betelt, vagy a fő ügynöknek nincs Gromzo-csatornája.',
              'Mit kockáztatsz: amíg a Gromzo nem él, a riasztásaidról nem tudsz.',
            ]
          : on
          ? [
              'Ha jóváhagyod: ha a Slack nem viszi ki a riasztásodat, a Gromzóban kapod meg. Azonnal él.',
              'A Slack ' + (wasFirst ? 'lesz újra' : 'marad') + ' az első. Ha a Telegram-tartalék be van kapcsolva, a Gromzo csak utána jön.',
              'Mit kockáztatsz: a Gromzóba a fő ügynök továbbítja a riasztást. Ha az ő Gromzo-csatornája éppen nem él, a riasztás megvárja, és későn érkezik. Ha közben a rendszerünk is újraindul, a várakozó riasztás elveszhet.',
            ]
          : [
              ...(wasFirst ? ['A riasztásaid újra a Slackre mennek.'] : []),
              'Ha jóváhagyod: ha a Slack nem viszi ki a riasztásodat, a Gromzóban sem kapod meg, és a riasztás elveszhet. Azonnal él.',
              'Csak akkor nem vész el, ha a Telegram-tartalék be van kapcsolva, és kiviszi.',
              'Ami éppen a Gromzóra vár, az sem megy ki, amíg vissza nem kapcsolod.',
            ]),
        'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel vagy a dashboard Beállítások oldalán.',
      ]
    : [
        spec.to === 'on' ? 'Your alerts go to Gromzo first'
          : wasFirst ? (on ? 'Your alerts go to Slack first again, Gromzo is the fallback' : 'Turn off the Gromzo route of your alerts')
            : on ? 'Turn on the Gromzo fallback of your alerts' : 'Turn off the Gromzo fallback of your alerts',
        `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
        ...(spec.to === 'on'
          ? [
              'If you approve: you get your alerts in Gromzo, they do not go to Slack. In effect at once.',
              'While Gromzo is down, an alert waits and you get it when Gromzo is back. It goes to Slack or Telegram only when the waiting line is full or the main agent has no Gromzo channel.',
              'What you risk: while Gromzo is down, you do not know about your alerts.',
            ]
          : on
          ? [
              'If you approve: when Slack does not deliver an alert of yours, you get it in Gromzo. In effect at once.',
              'Slack ' + (wasFirst ? 'is first again' : 'stays first') + '. If the Telegram fallback is on, Gromzo comes only after it.',
              "What you risk: the main agent passes the alert on to Gromzo. While its Gromzo channel is down, the alert waits and arrives late. If our system restarts in the meantime, a waiting alert may be lost.",
            ]
          : [
              ...(wasFirst ? ['Your alerts go to Slack again.'] : []),
              'If you approve: when Slack does not deliver an alert of yours, you do not get it in Gromzo either, and the alert may be lost. In effect at once.',
              'It is not lost only if the Telegram fallback is on and delivers it.',
              'What is waiting for Gromzo right now does not go out either, until you turn this on again.',
            ]),
        'To undo: any time, with another request like this in Gromzo or on the Settings page of the dashboard.',
      ]
  return [
    ...lines,
    `${hu ? 'Beállítás' : 'Setting'}: ${spec.key} (${spec.from} -> ${spec.to})`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The owner's text for DRIVE_WORK_WITHOUT_ASKING. What it promises is internal_pass (scripts/hooks/calendar-invite-gate.py)
 *  and the ban on uploads from secret places (scripts/hooks/db-write-gate.mjs), which this setting does not touch. */
function renderDriveWorkChange(spec: DriveWorkChangeSpec, hash: string, hu: boolean): string {
  const on = spec.to === 'on'
  const inside = spec.to === 'subfolders'
  const lines = hu
    ? [
        inside ? 'Az ügynökök fájlonkénti kérdés nélkül dolgozhatnak a Drive-od engedett mappáiban és azok almappáiban'
          : on ? 'Az ügynökök fájlonkénti kérdés nélkül dolgozhatnak a Drive-od engedett mappáiban' : 'Az ügynökök újra kérdezzenek minden Drive-feltöltés előtt',
        `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
        ...(inside
          ? [
              'Ha jóváhagyod: minden ügynök kérdés nélkül tehet új fájlt, tölthet fel a gépről, és áthelyezhet, másolhat vagy átalakíthat meglévő fájlt, ha a cél a munkamappád, egy általad engedett mappa, vagy ezek bármelyik almappája. Azonnal él. Minden ilyen lépésről sor kerül a tett-naplóba.',
              'Eddig az almappák más mappának számítottak, ez a szabály ezzel megszűnik. A listáról később levett mappára is igaz: ha egy engedett mappa alatt van, oda továbbra is kérdés nélkül mehet fájl.',
              'Az almappát a szerver minden alkalommal a Google-nál nézi meg, a Drive-eszközök belépésével, csak olvasva. Ha az almappát nem pontosan azok érik el, akik a fölötte lévő engedett mappát, vagy ezt nem tudja megnézni, megkérdezünk.',
              'Továbbra is megkérdezünk: megosztás, nyilvános link, valaki megemlítése, másik Google-fiók, meglévő fájl felülírása feltöltéssel, lomtárba tétel, és minden más mappa.',
              'Jelszavak és kulcsok ismert helyeiről ezután sem lehet feltölteni.',
              'Mit kockáztatsz: ha a munkamappádat vagy egy engedett mappát mással is megosztottál, ő az almappákba kerülő fájlokat is látja. Egy tévesen feltöltött vagy áthelyezett fájlról csak utólag értesülsz.',
            ]
          : on
          ? [
              ...(spec.from === 'subfolders' ? ['Az almappákra eddig adott engedélyed ezzel megszűnik: ott újra megkérdezünk.'] : []),
              'Ha jóváhagyod: minden ügynök kérdés nélkül feltölthet fájlt a gépről, és áthelyezhet, másolhat vagy átalakíthat meglévő fájlt, ha a cél a munkamappád vagy egy általad engedett mappa. Azonnal él. Minden ilyen lépésről sor kerül a tett-naplóba.',
              'Továbbra is megkérdezünk: megosztás, nyilvános link, valaki megemlítése, másik Google-fiók, meglévő fájl felülírása feltöltéssel, lomtárba tétel, és minden más mappa. Az almappák is más mappának számítanak.',
              'Jelszavak és kulcsok ismert helyeiről ezután sem lehet feltölteni.',
              'Mit kockáztatsz: ha a munkamappádat vagy egy engedett mappát mással is megosztottál, ő is látja, ami belekerül. Egy tévesen feltöltött vagy áthelyezett fájlról csak utólag értesülsz.',
            ]
          : [
              'Ha jóváhagyod: helyi fájl feltöltése és meglévő fájl áthelyezése, másolása vagy átalakítása előtt újra megkérdezünk, minden alkalommal. Azonnal él.',
              'Ha a belső lépések jóváhagyása (INTERNAL_APPROVALS) naplózásra van állítva, az ettől független, és ezeket továbbra is átengedi.',
            ]),
        'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel vagy a dashboard Beállítások oldalán.',
      ]
    : [
        inside ? 'Agents may work in the allowed folders of your Drive, and in their subfolders, without asking per file'
          : on ? 'Agents may work in the allowed folders of your Drive without asking per file' : 'Agents ask again before every Drive upload',
        `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
        ...(inside
          ? [
              'If you approve: any agent may add a new file, upload one from the machine, and move, copy or convert an existing file, without asking, when the target is your work folder, a folder you allowed, or any subfolder of these. In effect at once. Every such step goes into the action log.',
              'Until now subfolders counted as other folders; that rule ends with this. It holds for a folder you take off the list later too: while it is inside an allowed folder, files still go there without asking.',
              'The server looks at the subfolder at Google every time, with the login of the Drive tools, reading only. If the people who can open the subfolder are not exactly the ones who can open the allowed folder above it, or the server cannot tell, we ask.',
              'We still ask before: a share, a public link, mentioning somebody, another Google account, an upload over an existing file, moving to the trash, and any other folder.',
              'Uploads from the known places of passwords and keys stay banned.',
              'What you risk: if you share your work folder or an allowed folder with somebody, they see the files that go into its subfolders too. You learn of a file uploaded or moved by mistake only afterwards.',
            ]
          : on
          ? [
              ...(spec.from === 'subfolders' ? ['Your permission for the subfolders ends with this: we ask there again.'] : []),
              'If you approve: any agent may upload a file from the machine, and move, copy or convert an existing file, without asking, when the target is your work folder or a folder you allowed. In effect at once. Every such step goes into the action log.',
              'We still ask before: a share, a public link, mentioning somebody, another Google account, an upload over an existing file, moving to the trash, and any other folder. Subfolders count as other folders too.',
              'Uploads from the known places of passwords and keys stay banned.',
              'What you risk: if you share your work folder or an allowed folder with somebody, they see what goes into it too. You learn of a file uploaded or moved by mistake only afterwards.',
            ]
          : [
              'If you approve: we ask again, every time, before uploading a local file and before moving, copying or converting an existing one. In effect at once.',
              'If the approval of internal steps (INTERNAL_APPROVALS) is set to log, that is separate and still lets these through.',
            ]),
        'To undo: any time, with another request like this in Gromzo or on the Settings page of the dashboard.',
      ]
  return [
    ...lines,
    `${hu ? 'Beállítás' : 'Setting'}: ${spec.key} (${spec.from} -> ${spec.to})`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

const DELIVERY_NAMES: Record<string, string> = { telegram: 'Telegram', slack: 'Slack', discord: 'Discord', googlechat: 'Google Chat', teams: 'Teams' }
/** A SCHEDULED_DELIVERY_CHANNEL value in the owner's words. */
function deliveryPlace(value: string, hu: boolean): string {
  if (value === '') return hu ? 'a fő ügynök saját csatornája' : "the main agent's own channel"
  if (value === GROMZO_OWNER_DELIVERY) return hu ? 'Gromzo, a fő ügynökkel közös beszélgetésed' : 'Gromzo, your chat with the main agent'
  const i = value.indexOf(':')
  return `${DELIVERY_NAMES[value.slice(0, i)] ?? value.slice(0, i)} (${value.slice(i + 1)})`
}

/** The owner's text for the main agent's scheduled results moved to Gromzo or back. What moves is scheduledTaskPrompt, what
 *  happens when Gromzo fails is deliveryFallbackClause (both schedule-runner.ts). */
function renderScheduledDeliveryChange(spec: ScheduledDeliveryChangeSpec, hash: string, hu: boolean): string {
  const there = spec.op === 'gromzo'
  const lines = hu
    ? [
        there ? 'Az ütemezett feladatok eredménye költözzön a Gromzóba' : 'Az ütemezett feladatok eredménye költözzön vissza a Gromzóból',
        `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`,
        `Most ide megy: ${deliveryPlace(spec.from, hu)}`,
        `Ha jóváhagyod, ide megy: ${deliveryPlace(spec.to, hu)}`,
        'Csak a fő ügynök feladataira hat, mindegyikre a következő futásától.',
        ...(there
          ? [
              `A kérés beadásakor ${spec.moves} feladat költözik, ${spec.stays} marad a régi helyén, mert a szövege vagy a saját beállítása mást ad meg.`,
              ...(spec.lost > 0 ? [`Figyelem: ${spec.lost} feladatnak nem lesz címe, az eredménye nem jut el hozzád, amíg a beállítását nem javítjuk.`] : []),
              'Mit kockáztatsz: ha a fő ügynök Gromzo-csatornája éppen nem él, az eredmény a tartalék úton megy, későn érkezhet, vagy csak a naplóba kerül.',
            ]
          : [
              `A kérés beadásakor ${spec.moves} feladat költözik vissza.`,
              'Mit kockáztatsz: ha a régi hely már nem működik, az eredmény csak a tartalék úton jut el hozzád, vagy csak a naplóba kerül.',
            ]),
        'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel vagy a dashboard Beállítások oldalán.',
      ]
    : [
        there ? 'Move the results of the scheduled tasks to Gromzo' : 'Move the results of the scheduled tasks back from Gromzo',
        `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
        `Now they go to: ${deliveryPlace(spec.from, hu)}`,
        `If you approve, they go to: ${deliveryPlace(spec.to, hu)}`,
        "Only the main agent's tasks are affected, each from its next run.",
        ...(there
          ? [
              `Counted when this was filed: ${spec.moves} tasks move, ${spec.stays} stay where they are, because their text or their own setting names another place.`,
              ...(spec.lost > 0 ? [`Note: ${spec.lost} tasks will have no address, and their results do not reach you until we fix their setting.`] : []),
              "What you risk: while the main agent's Gromzo channel is down, a result takes the fallback route, may arrive late, or ends up only in the log.",
            ]
          : [
              `Counted when this was filed: ${spec.moves} tasks move back.`,
              'What you risk: if the old place no longer works, a result reaches you only by the fallback route, or ends up only in the log.',
            ]),
        'To undo: any time, with another request like this in Gromzo or on the Settings page of the dashboard.',
      ]
  return [...lines, `${hu ? 'Beállítás' : 'Setting'}: ${spec.key}`, `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`].join('\n')
}

/** The owner's text. The requester is self-declared on the shared token, and the card says so. */
export function renderSettingChange(spec: SettingChangeSpec, hash: string, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  if (spec.key === PROGRAM_LOGIN_KEY) return renderWebLoginChange(spec, hash, hu)
  if (spec.key === VAULT_READERS_KEY) return renderVaultReaders(spec, hash, hu)
  if (spec.key === MEMORY_ISOLATION_KEY) return renderMemoryIsolation(spec, hash, hu)
  if (spec.key === AGENT_TOKENS_KEY) return renderAgentTokensChange(spec, hash, hu)
  if (spec.key === NOTIFY_GROMZO_KEY) return renderNotifyGromzoChange(spec, hash, hu)
  if (spec.key === DRIVE_WORK_KEY) return renderDriveWorkChange(spec, hash, hu)
  if (spec.key === SCHEDULED_DELIVERY_KEY) return renderScheduledDeliveryChange(spec, hash, hu)
  const clear = spec.to === ''
  return [
    clear
      ? (hu ? `A munkamappa-beállítás törlése (Google Drive, ${spec.key})` : `Clear the work folder setting (Google Drive, ${spec.key})`)
      : (hu ? `Új munkamappa beállítása (Google Drive, ${spec.key})` : `Set a new work folder (Google Drive, ${spec.key})`),
    hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
    ...(clear ? [] : folderLines(hu ? 'Új mappa' : 'New folder', spec.to, hu)),
    ...folderLines(hu ? 'Mostani mappa' : 'Current folder', spec.from, hu),
    clear
      ? (hu
          ? 'Ha jóváhagyod: a mostani mappába is csak külön jóváhagyással kerül új fájl, és az új és az újrainduló ügynökök nem kapnak munkamappát.'
          : 'If you approve: a new file goes into the current folder only with a separate approval too, and new and restarting agents get no work folder.')
      : (hu
          ? 'Ha jóváhagyod: az ügynökök ebbe a mappába külön kérdés nélkül hozhatnak létre új fájlt, és aki a mappát látja, ezeket a fájlokat is látni fogja. Az új és az újrainduló ügynökök ezt a mappát kapják meg az eredményeik helyéül.'
          : 'If you approve: agents may create new files in this folder without asking again, and anyone who can see the folder will see these files too. New and restarting agents get this folder as the place for their results.'),
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The stored spec of a setting_change approval, only while it still hashes to the approval's content hash and its
 *  content passes settingChangeSpecProblem. */
export function verifiedSettingChange(approval: Approval): SettingChangeSpec | null {
  if (approval.category !== SETTING_CHANGE_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM setting_change_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || sha256(row.spec_json) !== approval.content_hash) return null
  let spec: unknown
  try { spec = JSON.parse(row.spec_json) } catch { return null }
  return settingChangeSpecProblem(spec) === null ? spec as SettingChangeSpec : null
}
