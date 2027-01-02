// Pure-logic detector for a tmux pane running Claude Code.
//
// Motivation: the scheduler used a single regex (`/esc to interrupt/`) to
// decide whether a target session could accept a new prompt. Between a
// user turn's submission and the spinner's first render there is a frame-
// scale window where the footer shows only `⏵⏵ bypass permissions on
// (shift+tab to cycle)` WITHOUT the `· esc to interrupt` suffix. A
// scheduler tick landing in that window mis-detected "ready", called
// sendPromptToSession, and the prompt sat in the input buffer until the
// post-send retry gave up. The new detector:
//
//   - Recognises a wider range of positive busy indicators (spinner
//     glyph labels + token-count pattern + tool-use mid-turn lines)
//     so the frame-level footer gap no longer yields a false positive.
//   - Returns a discrete state so the caller can distinguish idle /
//     busy / typing / unknown and react per state.
//
// The module has ZERO imports so it is trivially unit-testable against
// captured pane fixtures. The I/O (capture-pane + double-sample) lives
// in src/web.ts alongside the rest of the scheduler.

export type PaneState = 'idle' | 'busy' | 'typing' | 'unknown' | 'error'

// Claude Code shows the footer in one of two modes: the default "bypass"
// permissions mode (permissive) and the "strict" mode. Both are "idle"
// surfaces. If neither is visible the pane is not a recognised Claude
// Code surface and we report 'unknown' rather than guess.
//
// The bypass-mode footer has known trailing variants after the
// "bypass permissions on" prefix: the original "(shift+tab to cycle)"
// hint, and the background-shells indicator which Claude Code
// substitutes when one or more BashTool background shells are running
// in the session. The background-shells indicator itself comes in two
// shapes depending on whether the tasks panel is visible:
//   - tasks visible:  "· N shells · ctrl+t to hide tasks · ↓ to manage"
//   - tasks hidden:   "· N shells · ↓ to manage"
// All variants must classify as idle, otherwise sessions that spawn
// background shells (gh poll, file watchers, long-running build) get
// stuck pending forever.
//
// The shells-variant requires either the "· ctrl+t" marker or the
// "· ↓ to manage" tail after the shell count, rather than just the
// bare "· N shell(s)" prefix. Two reasons:
//   (a) one of these tails is always what Claude Code actually renders,
//       so insisting on either rejects malformed or mid-render frames;
//   (b) it disambiguates the footer from scrollback content that
//       happens to contain "bypass permissions on · 1 shell" verbatim
//       (an echoed log line, a quoted message, etc.) which would
//       otherwise be misread as idle.
// The idle footer's trailing action area is highly variable: `(shift+tab to
// cycle)`, or `· N shells · ctrl+t`, or -- when a background monitor and/or
// sub-agents are present -- `· N monitor · ← for agents · ↓ to manage`. The
// previous regex only accepted the `· \d+ shells ·` shape, so a session running
// a background monitor (footer `· 1 monitor · ← for agents · ↓ to manage`) was
// mis-read as 'unknown' and the router/scheduler silently refused to deliver to
// it -- a fleet-wide delivery hole. Match `bypass permissions on` + EITHER the
// shift+tab hint OR any `·`-separated tail ending in a known idle action (ctrl+t
// / ↓ to manage). Busy states are filtered above (esc to interrupt / busy
// indicators / paste placeholder), so this stays idle-specific.
//
// THE MODE PREFIX IS NOT ALWAYS `bypass permissions`. That was the whole bug:
// the footer names whichever permission mode the session is in --
// `bypass permissions on`, `accept edits on`, `plan mode on`, `auto mode on`,
// `manual mode on` -- and only the first was accepted. Every agent NOT in
// bypass mode read as 'unknown', so the router refused to deliver to it. On
// 2026-07-27 that silently swallowed four messages to an agent sitting in
// `accept edits on`, while bypass-mode agents received everything.
//
// Deliberately NOT an enumeration of the five known modes. An earlier attempt
// at this fix listed `auto mode on` and `manual mode on` and still missed
// `accept edits on` -- the mode that was actually losing messages. Whatever
// list we write today, Claude Code adds a mode tomorrow and the hole reopens.
// So: one to three words followed by `on`, and the anti-false-positive work is
// left where it already was -- in the REQUIRED TAIL. A bare `... on` in
// scrollback still will not match; it needs the shift+tab hint or a `·`
// separated idle action, which is UI chrome that prose does not carry.
// `← for agents` is the FleetView tail on current builds; older tails kept.
// THE TAIL IS NOT ALWAYS THERE, AND A FOOTER WITHOUT ONE IS STILL A FOOTER
// (measured 2026-10-24 on agent-helga, a strict-profile agent). Her live footer
// read exactly `  ⏸ manual mode on` -- no shift+tab hint, no `·`-separated
// action -- so every branch above missed it, the pane read 'unknown', and the
// router refused to deliver. The hole is not cosmetic and not transient: the
// agent launches without `--dangerously-skip-permissions` BECAUSE its security
// profile is strict (agent-process.ts: `permissionMode === 'strict'` drops the
// flag), so this footer shape is what that agent renders ALWAYS. A restart does
// not fix it; her last successful delivery was 2026-09-23.
// The fix keeps the anti-prose guard but moves the anchor from the TAIL to the
// MODE GLYPH: `⏸` / `⏵` is UI chrome that scrollback prose does not carry, and
// Claude Code renders it immediately before the mode phrase. A quoted
// "bypass permissions on" in a log line still does not match, because it has no
// glyph. Same reasoning as the tails, different piece of chrome.
// The glyph branch requires the mode to END THE LINE. Without that it also
// swallowed the half-rendered shells footer (`⏵⏵ bypass permissions on · 1 shell`),
// which the suite pins as 'unknown' on purpose: a truncated tail is a mid-render
// frame, not an idle surface. Caught by that very test on the first run of this
// change. So: glyph + mode + end of line = tail-less footer; glyph + mode + a
// PARTIAL tail stays rejected, and a COMPLETE tail is matched by the branches above.
const IDLE_FOOTER_GLYPH_MODE_RX = /[⏸⏵]+ ((?:[A-Za-z][\w-]* ){1,3})on[ \t]*(?:\r?\n|$)/
const IDLE_FOOTER_RX = /(?:[A-Za-z][\w-]* ){1,3}on(?: \(shift\+tab to cycle\)| · [^\n]*?(?:ctrl\+t|↓ to manage|← for agents))|[⏸⏵]+ (?:[A-Za-z][\w-]* ){1,3}on[ \t]*(?:\r?\n|$)|\? for shortcuts/

// tmux clips the footer to the pane width and marks the cut with `…`, so on a
// narrow pane the required tail arrives as `← for agen…` and IDLE_FOOTER_RX
// cannot match: the pane reads 'unknown' and every idle-waiting consumer stalls
// (observed 2026-08-22: the context guard force-restarted an agent 20 minutes
// after it had written its HANDOFF.md). Two `·` separators before the cut keep
// it UI chrome; a clipped prose line rarely carries more than one.
//
// KEPT OUT OF IDLE_FOOTER_RX ON PURPOSE, and only ever tested against the LAST
// non-empty line (see idleFooterIndex). An earlier version folded it into the
// shared regex with the `m` flag, so it matched the end of ANY line: a clipped
// footer or a prose line ending in `…` in the scrollback above an open
// permission prompt made the pane read idle, and delivery could type a message
// plus Enter into the dialog with "1. Yes" preselected (#1743 review).
const FOOTER_TRUNCATED_RX = /(?:[A-Za-z][\w-]* ){1,3}on · [^\n]*·[^\n]*…\s*$/

// VAGTECHIDLE1009 (customer report, Vág-Tech, 2026-10-09; also seen on our own
// fleet 2026-10-08): while a background shell is still running, the footer can
// END in its count -- `⏵⏵ bypass permissions on · 1 shell` -- with none of the
// tails IDLE_FOOTER_RX requires (`ctrl+t`, `↓ to manage`, `← for agents`). The
// pane then read 'unknown', paneLooksIdle never became true, and every
// readiness-gated path stopped: delivery, the auto-restart idle guard (6.5 and
// 18.5 hours of silence at the customer). Same rule as the clipped form: the
// mode word, `on`, then only `· N shell(s)` and an optional `· N monitor(s)`
// to the end of the line, and ONLY on the last non-empty line, so the same
// words quoted in a log line in the scrollback never count.
// COMMATAIL1022: newer builds join the counts with a comma, "· 1 shell, 1 monitor".
// The comma takes exactly one space, and a bare tail with any other count stays
// 'unknown'. The line must also START like the live footer, blanks and the mode
// glyph (⏵⏵, ⏵, ⏸): detectPaneState returns 'idle' on this footer even without an
// input box above it, so a log line or a sentence in the footer slot that ends in
// the same words must not match.
// MONITORTAIL1025 (measured 2026-10-25 on two builder panes): the count can be a MONITOR alone or first --
// `⏵⏵ bypass permissions on · 1 monitor`, shell-less and hint-less, with an empty prompt above, while a Monitor
// waits on a long run. That read 'unknown': the router held the bus for hours and the not-ready path raised a
// [session-stuck] every 10 minutes on a live session. The tail is now one or more `N shell(s)` / `N monitor(s)`
// counters in any order, joined as before (` · ` or a comma and one space); any other kind still stays 'unknown'.
const FOOTER_COUNT = String.raw`\d+ (?:shells?|monitors?)`
const FOOTER_SHELL_TAIL_RX = new RegExp(
  String.raw`^\s*[\u23F5\u23F8]{1,2} (?:[A-Za-z][\w-]* ){1,3}on(?: \(shift\+tab to cycle\))? · ${FOOTER_COUNT}(?:(?: ·|,) ${FOOTER_COUNT})*\s*$`,
)

// PANEFOOTERQUOTE1114: how the LIVE footer line starts. Measured on Claude Code
// 2.1.325 in six permission modes (manual, plan, accept edits, auto, don't ask,
// bypass; 80 and 60 columns): two blanks, the mode glyph (one ⏸, or ⏵⏵), a blank.
// The bare `? for shortcuts` footer of older builds starts with the hint itself.
// A sentence that QUOTES the footer words (a message body, a log line, an echoed
// command) does not start like this.
const FOOTER_START_RX = /^\s*(?:[⏵⏸]{1,2} |\? for shortcuts)/

// Codex CLI 0.174.0, after its first turn, draws its whole idle footer as exactly
// `  ← for agents · ? for shortcuts` (captured at 120, 80, 60 and 40 columns).
// IDLE_FOOTER_RX finds the shortcuts words, but the arrow lead is not a
// FOOTER_START_RX shape. The COMPLETE row only, blanks allowed at its edges: a
// sentence that carries the row's words, or a partial hint, is not a footer.
// Codex 0.172.0 (captured, #3490) right-aligns more on the same row after a
// wide gap: `⚠ 1 warning · f2 to view` when it falls back to its bundled
// bubblewrap; the source also puts the context indicator there. A right-hand
// part after two or more blanks is allowed; one blank and more words is not.
const CODEX_IDLE_FOOTER_RX = /^\s*← for agents · \? for shortcuts(?: {2,}\S.*)?\s*$/

// Issue #3490: Codex CLI 0.172 draws its composer WITHOUT the rules 0.174
// frames it with: the `›` row, then the status row, then the idle hint
// (shape from the bug report, not a capture of ours). Text after `›` is
// either a draft or the placeholder, and a plain capture cannot tell them
// apart; the placeholder is drawn DIM (read from the 0.172.0 source,
// chat_composer.rs) while the status row and the hint are not, so any text
// reads as a draft here and the readiness check's dim-stripped re-read
// (idleConsideringDimGhost) is what turns a placeholder-only composer idle.
// No placeholder sentence is matched. Walking up from the footer over at most
// CODEX_UNFRAMED_MAX_ROWS non-blank rows: a rule before the `›` row means the
// framed layout (left to the box logic below); no `›` row means the composer
// was not found. More than one non-blank row between `›` and the footer is
// read as a multi-line draft: the dangerous reading is a false empty one.
const CODEX_UNFRAMED_MAX_ROWS = 4

function codexUnframedComposerDraft(lines: string[], footerIdx: number): 'framed' | 'missing' | 'draft' | 'empty' {
  let between = 0
  for (let i = footerIdx - 1; i >= 0; i--) {
    const row = stripAllAnsi(lines[i])
    if (row.trim() === '') continue
    if (BOX_SEP_RX.test(row)) return 'framed'
    const prompt = /^[ \t]*›(.*)$/.exec(row)
    if (prompt) return prompt[1].trim() !== '' || between > 1 ? 'draft' : 'empty'
    if (++between >= CODEX_UNFRAMED_MAX_ROWS) return 'missing'
  }
  return 'missing'
}

function isLiveFooterLine(line: string): boolean {
  const stripped = stripAllAnsi(line)
  return IDLE_FOOTER_RX.test(line) && (FOOTER_START_RX.test(stripped) || CODEX_IDLE_FOOTER_RX.test(stripped))
}

/**
 * Index of the idle footer line, or -1.
 *
 * PANEFOOTERQUOTE1114: the footer is looked for WHERE THE UI DRAWS IT, not on
 * the first line of the pane that carries its words. Until this change the
 * first matching line won, so a line that merely quoted the footer ("bypass
 * permissions on (shift+tab to cycle)" in a message, `3 shells` in an old log
 * line) became the footer: a parked message under it could not be read, a
 * background-work count came from scrollback, and one such line above a real
 * permission card made the pane read idle.
 *   - With an input-box separator on screen (a column-0 rule): the footer is
 *     the first line UNDER THE LAST separator that matches the footer pattern
 *     AND starts like the live footer. Not "the line right under it": on the
 *     quota wall a warning and a status line sit between the two.
 *   - With no separator on screen: only the LAST non-empty line can be the
 *     footer, under the same two tests.
 *   - The tmux-clipped form and the bare background-shell tail
 *     (VAGTECHIDLE1009) count ONLY as the last non-empty line, as before. A
 *     dialog replaces the input box and footer, so its last line is the
 *     dialog's own hint, never a clipped footer.
 * Not solved here, and not solvable from the text: a line with the exact
 * footer shape (same indent and glyph) inside a dialog card's body.
 */
function idleFooterIndex(lines: string[]): number {
  let last = lines.length - 1
  while (last >= 0 && lines[last].trim() === '') last--
  if (last < 0) return -1
  let sep = last
  while (sep >= 0 && !BOX_SEP_RX.test(lines[sep])) sep--
  if (sep >= 0) {
    for (let i = sep + 1; i <= last; i++) if (isLiveFooterLine(lines[i])) return i
  } else if (isLiveFooterLine(lines[last])) {
    return last
  }
  return FOOTER_TRUNCATED_RX.test(lines[last]) || FOOTER_SHELL_TAIL_RX.test(lines[last]) ? last : -1
}

function hasIdleFooter(lines: string[]): boolean {
  return idleFooterIndex(lines) >= 0
}

/**
 * PANEFOOTEROUTSIDE1114: the live idle footer line, or null. The ONE footer
 * anchor for consumers outside this module: channel-plugin-unlock calls it,
 * and the two ports (scripts/stuck-modal-guard.sh `footer-line`,
 * scripts/telegram-live-progress.py `live_footer_line`) re-implement exactly
 * this over plain `capture-pane -p` text; a parity test runs all three over
 * one corpus. Same lines as idleFooterIndex: no background-agent split, so a
 * port does not need one (the footer sits above that block and under the last
 * separator, where the search finds it).
 */
export function liveFooterLine(pane: string | null): string | null {
  if (!pane) return null
  const lines = pane.split('\n')
  const idx = idleFooterIndex(lines)
  return idx < 0 ? null : lines[idx]
}

/**
 * PANEFOOTEROUTSIDE1114: true when a line on screen carries the footer words
 * but no live footer is where the UI draws it -- a quoted footer above an open
 * dialog, or a footer shape this module does not know. The stuck-session
 * report names this cause instead of a bare 'unknown'.
 */
export function footerWordsOffAnchor(pane: string | null): boolean {
  if (!pane || liveFooterLine(pane) !== null) return false
  return pane.split('\n').some((line) => IDLE_FOOTER_RX.test(stripAllAnsi(line)))
}

/**
 * IDLEFLUSHVETO812: background work an idle-LOOKING pane is still waiting on.
 * The footer counts BashTool background shells (`N shell(s)`) and running
 * Monitors (`N monitor(s)`); a background-agent block with a live clock is
 * sub-agents at work. All three classify the pane as idle (they must, or the
 * router would never deliver to it), and the transcript stays quiet while they
 * run, so the idle-flush tier cannot tell such a session from a finished one.
 * A flush restarts the session and kills that work. The counts are read ONLY
 * on the live idle footer line (idleFooterIndex) and on the rows under it,
 * never from scrollback.
 * null = no recognised idle footer (nothing to say either way).
 *
 * BGTASKSCOUNT1229: two measured shapes used to read as "no background work".
 *   - Work of different kinds shares ONE counter, `· 2 background tasks` (one
 *     shell and one sub-agent, 2.1.358), in place of the shell / monitor ones.
 *   - A running dynamic workflow draws its `◯` row straight under the footer,
 *     with no `main` header. When it is the only work, the footer carries no
 *     counter at all, so the row is the one sign of it.
 * `agents` counts every `◯` row under the footer that shows a live clock,
 * sub-agent or workflow, under a header or not; a row of an unknown shape next
 * to them does not hide them (detectBackgroundAgents, which feeds the
 * dashboard's count, stays strict). `tasks` is the shared counter and already
 * includes those rows; it is absent when the footer draws none.
 */
export function detectBackgroundWork(pane: string | null): { shells: number; monitors: number; agents: number; tasks?: number } | null {
  if (!pane) return null
  const lines = pane.split('\n')
  const idx = idleFooterIndex(splitBackgroundAgentBlock(lines)?.above ?? lines)
  if (idx < 0) return null
  const footer = stripAllAnsi(lines[idx])
  const count = (rx: RegExp) => Number(rx.exec(footer)?.[1] ?? 0)
  const tasks = count(/(?:·|,) (\d+) background tasks?\b/)
  return {
    shells: count(/(?:·|,) (\d+) shells?\b/),
    monitors: count(/(?:·|,) (\d+) monitors?\b/),
    agents: lines.slice(idx + 1).filter(l => BG_AGENT_ROW_RX.test(l) && BG_AGENT_RUNNING_RX.test(l)).length,
    ...(tasks > 0 ? { tasks } : {}),
  }
}

/** True when the idle-looking pane still runs a background shell, a Monitor, a sub-agent or a dynamic workflow. */
export function hasBackgroundWork(pane: string | null): boolean {
  const w = detectBackgroundWork(pane)
  return w !== null && (w.shells > 0 || w.monitors > 0 || w.agents > 0 || (w.tasks ?? 0) > 0)
}

// Positive busy signals. ANY match anywhere in the pane means the turn
// is mid-flight, even if the footer looks idle for a frame.
//
// Deliberately narrow: only signals that disappear THE MOMENT a turn
// ends. Two failure modes we explicitly avoid:
//
//   (A) Scrollback persistence. Tool-use summary lines (`Searched for /
//       Listed / Read`) stay rendered above the input box after the
//       turn ends, and Claude Code never overwrites them. A regex
//       matching those would starve the scheduler forever.
//
//   (B) Prose false positive. The standalone word "Thinking…" or
//       "Crafting…" could legitimately appear in Claude's reply text
//       (Markdown headings, list items, quoted content). Matching the
//       label alone would read that prose as mid-turn. To avoid this
//       we require the label to be followed by the parenthesised
//       runtime marker `(Ns · ↓` -- an UI chrome signature that
//       cannot appear in reply text.
//
// The load-bearing signal is the tokens-down-arrow pattern `(Ns · ↓N`,
// which every extended-thinking turn renders regardless of spinner
// label. `esc to interrupt` is the footer-scoped fallback checked only
// in the live footer region (see LIVE_FOOTER_REGION_LINES below) to
// prevent prose-quoting false positives. A future Claude Code release
// that renames the spinner labels will miss the label regex but still
// be caught by the tokens pattern.

// Elapsed-time shape inside the turn marker. Claude Code does NOT render a
// flat second count once a turn passes a minute: it switches to `1m 16s`, and
// the seconds-only pattern that used to sit in both regexes below simply
// stopped matching there. Measured on a live fleet pane 2026-09-06:
//
//   seconds form   "(52s · ↓ 2.6k tokens)"     -> matched before and still does
//   minute form    "(1m 16s · ↓ 4.0k tokens)"  -> did NOT match before this fix
//
// The minute form above is the verbatim capture from a busy fleet pane, not a
// retyped lookalike.
//
// The gap was not cosmetic. These patterns exist to cover the frame-level
// window where the footer has not yet re-rendered `· esc to interrupt`, so
// for the whole of a turn longer than 60 seconds the pane had ONE busy signal
// instead of two -- and a long turn is exactly when a mis-detected 'idle'
// costs the most (a prompt injected into a working pane).
//
// The hour segment is defensive, not measured: no live pane in the fleet ran
// long enough to render one. It widens nothing dangerous, because every use
// still requires the `· ↓N` chrome tail that prose cannot produce.
//
// One fragment, one definition: both patterns below and all eight busy-scan
// call sites read the same shape, so the next rendering change is a one-line
// edit rather than a hunt for copies.
const TURN_ELAPSED = String.raw`(?:\d+h\s*)?(?:\d+m\s*)?\d+s`

// Codex-only copy of TURN_ELAPSED whose `\s` classes are `[ \t]`: `\s` also
// spans line breaks, so a row split across two lines read as one live status.
const CODEX_TURN_ELAPSED = TURN_ELAPSED.replace(/\\s/g, '[ \t]')

const BUSY_INDICATORS: RegExp[] = [
  // NOTE: /\besc to interrupt\b/ is NOT in this list.
  // It is checked separately via BUSY_ESC_TO_INTERRUPT_RX scoped to the
  // bottom LIVE_FOOTER_REGION_LINES lines, because a watchdog report or
  // tool-call output that quotes the phrase in scrollback would otherwise
  // permanently pin the session as busy (81-retry starvation incident).
  //
  // These patterns are ALSO region-scoped (to BUSY_LIVE_REGION_LINES, see
  // below) for the same reason: a completed turn's final spinner frame
  // "Accomplishing… (3m 8s · ↓ 9.3k tokens)" is NOT always overwritten on
  // completion -- only the footer line is. A stale token-counter line left
  // rendered ABOVE the live (empty) input box of a genuinely idle session
  // would otherwise match whole-pane and pin it busy forever (observed:
  // 94 consecutive scheduler retries on an idle neo-channels session,
  // 2026-06-30). The live spinner/token line renders just above the input
  // box during a real turn, so the bottom-region scope still catches it.
  //
  // Tokens-down-arrow counter: "(52s · ↓ 2.6k tokens ...", "(1m 16s · ↓ 4.0k tokens)"
  new RegExp(String.raw`\(\s*${TURN_ELAPSED}\s*·\s*↓\s*\d`),
  // Known spinner labels paired with the turn-scoped `(Ns · ↓` tail on
  // the same line. The tail requirement kills the "Thinking…" prose
  // false positive. Non-exhaustive by design; the bare tokens pattern
  // above is the authoritative fallback.
  new RegExp(
    String.raw`\b(?:Combobulating|Beaming|Thinking|Pondering|Reticulating|Configuring|Noodling|Ruminating|Percolating|Cogitating|Deliberating|Contemplating|Musing|Brewing|Synthesizing|Distilling|Refining|Simmering|Crafting|Formulating|Consulting|Unfurling|Unspooling|Unraveling)…\s*\(\s*${TURN_ELAPSED}\s*·\s*↓`,
  ),
  // Hook phase (HOOKPHASEBUSY1027). While Claude Code runs the hooks of a
  // PreToolUse / PostToolUse / Stop / UserPromptSubmit event, the spinner line
  // opens its parenthesis with `running <Event> hooks…` and a hook counter, so
  // the elapsed time is no longer the first thing inside it and neither pattern
  // above matches. Measured on live panes: "· Osmosing… (running PreToolUse
  // hooks… 0/6 · 4m 49s · ↓ 23.5k tokens)", and "(running UserPromptSubmit
  // hooks… 8/10 · 0s)" with no token counter at all. Such a pane read idle and
  // ready for a prompt in the middle of a live turn. The match is anchored to
  // the start of a line (`<glyph> <label>… (`) so prose or a quoted frame in
  // the reply text, which never starts a line that way, stays idle; the
  // trailing `· ` / `)` keeps the elapsed time a whole token.
  new RegExp(
    String.raw`^\s*\S \S+… \(running [A-Za-z]+ hooks(?:…|\.\.\.)\s*\d+/\d+\s*·\s*${TURN_ELAPSED}(?=\s*[·)])`,
    'm',
  ),
]

