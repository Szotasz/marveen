import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, buildUnverifiedRecipientMsg, buildUnparseableRecipientMsg, readBrandEnv, extractAddress, threadReplyRequest } from '../../scripts/email-send-gate.mjs'
// @ts-expect-error -- plain .mjs hook script, no types
import { isValidSource, normalizeAddress, splitAddresses, parseAddresses, loadLedger, inspectLedger, isVerifiedIn } from '../../scripts/recipient-ledger.mjs'
import { injectEmailSendGate, agentGetsEmailGate } from '../web/agent-scaffold.js'
import { MAIN_AGENT_ID } from '../config.js'

// The PreToolUse gate decision: which tool calls count as outbound email-send.
describe('gateDecision', () => {
  it('blocks any MCP send_email tool (name-agnostic)', () => {
    expect(gateDecision('mcp__server-gmail-autoauth-mcp__send_email', {}).deny).toBe(true)
    // a differently-named gmail server in a customer install is still gated
    expect(gateDecision('mcp__some_other_gmail__send_email', {}).deny).toBe(true)
  })

  // GMAILCONNECTOR914: the claude.ai Gmail connector has no send_email at all
  // (send_message / reply / forward), and a sub-agent could send through it
  // with no gate. The reads and the drafts stay open, the three sends close,
  // and the kind is NOT 'send_email' so the thread-reply narrowing (which
  // reads send_email-shaped fields) never applies to a connector call.
  it('blocks the claude.ai Gmail connector send-shaped tools, keeps its reads and drafts', () => {
    for (const tool of ['send_message', 'reply', 'forward']) {
      const verdict = gateDecision(`mcp__claude_ai_Gmail__${tool}`, { messageId: 'm1', body: 'x' })
      expect(verdict.deny, tool).toBe(true)
      expect(verdict.kind, tool).toBe('connector-send')
    }
    for (const tool of ['search_threads', 'get_message', 'get_thread', 'create_draft', 'update_draft', 'label_message']) {
      expect(gateDecision(`mcp__claude_ai_Gmail__${tool}`, {}).deny, tool).toBe(false)
    }
  })

  it('allows email READ/draft tools (only sending is gated)', () => {
    expect(gateDecision('mcp__server-gmail-autoauth-mcp__search_emails', {}).deny).toBe(false)
    expect(gateDecision('mcp__server-gmail-autoauth-mcp__read_email', {}).deny).toBe(false)
    expect(gateDecision('mcp__server-gmail-autoauth-mcp__draft_email', {}).deny).toBe(false)
  })

  // @aaronsb/google-workspace-mcp multiplexes read/draft/send behind one tool,
  // so the gate has to read the operation + draft flag, not just the name.
  // This replaces the server's draft-only-email policy, which blocks drafting too.
  describe('manage_email (multiplexed google-workspace tool)', () => {
    const call = (input: Record<string, unknown>) =>
      gateDecision('mcp__google-workspace__manage_email', input)

    it('blocks the outbound operations when no draft is asked for', () => {
      for (const operation of ['send', 'reply', 'replyAll', 'forward']) {
        expect(call({ operation }).deny).toBe(true)
        expect(call({ operation }).kind).toBe('draft-required')
        expect(call({ operation, draft: false }).deny).toBe(true)
      }
    })

    it('allows the same operations when they only create a draft', () => {
      for (const operation of ['send', 'reply', 'replyAll', 'forward']) {
        expect(call({ operation, draft: true }).deny).toBe(false)
      }
    })

    it('allows read-shaped operations', () => {
      for (const operation of ['search', 'read', 'triage', 'labels', 'threads', 'modify']) {
        expect(call({ operation }).deny).toBe(false)
      }
    })

    it('fails safe on a missing or non-boolean draft flag', () => {
      expect(call({ operation: 'send', draft: 'yes' }).deny).toBe(true)
      expect(call({ operation: 'send', draft: 1 }).deny).toBe(true)
      expect(call({}).deny).toBe(false) // no operation at all is not send-shaped
      // the string 'true' survives a JSON round-trip that stringified the flag
      expect(call({ operation: 'send', draft: 'true' }).deny).toBe(false)
    })

    it('is name-agnostic across server prefixes but does not match look-alikes', () => {
      expect(gateDecision('manage_email', { operation: 'send' }).deny).toBe(true)
      expect(gateDecision('mcp__other__manage_email', { operation: 'send' }).deny).toBe(true)
      expect(gateDecision('manage_emails_bulk', { operation: 'send' }).deny).toBe(false)
    })
  })

  it('blocks Bash mail-send commands', () => {
    const bash = (command: string) => gateDecision('Bash', { command })
    expect(bash('python3 scripts/support-mail/send.py --to x@y.hu').deny).toBe(true)
    expect(bash('curl -s -X POST https://api.resend.com/emails -d @body.json').deny).toBe(true)
    expect(bash('echo hi | sendmail user@host').deny).toBe(true)
    expect(bash('swaks --to a@b.c --server smtp').deny).toBe(true)
  })

  it('blocks the graph-mail.ts CLI send path (PR #668) and direct sendMail() calls', () => {
    const bash = (command: string) => gateDecision('Bash', { command })
    expect(bash('tsx scripts/graph-mail.ts send --to a@b.hu --subject x --body y').deny).toBe(true)
    expect(bash('npx tsx scripts/graph-mail.ts send --to a@b.hu --subject x --body y').deny).toBe(true)
    expect(bash(`node -e "require('./src/graph-mail.js').sendMail({to:'a@b.hu'})"`).deny).toBe(true)
    // read-only graph-mail subcommands are NOT send-shaped, so they pass through
    // this gate untouched (they still can't do anything a sub-agent shouldn't:
    // verify/list only read the scoped mailbox)
    expect(bash('tsx scripts/graph-mail.ts verify').deny).toBe(false)
    expect(bash('tsx scripts/graph-mail.ts list --unread').deny).toBe(false)
  })

  it('allows ordinary Bash that does not send mail', () => {
    const bash = (command: string) => gateDecision('Bash', { command })
    expect(bash('git status').deny).toBe(false)
    expect(bash('npm run build').deny).toBe(false)
    expect(bash('curl -s http://localhost:3420/api/messages').deny).toBe(false)
    // mentioning "resend" without an email/send verb nearby is not gated
    expect(bash('grep resend src/foo.ts').deny).toBe(false)
  })
})

