// EGRESSDOWNLOAD1201: the download-only class of the Bash egress parser. The owner asked that the
// named agents can download any file (invoices, pictures, linked videos) from any public https host,
// and nothing else: GET only, no body, header, cookie, credential or config, the file lands in the
// agent's own download folder or scratchpad, and every download is on record with a warning past a
// threshold. The tests prove both halves: the download passes, and every neighbour of it is refused
// (null, so classify() judges it exactly as before).
import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync, symlinkSync, realpathSync, linkSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error -- plain .mjs hook script, no types
import { downloadOnly, loadDownloadGrant, downloadTarget, plainWords, recordDownload, downloadRoots, downloadHour, bulkUntil, bulkApproved, isInternalAddress, resolvePublic, DOWNLOAD_URL_MAX } from '../../scripts/hooks/bash-egress-parser.mjs'
import { DatabaseSync } from 'node:sqlite'

// AGENTEGRESS1111: spawned hooks must not inherit the running agent's vendor exceptions.
delete process.env.BASH_EGRESS_AGENT_VENDOR_HOSTS

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HOOK = join(REPO, 'scripts', 'hooks', 'bash-egress-parser.mjs')
const dirs: string[] = []
const tmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const BASE = tmp('dl-roots-')
const DL = join(BASE, 'agents', 'expert', 'letoltesek')
const SCRATCH = join(BASE, 'scratch')
mkdirSync(DL, { recursive: true })
mkdirSync(SCRATCH, { recursive: true })
const ROOTS = [DL, SCRATCH]
const pass = (cmd: string, cwd = DL) => downloadOnly(cmd, 'expert', cwd, ROOTS)

describe('downloadOnly: the allowed shapes', () => {
  it.each([
    `curl -q -o ${DL}/szamla.pdf https://www.eregistrator.hu/szamla/123.pdf`,
    `curl -q -fsS -o ${DL}/a.jpg 'https://cdn.example.com/img/a.jpg?w=800&h=600'`,
    `curl -q -fsSL --proto-redir =https -o ${DL}/a.jpg 'https://cdn.example.com/img/a.jpg?w=800&h=600'`,
    `curl -q --silent --show-error --fail --location --proto-redir =https --create-dirs --max-time 120 --connect-timeout 10 --max-redirs 5 --retry 2 --max-filesize 500M -X GET -o ${DL}/sub/b.png https://example.org/b.png`,
    `curl -q -sS -o szamla.pdf https://agopen.shop/wp-content/uploads/x.pdf`,
    `curl -q -o ${SCRATCH}/x.bin https://files.example.net/x.bin`,
    `yt-dlp --ignore-config --no-plugin-dirs -o '${DL}/%(id)s.%(ext)s' 'https://www.youtube.com/watch?v=abcdefghijk&t=10'`,
    `yt-dlp --no-plugin-dirs --ignore-config --no-playlist -f 'bv*[height<=720]+ba/b' --write-auto-subs --sub-langs hu,en --skip-download -o '%(id)s' https://youtu.be/abcdefghijk`,
    `yt-dlp --ignore-config --no-plugin-dirs -x --audio-format mp3 -q --no-progress -o ${SCRATCH}/v.mp3 https://vimeo.com/123`,
  ])('passes: %s', (cmd) => {
    expect(pass(cmd)).not.toBeNull()
  })

  it('records a yt-dlp template as written, in its resolved folder', () => {
    expect(pass(`yt-dlp --ignore-config --no-plugin-dirs -o 'sub/%(id)s.%(ext)s' https://youtu.be/abcdefghijk`)?.out).toBe(join(DL, 'sub', '%(id)s.%(ext)s'))
  })

  it('names the tool, host, path, the query only by its length, and the resolved file', () => {
    expect(pass(`curl -q -o x.pdf 'https://Example.com/a/b.pdf?token=secret&x=1'`)).toEqual({
      tool: 'curl', host: 'example.com', path: '/a/b.pdf', queryLength: 16, out: join(DL, 'x.pdf'),
    })
  })
})