// `esc to interrupt` is a footer-region-only busy signal: Claude Code
// appends it to the bypass-mode footer line during a live turn. Scoping
// the check to the bottom LIVE_FOOTER_REGION_LINES lines prevents a
// watchdog report or tool-call output that quotes the phrase anywhere
// in the scrollback from permanently pinning the session as busy
// (observed incident: 81 consecutive scheduler retries on a report that
// contained the phrase in its body).
// Codex CLI 0.174.0 during a turn draws a status widget directly above the
// framed composer: optional glyph (•, or the blinking ◦ frame, or none with
// reduced motion), a variable header, a parenthesized elapsed timer, an
// optional `• esc to interrupt`, and an optional ` · ...` inline suffix. Up to
// three `└` detail rows may follow it. Each of those degrees of freedom made
// the former single-literal pattern miss and the pane read idle mid-turn.
// Both are anchored at both ends and apply to ONE row only: the caller hands
// in the row it found at the composer, so a timer split across two rows never
// joins, and a sentence that merely carries the words stays prose.
// The header may itself carry parentheses (measured: "• Inspecting config
// (TOML) (12s • esc to interrupt)"), at any depth or even unmatched ("•
// Inspecting config (TOML (12s • esc to interrupt)"), so it is NOT parsed as a
// parenthesis language: the header is any run free of newlines and the •/◦
// quote glyphs, separated by horizontal whitespace, and the elapsed group is
// simply the LAST `(elapsed)` group before the optional inline suffix.
// Glyphs stay excluded from the header: a quoted bullet never becomes status.
// The header is nonempty and carries no trailing whitespace of its own.
const CODEX_STATUS_HEADER = String.raw`[^\n•◦]*[^\n•◦ \t]`
const CODEX_STATUS_ROW_RX = new RegExp(
  String.raw`^(?:[•◦][ \t]+)?${CODEX_STATUS_HEADER}[ \t]*\([ \t]*${CODEX_TURN_ELAPSED}[ \t]*(?:•[ \t]*esc to interrupt)?\)[ \t]*(?:·[ \t]*[^\n]*)?[ \t]*$`,
)
// Leading glyph + header + an opening parenthesis that never closes on the
// row: an unknown or width-clipped status shape. Conservatively busy.
const CODEX_STATUS_CLIPPED_ROW_RX = new RegExp(
  String.raw`^[•◦][ \t]+${CODEX_STATUS_HEADER}[ \t]*\([^\n)]*$`,
)
const CODEX_STATUS_ELLIPSIS_ROW_RX = /^[•◦][ \t]+[^\n•◦]*[^\n•◦ \t]…[ \t]*$/
// A detail row's wrapped continuation: four spaces of indent (two under the
// marker's column, or the same under ordinary terminal left padding).
const CODEX_DETAIL_HEAD_RX = /^[ \t]*└/
const CODEX_DETAIL_CONTINUATION_RX = /^[ \t]{4,}(?!└)\S/
// A wrapped status (`• Working (1m` / `16s • esc to interrupt)`) has its
// second fragment at the composer, so position anchoring alone keeps it idle
// without whitelisting the first fragment: an unknown or clipped shape sitting
// directly above the composer is always busy.

function isCodexStatusRow(row: string): boolean {
  row = row.replace(/^[ \t]+|[ \t]+$/g, '')
  if (CODEX_STATUS_ROW_RX.test(row)) return true
  if (CODEX_STATUS_CLIPPED_ROW_RX.test(row)) return true
  if (CODEX_STATUS_ELLIPSIS_ROW_RX.test(row)) return true
  return false
}

/**
 * Is a Codex turn-status row drawn immediately above the live Codex composer?
 *
 * Position contract, not a text search: the pane is located, never scanned.
 *  - The footer, when present, must be the exact Codex idle hint
 *    (CODEX_IDLE_FOOTER_RX); any other engine's footer makes this false.
 *  - The composer is the current framed input box (the pair of separators the
 *    footer sits under, or the last two when a parked draft hides the hint)
 *    and its first non-blank inner row must start with the Codex `›` prompt,
 *    never the Claude `❯`.
 *  - Walking up from the composer's top separator over blank padding, at most
 *    three `└`-led detail rows are skipped; the next row up must be a status.
 *    A fourth adjacent detail row means an unclassified status block, which
 *    is busy. Ordinary output between the status and the composer breaks
 *    adjacency.
 *  - Matching and positioning read ANSI-stripped lines.
 */
function codexStatusAboveComposer(pane: string): boolean {
  const lines = pane.split('\n').map(stripAllAnsi)
  const footerIdx = idleFooterIndex(lines)
  let topSep = -1
  let bottomSep = -1
  if (footerIdx >= 0) {
    if (!CODEX_IDLE_FOOTER_RX.test(lines[footerIdx])) return false
    for (let i = footerIdx - 1; i >= 0; i--) {
      if (BOX_SEP_RX.test(lines[i])) { bottomSep = i; break }
    }
    if (bottomSep <= 0) return false
    for (let i = bottomSep - 1; i >= 0; i--) {
      if (BOX_SEP_RX.test(lines[i])) { topSep = i; break }
    }
    if (topSep < 0) return false
  } else {
    const seps: number[] = []
    for (let i = 0; i < lines.length; i++) if (BOX_SEP_RX.test(lines[i])) seps.push(i)
    if (seps.length < 2) return false
    topSep = seps[seps.length - 2]
    bottomSep = seps[seps.length - 1]
  }
  const firstInner = lines.slice(topSep + 1, bottomSep).find(l => l.trim() !== '')
  if (firstInner == null || !/^[ \t]*›/.test(firstInner)) return false

  // Walking UP from the composer, a wrapped continuation row (four-space
  // indent) is met before the `└` row that heads it, so the rows are collected
  // bottom-up and judged once the block ends: a continuation counts only
  // inside a block whose TOPMOST row is a `└` row. Every physical nonblank row
  // counts, continuations included. The inspection is BOUNDED: at most three
  // candidate rows are collected and a fourth candidate is only the overflow
  // check -- at overflow this returns busy immediately, even when the marker
  // that heads a pending continuation may sit above the bound, rather than
  // scanning the whole preceding indented output block for it. A four-space
  // row with no `└` row above it inside the block is ordinary output and
  // breaks adjacency. A row is tested as a status row BEFORE its leading
  // terminal padding can make it look like a continuation.
  const block: boolean[] = [] // true = `└`-led row, bottom-up order
  let i = topSep - 1
  let candidate = 0
  while (i >= 0) {
    const row = lines[i]
    if (row.trim() === '') { i--; continue }
    if (isCodexStatusRow(row)) break
    const head = CODEX_DETAIL_HEAD_RX.test(row)
    const continuation = !head && CODEX_DETAIL_CONTINUATION_RX.test(row)
    // A row that is not detail-shaped at all is ordinary output: it breaks
    // adjacency and is never counted as a candidate or as overflow.
    if (!head && !continuation) break
    candidate++
    // The detail budget is spent and another detail-shaped row is still
    // adjacent: an unclassified status block. Never idle.
    if (candidate > 3) return true
    block.push(head)
    i--
  }
  const details = block.length
  // A four-space row with no `└` row above it inside the block is ordinary
  // output and breaks adjacency.
  if (details > 0 && !block[block.length - 1]) return false
  if (i < 0) return false
  return isCodexStatusRow(lines[i])
}

const BUSY_ESC_TO_INTERRUPT_RX = /\besc to interrupt\b/
const LIVE_FOOTER_REGION_LINES = 5

/**
 * The last `count` lines that still have content, ignoring a blank tail.
 *
 * Every footer probe in this file used to count back from the last LINE of
 * the capture. A pane whose prompt sits high on the screen with empty rows
 * below it -- what a fresh session shows when its FIRST tool call needs
 * consent -- then had its footer fall outside the window, and the probe
 * reported nothing at all: no menu, no permission prompt, and a pane state of
 * `unknown`. Measured 2026-09-06 on the shipped code: a live consent prompt
 * with an 18-line blank tail read `detectsBlockingMenu=false` AND
 * `detectsPermissionDialog=false`, so the monitor neither alerted nor
 * recovered. It just sat there.
 *
 * Counting from the last line with content keeps the window size honest (the
 * footer really is within a few lines of the last thing drawn) while making
 * the prompt's POSITION on screen stop mattering.
 */
function liveTailRegion(lines: string[], count: number): string {
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end--
  if (end === 0) return ''
  return lines.slice(Math.max(0, end - count), end).join('\n')
}

// How many trailing lines the BUSY_INDICATORS (spinner / token-counter)
// scan inspects. During a live turn the status line renders just above the
// input box (footer ~3 lines + box ~2 lines + the spinner line + a little
// tool-output tail), comfortably inside this window. Must exceed
// LIVE_FOOTER_REGION_LINES so the spinner line above the box is included,
// while a stale counter scrolled higher (from a completed turn) is excluded.
const BUSY_LIVE_REGION_LINES = 12

// Pasted-text placeholder. Claude Code lifts a single large input write
// (empirically a tmux send-keys -l of more than ~700 chars) into a
// `[Pasted text #N]` / `[Pasted text #N +X chars]` stub that sits in the
// LIVE INPUT BOX and never auto-submits. Treat as busy so the scheduler
// doesn't pile a second prompt on top.
//
// Wrap tolerance (real-capture finding): when the input is long the stub
// renders wrapped across a terminal line break -- `...[Pasted text` at the
// end of one line and `  #3]...` at the start of the next (the digits
// themselves can also straddle the break). The opening token, the `#`, and
// the digit are therefore separated by `\s*` (which includes newlines and
// the leading indent of the wrapped continuation) rather than a single
// literal space. This still matches the unwrapped `[Pasted text #N` and
// `[Pasted text #N +X chars]` shapes.
const PENDING_PASTE_RX = /\[Pasted text\s*#\s*\d/

// How many trailing lines to inspect for the stub when no input-box
// separators are visible (a malformed / partial capture, or the older
// `paste again to expand` render with separators scrolled off). Kept tight
// so a stub quoted higher up in scrollback cannot reach the bottom region.
const PASTE_REGION_FALLBACK_LINES = 8

// Scope the placeholder match to the live input box, not the whole pane.
// The box is the region between the two most recent U+2500 separators found
// from the BOTTOM of the pane -- footer-INDEPENDENT, because the placeholder
// render is version-dependent: the current build keeps the normal
// `bypass permissions ...` idle footer below the box, while an older build
// replaced it with a `paste again to expand` hint. Anchoring on the
// separators (always present around the box) covers both. When two
// separators are not found we fall back to the last few lines.
//
// Whole-pane matching was a confirmed false-POSITIVE source: these agents
// routinely quote tmux captures and discuss this very bug, so a literal
// `[Pasted text #N` in a reply line or deep scrollback would trigger a
// destructive Ctrl-C + resend on a perfectly healthy session. Scoping to
// the box (same discipline as BUSY_ESC_TO_INTERRUPT_RX / the footer checks)
// confines the match to where a genuine parked stub actually lives.
// typedTailEchoed() reads the same region, for the same reason.
function pastePlaceholderRegion(pane: string): { where: PastePlaceholderWhere; text: string } {
  const lines = pane.split('\n')
  let bottomSep = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOX_SEP_RX.test(lines[i])) { bottomSep = i; break }
  }
  if (bottomSep > 0) {
    let topSep = -1
    for (let i = bottomSep - 1; i >= 0; i--) {
      if (BOX_SEP_RX.test(lines[i])) { topSep = i; break }
    }
    if (topSep >= 0) return { where: 'box', text: lines.slice(topSep + 1, bottomSep).join('\n') }
  }
  return { where: 'tail', text: lines.slice(-PASTE_REGION_FALLBACK_LINES).join('\n') }
}

// Card 71263d15 (a3): WHERE the stub was found. 'box' is a placeholder confirmed in the live input
// box (between the two separators); 'tail' is the fallback match on the last lines when the box
// separators are not on screen, and nothing there proves the input box holds it. The difference
// matters to the Ctrl-C that clears a placeholder: on an EMPTY box that key quits the TUI.
export type PastePlaceholderWhere = 'box' | 'tail'

export function pastePlaceholderLocation(pane: string | null): PastePlaceholderWhere | null {
  if (!pane) return null
  const region = pastePlaceholderRegion(pane)
  return PENDING_PASTE_RX.test(region.text) ? region.where : null
}

// The live input box's text (between its two separators), or null when the separators are not on screen.
export function inputBoxText(pane: string | null): string | null {
  if (!pane) return null
  const region = pastePlaceholderRegion(pane)
  return region.where === 'box' ? region.text : null
}

// A placeholder pane is identified by the `[Pasted text #N]` stub IN THE LIVE
// INPUT BOX. The accompanying `paste again to expand` footer hint is
// deliberately NOT used: it is version-dependent (the current build keeps the
// normal idle footer instead) AND it empirically LINGERS for a beat after the
// message submits (the box is already empty, the stub gone, yet the hint line
// is still rendered), so keying on it would false-positive a freshly-submitted
// pane as still stuck and trigger a needless clear-and-resend. The stub itself
// appears iff a real placeholder is parked (verified across real captures:
// present in every placeholder render, absent the instant it submits). Pure +
// dependency-free so callers (detectPaneState, shouldRetrySubmit, the recovery
// decision) share ONE definition instead of re-inlining the regex.
export function detectsPastePlaceholder(pane: string): boolean {
  return pastePlaceholderLocation(pane) != null
}

// Input-box separator lines are made of U+2500 BOX DRAWINGS LIGHT
// HORIZONTAL. At least 10 in a run to ignore stray `-` glyphs.
// SCROLLEDBOX1223: an input box too tall for the pane scrolls, and its top rule then reads `─── ↑ 36 more ───...` (Claude
// Code 2.1.354, 80x24). The rows between that rule and the bottom one are the END of the parked text.
const SCROLLED_BOX_TOP_RX = /^─+ ↑ (\d+) more ─/
const BOX_SEP_RX = /^─{10,}|^─+ ↑ \d+ more ─/

// Prompt line inside the input box. `❯` followed by at least one
// horizontal whitespace and then a non-whitespace character means the
// user (or a send-keys that didn't submit) parked text there.
//
// The class is `[^\S\r\n]` (any whitespace EXCEPT a line break), not
// `[ \t]`: a live Claude Code pane renders the gap after the ❯ prompt
// glyph as a NON-BREAKING SPACE (U+00A0), not an ASCII space, while a
// message sits parked (delivered but not yet submitted). The ASCII-space
// form only appears in scrollback for already-submitted lines. `[ \t]`
// missed that NBSP, so an NBSP-rendered parked box read as 'idle' and the
// whole stuck-input recovery chain (stuckInputSignature, parkedChannelInput,
// parkedInputText all gate on detectPaneState === 'typing') never fired --
// the message stranded forever. Excluding only \r\n keeps the original
// single-line intent (the match must not cross into the next line) while
// admitting the NBSP and any other horizontal Unicode space the TUI emits.
const PARKED_INPUT_RX = /❯[^\S\r\n]+\S/

// QUEUED MESSAGES: Claude Code holds prompts typed during a running turn in a
// queue and renders them ABOVE the box, putting this hint INSIDE the (otherwise
// empty) live input box. The hint is DIM, exactly like the autocomplete ghost,
// so idleConsideringDimGhost strips it and the pane reads 'idle' -- while the
// session in fact has unprocessed input waiting. Every writer (nudge watcher,
// scheduler, router, keepalive) then believes the session is free and types
// ANOTHER line, which just joins the queue.
//
// Observed 2026-08-04: the main agent ran one 32-minute turn; three inbox
// nudges were "sent" into it 5 minutes apart, all three queued unprocessed,
// and the watcher escalated to the owner claiming a broken drain hook -- while
// nothing was broken and no message was lost. The second half of the misread
// is that with the queued block rendered, the busy spinner is pushed to the
// edge of (and sometimes past) the BUSY_LIVE_REGION_LINES window, so the
// spinner check cannot be relied on to catch this state either.
//
// MUST stay scoped to the live input box, never whole-pane: an incident report
// or a chat log quoting this very sentence would otherwise pin an idle session
// busy forever (the same self-contamination that made the `esc to interrupt`
// check region-scoped above).
const QUEUED_MESSAGES_HINT_RX = /Press up to edit queued messages/

// Strip Claude Code's DIM (SGR 2) "ghost suggestion" autocomplete from a
// COLOURED pane capture (`tmux capture-pane -e -p`), then remove every
// remaining ANSI escape, yielding plain text equivalent to `capture-pane -p`
// MINUS the ghost. Claude Code renders a history/autocomplete hint inside an
// EMPTY input box at REDUCED intensity (`❯ ` then `ESC[2m<hint>ESC[0m`). A
// plain (`-p`) capture drops the colour, so the dim hint becomes
// indistinguishable from a genuinely parked input -- and the stuck-input
// recovery then re-types + Enter-submits it as if the agent had typed it
// (the 2026-06-26 phantom prompt-injection: it triggered a real invoice storno
// and a forged email). The discriminator is intensity: a real parked input is
// rendered at NORMAL intensity, only the ghost is dim. We track SGR dim state
// across the stream and DROP any character emitted while dim is active, so a
// pure-ghost box collapses to `❯ ` (no `\S` after the prompt) and
// PARKED_INPUT_RX / detectPaneState no longer read it as 'typing'.
//
// Pure: a string transform, unit-testable against captured `-e` fixtures.
// `38`/`48` extended-colour params (`38;5;N`, `38;2;R;G;B`) are consumed as a
// unit so a colour INDEX of 2 is never mistaken for the dim attribute.
//
// Cursor-over-ghost: when the box is empty the terminal cursor sits on the
// FIRST letter of the dim hint, and Claude Code paints that one cell in
// REVERSE video at normal intensity (`ESC[7mR ESC[0;2mesend…`). Left alone,
// that single letter survives the dim filter and reads as a parked input "R"
// (2026-12-07: the janitor "rescued" and cleared a phantom `R` from
// marveen-channels after an API-error "Resend your message…" hint). So a
// reverse-video cell is held back and DROPPED when the next visible character
// is dim (the cursor is sitting on a ghost); otherwise it is emitted as-is,
// so a cursor over real typed text is never lost.
export function stripGhostSuggestion(coloredPane: string): string {
  let out = ''
  let dim = false
  let reverse = false
  let heldCursor: string | null = null
  let i = 0
  const n = coloredPane.length
  while (i < n) {
    const ch = coloredPane[i]
    if (ch === '\x1b') {
      if (coloredPane[i + 1] !== '[') { i++; continue } // drop non-CSI ESC
      let j = i + 2
      while (j < n && (coloredPane[j] < '@' || coloredPane[j] > '~')) j++
      const final = coloredPane[j]
      if (final === 'm') {
        const params = coloredPane.slice(i + 2, j)
        const codes = params.length === 0 ? [''] : params.split(';')
        let k = 0
        while (k < codes.length) {
          const c = codes[k]
          if (c === '38' || c === '48') {
            const mode = codes[k + 1]
            k += mode === '5' ? 3 : mode === '2' ? 5 : 1
            continue
          }
          if (c === '2') dim = true
          else if (c === '22') dim = false
          else if (c === '7') reverse = true
          else if (c === '27') reverse = false
          else if (c === '0' || c === '') { dim = false; reverse = false }
          k++
        }
      }
      i = j < n ? j + 1 : n // skip the whole escape sequence
      continue
    }
    if (heldCursor !== null) {
      // Next visible char decides: dim => the held cell was the cursor on a ghost.
      if (!(dim && ch !== '\n')) out += heldCursor
      heldCursor = null
    }
    if (!dim) {
      if (reverse && ch !== '\n' && ch.trim() !== '') heldCursor = ch
      else out += ch
    }
    i++
  }
  if (heldCursor !== null) out += heldCursor
  return out
}

// Strip every ANSI escape sequence, leaving plain text. Unlike
// stripGhostSuggestion this drops NO visible characters -- it only removes the
// SGR/CSI codes -- so stripAllAnsi(`capture-pane -e -p`) equals `capture-pane -p`.
export function stripAllAnsi(s: string): string {
  let out = ''
  let i = 0
  const n = s.length
  while (i < n) {
    const ch = s[i]
    if (ch === '\x1b') {
      if (s[i + 1] !== '[') { i++; continue } // drop lone ESC / non-CSI
      let j = i + 2
      while (j < n && (s[j] < '@' || s[j] > '~')) j++
      i = j < n ? j + 1 : n // skip the whole CSI sequence
      continue
    }
    out += ch
    i++
  }
  return out
}

// A pane line carries a background fill (highlight bar) when its SGR codes SET a
// non-default background: 256/truecolor bg (48;5;.. / 48;2;..), the basic/bright
// bg ranges (40-47 / 100-107), or reverse-video (7). The 38/48 colour specs are
// skipped by mode so a *foreground* 256-colour index (e.g. 38;5;7) is never
// misread as SGR 7. Foreground-only styling returns false.
function lineHasBackgroundFill(line: string): boolean {
  const seqs = line.match(/\x1b\[([0-9;]*)m/g)
  if (!seqs) return false
  for (const seq of seqs) {
    const params = seq.slice(2, -1).split(';').map(x => (x === '' ? 0 : Number(x)))
    let k = 0
    while (k < params.length) {
      const c = params[k]
      if (c === 48) return true // any background colour set (256/truecolor)
      if (c === 38) { const mode = params[k + 1]; k += mode === 5 ? 3 : mode === 2 ? 5 : 1; continue }
      if (c === 7) return true // reverse video
      if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) return true // basic / bright bg
      k++
    }
  }
  return false
}

