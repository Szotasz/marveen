// On a phone the Back button of a conversation returns to the agent list. The refresh button, or a send that finished
// after Back, loaded the thread again and that reopened it over the list.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const fn = (name: string) => {
  const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'))
  return src.slice(start, src.indexOf('\n}\n', start) + 2)
}

function page({ phone, open }: { phone: boolean; open: boolean }) {
  const layout = { open }
  const calls: string[] = []
  const deps = {
    window: { matchMedia: () => ({ matches: phone }) },
    document: {
      querySelector: () => ({ classList: { contains: () => layout.open } }),
      getElementById: (id: string) => (id === 'chatComposeText' ? { value: 'hello', focus() {} } : { disabled: false }),
    },
    chatSelectedAgent: 'rita',
    loadChatAgentList: async () => { calls.push('list') },
    loadChatThread: async (a: string) => { calls.push(`thread(${a})`) },
    resolveOwnerName: async () => 'owner',
    // Back is pressed while the message is on its way.
    fetch: async () => { if (phone) layout.open = false; return {} },
    readActionReply: async () => ({ ok: true, body: {} }),
    showToast: () => {},
    t: (k: string) => k,
  }
  const api = new Function(...Object.keys(deps),
    `${['chatThreadOnScreen', 'refreshChatPage', 'sendChatMessage'].map(fn).join('\n')}\nreturn { refreshChatPage, sendChatMessage }`,
  )(...Object.values(deps)) as { refreshChatPage: () => void; sendChatMessage: (a: string) => Promise<void> }
  return { ...api, calls }
}

describe('Messages on a phone, after Back', () => {
  it('refresh reloads only the list', () => {
    const p = page({ phone: true, open: false })
    p.refreshChatPage()
    expect(p.calls).toEqual(['list'])
  })
  it('a send that ends after Back leaves the list on the screen', async () => {
    const p = page({ phone: true, open: true })
    await p.sendChatMessage('rita')
    expect(p.calls).toEqual(['list'])
  })
  it('refresh with an open thread reloads both', () => {
    const p = page({ phone: true, open: true })
    p.refreshChatPage()
    expect(p.calls).toEqual(['list', 'thread(rita)'])
  })
  it('a wide screen reloads the thread as before', async () => {
    const p = page({ phone: false, open: false })
    p.refreshChatPage()
    await p.sendChatMessage('rita')
    expect(p.calls).toEqual(['list', 'thread(rita)', 'thread(rita)', 'list'])
  })
})
