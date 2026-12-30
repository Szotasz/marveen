// UNSAVEDALL1229: emptying the target session of a schedule and saving it changed nothing: the editor left an empty value
// out of the request, so the task kept typing into the old session while the editor said "updated". It is sent when it
// changed, as the pre-check and the command are; an unchanged one is not (it is an owner field, OWNEREXEC1109).
// The shipped functions run here against fake fields; the server's side of '' is changedScheduleOwnerFields.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { changedScheduleOwnerFields } from '../web/routes/schedules.js'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
function fn(name: string): string {
  const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(APP)
  return m ? APP.slice(m.index + 1, APP.indexOf('\n}\n', m.index) + 2) : ''
}

async function edit(stored: string | undefined, typed: string | null, isNew = false) {
  const els: Record<string, any> = {}
  const el = (id: string) => (els[id] ??= { value: '', defaultValue: '', style: {}, focus() {}, querySelector: () => null })
  const btn = { disabled: false, querySelector: () => ({}) }
  const sent: { url: string; body: Record<string, unknown> }[] = []
  const api = new Function(
    'document', 'scheduleFrequency', 'customScheduleGroup', 'scheduleTimeGroup', 'saveScheduleBtn', 'scheduleModalOverlay', 'CSS',
    'loadScheduleAgents', 'parseCronToForm', 'getScheduleCron', 'openModal', 'closeModal', 'loadSchedules', 'showToast', 't', 'fetch',
    `let expandAnswers = []\n${['resetScheduleForm', 'openEditSchedule', 'saveScheduleFromModal'].map(fn).join('\n')}\nreturn { resetScheduleForm, openEditSchedule, saveScheduleFromModal }`,
  )({ getElementById: el }, el('scheduleFrequency'), {}, {}, btn, {}, { escape: (s: string) => s },
    async () => {}, () => {}, () => '0 9 * * *', () => {}, () => {}, () => {}, () => {}, (k: string) => k,
    async (url: string, init: { body: string }) => { sent.push({ url, body: JSON.parse(init.body) }); return { ok: true } })
  // The form showed another task with a target before: nothing of it may stay.
  api.openEditSchedule({ name: 'other', prompt: 'p', type: 'task', agent: 'a', schedule: '0 9 * * *', targetSession: 'agent-before' })
  await new Promise((r) => setTimeout(r, 0))
  if (isNew) { api.resetScheduleForm(); el('scheduleName').value = 'uj'; el('schedulePrompt').value = 'p' }
  else api.openEditSchedule({ name: 'x', prompt: 'p', type: 'task', agent: 'a', schedule: '0 9 * * *', targetSession: stored })
  await new Promise((r) => setTimeout(r, 0))
  if (isNew) expect(el('scheduleTargetSession').value).toBe('')
  if (typed !== null) el('scheduleTargetSession').value = typed
  await api.saveScheduleFromModal()
  expect(sent).toHaveLength(1)
  return sent[0]!.body
}

describe('the target session of a schedule', () => {
  it('emptied: the request clears it, and the server sees an owner change', async () => {
    const body = await edit('agent-old', '  ')
    expect(body.targetSession).toBe('')
    expect(changedScheduleOwnerFields(body, { type: 'task', targetSession: 'agent-old' } as never)).toEqual(['targetSession'])
  })
  it('changed: sent trimmed', async () => {
    expect((await edit('agent-old', ' agent-new ')).targetSession).toBe('agent-new')
    expect((await edit(undefined, 'agent-new')).targetSession).toBe('agent-new')
  })
  it('unchanged, or never set: not in the request', async () => {
    expect(await edit('agent-old', null)).not.toHaveProperty('targetSession')
    expect(await edit(undefined, null)).not.toHaveProperty('targetSession')
  })
  it('a new schedule sends it only when it is filled in', async () => {
    expect(await edit(undefined, null, true)).not.toHaveProperty('targetSession')
    expect((await edit(undefined, 'agent-new', true)).targetSession).toBe('agent-new')
  })
})
