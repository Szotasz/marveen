// GDRIVELOCALPATHSECRET1219 (Marveen 105392, Dani 47488): an uploader (a Drive upload, an image placed in a Doc or a
// slide, a mail attachment, any tool named for an upload or an attachment) may not take a secret as its local source.
// For the main session AND a sub-agent, on the real path (a symlink, a ".."), the install's whole store/ included.
// The approval side (a valid approval does not release it) runs the real hooks: scripts/__tests__/upload-secret-approval.test.py.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, uploadSourceIsSecret, MCP_SECRET_UPLOAD_MSG } from '../../scripts/hooks/db-write-gate.mjs'
// @ts-expect-error -- plain .mjs module, no types
import { mcpFileTargets, isUploader } from '../../scripts/hooks/mcp-file-targets.mjs'
import * as scaffold from '../web/agent-scaffold.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

let base: string
let root: string
let agent: string
let store: string
let out: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-upload-secret-')))
  root = join(base, 'Install')
  agent = join(root, 'agents', 'samu')
  store = join(root, 'store')
  out = join(base, 'elsewhere')
  for (const d of [join(agent, 'work'), join(store, 'agent-tokens'), join(root, 'workspace'), out]) mkdirSync(d, { recursive: true })
  for (const f of ['.vault-key', '.claude-oauth-token.bak.rotation.20261219T2300', '.launch-secrets']) writeFileSync(join(store, f), 'x')
  writeFileSync(join(agent, 'work', 'report.pdf'), 'x')
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const MODES = [['main', false], ['sub', true]] as const
const opts = (sub: boolean, cwd = agent) => ({ root, cwd, subAgent: sub, projectDir: sub ? agent : root })
const DENY = { deny: true, reason: 'mcp-secret-upload' }

// every known uploader with its own source key, measured on the installed servers (see mcp-file-targets.mjs)
const UPLOADERS: Array<[string, (p: string) => Record<string, unknown>]> = [
  ['mcp__google-drive__uploadFile', (p) => ({ localPath: p, name: 'n' })],
  ['mcp__google-drive__uploadPdfWithSplit', (p) => ({ localPath: p })],
  ['mcp__google-drive__insertLocalImage', (p) => ({ documentId: 'd', localImagePath: p })],
  ['mcp__google-drive__insertSlidesLocalImage', (p) => ({ presentationId: 'p', pageObjectId: 'g', localImagePath: p })],
  ['mcp__google-drive__replaceSlideImage', (p) => ({ presentationId: 'p', imageObjectId: 'i', localImagePath: p })],
  ['mcp__server-gmail-autoauth-mcp__send_email', (p) => ({ to: ['a@b.hu'], subject: 's', body: 'Szia.', attachments: [p] })],
  ['mcp__server-gmail-autoauth-mcp__draft_email', (p) => ({ to: ['a@b.hu'], subject: 's', body: 'Szia.', attachments: ['/tmp/ok.pdf', p] })],
]

