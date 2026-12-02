import { afterAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { scratchPatcher } from './helpers/scratch-patcher.js'

const patcher = scratchPatcher()
afterAll(() => patcher.remove())
const TAG = 'MARVEEN-PATCH(permapprovers-1130)'
// Our own offline model, not an excerpt of the third-party plugin. The six
// measured interface anchors are intentional; bot/MCP/filesystem are stubs.
const MODEL = String.raw`
type Access = {
  allowFrom: string[]
  groups: Record<string, unknown>
  pending: Record<string, unknown>
  mentionPatterns?: string[]
}
function readAccessFile(): Access {
  const parsed = JSON.parse(readAccess())
  return {
      allowFrom: parsed.allowFrom,
      groups: {},
      pending: {},
      mentionPatterns: parsed.mentionPatterns,
  }
}
function loadAccess(): Access { return readAccessFile() }
const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i
mcp.setNotificationHandler({}, async ({ params }) => {
    const access = loadAccess()
    pendingPermissions.set(params.request_id, params)
    for (const chat_id of access.allowFrom) {
      await bot.api.sendMessage(chat_id, params.tool_name)
    }
})
bot.on('callback_query:data', async ctx => {
  const match = /^perm:(allow|deny|more):([a-km-z]{5})$/.exec(ctx.callbackQuery.data)
  if (!match) return
  const access = loadAccess()
  const senderId = String(ctx.from.id)
  if (!access.allowFrom.includes(senderId)) {
    await ctx.answerCallbackQuery({ text: 'Not authorized.' }).catch(() => {})
    return
  }
  if (match[1] === 'more') {
    await ctx.editMessageText(pendingPermissions.get(match[2])?.description)
    return
  }
  await mcp.notification({ method: 'permission', params: { behavior: match[1], request_id: match[2] } })
})
async function handleInbound(ctx: any, text: string): Promise<void> {
  if (!loadAccess().allowFrom.includes(String(ctx.from.id))) return
  const permMatch = PERMISSION_REPLY_RE.exec(text)
  if (permMatch) {
    await mcp.notification({ method: 'permission', params: { behavior: permMatch[1].toLowerCase().startsWith('y') ? 'allow' : 'deny' } })
    await bot.api.setMessageReaction(String(ctx.from.id), 'permission-reaction')
    return
  }
  await mcp.notification({ method: 'chat', text })
}
`

type PatchResult = { text: string; statuses: Record<string, string> }
function patch(text = MODEL): PatchResult {
  const code = [
    'import importlib.util,json,sys',
    's=importlib.util.spec_from_file_location("isolated_patcher",sys.argv[1])',
    'm=importlib.util.module_from_spec(s);s.loader.exec_module(m)',
    'text,statuses=m.patch_text(json.load(sys.stdin),buttons=False,lang="en")',
    'print(json.dumps({"text":text,"statuses":{p["name"]:st for p,st in statuses}}))',
  ].join('\n')
  const result = spawnSync('python3', ['-c', code, patcher.script], { input: JSON.stringify(text), encoding: 'utf8', timeout: 30000 })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}
function harness(config: { allowFrom: string[]; permissionApprovers?: unknown }) {
  const output = patch()
  const compiled = ts.transpileModule(output.text, {
    reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  })
  expect(compiled.diagnostics).toEqual([])
  const events: any[] = [], sent: string[] = [], answers: any[] = [], details: any[] = [], reactions: any[] = []
  let callback: any, request: any
  const mcp = { setNotificationHandler: (_schema: any, fn: any) => { request = fn }, notification: async (event: any) => { events.push(event) } }
  const bot = { on: (_name: string, fn: any) => { callback = fn }, api: {
    sendMessage: async (id: string) => { sent.push(id) }, setMessageReaction: async (...args: any[]) => { reactions.push(args) },
  } }
  const api = new Function('readAccess', 'mcp', 'bot', compiled.outputText + '\nreturn {handleInbound,readAccessFile};')(
    () => JSON.stringify(config), mcp, bot,
  )
  const ctx = (id: string, action = 'allow') => ({ from: { id: Number(id) }, callbackQuery: { data: `perm:${action}:abcde` },
    answerCallbackQuery: async (value: unknown) => { answers.push(value) }, editMessageText: async (value: unknown) => { details.push(value) } })
  return { ...api, config, events, sent, answers, details, reactions,
    permission: () => events.filter(e => e.method === 'permission'),
    request: () => request({ params: { request_id: 'abcde', tool_name: 'synthetic-tool', description: 'synthetic details', input_preview: '{}' } }),
    callback: (id: string, action = 'allow') => callback(ctx(id, action)), text: (id: string, text: string) => api.handleInbound(ctx(id), text),
  }
}
const config = () => ({ allowFrom: ['101', '202'], permissionApprovers: ['101'] as unknown })

describe('permission approvers through Python-generated plugin code', () => {
  it('healthy approver can receive, inspect and answer both button and text paths', async () => {
    const h = harness(config()); await h.request(); await h.callback('101', 'more'); await h.callback('101'); await h.text('101', 'yes abcde')
    expect(h.sent).toEqual(['101']); expect(h.details).toEqual(['synthetic details'])
    expect(h.permission()).toHaveLength(2); expect(h.permission().every((e: { params: { behavior: string } }) => e.params.behavior === 'allow')).toBe(true)
    expect(h.reactions).toHaveLength(1)
  })
  it.each(['allow', 'deny', 'more'])('paired nonapprover cannot use the %s button', async action => {
    const h = harness(config()); await h.request(); await h.callback('202', action)
    expect(h.answers).toEqual([{ text: 'Not authorized.' }]); expect(h.permission()).toEqual([]); expect(h.details).toEqual([])
  })
  it.each(['yes abcde', 'no abcde'])('paired nonapprover text %s remains chat without approving or reacting', async text => {
    const h = harness(config()); await h.text('202', text)
    expect(h.permission()).toEqual([]); expect(h.reactions).toEqual([]); expect(h.events).toEqual([{ method: 'chat', text }])
  })
  it.each([undefined, []].map(value => ({ value })))('missing or originally empty list preserves legacy behavior ($value)', async ({ value }) => {
    const c = config(); c.permissionApprovers = value; const h = harness(c); await h.request(); await h.callback('202'); await h.text('202', 'no abcde')
    expect(h.sent).toEqual(['101', '202']); expect(h.permission()).toHaveLength(2)
  })
  it('filters nonpaired IDs and deduplicates configured approvers', async () => {
    const c = config(); c.permissionApprovers = ['101', '101', '999']; const h = harness(c); await h.request(); await h.callback('999')
    expect(h.sent).toEqual(['101']); expect(h.answers).toEqual([{ text: 'Not authorized.' }]); expect(h.permission()).toEqual([])
  })
  it('a configured nonempty list with empty intersection authorizes nobody', async () => {
    const c = config(); c.permissionApprovers = ['999']; const h = harness(c); await h.request(); await h.callback('101'); await h.text('101', 'yes abcde')
    expect(h.sent).toEqual([]); expect(h.permission()).toEqual([]); expect(h.reactions).toEqual([])
  })
  it.each([null, false, '101', { id: '101' }, [101, null, {}]].map(value => ({ value })))('malformed config grants no permissions ($value)', async ({ value }) => {
    const c = config(); c.permissionApprovers = value; const h = harness(c); await h.request(); await h.callback('101'); await h.text('101', 'yes abcde')
    expect(h.sent).toEqual([]); expect(h.permission()).toEqual([]); expect(h.reactions).toEqual([])
  })
  it('revokes old displayed requests using fresh access reads and preserves ordinary chat', async () => {
    const c = config(); const h = harness(c); await h.request(); c.permissionApprovers = ['202']
    await h.callback('101'); await h.text('101', 'yes abcde'); await h.text('101', 'hello')
    expect(h.permission()).toEqual([]); expect(h.events).toContainEqual({ method: 'chat', text: 'hello' })
  })
  it('is idempotent, reports the new patch, and preserves permission config projection', () => {
    const once = patch(); expect(once.statuses.permapprovers).toBe('patched'); expect(once.text).toContain(TAG)
    const twice = patch(once.text); expect(twice.statuses.permapprovers).toBe('already'); expect(twice.text).toBe(once.text)
    expect(harness(config()).readAccessFile().permissionApprovers).toEqual(['101'])
  })
  const anchors = [
    '  mentionPatterns?: string[]\n', '      mentionPatterns: parsed.mentionPatterns,\n',
    'const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()\n',
    '    for (const chat_id of access.allowFrom) {\n',
    '  const access = loadAccess()\n  const senderId = String(ctx.from.id)\n  if (!access.allowFrom.includes(senderId)) {\n',
    '  const permMatch = PERMISSION_REPLY_RE.exec(text)\n  if (permMatch) {\n',
  ]
  it.each(anchors)('missing anchor leaves the whole new patch unapplied: %s', anchor => {
    expect(MODEL.split(anchor)).toHaveLength(2)
    const changed = MODEL.replace(anchor, '// deliberately changed synthetic anchor\n'); const result = patch(changed)
    expect(result.statuses.permapprovers).toMatch(/^anchor-missing:/); expect(result.text).not.toContain(TAG)
    expect(result.text).toBe(changed)
  })
  it.each(anchors)('duplicated anchor leaves the whole new patch unapplied: %s', anchor => {
    const changed = MODEL + '\n' + anchor, result = patch(changed)
    expect(result.statuses.permapprovers).toMatch(/^anchor-missing:/); expect(result.text).not.toContain(TAG)
    expect(result.text).toBe(changed)
  })
  it('the real CLI writes per-patch state and a loud warning for an unsupported shape', () => {
    const cache = join(patcher.install, 'cache'), folder = join(cache, 'claude-plugins-official', 'telegram', '0.0.7')
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, 'server.ts'), MODEL.replace('  mentionPatterns?: string[]\n', ''))
    const state = join(patcher.install, 'state.json')
    const result = spawnSync('python3', [patcher.script, '--state', state, '--topics', 'off', '--buttons', 'off', '--reactions', 'off', cache], { encoding: 'utf8', timeout: 30000 })
    expect(result.status).toBe(0); expect(result.stderr).toMatch(/LOUD: permission access config.*permapprovers patch left out/)
    expect(JSON.parse(readFileSync(state, 'utf8')).files[0].patches.permapprovers).toBe('anchor-missing:permission access config')
    expect(readFileSync(join(folder, 'server.ts'), 'utf8')).not.toContain(TAG)
  })
})