// The verified-recipient gate (2026-08-14, support@connectors.hu bounce): an
// address that no source ever produced must not reach a To/Cc/Bcc field, not
// even in a draft -- the owner presses send on what we typed.
// CONNMAILGATE1224: the raw field holds a letter this gate cannot read.
describe('a raw field on a letter-writing call', () => {
  const verified = () => true
  const readable = { to: ['known@example.com'], subject: 'T', body: 'x' }
  const decide = (tool: string, input: Record<string, unknown>) => gateDecision(tool, input, verified)

  it('is denied on every send and draft, alone, beside readable fields, empty, and in any case', () => {
    for (const tool of ['mcp__iroda__google_workspace_send_gmail_message', 'mcp__gmail__send_email', 'mcp__gmail__draft_email',
      'mcp__gmail__update_draft', 'mcp__gmail__send_draft', 'mcp__iroda__icloud_mail_send_message', 'mcp__icloud-mail__send_message']) {
      for (const input of [{ raw: 'eA' }, { ...readable, raw: 'eA' }, { ...readable, raw: '' }, { ...readable, raw: null }, { ...readable, RAW: 'eA' }]) {
        // its own kind: the thread-reply narrowing releases only 'send_email'
        expect(decide(tool, input), `${tool} ${JSON.stringify(input)}`).toEqual({ deny: true, kind: 'raw-letter' })
      }
    }
  })

  it('without it a draft to a known address still passes and a send keeps its kind', () => {
    expect(decide('mcp__gmail__draft_email', readable).deny).toBe(false)
    expect(decide('mcp__gmail__send_email', readable).kind).toBe('send_email')
  })

  it('on the multiplexer it counts for a send, a draft and an unreadable operation, not for a read', () => {
    const mux = 'mcp__google-workspace__manage_email'
    for (const op of [{ operation: 'send', draft: true }, { operation: 'draft' }, { action: 'Reply-All' }, {}]) {
      expect(decide(mux, { ...readable, ...op, raw: 'eA' }).kind, JSON.stringify(op)).toBe('raw-letter')
    }
    expect(decide(mux, { operation: 'search', raw: true }).deny).toBe(false)
  })

  it('an mcpSend grant does not let it through', () => {
    const grant = { mcpSend: { probe: [{ server: 'gmail', tool: 'send_email', pin: 'x' }] } }
    expect(gateDecision('mcp__gmail__send_email', { ...readable, raw: 'eA' }, verified, process.cwd(), 'probe', () => grant, () => 2).kind).toBe('raw-letter')
  })

  it('a tool that writes no letter is not judged by it', () => {
    expect(decide('mcp__gmail__read_email', { raw: true }).deny).toBe(false)
    expect(decide('mcp__slack__send_message', { raw: 'eA' }).deny).toBe(false)
  })
})

