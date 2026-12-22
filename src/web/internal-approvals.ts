// INTERNALAPPROVALS1222: the owner's INTERNAL_APPROVALS switch. 'log': a change that stays inside the server runs without
// his button and leaves an action-log row; anything else ('ask', the default) keeps today's approval. The Drive half is
// scripts/hooks/calendar-invite-gate.py (internal_pass), which reads the same override.
import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync } from 'node:fs'
import type http from 'node:http'
import { basename, join } from 'node:path'
import { recordAction } from '../action-log.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { calledFromMainSession } from './main-session-caller.js'
import { mayActAsOwner } from './routes/auth.js'
import { changedScheduleOwnerFields } from './routes/schedules.js'
import type { RouteContext } from './routes/types.js'
import type { ScheduledTask } from './scheduled-tasks-io.js'

/** A setting that cannot be read is 'ask'. */
export function internalApprovalsLogOnly(): boolean {
  try {
    return String(getEffectiveSettingValue('INTERNAL_APPROVALS')).trim().toLowerCase() === 'log'
  } catch (err) {
    logger.error({ err }, 'INTERNAL_APPROVALS cannot be read: the owner is asked')
    return false
  }
}

/** The main agent's own session while the switch is 'log': the shared token (never a sub-agent's own), proven by the
 *  calling process; the token and the X-Agent-Id name alone are no proof. */
export function mainSessionInLogMode(auth: RouteContext['auth'], req: http.IncomingMessage): boolean {
  return internalApprovalsLogOnly() && auth?.kind === 'token' && !auth.tokenAgent && calledFromMainSession(req)
}

/** The owner gate of a change that stays inside the server: the owner, or that session with its action-log row
 *  written (no row, no change). */
export function mayActInternally(auth: RouteContext['auth'], req: http.IncomingMessage, type: string, summary: string): boolean {
  if (mayActAsOwner(auth, req)) return true
  return mainSessionInLogMode(auth, req)
    && recordAction(type, `${summary} without the owner's button (INTERNAL_APPROVALS)`, {}, MAIN_AGENT_ID)
}

/** What the button-free path would delete goes to a dated folder under backups/ instead: not under store/, which is
 *  archived whole and watched file by file. A rename keeps every file's mode, and fails (nothing lost) rather than
 *  copies across filesystems. */
export function setAsideDeleted(path: string, label: string): void {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const safe = label.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80)
  const dir = join(PROJECT_ROOT, 'backups', 'deleted-without-button', `${stamp}--${safe}--${randomBytes(3).toString('hex')}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  renameSync(path, join(dir, basename(path)))
}

/** These two choose who receives a task's output: a message, so they keep the owner's button for everyone. */
const RECEIVER_FIELDS: readonly string[] = ['telegramChatId', 'channelProvider']

/** The changed fields the caller may not change itself in log mode; empty when the change may run.
 *  mainSession (calledFromMainSession, the requester's name alone is not proof): only the receiver of the output waits
 *  for the owner's button; the main agent reviews the commands and prechecks it files, the sub-agents' too.
 *  Anyone else: a command and a preCheck run inside the dashboard process, outside every tool hook
 *  (SCHEDULE_OWNER_FIELDS), so an agent free to set them could also walk around the mail, post and payment gates. A
 *  committed script is no exception: it may only start an agent's own uncommitted helper. targetSession is
 *  another agent's pane. Handing its task over (`agent`, 'all' too), or rewriting the prompt of a task that is typed into
 *  a named pane, would deliver its own words to another agent as the operator's task. Free: timeoutMs; a preCheck that
 *  times out lets the task run, so preCheckTimeoutSeconds set to 1 would switch the preCheck off. */
export function scheduleFieldsNeedingOwner(
  spec: { changes: Record<string, unknown> }, current: ScheduledTask | null, mainSession: boolean,
): string[] {
  const { changes } = spec
  const fields: string[] = changedScheduleOwnerFields(changes, current).filter((k) => k !== 'timeoutMs')
  if (mainSession) return fields.filter((k) => RECEIVER_FIELDS.includes(k))
  if ('agent' in changes && changes.agent !== current?.agent) fields.push('agent')
  if ('prompt' in changes && current?.targetSession) fields.push('prompt')
  return fields
}