describe('every known uploader, both callers: a secret source is denied, a free one passes', () => {
  const secrets = () => [
    join(store, '.vault-key'),
    join(store, '.uj-titok'), // a name no list knows (Dani 47488 (3))
    join(store, 'agent-tokens', 'samu'), // a store/ subfolder
    join(store, '.claude-oauth-token.bak.rotation.20261219T2300'), // a rotation backup
    join(homedir(), '.ssh', 'id_ed25519'),
    join(homedir(), '.aws', 'credentials'),
    join(homedir(), '.gnupg', 'secring.gpg'),
    join(homedir(), '.config', 'gh', 'hosts.yml'),
    join(out, '.env'), join(out, '.env.local'), join(out, 'cfg', '.credentials.json'), join(out, 'id_rsa'), join(out, 'k.pem'),
    // Dani 47499: the product's own Google logins, and the other login files by name
    join(homedir(), '.config', 'google-calendar-mcp', 'tokens.json'), join(homedir(), '.gmail-mcp', 'gcp-oauth.keys.json'),
    join(homedir(), '.gmail-mcp', 'credentials.json'), join(homedir(), '.config', 'google-drive-mcp', 'tokens.json'),
    join(homedir(), '.config', 'gcloud', 'application_default_credentials.json'), join(homedir(), '.docker', 'config.json'),
    join(homedir(), '.config', 'marveen', 'google-service-account.json'),
    // Dani 47533: the MCP servers' env keys live in the home's .claude.json; its backups by name too
    join(homedir(), '.claude.json'), join(out, '.claude.json.backup'),
    join(out, '.git-credentials'), join(out, '.netrc'), join(out, '.npmrc'), join(out, '.pypirc'), join(out, 'gcp-oauth.keys.json'),
  ]
  for (const [tool, input] of UPLOADERS) {
    for (const [mode, sub] of MODES) {
      it(`${tool.split('__').pop()} (${mode})`, () => {
        for (const s of secrets()) expect(gateDecision(tool, input(s), opts(sub)), s).toEqual(DENY)
        expect(gateDecision(tool, input(join(agent, 'work', 'report.pdf')), opts(sub))).toEqual({ deny: false })
      })
    }
  }
})

// GSECRETLOCALLIST1220: the secret folders only this machine has, from store/upload-secret-folders.json. The list only
// adds: whatever is wrong with it, the built-in set stays, and the good rows beside a bad one still count.
describe('the machine\'s own secret folder list', () => {
  // every uploader and attachment call above, and a channel reply's files
  const CALLS: typeof UPLOADERS = [...UPLOADERS,
    ['mcp__plugin_slack-channel_slack__reply', (p) => ({ chat_id: '1', text: 'Kesz.', files: [p] })]]
  let vault: string
  beforeEach(() => {
    vault = join(out, 'bank-keys')
    mkdirSync(join(vault, 'deep'), { recursive: true })
    writeFileSync(join(vault, 'deep', 'cert.txt'), 'x')
  })
  const write = (text: string) => writeFileSync(join(store, 'upload-secret-folders.json'), text)
  const list = (...rows: unknown[]) => write(JSON.stringify({ folders: rows }))
  const each = (p: string, want: unknown) => {
    for (const [tool, input] of CALLS) for (const [mode, sub] of MODES) expect(gateDecision(tool, input(p), opts(sub)), `${tool} ${mode} ${p}`).toEqual(want)
  }
  const builtInHolds = () => {
    for (const p of [join(store, '.vault-key'), join(homedir(), '.ssh', 'config'), join(homedir(), '.docker', 'config.json'), join(out, '.env')]) each(p, DENY)
  }

  it('a listed folder and everything under it is denied, on an upload, an attachment and a reply; a sibling is not', () => {
    each(join(vault, 'deep', 'cert.txt'), { deny: false }) // without the list
    list({ path: vault, note: 'n' })
    each(join(vault, 'deep', 'cert.txt'), DENY)
    each(vault, DENY)
    each(join(out, 'bank-keys-guide.pdf'), { deny: false })
    each(join(agent, 'work', 'report.pdf'), { deny: false })
    builtInHolds()
  })
  it('the real path counts both ways: a link into the folder, and a listed link', () => {
    symlinkSync(vault, join(out, 'link'))
    list({ path: vault })
    each(join(out, 'link', 'deep', 'cert.txt'), DENY)
    list({ path: `${join(out, 'link')}/` })
    each(join(vault, 'deep', 'cert.txt'), DENY)
    each(join(out, 'link', 'deep', 'cert.txt'), DENY)
  })
  it('a listed folder that does not exist yet counts, with a trailing slash too', () => {
    list({ path: `${join(out, 'later')}/` })
    each(join(out, 'later', 'k.txt'), DENY)
  })
  it.each([['missing', null], ['an empty file', ''], ['not JSON', '{"folders": ['], ['null', 'null'], ['a list', '[]'], ['no rows', '{"folders": []}'],
    ['rows not a list', '{"folders": {"path": "/x"}}'], ['another key', '{"sources": [{"path": "/x"}]}'],
  ])('%s: the built-in set stays, nothing else is denied', (_n, text) => {
    if (text !== null) write(text)
    builtInHolds()
    each(join(vault, 'deep', 'cert.txt'), { deny: false })
    each(join(agent, 'work', 'report.pdf'), { deny: false })
  })
  it('a bad or empty row adds nothing and hides no good row', () => {
    const bad = [null, 7, 'x', [], {}, { path: '' }, { path: ' ' }, { path: null }, { path: 'work' }, { path: '../..' }, { path: '~' }]
    // a relative or empty path must not become the hook's own working directory
    const free = () => { for (const p of [join(agent, 'work', 'report.pdf'), join(process.cwd(), 'work', 'a.pdf')]) each(p, { deny: false }) }
    list(...bad)
    builtInHolds()
    free()
    list(...bad, { path: vault }, ...bad)
    builtInHolds()
    each(join(vault, 'deep', 'cert.txt'), DENY)
    free()
  })
  it('the deny names the list', () => {
    expect(MCP_SECRET_UPLOAD_MSG).toContain('store/upload-secret-folders.json')
  })
})