describe('unverified recipients', () => {
  // ledger stand-in: only these two addresses have a recorded source
  const known = new Set(['hello@connectors.hu', 'owner@example.com'])
  const isVerified = (a: string) => known.has(a)
  const call = (input: Record<string, unknown>, name = 'mcp__google-workspace__manage_email') =>
    gateDecision(name, input, isVerified)

  it('blocks the exact call that bounced: a guessed support@ address', () => {
    const d = call({ operation: 'send', draft: true, to: 'support@connectors.hu' })
    expect(d.deny).toBe(true)
    expect(d.kind).toBe('unverified-recipient')
    expect(d.addresses).toEqual(['support@connectors.hu'])
  })

  it('allows the same letter once the address has a source in the ledger', () => {
    expect(call({ operation: 'send', draft: true, to: 'hello@connectors.hu' }).deny).toBe(false)
  })

  it('checks cc and bcc, not just to', () => {
    expect(call({ operation: 'send', draft: true, to: 'hello@connectors.hu', cc: 'info@x.hu' }).kind)
      .toBe('unverified-recipient')
    expect(call({ operation: 'send', draft: true, to: 'hello@connectors.hu', bcc: 'info@x.hu' }).kind)
      .toBe('unverified-recipient')
  })

  it('reports every unknown address in a comma-separated list, deduped', () => {
    const d = call({ operation: 'send', draft: true, to: 'a@x.hu, hello@connectors.hu, b@x.hu', cc: 'a@x.hu' })
    expect(d.addresses).toEqual(['a@x.hu', 'b@x.hu'])
  })

  it('ignores the display name and the case of the address', () => {
    expect(call({ operation: 'send', draft: true, to: 'Connectors <HELLO@Connectors.hu>' }).deny).toBe(false)
  })

  it('leaves thread-addressed replies alone (we did not choose the recipient)', () => {
    expect(call({ operation: 'reply', draft: true, messageId: 'abc', body: 'x' }).deny).toBe(false)
    expect(call({ operation: 'replyAll', draft: true, messageId: 'abc', body: 'x' }).deny).toBe(false)
  })

  it('does not touch read-shaped calls', () => {
    expect(call({ operation: 'search', query: 'from:support@connectors.hu' }).deny).toBe(false)
  })

  it('covers the draft-creating MCP tools (array recipient form)', () => {
    expect(call({ to: ['support@connectors.hu'] }, 'mcp__claude_ai_Gmail__create_draft').kind)
      .toBe('unverified-recipient')
    expect(call({ to: ['hello@connectors.hu'] }, 'mcp__claude_ai_Gmail__create_draft').deny).toBe(false)
    expect(call({ to: ['support@connectors.hu'] }, 'mcp__claude_ai_Gmail__update_draft').kind)
      .toBe('unverified-recipient')
  })

  it('runs the address check before the draft rule, so the send path names the real problem', () => {
    // no draft flag AND an unknown address: the address is the actionable half
    expect(call({ operation: 'send', to: 'support@connectors.hu' }).kind).toBe('unverified-recipient')
    // known address, no draft flag -> the original draft-kapu still applies
    expect(call({ operation: 'send', to: 'hello@connectors.hu' }).kind).toBe('draft-required')
  })

  it('blocks everything when the ledger cannot be read (fail closed)', () => {
    const noLedger = () => false
    expect(gateDecision('mcp__google-workspace__manage_email',
      { operation: 'send', draft: true, to: 'hello@connectors.hu' }, noLedger).deny).toBe(true)
  })

  it('names the address and the fix in the deny message', () => {
    const msg = buildUnverifiedRecipientMsg(['support@connectors.hu'])
    expect(msg).toContain('support@connectors.hu')
    expect(msg).toContain('recipient-ledger.mjs add support@connectors.hu')
  })
})

