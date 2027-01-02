// The mailbox owner measured the wire shape Graph returns for the configured resource with two read-only requests:
// the raw exact Graph origin and version, the configured mailbox with a literal at-sign, the configured folder as a
// quoted OData key, and one opaque token as the only query key. No identifier or token value was kept, so every
// mailbox, folder and token below is invented. Nothing here is or asserts a real Graph invocation: the owner measured
// the wire, these synthetic tests measure the local handling of it. They go through the public functions with an
// injected transport, and once through the real CLI, state and client behind a synthetic Graph wrapper. No
// credentials, no network, no mocked state or client and no private helper.
import { describe, expect, it, vi, type Mock } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchMailDeltaRound, validateMailDeltaCursor, type MailDeltaPage, type MailDeltaTarget, type MailDeltaTransport } from '../graph-mail-delta-client.js'
import { runGraphMailDeltaCli, type GraphMailDeltaServices } from '../graph-mail-delta-cli.js'

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const ROOT = 'https://graph.microsoft.com/v1.0'
const INITIAL_QUERY = '?changeType=created&$select=id,receivedDateTime&$top=200'
// Invented opaque bytes: escapes that survive only if nothing is decoded or re-encoded on the way through.
const TOKEN = 'invented-opaque_token~%2B%2F%3D=='
const USER = 'invented.alias@example.invalid'
const target: MailDeltaTarget = { mailbox: USER, folder: 'inbox' }

/** The canonical first request of a target, built the way it always was. */
const initialRequest = (of: MailDeltaTarget): string =>
  `/users/${encodeURIComponent(of.mailbox)}/mailFolders/${encodeURIComponent(of.folder)}/messages/delta${INITIAL_QUERY}`
/** The exact spellings of the one configured resource, relative to the Graph origin. Only the last was measured. */
const spellings: Record<string, string> = {
  'canonical encoded mailbox and slash folder': 'v1.0/users/invented.alias%40example.invalid/mailFolders/inbox/messages/delta',
  'literal at-sign and slash folder': 'v1.0/users/invented.alias@example.invalid/mailFolders/inbox/messages/delta',
  'encoded mailbox and quoted folder': `v1.0/users/invented.alias%40example.invalid/mailFolders('inbox')/messages/delta`,
  'measured literal at-sign and quoted folder': `v1.0/users/invented.alias@example.invalid/mailFolders('inbox')/messages/delta`,
}
const MEASURED = 'measured literal at-sign and quoted folder'

const page = (body: unknown): MailDeltaPage => ({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)) })
const candidate = (id: string): Record<string, unknown> => ({ id, receivedDateTime: '2026-01-01T10:00:00Z' })
const address = (path: string, query: string): string => `https://graph.microsoft.com/${path}${query}`
const skip = (path: string, token = TOKEN): string => address(path, `?$skiptoken=${token}`)
const delta = (path: string, token = TOKEN): string => address(path, `?$deltatoken=${token}`)
/** The measured path as a link without its query. */
const measured = address(spellings[MEASURED], '')
/** A user and a mail-folder key as Graph writes them, with no query. */
const resource = (user: string, key: string): string => `https://graph.microsoft.com/v1.0/users/${user}/mailFolders${key}/messages/delta`
const quoted = (folder: string): string => `('${folder}')`
/** What a validated link becomes as the client request: the origin and version removed, every other byte kept. */
const requestOf = (link: string): string => link.slice(ROOT.length)
const clientPath = (path: string): string => path.slice('v1.0'.length)

/** A transport that answers the given pages in order. */
const serving = (...pages: MailDeltaPage[]): Mock<MailDeltaTransport> => {
  const fetchPage = vi.fn<MailDeltaTransport>()
  pages.forEach((next) => fetchPage.mockResolvedValueOnce(next))
  return fetchPage
}
const requests = (fetchPage: Mock<MailDeltaTransport>): string[] => fetchPage.mock.calls.map(([path]) => path)
/** The round must fail with exactly one fixed code and carry no other detail. */
const expectFailure = async (round: Promise<unknown>): Promise<void> => {
  const failure: unknown = await round.then(() => undefined, (caught: unknown) => caught)
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toBe(UNAVAILABLE)
  expect({ ...(failure as Error) }).toEqual({})
  expect((failure as Error).cause).toBeUndefined()
}
const expectCursorFailure = (of: MailDeltaTarget, cursor: string): void => {
  let failure: unknown
  try { validateMailDeltaCursor(of, cursor) } catch (caught) { failure = caught }
  expect(failure).toBeInstanceOf(Error)
  expect((failure as Error).message).toBe(UNAVAILABLE)
  expect({ ...(failure as Error) }).toEqual({})
}

