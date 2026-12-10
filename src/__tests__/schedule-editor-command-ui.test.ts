// The schedule editor must not turn a 'command' task into a 'task' on save, and it edits the command field.
// command and type are owner fields (OWNEREXEC1109): the editor sends command only when changed, so a plain edit of
// a command task needs no owner session. web/app.js has no browser harness here, so this pins the wiring.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p: string) => readFileSync(join(root, p), 'utf-8')
const app = read('web/app.js')
const between = (from: string, to: string) => {
  const a = app.indexOf(from)
  const b = app.indexOf(to, a)
  expect(a, from).toBeGreaterThan(-1)
  expect(b, to).toBeGreaterThan(a)
  return app.slice(a, b)
}

describe('schedule editor: command tasks', () => {
  it('the modal has a command option (not pickable) and a command input in a hidden group', () => {
    const html = read('web/index.html')
    expect(html).toContain('<option value="command" data-i18n="tasks.modal.type_command" disabled hidden>')
    const group = html.slice(html.indexOf('<div id="scheduleCommandGroup" hidden>'), html.indexOf('</div>', html.indexOf('id="scheduleCommandGroup"')))
    expect(group).toContain('id="scheduleCommand"')
  })

  it('edit keeps the command type, locks the select and fills the command; reset clears and hides', () => {
    const edit = between('function openEditSchedule(task)', '// Save schedule (create or update)')
    expect(edit).toContain("typeEl.value = ['heartbeat', 'command'].includes(task.type) ? task.type : 'task'")
    expect(edit).toContain('typeEl.disabled = true')
    expect(edit).toContain("commandEl.value = commandEl.defaultValue = typeof task.command === 'string' ? task.command : ''")
    expect(edit).toContain("document.getElementById('scheduleCommandGroup').hidden = false")
    const reset = between('function resetScheduleForm()', 'function getScheduleCron()')
    expect(reset).toContain("commandEl.value = commandEl.defaultValue = ''")
    expect(reset).toContain("document.getElementById('scheduleCommandGroup').hidden = true")
    expect(reset).toContain("document.getElementById('scheduleType').disabled = false")
  })

  it('save sends the command only when it changed, and refuses an empty one for a command task', () => {
    const save = between("saveScheduleBtn.addEventListener('click'", 'closeModal(scheduleModalOverlay)')
    expect(save).toContain("if (type === 'command' && !commandEl.value.trim()) { commandEl.focus(); return }")
    const line = save.split('\n').find((l) => l.includes('advanced.command ='))!
    const run = (value: string, defaultValue: string) => {
      const advanced: Record<string, unknown> = {}
      new Function('commandEl', 'advanced', line)({ value, defaultValue }, advanced)
      return advanced
    }
    expect(run(' node x.mjs\n', ' node x.mjs\n')).toEqual({})
    expect(run('node x.mjs', ' node x.mjs ')).toEqual({})
    expect(run('node y.mjs', 'node x.mjs')).toEqual({ command: 'node y.mjs' })
  })

  it('both languages carry the new keys', () => {
    for (const f of ['web/lang/en.js', 'web/lang/hu.js']) {
      const s = read(f)
      expect(s, f).toContain("'tasks.modal.type_command'")
      expect(s, f).toContain("'schedules.modal.command_ph'")
    }
  })
})