// Claude Code renders a custom session name (set via /rename) as a full-width
// highlighted bar pinned to the BOTTOM of the pane, below the input box / idle
// footer. A pathological name -- e.g. a whole <scheduled-task> block that a
// /rename accidentally swallowed as its argument -- wraps to many lines and
// pushes the live footer/spinner out of detectPaneState's bottom "live region",
// so the pane classifies as 'unknown'. 'unknown' blocks BOTH the scheduler and
// inter-agent delivery (2026-08-01: a rename-banner pinned the main agent
// 'unknown' and stalled a queued inter-agent message). This strips that trailing
// banner from a COLOURED capture so the real footer/spinner classifies normally.
// The idle footer, input box and spinner never carry a background fill, and the
// name bar is the bottom-most element, so trailing background-filled lines are
// the banner; non-banner content is left untouched (no-op when absent).
export function stripSessionTitleBanner(coloredPane: string): string {
  const lines = coloredPane.split('\n')
  let end = lines.length
  while (end > 0 && lineHasBackgroundFill(lines[end - 1])) end--
  if (end === lines.length) return coloredPane
  return lines.slice(0, end).join('\n')
}

// Background (sub-)agents render as a block BELOW the idle footer: blank row,
// `  ⏺ main`, then one `  ◯ <type>  <label> <elapsed> · ↓ <n> tokens` row per
// agent (measured 2026-10-16, Claude Code 2.1.301). The footer is no longer the
// last line, which broke two probes that count from the bottom:
//   - the clipped footer (FOOTER_TRUNCATED_RX) is only accepted on the LAST
//     non-empty line, so a main thread starting a turn with an agent running
//     read 'unknown' (the dashboard's orange "ismeretlen");
//   - the rows pushed the spinner and `esc to interrupt` out of the bottom live
//     windows, so a main thread mid-turn with five agents read 'idle'.
// The block starts at an indented `⏺ main` header whose nearest non-blank line
// above is the footer, and it stands under the input box (BGTASKSCOUNT1229: the
// last column-0 rule on screen is above the header). Without that second test a
// block QUOTED in the conversation was cut as the live one, and the pane was
// classified on the text above the quote: a running turn, a parked draft or an
// open dialog read idle. A block long enough to push the input box off the
// screen leaves no rule to test: then the block counts only when `◯` rows, and
// nothing else, fill the screen from the header to its end. A dialog under a
// quoted block ends in its own lines, so it is not taken for one.
// Everything from the header down is cut before the pane
// is classified, whatever the rows look like, so a row shape we have not seen
// cannot push a running turn back out of the live windows. COUNTING is stricter:
// detectBackgroundAgents reports only when every row is a measured `◯` row, and
// says nothing (null) otherwise.
// PANEGLYPH1115: the header's bullet is Claude Code's platform bullet, `macos ? "⏺" : "●"` (U+23FA / U+25CF; read
// from the 2.1.325 binary, the same switch already in 2.1.169), so a Linux host draws `  ● main`. Exactly these two,
// no wider class: the rows keep their own strict `◯` check.
const BG_AGENT_MAIN_RX = /^\s+[⏺●] main\s*$/
const BG_AGENT_ROW_RX = /^\s+◯ \S/
// The footer's lead: the mode words + `on`, then the shift+tab hint and/or the
// first `·` segment; or the no-mode `? for shortcuts` footer.
const FOOTER_LEAD_RX = /(?:[A-Za-z][\w-]* ){1,3}on(?: \(shift\+tab to cycle\))?(?: · |\s*$)|\? for shortcuts/
// The row tail is `[elapsed, tokens, "N queued"]` joined with ` · ` (read from
// the Claude Code 2.1.301 source; empty parts are dropped). A running agent's
// elapsed is a clock (`18m 5s`); an idle one shows a word (`waiting`, `idle`)
// instead. In its first second the token part is not drawn yet. `N queued` is
// the number of messages sent TO that agent that it has not picked up yet.
const BG_AGENT_RUNNING_RX = new RegExp(String.raw`\s${TURN_ELAPSED}(?: · [↑↓] \d[\d.]*[kKmMbB]? tokens)?(?: · \d+ queued)?\s*$`)
const BG_AGENT_QUEUED_RX = / · (\d+) queued\s*$/

function splitBackgroundAgentBlock(lines: string[]): { above: string[]; rows: string[] } | null {
  let end = lines.length
  while (end > 0 && lines[end - 1].trim() === '') end--
  let rule = end - 1
  while (rule >= 0 && !BOX_SEP_RX.test(lines[rule])) rule--
  let header = end - 1
  while (header > rule && !BG_AGENT_MAIN_RX.test(lines[header])) header--
  if (header === rule) return null
  let k = header - 1
  while (k >= 0 && lines[k].trim() === '') k--
  if (k < 0 || !FOOTER_LEAD_RX.test(lines[k])) return null
  const rows = lines.slice(header + 1, end)
  if (rule < 0 && !(rows.length > 0 && rows.every(r => BG_AGENT_ROW_RX.test(r)))) return null
  return { above: lines.slice(0, header), rows }
}

/**
 * The background-agent block under the footer, or null when the pane shows
 * none in the recognised shape. `running` counts the rows that carry the live
 * elapsed clock; `total` counts every row; `queued` sums the `N queued` parts
 * (messages waiting for an agent to pick them up).
 */
export function detectBackgroundAgents(pane: string): { total: number; running: number; queued: number } | null {
  if (!pane) return null
  const block = splitBackgroundAgentBlock(pane.split('\n'))
  if (!block || block.rows.length === 0 || !block.rows.every(r => BG_AGENT_ROW_RX.test(r))) return null
  return {
    total: block.rows.length,
    running: block.rows.filter(r => BG_AGENT_RUNNING_RX.test(r)).length,
    queued: block.rows.reduce((sum, r) => sum + Number(BG_AGENT_QUEUED_RX.exec(r)?.[1] ?? 0), 0),
  }
}

// The subagent hint (`· /tasks to see subagents`) lengthens the busy footer so
// that `esc to interrupt` is clipped to a prefix plus `…`, e.g. `· e…`
// (measured 2026-10-16). Only a prefix of that exact phrase as the LAST
// segment of the footer line counts. The bare `· e…` has to count, because that
// is the measured clip; no idle footer segment starts with `e` (`↓ to manage`,
// `← for agents`, `ctrl+t`, `N shells`, `N monitors`).
const BUSY_ESC_CLIPPED_RX = /· e(?:s(?:c(?: (?:t(?:o(?: (?:i[a-z]*)?)?)?)?)?)?)?…\s*$/

// Persistent Anthropic thinking-block API error. When an assistant turn
// ends with a 400 about thinking/redacted_thinking blocks that "cannot
// be modified", the session is wedged: every subsequent prompt re-sends
// the same context and yields the identical 400. The pane shows the idle
// footer (turn "finished") plus a past-tense thinking stamp but NO live
// busy indicator, so detectPaneState would otherwise classify it 'idle'
// and the scheduler/router would keep injecting -- each injection
// another doomed 400. Surfacing this as a distinct 'error' state makes
// isReadyForPrompt() return false so injection stops, and lets the
// channel monitor alert that a manual reset is needed.
//
// Three guards, ALL required, to avoid flagging a healthy session that
// merely quotes the error text (a bug-report message, a log analysis):
//
//   (a) Position scope: only the "live tail" (the lines just above the
//       idle footer) is inspected, never deep scrollback. A long-ago
//       turn's error echo above the live region is ignored. The footer
//       is found from the BOTTOM (the live footer is always the last
//       line of the pane) so a footer-looking string quoted higher up
//       in scrollback does not shift the scope.
//   (b) Chrome glyph: the error must render as a tool-output line
//       `⎿  API Error: <code>` -- the U+23BF result glyph Claude Code
//       prints before a turn-level error. Prose that quotes "API Error
//       400" in a message body has no leading `⎿  API Error: <num>`.
//   (c) Specific phrase: the thinking-block signature `cannot be
//       modified` together with `thinking` or `redacted_thinking`. A
//       generic API error (rate limit, overloaded) is NOT this class.
//
// (b) and (c) are required WITHIN ONE CHROME BLOCK (the chrome line plus
// its wrapped continuation), not anywhere in the joined tail. Otherwise
// a benign `⎿ API Error: 429` on one line plus an unrelated "thinking
// ... cannot be modified" prose on another line would AND-combine into
// a false positive on a healthy session.
const ERROR_CHROME_RX = /⎿\s*API Error:\s*\d+/
const ERROR_THINKING_PHRASE_RX = /cannot be modified/
const ERROR_THINKING_KIND_RX = /\b(?:redacted_thinking|thinking)\b/

// How many lines above the idle footer count as the "live tail". The
// error output (the `⎿` line + its wrapped continuation), the thinking
// stamp, and the input box together span well under 20 lines; 20 gives
// margin for terminal re-flow without reaching deep scrollback.
const ERROR_LIVE_TAIL_LINES = 20

// How many lines a single API-error render spans: the `⎿` chrome line
// plus its wrapped continuation. The thinking-block message is long and
// the terminal wraps it; at ~80 cols "cannot be modified" lands on the
// 2nd line, at ~60 cols on the 3rd-4th. 4 covers narrow panes while
// staying short enough that an adjacent unrelated chrome block does not
// bleed in (the decoupled-benign test pins this boundary).
const ERROR_BLOCK_LINES = 4

/**
 * True when the pane is wedged in the persistent thinking-block API
 * error described above. Scoped to the live tail above the idle footer
 * so a quoted error string in scrollback or a message body does not
 * trigger a false positive. Returns false when there is no idle footer
 * (the pane is busy or not a recognised Claude Code surface).
 */
export function detectsThinkingBlockError(pane: string): boolean {
  if (!pane) return false
  const lines = pane.split('\n')
  // The live footer, found where the UI draws it (idleFooterIndex): a
  // footer-looking line quoted in scrollback, or in the error text itself,
  // must not win.
  const footerIdx = idleFooterIndex(lines)
  if (footerIdx < 0) return false
  const start = Math.max(0, footerIdx - ERROR_LIVE_TAIL_LINES)
  const tail = lines.slice(start, footerIdx)
  // The chrome glyph and the thinking-block phrase+kind must co-occur
  // within ONE chrome block, not be scattered across the tail.
  for (let i = 0; i < tail.length; i++) {
    if (!ERROR_CHROME_RX.test(tail[i])) continue
    const block = tail.slice(i, i + ERROR_BLOCK_LINES).join('\n')
    if (ERROR_THINKING_PHRASE_RX.test(block) && ERROR_THINKING_KIND_RX.test(block)) {
      return true
    }
  }
  return false
}

// Claude Code modal/overlay surfaces -- the /mcp server manager, the model/
// config/theme pickers, and permission dialogs -- replace the input box with a
// navigable list whose footer reads e.g.
//   "↑/↓ to navigate · Enter to confirm · Esc to cancel".
// A headless service session (the main --channels session, a sub-agent) parked
// in such a modal silently stops processing inbound work: it is not 'busy' (no
// spinner / token counter) and not 'idle' (the input box is gone), so
// detectPaneState classifies it 'unknown' and the scheduler/router just skip
// it. Observed 2026-06-12: the main channels session sat in /mcp for ~6h, deaf
// on Telegram, with nothing alerting. detectsBlockingMenu recognises the modal
// so the monitor can pop back to the prompt with a single Escape.
//
// Guards against a healthy session that merely quotes menu chrome in a reply
// or a log line:
//   (a) Not busy: a live turn (spinner / token counter / esc-to-interrupt) is
//       never a parked menu.
//   (b) No idle footer: a real modal hides the permission/shortcuts footer.
//       capturePane uses `capture-pane -p` (visible screen only, no
//       scrollback), so a quoted footer cannot linger from a past turn -- an
//       idle footer present means the normal prompt is live, not a menu.
//   (c) The dismiss/navigation hint must sit in the live footer region (the
//       bottom few lines), not anywhere in the pane, so a message body that
//       quotes "Esc to cancel" does not trigger it.
// `esc to interrupt` (the busy footer) is deliberately excluded from
// MENU_ESC_RX, and guard (a) rejects it anyway.
// #2989: the "We recommend compacting earlier" modal that Claude Code puts up
// after a turn words its footer without "to":
//   "↑/↓ choose · ←/→ change size · enter confirm · esc not now".
// Unrecognised, it sat on the main session until the stuck-tool-call watcher
// respawned it. "to" is optional now, and "not now" is the decline that
// dialog's own footer puts on Escape.
const MENU_NAV_RX = /(?:↑\/↓|↑↓)\s+(?:to\s+)?(?:navigate|select|choose)/
const MENU_ESC_RX = /\besc(?:\s+to)?\s+(?:cancel|exit|close|go back|quit|not now)\b/i
const MENU_FOOTER_REGION_LINES = 8

/**
 * True when the pane is parked in a blocking Claude Code interactive menu /
 * modal (not busy, not at the idle prompt). Pure + dependency-free for unit
 * testing. The monitor uses this to send a recovery Escape; detectPaneState
 * intentionally still returns 'unknown' for these panes so the hot-path
 * scheduler/router behaviour is unchanged.
 */
export function detectsBlockingMenu(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(pane)) return false
  }
  const lines = pane.split('\n')
  const footerRegion = liveTailRegion(lines, MENU_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return false
  if (hasIdleFooter(lines)) return false
  // A held cross-session message is a QUESTION for a person, not a stray
  // modal: Escape there is not a neutral "back" -- it may decline the message
  // and tell the sender so (the dialog's Deny: "drop it and tell the sender it
  // was declined"). Never treat it as a menu to pop; the sub-agent sweep
  // (stuck-tool-call-watcher.ts) alerts the owner instead (#1596 review).
  // It is still a dialog for anything that TYPES: a caller that uses this
  // function to refuse text + Enter must check detectsHeldPeerMessage too
  // (urgentEmitRefusal, paneRefusesIdentityCommand), since that Enter would
  // confirm the highlighted "Deliver this message to Claude".
  if (detectsHeldPeerMessage(pane)) return false
  return MENU_NAV_RX.test(footerRegion) || MENU_ESC_RX.test(footerRegion)
}

// What the prompt is ASKING, in one line, for an alert that has to be
// actionable without opening the pane.
//
// The orchestrator answered two of these by hand on 2026-09-03, and both times
// the deciding step was reading the pane: which tool, on whose behalf, and
// why consent is needed. Putting that line in the alert removes the step.
//
// Two live captures (fixtures permission-prompt-bash-grep.txt and
// permission-prompt-compound-cd.txt) share the layout, and the REASON text
// differs between them -- which is exactly why nothing here keys on the reason
// wording:
//
//   ────────────────────────────────────────
//    Bash command · from the general-purpose agent      <- title
//
//      │ cd ... && grep -n ...                          <- the command
//      Locate the functions
//
//    │ <reason, one or more lines>                      <- why consent is needed
//
//    Do you want to proceed?
//
// Returns null when either piece is missing: an alert with a half-parsed
// question is worse than an alert that just says "open the pane".
const PERMISSION_RULE_LINE_RX = /^─{8,}\s*$/
// The question line the summary anchors on. detectsPermissionDialog (added on
// develop by PR #1190) decides WHETHER a prompt is up; this module only has to
// find the question again to quote it.
const PERMISSION_SUMMARY_QUESTION_RX = /\bDo you want to (?:proceed|create|make|run)\b/i
const PERMISSION_QUOTE_PREFIX_RX = /^\s*│\s?/
const PERMISSION_REASON_MAX = 220
// The cards whose subject line is a PATH: "Edit file", "Create file" (both
// measured), any other "<Verb> file", and the same with the sub-agent suffix
// ("Edit file · from the general-purpose agent"). On every other card -- a Bash
// card above all -- the subject is what would RUN, and a command line can carry
// a literal token (`curl -H "Authorization: Bearer ..."`).
const PERMISSION_FILE_CARD_TITLE_RX = /^[A-Z][a-z]+ file(?: · from the \S+(?: \S+){0,3} agent)?$/

/** Is this card header one whose subject line is a path, not a command? */
export function isPermissionFileCardTitle(title: string | null | undefined): boolean {
  return title != null && PERMISSION_FILE_CARD_TITLE_RX.test(title.trim())
}

export interface PermissionPromptSummary {
  /** The tool card's header, e.g. "Bash command · from the general-purpose agent". */
  title: string
  /** The reason Claude gives for needing consent, rejoined into one line. */
  reason: string
}

/**
 * Extract a one-line summary of what a permission prompt is asking.
 *
 * Pure + dependency-free. Only meaningful on a pane where
 * detectsPermissionDialog() is true; returns null when the expected parts are
 * not both present -- and on a card that is not a file card, when no quoted
 * block can be told apart from the command echo (see below).
 */
export function permissionPromptSummary(pane: string): PermissionPromptSummary | null {
  if (!pane) return null
  const lines = pane.split('\n')
  let questionIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) if (PERMISSION_SUMMARY_QUESTION_RX.test(lines[i])) { questionIdx = i; break }
  if (questionIdx < 0) return null

  // Title: first non-empty line after the horizontal rule that opens the card.
  let title = ''
  let titleIdx = -1
  const ruleIdx = lines.slice(0, questionIdx).map((l) => PERMISSION_RULE_LINE_RX.test(l)).lastIndexOf(true)
  if (ruleIdx >= 0) {
    for (let i = ruleIdx + 1; i < questionIdx; i++) {
      const t = lines[i].trim()
      if (t) { title = t; titleIdx = i; break }
    }
  }
  if (!title) return null
  const titleCol = lines[titleIdx].search(/\S/)

  // The card's quoted blocks, top to bottom: runs of consecutive │ lines
  // between the card's rule and the question, each rejoined into one line (the
  // pane hard-wraps at the card width, so the first line alone can be as
  // useless as "grep on", measured on the bash-grep fixture). Only the CARD: a
  // │ line in the transcript above the rule -- a tree listing, a box another
  // tool drew -- is not part of this prompt, and was read as its reason.
  const blocks: { col: number; text: string; start: number; first: string }[] = []
  for (let i = ruleIdx + 1; i < questionIdx; i++) {
    if (!PERMISSION_QUOTE_PREFIX_RX.test(lines[i])) continue
    const start = i
    const parts: string[] = []
    for (; i < questionIdx && PERMISSION_QUOTE_PREFIX_RX.test(lines[i]); i++) parts.push(lines[i].replace(PERMISSION_QUOTE_PREFIX_RX, '').trim())
    blocks.push({ col: lines[start].indexOf('│'), text: parts.join(' ').replace(/\s+/g, ' ').trim(), start, first: parts[0] })
  }

  // Reason: the LAST quoted block -- the command echo is quoted too, and comes
  // first; the last block is the one that says why consent is needed. But on a
  // card WITHOUT a reason block the last quoted block IS the command echo
  // (review of #1907: the bash-grep capture with its reason block cut and a
  // token in the command put the token into the sent alert). So on any card
  // but a file card the last block is the reason only when the card has a
  // block above it, and it sits LEFT of that block: on both live captures the
  // command echo is indented under the header ("   │ cd ...") and the reason
  // is not (" │ grep on ..."). Two blocks at one indent are a shape neither
  // capture shows -- one command drawn in two runs would look like that -- so
  // neither counts as a reason. The reason also sits in the card's MARGIN (the
  // title's column): every line of the card body -- the echo, a path, a diff,
  // and the command itself where it is drawn unquoted, │ boxes included -- is
  // indented under the title. On a file card without a reason block, only the
  // first line of the block right under the header is quoted: the path, which
  // the alerts quote anyway. A quoted diff below it is file content.
  const last = blocks[blocks.length - 1]
  const above = blocks[blocks.length - 2]
  const isReason = last != null && above != null && last.col < above.col && last.col <= titleCol
  let reason: string
  if (isReason) reason = last.text
  else if (isPermissionFileCardTitle(title) && blocks[0] && lines.slice(titleIdx + 1, blocks[0].start).every((l) => !l.trim())) reason = blocks[0].first
  else return null
  if (reason.length > PERMISSION_REASON_MAX) reason = reason.slice(0, PERMISSION_REASON_MAX - 1).trimEnd() + '…'
  if (!reason) return null
  return { title, reason }
}

// Plan usage limit ("quota wall"), card 41a0c3a3. When the plan's usage limit
// is hit, the CLI ends the turn and paints a banner BELOW the input box, with
// the prompt itself idle. Two live captures of the same moment (two sessions on
// one key, 2026-09-30 16:14Z; fixture quota-wall-usage-limit.txt):
//
//   ────────────────────────────────────────
//   ❯
//   ────────────────────────────────────────
//     ⚠ Usage limit reached · limit resets 6:20pm
//       Continuing automatically at 6:20pm · esc to cancel · /usage-credits to
//       continue now
//     Opus 5.5 | ctx 50% | 5h 100% | 7d 26%
//
// An earlier CLI (measured 2026-09-24) drew the same banner on one line:
//   ⚠ Usage limit reached · continuing automatically at 7:40pm · esc to cancel
//
// Only a ⚠ line UNDER the box's bottom rule counts. The same words above the
// box are conversation: the failed turn echoes "You've hit your session limit ·
// resets 6:20pm" there, and an agent can quote a banner in a reply. The
// "has reset" forms ("Usage limit reset · continuing automatically") and the
// "approaching" warning are not a wall, and neither regex below matches them.
const QUOTA_WALL_RX = /\busage limit reached\b|\bhit (?:your|the) (?:session|usage|weekly|\d+-hour) limit\b|\b(?:session|weekly|\d+-hour) limit reached\b/i
// "limit resets 6:20pm", "resets at 2am", "continuing automatically at 7:40pm":
// the time is whatever the CLI printed, up to the next · separator or the line
// end. A real one is short ("Sep 28, 5pm (UTC)" is 17 characters); anything
// longer is not a time we can quote, so it reads as "the banner does not say".
const QUOTA_WALL_RESET_RX = /\b(?:resets(?: at)?|continuing automatically at)\s+([^·\n]{1,40}?)\s*(?:·|$)/i
const QUOTA_WALL_BANNER_MAX = 220

export interface QuotaWall {
  /** The banner as painted, its wrapped continuation lines rejoined into one line. */
  banner: string
  /** When the CLI says it resumes, verbatim ("6:20pm"); null when the banner does not say. */
  resetsAt: string | null
}

/**
 * The plan usage-limit banner under the live input box, or null.
 *
 * Pure + dependency-free. The reset time is kept as the CLI printed it: the
 * clock it is in belongs to the session's host, so turning it into an instant
 * here would be a guess.
 */
export function detectQuotaWall(pane: string): QuotaWall | null {
  if (!pane || !pane.trim()) return null
  const lines = pane.split('\n')
  let bottomRule = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOX_SEP_RX.test(lines[i])) { bottomRule = i; break }
  }
  if (bottomRule < 0) return null
  for (let i = bottomRule + 1; i < lines.length; i++) {
    const text = lines[i].trimStart()
    if (!text.startsWith('⚠') || !QUOTA_WALL_RX.test(text)) continue
    // The banner wraps at the pane width; its continuation lines are indented
    // deeper than the ⚠ line, the status line under it is not.
    const indent = lines[i].length - text.length
    const parts = [text.trimEnd()]
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trimStart()
      if (!next || lines[j].length - next.length <= indent) break
      parts.push(next.trimEnd())
    }
    // Per part, not on the rejoined line: a wrapped part ends where the next
    // sentence starts, and only the part's own end bounds the time.
    let resetsAt: string | null = null
    for (const p of parts) {
      const m = QUOTA_WALL_RESET_RX.exec(p)
      if (m) { resetsAt = m[1].trim(); break }
    }
    let banner = parts.join(' ').replace(/\s+/g, ' ').trim()
    if (banner.length > QUOTA_WALL_BANNER_MAX) banner = banner.slice(0, QUOTA_WALL_BANNER_MAX - 1).trimEnd() + '…'
    return { banner, resetsAt }
  }
  return null
}