/** One resource spelling is accepted in every role a link plays, and each link reaches the transport byte for byte. */
const expectAccepted = async (of: MailDeltaTarget, path: string): Promise<void> => {
  // Stored cursor: validated on its own, then sent as the first request of the resumed round.
  expect(() => validateMailDeltaCursor(of, delta(path))).not.toThrow()
  const resumed = serving(page({ value: [], '@odata.deltaLink': delta(path, 'newer') }))
  expect(await fetchMailDeltaRound(of, delta(path), resumed)).toEqual({ entries: [], deltaLink: delta(path, 'newer') })
  expect(requests(resumed)).toEqual([requestOf(delta(path))])
  // Next link of one page and final link of the next.
  const paged = serving(
    page({ value: [candidate('a')], '@odata.nextLink': skip(path) }),
    page({ value: [candidate('b')], '@odata.deltaLink': delta(path, 'later') }),
  )
  const round = await fetchMailDeltaRound(of, null, paged)
  expect(round).toEqual({ entries: [{ id: 'a', kind: 'candidate' }, { id: 'b', kind: 'candidate' }], deltaLink: delta(path, 'later') })
  // The first outbound request is still built in the canonical slash spelling; the rest is not rebuilt at all.
  expect(requests(paged)).toEqual([initialRequest(of), `${clientPath(path)}?$skiptoken=${TOKEN}`])
  expect(requestOf(skip(path))).toBe(`${clientPath(path)}?$skiptoken=${TOKEN}`)
}

/** Offers one link in every role it could play, each with the token that role asks for, so only the path or the query
 * under test can be what refuses it: a stored cursor (before any transport call), a final link and a next link. */
const expectRefused = async (of: MailDeltaTarget, withoutQuery: string, suffix = '?$deltatoken=x'): Promise<void> => {
  const asDelta = `${withoutQuery}${suffix}`
  const idle = vi.fn<MailDeltaTransport>()
  await expectFailure(fetchMailDeltaRound(of, asDelta, idle))
  expect(idle).not.toHaveBeenCalled()
  expectCursorFailure(of, asDelta)
  const final = serving(page({ value: [], '@odata.deltaLink': asDelta }))
  await expectFailure(fetchMailDeltaRound(of, null, final))
  expect(final).toHaveBeenCalledTimes(1)
  const next = serving(page({ value: [], '@odata.nextLink': `${withoutQuery}${suffix.replace('$deltatoken', '$skiptoken')}` }))
  await expectFailure(fetchMailDeltaRound(of, null, next))
  expect(next).toHaveBeenCalledTimes(1)
}