// Every piece of a recipient field is parsed and checked. The splitter that
// stood in recipient-ledger.mjs comma-split only a STRING field and took only
// the first <...>, so to: ["A <known@example.com>, B <invented@example.org>"]
// was checked as known@example.com alone while Gmail delivers to both. The shared case list pins the
// parser; the gate denies on any piece that is not exactly one address.
describe('every recipient piece is parsed, and an unparseable one denies', () => {
  const ADDR = JSON.parse(readFileSync(join(__dirname, '..', '..', 'scripts', 'hooks', 'recipient-address-cases.json'), 'utf-8')) as {
    cases: Array<{ name: string; hole?: boolean; input: unknown; addresses: string[]; unparseable: string[] }>
  }
  const known = (a: string) => a === 'known@example.com'

  it('parseAddresses returns the expected addresses and unparseable pieces on every shared case', () => {
    const wrong = ADDR.cases
      .map((c) => ({ name: c.name, want: { addresses: c.addresses, unparseable: c.unparseable }, got: parseAddresses(c.input) }))
      .filter((r) => JSON.stringify(r.got) !== JSON.stringify(r.want))
    expect(wrong, JSON.stringify(wrong.slice(0, 5))).toEqual([])
    expect(ADDR.cases.filter((c) => c.hole).length).toBeGreaterThanOrEqual(4)
    expect(ADDR.cases.some((c) => !c.hole && c.addresses.length > 0)).toBe(true)
  })

  it('control: the previous splitter never saw invented@example.org in a hole case; the parser always does', () => {
    // Verbatim replay of the previous normalizeAddress / splitAddresses.
    const oldNorm = (raw: unknown) => {
      const s = String(raw ?? '').trim()
      const m = s.match(/<([^>]+)>/)
      return (m ? m[1] : s).trim().toLowerCase()
    }
    const oldSplit = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map(oldNorm).filter((a) => a.includes('@'))
    for (const c of ADDR.cases.filter((x) => x.hole)) {
      expect(JSON.stringify(c.input), c.name).toContain('invented@example.org')
      expect(oldSplit(c.input).some((a: string) => a.includes('invented@example.org')), c.name).toBe(false)
      const now = parseAddresses(c.input) as { addresses: string[]; unparseable: string[] }
      expect(now.addresses.includes('invented@example.org') || now.unparseable.length > 0, c.name).toBe(true)
    }
  })

  it('a draft or a manage_email send whose field hides an unknown address is DENIED', () => {
    for (const c of ADDR.cases.filter((x) => x.hole)) {
      for (const [name, extra] of [['mcp__gmail__draft_email', {}], ['mcp__google-workspace__manage_email', { operation: 'send', draft: true }]] as const) {
        const d = gateDecision(name, { ...extra, to: c.input, body: 'x' }, known)
        expect(d.deny, `${c.name} via ${name}`).toBe(true)
        expect(['unparseable-recipient', 'unverified-recipient'], `${c.name} via ${name}`).toContain(d.kind)
      }
    }
    // the array item with two addresses: the unknown one is named
    const d = gateDecision('mcp__gmail__draft_email', { to: ['A <known@example.com>, B <invented@example.org>'] }, known)
    expect(d).toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['invented@example.org'] })
    // two <...> pairs in one piece: unparseable, named as typed
    const u = gateDecision('mcp__gmail__draft_email', { to: 'Known <known@example.com> <invented@example.org>' }, known)
    expect(u).toMatchObject({ deny: true, kind: 'unparseable-recipient', addresses: ['Known <known@example.com> <invented@example.org>'] })
    // clean fields still pass
    expect(gateDecision('mcp__gmail__draft_email', { to: ['Known <KNOWN@example.com>'], cc: 'known@example.com;' }, known).deny).toBe(false)
  })

  it('the unparseable deny names the piece and the fix', () => {
    const msg = buildUnparseableRecipientMsg(['Known <known@example.com> <invented@example.org>'])
    expect(msg).toContain('Known <known@example.com> <invented@example.org>')
    expect(msg).toContain('pontosan EGY cim')
  })

  it('the thread-reply narrowing refuses a recipient with more than one @', () => {
    expect(extractAddress('invented@example.org <known@example.com>')).toBe('')
    expect(extractAddress('Known <known@example.com>')).toBe('known@example.com')
    expect(extractAddress('"jane@example.com" <Jane@Example.com>')).toBe('jane@example.com')
    const req = threadReplyRequest({ threadId: 't-1', to: ['invented@example.org <known@example.com>'] })
    expect(req.ok).toBe(false)
  })

  it('the hook entrypoint denies an unparseable recipient with the readable reason', () => {
    const r = spawnSync(process.execPath, [join(__dirname, '..', '..', 'scripts', 'email-send-gate.mjs')], {
      input: JSON.stringify({ tool_name: 'mcp__gmail__draft_email', tool_input: { to: 'Known <known@example.com> <invented@example.org>' } }),
      encoding: 'utf-8', timeout: 15_000,
    })
    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout).hookSpecificOutput
    expect(out.permissionDecision).toBe('deny')
    expect(out.permissionDecisionReason).toContain('Nem ertelmezheto cimzett')
  })
})

