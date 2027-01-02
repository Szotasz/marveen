// INSTLANG1230: install-linux.sh and install-macos.sh, run without install.sh, carry MARVEEN_LANG to the two other
// places the language is read from: DASHBOARD_LANG in .env (the dashboard) and .lang (start.sh, stop.sh, update.sh).
// On the real shell functions cut out of both installers, and with the real agent_text_lang_decide beside them, so the
// dashboard and the agent's files end up in one language.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEnvContent } from '../env-parse.js'

const ROOT = join(__dirname, '..', '..')
const PERSONA = join(ROOT, 'scripts', 'lib', 'persona-template.sh')

describe.each(['install-linux.sh', 'install-macos.sh'])('%s: the install language', (script) => {
  const text = readFileSync(join(ROOT, script), 'utf-8')
  const fn = (name: string) => {
    const m = text.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm'))
    expect(m, `${name}() not found`).not.toBeNull()
    return m![0]
  }
  const run = (lang: string | undefined, files: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'installer-language-'))
    try {
      mkdirSync(join(dir, 'templates', 'en'), { recursive: true })
      writeFileSync(join(dir, 'templates', 'en', 'CLAUDE.md.template'), '')
      for (const [name, body] of Object.entries({ '.env': 'BOT_NAME=Teszt\n', ...files })) writeFileSync(join(dir, name), body, { mode: 0o600 })
      const env: NodeJS.ProcessEnv = { ...process.env, INSTALL_DIR: dir, PERSONA }
      delete env.MARVEEN_LANG
      if (lang !== undefined) env.MARVEEN_LANG = lang
      const agent = execFileSync('bash', ['-c', ['set -e', fn('env_merge_key'), fn('env_set_if_absent'), fn('record_install_lang'),
        'record_install_lang', '. "$PERSONA"', 'agent_text_lang_decide "$INSTALL_DIR"'].join('\n')], { env, encoding: 'utf-8' })
      const body = readFileSync(join(dir, '.env'), 'utf-8')
      return {
        agent,
        dashboard: parseEnvContent(body).DASHBOARD_LANG,
        lines: body.split('\n').filter((l) => l.startsWith('DASHBOARD_LANG=')).length,
        lang: existsSync(join(dir, '.lang')) ? readFileSync(join(dir, '.lang'), 'utf-8') : null,
        body,
        mode: statSync(join(dir, '.env')).mode & 0o777,
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it.each(['en', 'hu'])('a first install with MARVEEN_LANG=%s: the agent, the dashboard and .lang agree', (lang) => {
    const r = run(lang)
    expect([r.agent, r.dashboard, r.lines, r.lang]).toEqual([lang, lang, 1, `${lang}\n`])
    expect(r.body).toContain('BOT_NAME=Teszt\n')
    expect(r.mode).toBe(0o600)
  })

  it.each([undefined, '', 'de', 'EN', 'en\nWEB_HOST=0.0.0.0'])('MARVEEN_LANG=%j writes nothing', (lang) => {
    const r = run(lang)
    expect([r.agent, r.dashboard, r.lang]).toEqual(['hu', undefined, null])
    expect(r.body).not.toContain('WEB_HOST')
  })

  it('what is already set stays, each on its own', () => {
    const env = run('en', { '.env': 'DASHBOARD_LANG=hu\n' })
    expect([env.dashboard, env.lines, env.lang]).toEqual(['hu', 1, 'en\n'])
    const dotLang = run('en', { '.lang': 'hu\n' })
    expect([dotLang.dashboard, dotLang.lang]).toEqual(['en', 'hu\n'])
  })

  it('an existing install keeps its language, also without any of the settings', () => {
    const r = run('en', { 'CLAUDE.md': '# Marveen\n' })
    expect([r.agent, r.dashboard, r.lang]).toEqual(['hu', undefined, null])
    expect(r.body).toBe('BOT_NAME=Teszt\n')
  })

  it('it is called once, after .env is made and before CLAUDE.md is rendered', () => {
    const calls = [...text.matchAll(/^record_install_lang$/gm)].map((m) => m.index!)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBeGreaterThan(text.indexOf('touch "$INSTALL_DIR/.env"'))
    expect(calls[0]).toBeLessThan(text.indexOf('CLAUDE.md.template decide'))
  })
})