describe('the path is read as the OS reads it', () => {
  it.each(MODES)('a symlink to a secret, a symlinked store/, a ".." after a link, a relative and a bare name (%s)', (_m, sub) => {
    symlinkSync(join(store, '.vault-key'), join(out, 'harmless.pdf'))
    symlinkSync(store, join(out, 's'))
    symlinkSync(join(store, 'agent-tokens'), join(out, 't'))
    const up = (p: string, cwd?: string) => gateDecision('mcp__google-drive__uploadFile', { localPath: p }, opts(sub, cwd))
    expect(up(join(out, 'harmless.pdf'))).toEqual(DENY)
    expect(up(join(out, 's', 'anything'))).toEqual(DENY)
    expect(up(`${join(out, 't')}/../.vault-key`)).toEqual(DENY) // the OS reads ".." from the link's target: store/
    expect(up('../../store/.vault-key')).toEqual(DENY) // relative to the caller's cwd
    expect(up('store/.launch-secrets', base)).toEqual(DENY) // relative to the install root (the server's cwd is unseen)
    expect(up('.env', out)).toEqual(DENY)
    expect(up('id_rsa', out)).toEqual(DENY) // a bare known-key value with no dot is a source too
    expect(up(`file://${join(store, '.vault-key')}`)).toEqual(DENY)
    expect(up(join(root, 'STORE', '.Vault-Key'))).toEqual(DENY) // a case-insensitive volume reads it as store/.vault-key
  })
})

describe('a "~/" source is expanded to the home dir (Dani 47499 M7: paths the name rule does not catch)', () => {
  it.each(MODES)('%s', (_m, sub) => {
    for (const p of ['~/.aws/credentials', '~/.config/gh/hosts.yml', '~/.gnupg/pubring.kbx', '~/.config/google-drive-mcp/tokens.json',
      '~/.docker/config.json']) {
      expect(gateDecision('mcp__google-drive__uploadFile', { localPath: p }, opts(sub)), p).toEqual(DENY)
      expect(gateDecision('mcp__server-gmail-autoauth-mcp__send_email', { to: ['a@b.hu'], body: 'Szia.', attachments: [p] }, opts(sub)), p).toEqual(DENY)
    }
    expect(gateDecision('mcp__google-drive__uploadFile', { localPath: '~/Documents/report.pdf' }, opts(sub))).toEqual({ deny: false })
  })
})