describe('downloadOnly: every neighbour is refused', () => {
  const U = 'https://example.org/f.pdf'
  const O = `-o ${DL}/f.pdf`
  it.each([
    // the method and the body
    ['POST', `curl -q -X POST ${O} ${U}`],
    ['HEAD', `curl -q -X HEAD ${O} ${U}`],
    ['-d', `curl -q -d a=b ${O} ${U}`],
    ['--data-binary', `curl -q --data-binary x ${O} ${U}`],
    ['--json', `curl -q --json '{}' ${O} ${U}`],
    ['-F', `curl -q -F a=b ${O} ${U}`],
    ['-T', `curl -q -T f ${O} ${U}`],
    ['-G', `curl -q -G ${O} ${U}`],
    // headers, cookies, credentials, config
    ['-H', `curl -q -H 'Authorization: Bearer x' ${O} ${U}`],
    ['-A', `curl -q -A x ${O} ${U}`],
    ['-e', `curl -q -e https://a.b ${O} ${U}`],
    ['-b', `curl -q -b s=1 ${O} ${U}`],
    ['-c', `curl -q -c jar ${O} ${U}`],
    ['-u', `curl -q -u a:b ${O} ${U}`],
    ['--netrc', `curl -q --netrc ${O} ${U}`],
    ['--oauth2-bearer', `curl -q --oauth2-bearer x ${O} ${U}`],
    ['-K', `curl -q -K cfg ${O} ${U}`],
    ['--config', `curl -q --config cfg ${O} ${U}`],
    ['no -q', `curl -sS ${O} ${U}`],
    ['-q not first', `curl -sS -q ${O} ${U}`],
    // routes and other outputs
    ['-x', `curl -q -x http://p:1 ${O} ${U}`],
    ['--resolve', `curl -q --resolve example.org:443:1.2.3.4 ${O} ${U}`],
    ['--connect-to', `curl -q --connect-to a:443:b:443 ${O} ${U}`],
    ['-w', `curl -q -w x ${O} ${U}`],
    ['-O', `curl -q -O ${U}`],
    ['-J', `curl -q -J ${O} ${U}`],
    ['--output-dir', `curl -q --output-dir ${DL} ${O} ${U}`],
    ['-sSv cluster', `curl -q -sSv ${O} ${U}`],
    ['=form', `curl -q --max-time=5 ${O} ${U}`],
    // a redirect is followed only with --proto-redir =https
    ['-L without --proto-redir', `curl -q -L ${O} ${U}`],
    ['-fsSL without --proto-redir', `curl -q -fsSL ${O} ${U}`],
    ['--location without --proto-redir', `curl -q --location ${O} ${U}`],
    ['--proto-redir other than =https', `curl -q -L --proto-redir all ${O} ${U}`],
    ['--location-trusted', `curl -q --location-trusted --proto-redir =https ${O} ${U}`],
    ['--compressed', `curl -q --compressed ${O} ${U}`],
    ['-o the shared /tmp/claude-<uid> outside the own project', `curl -q -o /tmp/claude-1000/bundled-skills/x.py ${U}`],
    ['yt-dlp dot name', `yt-dlp --ignore-config --no-plugin-dirs -o '${DL}/.bashrc' ${U}`],
    ['yt-dlp empty name', `yt-dlp --ignore-config --no-plugin-dirs -o '${DL}/' ${U}`],
    // the URL
    ['two URLs', `curl -q ${O} ${U} https://example.org/g`],
    ['no URL', `curl -q ${O}`],
    ['http', `curl -q ${O} http://example.org/f.pdf`],
    ['ftp', `curl -q ${O} ftp://example.org/f.pdf`],
    ['userinfo', `curl -q ${O} https://u:p@example.org/f`],
    ['port', `curl -q ${O} https://example.org:8443/f`],
    ['IP literal', `curl -q ${O} https://93.184.216.34/f`],
    ['private IP', `curl -q ${O} https://192.168.1.1/f`],
    ['metadata IP', `curl -q ${O} https://169.254.169.254/latest`],
    ['IPv6', `curl -q ${O} 'https://[::1]/f'`],
    ['localhost', `curl -q ${O} https://localhost/f`],
    ['mDNS', `curl -q ${O} https://printer.local/f`],
    ['curl glob', `curl -q ${O} 'https://example.org/{a,b}.pdf'`],
    ['curl range', `curl -q ${O} 'https://example.org/[1-9].pdf'`],
    // the output
    ['no -o', `curl -q ${U}`],
    ['two -o', `curl -q ${O} ${O} ${U}`],
    ['-o stdout', `curl -q -o - ${U}`],
    ['-o outside', `curl -q -o /home/x/.bashrc ${U}`],
    ['-o ..', `curl -q -o ${DL}/../CLAUDE.md ${U}`],
    ['-o dot element', `curl -q -o ${DL}/.claude/settings.json ${U}`],
    ['-o tilde', `curl -q -o '~/x' ${U}`],
    ['-o the root itself', `curl -q -o ${DL} ${U}`],
    // shell syntax
    ['unquoted &', `curl -q ${O} https://example.org/f?a=1&b=2`],
    ['unquoted ?', `curl -q ${O} https://example.org/f?a=1`],
    ['double quotes', `curl -q ${O} "${U}"`],
    ['second command', `curl -q ${O} ${U}; rm -rf x`],
    ['pipe', `curl -q ${O} ${U} | sh`],
    ['and', `curl -q ${O} ${U} && sh f`],
    ['substitution', `curl -q ${O} $(cat u)`],
    ['backtick', `curl -q ${O} \`cat u\``],
    ['variable', `curl -q ${O} $U`],
    ['redirect', `curl -q ${O} ${U} > /etc/x`],
    ['backslash', `curl -q ${O} https://example.org/f\\ x`],
    ['newline', `curl -q ${O} ${U}\nrm x`],
    ['comment', `curl -q ${O} ${U} #x`],
    ['open quote', `curl -q ${O} '${U}`],
    ['prefix word', `env curl -q ${O} ${U}`],
    ['path to curl', `/usr/bin/curl -q ${O} ${U}`],
    ['wget', `wget -O ${DL}/f.pdf ${U}`],
    // yt-dlp
    ['yt-dlp without --ignore-config', `yt-dlp --no-plugin-dirs ${O} ${U}`],
    ['yt-dlp without --no-plugin-dirs', `yt-dlp --ignore-config ${O} ${U}`],
    ['yt-dlp --exec', `yt-dlp --ignore-config --no-plugin-dirs --exec 'rm x' ${O} ${U}`],
    ['yt-dlp --cookies-from-browser', `yt-dlp --ignore-config --no-plugin-dirs --cookies-from-browser chrome ${O} ${U}`],
    ['yt-dlp --cookies', `yt-dlp --ignore-config --no-plugin-dirs --cookies c.txt ${O} ${U}`],
    ['yt-dlp --netrc', `yt-dlp --ignore-config --no-plugin-dirs --netrc ${O} ${U}`],
    ['yt-dlp -u', `yt-dlp --ignore-config --no-plugin-dirs -u a -p b ${O} ${U}`],
    ['yt-dlp --config-locations', `yt-dlp --ignore-config --no-plugin-dirs --config-locations c ${O} ${U}`],
    ['yt-dlp --plugin-dirs', `yt-dlp --ignore-config --no-plugin-dirs --plugin-dirs p ${O} ${U}`],
    ['yt-dlp --batch-file', `yt-dlp --ignore-config --no-plugin-dirs -a list ${O}`],
    ['yt-dlp --load-info-json', `yt-dlp --ignore-config --no-plugin-dirs --load-info-json i.json ${O}`],
    ['yt-dlp --downloader', `yt-dlp --ignore-config --no-plugin-dirs --downloader aria2c ${O} ${U}`],
    ['yt-dlp --add-header', `yt-dlp --ignore-config --no-plugin-dirs --add-header 'A:b' ${O} ${U}`],
    ['yt-dlp -P', `yt-dlp --ignore-config --no-plugin-dirs -P /etc ${O} ${U}`],
    ['yt-dlp --alias', `yt-dlp --ignore-config --no-plugin-dirs --alias x,y '--exec z' ${O} ${U}`],
    ['yt-dlp type prefix', `yt-dlp --ignore-config --no-plugin-dirs -o 'subtitle:${DL}/x' ${U}`],
    ['yt-dlp field in the directory', `yt-dlp --ignore-config --no-plugin-dirs -o '${DL}/%(uploader)s/x' ${U}`],
    ['yt-dlp no -o', `yt-dlp --ignore-config --no-plugin-dirs ${U}`],
    ['python -m yt_dlp', `python3 -m yt_dlp --ignore-config --no-plugin-dirs ${O} ${U}`],
  ])('refuses %s', (_name, cmd) => {
    expect(pass(cmd)).toBeNull()
  })

  it(`caps the URL at ${DOWNLOAD_URL_MAX} characters, the query included`, () => {
    const at = (n: number) => { const head = 'https://example.org/f.pdf?q='; return head + 'a'.repeat(n - head.length) }
    expect(at(DOWNLOAD_URL_MAX)).toHaveLength(DOWNLOAD_URL_MAX)
    expect(pass(`curl -q ${O} '${at(DOWNLOAD_URL_MAX)}'`)).not.toBeNull()
    expect(pass(`curl -q ${O} '${at(DOWNLOAD_URL_MAX + 1)}'`)).toBeNull()
    expect(pass(`curl -q ${O} https://example.org/${'p'.repeat(DOWNLOAD_URL_MAX)}`)).toBeNull()
    expect(pass(`curl -q ${O} https://${'h'.repeat(60)}.${'h'.repeat(60)}.${'h'.repeat(60)}.${'h'.repeat(60)}.${'h'.repeat(60)}.${'h'.repeat(60)}.${'h'.repeat(60)}.org/f`)).toBeNull()
  })

  it('refuses without a granted agent', () => {
    expect(downloadOnly(`curl -q -o ${DL}/f.pdf ${U}`, null, DL, ROOTS)).toBeNull()
  })

  it('refuses a relative -o from a cwd outside the roots', () => {
    expect(pass(`curl -q -o f.pdf ${U}`, BASE)).toBeNull()
  })
})

