// PWRESETPATH1205 (customer case JUDITBRIDGEPW1205): the words for "the password reset code has nowhere to go": why
// (ownerPrivateRoute's reason) and what to do. Shown by the reset-code request's 409, by the 428 that asks for a
// confirmation before a password is set without a way back, and on the Security card. Never a chat id.
import type { ResetPathReason } from '../notify.js'

type Lang = 'hu' | 'en'

const WHY: Record<ResetPathReason, Record<Lang, string>> = {
  several_private_chats: {
    hu: 'A bothoz több ember is párosítva van privát chatben, és nincs megadva, melyik a gazdáé, ezért a szerver nem találgat.',
    en: 'More than one person is paired with the bot in a private chat and none is named as the owner\'s, so the server does not guess.',
  },
  no_private_chat: {
    hu: 'A bothoz nincs privát chat párosítva (csak csoport, vagy semmi).',
    en: 'No private chat is paired with the bot (only a group, or nothing).',
  },
  group_chat: {
    hu: 'A gazda chatjeként egy csoport van megadva (negatív azonosító), a kód viszont csak privát chatbe mehet.',
    en: 'A group (a negative id) is set as the owner\'s chat, and the code goes only to a private chat.',
  },
  no_channel: {
    hu: 'Nincs privát csatorna a gazdához (Slack DM vagy privát Telegram-chat).',
    en: 'There is no private channel to the owner (a Slack DM or a private Telegram chat).',
  },
}

const FIX: Record<Lang, string> = {
  hu: 'Teendő: a Beállításokban az OWNER_ALERT_CHAT_ID legyen a saját Telegram-chated pozitív száma, vagy állíts be Slack DM-et. Addig elfelejtett jelszónál csak a gépen futtatott parancs segít: npm run dashboard-user -- reset-password <felhasználónév> (docs/dashboard-auth-recovery.md).',
  en: 'To fix it: in Settings, set OWNER_ALERT_CHAT_ID to the positive number of your own Telegram chat, or set up a Slack DM. Until then a forgotten password can only be reset on the machine: npm run dashboard-user -- reset-password <username> (docs/dashboard-auth-recovery.md).',
}

const CODE_NOT_SENT: Record<Lang, string> = {
  hu: 'A visszaállító kód nem küldhető el.',
  en: 'The reset code cannot be sent.',
}

const NO_WAY_BACK: Record<Lang, string> = {
  hu: 'Ha elfelejted ezt a jelszót, a visszaállító kód nem tud megérkezni.',
  en: 'If you forget this password, a reset code cannot reach you.',
}

/** Why the code has nowhere to go, and what to do about it. */
export function resetPathProblem(reason: ResetPathReason, lang: Lang): string {
  return `${WHY[reason][lang]} ${FIX[lang]}`
}

/** The reset-code request's 409 no_private_channel. */
export function resetCodeNotSentText(reason: ResetPathReason, lang: Lang): string {
  return `${CODE_NOT_SENT[lang]} ${resetPathProblem(reason, lang)}`
}

/** The 428 no_reset_path before a password is set (the page asks for a confirmation and sends it again). */
export function noResetPathText(reason: ResetPathReason, lang: Lang): string {
  return `${NO_WAY_BACK[lang]} ${resetPathProblem(reason, lang)}`
}
