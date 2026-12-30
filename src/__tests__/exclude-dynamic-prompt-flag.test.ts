// PREFIXCACHE1213: the opt-in marker adds --exclude-dynamic-system-prompt-sections to the dashboard launch, nothing else does.
import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'excl-dyn-'))
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: tmpRoot }))

const { excludeDynamicPromptFlag } = await import('../web/agent-process.js')

describe('excludeDynamicPromptFlag', () => {
  it('is empty without the marker and the flag with it', () => {
    mkdirSync(join(tmpRoot, 'agents', 'a'), { recursive: true })
    mkdirSync(join(tmpRoot, 'agents', 'b'), { recursive: true })
    writeFileSync(join(tmpRoot, 'agents', 'b', '.exclude-dynamic-prompt'), '')
    expect(excludeDynamicPromptFlag('a')).toBe('')
    expect(excludeDynamicPromptFlag('b')).toBe('--exclude-dynamic-system-prompt-sections ')
    expect(excludeDynamicPromptFlag('no-such-agent')).toBe('')
  })

  it('the launch line places it between the permission flag and --model', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')
    expect(src).toContain('${skipFlag}${excludeDynamicPromptFlag(name)}--model ${shSingleQuote(model)}')
  })
})