// The Python twin of the ledger reader and the parser (scripts/hooks/recipient_ledger.py,
// used by the main agent's gate and the senders' own check when the install turns the
// ledger on for the main agent) must agree with this module on every shared case.
describe('recipient_ledger.py gives the same verdicts as recipient-ledger.mjs', () => {
  const HOOKS = join(__dirname, '..', '..', 'scripts', 'hooks')
  const py = (code: string, input: unknown) => JSON.parse(spawnSync('python3', ['-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(HOOKS)})
import recipient_ledger as rl
${code}
`], { input: JSON.stringify(input), encoding: 'utf-8', timeout: 30_000 }).stdout.trim())

  it('parse_addresses == parseAddresses on every shared address case', () => {
    const ADDR = JSON.parse(readFileSync(join(HOOKS, 'recipient-address-cases.json'), 'utf-8')) as {
      cases: Array<{ name: string; input: unknown; addresses: string[]; unparseable: string[] }>
    }
    const got = py(`print(json.dumps([dict(zip(("addresses", "unparseable"), rl.parse_addresses(x))) for x in json.load(sys.stdin)]))`,
      ADDR.cases.map((c) => c.input)) as Array<{ addresses: string[]; unparseable: string[] }>
    const wrong = ADDR.cases
      .map((c, i) => ({ name: c.name, js: parseAddresses(c.input), py: got[i], want: { addresses: c.addresses, unparseable: c.unparseable } }))
      .filter((r) => JSON.stringify(r.py) !== JSON.stringify(r.want) || JSON.stringify(r.js) !== JSON.stringify(r.want))
    expect(wrong, JSON.stringify(wrong.slice(0, 5))).toEqual([])
  })

  it('load_ledger == inspectLedger on every shared ledger file', () => {
    const FILES = JSON.parse(readFileSync(join(HOOKS, 'recipient-ledger-file-cases.json'), 'utf-8')) as {
      cases: Array<{ name: string; b64: string | null; ok: boolean; recipients: string[] }>
    }
    const dir = mkdtempSync(join(tmpdir(), 'ledger-files-'))
    const paths = FILES.cases.map((c, i) => {
      const p = join(dir, `case-${i}.json`)
      if (c.b64 !== null) writeFileSync(p, Buffer.from(c.b64, 'base64'))
      return p
    })
    const pyOut = py(`
out = []
for p in json.load(sys.stdin):
    try:
        out.append({"ok": True, "recipients": sorted(rl.load_ledger(p))})
    except rl.LedgerUnreadable:
        out.append({"ok": False, "recipients": []})
print(json.dumps(out))`, paths) as Array<{ ok: boolean; recipients: string[] }>
    const wrong = FILES.cases.map((c, i) => {
      const seen = inspectLedger(paths[i])
      const js = { ok: !!seen.ledger, recipients: seen.ledger ? Object.keys(seen.ledger.recipients).sort() : [] }
      return { name: c.name, js, py: pyOut[i], want: { ok: c.ok, recipients: c.recipients } }
    }).filter((r) => JSON.stringify(r.js) !== JSON.stringify(r.want) || JSON.stringify(r.py) !== JSON.stringify(r.want))
    expect(wrong, JSON.stringify(wrong.slice(0, 5))).toEqual([])
    expect(FILES.cases.filter((c) => !c.ok).length).toBeGreaterThanOrEqual(10)
  })
})

// The ledger behind the gate: what counts as a source, and what does not.
describe('recipient ledger', () => {
  it('accepts only re-openable evidence kinds as a source', () => {
    expect(isValidSource('mail:19fff4eb1a7d3ba9')).toBe(true)
    expect(isValidSource('site:https://connectors.hu/')).toBe(true)
    expect(isValidSource('owner')).toBe(true)
    expect(isValidSource('order:2347')).toBe(true)
    // a claim is not a source
    expect(isValidSource('megneztem')).toBe(false)
    expect(isValidSource('biztos vagyok benne')).toBe(false)
    expect(isValidSource('')).toBe(false)
    expect(isValidSource('site:connectors.hu')).toBe(false) // no scheme -> not a page we can re-open
  })

  it('normalizes addresses the way the gate compares them', () => {
    expect(normalizeAddress('  Connectors <HELLO@Connectors.hu> ')).toBe('hello@connectors.hu')
    expect(splitAddresses('a@x.hu, B <b@X.hu>')).toEqual(['a@x.hu', 'b@x.hu'])
    expect(splitAddresses(['a@x.hu', 'nonsense'])).toEqual(['a@x.hu'])
  })

  it('treats a missing or corrupt ledger as "nothing is verified"', () => {
    const boom = () => { throw new Error('ENOENT') }
    expect(loadLedger('/nope.json', boom)).toBe(null)
    expect(loadLedger('/nope.json', () => 'not json')).toBe(null)
    expect(loadLedger('/nope.json', () => '{"version":1}')).toBe(null) // no recipients map
    expect(isVerifiedIn(null, 'a@x.hu')).toBe(false)
  })
})

// The main-exempt guard: every sub-agent is gated, the main agent never is.
// Mirrors security-profile-resolution.test.ts -- pure, keyed on the configured
// MAIN_AGENT_ID (not a hardcoded name), so a customer install exempts its own owner.
describe('agentGetsEmailGate', () => {
  it('gates every sub-agent', () => {
    expect(agentGetsEmailGate('samu')).toBe(true)
    expect(agentGetsEmailGate('boni')).toBe(true)
    expect(agentGetsEmailGate('zara')).toBe(true)
  })

  it('NEVER gates the main agent (it retains email-send)', () => {
    expect(agentGetsEmailGate(MAIN_AGENT_ID)).toBe(false)
  })
})

// The settings.json wiring that installs the hook for a sub-agent.
describe('injectEmailSendGate', () => {
  it('adds the PreToolUse email-gate hook', () => {
    const s: Record<string, unknown> = {}
    injectEmailSendGate(s)
    const hooks = (s.hooks as Record<string, unknown>).PreToolUse as Array<Record<string, unknown>>
    expect(hooks).toHaveLength(1)
    expect(hooks[0].matcher).toBe('Bash|.*send_email.*|.*manage_email.*|.*email__messages.*|.*[Gg]mail.*__.*|.*draft_email.*'
      + '|.*send_draft.*|.*update_draft.*|.*create_draft.*|.*reply_all.*|.*send_gmail_message.*|.*draft_gmail_message.*'
      + '|.*[Gg][Mm][Aa][Ii][Ll].*send_message.*|.*[Gg][Mm][Aa][Ii][Ll].*reply.*|.*[Gg][Mm][Aa][Ii][Ll].*forward.*'
      + '|.*send[-_]mail.*|.*send[-_]shared[-_]mailbox[-_]mail.*|.*send[-_]shared[-_]mailbox[-_]draft.*|.*send[-_]draft[-_]message.*'
      + '|.*reply[-_]mail[-_]message.*|.*reply[-_]all[-_]mail[-_]message.*|.*forward[-_]mail[-_]message.*'
      + '|.*reply[-_]shared[-_]mailbox[-_]mail.*|.*reply[-_]all[-_]shared[-_]mailbox[-_]mail.*|.*forward[-_]shared[-_]mailbox[-_]mail.*'
      + '|.*forward[-_]calendar[-_]event.*|.*reply[-_]to[-_]group[-_]thread.*|.*draft[-_]email.*'
      + '|.*create[-_]shared[-_]mailbox[-_]draft.*|.*create[-_]reply[-_]draft.*|.*create[-_]reply[-_]all[-_]draft.*|.*create[-_]forward[-_]draft.*'
      + '|.*create[-_]shared[-_]mailbox[-_]reply[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]reply[-_]all[-_]draft.*|.*create[-_]shared[-_]mailbox[-_]forward[-_]draft.*'
      + '|.*update[-_]mail[-_]message.*|.*update[-_]shared[-_]mailbox[-_]message.*'
      + '|.*icloud[-_]mail[-_]send[-_]message.*|.*send[-_]outlook[-_]message.*|.*[Mm][Aa][Ii][Ll].*__.*send[-_]message.*')
    const inner = (hooks[0].hooks as Array<{ command: string }>)[0]
    expect(inner.command).toContain('email-send-gate.mjs')
  })

  // Regression (2026-08-10): the matcher is full-matched against the tool name,
  // and MCP tools arrive qualified as `mcp__<server>__<tool>` -- with the old
  // bare `send_email|manage_email` alternatives the hook never fired for ANY MCP
  // mail tool, so both the sub-agent governance gate and the draft-kapu were
  // silently open. Assert against the real qualified names.
  it('matcher full-matches qualified MCP tool names', () => {
    const s: Record<string, unknown> = {}
    injectEmailSendGate(s)
    const hooks = (s.hooks as Record<string, unknown>).PreToolUse as Array<Record<string, unknown>>
    const re = new RegExp(`^(?:${hooks[0].matcher as string})$`)
    expect(re.test('mcp__google-workspace__manage_email')).toBe(true)
    expect(re.test('mcp__server-gmail-autoauth-mcp__send_email')).toBe(true)
    expect(re.test('manage_email')).toBe(true)
    expect(re.test('send_email')).toBe(true)
    expect(re.test('Bash')).toBe(true)
    expect(re.test('Read')).toBe(false)
    expect(re.test('mcp__google-workspace__manage_calendar')).toBe(false)
  })

  it('is idempotent (no duplicate entries on re-apply / respawn)', () => {
    const s: Record<string, unknown> = {}
    injectEmailSendGate(s)
    injectEmailSendGate(s)
    injectEmailSendGate(s)
    const hooks = (s.hooks as Record<string, unknown>).PreToolUse as unknown[]
    expect(hooks).toHaveLength(1)
  })

  it('preserves existing hooks (e.g. PreCompact) and other PreToolUse entries', () => {
    const s: Record<string, unknown> = {
      hooks: {
        PreCompact: [{ matcher: 'auto', hooks: [{ type: 'agent', prompt: 'x' }] }],
        PreToolUse: [{ matcher: 'WebFetch', hooks: [{ type: 'command', command: 'other.sh' }] }],
      },
    }
    injectEmailSendGate(s)
    const hooks = s.hooks as Record<string, unknown>
    expect((hooks.PreCompact as unknown[]).length).toBe(1)
    const pre = hooks.PreToolUse as Array<Record<string, unknown>>
    // the unrelated WebFetch entry is kept, the email-gate is appended
    expect(pre).toHaveLength(2)
    expect(pre.some((e) => JSON.stringify(e).includes('email-send-gate.mjs'))).toBe(true)
    expect(pre.some((e) => e.matcher === 'WebFetch')).toBe(true)
  })
})

// HOOKDEPLOAD1008: a recipient-ledger.mjs that does not load. As a static
// import it failed the module link, node exited 1, and PreToolUse reads 1 as
// NON-blocking: every call went through, the send_email deny included. Run on
// a disposable copy of the two files, never on the repo's own; the intact copy
// is first shown to decide like the real hook, so a broken copy's verdict is
// the broken module's and not the copy's.
describe('a recipient-ledger module that does not load (HOOKDEPLOAD1008)', () => {
  const SCRIPTS = join(__dirname, '..', '..', 'scripts')
  // The real path: node resolves the main module's own path (import.meta.url) through symlinks, and the hook names the
  // ledger CLI by it; on a symlinked temp dir (macOS: /var/folders -> /private/var/folders) the copy's `dir` must be the
  // same string, or the <scripts> replacement below misses and the control differs from the real hook (#1818 review).
  const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'email-send-gate-dep-')))
  // The deny wording carries the install's brand names from its .env; the copy
  // gets the same two values (and nothing else from that file).
  const { botName, ownerName } = readBrandEnv()
  const copyGate = (name: string, mutate?: (ledgerPath: string) => void) => {
    const dir = join(TMP, name, 'scripts')
    mkdirSync(dir, { recursive: true })
    for (const f of ['email-send-gate.mjs', 'recipient-ledger.mjs']) copyFileSync(join(SCRIPTS, f), join(dir, f))
    writeFileSync(join(TMP, name, '.env'), `BOT_NAME=${botName}\nOWNER_NAME=${ownerName}\n`)
    mutate?.(join(dir, 'recipient-ledger.mjs'))
    return dir
  }
  const run = (dir: string, payload: unknown) => {
    const r = spawnSync(process.execPath, [join(dir, 'email-send-gate.mjs')], {
      input: JSON.stringify(payload), encoding: 'utf-8', timeout: 15_000,
    })
    // the unverified-recipient wording names the ledger CLI by its absolute path
    return { status: r.status, stdout: r.stdout.split(dir).join('<scripts>'), stderr: r.stderr }
  }
  const denied = (stdout: string) => JSON.parse(stdout).hookSpecificOutput.permissionDecision === 'deny'

  const RCPT = 'nobody@example.invalid' // on no ledger, so the verdict never hangs on a real store
  const CALLS: Record<string, unknown> = {
    'send_email': { tool_name: 'mcp__x__send_email', tool_input: { to: [RCPT], subject: 's', body: 'b' } },
    'draft with a recipient': { tool_name: 'mcp__x__draft_email', tool_input: { to: [RCPT] } },
    'manage_email send with a recipient': { tool_name: 'mcp__gw__manage_email', tool_input: { operation: 'send', to: RCPT, draft: true } },
    'manage_email send without a recipient': { tool_name: 'mcp__gw__manage_email', tool_input: { operation: 'reply', messageId: 'm1' } },
    'non-send Bash': { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
    'Bash send': { tool_name: 'Bash', tool_input: { command: 'sendmail a@b.hu' } },
  }
  const intact = copyGate('intact')
  const broken = copyGate('broken', (p) => appendFileSync(p, '<'.repeat(7) + ' Updated upstream\n'))
  const renamed = copyGate('renamed', (p) => writeFileSync(p,
    readFileSync(p, 'utf-8').replace('export function splitAddresses(', 'export function splitAddressesRenamed(')))

  it('control: the intact copy decides every call exactly like the real hook', () => {
    for (const [label, call] of Object.entries(CALLS)) {
      expect(run(intact, call), label).toEqual(run(SCRIPTS, call))
    }
  })

  it('a call that needs the ledger is DENIED with exit 2, naming the module (1 would let it through)', () => {
    for (const label of ['draft with a recipient', 'manage_email send with a recipient']) {
      const r = run(broken, CALLS[label])
      expect(r.status, label).toBe(2)
      expect(r.stderr, label).toContain('scripts/recipient-ledger.mjs')
      expect(r.stderr, label).toContain('nem toltheto be')
      expect(r.stderr, label).toContain('fo ugynok')
    }
  })

  it('a missing export is a load failure too', () => {
    const r = run(renamed, CALLS['draft with a recipient'])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('missing export: splitAddresses')
  })

  it('a call that does not need the ledger is decided as before', () => {
    for (const label of ['send_email', 'manage_email send without a recipient', 'Bash send']) {
      const r = run(broken, CALLS[label])
      expect(r.status, label).toBe(0)
      expect(denied(r.stdout), label).toBe(true)
      expect(r, label).toEqual(run(SCRIPTS, CALLS[label]))
    }
    const r = run(broken, CALLS['non-send Bash'])
    expect(r).toEqual({ status: 0, stdout: '', stderr: '' })
  })
})

// MS365MAIL1024: the Microsoft Graph MCP server names its tools with hyphens
// (send-mail, create-draft-email, ...), so no matcher or classifier shaped on
// underscores ever saw them, and its letter sits Graph-shaped under `body`
// (body.Message.subject / body.Message.body.content, recipients as
// [{emailAddress: {address}}]) instead of the flat to/cc/subject fields.
describe('Microsoft Graph (ms365) mail tools', () => {
  const verifiable = (a: string) => a === 'x@y.hu'

  it('the sends are denied with their kind, the reads are not gated at all', () => {
    const letter = { body: { Message: { subject: 'Targy', body: { contentType: 'Text', content: 'Szia!' } } } }
    expect(gateDecision('mcp__ms365__send-mail', letter)).toMatchObject({ deny: true, kind: 'connector-send' })
    expect(gateDecision('mcp__ms365__reply-mail-message', { messageId: 'm1', body: { Comment: 'V' } }))
      .toMatchObject({ deny: true, kind: 'connector-send' })
    expect(gateDecision('mcp__ms365__send-draft-message', { messageId: 'd1' }))
      .toMatchObject({ deny: true, kind: 'send-draft' })
    expect(gateDecision('mcp__ms365__list-mail-messages', { body: { folderPath: 'inbox' } }).deny).toBe(false)
  })

  it('a Graph-shaped draft address goes through the same parse and ledger check as a flat to', () => {
    const draft = { body: { subject: 'Targy', body: { contentType: 'Text', content: 'Szia!' },
      toRecipients: [{ emailAddress: { address: 'x@y.hu' } }] } }
    expect(gateDecision('mcp__ms365__create-draft-email', draft, () => false))
      .toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
    expect(gateDecision('mcp__ms365__create-draft-email', draft, verifiable).deny).toBe(false)
  })

  it('a recipient item that is not a clean address object is unparseable (fail-closed)', () => {
    const bad = { body: { toRecipients: [{ emailAddress: { address: 5 } }] } }
    expect(gateDecision('mcp__ms365__create-draft-email', bad, verifiable))
      .toMatchObject({ deny: true, kind: 'unparseable-recipient' })
  })

  it('update-mail-message: a flag update passes, a draft recipient change is ledger-checked', () => {
    expect(gateDecision('mcp__ms365__update-mail-message', { messageId: 'm1', body: { isRead: true } }, verifiable).deny).toBe(false)
    const rcpt = { messageId: 'm1', body: { toRecipients: [{ emailAddress: { address: 'x@y.hu' } }] } }
    expect(gateDecision('mcp__ms365__update-mail-message', rcpt, () => false))
      .toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
  })

  it('a recipient field twice in different case is ambiguous, not a last-one-wins read (fail-closed)', () => {
    // The server reads keys in any case: if one spelling were dropped, an unverified address in it would pass.
    const twice = { body: { toRecipients: [{ emailAddress: { address: 'x@y.hu' } }],
      ToRecipients: [{ emailAddress: { address: 'z@example.org' } }] } }
    expect(gateDecision('mcp__ms365__create-draft-email', twice, verifiable))
      .toMatchObject({ deny: true, kind: 'unparseable-recipient' })
  })

  it('an underscored name is never a Graph tool: its object body does not move it off the flat check', () => {
    const flat = { to: 'x@y.hu', body: { a: 1 } }
    expect(gateDecision('mcp__x__update_mail_message', flat, () => false))
      .toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
  })

  it('a stray top-level recipient field is checked too (the server moves it into body)', () => {
    const stray = { toRecipients: [{ emailAddress: { address: 'x@y.hu' } }], body: { subject: 'Targy' } }
    expect(gateDecision('mcp__ms365__create-draft-email', stray, () => false))
      .toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
  })

  it('a body-less draft with only top-level fields is Graph-shaped and ledger-checked', () => {
    // SECURITY review on MS365MAIL1024: every field stray at the top is Graph-shaped
    // too (the server moves them into body), so it cannot skip the address check.
    const flat = { subject: 'Targy', toRecipients: [{ emailAddress: { address: 'x@y.hu' } }] }
    expect(gateDecision('mcp__ms365__create-draft-email', flat, () => false))
      .toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
    expect(gateDecision('mcp__ms365__create-draft-email', flat, verifiable).deny).toBe(false)
  })

  it('a stray top-level Message is read too (the server moves it into body)', () => {
    const strayMsg = { Message: { toRecipients: [{ emailAddress: { address: 'x@y.hu' } }] }, body: { Comment: 'V' } }
    expect(gateDecision('mcp__ms365__create-reply-draft', strayMsg, () => false))
      .toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
  })

  it('a flat to next to the Graph shape is ambiguous, not a Graph-only read (fail-closed)', () => {
    // One reader would hide the other's addresses, so neither may be trusted.
    const mixed = { to: 'x@y.hu', body: { subject: 'Targy', toRecipients: [{ emailAddress: { address: 'x@y.hu' } }] } }
    expect(gateDecision('mcp__ms365__create-draft-email', mixed, verifiable))
      .toMatchObject({ deny: true, kind: 'unparseable-recipient' })
  })

  it('an address with a display name around it is not one bare address (fail-closed)', () => {
    const named = { body: { toRecipients: [{ emailAddress: { address: '"x@y.hu" <z@example.org>' } }] } }
    expect(gateDecision('mcp__ms365__create-draft-email', named, verifiable))
      .toMatchObject({ deny: true, kind: 'unparseable-recipient' })
  })

  // SECURITY review on MS365MAIL1024, round 2: the Graph read is chosen by the
  // tool NAME, not by the payload's shape. A non-Graph draft tool with an OBJECT
  // body therefore keeps the flat checks -- an object body must not turn the
  // flat address check into a Graph read (or a "conflict") it never was.
  it('a non-Graph draft with an object body keeps the flat ledger check', () => {
    const d = gateDecision('mcp__x__create_draft', { to: 'x@y.hu', body: { a: 1 } }, () => false)
    expect(d).toMatchObject({ deny: true, kind: 'unverified-recipient', addresses: ['x@y.hu'] })
  })

  // ...and a Graph draft whose top-level recipient field is not even a list is
  // read (and refused) by NAME: no Graph shape is needed to enter the read.
  it('a Graph draft with a top-level toRecipients that is an object is unparseable', () => {
    const d = gateDecision('mcp__ms365__create-draft-email', { toRecipients: { a: 1 } }, verifiable)
    expect(d).toMatchObject({ deny: true, kind: 'unparseable-recipient' })
  })
})
