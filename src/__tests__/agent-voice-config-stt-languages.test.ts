// voice.sttLanguages through the real agent-config fs layer, and the argv the
// dashboard hands the whisper toolkit. An agent that speaks Slovak AND
// Hungarian (measured 2026-11-19: a Slovak voice note transcribed under the
// fixed 'hu' setting came out as "szom túl, a spolupracóval") needs its own
// language list; an invalid list must read as unset, never as a guess.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENTS_BASE_DIR,
  normalizeSttLanguages,
  readAgentVoiceConfig,
  writeAgentVoiceConfig,
} from '../web/agent-config.js'
import { sttArgv } from '../web/routes/voice.js'

const NAME = `voice-stt-lang-test-${process.pid}`
const DIR = join(AGENTS_BASE_DIR, NAME)
const CFG = join(DIR, 'agent-config.json')
const put = (voice: unknown) => writeFileSync(CFG, JSON.stringify({ model: 'x', voice }))
const onDisk = () => JSON.parse(readFileSync(CFG, 'utf8')).voice

beforeAll(() => mkdirSync(DIR, { recursive: true }))
afterAll(() => rmSync(DIR, { recursive: true, force: true }))

describe('normalizeSttLanguages', () => {
  it('accepts distinct lowercase 2-3 letter codes', () => {
    expect(normalizeSttLanguages(['hu', 'sk'])).toEqual(['hu', 'sk'])
    expect(normalizeSttLanguages(['yue'])).toEqual(['yue'])
  })
  it('rejects everything else', () => {
    for (const bad of [[], ['HU'], ['hu', 'hu'], ['h'], ['hu,sk'], ['../x'], [1], 'hu', null, ['a', 'b', 'c', 'd', 'e', 'f'].map(c => c + c)]) {
      expect(normalizeSttLanguages(bad)).toBeNull()
    }
  })
})

describe('agent voice config: sttLanguages', () => {
  it('is absent when the config does not set it', () => {
    put({ responseMode: 'text' })
    expect(readAgentVoiceConfig(NAME).sttLanguages).toBeUndefined()
  })

  it('reads a valid list as given', () => {
    put({ responseMode: 'text', sttLanguages: ['hu', 'sk'] })
    expect(readAgentVoiceConfig(NAME).sttLanguages).toEqual(['hu', 'sk'])
  })

  it('treats an invalid list as unset', () => {
    put({ responseMode: 'text', sttLanguages: 'hu,sk' })
    expect(readAgentVoiceConfig(NAME).sttLanguages).toBeUndefined()
  })

  it('survives a write that only changes another field', () => {
    put({ responseMode: 'text', sttLanguages: ['hu', 'sk'] })
    writeAgentVoiceConfig(NAME, { responseMode: 'auto' })
    expect(onDisk()).toMatchObject({ responseMode: 'auto', sttLanguages: ['hu', 'sk'] })
  })

  it('is not invented by a write on a config that never had it', () => {
    put({ responseMode: 'text' })
    writeAgentVoiceConfig(NAME, { responseMode: 'voice' })
    expect('sttLanguages' in onDisk()).toBe(false)
  })

  it('rejects an invalid list on write', () => {
    put({ responseMode: 'text' })
    expect(() => writeAgentVoiceConfig(NAME, { sttLanguages: ['Hungarian'] })).toThrow(/sttLanguages/)
  })
})

describe('sttArgv', () => {
  it('adds no language argument when none is configured (toolkit default)', () => {
    expect(sttArgv('FID', '/s').slice(1)).toEqual(['transcribe', 'FID', '/s'])
    expect(sttArgv('FID', '/s', []).slice(1)).toEqual(['transcribe', 'FID', '/s'])
  })
  it('passes the list as one comma-joined argument', () => {
    expect(sttArgv('FID', '/s', ['hu', 'sk']).slice(1)).toEqual(['transcribe', 'FID', '/s', 'hu,sk'])
  })
})