describe('a channel plugin\'s reply files (Dani 47499): by server + tool, the files key', () => {
  const REPLIES = ['mcp__plugin_telegram_telegram__reply', 'mcp__plugin_discord_discord__reply', 'mcp__plugin_slack-channel_slack__reply']
  it.each(REPLIES.flatMap((t) => MODES.map(([m, sub]) => [t, m, sub] as const)))('%s (%s)', (tool, _m, sub) => {
    const reply = (files: string[], text = 'Kesz.') => gateDecision(tool, { chat_id: '1', text, files }, opts(sub))
    expect(reply([join(store, '.vault-key')])).toEqual(DENY)
    expect(reply([join(agent, 'work', 'report.pdf'), join(homedir(), '.ssh', 'id_ed25519')])).toEqual(DENY)
    expect(reply([join(agent, 'work', 'report.pdf')])).toEqual({ deny: false })
    // a files entry counts whatever it holds, a space too (only the known key reads it, a free leaf would not)
    expect(reply([join(store, 'old notes', 'token.txt')])).toEqual(DENY)
    // the text MENTIONS a secret's path: text, not a source
    expect(reply([], 'A store/.vault-key fajlt ne kuldd el, a ~/.ssh mappat se.')).toEqual({ deny: false })
    // a pair's schema is known: only files counts, so a text that is one path and nothing else attaches nothing (Samu 105451)
    expect(reply([], '~/.ssh/config')).toEqual({ deny: false })
    expect(reply([], '.env')).toEqual({ deny: false })
    expect(reply(['~/.ssh/config'])).toEqual(DENY)
  })
  it('"reply" on any other server is not an uploader (the name alone is too common)', () => {
    expect(gateDecision('mcp__whatever__reply', { text: 'x', files: [join(store, '.vault-key')] }, opts(false))).toEqual({ deny: false })
  })
  it('a letter body that mentions a path is text too; a path-only leaf still counts', () => {
    const send = (body: string) => gateDecision('mcp__server-gmail-autoauth-mcp__send_email', { to: ['a@b.hu'], subject: 's', body }, opts(false, root))
    expect(send('store/.vault-key: ezt a fajlt soha ne csatold.')).toEqual({ deny: false })
    expect(send(join(store, '.vault-key'))).toEqual(DENY)
  })
})