// Claude Code FIRST-RUN gates: the interactive dialogs a brand-new install
// parks on before the prompt ever renders -- the per-project "Do you trust the
// files in this folder?" consent, the --dangerously-skip-permissions "Bypass
// Permissions mode" acceptance, the "Select login method" picker, the theme
// picker and the onboarding welcome screen. A sub-agent session stuck on one
// of these is the fresh-install failure mode behind "scheduled tasks pile up
// on the agents" (Oligo2000 VPS, 2026-07-22): the pane has no idle footer and
// no busy signal, so detectPaneState reads 'unknown', isSessionReadyForPrompt
// stays false forever, every scheduled task defers into pending_task_retries,
// and a forceSend task types its prompt blindly into the dialog.
//
// These gates need their own detector (distinct from detectsBlockingMenu)
// because the RECOVERY differs: a /mcp-style modal pops back to the prompt on
// Escape, but on the trust/bypass dialogs Escape means "No, exit" -- it QUITS
// the TUI and the session respawns straight back into the same dialog. The
// monitor must answer them the way scripts/channels.sh's startup guard does
// (trust -> "1" Enter, bypass -> "2" Enter) and must only ALERT on the login
// picker (nobody can log in on the operator's behalf).
//
// Guards against a healthy session that merely quotes the dialog text follow
// detectsBlockingMenu's discipline: a busy pane is never a gate, and a visible
// idle footer means the real prompt is live (capture-pane -p sees only the
// visible screen, so a quoted phrase always coexists with the live footer).
// The tmux-visible selection marker Claude Code draws on the active option.
const CURSOR_GLYPH = '\u276f'

export type FirstRunGateKind = 'trust' | 'bypass-permissions' | 'login' | 'theme' | 'welcome' | 'mcp-trust' | 'dev-channels' | 'external-imports'

// The external CLAUDE.md import consent (EXTIMPORT1211). When an agent's
// CLAUDE.md imports a file OUTSIDE its working directory (`@/abs/path.md`, e.g.
// a sub-agent that wraps an existing project's rulebook), Claude Code asks on
// start, before the prompt renders. Captured from a live 2.1.354 pane (80x24;
// whole captures: __tests__/fixtures/external-imports/):
//
//   Allow external CLAUDE.md file imports?
//
//   This project's CLAUDE.md or .claude/rules imports files outside the current
//   working directory. Never allow this for third-party repositories.
//
//   External imports:
//     /srv/shared/CLAUDE.md
//
//   Important: Only use Claude Code with files you trust. ...
//
//   ❯ No, disable external imports
//     Yes, allow external imports
//
//   enter to confirm · esc to disable
//
// Measured on a live install (agent with one approved external import): the
// answer is persisted per project in the agent's .claude.json
// (hasClaudeMdExternalIncludesApproved), but the restart at 03:00 rewrote that
// file WITHOUT the key, so the dialog came back on the next start. Nothing in
// the fleet recognised it -- detectsFirstRunGate returned null -- so the
// post-spawn identity `/rename <name>` typed into it, and its Enter confirmed
// the highlighted "No, disable external imports": the agent then ran without
// its rulebook, silently, until a human noticed days later.
//
// Recognised as a first-run gate so that (a) nothing types text+Enter into it
// (paneRefusesIdentityCommand), (b) the monitor's generic blocking-menu Escape
// does not touch it, and (c) answerFirstRunGates can answer it -- but ONLY for
// an agent whose owner approved exactly these imports (agent-config.json
// approvedExternalImports); every other agent parks and the owner is alerted.
// Both the question and the accepting option are required, as for the other
// gates, so a pane that merely quotes one line is not read as the dialog.
const EXTERNAL_IMPORTS_TITLE_RX = /Allow external CLAUDE\.md file imports\?/
const EXTERNAL_IMPORTS_YES_RX = /Yes, allow external imports/
const EXTERNAL_IMPORTS_LIST_HEADING = 'External imports:'
// What the dialog puts in place of the part of a path that does not fit.
export const EXTERNAL_IMPORTS_SHORTENED = '…'

// The development-channels warning. A worksourceChannel
// agent is launched with `--dangerously-load-development-channels
// server:worksource` (agent-process.ts), and Claude Code parks EVERY such
// launch on this panel before the prompt renders -- measured in the shipped
// 2.1.280 binary: DevChannelsDialog is mounted whenever dev channels were
// passed, channels are enabled and the session is first-party; nothing
// persists an acknowledgement, so it returns on every start and restart:
//
//   WARNING: Loading development channels
//   --dangerously-load-development-channels is for local channel development
//   only. ...
//   Please use --channels to run a list of approved channels.
//   Channels: server:worksource
//   ❯ 1. I am using this for local development
//     2. Exit
//   Enter to confirm · Esc to cancel
//
// Both refusals QUIT the TUI in that binary: "Exit" calls exit(1) and the
// panel's own Escape handler calls exit(0). So the generic blocking-menu
// Escape is the wrong answer here, exactly as on the trust dialog.
//
// Both the heading and the option are required: the option is the functional
// element (see TRUSTGATE901), the heading keeps a pane that merely quotes the
// option line from being read as the panel.
const DEV_CHANNELS_TITLE_RX = /Loading development channels/
const DEV_CHANNELS_OPTION_RX = /I am using this for local development/

// Ordered: the login picker and theme screen render UNDER the "Welcome to
// Claude Code" banner, so the more specific matches must win before the
// generic welcome fallback.
const FIRST_RUN_GATES: Array<{ kind: FirstRunGateKind; rx: RegExp }> = [
  { kind: 'external-imports', rx: new RegExp(`^(?=[\\s\\S]*${EXTERNAL_IMPORTS_TITLE_RX.source})(?=[\\s\\S]*${EXTERNAL_IMPORTS_YES_RX.source})`) },
  { kind: 'dev-channels', rx: new RegExp(`^(?=[\\s\\S]*${DEV_CHANNELS_TITLE_RX.source})(?=[\\s\\S]*${DEV_CHANNELS_OPTION_RX.source})`) },
  // MCP server-approval dialog (2026-09-03, PR #1099 review). A worksource
  // agent gets its queue as a project-scope MCP server, and on the first start
  // after that server appears Claude Code parks the TUI on:
  //   New MCP server found in this project: worksource
  //   ❯ 1. Use this MCP server
  //     2. Use this and all future MCP servers in this project
  //     3. Continue without using this MCP server
  // Measured by the reviewer in a real tmux pane: detectPaneState read
  // 'unknown', detectsFirstRunGate returned null and detectsBlockingMenu was
  // false -- so nothing answered it and nothing alerted, while the router kept
  // writing items into pending/. That is the exact failure the worksource PR
  // exists to remove, reintroduced by its own launch path.
  //
  // Anchored on the OPTION TEXT for the same reason as the trust gate: the
  // heading is vendor copy (it just changed once for trust), the option is the
  // functional element the dialog cannot drop.
  { kind: 'mcp-trust', rx: /Use this MCP server/i },
  // TRUSTGATE901 (2026-09-01): ALTERNATION, not a replacement. Claude Code
  // 2.1.246 rewrote this dialog -- the old question is GONE and the panel now
  // opens with a marketing line ("Quick safety check: Is this a project you
  // created or one you trust? ..."). Measured on the installed binary with a
  // known-positive/known-negative control: "Do you trust the files in this
  // folder" occurs ZERO times in 2.1.246, "Yes, I trust this folder" twice.
  //
  // The anchor is the OPTION TEXT, not the prose: the option is the functional
  // element the dialog cannot drop, while the sentence above it is exactly the
  // kind of copy a vendor rewrites (it just did). The old question stays for
  // installs still on an older CLI -- note the old panel's option read
  // "Yes, proceed", so neither string alone covers both versions.
  //
  // Why this mattered more than a missed classification: a null here does not
  // merely skip the answer (answerFirstRunGates reports 'unchanged'), it hands
  // the pane to the GENERIC blocking-menu recovery, which sends Escape -- and
  // on this dialog Escape IS "No, exit". A fresh install quit on startup.
  //
  // TRUSTREPO1226: a THIRD wording, measured live on 2026-12-26 (Claude Code
  // 2.1.353-2.1.358, every sub-agent of a git-checkout install). When the cwd
  // sits inside a git repository the dialog asks about the REPOSITORY ROOT,
  // not the folder: heading "Trust this repository?", option
  // "Yes, I trust this repository", "No, exit" first and highlighted. Neither
  // older string occurs in it, so the pane read as no gate, fell through to the
  // generic blocking-menu recovery, and the dashboard respawned the agents
  // every ~15 s for six days. Same anchor discipline: the option text.
  { kind: 'trust', rx: /Do you trust the files in this folder\?|Yes, I trust this (?:folder|repository)/ },
  { kind: 'bypass-permissions', rx: /Bypass Permissions mode/ },
  { kind: 'login', rx: /Select login method/ },
  { kind: 'theme', rx: /Choose the text style/ },
  { kind: 'welcome', rx: /Welcome to Claude Code/ },
]

/**
 * Which keys select the ACCEPTING option on a first-run consent dialog
 * (folder-trust, bypass-permissions), from wherever the cursor currently
 * sits -- or null when the pane does not say clearly enough to act.
 *
 * TRUSTGATE901. Answering this dialog by NUMBER or by DEFAULT is not safe, and
 * both assumptions broke inside six patch releases:
 *   2.1.246: "❯ 1. Yes, I trust this folder" / "  2. No, exit"
 *   2.1.252: "❯ No, exit"                    / "  Yes, I trust this folder"
 * In 2.1.252 the numbering is GONE (so typing "1" selects nothing) and "No,
 * exit" is both first AND the highlighted default (so the Enter that follows
 * CONFIRMS the exit). The old code did exactly that: it typed 1, then Enter,
 * and thereby chose "No, exit" on a fresh install.
 *
 * So the answer is derived from the pane instead of assumed: find the cursor,
 * find the accepting option, and move the selection onto it.
 *
 * The bypass-permissions dialog is answered the same way and for the same
 * reason. Its own accept row ("Yes, I accept") sits SECOND behind a first,
 * highlighted "No, exit" -- so the previously used number ("2") was one
 * dropped prefix away from the identical failure. Measured 2026-09-01: on
 * an existing HOME the bypass panel does not appear at all, but that says
 * nothing about a brand-new machine, which is exactly the fresh-install
 * path this whole card is about.
 *
 * Returns null -- meaning PARK AND ALERT, send nothing -- when the layout is
 * not understood. Neither Enter nor Escape is a safe default here: Escape is
 * "No, exit" by the dialog's own footer, and Enter confirms whatever happens
 * to be highlighted. On an unrecognised shape, not acting is the correct move.
 */
// Cursor-relative keys that select "Use this MCP server" on the MCP
// server-approval dialog. Same discipline as firstRunAcceptKeys and for the
// same reason: never by number. The dialog's option prefixes are vendor copy,
// and a dropped "1." would make a blind `1` type nothing and then let Enter
// confirm whatever happens to be highlighted.
//
// Deliberately targets option 1 (THIS server) and never option 2 ("all future
// MCP servers in this project"). Option 2 would stop the dialog returning, but
// it pre-approves servers nobody has seen yet; a new server appearing IS a
// decision, and this code may not make it. Option 3 ("Continue without") is
// excluded explicitly so a reworded layout cannot land on the refusal.
export function mcpTrustAcceptKeys(pane: string): string[] | null {
  if (!pane || !pane.trim()) return null
  const lines = pane.split('\n')
  const cursorIdx = lines.findIndex(l => l.includes(CURSOR_GLYPH))
  if (cursorIdx < 0) return null
  let first = cursorIdx
  while (first > 0 && lines[first - 1].trim() !== '') first--
  let last = cursorIdx
  while (last < lines.length - 1 && lines[last + 1].trim() !== '') last++
  const block = lines.slice(first, last + 1)

  const isTarget = (l: string) =>
    /use this MCP server/i.test(l) && !/all future/i.test(l) && !/continue without/i.test(l)
  const idx = block.findIndex(isTarget)
  if (idx < 0) return null
  // Ambiguity is a reason to stop, not to guess.
  if (block.filter(isTarget).length !== 1) return null

  const delta = idx - (cursorIdx - first)
  const keys: string[] = []
  for (let i = 0; i < Math.abs(delta); i++) keys.push(delta > 0 ? 'Down' : 'Up')
  keys.push('Enter')
  return keys
}

// Keys that confirm the development-channels warning, or null -- meaning PARK,
// send nothing. Stricter than firstRunAcceptKeys on purpose: this returns a
// key ONLY when the highlighted row IS "I am using this for local development"
// and it is the one such row. It never navigates, so a reworded or reordered
// panel whose cursor sits anywhere else (on "Exit", or on something new) gets
// no keystroke at all: Enter there would confirm whatever is highlighted, and
// Escape quits the TUI. Fleet rule: never a bare Enter into a dialog we have
// not positively identified.
export function devChannelsAcceptKeys(pane: string): string[] | null {
  if (!pane || !pane.trim()) return null
  if (!DEV_CHANNELS_TITLE_RX.test(pane)) return null
  const lines = pane.split('\n')
  const cursorLines = lines.filter(l => l.includes(CURSOR_GLYPH))
  if (cursorLines.length !== 1) return null
  const isTarget = (l: string) => DEV_CHANNELS_OPTION_RX.test(l) && !/\bexit\b/i.test(l)
  if (lines.filter(isTarget).length !== 1) return null
  return isTarget(cursorLines[0]) ? ['Enter'] : null
}

// The lines under the LAST external-imports title: the live dialog. An earlier
// title is scrollback quoting it. The list and the cursor are both read from
// here, so the keys always belong to the dialog whose list was approved.
function externalImportsDialogLines(pane: string): string[] | null {
  const lines = pane.split('\n')
  let title = lines.length - 1
  while (title >= 0 && !EXTERNAL_IMPORTS_TITLE_RX.test(lines[title])) title--
  return title < 0 ? null : lines.slice(title + 1)
}

// Keys that select "Yes, allow external imports" on the external CLAUDE.md
// import consent, cursor-relative, or null -- meaning PARK, send nothing. Same
// discipline as mcpTrustAcceptKeys: never by number (the option prefixes are
// vendor copy), never a bare Enter on whatever is highlighted, and the refusal
// row is excluded explicitly so a reworded layout cannot land on it. Whether
// this agent MAY accept is not decided here -- see externalImportsApproved.
export function externalImportsAcceptKeys(pane: string): string[] | null {
  const lines = pane ? externalImportsDialogLines(pane) : null
  if (lines == null) return null
  const cursorIdx = lines.findIndex(l => l.includes(CURSOR_GLYPH))
  if (cursorIdx < 0) return null
  let first = cursorIdx
  while (first > 0 && lines[first - 1].trim() !== '') first--
  let last = cursorIdx
  while (last < lines.length - 1 && lines[last + 1].trim() !== '') last++
  const block = lines.slice(first, last + 1)

  const isTarget = (l: string) => EXTERNAL_IMPORTS_YES_RX.test(l) && !/\bno,\s*disable\b/i.test(l)
  const idx = block.findIndex(isTarget)
  if (idx < 0) return null
  // Ambiguity is a reason to stop, not to guess.
  if (block.filter(isTarget).length !== 1) return null

  const delta = idx - (cursorIdx - first)
  const keys: string[] = []
  for (let i = 0; i < Math.abs(delta); i++) keys.push(delta > 0 ? 'Down' : 'Up')
  keys.push('Enter')
  return keys
}

// The rows the external-import dialog lists under "External imports:", trimmed
// and otherwise verbatim, or null when there is no readable list: no heading,
// more than one, nothing under it, or no blank line closing it above the
// options. The rows are NOT interpreted here. Measured on 2.1.354, the dialog
//   - lists every import resolved to an absolute path, whatever form it was
//     written in: `~/`, relative, inline in a sentence, or inside an imported
//     file (not only `.md` files);
//   - shortens a path that does not fit the pane ("/srv/a-long…name/CLAUDE.md");
//   - shows six, then "… +8 imports not shown." and "Yes covers those too, ...".
// All of those stay in the result as they are; externalImportsApproved refuses
// them.
export function externalImportRowsInPane(pane: string): string[] | null {
  const lines = pane ? externalImportsDialogLines(pane)?.map(l => l.trim()) : null
  if (lines == null) return null
  const options = lines.findIndex(l => EXTERNAL_IMPORTS_YES_RX.test(l))
  if (options < 0) return null
  const dialog = lines.slice(0, options)
  const heading = dialog.indexOf(EXTERNAL_IMPORTS_LIST_HEADING)
  if (heading < 0 || dialog.lastIndexOf(EXTERNAL_IMPORTS_LIST_HEADING) !== heading) return null
  const end = dialog.indexOf('', heading + 1)
  if (end < 0) return null
  const rows = dialog.slice(heading + 1, end)
  return rows.length > 0 ? rows : null
}

// Pure decision: may an agent accept the external-import dialog by itself?
// The dialog's single "Yes" enables EVERY import, so its own list decides: yes
// only when the list is there, is not empty, and every row is exactly a path
// the owner approved (approvedExternalImports). An unapproved file, a wrapped
// row, a "not shown" row, a missing list -> false: park. So does any row with
// the shortening sign, even when the same text is on the approved list: it does
// not name one file.
export function externalImportsApproved(
  rows: readonly string[] | null,
  approved: readonly string[],
): boolean {
  if (rows == null || rows.length === 0) return false
  const ok = new Set(approved)
  return rows.every(r => !r.includes(EXTERNAL_IMPORTS_SHORTENED) && ok.has(r))
}

export function firstRunAcceptKeys(pane: string): string[] | null {
  if (!pane || !pane.trim()) return null
  const lines = pane.split('\n')
  const cursorIdx = lines.findIndex(l => l.includes(CURSOR_GLYPH))
  if (cursorIdx < 0) return null

  // The options are the contiguous run of non-blank lines around the cursor.
  // Anchoring on the run (rather than on line numbers or on a fixed distance)
  // is what survives a layout change: boxed or unboxed, numbered or not.
  let first = cursorIdx
  while (first > 0 && lines[first - 1].trim() !== '') first--
  let last = cursorIdx
  while (last < lines.length - 1 && lines[last + 1].trim() !== '') last++
  const block = lines.slice(first, last + 1)

  // The target is the option that accepts. Match on "yes" and exclude the
  // refusal explicitly, so a future "Yes, exit"-shaped wording cannot be
  // mistaken for consent.
  const yesIdx = block.findIndex(l => /\byes\b/i.test(l) && !/\bno,\s*exit\b/i.test(l))
  if (yesIdx < 0) return null
  // Ambiguity is a reason to stop, not to guess: two "yes"-looking rows mean
  // the layout is not what this function models.
  if (block.filter(l => /\byes\b/i.test(l) && !/\bno,\s*exit\b/i.test(l)).length !== 1) return null

  const delta = yesIdx - (cursorIdx - first)
  const move = delta === 0 ? [] : Array.from({ length: Math.abs(delta) }, () => (delta > 0 ? 'Down' : 'Up'))
  return [...move, 'Enter']
}

/**
 * Classify the pane as a Claude Code first-run gate, or null when it is a
 * normal (busy / idle / typing) surface. Pure + dependency-free.
 */
export function detectsFirstRunGate(pane: string): FirstRunGateKind | null {
  if (!pane || !pane.trim()) return null
  const lines = pane.split('\n')
  const busyRegion = lines.slice(-BUSY_LIVE_REGION_LINES).join('\n')
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return null
  }
  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return null
  if (hasIdleFooter(lines)) return null
  for (const g of FIRST_RUN_GATES) {
    if (!g.rx.test(pane)) continue
    // The welcome banner also heads the NORMAL fresh-session layout (logo +
    // model + cwd + empty input box, footer not yet rendered). A ❯ prompt
    // glyph means an input box exists -- that pane is usable, not a gate.
    // The trust/bypass/login dialogs use ❯ only as their option selector and
    // are matched above, before this fallback.
    if (g.kind === 'welcome' && pane.includes('❯')) continue
    return g.kind
  }
  return null
}

// Claude Code model overage-consent dialog (first observed 2026-07-23; the
// confirmed root cause of the "agent-config says claude-fable-5 but the
// session runs Sonnet 5" activeModel drift). When a config root's
// .claude.json lacks fableOverageConsentV2[<org>], the first Fable 5 turn
// parks the TUI on:
//   Fable 5 now uses usage credits
//     1. Continue with Fable 5
//   ❯ 2. Switch to Sonnet 5 and continue
//   Enter to confirm · Esc to cancel
// with the DEFAULT CURSOR ON THE SWITCH OPTION. Any blind Enter reaching the
// pane (the post-spawn identity /rename, sendPromptToSession's retry-Enter,
// a human reflex) silently switches the session to Sonnet. The dialog is
// detected here (pure, unit-testable) and answered in agent-process.ts by
// actively selecting option 1 ("Continue with <model>") -- never the switch
// default. Matchers are model-name-agnostic so a future "<other model> now
// uses usage credits" variant is covered without a new detector.
//
// Guards follow detectsFirstRunGate's discipline: a busy pane is never the
// dialog, and a visible idle footer means the real prompt is live -- so a
// reply/inter-agent message that merely QUOTES the dialog text (which
// happened the very day this shipped) can never trigger a keystroke. The
// confirm hint must sit in the live footer region, not anywhere in the pane.
const MODEL_CONSENT_TITLE_RX = /(?:now uses|runs on|requires) usage credits/
const MODEL_CONSENT_CONTINUE_RX = /1\.\s*Continue with /
const MODEL_CONSENT_CONFIRM_RX = /Enter to confirm/

// Tool-permission prompt. Claude Code asks for one even under
// --dangerously-skip-permissions when the target is its OWN configuration
// (~/.claude/**: skills, settings, scheduled-tasks) -- the second option says
// so literally: "Yes, and allow Claude to edit its own settings for this
// session". Measured 2026-09-05 on a live session: a write to ~/.claude/ opens
// the dialog, while a write to an ordinary path outside the project does NOT,
// so "outside the project" is not the trigger; Claude's own config is.
//
// Out here the prompt is indistinguishable from a stuck menu: its footer says
// "Esc to cancel", so detectsBlockingMenu matches it (verified against a real
// captured pane). But Escape on a permission prompt is not a harmless dismiss
// -- it is NO. The watchdog therefore DENIED the agent's own requests ~45s
// after they appeared, silently, while the operator believed they had approved
// them (confirmed by the operator: "Ment allow"). Five skill-file writes died
// this way, which is why self-improvement in particular kept failing: the
// skills live under ~/.claude/, so they are the writes that open the dialog.
//
// Same reasoning as TRUSTGATE901: no keystroke is neutral here, so the monitor
// must send none and say so loudly instead. Detection deliberately errs BROAD
// (footer marker OR question+Yes shape): a false positive only means a genuine
// stuck menu is alerted instead of Escaped -- the operator still learns of it
// -- while a false negative silently answers NO on the operator's behalf.
const PERMISSION_AMEND_RX = /\bTab to amend\b/
const PERMISSION_QUESTION_RX = /Do you want to [^\n?]{0,80}\?/
const PERMISSION_YES_RX = /(?:^|\n)\s*[\u276f>]?\s*1\.\s*Yes\b/

