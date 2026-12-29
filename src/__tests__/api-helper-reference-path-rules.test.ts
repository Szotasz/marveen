import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { agentCanReadApiHelperReference } from '../web/api-helper-reference-access.js'
import { apiHelperLaunchContext } from './helpers/api-helper-launch-context.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-helper-path-rules-')))
const reference = join(root, 'docs', 'rules', 'recipe.md')
mkdirSync(join(root, 'docs', 'rules'), { recursive: true })
writeFileSync(reference, 'Complete recipe')
afterAll(() => rmSync(root, { recursive: true, force: true }))

const launch = { ...apiHelperLaunchContext(root), env: { HOME: root } }
const eligible = (settings: Record<string, unknown>, disallowedTools: string[] = []) =>
  agentCanReadApiHelperReference(reference, null, {
    ...launch, disallowedTools, policySettings: [settings],
  })

describe('reference eligibility under file-tool path restrictions', () => {
  for (const kind of ['deny', 'ask']) {
    it.each([
      'Read(recipe.md)',
      'Read(./recipe.md)',
      'Read(rules/**)',
      'Read(/docs/rules/recipe.md)',
      'Read(/recipe.md)',
      'Read(**/*.md)',
      `Read(/${reference})`,
      'Read(~/docs/rules/recipe.md)',
    ])(`keeps complete fallback for ${kind} rule %s`, rule => {
      expect(eligible({ permissions: { [kind]: [rule] } })).toBe(false)
    })
  }

  // The settings globber ignores case, and a rule that names a folder covers what is in it.
  it.each([
    ['another case, absolute', `Read(/${join(root, 'docs', 'rules', 'RECIPE.md')})`],
    ['another case of a folder, absolute', `Read(/${join(root, 'DOCS', 'rules', 'recipe.md')})`],
    ['another case, home', 'Read(~/Docs/Rules/Recipe.md)'],
    ['another case, any depth', 'Read(**/Rules/Recipe.md)'],
    ['the folder, absolute', `Read(/${join(root, 'docs')})`],
    ['the folder with a closing slash, home', 'Read(~/docs/rules/)'],
  ])('keeps complete fallback for a deny rule in %s', (_name, rule) => {
    expect(eligible({ permissions: { deny: [rule] } })).toBe(false)
  })

  it('applies the same conservative rule to command-line disallowed tools', () => {
    expect(eligible({}, ['Read(recipe.md)'])).toBe(false)
    expect(eligible({}, ['Read(rules/**)'])).toBe(false)
    expect(eligible({}, ['Read(/recipe.md)'])).toBe(false)
  })

  it('keeps clean and provably unrelated restrictions eligible', () => {
    expect(eligible({})).toBe(true)
    expect(eligible({ permissions: { deny: ['Write', 'Edit'] } })).toBe(true)
    expect(eligible({}, ['Write', 'Edit'])).toBe(true)
    expect(eligible({ permissions: { deny: [`Read(/${join(root, 'private', '**')})`] } })).toBe(true)
    expect(eligible({ permissions: { ask: ['Read(~/private/**)'] } })).toBe(true)
    // the same last name in another folder, and a folder whose name only begins the same
    expect(eligible({ permissions: { deny: ['Read(~/private/recipe.md)', 'Read(~/docs/rul)', 'Read(~/private/docs)'] } })).toBe(true)
  })

  it('does not rewrite a user settings file to make its reference readable', () => {
    mkdirSync(launch.configDir, { recursive: true })
    const settings = { permissions: { deny: ['Read(recipe.md)'] } }
    writeFileSync(join(launch.configDir, 'settings.json'), JSON.stringify(settings))
    try {
      expect(eligible({})).toBe(false)
      expect(readFileSync(join(launch.configDir, 'settings.json'), 'utf8')).toBe(JSON.stringify(settings))
    }
    finally { rmSync(join(launch.configDir, 'settings.json')) }
  })
})