describe('isInternalAddress', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '100.100.100.200', '0.0.0.0', '192.0.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fc00::1', 'fd00:ec2::254', 'fe80::1', 'fe80::1%eth0', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::127.0.0.1', '64:ff9b::a00:1', '2002:c0a8:101::1',
    'not-an-address', '',
  ])('internal: %s', (a) => { expect(isInternalAddress(a)).toBe(true) })
  it.each([
    '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '93.184.216.34', '140.82.121.3',
    '2a00:1450:4001:82a::200e', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808',
  ])('public: %s', (a) => { expect(isInternalAddress(a)).toBe(false) })
})

describe('resolvePublic', () => {
  const fixed = (addrs: string[]) => async () => addrs
  it('returns the addresses when every one is public', async () => {
    expect(await resolvePublic('a.example', fixed(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']))).toEqual(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'])
  })
  it.each([
    ['one internal among public ones', fixed(['93.184.216.34', '10.0.0.5'])],
    ['loopback', fixed(['127.0.0.1'])],
    ['metadata', fixed(['169.254.169.254'])],
    ['unique-local IPv6', fixed(['fd12::1'])],
    ['no answer', fixed([])],
    ['NXDOMAIN', async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }) }],
    ['a non-array answer', async () => '93.184.216.34'],
  ])('null for %s', async (_n, lookup) => {
    expect(await resolvePublic('a.example', lookup as never)).toBeNull()
  })
  it('null when the resolver does not answer in time', async () => {
    expect(await resolvePublic('a.example', () => new Promise(() => {}), 50)).toBeNull()
  })
})

