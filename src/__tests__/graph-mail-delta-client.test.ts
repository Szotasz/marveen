// Behaviour of the bounded synthetic Graph mail-delta client. Everything here goes through the
// public function with an injected transport; no private helper is exercised directly.
import { afterEach, describe, it, expect, vi, type Mock } from 'vitest'
import { fetchMailDeltaRound, type MailDeltaFetchOptions, type MailDeltaLimits, type MailDeltaPage, type MailDeltaTarget, type MailDeltaTransport } from '../graph-mail-delta-client.js'

const UNAVAILABLE = 'MAIL_DELTA_UNAVAILABLE'
const EXPIRED = 'MAIL_DELTA_CURSOR_EXPIRED'
const origin = 'https://graph.microsoft.com/v1.0'
const path = '/users/user/mailFolders/inbox/messages/delta'
const resource = `${origin}${path}`
const initial = `${path}?changeType=created&$select=id,receivedDateTime&$top=200`
const target: MailDeltaTarget = { mailbox: 'user', folder: 'inbox' }

const page = (body: unknown, overrides: Partial<MailDeltaPage> = {}): MailDeltaPage =>
  ({ status: 200, body, bytes: Buffer.byteLength(JSON.stringify(body)), ...overrides })
const candidate = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ id, receivedDateTime: '2026-01-01T10:00:00Z', ...extra })
const finalPage = (value: unknown[] = [], token = 'end'): MailDeltaPage =>
  page({ value, '@odata.deltaLink': `${resource}?$deltatoken=${token}` })
const intermediatePage = (value: unknown[] = [], token: string): MailDeltaPage =>
  page({ value, '@odata.nextLink': `${resource}?$skiptoken=${token}` })

/** A transport that answers the given pages in order. */
const serving = (...pages: MailDeltaPage[]): Mock<MailDeltaTransport> => {
  const fetchPage = vi.fn<MailDeltaTransport>()
  pages.forEach((next) => fetchPage.mockResolvedValueOnce(next))
  return fetchPage
}
const requests = (fetchPage: Mock<MailDeltaTransport>): string[] => fetchPage.mock.calls.map(([requested]) => requested)
const optionsOf = (fetchPage: Mock<MailDeltaTransport>, call: number): MailDeltaFetchOptions => fetchPage.mock.calls[call][1]

const failureOf = async (round: Promise<unknown>): Promise<Error> => {
  const failure: unknown = await round.then(() => undefined, (caught: unknown) => caught)
  expect(failure).toBeInstanceOf(Error)
  return failure as Error
}
/** The round must fail with exactly one fixed code and carry no other detail. */
const expectFailure = async (round: Promise<unknown>, message: string): Promise<void> => {
  const failure = await failureOf(round)
  expect(failure.message).toBe(message)
  expect({ ...failure }).toEqual({})
  expect(failure.cause).toBeUndefined()
  expect(failure.name).toBe('Error')
}

afterEach(() => vi.useRealTimers())