export function detectsPermissionDialog(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  const lines = pane.split('\n')
  const busyRegion = lines.slice(-BUSY_LIVE_REGION_LINES).join('\n')
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return false
  }
  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return false
  if (hasIdleFooter(lines)) return false
  return PERMISSION_AMEND_RX.test(footerRegion)
    || (PERMISSION_QUESTION_RX.test(pane) && PERMISSION_YES_RX.test(pane))
}

// PEERHOLD925 (card c3f8f062): a cross-session (peer) message that the
// receiving session holds for its user's approval renders its OWN dialog, not
// the tool-permission card: no "Do you want to proceed?", no "Tab to amend".
// Measured on 2026-09-23 on this install: kigyo's session sat on one for hours
// with no alert -- detectsPermissionDialog does not match it, and the router's
// session-stuck path only fires when inter-agent messages are QUEUED for the
// session, which a cross-session send never is.
//
// The anchor is the dialog's rendered TITLE, "Held message from another
// session" (#1596 review: `title:"Held message from another session"` in the
// Claude Code 2.1.282 binary; still there in 2.1.296). The dialog's other
// strings are deliberately not anchors: "Another Claude session sent a message"
// also opens the model-facing wrapper of a DELIVERED peer message, and "A
// message from another session needs your approval" is the notification text of
// that state, not necessarily on screen. Same guards as detectsPermissionDialog:
// a busy pane is never a dialog, and a visible idle footer means the prompt is
// live and the title is merely quoted.
const HELD_PEER_MESSAGE_RX = /Held message from another session/

export function detectsHeldPeerMessage(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  const lines = pane.split('\n')
  const busyRegion = lines.slice(-BUSY_LIVE_REGION_LINES).join('\n')
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return false
  }
  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return false
  // PANEFOOTERQUOTE1114: only the LIVE footer vetoes. The footer words quoted
  // anywhere on the pane used to veto too, so a held message whose text (or the
  // scrollback above it) carried them was never reported.
  if (hasIdleFooter(lines)) return false
  return HELD_PEER_MESSAGE_RX.test(pane)
}

export function detectsModelConsentDialog(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  const lines = pane.split('\n')
  const busyRegion = lines.slice(-BUSY_LIVE_REGION_LINES).join('\n')
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return false
  }
  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return false
  if (hasIdleFooter(lines)) return false
  return MODEL_CONSENT_TITLE_RX.test(pane)
    && MODEL_CONSENT_CONTINUE_RX.test(pane)
    && MODEL_CONSENT_CONFIRM_RX.test(footerRegion)
}

// Claude Code's self-drafted feedback modal (first observed 2026-08-31 on
// agent-samu, which sat not-ready for 10 minutes with 5 inter-agent messages
// queued behind it). When the model drafts a feedback report it parks the TUI
// on a bordered box above the prompt:
//   ╭──────────────────────────────────────────────╮
//   │ ✻ Bug report drafted: <one-line summary>…    │
//   │ 1 to review · 2 to send · 0 to dismiss       │
//   ╰──────────────────────────────────────────────╯
// Unlike the resume/consent modals this one leaves the NORMAL IDLE FOOTER on
// screen ("bypass permissions on … · 1 feedback draft"), so detectPaneState
// still reads the pane as idle and delivery keeps "succeeding" into a pane
// that swallows the keystrokes. IDLE_FOOTER_RX is therefore NOT usable as a
// negative guard here, and quote-proofing has to come from somewhere else:
// the option line must sit INSIDE the modal's box border. A message that
// merely quotes "1 to review · 2 to send · 0 to dismiss" renders in the
// prompt input (no box border on that line) and can never trigger a
// keystroke. The busy guard follows detectsModelConsentDialog's discipline:
// a pane mid-turn is never an actionable modal.
//
// The border alone is NOT enough, and the hole was found in review: an option
// line quoted WITH its border ("  │ 1 to review · 2 to send · 0 to dismiss  │")
// matches it -- and the very code comment above is that shape, so a diff of
// this file pasted into a prompt would arm the detector against its author.
// Two further conditions close it:
//   1. POSITION. The real modal renders ABOVE the prompt input; anything a
//      person or agent parks in the box renders at or below the `❯` marker.
//      The option line must therefore precede the last prompt marker.
//   2. ADJACENCY. The modal sits directly on top of the input (measured: 6
//      lines up); scrollback quotes drift further away. Scoping to the live
//      region keeps an old transcript quote from arming anything.
// Residual vector, stated rather than hidden: a faithfully bordered
// reproduction rendered in the live region ABOVE the prompt still matches.
// The blast radius is one stray "0" character typed into an idle prompt --
// the Esc follow-up cannot fire without its own detector -- which is the
// cheaper failure. Gating on the footer's "N feedback draft" counter would
// prune it, but that string TRUNCATES on a narrow pane, and a false negative
// here costs a 10-minute silent stall.
// While the prompt holds text the card swaps its option line for "clear text
// to review, send, or dismiss" (measured 2026-11-04, Claude Code 2.1.318, both
// layouts); the binary also carries "clear text to open review or (to)
// dismiss". Without that form a card over a clipped box with a lone leftover
// "0" read as no card at all: no keystroke, no hold, no page.
const FEEDBACK_DRAFT_OPTIONS_RX = /^[^\S\n]*│.*?(?:\d+ to review\b.*?\d+ to send\b.*?\d+ to dismiss\b|\bclear text to (?:open )?review\b.*?\bdismiss\b)/
const PROMPT_MARKER_RX = /^[^\S\n]*❯/

export function detectsFeedbackDraftModal(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  const lines = pane.split('\n')
  const busyRegion = lines.slice(-BUSY_LIVE_REGION_LINES).join('\n')
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return false
  }
  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return false

  const liveFrom = Math.max(0, lines.length - BUSY_LIVE_REGION_LINES)
  let optionsAt = -1
  for (let i = lines.length - 1; i >= liveFrom; i--) {
    if (FEEDBACK_DRAFT_OPTIONS_RX.test(lines[i])) { optionsAt = i; break }
  }
  if (optionsAt < 0) return false

  let lastPromptAt = -1
  for (let i = lines.length - 1; i > optionsAt; i--) {
    if (PROMPT_MARKER_RX.test(lines[i])) { lastPromptAt = i; break }
  }
  // No prompt marker below the box means the option line is inside the input
  // box (or the pane is mid-render): not an actionable modal.
  return lastPromptAt > optionsAt
}

// The follow-up Claude Code shows immediately after the draft modal is
// dismissed: "Turn off Claude-drafted feedback? 0 to turn off · Esc to keep".
// Only ever consulted in the frame right after we send the dismiss key. It
// renders ABOVE the prompt box (measured: ~7 lines up from the footer, so
// LIVE_FOOTER_REGION_LINES is too narrow for it) and is scoped to the live
// region so a quoted mention in scrollback cannot answer it. Answering it with a second "0" would silently disable
// feedback drafting for that agent -- the dismisser answers Esc (keep).
const FEEDBACK_OPTOUT_RX = /Turn off Claude-drafted feedback/

export function detectsFeedbackOptOutPrompt(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  const liveRegion = pane.split('\n').slice(-BUSY_LIVE_REGION_LINES).join('\n')
  return FEEDBACK_OPTOUT_RX.test(liveRegion)
}

export type FeedbackDismissPlan =
  | { act: 'none' }
  | { act: 'keys'; keys: Array<'C-u' | '0'> }
  | { act: 'hold'; reason: 'input-occupied' | 'input-unreadable' }
  | { act: 'wait'; ms: number }

// The card ignores a digit typed within this long of its appearing (shipped CLI).
export const FEEDBACK_CARD_INPUT_IGNORE_MS = 600

/**
 * What the dismisser may type at a feedback-draft modal: a single "0" into an
 * EMPTY prompt, after C-u only where the input is provably a dismisser's
 * leftover. The card does not read a keypress: it watches the prompt INPUT VALUE
 * and fires only when the input changes to exactly one digit, after a 400 ms
 * debounce, ignoring a digit typed within 600 ms of the card appearing (measured
 * in the shipped CLI). A digit that did not fire stays in the input, and a longer
 * input never fires again (an agent once sat not-ready behind a growing `❯ 0000`),
 * so the "0" goes only into an empty input, where it makes the input exactly one
 * digit; a "0" that did not fire reads as typed text on the next attempt and holds
 * (and escalates) instead of appending. "2" would send the draft.
 * Down does NOT close the card: measured 2026-11-02 (2.1.312) with the card
 * clipping the box, and 2026-11-04 (2.1.318) in both layouts, the card stayed up
 * unchanged, while "0" closed it and the opt-out question followed. The earlier
 * recipe (C-u, then Down) left an unclipped card up on every attempt.
 * C-u clears only an all-digit input, and NEVER on the main session, whose box may
 * hold an operator's reply; there even digits may be a numbered answer. Anything
 * else gets no keystroke. A clipped box (inputBoxClippedBelowCard) is never
 * cleared either: rows below the capture are unseen.
 * Two captures: `pane`, the plain one the detector reads (the card's own text
 * may be dim, which a ghost-stripped capture would drop), and `inputView`, the
 * ghost-stripped one the input box is read from (otherwise an empty prompt
 * showing an autosuggest reads as occupied and the card stays up).
 * `cardSeenForMs`: how long ago the caller first saw this card (null: just now).
 * A "0" typed inside the card's 600 ms ignore window stays in the input. On a
 * sub-agent the next attempt clears it with C-u, and in a clipped box it holds
 * and pages with the lone-0 hint; an unclipped main box gets neither (no C-u,
 * and its footer hands the leftover to the parked-input path). So there the
 * "0" waits until the card was seen at least FEEDBACK_CARD_INPUT_IGNORE_MS ago.
 */
export function feedbackDraftDismissPlan(
  pane: string,
  inputView: string | null,
  isMainSession: boolean,
  cardSeenForMs: number | null = null,
): FeedbackDismissPlan {
  if (!detectsFeedbackDraftModal(pane)) return { act: 'none' }
  if (inputView == null) return { act: 'hold', reason: 'input-unreadable' }
  const box = liveInputBox(inputView)
  if (box == null) {
    // Rows below the capture are unseen, so the clipped box is never cleared,
    // and only an empty one gets its "0".
    const clipped = inputBoxClippedBelowCard(pane, inputView)
    if (clipped == null) return { act: 'hold', reason: 'input-unreadable' }
    return typedInBox(clipped) === '' ? { act: 'keys', keys: ['0'] } : { act: 'hold', reason: 'input-occupied' }
  }
  const typed = typedInBox(box)
  if (typed === '') {
    const seen = cardSeenForMs ?? 0
    if (isMainSession && seen < FEEDBACK_CARD_INPUT_IGNORE_MS) return { act: 'wait', ms: FEEDBACK_CARD_INPUT_IGNORE_MS - seen }
    return { act: 'keys', keys: ['0'] }
  }
  if (!isMainSession && /^\d+$/.test(typed)) return { act: 'keys', keys: ['C-u', '0'] }
  return { act: 'hold', reason: 'input-occupied' }
}

// Only a column-0 ❯ at the top of the box (blank rows allowed) is UI; an
// indented ❯ is typed text. Row edges only: a wrapped leftover still joins,
// a typed "2 2" does not.
function typedInBox(box: string): string {
  return box.replace(/^(?:[^\S\n]*\n)*❯/, '').split('\n').map((row) => row.trim()).join('')
}

// The card can make the frame taller than the pane. Measured 2026-11-02 on two
// 24x80 panes (the main session and a sub-agent, Claude Code 2.1.312): the
// capture ENDS at the prompt row, the box's bottom rule and the idle footer are
// cut off, so liveInputBox finds no footer and a single rule and reads null.
// The main session sat behind that 'input-unreadable' hold for 3.5 hours.
// Read the box from the last rule below the card's option line to the end of
// the capture, and only when nothing but the box follows that rule. `pane` and
// `inputView` are two captures of the same frame (the ghost strip removes
// characters, never rows); a row-count mismatch means the frame moved between
// them and reads null.
function inputBoxClippedBelowCard(pane: string, inputView: string): string | null {
  const plain = pane.split('\n')
  const view = inputView.split('\n')
  if (plain.length !== view.length) return null
  let optionsAt = -1
  for (let i = plain.length - 1; i >= 0; i--) {
    if (FEEDBACK_DRAFT_OPTIONS_RX.test(plain[i])) { optionsAt = i; break }
  }
  if (optionsAt < 0) return null
  let rule = -1
  for (let i = view.length - 1; i > optionsAt; i--) {
    if (BOX_SEP_RX.test(view[i])) { rule = i; break }
  }
  if (rule < 0) return null
  const inner = view.slice(rule + 1)
  const firstNonEmpty = inner.find((row) => row.trim().length > 0)
  if (firstNonEmpty == null || !firstNonEmpty.startsWith('❯')) return null
  return inner.join('\n')
}

export interface DetectPaneStateOptions {
  /** If true, the 'typing' state (text parked in input box) is
   * merged into 'busy'. Default false -- callers that care about
   * "user actively composing" vs "mid-turn" can distinguish. */
  mergeTypingAsBusy?: boolean
}

/**
 * Classify a raw `tmux capture-pane -p` string into a pane state.
 *
 * Algorithm, in order:
 *   1. Empty / whitespace-only -> 'unknown'.
 *   2. Any BUSY_INDICATOR matches in the live bottom region -> 'busy'.
 *      Covers the spinner/token-count fallbacks that catch the frame-level
 *      footer gap; region-scoped so a stale counter does not pin idle.
 *   3. No idle footer visible -> 'unknown' (pane is not Claude Code).
 *   4. Wedged thinking-block API error in the live tail -> 'error'.
 *      Checked after the busy guard (a live turn is never 'error') and
 *      after the footer guard (an 'error' surface still shows the
 *      footer) so the scheduler/router stop injecting doomed prompts.
 *   5. Pending paste placeholder -> 'busy'.
 *   6. Text parked inside the bottom input box -> 'typing'.
 *   7. Otherwise -> 'idle'.
 */
