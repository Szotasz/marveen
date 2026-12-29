import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CLAUDE_PICKER_MODELS, claudeFamilyVersion, newerClaudeModel } from '../web/claude-models.js'

// The model-upgrade hint: an agent pinned to an older Claude model is told
// which newer model of the SAME family the dashboard offers. These pin the
// id parsing (dated and [1m] ids), the "strictly newer" rule, the non-Claude
// and unknown-id cases, and the CLI gate (fail-open when unmeasured).

describe('newerClaudeModel', () => {
  it('points an older Sonnet at the newest Sonnet', () => {
    expect(newerClaudeModel('claude-sonnet-4-6', null)).toEqual({
      id: 'claude-sonnet-5-6',
      label: 'Sonnet 5.6',
      cliTooOld: false,
    })
  })

  it('recognises a dated id', () => {
    expect(newerClaudeModel('claude-haiku-4-5-20251001', null)?.id).toBe('claude-haiku-5-5')
  })

  it('points older Opus ids (with or without [1m]) at the 1M Opus 5.6', () => {
    const a = newerClaudeModel('claude-opus-4-8[1m]', null)
    const b = newerClaudeModel('claude-opus-5', null)
    expect(a?.id).toBe('claude-opus-5-6[1m]')
    expect(b?.id).toBe('claude-opus-5-6[1m]')
    expect(b?.label).toBe('Opus 5.6 (1M)')
    expect(newerClaudeModel('claude-opus-5-5[1m]', null)?.id).toBe('claude-opus-5-6[1m]')
    expect(newerClaudeModel('claude-sonnet-5-5', null)?.id).toBe('claude-sonnet-5-6')
  })

  it('points an older Fable at the newest Fable', () => {
    expect(newerClaudeModel('claude-fable-5', null)?.id).toBe('claude-fable-5-2')
  })

  it.each(['claude-sonnet-5-6', 'claude-opus-5-6[1m]', 'claude-opus-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'])(
    'gives no hint for the newest model of its family: %s',
    (id) => {
      expect(newerClaudeModel(id, null)).toBeNull()
    },
  )

  it.each(['claude-opus-6', 'deepseek-v4-pro', 'custom:x', 'inherit', '', 'opus'])(
    'gives no hint (and does not throw) for an unknown or non-Claude id: %s',
    (id) => {
      expect(newerClaudeModel(id, null)).toBeNull()
    },
  )

  it('flags a newer model the measured CLI cannot launch', () => {
    const hint = newerClaudeModel('claude-sonnet-4-6', {
      measured: true,
      installedVersion: '2.1.110',
      unsupported: [{ id: 'claude-sonnet-5-6', minCli: '9.9.9' }],
    })
    expect(hint?.cliTooOld).toBe(true)
  })

  it('fails open when the CLI version is unmeasured', () => {
    const hint = newerClaudeModel('claude-sonnet-4-6', { measured: false, installedVersion: null, unsupported: [] })
    expect(hint?.cliTooOld).toBe(false)
  })

  it('matches the unsupported list on the base id of a [1m] model', () => {
    const hint = newerClaudeModel('claude-opus-5', {
      measured: true,
      installedVersion: '2.1.110',
      unsupported: [{ id: 'claude-opus-5-6', minCli: '2.1.169' }],
    })
    expect(hint?.id).toBe('claude-opus-5-6[1m]')
    expect(hint?.cliTooOld).toBe(true)
  })
})

describe('claudeFamilyVersion', () => {
  it('parses family, major and minor (minor defaults to 0)', () => {
    expect(claudeFamilyVersion('claude-sonnet-4-6')).toEqual({ family: 'sonnet', version: [4, 6] })
    expect(claudeFamilyVersion('claude-opus-5')).toEqual({ family: 'opus', version: [5, 0] })
    expect(claudeFamilyVersion('claude-haiku-4-5-20251001')).toEqual({ family: 'haiku', version: [4, 5] })
    expect(claudeFamilyVersion('claude-opus-4-8[1m]')).toEqual({ family: 'opus', version: [4, 8] })
  })

  it('returns null for anything else', () => {
    expect(claudeFamilyVersion('gpt-5')).toBeNull()
    expect(claudeFamilyVersion('claude-mystery-1')).toBeNull()
  })
})

describe('the picker list moved out of the route', () => {
  it('keeps the same 13 Claude ids in the same order', () => {
    expect(CLAUDE_PICKER_MODELS.map(m => m.id)).toEqual([
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-opus-5-6[1m]',
      'claude-opus-5-5[1m]',
      'claude-opus-5',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-fable-5',
      'claude-opus-4-8[1m]',
      'claude-haiku-5-5',
      'claude-haiku-4-5',
    ])
  })

  it('keeps the picker labels', () => {
    expect(CLAUDE_PICKER_MODELS.find(m => m.id === 'claude-sonnet-5-6')?.label).toBe('Sonnet 5.6 (legújabb Sonnet)')
    expect(CLAUDE_PICKER_MODELS.find(m => m.id === 'claude-sonnet-5-5')?.label).toBe('Sonnet 5.5')
    expect(CLAUDE_PICKER_MODELS.find(m => m.id === 'claude-opus-5')?.minCli).toBeUndefined()
  })

  it('the route reads the shared table instead of its own literal', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'routes', 'agents.ts'), 'utf8')
    expect(src).toContain('CLAUDE_PICKER_MODELS.map(')
    expect(src).not.toContain("'Sonnet 5.6 (legújabb Sonnet)'")
  })
})