describe('legitimate rounds', () => {
  it('bootstraps from the constructed relative request and returns the final page', async () => {
    const fetchPage = serving(finalPage([candidate('m1'), { id: 'm2', isRead: false }]))
    const round = await fetchMailDeltaRound(target, null, fetchPage)
    expect(round).toEqual({ entries: [{ id: 'm1', kind: 'candidate' }, { id: 'm2', kind: 'read-state' }], deltaLink: `${resource}?$deltatoken=end` })
    expect(requests(fetchPage)).toEqual([initial])
    expect(optionsOf(fetchPage, 0)).toEqual({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal), maxBytes: 4194304 })
  })

  it('drains every page in event order, keeping duplicates, and budgets each call by the bytes received so far', async () => {
    const first = intermediatePage([candidate('a'), { id: 'b', '@removed': { reason: 'deleted' } }, candidate('a')], 'two')
    const middle = intermediatePage([], 'three')
    const last = finalPage([{ id: 'c', isRead: true }], 'next')
    const fetchPage = serving(first, middle, last)
    const round = await fetchMailDeltaRound(target, null, fetchPage)
    expect(round.entries).toEqual([
      { id: 'a', kind: 'candidate' }, { id: 'b', kind: 'removed' }, { id: 'a', kind: 'candidate' }, { id: 'c', kind: 'read-state' },
    ])
    expect(round.deltaLink).toBe(`${resource}?$deltatoken=next`)
    expect(requests(fetchPage)).toEqual([initial, `${path}?$skiptoken=two`, `${path}?$skiptoken=three`])
    const [firstCall, secondCall, thirdCall] = fetchPage.mock.calls
    expect(firstCall[1].maxBytes).toBe(4194304)
    expect(secondCall[1].maxBytes).toBe(4194304 - first.bytes)
    expect(thirdCall[1].maxBytes).toBe(4194304 - first.bytes - middle.bytes)
    for (const [, call] of fetchPage.mock.calls) {
      expect(call).toMatchObject({ method: 'GET', redirect: 'error' })
      expect(call.signal).toBe(firstCall[1].signal)
    }
  })

  it('resumes from a stored delta link, forwarding its opaque query bytes untouched', async () => {
    const stored = `${resource}?$deltatoken=abc%2Bdef%3D==$select&$select=id,receivedDateTime`
    const fetchPage = serving(finalPage([candidate('later')], 'newer'))
    const round = await fetchMailDeltaRound(target, stored, fetchPage)
    expect(round).toEqual({ entries: [{ id: 'later', kind: 'candidate' }], deltaLink: `${resource}?$deltatoken=newer` })
    expect(requests(fetchPage)).toEqual([`${path}?$deltatoken=abc%2Bdef%3D==$select&$select=id,receivedDateTime`])
  })

  it('hands back a delta link that serves unchanged as the next cursor', async () => {
    const first = serving(intermediatePage([candidate('a')], 'p2'), finalPage([candidate('b')], 'round-1'))
    const { deltaLink } = await fetchMailDeltaRound(target, null, first)
    const second = serving(finalPage([], 'round-2'))
    await fetchMailDeltaRound(target, deltaLink, second)
    expect(requests(second)).toEqual([`${path}?$deltatoken=round-1`])
  })

  it('accepts an immediately empty feed', async () => {
    expect(await fetchMailDeltaRound(target, null, serving(finalPage()))).toEqual({ entries: [], deltaLink: `${resource}?$deltatoken=end` })
  })

  it('encodes the mailbox and folder into the canonical resource', async () => {
    const wide = { mailbox: 'user ent+tag@corp.example/x', folder: 'Junk Email' }
    const encoded = '/users/user%20ent%2Btag%40corp.example%2Fx/mailFolders/Junk%20Email/messages/delta'
    const ownPage = () => page({ value: [], '@odata.deltaLink': `${origin}${encoded}?$deltatoken=t` })
    const fetchPage = serving(ownPage())
    await fetchMailDeltaRound(wide, null, fetchPage)
    expect(requests(fetchPage)).toEqual([`${encoded}?changeType=created&$select=id,receivedDateTime&$top=200`])
    const resumed = serving(ownPage())
    const round = await fetchMailDeltaRound(wide, `${origin}${encoded}?$deltatoken=t`, resumed)
    expect(requests(resumed)).toEqual([`${encoded}?$deltatoken=t`])
    // A returned link for another mailbox is rejected instead of being handed back as a cursor.
    const foreign = serving(finalPage())
    await expectFailure(fetchMailDeltaRound(wide, null, foreign), UNAVAILABLE)
    expect(foreign).toHaveBeenCalledTimes(1)
  })

  it('returns identifiers and explicit kinds only, never provider payloads', async () => {
    const item = candidate('m1', {
      receivedDateTime: '2026-01-01T10:00:00.1234567Z', subject: 'private subject', bodyPreview: 'private preview',
      body: { content: 'private body' }, isRead: true, from: { emailAddress: { address: 'private@example.test' } },
    })
    const round = await fetchMailDeltaRound(target, null, serving(finalPage([item])))
    expect(round).toEqual({ entries: [{ id: 'm1', kind: 'candidate' }], deltaLink: `${resource}?$deltatoken=end` })
    expect(JSON.stringify(round)).not.toContain('private')
  })

  it('classifies a removal before its date, and a date before its read flag', async () => {
    const items = [
      candidate('r1', { '@removed': { reason: 'deleted' }, isRead: true }),
      candidate('c1', { isRead: true }),
      candidate('c2', { isRead: 'not a boolean' }),
      { id: 's1', isRead: true, subject: 'unread marker' },
      { id: 's0', isRead: false },
    ]
    const round = await fetchMailDeltaRound(target, null, serving(finalPage(items)))
    expect(round.entries).toEqual([
      { id: 'r1', kind: 'removed' }, { id: 'c1', kind: 'candidate' }, { id: 'c2', kind: 'candidate' },
      { id: 's1', kind: 'read-state' }, { id: 's0', kind: 'read-state' },
    ])
  })

  it.each([
    '2026-01-01T10:00:00Z', '2026-01-01T10:00:00.5Z', '2026-01-01T10:00:00.0000000Z', '2000-02-29T00:00:00Z', '2024-02-29T23:59:59.999999999Z',
  ])('accepts the strict UTC date %s', async (receivedDateTime) => {
    const round = await fetchMailDeltaRound(target, null, serving(finalPage([candidate('m1', { receivedDateTime })])))
    expect(round.entries).toEqual([{ id: 'm1', kind: 'candidate' }])
  })

  it('accepts overrides up to the hard maxima and leaves the other limits at their defaults', async () => {
    const fetchPage = serving(finalPage())
    await fetchMailDeltaRound(target, null, fetchPage, { maxPages: 256, maxItems: 50000, maxBytes: 16777216, timeoutMs: 60000 })
    expect(optionsOf(fetchPage, 0).maxBytes).toBe(16777216)
    const smaller = serving(finalPage())
    await fetchMailDeltaRound(target, null, smaller, { maxItems: 1 })
    expect(optionsOf(smaller, 0).maxBytes).toBe(4194304)
  })

  it('ignores harmless envelope fields it does not know', async () => {
    const body = { value: [candidate('m1', { categories: ['x'], inferenceClassification: 'focused' })], '@odata.deltaLink': `${resource}?$deltatoken=end`, '@odata.context': 'https://graph.microsoft.com/v1.0/$metadata', '@nextLink.odata': 'ignored' }
    const round = await fetchMailDeltaRound(target, null, serving(page(body)))
    expect(round.entries).toEqual([{ id: 'm1', kind: 'candidate' }])
  })
})
/** Links that must be trusted neither as a cursor nor when a page hands them back. */
const hostileLinks = (): Array<[string, string]> => {
  const link = (query: string) => `${resource}${query}`
  return [
    ['foreign origin', 'https://other.invalid/private?$deltatoken=x'],
    ['plain http', `http://graph.microsoft.com/v1.0${path}?$deltatoken=x`],
    ['upper-case scheme and host', `HTTPS://GRAPH.MICROSOFT.COM/v1.0${path}?$deltatoken=x`],
    ['look-alike host', `https://graph.microsoft.com.other.invalid/v1.0${path}?$deltatoken=x`],
    ['trailing-dot host', `https://graph.microsoft.com./v1.0${path}?$deltatoken=x`],
    ['origin embedded in a foreign path', `https://other.invalid/https://graph.microsoft.com/v1.0${path}?$deltatoken=x`],
    ['scheme-relative', `//graph.microsoft.com/v1.0${path}?$deltatoken=x`],
    ['userinfo', `https://user:secret@graph.microsoft.com/v1.0${path}?$deltatoken=x`],
    ['userinfo look-alike', `https://graph.microsoft.com@other.invalid/v1.0${path}?$deltatoken=x`],
    ['default port', `https://graph.microsoft.com:443/v1.0${path}?$deltatoken=x`],
    ['other port', `https://graph.microsoft.com:8443/v1.0${path}?$deltatoken=x`],
    ['empty port', `https://graph.microsoft.com:/v1.0${path}?$deltatoken=x`],
    ['beta version', `https://graph.microsoft.com/beta${path}?$deltatoken=x`],
    ['missing version', `https://graph.microsoft.com${path}?$deltatoken=x`],
    ['doubled slash', `https://graph.microsoft.com//v1.0${path}?$deltatoken=x`],
    ['encoded version', `https://graph.microsoft.com/v%31.0${path}?$deltatoken=x`],
    ['other mailbox', `${origin}/users/alice/mailFolders/inbox/messages/delta?$deltatoken=x`],
    ['other folder', `${origin}/users/user/mailFolders/archive/messages/delta?$deltatoken=x`],
    ['other collection', `${origin}/users/user/mailFolders/inbox/messages?$deltatoken=x`],
    ['dot segment', `${origin}${path}/../delta?$deltatoken=x`],
    ['trailing slash', `${origin}${path}/?$deltatoken=x`],
    ['encoded path letter', `${origin}/users/user/mailFolders/inbox/messages/%64elta?$deltatoken=x`],
    ['encoded mailbox letter', `${origin}/users/u%73er/mailFolders/inbox/messages/delta?$deltatoken=x`],
    ['encoded separator', `${origin}/users/user%2FmailFolders%2Finbox/messages/delta?$deltatoken=x`],
    ['encoded question mark', `${origin}${path}%3F$deltatoken=x`],
    ['backslash in the path', `${origin}/users/user/mailFolders/inbox/messages\\delta?$deltatoken=x`],
    ['backslash in the query', link('?$deltatoken=a\\b')],
    ['hash', link('?$deltatoken=x#fragment')],
    ['hash before the query', `${origin}${path}#?$deltatoken=x`],
    ['leading space', ` ${link('?$deltatoken=x')}`],
    ['trailing newline', link('?$deltatoken=x\n')],
    ['inner tab', link('?$deltatoken=a\tb')],
    ['NUL byte', link('?$deltatoken=a\0b')],
    ['delete character', link('?$deltatoken=a\u007fb')],
    ['C1 control', link('?$deltatoken=a\u0085b')],
    ['non-ASCII character', link('?$deltatoken=aéb')],
    ['both tokens', link('?$deltatoken=x&$skiptoken=y')],
    ['duplicate delta token', link('?$deltatoken=a&$deltatoken=b')],
    ['empty delta token', link('?$deltatoken=')],
    ['delta token without a value', link('?$deltatoken')],
    ['no query', resource],
    ['empty query', link('?')],
    ['doubled question mark', link('??$deltatoken=x')],
    ['bare percent', link('?$deltatoken=100%')],
    ['short escape', link('?$deltatoken=%2')],
    ['non-hex escape', link('?$deltatoken=%zz')],
    ['truncated escape', link('?$deltatoken=%E0%A4%A')],
    ['invalid UTF-8 escape', link('?$deltatoken=%FF')],
    ['encoded token name', link('?%24deltatoken=x')],
    ['encoded alias hiding a skip token', link('?$deltatoken=x&%24skiptoken=y')],
    ['upper-case token name', link('?$DELTATOKEN=x')],
    ['relative path', `${path}?$deltatoken=x`],
    ['oversized', link(`?$deltatoken=${'x'.repeat(65536)}`)],
    ['empty string', ''],
    ['whitespace only', '   '],
  ]
}
/** Well-formed links that carry the wrong token for the role they are offered in. */
const deltaLinksOfferedAsWrongToken = (): Array<[string, string]> => [['skip token instead of a delta token', `${resource}?$skiptoken=y`]]
const nextLinksOfferedAsWrongToken = (): Array<[string, string]> => [['delta token instead of a skip token', `${resource}?$deltatoken=x`]]