describe('the four exact spellings of the configured resource', () => {
  it.each(Object.entries(spellings))('accepts the %s spelling as next link, final link and stored cursor', async (_label, path) => {
    await expectAccepted(target, path)
  })

  it('drains a page chain that changes its spelling from page to page, keeping every link exactly as returned', async () => {
    const chain = Object.values(spellings)
    const tokens = ['page-0', 'page-1', 'page-2']
    const fetchPage = serving(
      ...chain.slice(0, -1).map((path, index) => page({ value: [candidate(`m${index}`)], '@odata.nextLink': skip(path, tokens[index]) })),
      page({ value: [], '@odata.deltaLink': delta(chain[3], 'end') }),
    )
    const round = await fetchMailDeltaRound(target, null, fetchPage)
    expect(round.entries.map((entry) => entry.id)).toEqual(['m0', 'm1', 'm2'])
    expect(round.deltaLink).toBe(delta(chain[3], 'end'))
    expect(requests(fetchPage)).toEqual([
      initialRequest(target),
      ...chain.slice(0, -1).map((path, index) => `${clientPath(path)}?$skiptoken=${tokens[index]}`),
    ])
  })

  it('keeps every query byte of a measured link: the token escapes and any other option alike', async () => {
    const query = `?$deltatoken=${TOKEN}&$select=id,receivedDateTime&$filter=lastModifiedDateTime%20ge%202026-01-01T00%3A00%3A00Z`
    // Final link of an initial round, then the same link as the stored cursor of the next one.
    for (const path of Object.values(spellings)) {
      const link = address(path, query)
      const first = serving(page({ value: [], '@odata.deltaLink': link }))
      expect((await fetchMailDeltaRound(target, null, first)).deltaLink).toBe(link)
      const second = serving(page({ value: [], '@odata.deltaLink': link }))
      expect((await fetchMailDeltaRound(target, link, second)).deltaLink).toBe(link)
      expect([requests(first), requests(second)]).toEqual([[initialRequest(target)], [requestOf(link)]])
    }
    // Next links carry the same opaque bytes under their own token.
    for (const path of Object.values(spellings)) {
      const link = address(path, query.replace('$deltatoken', '$skiptoken'))
      const fetchPage = serving(page({ value: [], '@odata.nextLink': link }), page({ value: [], '@odata.deltaLink': delta(path) }))
      await fetchMailDeltaRound(target, null, fetchPage)
      expect(requests(fetchPage)).toEqual([initialRequest(target), requestOf(link)])
    }
  })

  it('is still stopped as soon as a page loop repeats a request, whichever spelling it rotates through', async () => {
    const chain = Object.values(spellings)
    const fetchPage = vi.fn<MailDeltaTransport>().mockImplementation(async () =>
      page({ value: [], '@odata.nextLink': skip(chain[(fetchPage.mock.calls.length - 1) % chain.length], 'same') }))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage))
    // One request per spelling, each with the same token; the repeat is refused before it is issued.
    expect(requests(fetchPage)).toEqual([initialRequest(target), ...chain.map((path) => `${clientPath(path)}?$skiptoken=same`)])
  })

  it('keeps refusing the encoded mailbox letter of a plain configured mailbox', async () => {
    // Never measured, and the reason no percent-decoding equivalence may be introduced.
    const box: MailDeltaTarget = { mailbox: 'user', folder: 'inbox' }
    await expectRefused(box, 'https://graph.microsoft.com/v1.0/users/u%73er/mailFolders/inbox/messages/delta')
    await expectRefused(box, resource('u%73er', quoted('inbox')))
    await expectAccepted(box, `v1.0/users/user/mailFolders('inbox')/messages/delta`)
  })

  it.each([
    ['a dot mailbox', { mailbox: '.', folder: 'inbox' }],
    ['a dot-dot mailbox', { mailbox: '..', folder: 'inbox' }],
    ['a dot folder', { mailbox: USER, folder: '.' }],
    ['a dot-dot folder', { mailbox: USER, folder: '..' }],
  ])('refuses %s before any transport call, whatever spelling a page would use', async (_label, of) => {
    const fetchPage = serving(page({ value: [], '@odata.deltaLink': delta(spellings[MEASURED]) }))
    await expectFailure(fetchMailDeltaRound(of, null, fetchPage))
    expect(fetchPage).not.toHaveBeenCalled()
    expectCursorFailure(of, delta(spellings[MEASURED]))
  })
})

describe('a configured mailbox without an at-sign', () => {
  const plain: MailDeltaTarget = { mailbox: 'invented-mailbox', folder: 'inbox' }
  it.each([
    ['canonical slash folder', 'v1.0/users/invented-mailbox/mailFolders/inbox/messages/delta'],
    ['quoted folder', `v1.0/users/invented-mailbox/mailFolders('inbox')/messages/delta`],
  ])('accepts the %s spelling as next link, final link and stored cursor', async (_label, path) => {
    await expectAccepted(plain, path)
  })
  it.each([
    ['an at-sign added to the mailbox', resource('invented-mailbox@example.invalid', quoted('inbox'))],
    ['an encoded at-sign added to the mailbox', resource('invented-mailbox%40example.invalid', quoted('inbox'))],
  ])('refuses %s', async (_label, withoutQuery) => {
    await expectRefused(plain, withoutQuery)
  })
})