// Which permission mode the footer is advertising, e.g. 'bypass permissions',
// 'accept edits', 'plan mode'. Purely additive: the router still treats every
// mode as idle, because for DELIVERY purposes they are all idle -- the message
// can arrive. What differs is what happens next: an agent in an ask-first mode
// receives the message and then stops at its first tool call, waiting for an
// approval nobody is watching for. That is how an agent sat unusable for hours
// on 2026-07-27 while looking perfectly healthy on the dashboard.
//
// Returns the phrase VERBATIM rather than mapping to an enum, for the same
// reason IDLE_FOOTER_RX does not enumerate modes: a new Claude Code mode should
// show up on the dashboard on its own, not wait for someone to extend a union.
// 'default' is the no-banner footer ('? for shortcuts'), which is what Claude
// Code renders when no mode is switched on -- i.e. it asks about everything.
export function detectPermissionMode(pane: string): string | null {
  if (!pane || !pane.trim()) return null
  // PANEFOOTERQUOTE1114: read the mode from the LIVE footer line only. Matching
  // the whole pane returned the mode of the first line that quoted a footer.
  const lines = pane.split('\n')
  const idx = idleFooterIndex(lines)
  if (idx < 0) return null
  const footer = lines[idx]
  // PANEFOOTEROUTSIDE1114: measured on Claude Code 2.1.325 -- the manual footer
  // is `⏸ manual mode on · ? for shortcuts` (its tail is the shortcuts hint, so
  // it used to fall through to 'default'), and the apostrophe of `don't ask on`
  // cut the phrase to 't ask'. Both now read as the words the footer shows.
  const m = footer.match(
    /((?:[A-Za-z][\w'-]* ){1,3})on(?: \(shift\+tab to cycle\)| · [^\n]*?(?:ctrl\+t|↓ to manage|← for agents|\? for shortcuts))/,
  )
  if (m) return m[1].trim()
  // Tail-less footer (strict-profile agents, see IDLE_FOOTER_GLYPH_MODE_RX):
  // the mode is still named, just without a trailing action area. Read from the
  // live footer line only (PANEFOOTERQUOTE1114).
  const g = footer.match(IDLE_FOOTER_GLYPH_MODE_RX)
  if (g) return g[1].trim()
  return /\? for shortcuts/.test(footer) ? 'default' : null
}

export function detectPaneState(
  pane: string,
  opts: DetectPaneStateOptions = {},
): PaneState {
  if (!pane || !pane.trim()) return 'unknown'

  // Classify the pane as it would look without the background-agent block, so
  // the footer is the bottom line again for every probe below.
  const bgBlock = splitBackgroundAgentBlock(pane.split('\n'))
  if (bgBlock) pane = bgBlock.above.join('\n')

  const paneLines = pane.split('\n')

  // Spinner / token-counter busy signals, scoped to the live bottom region.
  // Whole-pane scanning let a completed turn's stale token-counter line pin
  // an idle session busy (see BUSY_LIVE_REGION_LINES).
  // liveTailRegion, not slice(-N): a pane drawn high with empty rows below it --
  // what tmux capture-pane returns whenever the content is shorter than the pane --
  // pushed BOTH live windows off the footer, and this function then read a running
  // turn as idle. Measured 2026-09-06 on a real capture of a busy fleet agent: with
  // an 18-line blank tail appended, detectPaneState went busy -> idle, and the router
  // would have delivered into a live turn. #1205 fixed this shape for the prompt
  // probes; these two windows are the same shape in the function that routes.
  if (codexStatusAboveComposer(pane)) return 'busy'

  const busyRegion = liveTailRegion(paneLines, BUSY_LIVE_REGION_LINES)
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return 'busy'
  }

  // Scope `esc to interrupt` check to the live footer region only.
  // Checking the whole pane would let a scrollback quote of the phrase
  // (e.g. in a watchdog report or a log analysis) permanently classify
  // an idle session as busy.
  const footerRegion = liveTailRegion(paneLines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return 'busy'
  const lastLine = footerRegion.slice(footerRegion.lastIndexOf('\n') + 1)
  if (BUSY_ESC_CLIPPED_RX.test(lastLine) && FOOTER_TRUNCATED_RX.test(lastLine)) return 'busy'

  // Pending-paste placeholder check runs BEFORE the idle-footer gate. The
  // stub sits in the live input box; the footer below it is version-dependent
  // (the current build keeps the normal `bypass permissions ...` idle footer,
  // an older build showed `paste again to expand` instead and so failed
  // IDLE_FOOTER_RX). Running the box-scoped placeholder check first classifies
  // BOTH shapes as 'busy' -- and on the older `paste again to expand` shape it
  // also rescues the pane from being mis-read 'unknown' at the idle-footer gate
  // below. A placeholder must read 'busy' so the scheduler/router/keepalive
  // defer rather than pile a second prompt on.
  if (detectsPastePlaceholder(pane)) return 'busy'

  // The chevron prompt and context footer are also used by terminal agents
  // without Claude's framed input box. Keep delivery independent of engine.
  // The footer must be the last non-blank line of the pane.
  const terminalPrompt = /(?:^|\n)›([^\n]*)\n(?:(?!›)[^\n]*\n){0,3}[^\n]*\d+% (?:context left|left)[^\n]*\s*$/.exec(pane)
  if (terminalPrompt) {
    if (terminalPrompt[1].trim()) return opts.mergeTypingAsBusy ? 'busy' : 'typing'
    return 'idle'
  }

  if (!hasIdleFooter(paneLines)) {
    // Footer-less fresh-session / welcome-screen: a PARKED \u276F input box still
    // means the agent has a delivered message waiting to submit. Classify it
    // 'typing' (not 'unknown') so the stuck-input recovery stack can see and
    // resubmit it. An empty box / no box stays 'unknown' -- without a footer
    // there is nothing to confirm a genuine idle state.
    const box = liveInputBox(pane)
    if (box != null && box.split('\n').some(l => PARKED_INPUT_RX.test(l))) {
      return opts.mergeTypingAsBusy ? 'busy' : 'typing'
    }
    return 'unknown'
  }

  if (detectsThinkingBlockError(pane)) return 'error'

  // Find the input box: two BOX_SEP_RX lines framing the current prompt.
  // Scan UPWARDS from the footer so we stay inside the live box and
  // don't pick up historical ❯ lines from scrollback.
  const lines = pane.split('\n')
  const footerIdx = idleFooterIndex(lines)
  if (footerIdx >= 0 && CODEX_IDLE_FOOTER_RX.test(stripAllAnsi(lines[footerIdx]))) {
    const draft = codexUnframedComposerDraft(lines, footerIdx)
    if (draft === 'missing') return 'unknown'
    if (draft === 'draft') return opts.mergeTypingAsBusy ? 'busy' : 'typing'
  }
  if (footerIdx >= 0) {
    let bottomSep = -1
    for (let i = footerIdx - 1; i >= 0; i--) {
      if (BOX_SEP_RX.test(lines[i])) { bottomSep = i; break }
    }
    let topSep = -1
    if (bottomSep > 0) {
      for (let i = bottomSep - 1; i >= 0; i--) {
        if (BOX_SEP_RX.test(lines[i])) { topSep = i; break }
      }
    }
    if (topSep >= 0 && bottomSep > topSep) {
      const inputLines = lines.slice(topSep + 1, bottomSep)
      // Queued messages first: the hint lives in the box and would otherwise
      // read as parked text ('typing'), which idleConsideringDimGhost then
      // rescues to 'idle' because the hint is dim -- the exact false-ready
      // path this guards. 'busy' is the honest answer: input IS waiting, it
      // just isn't ours to submit. See QUEUED_MESSAGES_HINT_RX.
      if (inputLines.some(l => QUEUED_MESSAGES_HINT_RX.test(l))) return 'busy'
      if (inputLines.some(l => PARKED_INPUT_RX.test(l))) {
        return opts.mergeTypingAsBusy ? 'busy' : 'typing'
      }
    }
  }

  return 'idle'
}

/**
 * Canonical pure idle predicate: true iff the capture classifies as the
 * 'idle' pane state (input box live and empty, not busy / typing / menu /
 * error / unknown). This is the SINGLE place the "is this pane idle" rule
 * lives, so every caller -- the readiness check (isReadyForPrompt), the
 * auto-restart idle-guard (auto-restart-runner.paneIsIdle) and the
 * sendPromptToSession pre-flight wait-until-idle gate -- shares one
 * definition rather than re-inlining `detectPaneState(...) === 'idle'`
 * (and, worse, the busy regex) in several files.
 */
export function paneLooksIdle(capture: string): boolean {
  return detectPaneState(capture) === 'idle'
}

/**
 * True when the pane is in the specific "accepting a new prompt" state.
 * 'typing' counts as not-ready because the user has unsubmitted text
 * in the input box and a new prompt would concatenate into it. Thin alias
 * over paneLooksIdle kept for its existing call sites / tests.
 */
export function isReadyForPrompt(pane: string): boolean {
  return paneLooksIdle(pane)
}

/**
 * Idle check that tolerates DIM-only "parked text". Claude Code >=2.1.202
 * renders a placeholder hint (e.g. "Try refactor...") in dim (SGR-2 faint)
 * inside the EMPTY input box; a plain capture-pane read shows it as parked
 * text, detectPaneState classifies 'typing', and a readiness poll never turns
 * true. Ghost/placeholder text is dim while real typed input is not (the same
 * invariant clearStaleParkedInput's DIM-GUARD relies on), so when the plain
 * view says 'typing' the caller re-reads the pane through the dim-stripping
 * view (captureParkedInputView) and passes it here: if the stripped view is
 * idle, the box only ever held ghost text and the session IS ready.
 */
export function idleConsideringDimGhost(plain: string, dimStripped: string | null): boolean {
  if (paneLooksIdle(plain)) return true
  if (detectPaneState(plain) !== 'typing') return false
  return dimStripped != null && paneLooksIdle(dimStripped)
}

/**
 * #3490: Codex 0.172 draws its empty composer without rules and paints the
 * placeholder dim, so the plain capture reads it as typed text ('typing'). For
 * the callers that classify a plain capture, this re-reads the pane through the
 * dim-stripped view, but only when the plain read is 'typing' AND the Codex
 * hint row is on screen: a Claude pane costs no extra capture. The re-read
 * (`readDimStripped`, a tmux capture) that fails, throws or does not read idle
 * keeps 'typing'; it never yields idle.
 */
export function paneStateConsideringCodexGhost(plain: string, readDimStripped: () => string | null): PaneState {
  const state = detectPaneState(plain)
  if (state !== 'typing') return state
  const lines = plain.split('\n')
  const footerIdx = idleFooterIndex(lines)
  if (footerIdx < 0 || !CODEX_IDLE_FOOTER_RX.test(stripAllAnsi(lines[footerIdx]))) return state
  let dimStripped: string | null
  try {
    dimStripped = readDimStripped()
  } catch {
    return state
  }
  return dimStripped != null && paneLooksIdle(dimStripped) ? 'idle' : state
}

// Locate the live Claude Code input box and return its inner content as
// one string. Bounded strictly to the region between the two most
// recent BOX_SEP_RX separators above the idle footer, so a parked input
// in scrollback (post-turn artifact) is never mistaken for live state.
//
// Returns null when the pane does not have a live input box (no idle
// footer, only one separator, etc.) -- callers should treat null as
// "not enough signal to act, do nothing".
// Fallback for the fresh-session / welcome-screen layout (Claude Code logo +
// model line + cwd, NO idle footer): a delivered message can sit parked in the
// input box before the footer is ever rendered, and the footer-anchored path
// would miss it entirely (return null -> the whole recovery stack goes blind).
// Anchor on the LAST TWO box separators (/^\u2500{10,}/) and treat the span
// between them as the input box ONLY when its first non-empty row starts with
// the \u276F prompt -- otherwise a pair of scrollback rules would be mis-read.
interface InputBoxBounds { topSep: number; bottomSep: number }

function liveInputBoxBoundsFooterless(lines: string[]): InputBoxBounds | null {
  const seps: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (BOX_SEP_RX.test(lines[i])) seps.push(i)
  }
  if (seps.length < 2) return null
  const topSep = seps[seps.length - 2]
  const bottomSep = seps[seps.length - 1]
  const inner = lines.slice(topSep + 1, bottomSep)
  const firstNonEmpty = inner.find(l => l.trim().length > 0)
  if (firstNonEmpty == null || !/^\s*\u276F/.test(firstNonEmpty)) return null
  return { topSep, bottomSep }
}

// The live input box as separator-line indices -- the one place the box is
// located; liveInputBox() and paneTurnInFlight() both read it.
function liveInputBoxBounds(lines: string[]): InputBoxBounds | null {
  const footerIdx = idleFooterIndex(lines)
  if (footerIdx < 0) return liveInputBoxBoundsFooterless(lines)
  let bottomSep = -1
  for (let i = footerIdx - 1; i >= 0; i--) {
    if (BOX_SEP_RX.test(lines[i])) { bottomSep = i; break }
  }
  if (bottomSep <= 0) return null
  let topSep = -1
  for (let i = bottomSep - 1; i >= 0; i--) {
    if (BOX_SEP_RX.test(lines[i])) { topSep = i; break }
  }
  if (topSep < 0) return null
  return { topSep, bottomSep }
}

function liveInputBox(pane: string): string | null {
  const lines = pane.split('\n')
  const box = liveInputBoxBounds(lines)
  return box == null ? null : lines.slice(box.topSep + 1, box.bottomSep).join('\n')
}

// Marker strings from prompt-safety.ts preambles. We do NOT import them
// to keep this module dependency-free for unit testing; the markers
// here are stable opening phrases pinned to the first sentence of each
// preamble. A prompt-safety.ts test pins the preamble shape so a rename
// will surface as a failing test there, not here.
//
// Each regex requires an extended opening fragment so prose that
// merely echoes the marker ("Let me search for TEAM MEMBER NOTICE in
// the logs", "SECURITY NOTICE -- read carefully before deploying")
// does not trigger a false-positive clear. The longer tail
// (`<trusted-peer source` / `before acting`) is unique enough that a
// random typed sentence is implausible to reproduce it verbatim.
// Whitespace classes (`\s+`) intentionally include newline so a
// terminal-wrapped preamble (TUI re-flow at narrow widths) still
// matches -- that wrapped preamble is the genuine article, not a
// false-positive.
const TRUSTED_PREAMBLE_MARKER = /TEAM MEMBER NOTICE\s+--\s+the next\s+<trusted-peer\s+source/
const UNTRUSTED_PREAMBLE_MARKER = /SECURITY NOTICE\s+--\s+read carefully before acting/

// A "real" opening tag has source="<alphanumeric/colon/underscore/dash>",
// because sanitizeAgentSource() (prompt-safety.ts) strips every other
// character. The preambles themselves reference the tag shape with
// source="..." (three literal full stops), which sanitizeAgentSource
// would scrub -- so a literal "..." source can only originate from the
// preamble text, never from a real wrapped message. Distinguishing on
// the source content is what lets us tell a stale preamble (no real
// tag yet) from a fully-landed message (real tag with a sanitised
// source).
const REAL_OPENING_TAG_RX = /<(?:trusted-peer|untrusted)\s+source="[A-Za-z0-9:_-]+"/

/**
 * Returns true when the pane likely has just-sent text sitting in the
 * Claude Code prompt buffer that the trailing Enter never submitted --
 * i.e. a stuck-after-send-keys state from which a retry-Enter is
 * warranted.
 *
 * Two stuck signatures are handled:
 *
 *   1. A `[Pasted text #N]` placeholder visible in the input box. Claude
 *      Code's bracketed-paste detector lifts long bursts of input into
 *      stubs that do not auto-submit on the trailing Enter. The
 *      placeholder shape is unambiguous, so any occurrence inside the
 *      live input box is treated as stuck.
 *
 *   2. A verbatim payload sitting in the input box. The detector
 *      requires `payloadHint` to be a substring of the live input box's
 *      content, so a parked input the operator typed manually is not
 *      mistaken for a stuck send. The minimum hint length is
 *      configurable via opts.minHintChars (default 16) to keep short
 *      hints from false-positiving on common UI text.
 *
 * Negative cases (returns false):
 *
 *   - The pane is busy (spinner / token counter / esc-to-interrupt) --
 *     the prompt is being processed, no retry needed.
 *   - The pane is not a Claude Code surface (no idle footer found).
 *   - The input box is empty and no paste placeholder is visible.
 *   - The verbatim path is requested but `payloadHint` is shorter than
 *     `minHintChars` (caller passed a too-short hint).
 *
 * @param pane The raw `tmux capture-pane -p` output to inspect.
 * @param payloadHint A substring of the prompt just sent. Used by the
 *   verbatim-detection path; pass an empty string to limit the check
 *   to the placeholder path only.
 * @param opts.minHintChars Minimum length the hint must reach before
 *   the verbatim path is attempted. Default 16.
 */
export function shouldRetrySubmit(
  pane: string,
  payloadHint: string,
  opts: { minHintChars?: number } = {},
): boolean {
  if (!pane || !pane.trim()) return false

  const retryPaneLines = pane.split('\n')

  // Busy pane: the turn is mid-flight, no retry needed. Region-scoped (same
  // as detectPaneState) so a stale token-counter line does not suppress a
  // legitimate retry on an idle pane.
  if (codexStatusAboveComposer(pane)) return false

  const retryBusyRegion = liveTailRegion(retryPaneLines, BUSY_LIVE_REGION_LINES)
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(retryBusyRegion)) return false
  }
  // Footer-region `esc to interrupt` check (same scoping as detectPaneState).
  const retryFooterRegion = liveTailRegion(retryPaneLines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(retryFooterRegion)) return false

  // Path 1: placeholder is unambiguous, retry regardless of hint -- and it is
  // checked BEFORE the idle-footer gate below. The footer beneath a placeholder
  // is version-dependent: the current build keeps the normal idle footer, an
  // older build showed `paste again to expand` (failing IDLE_FOOTER_RX). The
  // old ordering (footer gate first) therefore returned false on the older
  // shape -- the very state the recovery exists to catch. detectsPastePlaceholder
  // scopes the match to the live input box, so a `[Pasted text #N]` quoted in a
  // reply line or scrollback cannot trigger a spurious clear-and-resend.
  if (detectsPastePlaceholder(pane)) return true

  // Without an idle footer the pane is either not Claude Code or in an
  // unknown render state. Be conservative and skip.
  if (!hasIdleFooter(retryPaneLines)) return false

  const inputBox = liveInputBox(pane)
  if (inputBox == null) return false

  // Path 2: verbatim payload parked in the input box.
  // Clamp the minimum hint length to >= 1. minHintChars=0 paired with
  // an empty payloadHint would otherwise let `inputBox.includes("")`
  // return true for every non-empty box, retrying Enter on every idle
  // pane. Non-finite inputs (NaN, Infinity) fall back to the default
  // so a malformed caller can't silently disable or saturate the
  // verbatim path either.
  const rawMin = opts.minHintChars
  const safeMin = typeof rawMin === 'number' && Number.isFinite(rawMin) ? rawMin : 16
  const minHint = Math.max(safeMin, 1)
  if (payloadHint.length < minHint) return false
  // Whitespace removed on both sides: the box wraps the text at the pane width and indents the rows.
  return inputBox.replace(/\s+/g, '').includes(payloadHint.replace(/\s+/g, ''))
}

/**
 * Returns true when the pane shows a stale preamble from a wrapped
 * message that never fully landed -- a `SECURITY NOTICE` (untrusted) or
 * `TEAM MEMBER NOTICE` (trusted-peer) preamble visible in the input
 * box without a matching real opening tag (`<untrusted source="...">`
 * or `<trusted-peer source="...">` with a sanitised source value).
 *
 * When this returns true the caller must issue a buffer-clear (Ctrl-U)
 * before sending the next message. Otherwise a fresh prompt would be
 * concatenated onto the stale preamble and the receiving agent could
 * inherit its trust semantics: e.g. an untrusted external payload
 * landing behind a stale `TEAM MEMBER NOTICE` preamble could be read
 * as if it came from a trusted peer.
 *
 * The check is scoped strictly to the live input box (between the two
 * most recent box-separators above the idle footer). A preamble in
 * deep scrollback (a long-ago turn's artifact) never triggers a clear.
 *
 * Distinguishing a stale preamble from a fully-landed message relies
 * on the source-attribute content: real wrapped messages always carry
 * a sanitised `source="agent:NAME"` (or similar) value, while the
 * preambles themselves only reference the tag shape with the literal
 * placeholder `source="..."`. The literal three full stops are
 * impossible to produce from `sanitizeAgentSource()`, so their
 * presence proves we are looking at preamble text rather than a real
 * opening tag.
 */
export function shouldClearTruncatedPreamble(pane: string): boolean {
  if (!pane) return false
  const inputBox = liveInputBox(pane)
  if (inputBox == null) return false

  const hasPreamble =
    TRUSTED_PREAMBLE_MARKER.test(inputBox) ||
    UNTRUSTED_PREAMBLE_MARKER.test(inputBox)
  if (!hasPreamble) return false

  // A real opening tag means the wrapped content landed -- not stuck.
  if (REAL_OPENING_TAG_RX.test(inputBox)) return false

  return true
}

export type SubmitFollowupAction = 'retry-enter' | 'clear-and-resend' | 'done' | 'give-up'

/**
 * Decide what the post-send-keys loop should do next, given the
 * current pane snapshot and how many retry-Enter attempts have already
 * been made. Returns one of three discrete actions so the caller can
 * branch without re-running the detection logic itself.
 *
 *   - 'done'             -- the prompt landed (or the pane is busy
 *                           processing); no further action.
 *   - 'retry-enter'      -- the pane shows a VERBATIM stuck send; send
 *                           another Enter and re-sample. (A plain Enter
 *                           submits verbatim parked text.)
 *   - 'clear-and-resend' -- the pane shows a `[Pasted text #N]`
 *                           placeholder. A plain Enter is PROVEN not to
 *                           submit it (it merely expands the stub to
 *                           parked verbatim text, still unsubmitted), so
 *                           the caller must clear the buffer and re-send
 *                           the payload defensively instead.
 *   - 'give-up'          -- the retry budget is spent, or the capture
 *                           failed and we cannot tell whether retry would
 *                           help. Caller should log a warning and move on.
 *
 * Splitting the decision out as pure logic keeps the I/O-bound loop in
 * src/web/agent-process.ts trivially testable without mocking tmux or
 * child_process: feed snapshot strings + attempt counters in, assert
 * the action out.
 *
 * @param pane         The most recent capture-pane snapshot, or null
 *                     if the capture itself failed.
 * @param payloadHint  Substring of the just-sent prompt, used for the
 *                     verbatim-stuck detection path. Pass empty to
 *                     restrict detection to the placeholder path.
 * @param attempt      How many retry-Enters have ALREADY been sent
 *                     (0 on the first decision after the initial send).
 * @param maxAttempts  How many retry-Enters the caller is willing to
 *                     send total. The decision returns 'give-up' once
 *                     attempt >= maxAttempts and the pane is still
 *                     stuck.
 */
export function decideSubmitFollowup(
  pane: string | null,
  payloadHint: string,
  attempt: number,
  maxAttempts: number,
): SubmitFollowupAction {
  if (pane == null) return 'give-up'
  if (!shouldRetrySubmit(pane, payloadHint)) return 'done'
  if (attempt >= maxAttempts) return 'give-up'
  // A placeholder will NOT submit on a plain Enter (proven empirically: Enter
  // only expands the stub to still-parked verbatim text). Route it to the
  // clear-and-resend recovery instead of wasting a retry-Enter on it.
  if (detectsPastePlaceholder(pane)) return 'clear-and-resend'
  return 'retry-enter'
}

export interface PaneErrorAlertState {
  /** When the session was first observed in the error state during the
   * current spell, or null when there is no active spell. */
  firstSeenAt: number | null
  /** When the last alert was sent for this session, or null if never. */
  lastAlertAt: number | null
  /** When the session was last observed in the error state. Used to
   * keep a spell alive across brief non-error blips (a flapping
   * capture, or a busy spinner mid-flight) so the confirm window is
   * not reset to zero by a single non-error tick. */
  lastErrorAt: number | null
}

export interface PaneErrorAlertThresholds {
  /** How long the session must stay in error before the first alert, so
   * a transient one-tick error that clears on its own is not reported. */
  confirmMs: number
  /** Minimum gap between repeated alerts within one unbroken error
   * spell, so a wedged session does not alert on every monitor tick. */
  dedupMs: number
  /** How long the session must be continuously error-free before an
   * active spell is cleared. A single non-error tick (null capture, a
   * mid-flight busy spinner) must NOT reset the spell, otherwise a
   * genuinely wedged but flapping session never reaches the confirm
   * window and never alerts. */
  clearMs: number
}

export interface PaneErrorAlertDecision {
  alert: boolean
  next: PaneErrorAlertState
}

/**
 * Pure state machine for "should the monitor alert that this session is
 * wedged in the thinking-block error". Dependency-free so it is
 * unit-testable without tmux or timers: feed the current error
 * observation, the previous persisted state and a clock, get back the
 * alert decision plus the next state to persist.
 *
 * Deliberately ALERT-only -- it never decides to reset or restart a
 * session. Auto-reset destroys the agent's in-context working memory,
 * and while the deep trigger is not fully understood a false positive
 * must not nuke a healthy agent. A human (or the hub agent) acts on the
 * alert. Guards that keep it quiet: the first sighting only records
 * (never alerts, so an error must be seen on at least two ticks even
 * when confirmMs is 0), a confirm window (the error must persist), and a
 * dedup window (one alert per spell, not per tick). A non-error tick
 * does NOT immediately end a spell -- it ends only after clearMs of
 * continuous error-free time, so a flapping capture (null / mid-flight
 * busy between error frames) cannot starve the confirm window. A
 * future-dated stored timestamp (wall-clock skew, NTP correction)
 * restarts the spell instead of stalling the deltas negative.
 */
export function decidePaneErrorAlert(
  isError: boolean,
  prev: PaneErrorAlertState,
  now: number,
  thresholds: PaneErrorAlertThresholds,
): PaneErrorAlertDecision {
  if (!isError) {
    // No active spell: nothing to track.
    if (prev.firstSeenAt === null) {
      return { alert: false, next: { firstSeenAt: null, lastAlertAt: null, lastErrorAt: null } }
    }
    // Active spell: clear only after a sustained error-free gap, so a
    // single flapping non-error tick does not reset the confirm window.
    // A future-dated lastErrorAt (clock skew) counts as "clear now".
    const errorFreeFor = prev.lastErrorAt === null ? Infinity : now - prev.lastErrorAt
    if (errorFreeFor >= thresholds.clearMs || errorFreeFor < 0) {
      return { alert: false, next: { firstSeenAt: null, lastAlertAt: null, lastErrorAt: null } }
    }
    // Hold the spell unchanged.
    return { alert: false, next: { ...prev } }
  }
  // First sighting in this spell: record only, never alert. Guarantees
  // at least two observations before any alert, independent of confirmMs.
  if (prev.firstSeenAt === null) {
    return { alert: false, next: { firstSeenAt: now, lastAlertAt: prev.lastAlertAt, lastErrorAt: now } }
  }
  // Clock skew: a stored timestamp in the future relative to now would
  // drive the deltas negative and stall the machine silently. Restart
  // the spell from now and drop the stale alert time.
  if (now < prev.firstSeenAt || (prev.lastAlertAt !== null && now < prev.lastAlertAt)) {
    return { alert: false, next: { firstSeenAt: now, lastAlertAt: null, lastErrorAt: now } }
  }
  const sustained = now - prev.firstSeenAt >= thresholds.confirmMs
  if (!sustained) {
    return { alert: false, next: { firstSeenAt: prev.firstSeenAt, lastAlertAt: prev.lastAlertAt, lastErrorAt: now } }
  }
  const dedupElapsed = prev.lastAlertAt === null || now - prev.lastAlertAt >= thresholds.dedupMs
  if (dedupElapsed) {
    return { alert: true, next: { firstSeenAt: prev.firstSeenAt, lastAlertAt: now, lastErrorAt: now } }
  }
  return { alert: false, next: { firstSeenAt: prev.firstSeenAt, lastAlertAt: prev.lastAlertAt, lastErrorAt: now } }
}

// A stable signature of the text parked in the live input box, or null
// when the pane is not in the 'typing' (parked-input) state.
//
// Used by the stuck-input watcher to decide whether a swallowed Enter on
// the channel-notification path left a message stranded in the prompt
// box. Whitespace is collapsed so a cursor blink or a terminal re-flow at
// a different width does not read as "new text" and reset the recovery
// confirm window. Returns null (not an empty string) when there is no
// parked text so callers can branch on "is anything parked at all".
export function stuckInputSignature(pane: string): string | null {
  if (detectPaneState(pane) !== 'typing') return null
  const box = liveInputBox(pane)
  if (box == null) return null
  const sig = box.replace(/\s+/g, ' ').trim()
  return sig.length > 0 ? sig : null
}

// Is a turn in flight on this pane, judged with the input box's HEIGHT taken
// out of the measurement?
//
// detectPaneState() looks for the live spinner / token counter in a window
// counted from the BOTTOM of the pane (BUSY_LIVE_REGION_LINES). The spinner
// renders just ABOVE the input box, so every row the box grows pushes it one
// line further up -- and a parked multi-row message pushes it out of the
// window. The pane then reads 'typing' while the agent is working. Measured
// 2026-09-11 on agent-cortex-router: the turn counter 13 lines from the
// bottom, the pane classified 'typing' (parked inter-agent notices there
// render 6-7 box rows).
//
// This scans the same window, for the same indicators, on a copy of the pane
// with the input box collapsed to its first row -- exactly what
// detectPaneState would see if the parked text were one line long. It widens
// nothing a one-row box does not already have: a stale counter scrolled above
// real output stays outside, as before.
//
// Deliberately NOT folded into detectPaneState: that verdict routes delivery
// and scheduling for every agent. This answers the stuck-input watchers' own
// question -- is the parked text waiting out a live turn? -- and gates only
// their recovery and their alerts.
export function paneTurnInFlight(pane: string): boolean {
  if (!pane || !pane.trim()) return false
  if (detectPaneState(pane) === 'busy') return true
  const lines = pane.split('\n')
  const box = liveInputBoxBounds(lines)
  // One row (or none) inside the box: nothing to collapse, and detectPaneState
  // already saw exactly this geometry.
  if (box == null || box.bottomSep - box.topSep <= 2) return false
  const collapsed = [...lines.slice(0, box.topSep + 2), ...lines.slice(box.bottomSep)]
  const busyRegion = liveTailRegion(collapsed, BUSY_LIVE_REGION_LINES)
  return BUSY_INDICATORS.some(rx => rx.test(busyRegion))
}

// A stable signature of a PARKED `[Pasted text #N]` placeholder sitting in the
// live input box that the trailing Enter never submitted, or null when there is
// no such stuck paste. The paste-placeholder sibling of stuckInputSignature().
//
// It exists because detectPaneState() deliberately reads a paste placeholder as
// 'busy' (so the scheduler / keepalive do not pile a second prompt onto it),
// which makes stuckInputSignature() -- and the whole 'typing'-gated recovery
// chain (parkedChannelInput, parkedInputText, recoverStuckInputForSession) --
// return null for it. A long inbound prompt (e.g. a scheduled-task notice
// > ~700 chars) that the TUI collapses into a `[Pasted text #N]` stub therefore
// sat parked FOREVER, recoverable only by a manual keystroke (observed on
// sub-agents repeatedly). This signature lets the stuck-input watcher time-gate
// a BARE recovery Enter for it -- a placeholder submits on a SINGLE Enter even
// though it renders across multiple visual rows, so it must never go through the
// multi-row 'hold' guard, and its collapsed body is NOT recoverable from the
// pane so clear + re-inject would destroy it.
//
// A live busy indicator (spinner / token counter / `esc to interrupt`) means a
// genuine in-progress paste about to submit on its own -> returns null so a
// healthy turn is never pre-empted; combined with the watcher's confirm window
// (the SAME signature must persist for confirmMs) a paste that submits within a
// second or two is never Enter-spammed. detectsPastePlaceholder() already scopes
// the stub match to the live input box, so a `[Pasted text #N]` quoted in a
// reply line or deep scrollback cannot trigger a false recovery.
export function parkedPasteSignature(pane: string): string | null {
  if (!pane || !pane.trim()) return null
  if (codexStatusAboveComposer(pane)) return null
  const lines = pane.split('\n')
  const busyRegion = lines.slice(-BUSY_LIVE_REGION_LINES).join('\n')
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return null
  }
  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)
  if (BUSY_ESC_TO_INTERRUPT_RX.test(footerRegion)) return null
  if (!detectsPastePlaceholder(pane)) return null
  const sig = pastePlaceholderRegion(pane).text.replace(/\s+/g, ' ').trim()
  return sig.length > 0 ? sig : null
}