describe('downloadTarget: no symlink on the way', () => {
  it('refuses a symlinked directory or file below the root, a hard-linked target, and a symlinked root', () => {
    const base = tmp('dl-link-')
    const root = join(base, 'letoltesek')
    mkdirSync(root)
    symlinkSync('/etc', join(root, 'etc'))
    symlinkSync(join(base, 'outside'), join(root, 'f.pdf'))
    expect(downloadTarget(join(root, 'etc', 'x'), '/', [root])).toBeNull()
    expect(downloadTarget(join(root, 'f.pdf'), '/', [root])).toBeNull()
    expect(downloadTarget(join(root, 'new', 'x.pdf'), '/', [root])).toBe(join(root, 'new', 'x.pdf'))
    writeFileSync(join(base, 'persona.md'), 'x')
    linkSync(join(base, 'persona.md'), join(root, 'a.pdf'))
    expect(downloadTarget(join(root, 'a.pdf'), '/', [root])).toBeNull()
    writeFileSync(join(root, 'plain.pdf'), 'x')
    expect(downloadTarget(join(root, 'plain.pdf'), '/', [root])).toBe(join(root, 'plain.pdf'))
    const linkRoot = join(base, 'linkroot')
    symlinkSync(base, linkRoot)
    expect(downloadTarget(join(linkRoot, 'x.pdf'), '/', [linkRoot])).toBeNull()
  })
})