describe('a configured folder containing an apostrophe', () => {
  const own: MailDeltaTarget = { mailbox: USER, folder: "O'Brien" }
  it.each([
    ['canonical slash folder', `v1.0/users/invented.alias%40example.invalid/mailFolders/O'Brien/messages/delta`],
    ['literal at-sign and slash folder', `v1.0/users/invented.alias@example.invalid/mailFolders/O'Brien/messages/delta`],
    ['quoted folder with the apostrophe doubled', `v1.0/users/invented.alias%40example.invalid/mailFolders('O''Brien')/messages/delta`],
    ['measured spelling with the apostrophe doubled', `v1.0/users/invented.alias@example.invalid/mailFolders('O''Brien')/messages/delta`],
  ])('accepts the %s spelling as next link, final link and stored cursor', async (_label, path) => {
    await expectAccepted(own, path)
  })
  it.each([
    ['an unescaped apostrophe', `('O'Brien')`],
    ['an apostrophe escaped four times', `('O''''Brien')`],
    ['a doubled apostrophe after the name', `('O''Brien'')`],
    ['a doubled apostrophe in a longer name', `('O''Brien's')`],
    ['a backslash-escaped apostrophe', `('O\\'Brien')`],
  ])('refuses %s in the quoted key', async (_label, key) => {
    await expectRefused(own, resource(USER, key))
    await expectRefused(own, resource('invented.alias%40example.invalid', key))
  })
  it('never reads a doubled apostrophe as a folder that merely shares the letters around it', async () => {
    for (const folder of ['O', "O'Brie", "O''Brien", 'OBrien', "'Brien"]) {
      await expectRefused({ mailbox: 'user', folder }, resource('user', `('O''Brien')`))
    }
  })
})

describe('a configured folder that needs encoding inside the quotes', () => {
  it.each([
    ['a space', { mailbox: 'user', folder: 'Junk Email' }, 'Junk%20Email'],
    ['an at-sign', { mailbox: 'user', folder: 'team@folder' }, 'team%40folder'],
    ['non-ASCII text', { mailbox: 'user', folder: 'café' }, 'caf%C3%A9'],
    ['parentheses', { mailbox: 'user', folder: 'a(b)c' }, 'a(b)c'],
  ])('keeps the segment encoding of %s', async (_label, of, written) => {
    await expectAccepted(of, `v1.0/users/user/mailFolders('${written}')/messages/delta`)
  })
  it.each([
    ['a raw space', { mailbox: 'user', folder: 'Junk Email' }, 'Junk Email'],
    ['a plus sign for a space', { mailbox: 'user', folder: 'Junk Email' }, 'Junk+Email'],
    ['a literal at-sign where the folder has an escape', { mailbox: 'user', folder: 'team@folder' }, 'team@folder'],
    ['lower-case hex digits', { mailbox: 'user', folder: 'café' }, 'caf%c3%a9'],
    ['raw non-ASCII text', { mailbox: 'user', folder: 'café' }, 'café'],
    ['escaped parentheses', { mailbox: 'user', folder: 'a(b)c' }, 'a%28b%29c'],
  ])('refuses %s', async (_label, of, written) => {
    await expectRefused(of, resource('user', quoted(written)))
  })
})

