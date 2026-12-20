import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

// MODELSUGGESTOWNTEXT1219: the analysis counted its keywords over the whole CLAUDE.md. The rules Marveen copies into every
// agent contain "dönt" and "komplex", two Opus signs, so an agent with nothing to do was advised to move to Opus too.

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-own-text-'))
process.env.CLAUDECLAW_ENV_DIR = tmpRoot
const captured = { prompt: '' }
vi.mock('../agent.js', () => ({ runAgent: async (prompt: string) => { captured.prompt = prompt; return { text: '# Generated\n' } } }))

const { agentOwnText } = await import('../web/agent-own-text.js')
const { suggestForAgent } = await import('../web/model-suggest.js')
const scaffold = await import('../web/agent-scaffold.js')
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

/** What a new agent's CLAUDE.md gets word for word: the part of the creation prompt after "copy them exactly". */
async function copiedSections(lang: 'hu' | 'en'): Promise<string> {
  writeFileSync(join(tmpRoot, '.env'), `AGENT_TEXT_LANG=${lang}\n`)
  await scaffold.generateClaudeMd('probe', 'x', 'claude-sonnet-5')
  const from = captured.prompt.indexOf('\n## ', captured.prompt.indexOf('MUST include the following sections'))
  return captured.prompt.slice(from, captured.prompt.lastIndexOf('Output ONLY the markdown content'))
}

describe('agentOwnText', () => {
  for (const lang of ['hu', 'en'] as const) {
    it(`drops every section the ${lang} template copies into an agent, and keeps the agent's own`, async () => {
      const copied = await copiedSections(lang)
      expect(copied.match(/^## /gm)!.length).toBeGreaterThan(6)
      const own = '# anna\n\nSzámlákat rendez.\n\n## Szerep\n\n- Könyvelés'
      expect(agentOwnText(`${own}\n${copied}`).trim()).toBe(own)
    })
  }

  it('drops the generated blocks but keeps the soul copied between its own markers', () => {
    const md = [
      '## Szerep', 'sajat', '<!-- BEGIN GENERATED: evidence-rule (auto-generated, do not edit by hand) -->', '## Tények', 'kozos',
      '<!-- END GENERATED: evidence-rule -->', '<!-- BEGIN GENERATED: soul (copied from SOUL.md on every start, edit SOUL.md instead) -->',
      'lelek', '<!-- END GENERATED: soul -->',
    ].join('\n')
    const own = agentOwnText(md)
    expect(own).toContain('sajat')
    expect(own).toContain('lelek')
    expect(own).not.toContain('kozos')
  })

  it('a section the agent wrote after the shared ones is kept, and a heading inside a code fence ends nothing', () => {
    const md = '## Időkezelés\nkozos\n```\n## minta\nkozos2\n```\nkozos3\n\n## Saját\nsajat'
    expect(agentOwnText(md).trim()).toBe('## Saját\nsajat')
  })

  it('a begin marker without its end drops nothing', () => {
    const md = '## Szerep\n<!-- BEGIN GENERATED: evidence-rule (x) -->\nsajat'
    expect(agentOwnText(md)).toBe(md)
  })

  it('a marker line that is not closed is no marker, neither the begin nor the end', () => {
    const begin = '<!-- BEGIN GENERATED: a (x)'
    const end = '<!-- END GENERATED: a'
    for (const md of [`${begin}\nsajat\n${end} -->`, `${begin} -->\nsajat\n${end}`]) expect(agentOwnText(md)).toBe(md)
  })

  it('a block ends at the first end marker with its own name, and an end marker before it does not count', () => {
    const end = (id: string) => `<!-- END GENERATED: ${id} -->`
    const md = [
      end('a'), 'sajat1', '<!-- BEGIN GENERATED: a (x) -->', 'kozos', end('b'), 'kozos2', end('a'), 'sajat2',
      end('b'), '<!-- BEGIN GENERATED: b (x) -->', 'sajat3',
    ].join('\n')
    const own = agentOwnText(md)
    for (const kept of ['sajat1', 'sajat2', 'sajat3']) expect(own).toContain(kept)
    expect(own).not.toContain('kozos')
  })

  // The route runs this on the dashboard's event loop. CPU time, not wall clock, so a loaded machine does not fail it;
  // a pattern over the whole file took seconds on both inputs, the line walk takes milliseconds.
  describe('stays linear on broken markers', () => {
    const cpuMs = (fn: () => void) => {
      const from = process.cpuUsage()
      fn()
      const used = process.cpuUsage(from)
      return (used.user + used.system) / 1000
    }

    it('one very long marker line that is never closed', () => {
      const md = `<!-- BEGIN GENERATED: ${'a'.repeat(80_000)}\nsajat`
      let own = ''
      expect(cpuMs(() => { own = agentOwnText(md) })).toBeLessThan(1000)
      expect(own).toBe(md)
    })

    it('many begin markers without an end', () => {
      const md = '<!-- BEGIN GENERATED: x (auto-generated) -->\n'.repeat(40_000) + 'sajat'
      let own = ''
      expect(cpuMs(() => { own = agentOwnText(md) })).toBeLessThan(1000)
      expect(own).toBe(md)
    })
  })
})

describe('the suggestion reads only the agent\'s own text', () => {
  it('an agent with a plain role and the shared rules is a Sonnet agent, not an Opus one', async () => {
    const md = `# ujj\n\nNem csinál semmit, teszt ügynök. Felesleges bevezető nélkül válaszol.\n${await copiedSections('hu')}`
    const r = suggestForAgent('ujj', 'claude-opus-5', agentOwnText(md))
    expect(r.suggestedModel).toContain('sonnet')
    expect(r.reason).toContain('0 opus-jelző, 0 haiku-jelző')
  })

  it('an agent whose own role is complex work still gets the top tier', async () => {
    const md = `# arch\n\nIT architekt, elosztott rendszereket koordinál, csapatvezető.\n${await copiedSections('hu')}`
    expect(suggestForAgent('arch', 'claude-sonnet-5', agentOwnText(md)).suggestedModel).toContain('opus')
  })

  it('"bevezető" is not a leader, "csapatvezető" is', () => {
    const hits = (text: string) => /\((\d+) opus-jelző/.exec(suggestForAgent('a', 'x', text).reason)![1]
    expect(hits('Felesleges bevezető nélkül.')).toBe('0')
    expect(hits('Csapatvezető.')).toBe('1')
    expect(hits('Vezető ügynök.')).toBe('1')
  })

  it('the route classifies the own text of the CLAUDE.md', () => {
    const route = readFileSync(new URL('../web/routes/agents.ts', import.meta.url), 'utf-8')
    const body = route.slice(route.indexOf("path === '/api/agents/model-suggest'"), route.indexOf("path === '/api/agents' && method === 'POST'"))
    expect(body).toContain("const claudeMd = agentOwnText(readFileOr(join(dir, 'CLAUDE.md'), ''))")
  })
})