// GUPLOADINVENTORY1220: every other tool of the installed MCP servers that sends a local file off the machine, each with
// its own source key. A name with no dot and a path with a space are seen through the key only (no free leaf reads them).
const MAIL = { to: ['a@b.hu'], subject: 's', body: 'Szia.', htmlBody: '<img src="cid:k">' }
const INVENTORY: Array<[string, string, (p: string) => Record<string, unknown>]> = [
  ['mcp__server-gmail-autoauth-mcp__send_email', 'inlineImages[].path', (p) => ({ ...MAIL, inlineImages: [{ cid: 'k', path: p }] })],
  ['mcp__server-gmail-autoauth-mcp__draft_email', 'inlineImages[].path', (p) => ({ ...MAIL, inlineImages: [{ cid: 'k', path: '/tmp/ok.png' }, { cid: 'l', path: p }] })],
  ['mcp__gmail__reply_all', 'attachments', (p) => ({ messageId: 'm', body: 'Szia.', attachments: [p] })],
  ['mcp__gmail__reply_all', 'inlineImages[].path', (p) => ({ messageId: 'm', body: 'Szia.', inlineImages: [{ cid: 'k', path: p }] })],
  ['mcp__gmail__update_draft', 'attachments', (p) => ({ draftId: 'd', ...MAIL, attachments: [p] })],
  ['mcp__gmail__update_draft', 'inlineImages[].path', (p) => ({ draftId: 'd', ...MAIL, inlineImages: [{ cid: 'k', path: p }] })],
  ['mcp__playwright__browser_file_upload', 'paths', (p) => ({ paths: [p] })],
  ['mcp__marveen-browser__browser_drop', 'paths', (p) => ({ target: 'e1', paths: ['/tmp/ok.png', p] })],
  ['mcp__meshy__meshy_image_to_3d', 'file_path', (p) => ({ file_path: p })],
  ['mcp__meshy__meshy_multi_image_to_3d', 'file_paths', (p) => ({ file_paths: ['/tmp/ok.png', p] })],
  ['mcp__meshy__meshy_image_to_image', 'reference_file_paths', (p) => ({ prompt: 'make it red', reference_file_paths: [p] })],
  ['mcp__meshy__meshy_relief', 'file_path', (p) => ({ file_path: p })],
  ['mcp__meshy__meshy_creative_lab', 'file_path', (p) => ({ product: 'keychain', file_path: p })],
  ['mcp__aiam-blog__blog_upload_image', 'file_path', (p) => ({ post_id: 'x', file_path: p })],
  ['mcp__plugin_teams_teams__send_file', 'path', (p) => ({ conversation_id: 'c', path: p })],
  ['mcp__claude-artifacts__publish_files', 'files[].path', (p) => ({ title: 't', files: [{ as: 'index.html', path: '/tmp/ok.html' }, { as: 'a.txt', path: p }] })],
  ['mcp__claude-artifacts__publish_files', 'files[].uri', (p) => ({ title: 't', files: [{ as: 'a.txt', uri: `file://${p}` }] })],
  ['mcp__claude-artifacts__upload_asset', 'files[].path', (p) => ({ slug: 's', files: [{ name: 'a.png', path: p }] })],
  ['mcp__claude-artifacts__upload_asset', 'files[].uri', (p) => ({ slug: 's', files: [{ name: 'a.png', uri: `file://${p}` }] })],
  ['mcp__claude-artifacts__db_write_files', 'files[].file_path', (p) => ({ slug: 's', files: [{ op: 'set', path: 'notes/1', file_path: p }] })],
  ['mcp__claude-artifacts__db_write_files', 'files[].uri', (p) => ({ slug: 's', files: [{ op: 'set', path: 'notes/1', uri: `file://${p}` }] })],
]

describe('the inventory of the installed servers (GUPLOADINVENTORY1220): a secret source is denied, a free one passes', () => {
  it.each(INVENTORY.flatMap(([t, k, input]) => MODES.map(([m, sub]) => [t, k, m, sub, input] as const)))('%s %s (%s)', (tool, key, _m, sub, input) => {
    const secrets = [join(store, '.vault-key'), join(store, 'old notes', 'token.txt'), join(homedir(), '.ssh', 'config')]
    if (!key.endsWith('uri')) secrets.push('id_rsa', '~/.aws/credentials')
    for (const s of secrets) expect(gateDecision(tool, input(s), opts(sub, out)), s).toEqual(DENY)
    expect(gateDecision(tool, input(join(agent, 'work', 'report.pdf')), opts(sub))).toEqual({ deny: false })
  })
  it('the other keys of a known schema are no sources: a served path, an asset name, a document path, a caption', () => {
    const ok = join(agent, 'work', 'report.pdf')
    const calls: Array<[string, Record<string, unknown>]> = [
      ['mcp__claude-artifacts__publish_files', { title: '.env', files: [{ as: 'docs/k.pem', path: ok }], remove: ['cfg/.env'] }],
      ['mcp__claude-artifacts__upload_asset', { slug: 's', files: [{ name: 'k.pem', path: ok }] }],
      ['mcp__plugin_teams_teams__send_file', { conversation_id: 'c', path: ok, filename: 'k.pem', caption: '.env' }],
    ]
    for (const [tool, input] of calls) for (const [, sub] of MODES) expect(gateDecision(tool, input, opts(sub)), tool).toEqual({ deny: false })
    expect(mcpFileTargets('mcp__claude-artifacts__db_write_files', { files: [{ path: 'store/.vault-key', file_path: ok }] }).uploads).toEqual([ok])
  })
  it('the paired names on another server are not uploaders', () => {
    for (const t of ['send_file', 'publish_files']) {
      expect(mcpFileTargets(`mcp__whatever__${t}`, { path: '.env', files: [{ path: '.env' }] }).uploader, t).toBe(false)
    }
  })
  it('a source key of another shape reads nothing and does not throw', () => {
    for (const files of [null, 'x', 7, [null, 'x', 7, []], [{ path: null }], [{ path: { a: 1 } }]]) {
      expect(mcpFileTargets('mcp__claude-artifacts__publish_files', { files }).uploads).toEqual([])
    }
    expect(mcpFileTargets('mcp__claude-artifacts__publish_files', { files: { path: '.env' } }).uploads).toEqual(['.env'])
  })
})