/** Paths of the measured shape that name something else, or the same thing written a way nobody measured. */
const hostilePaths = (): Array<[string, string]> => {
  const rest = measured.slice(ROOT.length)
  return [
    // Another mailbox in the measured spelling.
    ['another mailbox with a literal at-sign', resource('other.alias@example.invalid', quoted('inbox'))],
    ['another mailbox with an encoded at-sign', resource('other.alias%40example.invalid', quoted('inbox'))],
    ['another domain', resource('invented.alias@example.other', quoted('inbox'))],
    ['a subaddress on the mailbox', resource('invented.alias+tag@example.invalid', quoted('inbox'))],
    ['the mailbox extended', resource('invented.alias@example.invalid.extra.invalid', quoted('inbox'))],
    ['the mailbox with a letter changed', resource('invented.aliaS@example.invalid', quoted('inbox'))],
    // Another folder in the measured spelling.
    ['another quoted folder', resource(USER, quoted('archive'))],
    ['another slash folder', resource(USER, '/archive')],
    ['another quoted folder under the encoded mailbox', resource('invented.alias%40example.invalid', quoted('archive'))],
    // A suffix after the collection.
    ['a segment after delta', `${measured}/more`],
    ['text glued to delta', measured.replace('/delta', '/deltax')],
    ['a file extension after delta', measured.replace('/delta', '/delta.json')],
    ['a trailing slash after delta', `${measured}/`],
    ['the collection without delta', measured.replace('/messages/delta', '/messages')],
    ['the collection without messages', measured.replace('/messages/delta', '')],
    ['a closing parenthesis after delta', `${measured})`],
    ['a closing quote after delta', `${measured}')`],
    ['a me segment before the user', measured.replace('/v1.0/', '/v1.0/me/')],
    // Quote injection and doubled apostrophes.
    ['a doubled closing quote', resource(USER, `('inbox'')`)],
    ['a doubled opening quote', resource(USER, `(''inbox')`)],
    ['a missing closing quote', resource(USER, `('inbox)`)],
    ['a missing opening quote', resource(USER, `(inbox')`)],
    ['an apostrophe doubled inside the folder', resource(USER, `('inbo''x')`)],
    ['an apostrophe doubled around the folder', resource(USER, `(''inbox'')`)],
    ['two quoted keys', resource(USER, `('inbox'),('archive')`)],
    ['a key without quotes', resource(USER, '(inbox)')],
    ['a quoted collection', measured.replace('/messages/delta', "/messages('delta')")],
    // Extra raw slashes.
    ['a doubled slash before messages', measured.replace('/messages', '//messages')],
    ['a doubled slash after the mailbox', measured.replace('/mailFolders', '//mailFolders')],
    ['a slash before the quoted key', resource(USER, `/('inbox')`)],
    ['a slash on each side of the quoted key', resource(USER, `/'inbox'/`)],
    ['a slash inside the quotes', resource(USER, `('inbox/')`)],
    // Malformed or re-encoded escapes.
    ['a short escape in the mailbox', resource('invented.alias%40example.inval%7', quoted('inbox'))],
    ['a non-hex escape in the folder', resource(USER, `('inbo%zz')`)],
    ['a bare percent in the folder', resource(USER, `('inbox%')`)],
    ['a double-encoded at-sign', resource('invented.alias%2540example.invalid', quoted('inbox'))],
    ['lower-case hex digits for the at-sign', resource('invented.alias%4aexample.invalid', quoted('inbox'))],
    ['escaped parentheses and quotes', measured.replace("('inbox')", '%28%27inbox%27%29')],
    ['an escaped folder letter', resource(USER, `('%69nbox')`)],
    ['an escaped collection letter', measured.replace('/delta', '/%64elta')],
    // Characters a URL parser would tidy away.
    ['a backslash in the path', measured.replace('/messages', '\\messages')],
    ['a control character in the path', measured.replace('/messages', '/\nmessages')],
    ['a fragment before the query', `${measured}#`],
    // A quoted user key: broad OData users(...) was never measured.
    ['a quoted user key with an encoded at-sign', `https://graph.microsoft.com/v1.0/users('invented.alias%40example.invalid')/mailFolders${quoted('inbox')}/messages/delta`],
    ['a quoted user key with a literal at-sign', `https://graph.microsoft.com/v1.0/users('invented.alias@example.invalid')/mailFolders${quoted('inbox')}/messages/delta`],
    ['a quoted user key with a slash folder', `https://graph.microsoft.com/v1.0/users('invented.alias@example.invalid')/mailFolders/inbox/messages/delta`],
    // Case and identifier substitutions: never measured.
    ['a capitalised folder', resource(USER, quoted('Inbox'))],
    ['an upper-cased folder', resource(USER, quoted('INBOX'))],
    ['a capitalised mailFolders segment', measured.replace('/mailFolders', '/MailFolders')],
    ['a lower-cased mailFolders segment', measured.replace('/mailFolders', '/mailfolders')],
    ['an upper-cased users segment', `https://graph.microsoft.com/v1.0/Users/${rest.slice('/users/'.length)}`],
    ['a capitalised collection', measured.replace('/messages', '/Messages')],
    ['a capitalised delta', measured.replace('/delta', '/Delta')],
    ['a capitalised mailbox with a literal at-sign', resource('Invented.alias@example.invalid', quoted('inbox'))],
    ['a capitalised mailbox with an encoded at-sign', resource('Invented.alias%40example.invalid', quoted('inbox'))],
    ['a capitalised domain', resource('invented.alias@example.Invalid', quoted('inbox'))],
    ['a folder GUID instead of its name', resource(USER, quoted('12345678-1234-1234-1234-123456789abc'))],
    ['a folder identifier instead of its name', resource(USER, quoted('AAMkAGludmVudGVkLWZvbGRlci1pZGVudGlmaWVyAAApAAA'))],
    ['a mailbox object identifier instead of its address', resource('87654321-4321-4321-4321-cba987654321', quoted('inbox'))],
  ]
}

