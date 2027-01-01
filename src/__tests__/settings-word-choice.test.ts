// SETTINGWORDS0101: a setting that takes one of a few words (on / off, ask / log) was a text field on the Settings page,
// so "on" had to be typed in. It is a list now, as VAULT_PROGRAM_LOGIN already was. What the server accepts is unchanged.
// The row is the shipped buildSettingRow, cut out of web/app.js, on fake elements.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { SETTINGS_REGISTRY, getSettingDefinition, validateSettingValue } from '../config-registry.js'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
function fn(name: string): string {
  const i = APP.indexOf(`\nfunction ${name}(`)
  if (i < 0) throw new Error(`${name} is not in web/app.js`)
  return APP.slice(i + 1, APP.indexOf('\n}\n', i) + 2)
}

const WORDS: Record<string, string[]> = {
  NOTIFY_GROMZO: ['off', 'fallback', 'on'],
  INTERNAL_APPROVALS: ['ask', 'log'],
  APPROVAL_SLACK_REACTIONS: ['off', 'on'],
  APPROVAL_SLACK_REPLIES: ['off', 'on'],
  AGENT_CREATE_VIA_APPROVAL: ['off', 'on'],
  DRIVE_WORK_WITHOUT_ASKING: ['off', 'on'],
  EXTRA_HOOKS_MAIN_AGENT_WRITE: ['off', 'on'],
  APPROVAL_TEAMS_CARDS: ['off', 'on'],
  APPROVAL_TELEGRAM_BOT: ['off', 'on'],
}

describe('the registry', () => {
  it.each(Object.entries(WORDS))('%s names its words', (key, words) => {
    expect(getSettingDefinition(key)?.valueSet).toEqual(words)
  })

  it('so does every other setting that takes only a few words, so a new one is not a text field again', () => {
    const few = SETTINGS_REGISTRY.filter((d) => d.type === 'string' && d.validate && d.validate('zzz') !== null
      && ['on', 'off', 'ask', 'log', 'auto', 'yes', 'no', 'true', 'false'].filter((w) => d.validate!(w) === null).length > 1)
    expect(few.map((d) => d.key).sort()).toEqual(Object.keys(WORDS).sort())
    expect(few.filter((d) => !d.valueSet?.length).map((d) => d.key)).toEqual([])
  })

  it('every word on a list can be saved, and the default, when there is one, is one of them', () => {
    for (const d of SETTINGS_REGISTRY.filter((x) => x.valueSet?.length)) {
      for (const w of d.valueSet!) expect(validateSettingValue(d, w), `${d.key}=${w}`).toEqual({ ok: true, value: w })
      if (d.default !== '') expect(d.valueSet, d.key).toContain(String(d.default))
    }
  })

  it('what the server took before the list, it still takes, and nothing more', () => {
    for (const [key, words] of Object.entries(WORDS)) {
      const def = getSettingDefinition(key)!
      const gromzo = key === 'NOTIFY_GROMZO'
      for (const w of words) expect(validateSettingValue(def, ` ${w} `).ok, `${key} spaces`).toBe(true)
      expect(validateSettingValue(def, words[0].toUpperCase()).ok, `${key} upper case`).toBe(!gromzo)
      expect(validateSettingValue(def, '').ok, `${key} empty`).toBe(gromzo)
      for (const bad of ['1', 'true', 'on off', 'zzz']) expect(validateSettingValue(def, bad).ok, `${key}=${bad}`).toBe(false)
    }
  })
})

interface El { tag: string; className: string; value: string; textContent: string; type?: string; checked?: boolean; dataset: Record<string, string>; children: El[]; on: Record<string, () => void> }

/** The editor of one row, and what it marked as changed. */
function editor(def: Record<string, unknown>) {
  const make = (tag: string): El => {
    let value = ''
    const el = {
      tag, className: '', textContent: '', dataset: {}, children: [] as El[], on: {} as Record<string, () => void>, style: {}, title: '',
      appendChild(c: El) { el.children.push(c) }, insertBefore(c: El) { el.children.push(c) },
      addEventListener(type: string, f: () => void) { el.on[type] = f },
      // As in the browser: a select holds one of its options, else nothing; it starts on the first.
      get value() { return tag === 'select' && !el.children.some((o) => o.value === value) ? '' : value },
      set value(v: string) { value = String(v) },
    }
    return el as unknown as El
  }
  const dirty = new Map<string, unknown>()
  const build = new Function('document', 't', 'settingDescription', 'settingResetPreview', 'formatSettingValue', 'settingsDirty', 'updateSettingsSaveBar', 'resetSettingToDefault',
    `${fn('settingInputValue')}\n${fn('markSettingDirty')}\n${fn('buildSettingRow')}\nreturn buildSettingRow`)(
    { createElement: make }, (k: string) => k, () => '', () => ({}), String, dirty, () => {}, () => {},
  ) as (d: unknown) => El
  const row = build({ key: 'K', type: 'string', default: 'off', source: 'default', ...def })
  const input = row.children[1].children[0]
  return { input, dirty, options: input.children.map((o) => o.value), pick: (v: string) => { input.value = v; input.on.change() } }
}

describe('the row on the Settings page', () => {
  const onOff = { valueSet: ['off', 'on'] }

  it('is a list of the words, on the one in effect; picking another marks it changed, picking it back does not', () => {
    const e = editor({ ...onOff, value: 'on' })
    expect([e.input.tag, e.options, e.input.value, e.dirty.size]).toEqual(['select', ['off', 'on'], 'on', 0])
    e.pick('off')
    expect(e.dirty.has('K')).toBe(true)
    e.pick('on')
    expect(e.dirty.size).toBe(0)
  })

  it.each([' ON ', 'On'])('%j, written into the file by hand, is shown as what it means', (value) => {
    const e = editor({ ...onOff, value })
    expect([e.options, e.input.value, e.dirty.size]).toEqual([['off', 'on'], 'on', 0])
  })

  it.each(['true', ''])('%j, which is not one of the words, is shown as it is, not as an empty list', (value) => {
    const e = editor({ ...onOff, value })
    expect([e.options, e.input.value, e.dirty.size]).toEqual([[value, 'off', 'on'], value, 0])
    e.pick('off')
    expect(e.dirty.has('K')).toBe(true)
  })

  it('a setting without words is still a text field, and a yes/no one a checkbox', () => {
    expect([editor({ value: 'x' }).input.type, editor({ type: 'boolean', value: '1' }).input.type]).toEqual(['text', 'checkbox'])
  })
})