export interface ParkedChannelInput {
  /** True only when the parked block is captured intact -- opening
   * <channel source="plugin:..."> tag WITH a chat_id AND a closing
   * </channel>. False when the box holds a channel block whose header has
   * scrolled/truncated out of the capture (chat_id unrecoverable), so a
   * caller must NOT verbatim re-inject it (a partial re-inject could answer
   * the wrong chat_id -- worse than a delayed submit). */
  complete: boolean
  /** The complete <channel>...</channel> block, whitespace-collapsed, when
   * complete; null when truncated. Safe to re-inject verbatim. */
  block: string | null
  /** The recovered chat_id when complete; null otherwise. */
  chatId: string | null
}

// Classify the live input box as a stranded CHANNEL notification, or null
// when it is not ours to touch. Returns null when the pane is not parked
// ('typing'), the box is empty, OR the parked text is a HUMAN's own
// hand-typed draft (no <channel source="plugin:..."> marker) -- the
// stuck-input watcher must leave a human draft alone. When a channel block
// IS parked, the `complete` flag is the truncation-guard: only a complete
// capture (header + chat_id + closing tag present) is safe to re-inject.
//
// The captured box is whitespace-collapsed first because liveInputBox()
// preserves the terminal-wrap newlines, which would otherwise split the
// <channel> tag attributes across lines and defeat the match.
export function parkedChannelInput(pane: string): ParkedChannelInput | null {
  if (detectPaneState(pane) !== 'typing') return null
  const box = liveInputBox(pane)
  if (box == null) return null
  const flat = box.replace(/\s+/g, ' ').trim()
  if (!/<channel\s+source="plugin:/.test(flat)) return null // human draft -> not ours
  const m = flat.match(/<channel\s+source="plugin:[^"]*"[^>]*>.*?<\/channel>/)
  if (!m) return { complete: false, block: null, chatId: null } // opening tag only -> truncated
  const block = m[0]
  const cm = block.match(/\bchat_id="([^"]+)"/)
  // A terminal wrap can land INSIDE chat_id="..."; whitespace-collapse then
  // yields a corrupted id with an embedded space. Reject it (stay on Enter)
  // rather than re-inject to a wrong chat_id.
  if (!cm || /\s/.test(cm[1])) return { complete: false, block, chatId: null }
  return { complete: true, block, chatId: cm[1] }
}

// The whitespace-collapsed text currently parked in the live input box when
// the pane is 'typing', or null when nothing is parked. Used by SUB-AGENT
// stuck-input recovery to re-inject a delivered message that the TUI failed to
// submit and that is NOT a <channel> block (e.g. an inter-agent notification).
// A sub-agent's input box never holds a human-typed draft -- only router- or
// plugin-delivered messages -- so re-injecting its parked text is safe there.
// The collapse mirrors parkedChannelInput(): terminal wrap is folded into
// single spaces, yielding a single-line, reliably submittable message.
export function parkedInputText(pane: string): string | null {
  if (detectPaneState(pane) !== 'typing') return null
  const box = liveInputBox(pane)
  if (box == null) return null
  // Collapse terminal wrap, then strip the leading ❯ prompt marker so the
  // re-injected text is the message itself, not the prompt glyph.
  const flat = box.replace(/\s+/g, ' ').trim().replace(/^❯\s*/, '').trim()
  return flat.length > 0 ? flat : null
}