describe('what the measured spelling must not be stretched to', () => {
  it.each(hostilePaths())('refuses %s as stored cursor, final link and next link', async (_label, withoutQuery) => {
    await expectRefused(target, withoutQuery)
  })

  // Each of these would read as one well-formed token query if the character after the path were simply dropped:
  // the path must end there or be followed by a question mark, nothing else.
  it.each<[string, string]>([
    ['a slash', `${measured}/`],
    ['a letter', `${measured}x`],
    ['an ampersand', `${measured}&`],
  ])('refuses %s between the measured path and its token query', async (_label, withoutQuery) => {
    await expectRefused(target, withoutQuery, '$deltatoken=x')
  })

  /** The measured path behind an origin or version that a URL parser would merely normalise into the real one. */
  const origins = (): Array<[string, string]> => {
    const rest = `/users/${USER}/mailFolders${quoted('inbox')}/messages/delta`
    return [
      ['a look-alike host', `https://graph.microsoft.com.example.invalid/v1.0${rest}`],
      ['a trailing-dot host', `https://graph.microsoft.com./v1.0${rest}`],
      ['an upper-case scheme and host', `HTTPS://GRAPH.MICROSOFT.COM/v1.0${rest}`],
      ['plain http', `http://graph.microsoft.com/v1.0${rest}`],
      ['the default port', `https://graph.microsoft.com:443/v1.0${rest}`],
      ['another port', `https://graph.microsoft.com:8443/v1.0${rest}`],
      ['an empty port', `https://graph.microsoft.com:/v1.0${rest}`],
      ['userinfo before the host', `https://graph.microsoft.com@other.invalid/v1.0${rest}`],
      ['the raw-at mailbox as userinfo', `https://${USER}@graph.microsoft.com/v1.0${rest}`],
      ['the encoded mailbox as userinfo', `https://invented.alias%40example.invalid@graph.microsoft.com/v1.0${rest}`],
      ['the origin as userinfo of a host named v1.0', `https://graph.microsoft.com@v1.0${rest}`],
      ['a query in place of the version', `https://graph.microsoft.com?v1.0${rest}`],
      ['the beta version', `https://graph.microsoft.com/beta${rest}`],
      ['another version', `https://graph.microsoft.com/v1.1${rest}`],
      ['a missing version', `https://graph.microsoft.com${rest}`],
      ['an escaped version', `https://graph.microsoft.com/v%31.0${rest}`],
      ['an upper-case version', `https://graph.microsoft.com/V1.0${rest}`],
      ['a scheme-relative link', `//graph.microsoft.com/v1.0${rest}`],
      ['the origin inside a foreign path', `https://other.invalid/https://graph.microsoft.com/v1.0${rest}`],
      ['a doubled slash before the version', `https://graph.microsoft.com//v1.0${rest}`],
    ]
  }
  it.each(origins())('refuses %s', async (_label, withoutQuery) => {
    await expectRefused(target, withoutQuery)
  })

  /** Query defects on the measured path itself; the token parser is exactly what it was. */
  const queries = (): Array<[string, string]> => [
    ['no query', ''],
    ['an empty query', '?'],
    ['a doubled question mark', '??$deltatoken=x'],
    ['both tokens', '?$deltatoken=x&$skiptoken=y'],
    ['a duplicated token', '?$deltatoken=a&$deltatoken=b'],
    ['an empty token', '?$deltatoken='],
    ['a token without a value', '?$deltatoken'],
    ['an encoded token name', '?%24deltatoken=x'],
    ['an upper-case token name', '?$DELTATOKEN=x'],
    ['an encoded alias hiding the other token', '?$deltatoken=x&%24skiptoken=y'],
    ['a bare percent', '?$deltatoken=100%'],
    ['a short escape', '?$deltatoken=%2'],
    ['a non-hex escape', '?$deltatoken=%zz'],
    ['an invalid UTF-8 escape', '?$deltatoken=%FF'],
    ['a fragment', '?$deltatoken=x#fragment'],
    ['a backslash', '?$deltatoken=a\\b'],
    ['a space', '?$deltatoken=a b'],
    ['a non-ASCII character', '?$deltatoken=aéb'],
    ['a trailing newline', '?$deltatoken=x\n'],
  ]
  it.each(queries())('refuses %s on the measured path', async (_label, suffix) => {
    await expectRefused(target, measured, suffix)
  })
})