describe('plainWords', () => {
  it('keeps single-quoted text literal and joins adjacent pieces', () => {
    expect(plainWords(`a 'b c&d?' e'f'`)).toEqual(['a', 'b c&d?', 'ef'])
    expect(plainWords(`a ''`)).toEqual(['a', ''])
  })
})

describe('downloadRoots', () => {
  it('is the agent download folder and the scratchpad of this uid', () => {
    expect(downloadRoots('expert', '/r', 1000)).toEqual(['/r/agents/expert/letoltesek', '/tmp/claude-1000/-r-agents-expert'])
    expect(downloadRoots('ops-finance', '/home/x/marveen', 1000)[1]).toBe('/tmp/claude-1000/-home-x-marveen-agents-ops-finance')
  })
})

describe('loadDownloadGrant: only the owner-written agent file in store/', () => {
  const store = tmp('dl-store-')
  const file = (name: string, body: unknown, dir = store) => { const p = join(dir, name); writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body)); return p }
  it('grants the agent named by the file', () => {
    expect(loadDownloadGrant(file('egress-vendor-hosts-expert.json', { download_only: true, hosts: [] }), store)).toBe('expert')
  })
  it.each([
    ['false', { download_only: false }],
    ['a string', { download_only: 'true' }],
    ['missing', { hosts: ['a.b'] }],
    ['not JSON', 'nope'],
  ])('no grant when the key is %s', (_n, body) => {
    expect(loadDownloadGrant(file('egress-vendor-hosts-ops-finance.json', body), store)).toBeNull()
  })
  it('no grant from a file outside store/, under another name, relative, missing or a symlink', () => {
    const other = tmp('dl-other-')
    expect(loadDownloadGrant(file('egress-vendor-hosts-expert.json', { download_only: true }, other), store)).toBeNull()
    expect(loadDownloadGrant(file('vendor-expert.json', { download_only: true }), store)).toBeNull()
    expect(loadDownloadGrant('egress-vendor-hosts-expert.json', store)).toBeNull()
    expect(loadDownloadGrant(join(store, 'egress-vendor-hosts-nobody.json'), store)).toBeNull()
    const real = file('real.json', { download_only: true })
    symlinkSync(real, join(store, 'egress-vendor-hosts-linked.json'))
    expect(loadDownloadGrant(join(store, 'egress-vendor-hosts-linked.json'), store)).toBeNull()
    expect(loadDownloadGrant('', store)).toBeNull()
  })
})

