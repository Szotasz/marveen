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
    hu: 'A kód csak Slack DM-be vagy privát Telegram-chatbe mehet, és itt most egyik sem használható.',
    en: 'The code can only go to a Slack DM or a private Telegram chat, and neither can be used here right now.',
  },
}

const FIX: Record<Lang, string> = {
  hu: 'Elfelejtett jelszónál most csak egy parancs segít. Azon a gépen futtasd, amelyiken a Marveen fut, a Marveen mappájában: npm run dashboard-user -- reset-password <felhasználónév> (docs/dashboard-auth-recovery.md). Ha kódot is szeretnél kapni, állíts be Slack DM-et, vagy a Beállításokban az OWNER_ALERT_CHAT_ID legyen a saját Telegram-chated pozitív száma.',
  en: 'Right now, only a command can reset a forgotten password. Run it on the machine Marveen runs on, in the Marveen folder: npm run dashboard-user -- reset-password <username> (docs/dashboard-auth-recovery.md). If you also want to be able to get a code, set up a Slack DM, or in Settings set OWNER_ALERT_CHAT_ID to the positive number of your own Telegram chat.',
}

const CODE_NOT_SENT: Record<Lang, string> = {
  hu: 'A visszaállító kód nem küldhető el.',
  en: 'The reset code cannot be sent.',
}

const NO_WAY_BACK: Record<Lang, string> = {
  hu: 'Mentsd el ezt a jelszót egy jelszókezelőbe, mert ha elfelejted, a visszaállító kód most nem tud megérkezni.',
  en: 'Save this password in a password manager: if you forget it, a reset code cannot reach you right now.',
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