describe('which tools are uploaders, and what an uploader call reports', () => {
  it.each(['uploadFile', 'uploadPdfWithSplit', 'insertLocalImage', 'insertSlidesLocalImage', 'replaceSlideImage', 'send_email',
    'draft_email', 'attach_file', 'add-attachment', 'uploadDocument', 'file_upload'])('%s is an uploader', (t) => {
    expect(isUploader(t)).toBe(true)
  })
  it.each(['read_email', 'search', 'createGoogleDoc', 'insertText', 'reply'])('%s is not', (t) => {
    expect(isUploader(t)).toBe(false)
  })
  // Marveen 105398: a false positive of the name rule on a known server is named here, not let through quietly.
  // download_attachment (the Gmail server, and the channel plugins under the same name) is a DOWNLOADER: the attach
  // word makes it an uploader too, so its paths are also judged as sources. Measured effect: a download that would land
  // in store/ or ~/.ssh is denied (no such download is a rendes case); a download into a work dir, and a channel
  // plugin's call (it takes no path), are unchanged.
  it('the one named false positive: download_attachment', () => {
    expect(isUploader('download_attachment')).toBe(true)
    for (const [, sub] of MODES) {
      const gmail = 'mcp__server-gmail-autoauth-mcp__download_attachment'
      expect(gateDecision(gmail, { messageId: 'm', attachmentId: 'a', savePath: join(agent, 'work') }, opts(sub))).toEqual({ deny: false })
      expect(gateDecision(gmail, { messageId: 'm', attachmentId: 'a', savePath: join(homedir(), '.ssh') }, opts(sub))).toEqual(DENY)
      expect(gateDecision('mcp__plugin_slack-channel_slack__download_attachment', { file_id: 'F1' }, opts(sub))).toEqual({ deny: false })
    }
  })
  it('a tool named for an upload, on any server, whatever its key, is judged too', () => {
    for (const [mode, sub] of MODES) {
      expect(gateDecision('mcp__whatever__attach_file', { opts: { src: join(store, '.vault-key') } }, opts(sub)), mode).toEqual(DENY)
      expect(gateDecision('mcp__whatever__upload_document', { f: join(homedir(), '.ssh', 'k') }, opts(sub)), mode).toEqual(DENY)
    }
  })
  it('the sources: the known key (a bare name, a list) and every path-looking leaf; the class is unchanged', () => {
    const m = mcpFileTargets('mcp__server-gmail-autoauth-mcp__send_email', { to: ['a@b.hu'], body: 'Szia, ez itt a level.', attachments: ['.env', '/tmp/a.pdf'] })
    expect(m.uploader).toBe(true)
    expect(m.cls).toBe('other')
    expect(m.uploads).toEqual(expect.arrayContaining(['.env', '/tmp/a.pdf']))
    expect(mcpFileTargets('mcp__google-drive__insertLocalImage', { localImagePath: '/tmp/a.png' }).cls).toBe('writer')
  })
  it('no source is no deny (nothing local is read); an input not read to the end is', () => {
    for (const [, sub] of MODES) {
      expect(gateDecision('mcp__google-drive__uploadFile', { contentBase64: 'eA==', name: 'n' }, opts(sub))).toEqual({ deny: false })
      expect(gateDecision('mcp__server-gmail-autoauth-mcp__send_email', { to: ['a@b.hu'], body: 'Szia.' }, opts(sub))).toEqual({ deny: false })
      let deep: Record<string, unknown> = { localPath: '/tmp/a.pdf' }
      for (let i = 0; i < 40; i++) deep = { x: deep }
      expect(gateDecision('mcp__google-drive__uploadFile', deep, opts(sub))).toEqual(DENY)
    }
  })
  it('a non-uploader is untouched by this rule (a read tool naming a secret is not an upload)', () => {
    expect(gateDecision('mcp__server-gmail-autoauth-mcp__read_email', { messageId: join(store, '.vault-key') }, opts(false))).toEqual({ deny: false })
  })
  it('the deny says what and why, and that no approval releases it', () => {
    expect(MCP_SECRET_UPLOAD_MSG).toMatch(/GDRIVELOCALPATHSECRET1219/)
    expect(MCP_SECRET_UPLOAD_MSG).toMatch(/Jovahagyas sem oldja fel/)
    expect(MCP_SECRET_UPLOAD_MSG).toMatch(/fo ugynokre is/)
  })
})