// Machine-origin wrappers the delivery paths prepend to injected prompts.
// A parked input STARTING with one of these cannot be a human's hand-typed
// draft, so the recovery stack may act on it (clear a scheduled tick, or
// hard-restart a wedged pane) without risking a human's work-in-progress.
// Anchored to the box START on purpose: a human draft that merely QUOTES a
// wrapper deeper in the text stays protected.
const MACHINE_ORIGIN_PREFIXES = [
  /^SCHEDULED TASK NOTICE/,
  /^<scheduled-task[\s>]/,
  /^TEAM MEMBER NOTICE/,
  // `\\?`: the typed header carries a backslash before the at-sign (ENVATLEAK1114, pane-text.ts).
  /^\[Uzenet \\?@/,
  /^<channel\s+source="plugin:/,
] as const

// A long injection can lose its HEAD: the TUI drops the leading rows of an
// overfull input box, so every anchored prefix above misses while unmistakable
// wrapper text survives further in. Measured 2026-08-01 on a live MAIN pane
// whose box began mid-sentence at "</scheduled-task> block is one of YOUR OWN
// scheduled tasks." -- and the consequence was total: parkedScheduledTaskInput
// read false so decideStuckInputAction fell through to 'hold' (no soft remedy),
// AND parkedMachineOriginInput read false so the restart guard treated a
// machine injection as "possibly a human draft" and deferred. Neither the clear
// nor the restart could fire; the channel stayed mute until the box was cleared
// by hand.
//
// These markers must stay BOILERPLATE a human does not reproduce verbatim --
// wrapper syntax and the scheduler's own fixed sentences, never a topic phrase
// like "SCHEDULED TASK NOTICE", which someone may legitimately type while
// discussing the system. That distinction is why the list above is anchored and
// this one is not; the human-draft fixtures in parked-machine-input.test.ts
// guard it.
const MACHINE_ORIGIN_TRUNCATED_MARKERS = [
  /<\/scheduled-task>/,
  /is one of YOUR OWN scheduled tasks/,
  /fired by the local scheduler/,
] as const

// True when the live input box holds parked ('typing') text that is
// identifiably machine-injected (see MACHINE_ORIGIN_PREFIXES). Pure.
export function parkedMachineOriginInput(pane: string): boolean {
  const flat = parkedInputText(pane)
  if (flat == null) return false
  return MACHINE_ORIGIN_PREFIXES.some((rx) => rx.test(flat))
    || MACHINE_ORIGIN_TRUNCATED_MARKERS.some((rx) => rx.test(flat))
}

// True when the parked text is a scheduled-task injection (the scheduler's
// wrapper or a bare <scheduled-task> block). Scheduled tasks are (near
// always) RECURRING: dropping one parked tick is harmless -- the next
// schedule fire re-delivers the same instruction -- while re-injecting is
// NOT safe (the TUI truncates long box content mid-text, so the visible
// capture may be missing lines even when the closing tag is visible).
// The safe recovery for a parked tick is therefore clear-only.
export function parkedScheduledTaskInput(pane: string): boolean {
  const flat = parkedInputText(pane)
  if (flat == null) return false
  if (/^SCHEDULED TASK NOTICE/.test(flat) || /^<scheduled-task[\s>]/.test(flat)) return true
  // Head dropped by the TUI -- see MACHINE_ORIGIN_TRUNCATED_MARKERS. Clear-only
  // is exactly as safe here as for an intact tick: the instruction is already
  // corrupted by the truncation, and the next schedule fire re-delivers it.
  return MACHINE_ORIGIN_TRUNCATED_MARKERS.some((rx) => rx.test(flat))
}

// Keystrokes that actually EMPTY a parked input box.
//
// Measured 2026-08-01 on a wedged MAIN pane holding 489 characters over 7
// visible rows. The previous cascade (`C-u` x3, then `C-a` + `C-k`, then `C-u`
// x3) removed nothing at all across repeated runs, and the cursor position is
// why: a literal string sent with tmux send-keys lands in FRONT of the parked
// text, so the cursor sits at OFFSET 0.
//
//   before      len=489  "the user if it looks wrong. The wrapper marks prov"
//   +MARKER123  len=498  "MARKER123the user if it looks wrong. The wrapper m"
//   after C-u   len=489  "the user if it looks wrong. The wrapper marks prov"
//
// `C-u` kills BACKWARDS to the start of the line. With nothing before the
// cursor it is a no-op every round -- it only ever removed a marker typed in
// front of it. The lone `C-a` + `C-k` escalation clears exactly ONE line, so
// with PARKED_CLEAR_MAX = 3 the whole cascade could strip at most one line off
// a multi-line box and then failed its own emptiness check.
//
// Forward deletion is what drains it: `C-k` kills to end of line and `Delete`
// eats the newline joining the next one. The live box needed 20 such rounds, so
// the budget scales with the visible row count (the buffer is usually longer
// than the box shows) and is clamped at both ends: a floor for a single-row box
// whose buffer still wraps, and a ceiling so a bogus row count cannot turn into
// an unbounded keystroke storm against a live session.
const PARKED_CLEAR_ROUNDS_PER_ROW = 4
const PARKED_CLEAR_ROUNDS_MIN = 12
const PARKED_CLEAR_ROUNDS_MAX = 240

export function parkedClearSequence(rowCount: number): string[] {
  const rounds = Math.min(
    PARKED_CLEAR_ROUNDS_MAX,
    Math.max(PARKED_CLEAR_ROUNDS_MIN, Math.max(0, rowCount) * PARKED_CLEAR_ROUNDS_PER_ROW),
  )
  // Home first: the first kill must start at the beginning even when the cursor
  // was left mid-buffer by an earlier attempt.
  const keys = ['C-a']
  for (let i = 0; i < rounds; i++) keys.push('C-k', 'Delete')
  return keys
}

// How many VISUAL rows the live input box content occupies, ignoring the
// bare prompt glyph and blank padding. The caller uses this to choose the
// right submit keystroke: a MULTI-row parked input must NOT be submitted with
// a bare Enter, because in the Claude TUI a plain Enter on a wrapped /
// multi-line buffer inserts a newline instead of submitting (see
// agent-process.ts:833) -- a single-row buffer submits on Enter.
//
// Counts the non-empty rows of the live input box after stripping the leading `❯`
// prompt marker, plus the rows a scrolled box says it hides; an empty box (`❯ ` only) or no box at all -> 0. Pure: no
// tmux, only the captured text.
export function parkedInputRowCount(pane: string): number {
  const lines = pane.split('\n')
  const box = liveInputBoxBounds(lines)
  if (box == null) return 0
  const hidden = Number(SCROLLED_BOX_TOP_RX.exec(lines[box.topSep])?.[1] ?? 0)
  return hidden + lines
    .slice(box.topSep + 1, box.bottomSep)
    .map((row) => row.replace(/^\s*❯/, '').trim())
    .filter((row) => row.length > 0).length
}

// The visible TAIL of an input box taller than the pane, whitespace-collapsed,
// or null when the box is not overfull.
//
// A prompt with more wrapped rows than the pane has lines pushes the box's TOP
// separator -- and usually the ❯ glyph -- off the capture. What remains is
// prose, the bottom separator and the idle footer. liveInputBox() needs both
// separators, so it returns null; detectPaneState() then falls through to
// 'idle', and every parked-input probe built on either (shouldRetrySubmit,
// isScheduledPromptStuck, parkedInputText) reads "nothing parked".
//
// SCHEDLOST915, reproduced 2026-09-15 on Claude Code 2.1.110 in the tmux-default
// 80x24 pane the main channels session runs in: a 6735-char scheduled prompt
// typed as 80-char chunks and submitted with an immediate Enter parked in 3 of
// 6 rounds, each capture exactly this shape, and all five probes above said
// idle / not stuck. On the live host the watchdog then declared the round lost
// and the redelivery was typed on top of the parked copy.
//
// Deliberately NOT folded into detectPaneState: reclassifying this shape as
// 'typing' globally would pin the main session not-ready with no recovery that
// can see the box. Callers pair it with proof the text is theirs (see
// isOwnPromptParkedOverfull in schedule-runner.ts). Pure.
export function overfullParkedInputTail(pane: string): string | null {
  if (!pane || !pane.trim()) return null
  const lines = pane.split('\n')
  const busyRegion = liveTailRegion(lines, BUSY_LIVE_REGION_LINES)
  for (const rx of BUSY_INDICATORS) {
    if (rx.test(busyRegion)) return null
  }
  if (BUSY_ESC_TO_INTERRUPT_RX.test(liveTailRegion(lines, LIVE_FOOTER_REGION_LINES))) return null
  const footerIdx = idleFooterIndex(lines)
  if (footerIdx < 0) return null
  let bottomSep = -1
  for (let i = footerIdx - 1; i >= 0; i--) {
    if (BOX_SEP_RX.test(lines[i])) { bottomSep = i; break }
  }
  if (bottomSep <= 0) return null
  // A plain second separator above means the box fits: that is liveInputBox's case. The rule of a scrolled box is
  // where its visible tail starts.
  let start = 0
  for (let i = bottomSep - 1; i >= 0; i--) {
    if (SCROLLED_BOX_TOP_RX.test(lines[i])) { start = i + 1; break }
    if (BOX_SEP_RX.test(lines[i])) return null
  }
  // If the ❯ row is still on screen, the box starts there; rows above it are
  // scrollback, not input.
  for (let i = bottomSep - 1; i >= start; i--) {
    if (/^\s*❯/.test(lines[i])) { start = i; break }
  }
  const tail = lines.slice(start, bottomSep).join('\n').replace(/^\s*❯/, '').replace(/\s+/g, ' ').trim()
  return tail.length > 0 ? tail : null
}

// Post-submit verification: did the parked input actually leave the box?
//
// `prevSig` is stuckInputSignature(pane) captured BEFORE the submit attempt
// (the exact text that was parked). `paneAfter` is a fresh capture taken
// AFTER the submit. Returns true when the submit LANDED -- the same parked
// signature is no longer 'typing' in the box: it cleared (pane went idle),
// the agent started processing it (pane went busy), or different text is now
// parked. Returns false when the IDENTICAL signature is still parked (the
// Enter was swallowed -> the caller should retry / escalate), or when
// paneAfter is null (no capture -> cannot confirm, treat as not-landed).
// Pure: builds on stuckInputSignature() (which gates on detectPaneState).
export function submitLanded(prevSig: string, paneAfter: string | null): boolean {
  if (paneAfter == null) return false
  return stuckInputSignature(paneAfter) !== prevSig
}

// How many trailing characters of a typed prompt (whitespace removed) must be
// visible before the submitting Enter goes out. Long enough to be specific to
// this prompt, short enough to fit on the bottom rows of an overfull box.
export const TYPED_ECHO_TAIL_CHARS = 24

// Has the TUI ECHOED the end of what we just typed? True when the last
// TYPED_ECHO_TAIL_CHARS non-whitespace characters of `typed` are visible IN THE
// LIVE INPUT BOX (whitespace removed on both sides, so terminal wrap and the row
// indent do not matter), or when a `[Pasted text #N]` placeholder sits there
// (the TUI ingested the burst as a paste, which is also "read"). False on a null
// capture.
//
// Both checks read the SAME region, pastePlaceholderRegion(): between the two
// bottom-most box separators, or the last few lines when the box is taller than
// the pane (overfull: the top separator scrolled off, the tail is at the
// bottom). The whole pane would not do: a submitted prompt stays visible in the
// transcript above the box, and many prompts end the same way every time (the
// by-reference scheduled-task block, the batch trailer, a recurring task's own
// text), so an earlier copy of the tail would pass for the echo of this one
// while the box still shows only the head.
//
// Why: the pre-Enter settle wait reads two identical captures as "settled". A
// TUI that has stopped reading its input looks exactly like that, so the Enter
// and the retry Enters went out while most of the prompt was still unread in
// the PTY. Measured on a sub-agent still on keyboard delivery: the two long
// deliveries that did land were split at a chunk boundary (offset 800) into a
// <pasted_content> block and reached the transcript 18.5 s and 24.9 s AFTER the
// router had finished the send (median for the other 110 deliveries: 0 s);
// three others never landed. The end of the text on screen is the one signal a
// frozen TUI cannot fake.
export function typedTailEchoed(pane: string | null, typed: string): boolean {
  if (pane == null) return false
  const tail = typed.replace(/\s+/g, '').slice(-TYPED_ECHO_TAIL_CHARS)
  if (tail.length === 0) return true
  const region = pastePlaceholderRegion(pane).text
  return region.replace(/\s+/g, '').includes(tail) || PENDING_PASTE_RX.test(region)
}

// Per-session bookkeeping for the stuck-input recovery watcher. A "spell"
// is one continuous stretch of the SAME text parked in the input box.
export interface StuckInputState {
  /** Signature of the parked text for the active spell, or null when no
   * spell is active (the box is empty / the pane is busy). */
  parkedSig: string | null
  /** When the active spell was first observed. */
  firstSeenAt: number | null
  /** When the last recovery Enter was sent in this spell, or null. */
  lastRecoverAt: number | null
  /** How many recovery Enters have been sent in the active spell. */
  attempts: number
}

export interface StuckInputThresholds {
  /** How long the SAME text must stay parked before the first recovery
   * Enter, so a turn that is about to submit on its own (frame race) is
   * not pre-empted and a human mid-typing is left alone. */
  confirmMs: number
  /** Minimum gap between recovery Enters within one spell, so a pane
   * that ignores the Enter is not hammered every tick. */
  dedupMs: number
  /** Max recovery Enters per spell before giving up (caller logs). A
   * pane still stuck after this is not the swallowed-Enter case the
   * watcher targets; further Enters would not help. */
  maxAttempts: number
}

export interface StuckInputDecision {
  recover: boolean
  next: StuckInputState
}

const NO_STUCK_INPUT: StuckInputState = {
  parkedSig: null,
  firstSeenAt: null,
  lastRecoverAt: null,
  attempts: 0,
}

/**
 * Pure decision for "should the watcher send a recovery Enter to this
 * session". Dependency-free so it is unit-testable without tmux or
 * timers: feed the current parked-input signature (from
 * stuckInputSignature), the previous persisted state and a clock, get
 * back whether to send Enter plus the next state to persist.
 *
 * The channel-notification path (inbound Telegram/Slack delivered by the
 * plugin) does not go through sendPromptToSession, so its post-send
 * Enter-retry budget cannot cover a swallowed Enter there. This watcher
 * is the backstop: it detects the symptom (text stranded in the prompt
 * box) and re-submits.
 *
 * Guards that keep it from firing on healthy panes:
 *   - A new or CHANGED parked signature restarts the confirm window
 *     (record-only), so text that is still arriving / being edited and a
 *     turn that submits on its own are never pre-empted. With confirmMs
 *     > 0 this also guarantees at least two observations before any Enter.
 *   - A confirm window: the same text must persist for confirmMs.
 *   - A dedup window between Enters, and a maxAttempts cap per spell.
 *   - Backwards clock skew (a future stored timestamp) restarts the
 *     spell instead of stalling the deltas negative.
 *
 * @param parkedSig   Signature of the parked input now, or null when the
 *                    pane is not in the parked-input state.
 * @param prev        Previously persisted state for this session.
 * @param now         Current clock (ms).
 * @param thresholds  Confirm / dedup / maxAttempts knobs.
 * @param opts        turnInFlight: the parked text is waiting out a live turn
 *                    (paneTurnInFlight) -- hold without spending an attempt.
 */
export function decideStuckInputRecovery(
  parkedSig: string | null,
  prev: StuckInputState,
  now: number,
  thresholds: StuckInputThresholds,
  opts: { turnInFlight?: boolean } = {},
): StuckInputDecision {
  // Nothing parked: end any active spell.
  if (parkedSig === null) {
    return { recover: false, next: { ...NO_STUCK_INPUT } }
  }
  // New spell, or the parked text changed (still arriving / edited /
  // a different message): restart the confirm window, record only.
  if (prev.parkedSig !== parkedSig || prev.firstSeenAt === null) {
    return { recover: false, next: { parkedSig, firstSeenAt: now, lastRecoverAt: null, attempts: 0 } }
  }
  // Backwards clock skew: a stored timestamp in the future relative to
  // now would drive the deltas negative and stall. Restart the spell.
  if (now < prev.firstSeenAt || (prev.lastRecoverAt !== null && now < prev.lastRecoverAt)) {
    return { recover: false, next: { parkedSig, firstSeenAt: now, lastRecoverAt: null, attempts: 0 } }
  }
  // Parked behind a live turn (paneTurnInFlight): the text is waiting for the
  // turn to end, not wedged. Hold the spell exactly as it is -- no keystroke
  // into a working pane, and no attempt spent, so the retry budget (and the
  // give-up alerts that read it) counts real recovery moves only. firstSeenAt
  // is kept, so how long the text has waited stays measurable.
  if (opts.turnInFlight) {
    return { recover: false, next: { ...prev } }
  }
  // Retry budget spent: hold without acting.
  if (prev.attempts >= thresholds.maxAttempts) {
    return { recover: false, next: { ...prev } }
  }
  // Confirm window not yet elapsed.
  if (now - prev.firstSeenAt < thresholds.confirmMs) {
    return { recover: false, next: { ...prev } }
  }
  // Dedup gap between recovery Enters.
  if (prev.lastRecoverAt !== null && now - prev.lastRecoverAt < thresholds.dedupMs) {
    return { recover: false, next: { ...prev } }
  }
  return {
    recover: true,
    next: { parkedSig, firstSeenAt: prev.firstSeenAt, lastRecoverAt: now, attempts: prev.attempts + 1 },
  }
}

// =============================================================================
// Submit-action decision (delivery-reliability, BA56A500)
// =============================================================================
//
// Turns the parked-input facts -- built from parkedInputRowCount() and
// parkedChannelInput() above -- into a recovery MOVE. The decision is the heart
// of the fix: a plain recovery Enter on a MULTI-ROW parked message inserts a
// newline rather than submitting (corrupt), so multi-row must never bare-Enter;
// and the chat_id truncation-guard (no verbatim re-inject of an incomplete
// <channel> block) is preserved. The caller verifies the move landed with
// submitLanded() and escalates within the attempts budget if it did not.

/** A concrete recovery move for the stuck-input watcher. */
export type StuckInputAction =
  | 'reinject-block'   // clear + verbatim re-inject the COMPLETE <channel> block (chat_id-safe)
  | 'reinject-plain'   // clear + re-inject collapsed parked text (sub-agents only)
  | 'clear-preamble'   // clear a truncated/stale safety preamble, never re-inject
  | 'clear-scheduled'  // clear a parked scheduled-task tick, never re-inject (next fire re-delivers)
  | 'reinject-recorded' // clear + re-inject the EXACT text the sender typed (registry-proven)
  | 'enter'            // a single bare Enter -- ONLY safe at rowCount <= 1
  | 'hold'             // do nothing this tick (multi-row truncated / truncation-guard)

export interface StuckInputActionFacts {
  /** attempt > MAIN_STUCK_ENTER_ATTEMPTS -- past the Enter-first budget. */
  escalate: boolean
  /** parkedInputRowCount(pane) -- >1 forbids a bare Enter. */
  rowCount: number
  /** A complete <channel> block is parked: chat_id-safe verbatim re-inject. */
  blockComplete: boolean
  /** A <channel> block is parked but truncated: chat_id unrecoverable, MUST
   * NOT re-inject (wrong chat_id) and MUST NOT corrupt via a multi-row Enter. */
  blockTruncated: boolean
  /** shouldClearTruncatedPreamble(pane): a stale safety preamble to clear. */
  truncatedPreamble: boolean
  /** Sub-agent session: re-injecting collapsed parked text is safe (no human draft). */
  allowPlainReinject: boolean
  /** parkedInputText(pane) != null -- there is collapsed text to re-inject. */
  hasPlainText: boolean
  /** parkedMachineOriginInput(pane): the park is POSITIVELY machine-injected.
   * STUCKINPUT805: reinject-plain requires this. Without positive origin the
   * park may be a human draft (agent-terminal reaches sub-agent panes too),
   * and clearing or re-injecting a human's text destroys work nothing will
   * re-deliver. Uncertain origin -> hands off. */
  machineOrigin: boolean
  /** parkedScheduledTaskInput(pane): a scheduled-task tick is parked. Clear-only
   * is safe on ANY session (the next schedule fire re-delivers). */
  scheduledTaskBlock: boolean
  /** STUCKINPUT827: the parked scrape MATCHES the text the sender recorded for
   * this pane (injected-prompt-registry). This is stronger evidence than any
   * scrape-shape heuristic: it proves both the ORIGIN (we typed it, so it is
   * not a human draft) and the FULL CONTENT (so the re-inject is lossless, not
   * a tail fragment). When true the head-lost/multi-row dead end is escapable. */
  recordedMatch: boolean
}

/**
 * Pure decision: given the parked-input facts, what recovery move to make.
 * Dependency-free so it is unit-testable without tmux.
 *
 * Invariants (the fix):
 *   - NEVER bare-Enter a multi-row box (rowCount > 1) -- it inserts a newline
 *     and corrupts the message. Multi-row escalates straight to a re-inject
 *     (when one is safe) or holds.
 *   - A complete <channel> block is the safest move (chat_id-safe re-inject);
 *     prefer it as soon as we escalate, and immediately when multi-row.
 *   - A TRUNCATED <channel> block (chat_id unrecoverable) must not be
 *     re-injected; multi-row truncated holds (awaiting the keystroke fix),
 *     single-row keeps the harmless legacy Enter.
 *   - A bare Enter is the swallowed-Enter remedy, but only single-row AND only
 *     with positive machine origin: an unidentified park may be the operator's
 *     own draft, and Enter would submit it half-typed (GH #717).
 */
export function decideStuckInputAction(f: StuckInputActionFacts): StuckInputAction {
  const multiRow = f.rowCount > 1
  // Complete channel block: chat_id-safe verbatim re-inject. Multi-row is itself
  // a reason to escalate now (a plain Enter would corrupt it).
  if (f.blockComplete) {
    return f.escalate || multiRow ? 'reinject-block' : 'enter'
  }
  // Parked scheduled-task tick: clear-only on EVERY session, and this check
  // must sit ABOVE the plain-reinject branch. STUCKINPUT805: on a sub-agent
  // pane the old order routed a parked tick into reinject-plain, whose text is
  // parkedInputText = a scrape of the VISIBLE box -- and the TUI drops the
  // HEAD rows of an overfull box, so the scrape is a tail fragment. That
  // produced the byte-identical head-lost/tail-doubled deliveries measured at
  // 15:06 and 16:00 on 2026-08-05 (10,509-char prompt reduced to its last
  // ~400 chars, twice). A dropped tick is re-delivered WHOLE by the next
  // schedule fire; a re-injected fragment is corruption nothing repairs.
  // Single-row still tries the harmless Enter first.
  if (f.scheduledTaskBlock) {
    return f.escalate || multiRow ? 'clear-scheduled' : 'enter'
  }
  // STUCKINPUT827: the sender recorded what it typed, and the parked scrape
  // matches it. That match answers BOTH questions the scrape alone cannot:
  // whose text this is (ours, so clearing destroys no human draft) and what it
  // says in full (so the re-inject replays the original, not a head-lost tail).
  // Ranked above reinject-plain because that path re-types the SCRAPE, which is
  // lossy by construction; ranked below the complete-block path, which is
  // already lossless and chat_id-safe. Multi-row is the case this exists for --
  // without a record it dead-ends in 'hold' (measured: 31 minutes parked on
  // agent-cortex-router, 2026-08-27).
  if (f.recordedMatch) {
    return f.escalate || multiRow ? 'reinject-recorded' : 'enter'
  }
  // Sub-agent non-channel parked text: clear + re-inject, but ONLY with
  // POSITIVE machine origin (prefix or unmistakable wrapper marker). The old
  // "sub-agent means no human draft" assumption is false -- agent-terminal
  // types into sub-agent panes too -- and an uncertain park must not be
  // destroyed: a human's text has no re-delivery. Machine-but-unrecognized
  // (e.g. a head-lost inter-agent frame with no surviving marker) lands in
  // 'hold' below: it cannot be re-injected whole (the scrape is lossy) and
  // must not be cleared (the queue will not re-send a delivered message).
  if (f.allowPlainReinject && f.hasPlainText && !f.blockTruncated && f.machineOrigin) {
    return f.escalate || multiRow ? 'reinject-plain' : 'enter'
  }
  // Truncated safety preamble: clear only (never re-inject a stale preamble).
  if (f.truncatedPreamble && f.escalate) return 'clear-preamble'
  // Truncated <channel> block: hold a multi-row (Enter would corrupt; re-inject
  // would answer the wrong chat_id), keep the Enter single-row. The Enter is
  // safe here for the same reason the branches above are: a <channel> block,
  // even a truncated one, IS positive evidence that we put the text there.
  if (f.blockTruncated) return multiRow ? 'hold' : 'enter'
  // Nothing above identified the park. GH #717: this default used to bare-Enter
  // any single-row box, which submits an operator's half-typed draft the moment
  // they pause past the confirm window. The reporter measured it repeatedly from
  // a `tmux attach` on the main session; the remaining text is lost from the
  // prompt and the agent answers a fragment.
  //
  // Every branch above establishes origin before it acts -- a channel block, a
  // scheduled-task tick, a registry match, or an explicit machine-origin marker
  // -- and the plain re-inject path already refuses to touch an uncertain park
  // for exactly this reason ("a human's text has no re-delivery"). That rule was
  // applied to the branches that clear or re-type and not to the one that
  // presses Enter, even though submitting a half-typed draft destroys the same
  // work. This closes that gap: no positive origin, no keystroke.
  //
  // What this costs, stated plainly: a genuine swallowed-Enter delivery whose
  // parked text carries no recognisable marker is no longer rescued by the
  // watcher. That failure is a DELAY and it has a safety net -- the ledger
  // live-drain returns unanswered inbound to the running session on its own
  // cycle. Submitting an operator's unfinished sentence is irreversible and
  // goes out under the owner's name. The two are not the same weight.
  //
  // The hard-restart busy-guard is unaffected: applyStuckRestartBusyGuard only
  // allows a restart on a 'typing' pane when machineOrigin is true, so an
  // unidentified park (a suspected human draft) still yields 'skip' there --
  // the same signal now gates both paths, which is the point.
  return !multiRow && f.machineOrigin ? 'enter' : 'hold'
}

// Would the soft stuck-input recovery have ANY submitting/clearing move for
// the MAIN session's parked input at full escalation, or is it wedged in the
// no-remedy 'hold' branch? Used by the hard-restart busy-guard: a 'typing'
// pane whose soft recovery still has a move keeps deferring the destructive
// restart (soft path wins without context loss); a no-remedy hold must NOT
// defer forever or the channel goes permanently mute (2026-07-25 hermes
// incident: parked multi-row scheduled-task -> hold + 'typing' deferred both
// the stuck-input hard restart AND the keepalive-staleness respawn).
// recordedMatch defaults to false (conservative: claiming a remedy that was
// not actually verified would let a genuinely wedged main session defer its
// hard restart forever, the same risk as the hermes incident above). A
// caller that has session context -- and so can consult the injected-prompt
// registry via getInjectedPrompt/matchesInjectedPrompt -- should pass the
// real result: without it, a scrolled parked fragment that lost BOTH its
// recognisable prefix and every MACHINE_ORIGIN_TRUNCATED_MARKERS boilerplate
// phrase reads as a no-remedy hold even when the registry proves it is a
// known, safely-clearable machine injection (measured 2026-08-25: the main
// channel hard-restarted twice for exactly this shape of parked input, a
// routine scheduled-task tick whose visible fragment held neither marker).
export function parkedMainInputHasRemedy(pane: string, recordedMatch = false): boolean {
  const block = parkedChannelInput(pane)
  const facts: StuckInputActionFacts = {
    escalate: true,
    rowCount: parkedInputRowCount(pane),
    blockComplete: block != null && block.complete && block.block != null,
    blockTruncated: block != null && !block.complete,
    truncatedPreamble: shouldClearTruncatedPreamble(pane),
    allowPlainReinject: false,
    hasPlainText: false,
    scheduledTaskBlock: parkedScheduledTaskInput(pane),
    machineOrigin: parkedMachineOriginInput(pane),
    recordedMatch,
  }
  return decideStuckInputAction(facts) !== 'hold'
}

// =============================================================================
// Stuck tool-call watcher (2026-06-02 incident, Worked-for >Ns freeze)
// =============================================================================
//
// Symptom: Marveen's TUI shows "Worked for 31s" (or "Brewed for", "Baked for")
// indefinitely. The claude process is at 0.3% CPU (IO-wait, no progress), bun
// poller is alive, hasChannelPluginAlive() returns true -- so the recovery
// cascade gated on bun absence (#240) never fires. Real cause: the Telegram
// reply tool-call hung server-side without a client-side timeout, taking the
// TUI render loop with it.
//
// Detection: parse the `Worked for Ns` line. If the SAME tag+seconds is
// observed across `confirmPolls` consecutive polls AND `seconds >= freezeSeconds`,
// the tool-call is frozen and the session needs a hard restart. The tag must
// stay the same too (different verb / restart of the counter means progress).

/**
 * Parse the TUI's "Worked / Brewed / Baked / Cooking / Simmered for Ns"
 * footer if present. Returns null when the pane is not in a tool-call
 * waiting state (no tool-call line, or it just changed verb).
 *
 * The verb is part of the signature so that a TUI transition from "Brewed"
 * to "Worked" -- which actually IS progress, the tool-call moved to a new
 * phase -- resets the stuck-spell.
 */
export interface ToolCallProgressSignature {
  tag: string
  seconds: number
}

const TOOL_CALL_PROGRESS_RX = /(?:✻\s*)?(Worked|Brewed|Baked|Cooking|Simmered|Sauteed|Sauted)\s+for\s+(\d+)s/i

export function stuckToolCallSignature(pane: string): ToolCallProgressSignature | null {
  const m = pane.match(TOOL_CALL_PROGRESS_RX)
  if (!m) return null
  const tag = m[1]!.toLowerCase()
  const seconds = parseInt(m[2]!, 10)
  if (!Number.isFinite(seconds) || seconds < 0) return null
  return { tag, seconds }
}

export interface StuckToolCallState {
  /** Current tool-call tag we are watching (e.g. "worked"), or null if no spell active. */
  tag: string | null
  /** The seconds value observed when the spell started -- preserved for the
   * audit log so an operator can tell at what counter value the freeze happened. */
  spellStartSeconds: number | null
  /** Highest seconds value observed in this spell. Load-bearing for the
   * spell-peak discriminator: a residual TUI footer left over from a prior
   * respawn never climbs (stays at 3-4s across every observation), while a
   * legitimately running tool-call that wedges climbed to a meaningful value
   * before stalling. Recovery is gated on spellPeakSeconds >= minPeakSeconds
   * so the residual band does not look like a wedge (2026-06-08 false-positive
   * loop: 13 self-respawns in 8h triggered by 3-4s residuals every poll). */
  spellPeakSeconds: number | null
  /** When the spell was first observed (ms). */
  firstSeenAt: number | null
  /** Last observed seconds value, used to detect stagnation across polls. */
  lastSeconds: number | null
  /** Consecutive polls in which the seconds value did NOT increase. */
  stagnantPolls: number
  /** Wall-clock timestamp (ms) at which the counter first stopped advancing
   * in this spell, or null if the counter is currently progressing. This is
   * the load-bearing measurement for the freeze decision: a wedged TUI keeps
   * displaying the same `<verb> for Ns` regardless of real time, so we
   * measure freeze duration in WALL CLOCK from stagnantSince, NOT from the
   * displayed counter value. (PR #246 review fix, 2026-06-02: the prior
   * version gated on sig.seconds >= freezeSeconds and so could never fire on
   * a counter frozen at <180s -- exactly the 2026-06-02 06:41 incident shape
   * where it sat at 31s.) */
  stagnantSince: number | null
  /** Recoveries fired in this spell (cap at 1 -- a respawn is the only
   * action, and the next sweep observes the new pane fresh). */
  attempts: number
}

export interface StuckToolCallThresholds {
  /** How long the TUI counter must remain stagnant in WALL-CLOCK terms
   * before we conclude the render loop is wedged. A healthy long-running
   * tool-call increments the counter every TUI redraw (~once per second),
   * so a counter that holds the same value for >= this many ms is wedged
   * regardless of what value it holds. The previous "displayed-value
   * threshold" reading was the PR #246 review bug. */
  freezeSeconds: number
  /** How many consecutive polls of NON-INCREASING seconds count as
   * "the TUI render loop is wedged" (anti-fluke). A real tool-call
   * increments every TUI redraw, so multi-poll stagnation is conclusive.
   * Composed WITH the wall-clock freezeSeconds check -- BOTH must hold. */
  stagnantPolls: number
  /** Spell-peak discriminator (2026-06-08 fix): the highest seconds value the
   * counter has reached in this spell must be at LEAST this many seconds for
   * the spell to qualify as a wedge. A residual TUI footer left over after a
   * prior respawn never climbs (stays at 3-4s every poll); a legitimately
   * wedged tool-call climbed to a meaningful value before freezing (the
   * 2026-06-02 incident sat at 31s). Composed AND with the wall-clock and
   * anti-fluke gates -- all three must hold. */
  minPeakSeconds: number
}

export interface StuckToolCallDecision {
  recover: boolean
  next: StuckToolCallState
}

const NO_STUCK_TOOL_CALL: StuckToolCallState = {
  tag: null,
  spellStartSeconds: null,
  spellPeakSeconds: null,
  firstSeenAt: null,
  lastSeconds: null,
  stagnantPolls: 0,
  stagnantSince: null,
  attempts: 0,
}

/**
 * Pure decision: should the watcher respawn this session because the TUI
 * tool-call counter has stopped advancing for too long?
 *
 * Load-bearing measurement is WALL-CLOCK stagnation duration, NOT the
 * displayed counter value. A wedged TUI keeps showing the same
 * `<verb> for Ns` regardless of real time; gating on `sig.seconds >=
 * freezeSeconds` (PR #246 review bug, 2026-06-02) would miss exactly the
 * incident shape the watchdog is built for (counter frozen at 31s, never
 * reaches 180s, never recovers).
 *
 * Guards against false positives on legitimate long tool-calls:
 *   - Wall-clock stagnation `(now - stagnantSince) >= freezeSeconds`. A
 *     healthy long-running call increments the counter every TUI redraw,
 *     so stagnantSince keeps resetting to null and the duration never
 *     accumulates. A wedged TUI lets it accumulate.
 *   - Anti-fluke: stagnantPolls >= thresholds.stagnantPolls (two
 *     consecutive non-incrementing observations), composed AND with the
 *     wall-clock check.
 *   - Recovery is one-shot per spell (attempts cap at 1). The next sweep
 *     reads a fresh pane after the respawn.
 *   - A tag change (e.g. Brewed -> Worked) or counter increment resets
 *     the spell -- both are genuine progress.
 */
export function decideStuckToolCallRecovery(
  sig: ToolCallProgressSignature | null,
  prev: StuckToolCallState,
  now: number,
  thresholds: StuckToolCallThresholds,
): StuckToolCallDecision {
  // No tool-call line: end any spell.
  if (sig === null) {
    return { recover: false, next: { ...NO_STUCK_TOOL_CALL } }
  }
  // Spell start, OR tag changed (a verb change is genuine progress).
  if (prev.tag !== sig.tag || prev.firstSeenAt === null) {
    return {
      recover: false,
      next: {
        tag: sig.tag,
        spellStartSeconds: sig.seconds,
        spellPeakSeconds: sig.seconds,
        firstSeenAt: now,
        lastSeconds: sig.seconds,
        stagnantPolls: 0,
        stagnantSince: null,
        attempts: 0,
      },
    }
  }
  // Backwards clock skew: restart the spell rather than stall.
  if (now < prev.firstSeenAt || (prev.stagnantSince !== null && now < prev.stagnantSince)) {
    return {
      recover: false,
      next: {
        tag: sig.tag,
        spellStartSeconds: sig.seconds,
        spellPeakSeconds: sig.seconds,
        firstSeenAt: now,
        lastSeconds: sig.seconds,
        stagnantPolls: 0,
        stagnantSince: null,
        attempts: 0,
      },
    }
  }
  // Counter advanced: real progress. Reset both the stagnant-poll counter
  // and the stagnantSince timestamp -- the TUI is alive. Keep the spell
  // open with the same tag so a LATER freeze is detected without re-running
  // the full freezeSeconds window from scratch (the wall-clock measurement
  // restarts from the next stagnation onward, which is the right thing).
  // Also raise spellPeakSeconds -- the discriminator that separates a real
  // wedge (climbed before freezing) from a leftover residual footer.
  if (prev.lastSeconds !== null && sig.seconds > prev.lastSeconds) {
    const peak = Math.max(prev.spellPeakSeconds ?? sig.seconds, sig.seconds)
    return {
      recover: false,
      next: { ...prev, spellPeakSeconds: peak, lastSeconds: sig.seconds, stagnantPolls: 0, stagnantSince: null },
    }
  }
  // Counter stagnant (same or rolled-back). Tick the stagnant counter and
  // stamp stagnantSince on the FIRST stagnant observation in this stretch.
  // Subsequent stagnant polls preserve the original stagnantSince so the
  // wall-clock duration accumulates correctly.
  const nextStagnant = prev.stagnantPolls + 1
  const nextStagnantSince = prev.stagnantSince ?? now
  // Recovery already fired in this spell: hold.
  if (prev.attempts >= 1) {
    return {
      recover: false,
      next: { ...prev, lastSeconds: sig.seconds, stagnantPolls: nextStagnant, stagnantSince: nextStagnantSince },
    }
  }
  // Recover only when ALL THREE gates hold: wall-clock freeze duration,
  // anti-fluke poll count, AND spell-peak discriminator. A 5-minute genuine
  // tool-call resets stagnantSince on every redraw, so even though the call
  // is long the duration never accumulates. A residual TUI footer left over
  // from a prior respawn never climbs past minPeakSeconds, so the peak gate
  // blocks the 2026-06-08 false-positive shape (3-4s residual every poll).
  const stagnantMs = now - nextStagnantSince
  const freezeMs = thresholds.freezeSeconds * 1000
  const peak = prev.spellPeakSeconds ?? sig.seconds
  if (
    stagnantMs < freezeMs ||
    nextStagnant < thresholds.stagnantPolls ||
    peak < thresholds.minPeakSeconds
  ) {
    return {
      recover: false,
      next: { ...prev, lastSeconds: sig.seconds, stagnantPolls: nextStagnant, stagnantSince: nextStagnantSince },
    }
  }
  return {
    recover: true,
    next: { ...prev, lastSeconds: sig.seconds, stagnantPolls: nextStagnant, stagnantSince: nextStagnantSince, attempts: 1 },
  }
}

// --- Context-saturation predicate -------------------------------------------
// Claude Code prints "100% context used" (and a few equivalent phrasings) in
// its footer when a pane can no longer accept useful work, yet the pane can
// still otherwise present as perfectly idle -- empty prompt, ready-looking
// footer. paneLooksIdle() therefore returns true for a saturated session, and
// a caller that only checks idleness will happily dispatch new work into a
// pane that cannot act on it. paneShowsContextSaturation() closes that gap.
//
// The banner renders one row ABOVE the bypass-mode footer, so the window is a
// little wider than LIVE_FOOTER_REGION_LINES (which anchors on the footer line
// itself); still tail-scoped, so a scrollback quote of the same phrase does
// not trip it.
// "100% context used" is the phrasing Claude Code uses while AUTO-COMPACT IS
// ENABLED. With auto-compact off it renders a different string entirely --
// `Context low (N% remaining)` in red -- and never reaches the "used" wording
// at all (verified against the shipped CLI 2.1.247: one branch prints
// `${100-pct}% context used`, the other `Context low (${pctLeft}% remaining)`,
// and only the first was matched here). A pane in that state is just as
// unreachable, so the net has to recognise it too.
//
// Deliberately capped at 0-2% REMAINING, not at any "context low". The banner
// appears from well above the danger zone (a session at 30% remaining is
// working fine), and the net's action is a FRESH RESTART -- the most expensive
// thing the guard can do to a live agent. Matching the whole low band would
// turn a warning into a restart trigger; matching only the last two percent
// keeps this a saturation predicate.
const CTX_SAT_FOOTER_REGION_LINES = 8

// TWO shapes of banner land here, and only ONE of them can be wrong about the
// pane. Callers that hold an independent measurement need to tell them apart.
//
// PERCENTAGE CLAIMS -- "100% context used", "Context low (N% remaining)" -- are
// computed by the CLI from ITS OWN denominator: the status line is sized from
// the model id the CLI was launched with. A model whose real window is 1M but
// whose id reaches the CLI without the [1m] marker gets a status line sized to
// 200k, so the CLI prints "100% context used" at ~179k while the session keeps
// working -- 998 856 tokens observed in one session (isapp06, 2026-09-15).
// Their truth depends on that denominator, so a measurement CAN disprove them.
//
// HARD-ERROR banners -- "Context limit reached", "context ... full",
// "auto-compact required" -- are painted only after a turn has ACTUALLY failed
// against the real limit. Verified in the shipped CLI 2.1.205: the string
// "Context limit reached" is rendered with color:"error", driven by the API's
// own "input length and max_tokens exceed context limit: N + M > LIMIT". The
// CLI's status-line denominator plays no part, so NO measurement may overrule
// one of these -- doing so would stand the saturation net down on a genuinely
// wedged pane while the dispatch gate keeps prompting it.
//
// paneShowsContextSaturation() matches BOTH and is unchanged: any of them means
// the pane cannot do useful work. paneShowsContextSaturationHardError() exposes
// the second class alone. Both regexes are built from the same two sources, so
// the union can never drift away from its parts.
const CTX_SAT_PCT_CLAIM_SOURCE = '100% context used|context low \\([0-2]% remaining\\)'
const CTX_SAT_HARD_ERROR_SOURCE =
  'context (?:is |limit reached|window )?full\\b|context limit|auto-?compact required'
const CTX_SAT_RX = new RegExp(`${CTX_SAT_PCT_CLAIM_SOURCE}|${CTX_SAT_HARD_ERROR_SOURCE}`, 'i')
const CTX_SAT_HARD_ERROR_RX = new RegExp(CTX_SAT_HARD_ERROR_SOURCE, 'i')

function ctxSatFooterRegion(capture: string): string | null {
  if (!capture || !capture.trim()) return null
  const lines = capture.split('\n')
  return lines.slice(-CTX_SAT_FOOTER_REGION_LINES).join('\n')
}

export function paneShowsContextSaturation(capture: string): boolean {
  const footerRegion = ctxSatFooterRegion(capture)
  return footerRegion !== null && CTX_SAT_RX.test(footerRegion)
}

/** The saturation banners whose truth does NOT come from the CLI's status-line
 *  denominator: the CLI paints these only after a turn actually failed at the
 *  real limit. A caller reconciling the banner against its own measurement must
 *  treat these as final -- see the note above. */
export function paneShowsContextSaturationHardError(capture: string): boolean {
  const footerRegion = ctxSatFooterRegion(capture)
  return footerRegion !== null && CTX_SAT_HARD_ERROR_RX.test(footerRegion)
}