describe('input validation before any transport call', () => {
  it('reports synchronous validation failures as rejected promises', async () => {
    let round: Promise<unknown> | undefined
    expect(() => { round = fetchMailDeltaRound({ mailbox: '', folder: 'inbox' }, null, vi.fn<MailDeltaTransport>()) }).not.toThrow()
    await expectFailure(round as Promise<unknown>, UNAVAILABLE)
  })

  it.each([
    ['empty mailbox', { mailbox: '', folder: 'inbox' }],
    ['empty folder', { mailbox: 'user', folder: '' }],
    ['missing mailbox', { folder: 'inbox' }],
    ['oversized mailbox', { mailbox: 'm'.repeat(1025), folder: 'inbox' }],
    ['oversized folder', { mailbox: 'user', folder: 'f'.repeat(1025) }],
    ['control character', { mailbox: 'use\nr', folder: 'inbox' }],
    ['delete character in folder', { mailbox: 'user', folder: 'in\u007fbox' }],
    ['C1 control in folder', { mailbox: 'user', folder: 'in\u0085box' }],
    ['non-string mailbox', { mailbox: 42, folder: 'inbox' }],
    ['unpaired surrogate', { mailbox: '\ud800', folder: 'inbox' }],
    ['null target', null],
    ['undefined target', undefined],
    ['string target', 'user/inbox'],
  ])('rejects %s without calling the transport', async (_label, bad) => {
    const fetchPage = vi.fn<MailDeltaTransport>()
    await expectFailure(fetchMailDeltaRound(bad as MailDeltaTarget, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it('accepts mailbox and folder names at the length limit', async () => {
    const widest = { mailbox: 'm'.repeat(1024), folder: 'f'.repeat(1024) }
    const ownLink = `${origin}/users/${'m'.repeat(1024)}/mailFolders/${'f'.repeat(1024)}/messages/delta?$deltatoken=x`
    const fetchPage = serving(page({ value: [], '@odata.deltaLink': ownLink }))
    expect(await fetchMailDeltaRound(widest, null, fetchPage)).toEqual({ entries: [], deltaLink: ownLink })
    expect(requests(fetchPage)[0]).toBe(`/users/${'m'.repeat(1024)}/mailFolders/${'f'.repeat(1024)}/messages/delta?changeType=created&$select=id,receivedDateTime&$top=200`)
  })

  it.each([...hostileLinks(), ...deltaLinksOfferedAsWrongToken()])('rejects a cursor with %s without calling the transport', async (_label, cursor) => {
    const fetchPage = vi.fn<MailDeltaTransport>()
    await expectFailure(fetchMailDeltaRound(target, cursor, fetchPage), UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it.each([
    ['undefined', undefined], ['number', 42], ['true', true], ['object', {}], ['array', [`${resource}?$deltatoken=x`]], ['boxed', new String(`${resource}?$deltatoken=x`)],
  ])('rejects a %s cursor', async (_label, cursor) => {
    const fetchPage = vi.fn<MailDeltaTransport>()
    await expectFailure(fetchMailDeltaRound(target, cursor as string | null, fetchPage), UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it.each([
    { maxPages: 0 }, { maxPages: -1 }, { maxPages: 1.5 }, { maxPages: NaN }, { maxPages: Infinity }, { maxPages: 257 }, { maxPages: 2 ** 53 },
    { maxItems: 0 }, { maxItems: 50001 }, { maxBytes: 0 }, { maxBytes: 16777217 }, { timeoutMs: -5 }, { timeoutMs: 60001 },
    { maxItems: '10000' }, { timeoutMs: null }, { maxPage: 3 }, { retries: 2 }, { maxPages: 1, MAXBYTES: 1 },
  ])('rejects invalid limits %j without calling the transport', async (limits) => {
    const fetchPage = vi.fn<MailDeltaTransport>()
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage, limits as unknown as Partial<MailDeltaLimits>), UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it.each([
    ['array', []], ['string', 'fast'], ['number', 5], ['null', null],
  ])('rejects %s limits', async (_label, limits) => {
    const fetchPage = vi.fn<MailDeltaTransport>()
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage, limits as unknown as Partial<MailDeltaLimits>), UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it('checks every input, not only the first offending one', async () => {
    const fetchPage = vi.fn<MailDeltaTransport>()
    const round = fetchMailDeltaRound({ mailbox: '', folder: 'inbox' }, 'https://other.invalid/?$deltatoken=x', fetchPage, { maxPages: 0 })
    await expectFailure(round, UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
    // A cursor that is valid for another target still belongs to that target, not this one.
    const other = serving(finalPage())
    await expectFailure(fetchMailDeltaRound({ mailbox: 'user', folder: 'archive' }, `${resource}?$deltatoken=x`, other), UNAVAILABLE)
    expect(other).not.toHaveBeenCalled()
  })

  it.each([[undefined], [null], [{}], ['fetch']])('rejects a non-function transport %j', async (transport) => {
    await expectFailure(fetchMailDeltaRound(target, null, transport as unknown as MailDeltaTransport), UNAVAILABLE)
  })
})

describe('links handed back by a page', () => {
  it.each([...hostileLinks(), ...nextLinksOfferedAsWrongToken()])('stops on a malformed next link with %s before making another call', async (_label, link) => {
    const fetchPage = serving(page({ value: [candidate('a')], '@odata.nextLink': link }))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it.each([...hostileLinks(), ...deltaLinksOfferedAsWrongToken()])('refuses to return a malformed final link with %s', async (_label, link) => {
    const fetchPage = serving(intermediatePage([candidate('a')], 'p2'), page({ value: [], '@odata.deltaLink': link }))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  // Every envelope below would otherwise read as "nothing to report": the link or value defect alone must fail it.
  it.each<[string, Record<string, unknown>]>([
    ['both links', { value: [], '@odata.nextLink': `${resource}?$skiptoken=y`, '@odata.deltaLink': `${resource}?$deltatoken=x` }],
    ['both links, one empty', { value: [], '@odata.nextLink': '', '@odata.deltaLink': `${resource}?$deltatoken=x` }],
    ['both links, one null', { value: [], '@odata.nextLink': null, '@odata.deltaLink': `${resource}?$deltatoken=x` }],
    ['neither link', { value: [] }],
    ['empty next link', { value: [], '@odata.nextLink': '' }],
    ['empty final link', { value: [], '@odata.deltaLink': '' }],
    ['non-string next link', { value: [], '@odata.nextLink': 7 }],
    ['object final link', { value: [], '@odata.deltaLink': { url: `${resource}?$deltatoken=x` } }],
    ['missing value', { '@odata.deltaLink': `${resource}?$deltatoken=x` }],
    ['non-array value', { value: {}, '@odata.deltaLink': `${resource}?$deltatoken=x` }],
    ['null value', { value: null, '@odata.deltaLink': `${resource}?$deltatoken=x` }],
  ])('treats an envelope with %s as malformed even when nothing is pending', async (_label, body) => {
    const fetchPage = serving(page(body))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })
})
const sized = (body: unknown, bytes: number): MailDeltaPage => page(body, { bytes })
const finalBody = (value: unknown[] = []): Record<string, unknown> => ({ value, '@odata.deltaLink': `${resource}?$deltatoken=end` })
const nextBody = (value: unknown[], token: string): Record<string, unknown> => ({ value, '@odata.nextLink': `${resource}?$skiptoken=${token}` })

describe('pages returned by the transport', () => {
  it.each([201, 204, 301, 302, 307, 400, 401, 403, 404, 429, 500, 502, 503])('fails a page with HTTP status %i', async (status) => {
    const fetchPage = serving(page({ error: 'private detail' }, { status }))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it.each<[string, unknown]>([
    ['string', '200'], ['fractional', 200.5], ['not a number', NaN], ['infinite', Infinity], ['missing', undefined], ['zero', 0], ['negative', -1],
  ])('fails a page with a %s status', async (_label, status) => {
    await expectFailure(fetchMailDeltaRound(target, null, serving({ body: finalBody(), bytes: 100, status } as MailDeltaPage)), UNAVAILABLE)
  })

  it.each([[null], [undefined], ['ok'], [42], [[]]])('fails when the transport resolves with %j instead of a page', async (resolved) => {
    await expectFailure(fetchMailDeltaRound(target, null, serving(resolved as unknown as MailDeltaPage)), UNAVAILABLE)
  })

  it('maps HTTP 410 to the cursor-expired code and keeps the error body to itself', async () => {
    const body = { error: { code: 'syncStateNotFound', message: 'private inner message', innerError: { 'request-id': 'private-id' } } }
    const fetchPage = serving(page(body, { status: 410 }))
    const failure = await failureOf(fetchMailDeltaRound(target, `${resource}?$deltatoken=t`, fetchPage))
    expect(failure.message).toBe(EXPIRED)
    expect(String(failure.stack)).not.toContain('private')
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('reports an expired cursor on a later page without returning the entries collected so far', async () => {
    const fetchPage = serving(intermediatePage([candidate('m1')], 'p2'), page({ error: 'private' }, { status: 410 }))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), EXPIRED)
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it.each<[string, Partial<MailDeltaPage>]>([
    ['under-reported bytes', { bytes: 10 }], ['negative bytes', { bytes: -1 }], ['fractional bytes', { bytes: 10.5 }], ['not-a-number bytes', { bytes: NaN }],
    ['infinite bytes', { bytes: Infinity }], ['string bytes', { bytes: '100' as unknown as number }], ['missing bytes', { bytes: undefined }],
  ])('fails a page with %s', async (_label, overrides) => {
    await expectFailure(fetchMailDeltaRound(target, null, serving({ ...finalPage(), ...overrides })), UNAVAILABLE)
  })

  it('accepts a byte count that covers the serialised body and more', async () => {
    const fetchPage = serving(sized(finalBody([candidate('m1')]), 4096))
    expect(await fetchMailDeltaRound(target, null, fetchPage)).toEqual({ entries: [{ id: 'm1', kind: 'candidate' }], deltaLink: `${resource}?$deltatoken=end` })
  })

  it.each<[string, unknown]>([
    ['null', null], ['an array', []], ['a string', '{}'], ['a number', 200], ['missing', undefined],
    ['a class instance', new (class { value: unknown[] = [] })()],
  ])('fails when the page body is %s', async (_label, body) => {
    await expectFailure(fetchMailDeltaRound(target, null, serving({ status: 200, body, bytes: 100 })), UNAVAILABLE)
  })

  it.each<[string, unknown]>([
    ['null', null], ['a string', 'm1'], ['a number', 1], ['an array', ['m1']],
    ['an object without an id', { receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['an object with an empty id', { id: '', receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['a numeric id', { id: 7, receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['an id with a newline', { id: 'm\n1', receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['an id with a delete character', { id: 'm\u007f1', receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['an id with a C1 control', { id: 'm\u009f1', receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['an id with an unpaired surrogate', { id: 'm\ud800', receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['an oversized id', { id: 'x'.repeat(2049), receivedDateTime: '2026-01-01T10:00:00Z' }],
    ['a bare id', { id: 'm1' }],
    ['only unknown fields', { id: 'm1', subject: 'private subject' }],
    ['a numeric date', { id: 'm1', receivedDateTime: 1767261600000 }],
    ['a null date', { id: 'm1', receivedDateTime: null }],
    ['an empty date', { id: 'm1', receivedDateTime: '' }],
    ['a date without a zone', { id: 'm1', receivedDateTime: '2026-01-01T10:00:00' }],
    ['a date with an hour offset', { id: 'm1', receivedDateTime: '2026-01-01T11:00:00+01:00' }],
    ['a date with a space separator', { id: 'm1', receivedDateTime: '2026-01-01 10:00:00Z' }],
    ['a date without a time', { id: 'm1', receivedDateTime: '2026-01-01Z' }],
    ['a date without zero padding', { id: 'm1', receivedDateTime: '2026-1-1T10:00:00Z' }],
    ['a lower-case date', { id: 'm1', receivedDateTime: '2026-01-01t10:00:00z' }],
    ['a date without seconds', { id: 'm1', receivedDateTime: '2026-01-01T10:00Z' }],
    ['a 24th hour', { id: 'm1', receivedDateTime: '2026-01-01T24:00:00Z' }],
    ['a 61st minute', { id: 'm1', receivedDateTime: '2026-01-01T10:60:00Z' }],
    ['a leap second', { id: 'm1', receivedDateTime: '2016-12-31T23:59:60Z' }],
    ['a leap day in a common year', { id: 'm1', receivedDateTime: '2026-02-29T00:00:00Z' }],
    ['a leap day in a century year', { id: 'm1', receivedDateTime: '1900-02-29T00:00:00Z' }],
    ['a 30th of February', { id: 'm1', receivedDateTime: '2026-02-30T00:00:00Z' }],
    ['a 13th month', { id: 'm1', receivedDateTime: '2026-13-01T00:00:00Z' }],
    ['a 32nd day', { id: 'm1', receivedDateTime: '2026-04-31T00:00:00Z' }],
    ['a day zero', { id: 'm1', receivedDateTime: '2026-04-00T00:00:00Z' }],
    ['a bare fraction dot', { id: 'm1', receivedDateTime: '2026-01-01T10:00:00.Z' }],
    ['prose', { id: 'm1', receivedDateTime: 'yesterday' }],
    ['padded', { id: 'm1', receivedDateTime: ' 2026-01-01T10:00:00Z' }],
    ['trailing text', { id: 'm1', receivedDateTime: '2026-01-01T10:00:00Z UTC' }],
  ])('fails the whole round on an item that is %s', async (_label, item) => {
    const fetchPage = serving(finalPage([candidate('ok'), item]))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it.each<[string, unknown]>([
    ['null removal marker', { id: 'm1', '@removed': null }],
    ['string removal marker', { id: 'm1', '@removed': 'deleted' }],
    ['empty removal marker', { id: 'm1', '@removed': {} }],
    ['"changed" removal marker', { id: 'm1', '@removed': { reason: 'changed' } }],
    ['removal marker with a numeric reason', { id: 'm1', '@removed': { reason: 1 } }],
    ['array removal marker', { id: 'm1', '@removed': ['deleted'] }],
    ['removal marker with an unrelated key', { id: 'm1', '@removed': { why: 'deleted' } }],
    ['numeric read flag', { id: 'm1', isRead: 1 }],
    ['string read flag', { id: 'm1', isRead: 'false' }],
    ['null read flag', { id: 'm1', isRead: null }],
    ['numeric read flag next to a malformed date', { id: 'm1', isRead: 1, receivedDateTime: 'later' }],
  ])('fails the whole round on an item with a %s', async (_label, item) => {
    const fetchPage = serving(finalPage([candidate('ok'), item]))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('discards the entries of earlier pages when a later page holds a malformed item', async () => {
    const fetchPage = serving(intermediatePage([candidate('ok')], 'p2'), finalPage([{ id: 'bare' }]))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it('accepts an id at the length limit', async () => {
    const id = 'x'.repeat(2048)
    const round = await fetchMailDeltaRound(target, null, serving(finalPage([{ id, isRead: true }])))
    expect(round.entries).toEqual([{ id, kind: 'read-state' }])
  })
})

describe('budgets, deadline and cleanup', () => {
  it('stops issuing requests once the page budget is spent', async () => {
    const fetchPage = serving(intermediatePage([candidate('a')], 'p2'), intermediatePage([candidate('b')], 'p3'))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage, { maxPages: 2 }), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(2)
    const fits = serving(intermediatePage([candidate('a')], 'p2'), finalPage([candidate('b')]))
    expect((await fetchMailDeltaRound(target, null, fits, { maxPages: 2 })).entries.map((entry) => entry.id)).toEqual(['a', 'b'])
  })

  it('stops when the item budget is exceeded, counting duplicate ids', async () => {
    const single = serving(finalPage([candidate('a'), candidate('a'), candidate('a')]))
    await expectFailure(fetchMailDeltaRound(target, null, single, { maxItems: 2 }), UNAVAILABLE)
    expect(single).toHaveBeenCalledTimes(1)
    const across = serving(intermediatePage([candidate('a'), candidate('b')], 'p2'), finalPage([{ id: 'a', isRead: false }]))
    await expectFailure(fetchMailDeltaRound(target, null, across, { maxItems: 2 }), UNAVAILABLE)
    expect(across).toHaveBeenCalledTimes(2)
    const exact = serving(finalPage([candidate('a'), { id: 'a', isRead: false }]))
    expect((await fetchMailDeltaRound(target, null, exact, { maxItems: 2 })).entries).toHaveLength(2)
  })

  it('fails when the received pages exceed the byte budget, telling each call what is left', async () => {
    const over = serving(sized(nextBody([candidate('a')], 'p2'), 600), sized(finalBody(), 500))
    await expectFailure(fetchMailDeltaRound(target, null, over, { maxBytes: 1000 }), UNAVAILABLE)
    expect(over.mock.calls.map(([, call]) => call.maxBytes)).toEqual([1000, 400])
    const exact = serving(sized(nextBody([candidate('a')], 'p2'), 600), sized(finalBody(), 400))
    expect((await fetchMailDeltaRound(target, null, exact, { maxBytes: 1000 })).entries).toEqual([{ id: 'a', kind: 'candidate' }])
  })

  it('times the whole round out even when the transport ignores its abort signal', async () => {
    vi.useFakeTimers()
    const fetchPage = vi.fn<MailDeltaTransport>(() => new Promise(() => {}))
    let settled = false
    const round = fetchMailDeltaRound(target, null, fetchPage, { timeoutMs: 250 }).then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(249)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await round
    // The fake clock only moves when it is advanced, so the second rejection is asserted before
    // its deadline is run.
    const second = expectFailure(fetchMailDeltaRound(target, null, fetchPage, { timeoutMs: 250 }), UNAVAILABLE)
    await vi.advanceTimersByTimeAsync(250)
    await second
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(fetchPage.mock.calls.every(([, call]) => call.signal.aborted)).toBe(true)
  })

  it('spends one deadline across all pages instead of restarting it per page', async () => {
    vi.useFakeTimers()
    let issued = 0
    const fetchPage = vi.fn<MailDeltaTransport>(() => new Promise((resolve) => {
      issued += 1
      setTimeout(() => resolve(intermediatePage([candidate(`m${issued}`)], `page-${issued}`)), 400)
    }))
    const round = fetchMailDeltaRound(target, null, fetchPage, { timeoutMs: 1000 })
    // The rejection is expected before the clock reaches the deadline, so it is never unhandled.
    const outcome = expectFailure(round, UNAVAILABLE)
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchPage).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    await outcome
    expect(fetchPage).toHaveBeenCalledTimes(3)
  })

  it('rejects promptly on a real timer when the transport never answers', async () => {
    const fetchPage = vi.fn<MailDeltaTransport>(() => new Promise(() => {}))
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage, { timeoutMs: 20 }), UNAVAILABLE)
    expect(fetchPage.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it('aborts its controller and clears its timer when a round completes or fails', async () => {
    vi.useFakeTimers()
    const completed = serving(finalPage())
    await fetchMailDeltaRound(target, null, completed)
    expect(completed.mock.calls[0][1].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    const failed = serving(finalPage([{ id: 'bare' }]))
    await expectFailure(fetchMailDeltaRound(target, null, failed), UNAVAILABLE)
    expect(failed.mock.calls[0][1].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects a page chain that revisits a request it has already made', async () => {
    const looping = serving(intermediatePage([candidate('a')], 'same'), intermediatePage([candidate('b')], 'same'))
    await expectFailure(fetchMailDeltaRound(target, null, looping), UNAVAILABLE)
    expect(requests(looping)).toEqual([initial, `${path}?$skiptoken=same`])
    const longer = serving(intermediatePage([candidate('a')], 'b'), intermediatePage([candidate('b')], 'c'), intermediatePage([candidate('c')], 'b'))
    await expectFailure(fetchMailDeltaRound(target, null, longer), UNAVAILABLE)
    expect(requests(longer)).toEqual([initial, `${path}?$skiptoken=b`, `${path}?$skiptoken=c`])
  })
})

describe('failure hygiene', () => {
  it('normalises a rejected transport without retrying or leaking what it threw', async () => {
    const leaked = 'Bearer SECRET https://graph.microsoft.com/v1.0/users/user/mailFolders/inbox/messages/delta?$deltatoken=SECRET'
    const fetchPage = vi.fn<MailDeltaTransport>().mockRejectedValueOnce(new TypeError(leaked, { cause: 'SECRET cause' }))
    const failure = await failureOf(fetchMailDeltaRound(target, `${resource}?$deltatoken=SECRET-cursor`, fetchPage))
    expect(failure.message).toBe(UNAVAILABLE)
    expect(String(failure.stack)).not.toContain('SECRET')
    expect(failure).not.toHaveProperty('cause')
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage.mockRejectedValueOnce('SECRET string rejection')), UNAVAILABLE)
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it('normalises a transport that throws synchronously', async () => {
    const fetchPage = vi.fn<MailDeltaTransport>(() => { throw new RangeError('SECRET') })
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage), UNAVAILABLE)
  })

  it('normalises failures raised by getters, serialisation and proxies', async () => {
    const exploding = (): never => { throw new TypeError('SECRET') }
    const fetchPage = vi.fn<MailDeltaTransport>()
    await expectFailure(fetchMailDeltaRound({ get mailbox() { return exploding() }, folder: 'inbox' } as MailDeltaTarget, null, fetchPage), UNAVAILABLE)
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage, new Proxy({ maxPages: 1 }, { ownKeys: exploding })), UNAVAILABLE)
    await expectFailure(fetchMailDeltaRound(target, null, fetchPage, { get maxItems() { return exploding() } } as unknown as Partial<MailDeltaLimits>), UNAVAILABLE)
    expect(fetchPage).not.toHaveBeenCalled()
    const circular: Record<string, unknown> = { value: [], ...finalBody() }
    circular.self = circular
    await expectFailure(fetchMailDeltaRound(target, null, serving({ status: 200, body: circular, bytes: 100 })), UNAVAILABLE)
    await expectFailure(fetchMailDeltaRound(target, null, serving({ status: 200, body: { ...finalBody(), tooBig: 1n }, bytes: 100 })), UNAVAILABLE)
    await expectFailure(fetchMailDeltaRound(target, null, serving({ body: finalBody(), bytes: 100, get status() { return exploding() } } as MailDeltaPage)), UNAVAILABLE)
    await expectFailure(fetchMailDeltaRound(target, null, serving({ status: 200, bytes: 100, get body() { return exploding() } } as MailDeltaPage)), UNAVAILABLE)
  })
})