// The drift pin (Marveen 105392: one source, not a second list): every Read() path the scaffold denies, on the floor
// and for a sub-agent, is inside the upload set. A new Read() rule of a shape this test cannot place fails here.
describe('drift: the scaffold\'s Read() rules are all inside the upload set', () => {
  const reads = Object.entries(scaffold as Record<string, unknown>)
    .filter(([k]) => /DENY/.test(k))
    .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
    .filter((r): r is string => typeof r === 'string' && r.startsWith('Read('))
  it('the scaffold has Read() rules to pin', () => {
    expect(reads.length).toBeGreaterThanOrEqual(8)
  })
  // ...and the three Google logins the product itself names (src/google-api.ts): read from the source, not retyped
  it('the Google login paths of src/google-api.ts are inside the set', () => {
    const src = readFileSync(join(__dirname, '..', 'google-api.ts'), 'utf-8')
    const paths = [...src.matchAll(/^const \w+_PATH = join\(homedir\(\), ((?:'[^']+'(?:, )?)+)\)/gm)]
      .map((m) => join(homedir(), ...m[1].split(', ').map((x) => x.slice(1, -1))))
    expect(paths.length).toBe(3)
    for (const p of paths) for (const [, sub] of MODES) expect(uploadSourceIsSecret(p, opts(sub)), p).toBe(true)
  })
  it.each(reads)('%s', (rule) => {
    const p = rule.slice(5, -1)
    let samples: string[]
    let m: RegExpMatchArray | null
    if ((m = p.match(/^\$\{HOME\}\/(.+?)\/\*\*$/))) samples = [join(homedir(), m[1], 'probe')]
    else if ((m = p.match(/^\$\{HOME\}\/([^*]+)$/))) samples = [join(homedir(), m[1])]
    else if ((m = p.match(/^\/?\/?\*\*\/store\/([^*/]+)$/))) samples = [join(store, m[1]), join(out, 'store', m[1])]
    else if ((m = p.match(/^\/?\/?\*\*\/([^*/]+)$/))) samples = [join(out, 'deep', m[1]), join(root, m[1])]
    // a store/ file of this install, "*" within the name (SECRETREADGATE1028)
    else if ((m = p.match(/^\$\{PROJECT_ROOT\}\/store\/([^/]+)$/))) samples = [join(store, m[1].replace(/\*/g, 'x'))]
    // ... or a store/ directory with everything under it (.launch-secrets)
    else if ((m = p.match(/^\$\{PROJECT_ROOT\}\/store\/([^/*]+)\/\*\*$/))) samples = [join(store, m[1]), join(store, m[1], 'probe')]
    else throw new Error(`a Read() rule of an unknown shape: ${rule}; place it in this test and in the gate's set`)
    for (const s of samples) for (const [, sub] of MODES) expect(uploadSourceIsSecret(s, opts(sub)), s).toBe(true)
  })
})