describe('recordDownload: the counter and the warning', () => {
  const d = { tool: 'curl', host: 'example.org', path: '/f.pdf', queryLength: 12, out: '/x/f.pdf' }
  it('records without the query text, warns once at the threshold, once an hour, per agent', () => {
    const log = join(tmp('dl-log-'), 'dl.jsonl')
    const sent: string[] = []
    const t0 = Date.parse('2026-12-01T20:00:00Z')
    for (let i = 0; i < 3; i++) recordDownload(d, 'expert', 's1', (t: string) => sent.push(t), t0 + i * 1000, log, 3)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('expert')
    for (let i = 0; i < 5; i++) recordDownload(d, 'expert', 's1', (t: string) => sent.push(t), t0 + 10_000 + i, log, 3)
    expect(sent).toHaveLength(1)
    recordDownload(d, 'ops-finance', 's2', (t: string) => sent.push(t), t0 + 20_000, log, 3)
    expect(sent).toHaveLength(1)
    // An hour later the window and the brake have both moved on.
    for (let i = 0; i < 3; i++) recordDownload(d, 'expert', 's1', (t: string) => sent.push(t), t0 + 3700_000 + i, log, 3)
    expect(sent).toHaveLength(2)
    const lines = readFileSync(log, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
    expect(lines[0]).toEqual({ ts: '2026-12-01T20:00:00.000Z', agent: 'expert', session: 's1', tool: 'curl', host: 'example.org', path: '/f.pdf', query_len: 12, out: '/x/f.pdf' })
    expect(lines.filter((l) => l.alert)).toHaveLength(2)
  })
  it('throws when the record cannot be written', () => {
    const blocker = join(tmp('dl-block-'), 'file')
    writeFileSync(blocker, '')
    expect(() => recordDownload(d, 'expert', null, () => {}, Date.now(), join(blocker, 'dl.jsonl'))).toThrow()
  })
})

// A minimal approvals table: the columns the hook reads.
function approvalsDb(dir: string, rows: { agent: string, category: string, status: string, consumedAt: number | null }[]) {
  const p = join(dir, 'claudeclaw.db')
  const db = new DatabaseSync(p)
  db.exec('CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL, consumed_at INTEGER)')
  rows.forEach((r, i) => db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?)').run(`a${i}-${Math.random()}`, r.agent, r.category, r.status, r.consumedAt))
  db.close()
  return p
}

describe('the threshold: known project and owner approval', () => {
  const now = Date.parse('2026-12-01T20:00:00Z')
  const nowS = Math.floor(now / 1000)
  it('downloadHour counts this agent in the last hour and sees the warning line', () => {
    const log = join(tmp('dl-hour-'), 'dl.jsonl')
    writeFileSync(log, [
      { ts: new Date(now - 10_000).toISOString(), agent: 'expert' },
      { ts: new Date(now - 20_000).toISOString(), agent: 'expert' },
      { ts: new Date(now - 3700_000).toISOString(), agent: 'expert' },
      { ts: new Date(now - 10_000).toISOString(), agent: 'zara' },
      { ts: new Date(now - 5_000).toISOString(), agent: 'expert', alert: true },
    ].map((x) => JSON.stringify(x)).join('\n') + '\nnot json\n')
    expect(downloadHour('expert', now, log)).toEqual({ count: 2, alerted: true })
    expect(downloadHour('zara', now, log)).toEqual({ count: 1, alerted: false })
    expect(downloadHour('expert', now, join(dirname(log), 'missing.jsonl'))).toEqual({ count: 0, alerted: false })
    // Unreadable (or not a file): fail closed, the threshold holds.
    expect(downloadHour('expert', now, dirname(log)).count).toBe(Infinity)
    if (process.getuid?.() !== 0) {
      chmodSync(log, 0o200)
      expect(downloadHour('expert', now, log).count).toBe(Infinity)
      chmodSync(log, 0o600)
    }
  })
  it('bulkUntil takes a future mark of at most 7 days only', () => {
    const d = tmp('dl-until-')
    const f = (v: unknown) => { const p = join(d, `f${Math.random()}.json`); writeFileSync(p, JSON.stringify({ download_only: true, download_bulk_until: v })); return p }
    const in2h = new Date(now + 7200_000).toISOString()
    expect(bulkUntil(f(in2h), now)).toBe(Date.parse(in2h))
    expect(bulkUntil(f(new Date(now - 1000).toISOString()), now)).toBe(0)
    expect(bulkUntil(f(new Date(now + 8 * 86400_000).toISOString()), now)).toBe(0)
    expect(bulkUntil(f('holnap'), now)).toBe(0)
    expect(bulkUntil(f(12345), now)).toBe(0)
    expect(bulkUntil(join(d, 'missing.json'), now)).toBe(0)
  })
  it('bulkApproved needs an approved download_bulk of this agent, consumed within the hour', async () => {
    const dir = tmp('dl-db-')
    const db = approvalsDb(dir, [
      { agent: 'expert', category: 'download_bulk', status: 'approved', consumedAt: nowS - 600 },
      { agent: 'iris', category: 'download_bulk', status: 'approved', consumedAt: nowS - 7200 },
      { agent: 'zara', category: 'download_bulk', status: 'approved', consumedAt: null },
      { agent: 'ops-finance', category: 'email_send', status: 'approved', consumedAt: nowS - 60 },
      { agent: 'expert2', category: 'download_bulk', status: 'rejected', consumedAt: nowS - 60 },
    ])
    expect(await bulkApproved('expert', nowS, db)).toBe(true)
    expect(await bulkApproved('iris', nowS, db)).toBe(false)
    expect(await bulkApproved('zara', nowS, db)).toBe(false)
    expect(await bulkApproved('ops-finance', nowS, db)).toBe(false)
    expect(await bulkApproved('expert2', nowS, db)).toBe(false)
    expect(await bulkApproved('expert', nowS, join(dir, 'missing.db'))).toBe(false)
    const notDb = join(dir, 'not.db')
    writeFileSync(notDb, 'garbage')
    expect(await bulkApproved('expert', nowS, notDb)).toBe(false)
  })
})

describe('the hook end to end', () => {
  // The grant file has to sit in the repo's own store/ (that is the rule), under a name no real
  // agent has; it is removed afterwards.
  const agent = `dltest${process.pid}`
  const store = join(REPO, 'store')
  mkdirSync(store, { recursive: true })
  const grant = join(store, `egress-vendor-hosts-${agent}.json`)
  writeFileSync(grant, JSON.stringify({ download_only: true }))
  afterAll(() => rmSync(grant, { force: true }))
  const scratch = `/tmp/claude-${process.getuid?.() ?? 0}/${join(REPO, 'agents').replace(/[^A-Za-z0-9]/g, '-')}`
  const work = tmp('dl-hook-')
  // DNS stands in from a fixture: the tests run offline, and an internal answer is reproducible.
  const resolveFile = join(work, 'resolve.json')
  writeFileSync(resolveFile, JSON.stringify({
    'unlisted.example.com': ['93.184.216.34'],
    'youtu.be': ['142.250.180.14'],
    'inside.example.com': ['93.184.216.34', '192.168.1.10'],
    'meta.example.com': ['169.254.169.254'],
  }))
  const run = (command: string, env: Record<string, string> = {}) => spawnSync('node', [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: work, session_id: 'sess' }),
    encoding: 'utf-8',
    env: { ...process.env, BASH_EGRESS_AGENT_VENDOR_HOSTS: grant, BASH_EGRESS_DOWNLOAD_LOG: join(work, 'dl.jsonl'), BASH_EGRESS_BLOCK_LOG: join(work, 'blocks.jsonl'), BASH_EGRESS_VENDOR_HOSTS: join(work, 'none.json'), BASH_EGRESS_DOWNLOAD_NOTIFY: join(work, 'notify.sh'), BASH_EGRESS_APPROVALS_DB: join(work, 'no.db'), BASH_EGRESS_DOWNLOAD_RESOLVE: resolveFile, ...env },
  })
  const out = `${scratch}-${agent}/s1/scratchpad/f.pdf`

  it('lets the download through and records it', () => {
    const r = run(`curl -q -sS -o ${out} 'https://unlisted.example.com/f.pdf?k=v'`)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    const rec = JSON.parse(readFileSync(join(work, 'dl.jsonl'), 'utf-8').trim().split('\n').pop()!)
    expect(rec).toMatchObject({ agent, session: 'sess', tool: 'curl', host: 'unlisted.example.com', path: '/f.pdf', query_len: 3, out })
  })

  it('still denies the same host in any other shape', () => {
    const r = run(`curl -q -sS -H 'X: y' -o ${out} https://unlisted.example.com/f.pdf`)
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it.each([
    ['a name with one internal address', 'inside.example.com'],
    ['a name resolving to the metadata address', 'meta.example.com'],
    ['a name that does not resolve', 'nx.example.com'],
  ])('denies %s, and records nothing', (_n, host) => {
    const log = join(work, `resolve-${host}.jsonl`)
    const r = run(`curl -q -sS -o ${out} https://${host}/f.pdf`, { BASH_EGRESS_DOWNLOAD_LOG: log })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
    expect(existsSync(log)).toBe(false)
  })

  it('lets a redirect-following download through only with --proto-redir =https', () => {
    const ok = run(`curl -q -sSL --proto-redir =https -o ${out} https://unlisted.example.com/f.pdf`)
    expect(ok.status).toBe(0)
    expect(ok.stdout).toBe('')
    const bare = run(`curl -q -sSL -o ${out} https://unlisted.example.com/f.pdf`)
    expect(JSON.parse(bare.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it('denies the download for an agent without the grant', () => {
    const r = run(`curl -q -sS -o ${out} https://unlisted.example.com/f.pdf`, { BASH_EGRESS_AGENT_VENDOR_HOSTS: '' })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it('denies a curl download when the record cannot be written', () => {
    const blocker = join(work, 'blocker')
    writeFileSync(blocker, '')
    const r = run(`curl -q -sS -o ${out} https://unlisted.example.com/f.pdf`, { BASH_EGRESS_DOWNLOAD_LOG: join(blocker, 'dl.jsonl') })
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  })

  it('sends the warning through the notify command when the hour reaches the threshold', async () => {
    const log = join(work, 'busy.jsonl')
    const now = Date.now()
    writeFileSync(log, Array.from({ length: 29 }, (_, i) => JSON.stringify({ ts: new Date(now - 60_000 + i).toISOString(), agent, tool: 'curl', host: 'a.b' })).join('\n') + '\n')
    const marker = join(work, 'notified.txt')
    writeFileSync(join(work, 'notify.sh'), `printf '%s' "$1" > '${marker}'\n`)
    const r = run(`curl -q -o ${out} https://unlisted.example.com/f.pdf`, { BASH_EGRESS_DOWNLOAD_LOG: log })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    for (let i = 0; i < 50 && !existsSync(marker); i++) await new Promise((res) => setTimeout(res, 100))
    expect(readFileSync(marker, 'utf-8')).toContain(`${agent} ügynök az elmúlt órában 30 fájlt`)
  })

  // 30 downloads already in the hour: the threshold is reached.
  const fullHour = (name: string, who = agent) => {
    const log = join(work, name)
    const now = Date.now()
    writeFileSync(log, Array.from({ length: 30 }, (_, i) => JSON.stringify({ ts: new Date(now - 60_000 + i).toISOString(), agent: who, tool: 'curl', host: 'a.b' })).join('\n') + '\n')
    return log
  }
  const lastRecord = (log: string) => JSON.parse(readFileSync(log, 'utf-8').trim().split('\n').filter((l) => !l.includes('"alert"')).pop()!)

  it('past the threshold denies a curl download, says how to ask, and logs the reason', () => {
    const log = fullHour('over.jsonl')
    const r = run(`curl -q -o ${out} https://unlisted.example.com/f.pdf`, { BASH_EGRESS_DOWNLOAD_LOG: log })
    const o = JSON.parse(r.stdout).hookSpecificOutput
    expect(o.permissionDecision).toBe('deny')
    expect(o.permissionDecisionReason).toContain(`approval-request ${agent} download_bulk`)
    expect(o.permissionDecisionReason).toContain('download_bulk_until')
    expect(readFileSync(join(work, 'blocks.jsonl'), 'utf-8')).toContain('"reason":"download-threshold"')
    expect(readFileSync(log, 'utf-8').trim().split('\n')).toHaveLength(30)
  })

  it('past the threshold lets yt-dlp through on record, marked (it is free outside this class too)', () => {
    const log = fullHour('over-yt.jsonl')
    const r = run(`yt-dlp --ignore-config --no-plugin-dirs -o '${scratch}-${agent}/%(id)s.%(ext)s' https://youtu.be/abcdefghijk`, { BASH_EGRESS_DOWNLOAD_LOG: log })
    expect(r.stdout).toBe('')
    expect(lastRecord(log)).toMatchObject({ tool: 'yt-dlp', over_threshold: true })
  })

  it('past the threshold passes with an owner approval consumed within the hour', () => {
    const log = fullHour('over-appr.jsonl')
    const db = approvalsDb(tmp('dl-hook-db-'), [{ agent, category: 'download_bulk', status: 'approved', consumedAt: Math.floor(Date.now() / 1000) - 300 }])
    const r = run(`curl -q -o ${out} https://unlisted.example.com/f.pdf`, { BASH_EGRESS_DOWNLOAD_LOG: log, BASH_EGRESS_APPROVALS_DB: db })
    expect(r.stdout).toBe('')
    expect(lastRecord(log)).toMatchObject({ tool: 'curl', excused: 'approval' })
  })

  it('past the threshold passes for a known bulk project marked in the agent file', () => {
    const bulkAgent = `dltestb${process.pid}`
    const bulkGrant = join(store, `egress-vendor-hosts-${bulkAgent}.json`)
    writeFileSync(bulkGrant, JSON.stringify({ download_only: true, download_bulk_until: new Date(Date.now() + 3600_000).toISOString() }))
    try {
      const log = fullHour('over-proj.jsonl', bulkAgent)
      const r = run(`curl -q -o ${scratch}-${bulkAgent}/f.pdf https://unlisted.example.com/f.pdf`, { BASH_EGRESS_DOWNLOAD_LOG: log, BASH_EGRESS_AGENT_VENDOR_HOSTS: bulkGrant })
      expect(r.stdout).toBe('')
      expect(lastRecord(log)).toMatchObject({ agent: bulkAgent, excused: 'project' })
    } finally { rmSync(bulkGrant, { force: true }) }
  })
})