describe('local handling of the measured shape in the real CLI, state and client', () => {
  it('bootstraps an empty snapshot, repeats the pending batch without another fetch, is acknowledged exactly and then prints SKIP', async () => {
    // A fresh private directory: mkdtempSync creates it for this owner only, which is asserted rather than assumed.
    const stateDir = mkdtempSync(join(realpathSync(tmpdir()), 'mail-delta-observed-shape-'))
    const identity = { tenantId: 'invented-tenant', clientId: 'invented-client', mailbox: USER }
    const link = (token: string): string => `${measured}?$deltatoken=${token}`
    const firstToken = 'invented-first-opaque%2Btoken%3D'
    const secondToken = 'invented-second-opaque_token~2'
    const snapshots = [link(firstToken), link(secondToken)]
    // The one synthetic part: a stand-in for the Graph wrapper that answers every call from a fresh real Response.
    const graphFetch = vi.fn<GraphMailDeltaServices['graphFetch']>()
    graphFetch.mockImplementation(async (_path, init) => init.consumeResponse(
      new Response(JSON.stringify({ value: [], '@odata.deltaLink': snapshots[graphFetch.mock.calls.length - 1] })), init.signal,
    ))
    const services: GraphMailDeltaServices = { loadCredentials: () => identity, graphFetch }
    const args = ['--state-dir', stateDir]
    const paths = (): string[] => graphFetch.mock.calls.map(([path]) => path)
    try {
      expect(statSync(stateDir).mode & 0o777).toBe(0o700)
      // The first empty snapshot still bootstraps, although its final link is in the measured spelling.
      const first = await runGraphMailDeltaCli(['check', ...args], services)
      expect(first).toEqual({
        code: 0,
        stdout: expect.stringMatching(/^MAIL_DELTA_PENDING batch=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} kind=bootstrap count=0\nACTION: run the ordinary complete mailbox check now; acknowledge this batch with ack --batch only after that check completed successfully\.$/),
        stderr: '',
      })
      // The first outbound request is the canonical slash spelling; nothing was sent for the measured link yet.
      expect(paths()).toEqual([initialRequest(target)])
      expect(graphFetch.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error', prefix: 'graph-mail-delta' })
      // A repeated check, and a pending query, repeat that batch without another fetch.
      expect(await runGraphMailDeltaCli(['check', ...args], services)).toEqual(first)
      expect(await runGraphMailDeltaCli(['pending', ...args], services)).toEqual({ code: 0, stdout: first.stdout, stderr: '' })
      expect(graphFetch).toHaveBeenCalledTimes(1)
      // Only the exact batch acknowledges it.
      const batch = /batch=([0-9a-f-]{36})/.exec(first.stdout)?.[1]
      expect(batch).toBeTruthy()
      expect(await runGraphMailDeltaCli(['ack', ...args, '--batch', '00000000-0000-4000-8000-000000000000'], services)).toEqual({ code: 1, stdout: '', stderr: 'MAIL_DELTA_ACK_MISMATCH' })
      expect(graphFetch).toHaveBeenCalledTimes(1)
      expect(await runGraphMailDeltaCli(['ack', ...args, '--batch', batch!], services)).toEqual({ code: 0, stdout: 'MAIL_DELTA_ACKNOWLEDGED', stderr: '' })
      // The next check resumes from the stored measured link, byte for byte, and an empty delta prints exactly SKIP.
      expect(await runGraphMailDeltaCli(['check', ...args], services)).toEqual({ code: 0, stdout: 'SKIP', stderr: '' })
      expect(paths()).toEqual([initialRequest(target), requestOf(snapshots[0])])
      expect(graphFetch).toHaveBeenCalledTimes(2)
      // Two synthetic Graph calls in total; the committed cursor is the second measured link, unchanged.
      const stored = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')) as { committed: { cursor: string }; pending: unknown }
      expect({ cursor: stored.committed.cursor, pending: stored.pending }).toEqual({ cursor: snapshots[1], pending: null })
      expect(readdirSync(stateDir)).toEqual(['state.json'])
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
