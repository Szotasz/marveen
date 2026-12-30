import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { detectReauthNeeded, detectStartupNotices } from '../web/reauth-detect.js'
import { paneSignalsOf } from '../web/gromzo-agents.js'

// Dashboard reauth badge (Szabi 2026-06-03). Must fire on the distinctive
// Claude Code auth-failure strings, and NOT on ordinary chat that merely
// mentions "/login".
describe('detectReauthNeeded', () => {
  it('null/empty pane -> no reauth', () => {
    expect(detectReauthNeeded(null).needsReauth).toBe(false)
    expect(detectReauthNeeded('').needsReauth).toBe(false)
    expect(detectReauthNeeded(undefined).needsReauth).toBe(false)
  })

  it('detects "Please run /login"', () => {
    const r = detectReauthNeeded('Some output\n  Please run /login\n')
    expect(r.needsReauth).toBe(true)
    expect(r.reason).toMatch(/login/i)
  })

  it('detects the 401 invalid-credentials string', () => {
    const r = detectReauthNeeded('API Error: 401 Invalid authentication credentials')
    expect(r.needsReauth).toBe(true)
    expect(r.reason).toMatch(/401|credential/i)
  })

  it('detects "Not logged in"', () => {
    expect(detectReauthNeeded('Not logged in - Please run /login').needsReauth).toBe(true)
  })

  it('detects bare API Error: 401', () => {
    expect(detectReauthNeeded('request failed: API Error: 401').needsReauth).toBe(true)
  })

  it('detects OAuth token expired', () => {
    expect(detectReauthNeeded('Your OAuth token has expired.').needsReauth).toBe(true)
  })

  // ISSUE2817 (3): the pane a failed turn leaves, captured verbatim on Claude Code 2.1.325 with an invalid OAuth token
  // in a throwaway config (2026-11-16). The error is the reply, two lines above the box.
  const BOX = [
    '────────────────────────────────────────────────────────────',
    '❯ ',
    '────────────────────────────────────────────────────────────',
    '  ⏸ manual mode on · ? for shortcuts · ← for agents',
  ]
  const turn = (reply: string[]) => ['❯ say hi', '', ...reply, '', '✻ Worked for 2s · done 9:55 AM', '', ...BOX].join('\n')

  it('ISSUE2817: detects the auth error of the last turn when the completed-turn line sits between it and the box', () => {
    const live = turn(['⏺ Please run /login · API Error: 401 OAuth access token is invalid.'])
    expect(detectReauthNeeded(live)).toEqual({ needsReauth: true, reason: 'Please run /login' })
    const revoked = turn(['⏺ OAuth token revoked · Please run /login'])
    expect(detectReauthNeeded(revoked)).toEqual({ needsReauth: true, reason: 'OAuth token revoked' })
  })

  it('ISSUE2817: a reply that only mentions /login mid-sentence, or a stale failure before a newer prompt, does not fire', () => {
    expect(detectReauthNeeded(turn(['⏺ The fix is easy: if you see "Please run /login", restart the agent.'])).needsReauth).toBe(false)
    const stale = [
      '❯ say hi', '', '⏺ Please run /login · API Error: 401 OAuth access token is invalid.', '',
      '❯ /login', '', '  ⎿  Login successful', '', ...BOX,
    ].join('\n')
    expect(detectReauthNeeded(stale).needsReauth).toBe(false)
  })

  it('ISSUE2817 (Dani D1): an agent\'s own reply lines that open with a marker do not fire', () => {
    // Dani's measured shapes on #2823 at 1e52fbef: each read as an auth failure there.
    expect(detectReauthNeeded(turn(['⏺ API Error: 401 jött vissza a Stripe-tól, a kulcsot cserélni kell.'])).needsReauth).toBe(false)
    expect(detectReauthNeeded(turn([
      '⏺ Megnéztem a két hívást:',
      '  API Error: 401 jött a Supabase REST-től is.',
    ])).needsReauth).toBe(false)
    expect(detectReauthNeeded(turn([
      '⏺ Az ügynökök állapota:',
      '  ● Not logged in: a geri ügynök (régi)',
      '  ● Fut: a dani ügynök',
    ])).needsReauth).toBe(false)
    // The error line followed by another content line is not "the whole reply" either.
    expect(detectReauthNeeded(turn([
      '⏺ Please run /login · API Error: 401 OAuth access token is invalid.',
      '⏺ (the agent kept talking)',
    ])).needsReauth).toBe(false)
  })

  it('ISSUE2817: a revoked token is detected and named as revoked, not as the generic /login', () => {
    // The verbatim error a customer's main session failed with for ~10 h (marveen#2817).
    const r = detectReauthNeeded('  ⎿  OAuth token revoked · Please run /login')
    expect(r.needsReauth).toBe(true)
    expect(r.reason).toBe('OAuth token revoked')
    expect(detectReauthNeeded('Your OAuth token has been revoked.').reason).toBe('OAuth token revoked')
  })

  it('does NOT fire on a chat message mentioning /login as a topic', () => {
    const pane = '❯ hogyan működik a /login parancs?\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })

  it('does NOT fire on a normal idle pane', () => {
    const pane = '✻ Sautéed for 1m\n❯\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })

  it('does NOT fire when the marker is in scrollback ABOVE the tail (review false-positive)', () => {
    // Reproduces the review case: an agent reading reauth-detect.ts has the
    // markers high in scrollback, but its live tail is a normal idle prompt.
    const scrollback = [
      'reviewing: detects "Invalid authentication credentials"',
      'and "Please run /login" and "API Error: 401"',
      ...Array.from({ length: 20 }, (_, i) => `... work line ${i} ...`),
      '❯',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt',
    ].join('\n')
    expect(detectReauthNeeded(scrollback).needsReauth).toBe(false)
  })

  it('DOES fire when the marker is in the live tail', () => {
    const pane = [
      ...Array.from({ length: 20 }, (_, i) => `... work line ${i} ...`),
      'API Error: 401 Invalid authentication credentials',
      'Please run /login',
    ].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(true)
  })

  // Devy 2026-07-12: recovered agent still badged as broken. The stale
  // "Not logged in" transcript result sits inside the 15-line tail, ABOVE a
  // later "Login successful" -- but the live status line (above the input box)
  // shows a healthy context readout. The status line is what tracks auth.
  it('does NOT fire when a stale login failure is followed by a successful login', () => {
    const pane = [
      '  1 in_progress Devy kártya </scheduled-task>',
      '  ⎿  Not logged in · Please run /login',
      '✻ Crunched for 0s',
      '❯ /login',
      '  ⎿  Login interrupted',
      '❯ /login',
      '  ⎿  Login successful',
      '                                        ~290k uncached · /clear to start fresh',
      '──────────────────────────────────────────────────────────────── Devy ──',
      '❯ ',
      '────────────────────────────────────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })

  // Finy 2026-07-12, the genuinely-broken twin of the case above: the SAME
  // interrupted-login transcript, but the live status line still says so.
  it('DOES fire when the live status line above the input box reports the failure', () => {
    const pane = [
      '  ⎿  Login interrupted',
      '❯ /login',
      '  ⎿  Login interrupted',
      '                                            Not logged in · Run /login',
      '────────────────────────────────────────────────────────────── Finy ──',
      '❯ ',
      '──────────────────────────────────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n')
    const r = detectReauthNeeded(pane)
    expect(r.needsReauth).toBe(true)
    expect(r.reason).toMatch(/not logged in/i)
  })

  it('does NOT fire when a prior escalation message is quoted back into the pane (self-loop)', () => {
    // Reproduces the 2026-07-13 bug: the owner pastes the healer's own alert
    // (which embeds the raw marker text) back into the chat, and it re-matches.
    const pane = [
      ...Array.from({ length: 10 }, (_, i) => `... work line ${i} ...`),
      '🔐 A(z) bigme ágens halott OAuth tokent jelez (Please run /login) több mint ~9 perce.',
      'Manuális browser /login kell a dashboardon (az ügynök kártyáján a "Bejelentkezés" gomb), automatikusan nem gyógyítható.',
    ].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })

  it('does NOT fire on the quiet-hours morning summary quoted back either', () => {
    const pane = [
      '🔐 Reggeli token-összegzés: az éjszakai csendes sáv (23:00-06:00) alatt elnyomott riasztások. MOST IS halott tokent jelez:',
      '• bigme: Invalid authentication credentials (401) (~45 perce)',
      'Manuális browser /login kell a dashboardon (az ügynök kártyáján a "Bejelentkezés" gomb).',
    ].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })

  // 2026-07-15 bootcamp "mass /login": the pane was NOT an auth failure but
  // Claude Code's first-run picker (hasCompletedOnboarding lost from
  // ~/.claude.json). It blocks the agent identically, so it must badge.
  it('detects the first-run "Select login method" onboarding picker', () => {
    const pane = [
      ' Welcome to Claude Code',
      '',
      ' Select login method:',
      '',
      ' ❯ 1. Claude account with subscription',
      '   2. Anthropic Console account',
    ].join('\n')
    const r = detectReauthNeeded(pane)
    expect(r.needsReauth).toBe(true)
    expect(r.reason).toMatch(/onboarding picker/i)
  })

  it('does NOT fire on a chat that merely mentions the picker in scrollback', () => {
    const pane = [
      '❯ a "Select login method" képernyőről beszéltünk',
      ...Array.from({ length: 20 }, (_, i) => `... work line ${i} ...`),
      '──────────────────────────────────────────────────────────────────────',
      '❯ ',
      '──────────────────────────────────────────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })
})

// Second first-run-gate marker: the state a blind Enter on the picker advances
// into (observed live 2026-07-16: channels.sh's first-run guard selected
// option 1 and parked the session on the browser sign-in screen).
describe('detectReauthNeeded: browser sign-in screen', () => {
  it('detects the sign-in URL screen', () => {
    const pane = [
      ' Use the url below to sign in:',
      '',
      ' https://claude.ai/oauth/authorize?code=...',
      '',
      ' Paste code here if prompted >',
    ].join('\n')
    const r = detectReauthNeeded(pane)
    expect(r.needsReauth).toBe(true)
    expect(r.reason).toMatch(/sign-in screen/i)
  })

  it('does NOT re-fire on the healer escalation quoting the picker reason (self-loop regression)', () => {
    const pane = [
      ...Array.from({ length: 10 }, (_, i) => `... work line ${i} ...`),
      '🔐 A(z) boni ágens halott OAuth tokent jelez (First-run onboarding picker (Select login method)) több mint ~9 perce.',
      'Manuális browser /login kell a dashboardon (az ügynök kártyáján a "Bejelentkezés" gomb), automatikusan nem gyógyítható.',
    ].join('\n')
    expect(detectReauthNeeded(pane).needsReauth).toBe(false)
  })
})

// GAGENTAUTHHONESTY1218 (Ábel's measurement on the gz025r2 QA VM, card comment 46406): a session without a valid Claude
// sign-in, before its first turn, shows only Claude Code's startup notices. The three lines below are Ábel's capture of
// the agent-anna pane, verbatim (agents/abel/work/probe025/r2/vm-annach-ro-out.txt; his capture kept only the matching
// lines and cut them at 200 characters). The layout around them (welcome banner above, the idle input box below) is the
// real Claude Code 2.1.291 capture in fixtures/mcp-reconnect-cli-2.1.291/idle.txt, whose own notice line is the same
// 401 notice (that probe ran on a fake key).
const IDLE_2_1_291 = readFileSync(new URL('./fixtures/mcp-reconnect-cli-2.1.291/idle.txt', import.meta.url), 'utf8')
const ANNA_NOTICES = [
  '⚠ Remote managed settings failed to load (authentication rejected (401)) · no',
  '▎ --channels ignored (plugin:gromzo-channel@gromzo-local)',
  '▎ Channels are not currently available',
]
const NOTICE_LINE = /^⚠ Remote managed settings failed to load.*$/m
const annaPane = IDLE_2_1_291.replace(NOTICE_LINE, ANNA_NOTICES.join('\n'))

describe('detectStartupNotices (GAGENTAUTHHONESTY1218)', () => {
  it('the layout: the fixture has one notice line, above the input box', () => {
    expect(IDLE_2_1_291.match(new RegExp(NOTICE_LINE.source, 'gm'))).toHaveLength(1)
    expect(annaPane).toContain(ANNA_NOTICES[1])
  })
  it('Ábel\'s anna pane: the agent card\'s detector says signed in (the measured gap), the startup notices do not', () => {
    expect(detectReauthNeeded(annaPane).needsReauth).toBe(false)
    expect(detectStartupNotices(annaPane)).toEqual({ authRejected: true, channelsIgnored: true })
  })
  it('the real 2.1.291 capture: the rejected sign-in alone, channels not mentioned', () => {
    expect(detectStartupNotices(IDLE_2_1_291)).toEqual({ authRejected: true, channelsIgnored: false })
  })
  it('the row signals on the real panes: anna needs a sign-in and her channel is down; the 2.1.291 capture, whose 401 notice is alone, reads nothing (Samu\'s review 6418525965)', () => {
    expect(paneSignalsOf(annaPane, detectReauthNeeded, detectStartupNotices)).toEqual({ needsReauth: true, channelDown: true })
    expect(paneSignalsOf(IDLE_2_1_291, detectReauthNeeded, detectStartupNotices)).toEqual({ needsReauth: false, channelDown: false })
  })
  it('each channel line counts on its own', () => {
    expect(detectStartupNotices(ANNA_NOTICES[1]).channelsIgnored).toBe(true)
    expect(detectStartupNotices(ANNA_NOTICES[2]).channelsIgnored).toBe(true)
    expect(detectStartupNotices(ANNA_NOTICES[1]).authRejected).toBe(false)
  })
  it('a pane without the notices, and no pane: nothing', () => {
    const healthy = IDLE_2_1_291.replace(NOTICE_LINE, '')
    expect(detectStartupNotices(healthy)).toEqual({ authRejected: false, channelsIgnored: false })
    expect(detectStartupNotices(null)).toEqual({ authRejected: false, channelsIgnored: false })
    expect(detectStartupNotices('')).toEqual({ authRejected: false, channelsIgnored: false })
  })
  it('a transcript line that quotes a notice does not count (indented, behind a reply or tool glyph)', () => {
    for (const quote of ANNA_NOTICES.flatMap((l) => [`  ${l}`, `⏺ ${l}`, `  ⎿  ${l}`, `     ${l}`])) {
      expect(detectStartupNotices(quote), quote).toEqual({ authRejected: false, channelsIgnored: false })
    }
  })
})

// GAUTH401CACHED1219 (card comment 46603, Samu's decision 46606): two real Claude Code 2.1.353 captures of a config
// that was signed in before, running on a rejected token (fixtures/claude-code-2.1.353-auth/README.md).
const FAILED_TURN_2_1_353 = readFileSync(new URL('./fixtures/claude-code-2.1.353-auth/failed-turn.txt', import.meta.url), 'utf8')
const POLICY_WAIT_2_1_353 = readFileSync(new URL('./fixtures/claude-code-2.1.353-auth/startup-policy-wait.txt', import.meta.url), 'utf8')
const BOX_2_1_353 = [
  '──────────────────────────────────────────────────────────────────────────────── Boni ─',
  '❯ ',
  '────────────────────────────────────────────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
]
const turn353 = (reply: string[]) => ['❯ say hi', '', ...reply, '', ...BOX_2_1_353].join('\n')
// The idle-compaction notice, verbatim from Boni's 2.1.353 pane (2026-12-19): the same "∷" system-line glyph.
const COMPACTED_IDLE = [
  '∷ Compacted while idle, before the prompt cache expired · turn off with',
  '  "idleCompaction": false in settings.json',
]
const POLICY_PAIR = [
  "  --dangerously-load-development-channels waiting for your organization's policy (plugin:msgprobe@msgloss-mkt)",
  '  Messages are dropped until it loads',
]

describe('detectReauthNeeded: the "∷" failed-turn line of 2.1.353 (GAUTH401CACHED1219 A)', () => {
  it('the real failed turn: needs a sign-in, by the turn\'s own line; the Gromzo row reads it too', () => {
    expect(FAILED_TURN_2_1_353).toContain('∷ Please run /login · API Error: 401 Invalid bearer token')
    expect(detectReauthNeeded(FAILED_TURN_2_1_353)).toEqual({ needsReauth: true, reason: 'Please run /login' })
    expect(detectStartupNotices(FAILED_TURN_2_1_353)).toEqual({ authRejected: true, channelsIgnored: false })
    expect(paneSignalsOf(FAILED_TURN_2_1_353, detectReauthNeeded, detectStartupNotices)).toEqual({ needsReauth: true, channelDown: false })
  })
  it('every last-turn marker takes the "∷" lead', () => {
    expect(detectReauthNeeded(turn353(['∷ OAuth token revoked · Please run /login']))).toEqual({ needsReauth: true, reason: 'OAuth token revoked' })
    expect(detectReauthNeeded(turn353(['∷ OAuth token has expired · Please run /login']))).toEqual({ needsReauth: true, reason: 'OAuth token expired' })
    expect(detectReauthNeeded(turn353(['∷ Not logged in · Please run /login']))).toEqual({ needsReauth: true, reason: 'Please run /login' })
    expect(detectReauthNeeded(turn353(['∷ API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'])))
      .toEqual({ needsReauth: true, reason: 'API Error: 401' })
  })
  it('the idle-compaction "∷" line does not fire: as the last turn\'s first line, after a turn, or right above the box', () => {
    expect(detectReauthNeeded(turn353(COMPACTED_IDLE)).needsReauth).toBe(false)
    const afterTurn = ['❯ say hi', '', '⏺ Kész.', '', '✻ Brewed for 4m 22s · done 22:53', '', ...COMPACTED_IDLE, '', ...BOX_2_1_353]
    expect(detectReauthNeeded(afterTurn.join('\n')).needsReauth).toBe(false)
    expect(detectReauthNeeded([...COMPACTED_IDLE, ...BOX_2_1_353].join('\n')).needsReauth).toBe(false)
  })
  it('a reply that quotes the line reads as before: behind ⏺, indented, or under an intro line it does not fire', () => {
    const line = '∷ Please run /login · API Error: 401 Invalid bearer token'
    expect(detectReauthNeeded(turn353([`⏺ ${line}`])).needsReauth).toBe(false)
    expect(detectReauthNeeded(turn353([`  ${line}`])).needsReauth).toBe(false)
    expect(detectReauthNeeded(turn353(['⏺ Ezt láttam a panelen:', `  ${line}`])).needsReauth).toBe(false)
    expect(detectReauthNeeded(turn353([line, '⏺ (the agent kept talking)'])).needsReauth).toBe(false)
    // Unchanged: the ⏺-led error as the whole reply fires, as it did on 2.1.325.
    expect(detectReauthNeeded(turn353(['⏺ Please run /login · API Error: 401 OAuth access token is invalid.'])).needsReauth).toBe(true)
  })
})

describe('detectStartupNotices: the channel held for the organization\'s policy (GAUTH401CACHED1219 B)', () => {
  it('the real startup pane: sign-in rejected and the channel down, so the row needs a sign-in; the agent card\'s detector stays as it is', () => {
    expect(detectReauthNeeded(POLICY_WAIT_2_1_353).needsReauth).toBe(false)
    expect(detectStartupNotices(POLICY_WAIT_2_1_353)).toEqual({ authRejected: true, channelsIgnored: true })
    expect(paneSignalsOf(POLICY_WAIT_2_1_353, detectReauthNeeded, detectStartupNotices)).toEqual({ needsReauth: true, channelDown: true })
  })
  it('the pair without the 401 notice: the channel is down, no sign-in claim', () => {
    const pane = POLICY_WAIT_2_1_353.replace(/^⚠ Remote managed settings failed to load.*$/m, '')
    expect(detectStartupNotices(pane)).toEqual({ authRejected: false, channelsIgnored: true })
    expect(paneSignalsOf(pane, detectReauthNeeded, detectStartupNotices)).toEqual({ needsReauth: false, channelDown: true })
  })
  it('the --channels spelling counts too (the VM loads with it; that shape is not measured)', () => {
    const pane = [POLICY_PAIR[0].replace('--dangerously-load-development-channels', '--channels'), POLICY_PAIR[1], ...BOX_2_1_353].join('\n')
    expect(detectStartupNotices(pane).channelsIgnored).toBe(true)
  })
  it('only the pair counts: one line alone, or the two apart, does not', () => {
    expect(detectStartupNotices([POLICY_PAIR[0], ...BOX_2_1_353].join('\n')).channelsIgnored).toBe(false)
    expect(detectStartupNotices([POLICY_PAIR[1], ...BOX_2_1_353].join('\n')).channelsIgnored).toBe(false)
    expect(detectStartupNotices([POLICY_PAIR[0], '', POLICY_PAIR[1], ...BOX_2_1_353].join('\n')).channelsIgnored).toBe(false)
  })
  it('a quote does not count: after the first prompt line, or behind another lead', () => {
    expect(detectStartupNotices(turn353(['⏺ Ezt láttam induláskor:', ...POLICY_PAIR])).channelsIgnored).toBe(false)
    for (const lead of ['⏺ ', '   ', '  ⎿  ', '▎ ']) {
      const quoted = POLICY_PAIR.map((l) => lead + l.trimStart())
      for (const pair of [quoted, [quoted[0], POLICY_PAIR[1]], [POLICY_PAIR[0], quoted[1]]]) {
        const pane = [...pair, ...BOX_2_1_353].join('\n')
        expect(detectStartupNotices(pane).channelsIgnored, JSON.stringify(pair)).toBe(false)
      }
    }
  })
})
