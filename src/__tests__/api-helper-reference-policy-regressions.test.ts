import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCanReadApiHelperReference } from '../web/api-helper-reference-access.js'
import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-policy-regressions-')))
const reference = join(root, 'recipe.md')
writeFileSync(reference, 'Complete recipe')
afterAll(() => rmSync(root, { recursive: true, force: true }))

const sources = ['raw policy', 'effective policy', 'user settings', 'extra settings'] as const
type Source = typeof sources[number]

function eligible(settings: Record<string, unknown> = {}, source: Source = 'effective policy') {
  const project = mkdtempSync(join(root, 'project-'))
  const launch = apiHelperLaunchContext(project)
  if (source === 'raw policy') launch.policySettings = [settings, {}] // Includes shadowed sources.
  else if (source === 'effective policy') launch.policySettings = [{}, settings]
  else {
    mkdirSync(launch.configDir, { recursive: true })
    const file = source === 'user settings' ? join(launch.configDir, 'settings.json') : join(project, 'extra.json')
    const bytes = JSON.stringify(settings)
    writeFileSync(file, bytes)
    if (source === 'extra settings') launch.extraSettingsPaths = [file]
    const result = agentCanReadApiHelperReference(reference, null, launch)
    expect(readFileSync(file, 'utf8')).toBe(bytes)
    return result
  }
  return agentCanReadApiHelperReference(reference, null, launch)
}

// Command text is fixture data only; the eligibility interface must never run hooks.
const blockingHook = (event: string, matcher: string) => ({
  hooks: { [event]: [{ matcher, hooks: [{ type: 'command', command: 'exit 2' }] }] },
})

describe('hook matcher reference access regression', () => {
  for (const source of sources) {
    for (const event of ['PreToolUse', 'PermissionRequest']) {
      it.each(['Rea', 'Read', 'Re', 'ad'])(`${source} ${event} matcher %s keeps complete fallback`, matcher => {
        expect(eligible(blockingHook(event, matcher), source)).toBe(false)
      })

      it(`${source} ${event} Bash|Write remains eligible`, () => {
        expect(eligible(blockingHook(event, 'Bash|Write'), source)).toBe(true)
      })

      it(`${source} ${event} unknown regex stays closed`, () => {
        expect(eligible(blockingHook(event, 'R.*'), source)).toBe(false)
      })
    }
  }
})

describe('settings code mode reference access regression', () => {
  for (const source of sources) {
    it.each(['1', '0'])(`${source} code mode %s keeps complete fallback`, value => {
      expect(eligible({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: value } }, source)).toBe(false)
    })
  }

  it('keeps clean local eligibility and unrelated restrictions positive', () => {
    expect(eligible()).toBe(true)
    for (const source of sources) {
      expect(eligible({
        env: { FIXTURE_ONLY: '1' },
        permissions: { deny: ['Bash', 'Write'], ask: ['Edit'] },
      }, source)).toBe(true)
    }
  })

  it('preserves the captured shell code mode guard', () => {
    const launch = apiHelperLaunchContext(root)
    for (const [value, expected] of [['1', false], ['0', true]] as const) {
      expect(agentCanReadApiHelperReference(reference, null, {
        ...launch, env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: value },
      })).toBe(expected)
    }
  })
})
