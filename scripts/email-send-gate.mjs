#!/usr/bin/env node
// PreToolUse hard-gate: blocks outbound email-send for sub-agents.
//
// Governance control (Szabi 2026-06-25, after the Boni incident: a sub-agent
// autonomously emailed a fabricated address asking for money in Szabi's name).
// Sub-agents may NOT send outbound email; any email must be routed through the
// main agent (Marveen) for approval -- only Marveen retains email-send.
//
// STATED LIMIT (msg 14298): this gate catches the ACCIDENTAL send, not a
// determined evader. Static analysis of arbitrary interpreter code is
// undecidable, so a sub-agent CAN send through interpreter code the patterns
// do not model -- the premise "a sub-agent cannot send outbound" does NOT
// hold against intent, only against accident. The exec-heuristic below covers
// the naive shapes (process-spawn plus a known mailer name in one code
// string) and claims no more. Our sub-agents are not adversaries; if that
// assumption ever changes, this gate is the wrong tool.
//
// Why a hook and not a permissions deny-list: the hook is version- and
// mode-independent, and it can analyze command CONTENT (the Bash send-shape
// heuristics below), which a name/prefix deny rule cannot express.
// CORRECTION (SKIPDENY910, measured 2026-09-10): this comment used to claim
// that --dangerously-skip-permissions BYPASSES the settings.json deny list.
// That is false on every CLI version we measured (2.1.63, 2.1.110, 2.1.267;
// marker-file ground truth, deny arm vs no-deny control, -p AND interactive
// TUI): the deny list IS enforced under the flag, and a tool-name deny is
// enforced by removing the tool from the session entirely. The hook remains
// the primary gate anyway -- future CLI behavior is not a contract, and the
// deny list stays a second, independent layer, not the load-bearing one.
//
// This file is wired into every sub-agent's .claude/settings.json by
// writeAgentSettingsFromProfile() (agent-scaffold.ts), guarded by
// name !== MAIN_AGENT_ID, and re-applied on every spawn (respawn-safe).

import { accessSync, constants, closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { homedir } from 'node:os'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

// HOOKDEPLOAD1008: the ledger module is a DYNAMIC import. As a static import, a
// broken recipient-ledger.mjs (a syntax error, a conflicted merge, a missing
// export) failed the module link before any line of this file ran: node exited
// 1, which PreToolUse treats as NON-blocking, so EVERY call went through
// unchecked -- the send_email deny included, which never needs the ledger.
// Now the failure is kept, only a decision that needs the ledger hits it, and
// that one fails closed at the entrypoint (exit 2, the reason on stderr).
let loadLedger, isVerifiedIn, splitAddresses, parseAddresses, SOURCE_HELP
let LEDGER_LOAD_ERROR = null
try {
  ({ loadLedger, isVerifiedIn, splitAddresses, parseAddresses, SOURCE_HELP } = await import('./recipient-ledger.mjs'))
  const missing = Object.entries({ loadLedger, isVerifiedIn, splitAddresses, parseAddresses })
    .filter(([, fn]) => typeof fn !== 'function').map(([name]) => name)
  if (missing.length) throw new Error(`missing export: ${missing.join(', ')}`)
} catch (err) {
  LEDGER_LOAD_ERROR = err
  const unavailable = () => { throw new Error(`recipient-ledger.mjs did not load: ${err?.message ?? err}`) }
  loadLedger = isVerifiedIn = splitAddresses = parseAddresses = unavailable
  SOURCE_HELP = '(a ledger modul nem toltheto be)'
}

// Install-local operator grants; never redirected by the checked agent's environment.
export const AGENT_SEND_EXCEPTIONS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'store', 'agent-send-exceptions.json')
// SELFGATEDLEVEL1 (Szotasz #3369 review, point 3): the autonomy switch a selfGated
// grant must follow. Same install-local resolution, never redirected by the checked
// agent's environment.
export const AUTONOMY_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'store', 'autonomy-config.json')
const EXCEPTION_KEYS = ['scripts', 'modes', 'valueArgs', 'repeatableArgs', 'booleanArgs', 'readFiles']
// REPEATENVELOPE (card f2ccb0bb, round 2): the parser below returns only the FIRST
// value of a repeatable flag (values.get(flag)?.[0]), so an entry that makes an
// envelope flag repeatable would let the recipient verification here (and the py
// envelope hash) see only the first recipient. Such an entry is invalid in ALL THREE
// validators: this one, valid_agent_send_exception in email-approval-gate.py, and
// readAgentSendExceptions in agent-scaffold.ts.
const NON_REPEATABLE_FLAGS = new Set(['--to', '--cc', '--subject', '--body-file'])
// C1 (PR #2843 review): the gates verify and hash only --to and --cc as recipients,
// so an entry naming --bcc, --reply-to, --from, --sender or --return-path in ANY
// of valueArgs, repeatableArgs or booleanArgs is invalid in ALL THREE validators:
// this one,
// valid_agent_send_exception in email-approval-gate.py, and readAgentSendExceptions
// in agent-scaffold.ts. --envelope-sha256 is reserved for the gate itself.
const RESERVED_FLAGS = new Set(['--envelope-sha256', '--bcc', '--reply-to', '--from', '--sender', '--return-path'])

// SCRIPTBIND (card f2ccb0bb, round 3): the grant binds the script CONTENT, not
// only its path. "scripts" is an array of {"path", "sha256"} objects -- at least
// one entry, no duplicate paths, an absolute path and a sha256 of exactly 64
// lowercase hex characters. On EVERY invocation the matcher hashes and scans
// one read, and refuses a writable file or ancestor directory; the path must be
// its own real path (no symlink anywhere in it), and a path that cannot be resolved
// fails closed. A read-only file system (EROFS) counts as unwritable, as
// EACCES/EPERM do; any other probe error fails closed. A gate running as effective uid 0 never grants.
// Keep in sync with valid_agent_send_exception in
// scripts/hooks/email-approval-gate.py and readAgentSendExceptions in
// agent-scaffold.ts.
const SCRIPT_SHA256_RX = /^[0-9a-f]{64}$/

// B2 (card f2ccb0bb R4, maintainer decision): the interpreter prefix is an
// EXACT allowlist, not a path shape. Only the bare node/nodejs (on PATH), /usr/bin/node
// and /usr/local/bin/node strip the interpreter (plus the two-token '/usr/bin/env' +
// 'node' handled in the matcher); every other absolute interpreter path -- a writable
// fake 'node' at an arbitrary path (/tmp/x/node), /usr/bin/nodejs,
// /usr/local/bin/nodejs, ... -- leaves the command WITHOUT an exception, so the script
// token cannot match a granted path. This narrows shapes, not the user trust boundary:
// NODE_OPTIONS and shell start-up files are trusted as by the agent process, while the
// resolved interpreter must be unwritable and symlink-free.
// Keep in sync with
// agent_script_exception in scripts/hooks/email-approval-gate.py.
const NODE_INTERPRETERS = ['node', 'nodejs', '/usr/bin/node', '/usr/local/bin/node']

function validExceptionScripts(scripts) {
  if (!Array.isArray(scripts) || scripts.length === 0) return false
  const paths = new Set()
  for (const s of scripts) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return false
    const keys = Object.keys(s)
    if (keys.length !== 2 || !keys.includes('path') || !keys.includes('sha256')) return false
    if (typeof s.path !== 'string' || !isAbsolute(s.path)) return false
    if (typeof s.sha256 !== 'string' || !SCRIPT_SHA256_RX.test(s.sha256)) return false
    if (paths.has(s.path)) return false
    paths.add(s.path)
  }
  return true
}

export function validAgentSendException(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)
    || Object.keys(entry).some(k => !EXCEPTION_KEYS.includes(k))) return false
  if (!['modes', 'valueArgs', 'repeatableArgs', 'booleanArgs'].every(k => Array.isArray(entry[k])
    && entry[k].every(v => typeof v === 'string' && v.length > 0)
    && new Set(entry[k]).size === entry[k].length)) return false
  if (Object.hasOwn(entry, 'readFiles') && (!Array.isArray(entry.readFiles)
    || !entry.readFiles.every(v => typeof v === 'string' && v.length > 0 && isAbsolute(v))
    || new Set(entry.readFiles).size !== entry.readFiles.length)) return false
  const flags = [...entry.valueArgs, ...entry.repeatableArgs, ...entry.booleanArgs]
  return validExceptionScripts(entry.scripts)
    && entry.modes.length > 0 && entry.modes.every(m => ['draft', 'send'].includes(m))
    && !entry.repeatableArgs.some(f => NON_REPEATABLE_FLAGS.has(f))
    && !flags.some(f => RESERVED_FLAGS.has(f))
    && flags.every(f => /^--[a-z][a-z0-9-]*$/.test(f)) && new Set(flags).size === flags.length
}

// SELFGATED: a pinned script that is ITSELF the approval gate (it refuses to send until the human
// it serves approved that exact message), so the gate checks neither recipients nor an envelope
// digest for it. Everything else of SCRIPTBIND stays: the content hash, the loader scan, the
// unwritable and symlink-free path, the exact interpreter list, --permission and the version probe.
// What it adds over a send exception: any declared mode words (not only draft/send), at most ONE
// exact read directory and ONE exact write directory, and no envelope or recipient flag at all.
// Top-level "selfGated" map, separate from "agents": an agent named in "agents" (even by an invalid
// entry) gets no selfGated grant, so the py approval gate -- bound only for "agents" grants -- never
// meets a selfGated run. agent-scaffold.ts and email-approval-gate.py read "agents" only.
const SELF_GATED_KEYS = ['scripts', 'modes', 'valueArgs', 'repeatableArgs', 'booleanArgs', 'readFiles', 'readDir', 'writeDir']
const SELF_GATED_FORBIDDEN_FLAGS = new Set([...NON_REPEATABLE_FLAGS, '--attach', ...RESERVED_FLAGS])
const MODE_WORD_RX = /^[a-z][a-z0-9-]*$/

// No empty, '.' or '..' component and no ',' (Node 22.22 keeps a comma in the path, measured; refused so
// that no Node version can read it as a list separator).
function canonicalAbsolutePath(p) {
  return typeof p === 'string' && p.length > 1 && isAbsolute(p) && !p.includes(',')
    && !p.split('/').slice(1).some(s => s === '' || s === '.' || s === '..')
}

export function validSelfGatedException(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)
    || Object.keys(entry).some(k => !SELF_GATED_KEYS.includes(k))) return false
  if (!['modes', 'valueArgs', 'repeatableArgs', 'booleanArgs'].every(k => Array.isArray(entry[k])
    && entry[k].every(v => typeof v === 'string' && v.length > 0)
    && new Set(entry[k]).size === entry[k].length)) return false
  if (Object.hasOwn(entry, 'readFiles') && (!Array.isArray(entry.readFiles)
    || !entry.readFiles.every(canonicalAbsolutePath)
    || new Set(entry.readFiles).size !== entry.readFiles.length)) return false
  if (['readDir', 'writeDir'].some(k => Object.hasOwn(entry, k) && !canonicalAbsolutePath(entry[k]))) return false
  const flags = [...entry.valueArgs, ...entry.repeatableArgs, ...entry.booleanArgs]
  return validExceptionScripts(entry.scripts)
    && entry.modes.length > 0 && entry.modes.every(m => MODE_WORD_RX.test(m))
    && !flags.some(f => SELF_GATED_FORBIDDEN_FLAGS.has(f))
    && flags.every(f => /^--[a-z][a-z0-9-]*$/.test(f)) && new Set(flags).size === flags.length
}

// MCPSENDGRANT3581 (issue #3581, owner decision 2026-12-18): a top-level "mcpSend" map opens ONE named MCP
// send_email tool for ONE named sub-agent, and only through a per-letter approval (email_send level 2, the py
// approval gate bound). Shape: { "<agent>": [ { "server": "<name>", "tool": "send_email", "pin": <definition> } ] }.
// The pin is the server's whole definition as the agent's MCP config must hold it, a closed key set:
// {"type": "http"|"sse", "url": "https://...", "headersSha256": <64 hex>|null} or
// {"type": "stdio", "command": "<absolute path>", "args": [...], "cwd": "<absolute path>"|null, "envSha256": <64 hex>|null}.
// env and headers hold secrets, so the pin carries the sha256 of their canonical JSON (mcpCanonicalJson); null means
// the definition has none (or an empty object). `--print-mcp-pin <agent> <server>` prints the pin from the agent's
// config layers without any env or header value. An invalid entry grants nothing (the whole agent's list is dropped);
// the twin validator is validMcpSendGrant in src/web/agent-scaffold.ts.
export const MCP_SEND_SERVER_RX = /^[A-Za-z0-9_-]{1,64}$/
export const MCP_SEND_TOOLS = new Set(['send_email'])
export const MCP_SEND_MAX_ITEMS = 16
const MCP_PIN_HASH_RX = /^[0-9a-f]{64}$/
const validPinHash = (h) => h === null || (typeof h === 'string' && MCP_PIN_HASH_RX.test(h))
export function validMcpSendPin(pin) {
  if (!pin || typeof pin !== 'object' || Array.isArray(pin)) return false
  const keys = Object.keys(pin).sort().join(',')
  if (pin.type === 'http' || pin.type === 'sse') {
    return keys === 'headersSha256,type,url' && typeof pin.url === 'string' && /^https:\/\/[^\s]+$/.test(pin.url)
      && validPinHash(pin.headersSha256)
  }
  if (pin.type === 'stdio') {
    return keys === 'args,command,cwd,envSha256,type' && canonicalAbsolutePath(pin.command)
      && Array.isArray(pin.args) && pin.args.every(a => typeof a === 'string')
      && (pin.cwd === null || canonicalAbsolutePath(pin.cwd)) && validPinHash(pin.envSha256)
  }
  return false
}
// A "__" inside the name, or a "_" at its edge, makes mcp__<server>__<tool> readable as another server + tool pair.
function mcpSendServerUnambiguous(server) {
  return !server.includes('__') && !server.startsWith('_') && !server.endsWith('_')
}
export function validMcpSendGrant(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > MCP_SEND_MAX_ITEMS) return false
  const names = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    if (Object.keys(item).sort().join(',') !== 'pin,server,tool') return false
    if (typeof item.server !== 'string' || !MCP_SEND_SERVER_RX.test(item.server) || !mcpSendServerUnambiguous(item.server)
      || item.server.startsWith('plugin_') || item.server.startsWith('claude_ai_')) return false
    if (typeof item.tool !== 'string' || !MCP_SEND_TOOLS.has(item.tool) || !validMcpSendPin(item.pin)) return false
    const full = `mcp__${item.server}__${item.tool}`
    if (names.has(full)) return false
    names.add(full)
  }
  return true
}

export function readAgentSendExceptions(path = AGENT_SEND_EXCEPTIONS_PATH) {
  try {
    // MCPSENDANCHOR1218 (Iris #3616): decoded strictly, as the py approval gate reads it (strict UTF-8, a BOM refused):
    // a file with an invalid byte anywhere gives no grant in either gate. The lenient 'utf8' read replaced the byte, so
    // this gate saw an mcpSend grant the py gate did not, and the letter was anchored without sender_tool.
    const config = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)))
    if (!config || typeof config !== 'object' || Array.isArray(config)) return {}
    const out = {}
    const agentsOk = !!config.agents && typeof config.agents === 'object' && !Array.isArray(config.agents)
    if (agentsOk) out.agents = Object.fromEntries(Object.entries(config.agents).filter(([, e]) => validAgentSendException(e)))
    const sg = config.selfGated
    if (sg && typeof sg === 'object' && !Array.isArray(sg)) {
      out.selfGated = Object.fromEntries(Object.entries(sg).filter(([name, e]) =>
        !(agentsOk && Object.hasOwn(config.agents, name)) && validSelfGatedException(e)))
    }
    const ms = config.mcpSend
    if (ms && typeof ms === 'object' && !Array.isArray(ms)) {
      out.mcpSend = Object.fromEntries(Object.entries(ms).filter(([, l]) => validMcpSendGrant(l)))
    }
    return out
  } catch { return {} }
}

// MCPSENDGRANT3581: the grant item for this exact tool name, or null.
export function agentMcpSendGrant(toolName, agentName, config) {
  if (!agentName || !Object.hasOwn(config?.mcpSend ?? {}, agentName)) return null
  return config.mcpSend[agentName].find((i) => toolName === `mcp__${i.server}__${i.tool}`) ?? null
}

// MCPSENDGRANT3581: the MCP config layers a sub-agent's session reads a server definition from (its project
// .mcp.json, the install root's, and its config dir's .claude.json: the user-level and every project's map). The hook
// payload names the server only by the tool name, so a same-named server with another definition would pass as this
// one: every definition of the name must be the pinned definition (a closed key set; env and headers by hash, see
// mcpPinFromDefinition), a layer that exists but cannot be read fails closed, and no definition at all fails too. Known limit (docs/agent-send-exceptions.md): this reads the files now, the running
// server is what the session loaded at its start; writing these files is refused to sub-agents by the db-write gate.
export function mcpConfigLayers(agentName, root = join(dirname(fileURLToPath(import.meta.url)), '..'), env = process.env) {
  const configDir = env.CLAUDE_CONFIG_DIR
  const layers = [
    { path: join(root, 'agents', agentName, '.mcp.json'), kind: 'project' },
    { path: join(root, '.mcp.json'), kind: 'project' },
    { path: join(root, 'agents', agentName, '.claude-config', '.claude.json'), kind: 'user' },
    { path: configDir ? join(configDir, '.claude.json') : join(homedir(), '.claude.json'), kind: 'user' },
  ]
  return layers.filter((l, i) => layers.findIndex((o) => o.path === l.path) === i)
}
// Canonical JSON (the pin hash and the pin compare): object keys sorted by code point, no whitespace, UTF-8 for the hash.
function codePointCompare(a, b) {
  const A = Array.from(a, (c) => c.codePointAt(0)), B = Array.from(b, (c) => c.codePointAt(0))
  for (let i = 0; i < Math.min(A.length, B.length); i++) if (A[i] !== B[i]) return A[i] - B[i]
  return A.length - B.length
}
export function mcpCanonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(mcpCanonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort(codePointCompare).map((k) => `${JSON.stringify(k)}:${mcpCanonicalJson(v[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}
export const mcpCanonicalSha256 = (v) => createHash('sha256').update(mcpCanonicalJson(v), 'utf8').digest('hex')

const MCP_DEF_KEYS = { stdio: ['type', 'command', 'args', 'env', 'cwd'], http: ['type', 'url', 'headers'], sse: ['type', 'url', 'headers'] }
// env or headers: absent, null or {} -> null; a plain object of strings -> its hash; anything else -> undefined (deny).
function secretMapHash(m) {
  if (m === undefined || m === null) return null
  if (!isPlainObject(m) || !Object.values(m).every((x) => typeof x === 'string')) return undefined
  return Object.keys(m).length ? mcpCanonicalSha256(m) : null
}
/**
 * The pin a server definition stands for, or a reason. The key set is closed: any key outside MCP_DEF_KEYS refuses.
 * A reason names keys only, never a value. A ${VAR} reference is pinned as its raw text; the resolved value comes
 * from the session's start environment, the same class as the known limit below.
 */
export function mcpPinFromDefinition(def) {
  if (!isPlainObject(def)) return { ok: false, reason: 'a definicio nem objektum' }
  const type = def.type ?? (typeof def.command === 'string' ? 'stdio' : undefined)
  if (!Object.hasOwn(MCP_DEF_KEYS, type)) return { ok: false, reason: 'ismeretlen tipus' }
  const extra = Object.keys(def).filter((k) => !MCP_DEF_KEYS[type].includes(k))
  if (extra.length) return { ok: false, reason: `nem rogzitheto kulcs: ${extra.map((k) => JSON.stringify(k)).join(', ')}` }
  if (type === 'stdio') {
    const args = def.args ?? []
    if (typeof def.command !== 'string' || !Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
      return { ok: false, reason: 'command vagy args nem szoveg' }
    }
    const envSha256 = secretMapHash(def.env)
    if (envSha256 === undefined) return { ok: false, reason: 'env: nem szoveg-ertekeket tarto objektum' }
    const cwd = def.cwd ?? null
    if (cwd !== null && typeof cwd !== 'string') return { ok: false, reason: 'cwd nem szoveg' }
    return { ok: true, pin: { type, command: def.command, args, cwd, envSha256 } }
  }
  if (typeof def.url !== 'string') return { ok: false, reason: 'url nem szoveg' }
  const headersSha256 = secretMapHash(def.headers)
  if (headersSha256 === undefined) return { ok: false, reason: 'headers: nem szoveg-ertekeket tarto objektum' }
  return { ok: true, pin: { type, url: def.url, headersSha256 } }
}
function definitionMatchesPin(def, pin) {
  const r = mcpPinFromDefinition(def)
  return r.ok && mcpCanonicalJson(r.pin) === mcpCanonicalJson(pin)
}
// Every definition of `server` in the layers, or a reason (an unreadable layer or invalid JSON fails closed).
function mcpServerDefinitions(server, layers) {
  const defs = []
  for (const { path, kind } of layers) {
    let text
    try { text = readFileSync(path, 'utf8') } catch (e) {
      if (e?.code === 'ENOENT') continue
      return { ok: false, reason: `${path} nem olvashato` }
    }
    let cfg
    try { cfg = JSON.parse(text) } catch { return { ok: false, reason: `${path} nem ervenyes JSON` } }
    const maps = [cfg?.mcpServers]
    if (kind === 'user' && cfg?.projects && typeof cfg.projects === 'object') {
      for (const p of Object.values(cfg.projects)) maps.push(p?.mcpServers)
    }
    for (const m of maps) {
      if (m && typeof m === 'object' && Object.hasOwn(m, server)) defs.push({ path, def: m[server] })
    }
  }
  return defs.length ? { ok: true, defs } : { ok: false, reason: `a "${server}" szerver egyik MCP-konfigban sincs definialva` }
}
/** { ok: true } when every definition of `server` in the agent's MCP config layers is the pinned definition; else a reason. */
export function mcpServerPinHolds(server, pin, agentName, layers = mcpConfigLayers(agentName)) {
  const r = mcpServerDefinitions(server, layers)
  if (!r.ok) return r
  for (const { path, def } of r.defs) {
    if (!definitionMatchesPin(def, pin)) return { ok: false, reason: `${path}: a "${server}" szerver definicioja nem a rogzitett` }
  }
  return { ok: true }
}
const MCP_PIN_AGENT_RX = /^[a-z0-9][a-z0-9_-]{0,31}$/
/** The pin to put in an mcpSend grant, read from the agent's layers; no env or header value is ever in the result. */
export function printMcpPin(agentName, server, layers) {
  if (typeof agentName !== 'string' || !MCP_PIN_AGENT_RX.test(agentName)) return { ok: false, reason: 'ervenytelen ugynoknev' }
  if (typeof server !== 'string' || !MCP_SEND_SERVER_RX.test(server) || !mcpSendServerUnambiguous(server)) {
    return { ok: false, reason: 'ervenytelen szervernev' }
  }
  const r = mcpServerDefinitions(server, layers ?? mcpConfigLayers(agentName))
  if (!r.ok) return r
  let pin = null
  for (const { path, def } of r.defs) {
    const p = mcpPinFromDefinition(def)
    if (!p.ok) return { ok: false, reason: `${path}: ${p.reason}` }
    if (pin && mcpCanonicalJson(pin) !== mcpCanonicalJson(p.pin)) return { ok: false, reason: `a "${server}" szerver retegenkent eltero definicioval all` }
    pin = p.pin
  }
  if (!validMcpSendPin(pin)) return { ok: false, reason: 'a definicio nem rogzitheto (https url, abszolut command es cwd kell)' }
  return { ok: true, pin }
}

// MCPSENDGRANT3581: the fields the email_send anchor covers for a granted send (to, cc, bcc and subject + body as the
// text; reply_to_uid with its folder as reply_to, email_extract.py). Any other non-empty field could change the letter
// without changing the anchor, so it is refused.
export const MCP_SEND_FIELDS = new Set(['to', 'cc', 'bcc', 'subject', 'body', 'reply_to_uid', 'reply_to_folder'])
// The anchor takes these as text (str() in email_extract.py): a list, object, number or boolean would be anchored as a
// text the server does not receive, so they must be strings when present.
export const MCP_SEND_TEXT_FIELDS = ['subject', 'body', 'reply_to_uid', 'reply_to_folder']

/** The gate's verdict on a send through an mcpSend grant (never a bare allow without the approval gate bound). */
export function mcpSendDecision(grant, toolInput, agentName, verify, readEmailLevel = readEmailSendLevel, pinCheck = mcpServerPinHolds, gateBound = agentApprovalGateBound) {
  const level = readEmailLevel()
  if (level !== 2) return { deny: true, kind: 'mcp-send-level', addresses: [String(level)] }
  if (!gateBound(agentName)) return { deny: true, kind: 'approval-gate-unbound' }
  if (!isPlainObject(toolInput)) return { deny: true, kind: 'mcp-send-field', addresses: ['(nem objektum)'] }
  const extra = Object.keys(toolInput).filter((k) => !MCP_SEND_FIELDS.has(k)
    && !(toolInput[k] === undefined || toolInput[k] === null || toolInput[k] === ''))
  if (extra.length) return { deny: true, kind: 'mcp-send-field', addresses: extra }
  const nonText = MCP_SEND_TEXT_FIELDS.filter((k) => toolInput[k] !== undefined && toolInput[k] !== null
    && typeof toolInput[k] !== 'string')
  if (nonText.length) return { deny: true, kind: 'mcp-send-field', addresses: nonText.map((k) => `${k} (nem szoveg)`) }
  if (Object.hasOwn(toolInput, 'reply_to_folder') && !Object.hasOwn(toolInput, 'reply_to_uid')
    && !(toolInput.reply_to_folder === undefined || toolInput.reply_to_folder === null || toolInput.reply_to_folder === '')) {
    return { deny: true, kind: 'mcp-send-field', addresses: ['reply_to_folder (reply_to_uid nelkul)'] }
  }
  const unparseable = unparseableRecipients(toolInput)
  if (unparseable.length) return { deny: true, kind: 'unparseable-recipient', addresses: unparseable }
  if (!parseAddresses(toolInput.to ?? '').addresses.length) return { deny: true, kind: 'mcp-send-field', addresses: ['to (ures)'] }
  if (!toolInput.subject && !toolInput.body) return { deny: true, kind: 'mcp-send-field', addresses: ['subject es body (ures)'] }
  const bad = unverifiedRecipients(toolInput, verify)
  if (bad.length) return { deny: true, kind: 'unverified-recipient', addresses: bad }
  const pin = pinCheck(grant.server, grant.pin, agentName)
  if (!pin.ok) return { deny: true, kind: 'mcp-send-pin', addresses: [pin.reason] }
  return { deny: false, kind: 'mcp-send-grant' }
}

// SELFGATEDLEVEL1 (Szotasz #3369 review, point 3): the effective email_send
// autonomy level, mirroring read_email_level() in scripts/hooks/email-approval-gate.py
// -- including the fallbacks: a missing category, an unreadable config or a
// malformed level all yield level 2 (fail-closed but recoverable through the pinned
// script's own approval), never a silent hard lockout. Where the two readings still
// differ (listed in docs/agent-send-exceptions.md) this one never reads level 2 or
// 3 where the python gate reads level 1.
// Mirrors python int() for JSON-decoded values (read_email_level in
// scripts/hooks/email-approval-gate.py): booleans ARE ints (True->1, False->0),
// finite numbers TRUNCATE toward zero (int(0.5)==0, int(-2.7)==-2 -- only
// int('2.5') on a STRING raises), numeric strings convert ("2", " +2", "1_0"),
// and everything else -- fractional strings, null, empty/blank/non-numeric
// strings, arrays, objects, NaN -- raises in python and yields null here
// (caller returns 2). A number is +-Infinity here only for a literal beyond the
// double range (the NaN/Infinity tokens are nulled before parsing): kept as
// +-Infinity so the clamp gives 1 or 3, like python's exact int for an integer
// literal (a float literal raises there: python 2, here 1 or 3).
// A python int() string may carry its own whitespace and any Unicode decimal
// digit: it strips ASCII \t\n\v\f\r and space plus the non-ASCII whitespace
// below (\x85 yes, \ufeff no -- not String.prototype.trim's set), and reads
// every category Nd digit as its value. Nd digits are assigned in runs of ten
// from 0 to 9, so a digit's value is its offset from the start of its run.
const PY_INT_SPACE = /^[\t\n\v\f\r \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g
const ND_DIGIT = /\p{Nd}/u
const ndToAscii = s => s.replace(/\p{Nd}/gu, d => {
  let zero = d.codePointAt(0)
  while (ND_DIGIT.test(String.fromCodePoint(zero - 1))) zero--
  return String((d.codePointAt(0) - zero) % 10)
})
function pyInt(v) {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') return Number.isNaN(v) ? null : Math.trunc(v)
  if (typeof v === 'string') {
    const t = ndToAscii(v.replace(PY_INT_SPACE, ''))
    if (!/^[+-]?\d(_?\d)*$/.test(t)) return null
    return Number(t.replace(/_/g, ''))
  }
  return null
}
// python json.load also accepts the NaN, Infinity and -Infinity tokens, which
// JSON.parse rejects: read them as null outside strings, so a stray token
// anywhere in the file cannot turn the py gate's level 1 into the fallback 2
// here. null fails like them where it matters: int(nan) raises, and neither is
// an int maxLevel.
const pyJsonText = s => s.replace(/"(?:[^"\\]|\\.)*"|-?\bInfinity\b|\bNaN\b/g, m => (m[0] === '"' ? m : 'null'))
export function readEmailSendLevel() {
  try {
    const cfg = JSON.parse(pyJsonText(readFileSync(AUTONOMY_CONFIG_PATH, 'utf8')))
    for (const cat of cfg?.categories ?? []) {
      if (cat?.key === 'email_send') {
        const raw = pyInt(cat.level)
        if (raw === null) return 2
        let level = raw
        // python isinstance(mx, int) is TRUE for booleans: maxLevel:true clamps
        // to 1 exactly like the py gate, instead of being silently ignored.
        const mx = cat.maxLevel
        const mxInt = typeof mx === 'boolean' ? (mx ? 1 : 0)
          : (typeof mx === 'number' && (Number.isInteger(mx) || Math.abs(mx) === Infinity) ? mx : null)
        if (mxInt !== null) level = Math.min(level, mxInt)
        return Math.max(1, Math.min(3, level))
      }
    }
    return 2
  } catch { return 2 }
}

// EXACTAPPROVALBIND (card 90a639ef): the approval hook command exactly as the
// scaffold writes it. Keep this byte-identical to EMAIL_APPROVAL_COMMAND in
// src/web/agent-scaffold.ts; the approval command drift test pins the equality.
// ISSUE3426: the scaffold names this install's gate and launcher by absolute path (a sub-agent's
// $CLAUDE_PROJECT_DIR is agents/<name>, which has no scripts/), so the command is built from the
// install root, the same root agentApprovalGateBound reads the settings under.
export function emailApprovalGateCommand(root) {
  const run = `/bin/sh "${join(root, 'scripts', 'hooks', 'gate-run.sh')}" gate=email-approval-gate.py mark 7 python3 -I -S "${join(root, 'scripts', 'hooks', 'email-approval-gate.py')}"`
  return `if command -v timeout >/dev/null 2>&1; then timeout -k 1 8 ${run}; else ${run}; fi; rc=$?; [ "$rc" = 0 ] || [ "$rc" = 2 ] || { echo "governance-kapu (fail-closed): email-approval-gate.py: a kapu nem 0-val vagy 2-vel lepett ki (rc=$rc: betoltesi hiba, hianyzo fajl, jel vagy idotullepes). A hivas ezert TILTVA. Javitas: a kapu fajlja vagy egy fuggosege hibas, a hibauzenet fent." >&2; exit 2; }; exit "$rc"`
}
export const EMAIL_APPROVAL_GATE_COMMAND = emailApprovalGateCommand(join(dirname(fileURLToPath(import.meta.url)), '..'))

// SENDAPPROVALBIND (card f2ccb0bb, round 2): is the py approval gate actually
// BOUND for this agent? The exception config above is read live, but the
// scaffold (writeAgentSettingsFromProfile in agent-scaffold.ts) binds the
// enabling email-approval-gate.py PreToolUse hook into the agent's settings
// file only at spawn time, and only if a grant existed THEN. A grant added
// AFTER spawn is seen by this gate while the py approval gate is still
// unbound -- approval-level enforcement would be bypassed until respawn.
// The settings path mirrors agentSettingsPath exactly: the main agent
// (MAIN_AGENT_ID in <root>/.env) -> ~/.claude/settings.json, otherwise
// <root>/agents/<name>/.claude/settings.json (<root> = one level above
// scripts/, as in knownAgents). Any read error, a missing file, or no PreToolUse
// hook whose command is EXACTLY the scaffold's approval command means NOT bound
// (fail-closed). A command that merely mentions the gate does not count: the
// binding check uses the same exact match as removeEmailApprovalGate
// (EXACTAPPROVALREMOVE in agent-scaffold.ts).
export function agentApprovalGateBound(agentName) {
  if (!agentName || typeof agentName !== 'string') return false
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  let mainId = null
  try {
    const m = readFileSync(join(root, '.env'), 'utf-8').match(/^\s*MAIN_AGENT_ID\s*=\s*['"]?([^'"\s#]+)/m)
    if (m) mainId = m[1]
  } catch { /* no .env: the agent cannot be the main agent (fail-closed) */ }
  const settingsPath = agentName === mainId
    ? join(homedir(), '.claude', 'settings.json')
    : join(root, 'agents', agentName, '.claude', 'settings.json')
  try {
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
    const ptu = settings?.hooks?.PreToolUse
    if (!Array.isArray(ptu)) return false
    return ptu.some(e => Array.isArray(e?.hooks)
      && e.hooks.some(h => typeof h?.command === 'string' && h.command === EMAIL_APPROVAL_GATE_COMMAND))
  } catch { return false }
}

// Conservative text scan; comments and strings count too. Keep the Python twin in sync.
export function scriptSourceLoadsOnlyBuiltins(buf) {
  let text
  try {
    // ignoreBOM preserves a leading BOM as a character, like Python's utf-8 decoder.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
  } catch { return false }
  if (text.includes('\\u')) return false
  if (['node:module', 'node:vm', 'node:worker_threads', 'node:child_process', 'node:inspector',
    'node:wasi', 'node:repl', 'child_process', 'worker_threads', '--require', '--import',
    '--loader', '--experimental-loader',
    // getBuiltinModule loads any builtin by a runtime string, so the node: names above cannot see it.
    // A substring, not a word: 'getBuiltinModule_'.slice(0, -1) would pass a word boundary.
    'getBuiltinModule'].some(s => text.includes(s))) return false
  const wordStart = '(?<![A-Za-z0-9_$])'
  const wordEnd = '(?![A-Za-z0-9_$])'
  if (new RegExp(`${wordStart}(?:createRequire|dlopen|eval|Function|arguments|mainModule|binding|WebAssembly|constructor)${wordEnd}`).test(text)) return false
  const ws = '[ \\t\\r\\n]'
  const spec = `(?:'node:[a-z0-9_/]+'|"node:[a-z0-9_/]+")`
  const call = `${ws}*\\(${ws}*${spec}${ws}*\\)`
  const forms = {
    require: new RegExp(`require${call}`, 'y'),
    import: new RegExp(`import(?:${call}|${ws}*${spec}|${ws}+[^'"\x60;()]+?${wordStart}from${wordEnd}${ws}*${spec})`, 'y'),
    from: new RegExp(`from${ws}*${spec}`, 'y'),
  }
  const occurrences = new RegExp(`${wordStart}(require|import|from)${wordEnd}`, 'g')
  for (const m of text.matchAll(occurrences)) {
    if (m[1] === 'from' && !/^[ \t\r\n]*['"`]/.test(text.slice(m.index + 4))) continue
    const form = forms[m[1]]
    form.lastIndex = m.index
    if (!form.test(text)) return false
  }
  return true
}

function anyPathComponentWritable(p) {
  for (; ; p = dirname(p)) {
    try {
      accessSync(p, constants.W_OK)
      return true
    } catch (err) {
      if (!['EACCES', 'EPERM', 'EROFS'].includes(err?.code)) return true
    }
    if (dirname(p) === p) return false
  }
}

export function scriptPathWritable(path) {
  if (process.geteuid?.() === 0) return true
  try {
    if (realpathSync(path) !== path) return true
    return anyPathComponentWritable(path)
  } catch {
    return true
  }
}

// SCRIPTBIND: read ONCE; hash and scan the same bytes on every invocation.
// Unknown/unreadable content fails closed; path writability is checked separately.
function scriptContentMatches(path, sha256) {
  try {
    const data = readFileSync(path)
    return createHash('sha256').update(data).digest('hex') === sha256
      && scriptSourceLoadsOnlyBuiltins(data)
  } catch { return false }
}

export function nodePermissionVersionOk(versionText) {
  if (typeof versionText !== 'string') return false
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(versionText.trim())
  if (!m) return false
  const major = Number(m[1]), minor = Number(m[2])
  return major >= 24 || (major === 23 && minor >= 5) || (major === 22 && minor >= 13)
}

function readGrantPathAcceptable(path) {
  if (path.split('/').slice(1).some(s => s === '' || s === '.' || s === '..')) return false
  try { return lstatSync(path).isFile() }
  catch (err) { return err.code === 'ENOENT' }
}

// The interpreter the shell would run for a bare `node`/`nodejs` (or '/usr/bin/env
// node'): the first executable regular file on PATH, or an absolute interp as is.
// Plain string join -- the candidate is never resolved or normalized, so a symlinked
// parent stays visible to the writability check in probeNodeVersion. A relative or
// empty PATH entry aborts the walk (null): the gate never guesses a directory.
export function resolveNodeInterpreter(interp) {
  if (interp === '/usr/bin/env node') interp = 'node'
  if (isAbsolute(interp)) return interp
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir.startsWith('/')) return null
    const candidate = dir + '/' + interp
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch { /* Continue to the next PATH entry. */ }
  }
  return null
}

export function probeNodeVersion(interp) {
  try {
    const resolved = resolveNodeInterpreter(interp)
    // #2843 review B1: an untrusted interpreter (writable path component, symlink, root) is
    // refused BEFORE it is ever executed -- the same rule as the script itself.
    if (!resolved || scriptPathWritable(resolved)) return null
    return execFileSync(resolved, ['--version'], {
      timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch { return null }
}

let nodeVersionProbeOverride = null
export function setNodeVersionProbeOverride(fn) { nodeVersionProbeOverride = fn }

// The literal prefix both pinned-script grants share (agentScriptException, agentSelfGatedException):
// whole words only, one allowlisted interpreter, then --permission. Returns the interpreter and the words
// after --permission, or null.
function literalPermissionInvocation(cmd) {
  if (typeof cmd !== 'string' || /[;&|<>$()`\\\n\r\0#*?{}\[\]~]/.test(cmd)) return null
  const tokens = []
  const word = /(?:^|[ \t]+)(?:'([^']*)'|"([^"]*)"|([^ \t'"\n\r]+))(?=[ \t]|$)/gy
  let offset = 0
  while (offset < cmd.length) {
    if (/^[ \t]*$/.test(cmd.slice(offset))) break
    word.lastIndex = offset
    const m = word.exec(cmd)
    if (!m) return null
    tokens.push(m[1] ?? m[2] ?? m[3])
    offset = word.lastIndex
  }
  let interp
  if (tokens[0] === '/usr/bin/env' && tokens[1] === 'node') { interp = 'node'; tokens.splice(0, 2) }
  else if (NODE_INTERPRETERS.includes(tokens[0] ?? '')) interp = tokens.shift()
  else return null
  if (tokens.shift() !== '--permission') return null
  return { interp, tokens }
}

// Literal whole-word shell subset; interpreter, --permission, exact read list, script, mode, args.
// No expansion, escapes, quote concatenation, operators or comments, even in quotes.
// The script is hash-bound; the text scanner is an early refusal only.
// A belt against ACCIDENTAL loading: Node refuses reads outside the list, writes and child processes.
// NOT a sandbox against malicious code: network is open; NODE_OPTIONS trust is unchanged. The interpreter the
// shell would run (PATH resolved at gate time) must pass the same rule as the script: no symlink, no writable
// path component, not root -- or there is no exception, and it is never executed.
// macOS gets the same rule: the permission model was measured there as well (docs/agent-send-exceptions.md).
// What keeps a typical Mac node (Homebrew, nvm: a symlink in a user-writable tree) out is the interpreter
// rule above, not the platform.
// Keep in sync with agent_script_exception in scripts/hooks/email-approval-gate.py.
export function agentScriptException(cmd, agentName, config) {
  if (!agentName || !Object.hasOwn(config?.agents ?? {}, agentName)) return null
  const entry = config.agents[agentName]
  if (!validAgentSendException(entry)) return null
  const invocation = literalPermissionInvocation(cmd)
  if (!invocation) return null
  const { interp, tokens } = invocation
  const reads = new Set()
  while (tokens[0]?.startsWith('--allow-fs-read=')) {
    const path = tokens.shift().slice('--allow-fs-read='.length)
    if (!path || !isAbsolute(path) || reads.has(path)) return null
    reads.add(path)
  }
  if (!reads.size) return null
  const [script, mode, ...args] = tokens
  const grant = entry.scripts.find(s => s.path === script)
  // SCRIPTBIND: the path alone is not the grant -- the file's content must still
  // hash to the grant, pass the loader scan, and have no writable path component.
  if (!grant || !entry.modes.includes(mode) || !scriptContentMatches(grant.path, grant.sha256)
    || scriptPathWritable(grant.path)) return null
  let envelopeSha256
  const values = new Map()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--envelope-sha256') {
      const value = args[++i]
      if (mode !== 'send' || envelopeSha256 !== undefined || !value || !SCRIPT_SHA256_RX.test(value)) return null
      envelopeSha256 = value
      continue
    }
    if (entry.booleanArgs.includes(flag)) {
      values.set(flag, true)
      continue
    }
    const repeat = entry.repeatableArgs.includes(flag)
    if (!repeat && !entry.valueArgs.includes(flag)) return null
    if (!repeat && values.has(flag)) return null
    const value = args[++i]
    if (!value || value.startsWith('-')) return null
    if (['--body-file', '--attach'].includes(flag) && !isAbsolute(value)) return null
    values.set(flag, [...(values.get(flag) ?? []), value])
  }
  if (mode === 'send' && envelopeSha256 === undefined) return null
  const required = new Set([script, ...(values.get('--body-file') ?? []), ...(values.get('--attach') ?? [])])
  const allowed = new Set([...required, ...(entry.readFiles ?? [])])
  if ([...required].some(p => !reads.has(p)) || [...reads].some(p => !allowed.has(p))) return null
  // A directory, symlink or non-canonical grant (Node resolves it lexically) opens more than itself; checked at gate time only (a concurrent swap is out of scope).
  if ([...reads].some(p => !readGrantPathAcceptable(p))) return null
  // Probe last: all shape, content and path checks must pass before spawning a process.
  if (!nodePermissionVersionOk((nodeVersionProbeOverride ?? probeNodeVersion)(interp))) return null
  return { script, mode, ...(mode === 'send' ? { envelopeSha256 } : {}), to: values.get('--to')?.[0] ?? '', cc: values.get('--cc')?.[0] ?? '',
    subject: values.get('--subject')?.[0] ?? '', bodyFile: values.get('--body-file')?.[0] ?? '', attach: values.get('--attach') ?? [] }
}

// A granted directory must be a real directory that is its own real path: Node grants the whole subtree,
// so a symlinked or missing directory would open more (or something else) than the operator named.
function grantedDirectoryAcceptable(path) {
  try { return lstatSync(path).isDirectory() && realpathSync(path) === path }
  catch { return false }
}

// SELFGATED matcher: the literal prefix of agentScriptException, then --allow-fs-read=<abs> and
// --allow-fs-write=<abs> words in any order, the script, a declared mode word and the declared flags.
// Reads: the script (required), readFiles, readDir and writeDir (a script that writes its state reads it
// back; Node 22 grants no read for a write grant). Writes: writeDir only. Every flag once, except a
// repeatableArgs flag; a value never starts with '-'. No envelope and no recipients: the pinned script is
// the approval gate. Same SCRIPTBIND, loader scan, interpreter rule and version probe, on Linux and macOS.
// Measured on Node 22.22: a directory grant covers its subtree, and ',' is part of the path, not a list.
export function agentSelfGatedException(cmd, agentName, config) {
  if (!agentName || !Object.hasOwn(config?.selfGated ?? {}, agentName)) return null
  // An "agents" grant for the same name wins; readAgentSendExceptions drops the selfGated entry as well.
  if (Object.hasOwn(config?.agents ?? {}, agentName)) return null
  const entry = config.selfGated[agentName]
  if (!validSelfGatedException(entry)) return null
  const invocation = literalPermissionInvocation(cmd)
  if (!invocation) return null
  const { interp, tokens } = invocation
  const reads = new Set()
  const writes = new Set()
  for (;;) {
    const t = tokens[0] ?? ''
    const set = t.startsWith('--allow-fs-read=') ? reads : t.startsWith('--allow-fs-write=') ? writes : null
    if (!set) break
    tokens.shift()
    const path = t.slice(t.indexOf('=') + 1)
    if (!canonicalAbsolutePath(path) || set.has(path)) return null
    set.add(path)
  }
  const [script, mode, ...args] = tokens
  if (!reads.has(script)) return null
  const grant = entry.scripts.find(s => s.path === script)
  if (!grant || !entry.modes.includes(mode) || !scriptContentMatches(grant.path, grant.sha256)
    || scriptPathWritable(grant.path)) return null
  const seen = new Set()
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    const repeat = entry.repeatableArgs.includes(flag)
    if (!repeat && seen.has(flag)) return null
    seen.add(flag)
    if (entry.booleanArgs.includes(flag)) continue
    if (!repeat && !entry.valueArgs.includes(flag)) return null
    const value = args[++i]
    if (!value || value.startsWith('-')) return null
  }
  const dirs = new Set([entry.readDir, entry.writeDir].filter(d => d !== undefined))
  const readable = new Set([script, ...(entry.readFiles ?? []), ...dirs])
  if ([...reads].some(p => !readable.has(p)) || [...writes].some(p => p !== entry.writeDir)) return null
  if ([...reads, ...writes].some(p => (dirs.has(p) ? !grantedDirectoryAcceptable(p) : !readGrantPathAcceptable(p)))) return null
  // Probe last: all shape, content and path checks must pass before spawning a process.
  if (!nodePermissionVersionOk((nodeVersionProbeOverride ?? probeNodeVersion)(interp))) return null
  return { script, mode, selfGated: true }
}

// Bash command patterns that send mail. SUBGATEPOZ822 (2026-08-22): these are
// no longer the primary trigger -- they matched CONTENT anywhere in the
// command string, and the header's old premise ("a sub-agent has no
// legitimate need to invoke these") broke measurably: the developer of the
// mail tooling IS a sub-agent, and the gate blocked the delivery of the
// mail-gate fix three times in one afternoon (commit message, PR body,
// card-comment sqlite write), plus five more content hits across the fleet
// the same day. The primary trigger is now isSendInvocation() below
// (command-position analysis); this list remains ONLY as the conservative
// fallback when a command cannot be tokenized (unbalanced quote) -- on
// unparseable input the gate behaves exactly as before, never weaker.
const SEND_PATTERNS = [
  /support-mail\/send\.py/i,
  /\bsend\.py\b/i,
  /api\.resend\.com/i,
  /\bresend\b[^\n]*\b(email|send|message)\b/i,
  /\bsendmail\b/i,
  /\bmsmtp\b/i,
  /\bswaks\b/i,
  /\bsmtplib\b|SMTP\s*\(/i,
  /\bmail\.send\b|\bsendEmail\b/i,
  // graph-mail.ts (PR #668, M365/Exchange Online client-credentials mailbox):
  // its CLI is `tsx scripts/graph-mail.ts send ...`, which none of the above
  // patterns catch (no "sendmail"/"mail.send" substring). Also gate any direct
  // call to the exported sendMail() (e.g. a one-off `node -e`/`tsx -e` that
  // imports the module without going through the CLI).
  /\bgraph-mail\b[^\n]*\bsend\b/i,
  /\bsendMail\s*\(/i,
]

// --- command-position analysis (SUBGATEPOZ822) ------------------------------
// Ported from scripts/hooks/outgoing-copy-gate.py (KAPUHATOKOR822, PR #1042,
// two adversarial rounds): quote-aware tokenization, then the INVOKED program
// of each pipeline/sequence segment decides. A quoted token keeps its
// POSITION, so a quoted provider URL in curl argument position still fires
// (the normal way curl is written), while the same domain inside a quoted -d
// payload stays content (the target pattern is anchored to the token start).
// Wrapper-shell -c strings recurse; interpreter code-string arguments
// (python -c / node -e) are scanned for code-level send calls -- code handed
// to an interpreter IS operation, not content.
// Order-independent heredoc stripping (round 3, msg 14286): the rest of
// the intro line (e.g. a redirect after the marker) is command text and
// is KEPT -- only the body is cut. Without this, marker-first spellings
// leaked the body into command position (FP), and dropping the intro
// would have lost a heredoc-fed real sender (FN).
// HEREDOCTAG1221: the line that ends a heredoc, as the shell reads it (zsh 5.9 and bash 3.2 measured): after << the
// tag alone on its line, after <<- the tag after leading tabs only; a space before it or a blank after it is no end.
// A twin of heredocEndRx in self-pace-gate.mjs (not imported: that module costs ~26 ms to load on every call) and of
// _heredoc_end_rx in hooks/outgoing-copy-gate.py; hooks/heredoc-end-cases.json binds the three.
// A line ends at \n only (no `m` flag: in JavaScript it also ends a line at \r, U+2028 and U+2029; Samu 49373).
export function heredocEndRx(tag, tabs) {
  return new RegExp(`(?<![^\\n])${tabs ? '\\t*' : ''}${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![^\\n])`)
}
// The heredoc openers: group 1 the intro (the operator to the end of its line), group 2 the dash of <<-, the tag in
// group 3 (group 4 in UV_HEREDOC_OPEN, whose quotes must pair).
// The tag is the shell's whole word (Samu 49373): it ends only at a blank, a newline or a metacharacter.
const HEREDOC_OPEN = /(<<(-?)\s*'?(\w[^ \t\n;&|()<>'"\\]*)'?[^\n]*)\n/g
const HEREDOC_TABS_OPEN = /(<<(-?)\s*['"]?(\w[^ \t\n;&|()<>'"\\]*)['"]?[^\n]*)\n/g // Revizor 5939 P2 b; see _HEREDOC_TABS_OPEN
const UV_HEREDOC_OPEN = /(<<(-?)\s*(['"]?)(\w[^ \t\n;&|()<>'"\\]*)\3[^\n]*)\n/g
// The heredocs of a command, each as [full, intro, tag] with .index: the full text runs from the operator to the end
// of its closing tag, the body ending where the shell ends it (heredocEndRx). An opener whose body never ends is
// skipped, and the search goes on from the next character (as a regex scan would).
export function heredocMatches(cmd, open = HEREDOC_OPEN, tagGroup = 3) {
  const out = []
  const rx = new RegExp(open.source, 'y')
  for (let at = cmd.indexOf('<<'); at !== -1; at = cmd.indexOf('<<', at)) {
    if (cmd.startsWith('<<<', at)) { at += 3; continue } // a here-string opens no heredoc
    // Samu 49497: every << is read as a whole opener, or no heredoc is taken out from here on and the rest is read as
    // written: an opener this reading does not know (<<\EOF, <<.E, <<1), a quote not closed after the tag, a tag word
    // that goes on past what the opener read (a quote, a backslash)
    rx.lastIndex = at
    const m = rx.exec(cmd)
    if (!m) return out
    const lead = /^<<-?\s*(['"]?)/.exec(m[1])
    let tagEnd = at + lead[0].length + m[tagGroup].length
    if (lead[1]) { if (cmd[tagEnd] !== lead[1]) return out; tagEnd++ }
    if (tagEnd < cmd.length && !/[ \t\n;&|()<>]/.test(cmd[tagEnd])) return out
    const bodyStart = at + m[0].length
    const rel = heredocEndRx(m[tagGroup], m[2] === '-').exec(cmd.slice(bodyStart))
    if (!rel) { at += 2; continue }
    const end = bodyStart + rel.index + rel[0].length
    const r = [cmd.slice(at, end), m[1], m[tagGroup]]
    r.index = at
    out.push(r)
    at = end
  }
  return out
}
// The command with each heredoc's body and closing line taken out, its intro kept.
function heredocIntros(cmd, open = HEREDOC_OPEN) {
  let out = ''
  let last = 0
  for (const m of heredocMatches(cmd, open)) {
    out += cmd.slice(last, m.index) + m[1]
    last = m.index + m[0].length
  }
  return out + cmd.slice(last)
}
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z_0-9]*=/
// KWSPLIT924: shell reserved words that put the NEXT word in command position.
// Stripped only at the head of a segment, never used as separators -- see the
// full rationale at _CMD_POSITION_KEYWORDS in outgoing-copy-gate.py (the python
// twin); the shared send-invocation-cases.json binds the two copies.
const CMD_POSITION_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '{', '!'])
const SENDER_PROG = /^(sendmail|msmtp|swaks)$/i
// MAILGATEAPIB1027: mail / mailx / s-nail send when given an address, a subject, a cc/bcc/from/attach option or
// any operand (a recipient); with none of these (`mail`, `mail -f mbox`, `mail -u user`) they read mail.
// Mirrors _MAIL_PROG / _mail_prog_sends in hooks/outgoing-copy-gate.py.
const MAIL_PROG = /^(mail|mailx|s-nail)$/i
const MAIL_SEND_OPT = /^-[A-Za-z]*[sbcrtaAq]/
const CURL_SMTP = /^(?:smtps?:\/\/|--mail-(?:rcpt|from)(?:=|$))/i
// KNOWNLIMITS1127 (card 2104b499): mail clients that passed in plain form; see _mua_head_sends in the python twin
const MUA_PROG = /^(mutt|neomutt)$/i
// Revizor 5939 P1, 5972 P1 and M-a, Marveen 5982: no send ONLY for exactly `mutt -f <literal mailbox>`, with no pipe,
// `<`, xargs / exec / env / command word, parenthesis or brace anywhere in the command text; see _MUA_INPUT (python twin)
const MUA_INPUT = /[|<(){}'"`#]|\b(?:xargs|exec|env|command)\b/i // a quote too: the words come dequoted; # (Revizor 5994 J2)
const MUA_PLAIN = /^[^\s$`(){}[\]*?;&|<>\\'"]+$/
// Marveen 6012 (Revizor 5994 M1, M2): every mutt / neomutt word must be a whole `mutt -f <mailbox>` command at a command
// start; see _mua_first_word_ok in the python twin
const MUA_WORD = /(?:neo)?mutt/gi
const MUA_FIRST_TAIL = /^mutt[ \t]+-f[ \t]+(?!-)[^\s$`(){}[\]*?;&|<>\\'"#]+[ \t]*(?:$|;|\n|&&|\|\|)/
function muaFirstWordOk(texts) {
  for (const s of texts) {
    for (const m of s.matchAll(MUA_WORD)) {
      const before = s.slice(0, m.index).replace(/[ \t]+$/, '')
      if (!(before === '' || before.endsWith(';') || before.endsWith('\n') || before.endsWith('&&') || before.endsWith('||'))) return false
      if (!MUA_FIRST_TAIL.test(s.slice(m.index))) return false
    }
  }
  return true
}
const OSA_WORDS = /\bMail\b[\s\S]*\bsend\b|\bsend\b[\s\S]*\bMail\b/i
const OSA_BARE = /\bosascript\b(?=[\s\S]*\bMail\b)(?=[\s\S]*\bsend\b)/i // see _OSA_BARE
function muaHeadSends(prog, rest) {
  const p = prog.toLowerCase()
  if (MUA_PROG.test(p)) {
    // exactly `-f <literal mailbox>`; anything else, or a command text that could feed it, is a send
    if (rest.length !== 2 || rest[0] !== '-f' || !MUA_PLAIN.test(rest[1]) || rest[1].startsWith('-')) return true
    if (!muaFirstWordOk(lineCtx.texts)) return true // Marveen 6012: mutt must be the command's first word
    return lineCtx.texts.some((s) => MUA_INPUT.test(s))
  }
  if (p === 'himalaya') return rest.includes('send')
  if (p === 'gws' || p === 'gog') return rest.some((w) => w === 'send' || w === '+send')
  if (p === 'osascript') return [rest.join(' '), ...lineCtx.texts].some((s) => OSA_WORDS.test(s)) // Mail + send anywhere
  return false
}

function mailProgSends(rest) {
  let skip = false
  for (const t of rest) {
    if (skip) { skip = false; continue }
    if (t.includes('@')) return true
    if (t === '-f' || t === '-u') { skip = true; continue }
    if (t.startsWith('-')) {
      if (MAIL_SEND_OPT.test(t)) return true
      continue
    }
    return true
  }
  return false
}
const SENDPY = /^send\.py$/i
// SUBAGENTMAILGATE1016: a version-suffixed interpreter (python3.12, python3.13, and
// the free-threaded python3.13t) is the same python; the old /^python3?$/ let it
// through as "not an interpreter".
const PYTHON = /^python(3(\.\d+t?)?)?$/i
// F2CCB0BB R5 (maintainer decision): 'nodejs' is node-ish. The ordinary Bash
// analysis must recognize a nodejs-basename interpreter -- the bare `nodejs` on PATH,
// /usr/bin/nodejs, /usr/local/bin/nodejs, any absolute path -- so a script send run that
// way gets the script-send deny instead of passing ungated (measured R4 gap). This is the
// ORDINARY analysis only; the exception matcher's exact interpreter allowlist
// (NODE_INTERPRETERS, maintainer decision) is unchanged on purpose.
const NODEISH = /^(node|nodejs|tsx|ts-node|deno|bun|npx)$/i
const GRAPHMAIL = /^graph-mail(\.ts|\.js)?$/i
// REPOMAILSEND930: an install's own mail script (a name with mail/smtp in it) is a
// sender when its FIRST positional argument is `send`; `search`, `read`, a draft
// subcommand pass. Twin: _REPO_MAILPY in scripts/hooks/outgoing-copy-gate.py.
const REPO_MAILPY = /^[a-z0-9_-]*(mail|smtp)[a-z0-9_-]*\.(py|mjs|js|ts)$/i
const WRAPPER_SHELL = /^(sh|bash|zsh|dash)$/i
const CURLISH = /^(curl|wget|http)$/i
const RESEND_TARGET = /^(https?:\/\/)?([^/@\s]*\.)?api\.resend\.com(\/|$|\s)/i // EVALXARGSMAIL1126 (M3): a blank after the host, as in the python twin
// RESENDGETTWIN1010: port of the python twin's method verdict (RESENDGATE826,
// outgoing-copy-gate.py :: _curl_resend_verdict). Until now this copy was
// method-blind and denied a read-only GET /domains the python copy passed.
// Strict direction kept: the method must be RECOGNIZED (explicit -X/--request/
// --method, or an implicit POST from a body flag); an undecidable method
// (variable, truncated flag, config file) stays a send. httpie (`http`) takes
// its method positionally and its body as `key=value` items, none of which this
// flag scan reads, so it is undecidable too and stays a send in both twins.
const HTTPIE = /^(?:https?|xhs?)$/i // MAILCURLSEND1118: httpie's `https` and xh / xhs take the same shape
const CURL_BODY_OPTS = new Set([
  '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode',
  '--data-ascii', '-F', '--form', '--form-string', '--json',
  '-T', '--upload-file',
  // wget body flags
  '--post-data', '--post-file', '--body-data', '--body-file',
])
const SAFE_METHODS = new Set(['GET', 'HEAD'])
const ALPHA = /^\p{L}+$/u // python str.isalpha()

// 'read' | 'send' | 'unknown' -- the caller treats unknown as a send.
// MAILURLFILE1118: a method-override header turns a GET into the method it names on a server that honours it, so a
// non-safe method there is a send and a value that cannot be read is undecidable (see the python twin).
const METHOD_OVERRIDE = /^\s*x-(?:http-method(?:-override)?|method-override)\s*:\s*([\s\S]*)$/i

// the values of the client's header options: curl -H / --header in every short form, wget --header
function headerValues(prog, rest) {
  const out = []
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    const nxt = i + 1 < rest.length ? rest[i + 1] : null
    if (t === '--header') out.push(nxt)
    else if (t.startsWith('--header=')) out.push(t.slice('--header='.length))
    else if (prog.toLowerCase() === 'curl' && /^-[^-]/.test(t)) {
      let k = -1
      for (let j = 1; j < t.length; j++) if (URL_VALUE_SHORT.includes(t[j])) { k = j; break }
      if (k !== -1 && t[k] === 'H') out.push(t.slice(k + 1) || nxt)
    }
  }
  return out.filter((v) => v !== null)
}

function curlResendVerdict(prog, rest) {
  if (HTTPIE.test(prog)) return 'unknown'
  for (const v of headerValues(prog, rest)) { // MAILURLFILE1118
    const m = METHOD_OVERRIDE.exec(v)
    if (m) {
      if (!ALPHA.test(m[1].trim())) return 'unknown'
      if (!SAFE_METHODS.has(m[1].trim().toUpperCase())) return 'send'
    }
  }
  let method = null
  let hasBody = false
  let getForced = false
  const n = rest.length
  for (let i = 0; i < n; i++) {
    const t = rest[i]
    if (t === '-X' || t === '--request' || t === '--method') {
      if (i + 1 >= n || !ALPHA.test(rest[i + 1])) return 'unknown'
      method = rest[i + 1].toUpperCase()
      i++
      continue
    }
    if (t.startsWith('--request=') || t.startsWith('--method=')) {
      const m = t.split('=').slice(1).join('=')
      if (!ALPHA.test(m)) return 'unknown'
      method = m.toUpperCase()
      continue
    }
    if (t === '-G' || t === '--get') { getForced = true; continue }
    if (t === '-K' || t === '--config') return 'unknown' // a config file can carry a hidden method or body
    if (CURL_BODY_OPTS.has(t) ||
        [...CURL_BODY_OPTS].some((o) => o.startsWith('--') && t.startsWith(o + '='))) {
      hasBody = true
      continue
    }
    if (t.startsWith('-') && !t.startsWith('--') && t.length > 1) {
      // single-dash cluster (-sS, -sX POST, -sd '{}'): the letters are bundled
      const letters = t.slice(1)
      if (letters.includes('X')) {
        const after = letters.slice(letters.indexOf('X') + 1)
        if (after) {
          if (!ALPHA.test(after)) return 'unknown'
          method = after.toUpperCase()
        } else {
          if (i + 1 >= n || !ALPHA.test(rest[i + 1])) return 'unknown'
          method = rest[i + 1].toUpperCase()
          i++
        }
      } else if (letters.includes('d') || letters.includes('F') || letters.includes('T')) {
        hasBody = true
      } else if (letters.includes('G')) {
        getForced = true
      } else if (letters.includes('K')) {
        return 'unknown'
      }
    }
  }
  if (method !== null && !SAFE_METHODS.has(method)) return 'send'
  // implicit POST (the default of curl -d/-F/--json/-T), or a suspicious
  // "GET with a body" -- both are treated as a send
  if (hasBody && !getForced) return 'send'
  return 'read'
}
const CODE_SEND = /\bsmtplib\b|SMTP\s*\(|\bsendMail\s*\(|\bsendEmail\b|\bmail\.send\b/i
// Naive-shape exec heuristic (msg 14298): process-spawn AND a known mailer
// name together in one interpreter code string. Covers the accidental shapes;
// see the STATED LIMIT in the header for what it deliberately does not claim.
const CODE_EXECISH = /\bsubprocess\b|os\.system|\bpopen\b|child_process|\bexec[A-Za-z]*\s*\(|\bspawn[A-Za-z]*\s*\(/i
const CODE_SENDER_LIT = /sendmail|msmtp|swaks|send\.py/i
// Issue #1853 (stylnet): the support-mail sender LOADED AS A MODULE (`import send`,
// `from send import main`, runpy, __import__/import_module, a spec built from send.py).
// Case-sensitive on purpose; `send` must be the whole module name. Mirrors
// _CODE_SEND_MODULE in hooks/outgoing-copy-gate.py; send-invocation-cases.json binds them.
const CODE_SEND_MODULE = new RegExp(
  String.raw`\bimport\s+(?:[\w.]+\s*,\s*)*send\b(?![\w.])` +
  String.raw`|\bfrom\s+send\s+import\b` +
  String.raw`|\brunpy\b[^\n]*\bsend\b` +
  String.raw`|\b(?:__import__|import_module)\s*\(\s*['"]send['"]` +
  String.raw`|\bspec_from_file_location\b[^\n]*\bsend\.py\b` +
  // The same class on the Graph sender (export sendMail): renamed on import, or a string key.
  String.raw`|\bsendMail\s+as\b|\[\s*['"]sendMail['"]\s*\]`,
)
// MAILGATESCRIPT1027: a Microsoft Graph send endpoint (sendMail, or send/reply/replyAll/forward of a message)
// MAILGATESCRIPT1027 R1: a send needs the endpoint shape AND Graph evidence in the same text (an application
// route of the same shape is no send); `\/` is normalised to `/` first (JSON-escaped URLs).
const GRAPH_SEND = /\/(?:me|users\/[^\n]{1,120}?)\/(?:sendMail(?![A-Za-z0-9_-]|[^\x00-\x7f])|messages\/[^\n]{1,160}?\/(?:send|reply|replyAll|forward)(?![A-Za-z0-9_-]|[^\x00-\x7f]))/i
// MAILURLFILE1118: the Graph host of every cloud, the national clouds too; the source is at _GRAPH_HOSTS in the python twin
const GRAPH_HOSTS = String.raw`graph\.microsoft\.(?:com|us|de)|microsoftgraph\.chinacloudapi\.cn|graph\.svc\.sovcloud\.fr`
const GRAPH_EVIDENCE = new RegExp(GRAPH_HOSTS + String.raw`|microsoft-graph-client|msgraph|\.api\s*\(`, 'i')
const graphSends = (text) => {
  const t = text.replaceAll('\\/', '/')
  return GRAPH_SEND.test(t) && GRAPH_EVIDENCE.test(t)
}
// MAILGATEHTTPAPI1027: an HTTP mail API reached from a script (a Gmail REST send from urllib went past
// the main agent's approval gate). Each provider needs its own evidence AND a send shape in the same
// text, so a Gmail read or a text that only names the provider is no send. The evidence is a literal API
// host or a client call or package name, never the bare provider word: after the `\/` normalisation a
// gate's own regex source carries the shapes, and a gate file must not count as a sender. Mirrors
// _MAIL_API_RULES in hooks/outgoing-copy-gate.py; hooks/mail-api-send-cases.json binds the two twins.
const ACTION_END = String.raw`(?![A-Za-z0-9_-]|[^\x00-\x7f])`
const MAIL_API_RULES = [
  // Gmail: the REST host (also an assembled URL) or the client; the messages or drafts send call.
  [/gmail\.googleapis\.com|[/]gmail[/]v1[/]|\bbuild\s*\(\s*['"]gmail['"]|\bgoogle\.gmail\s*\(|['"]@googleapis\/gmail['"]/i,
    new RegExp(String.raw`\/(?:messages|drafts)\/send` + ACTION_END + String.raw`|\.(?:messages|drafts)\s*(?:\(\s*\))?\s*\.send\s*\(`, 'i')],
  // Resend: the emails endpoint on the API host (and its batch), or the SDK's emails.send( on a client
  // of any name (Samu 50950 A1: `const client = new Resend(k)`), the package being the evidence.
  [/api\.resend\.com|['"]resend['"]|\bimport\s+resend\b/i,
    new RegExp(String.raw`api\.resend\.com\/emails(?:\/batch)?` + ACTION_END + String.raw`|\.emails\.send\s*\(`, 'i')],
  // SendGrid: v3 mail send on the API host, or the mail client.
  [/api\.sendgrid\.com|['"]@sendgrid\/mail['"]|\bSendGridAPIClient\s*\(/i,
    new RegExp(String.raw`api\.sendgrid\.com\/v3\/mail\/send` + ACTION_END + String.raw`|['"]@sendgrid\/mail['"]|\bSendGridAPIClient\s*\(`, 'i')],
  // Mailgun: the API host with a v3 domain messages path (an assembled URL too), or the client's
  // messages.create( next to the package name. A bare "/messages" is no evidence: the dashboard's own
  // /api/messages is one.
  [/mailgun\.net|['"]mailgun(?:\.js)?['"]/i,
    new RegExp(String.raw`\/v3\/[^\n]{1,200}?\/messages(?:\.mime)?` + ACTION_END + String.raw`|\.messages\.create\s*\(`, 'i')],
  // Postmark: the email endpoints on the API host (single, batch, with a template), or the SDKs (MAILGATEAPIB1027):
  // the node client's sendEmail family, python postmarker's emails.send family.
  [/api\.postmarkapp\.com|['"]postmark['"]|\bpostmarker\b/i,
    new RegExp(String.raw`api\.postmarkapp\.com\/email(?:\/batch|\/withTemplate)?` + ACTION_END +
      String.raw`|\.sendEmail(?:Batch|WithTemplate|BatchWithTemplates)?\s*\(|\.emails\.send(?:_batch|_with_template)?\s*\(`, 'i')],
  // MAILCURLSEND1118: Amazon SES: the v2 outbound email endpoints or the v1 query action on a regional email host, or the
  // SDKs (the node client's send commands, boto3's send_email family on an ses / sesv2 client).
  [/email(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com|['"]@aws-sdk\/client-sesv2?['"]|\bclient\s*\(\s*['"]sesv2?['"]/i,
    new RegExp(String.raw`[/]v2[/]email[/]outbound-(?:bulk-)?emails` + ACTION_END + String.raw`|\bAction=Send(?:Raw|Templated|BulkTemplated)?Email\b` +
      String.raw`|\bSend(?:Raw|Templated|BulkTemplated|Bulk)?EmailCommand\b|\.send_(?:raw_|templated_|bulk_templated_|bulk_)?email\s*\(`)],
  // MAILCURLSEND1118: Mailjet: the send endpoint (v3 or v3.1) on the API host, or the clients' send call.
  [/api\.mailjet\.com|['"]node-mailjet['"]|\bmailjet_rest\b/i,
    new RegExp(String.raw`api\.mailjet\.com[/]v3(?:\.1)?[/]send` + ACTION_END + String.raw`|\.post\s*\(\s*['"]send['"]|\.send\.create\s*\(`, 'i')],
  // MAILCURLSEND1118: Brevo (ex Sendinblue): the transactional email endpoint, or the clients' sendTransacEmail call.
  [/api\.(?:brevo|sendinblue)\.com|['"]@getbrevo\/brevo['"]|['"]sib-api-v3-sdk['"]|\bsib_api_v3_sdk\b|\bbrevo_python\b/i,
    new RegExp(String.raw`api\.(?:brevo|sendinblue)\.com[/]v3[/]smtp[/]email` + ACTION_END + String.raw`|\.(?:sendTransacEmail|send_transac_email)\s*\(`, 'i')],
]
const mailApiSends = (text) => {
  const t = text.replaceAll('\\/', '/')
  return MAIL_API_RULES.some(([evidence, send]) => evidence.test(t) && send.test(t))
}
// A Microsoft Graph send or an HTTP mail API send in a code string or a script file.
const webMailSends = (text) => graphSends(text) || mailApiSends(text)
// MAILGATEHEREDOCFP1027: a send marker that only sits in DATA is no send. The interpreter's code is read with its
// prose blanked: a string literal whose text holds whitespace and every comment become spaces (length and line
// breaks kept); a literal without whitespace (a URL, a package name, a 'sendmail' argv item) stays, and so do the
// interpolations of a template literal or an f-string. An unterminated literal is left raw to the end of where the
// scan stopped. Mirrors _mask_prose_literals in hooks/outgoing-copy-gate.py (see the rationale there);
// hooks/prose-literal-cases.json binds the two.
const PY_STR_PREFIX = /^(?:rb|br|fr|rf|r|b|u|f)$/i
const isAlpha = (ch) => /^\p{L}$/u.test(ch)
const isWordish = (ch) => /^[\p{L}\p{N}_]$/u.test(ch)
const blankText = (s) => Array.from(s, (ch) => (ch === '\n' ? '\n' : ' ')).join('')
export function maskProseLiterals(text, lang) {
  if (lang !== 'py' && lang !== 'js') return text
  const chars = Array.from(text)
  const n = chars.length
  const at = (k, s) => { for (let q = 0; q < s.length; q++) if (chars[k + q] !== s[q]) return false; return true }
  const slice = (a, b) => chars.slice(a, b).join('')
  // ASCII whitespace only, the same set in both twins (str.isspace and \s differ outside ASCII).
  const isSpace = (ch) => ' \t\n\r\f\v'.includes(ch)
  const out = []
  let i = 0
  while (i < n) {
    const c = chars[i]
    if ((lang === 'py' && c === '#') || (lang === 'js' && at(i, '//'))) {
      let j = chars.indexOf('\n', i)
      if (j === -1) j = n
      out.push(blankText(slice(i, j)))
      i = j
      continue
    }
    if (lang === 'js' && at(i, '/*')) {
      let j = -1
      for (let k = i + 2; k < n - 1; k++) if (chars[k] === '*' && chars[k + 1] === '/') { j = k; break }
      if (j === -1) { out.push(slice(i, n)); break }
      out.push(blankText(slice(i, j + 2)))
      i = j + 2
      continue
    }
    if (c === "'" || c === '"' || (lang === 'js' && c === '`')) {
      let prefix = ''
      if (lang === 'py') {
        let k = i
        while (k > 0 && isAlpha(chars[k - 1]) && i - k < 2) k--
        if (k < i && PY_STR_PREFIX.test(slice(k, i)) && (k === 0 || !isWordish(chars[k - 1]))) prefix = slice(k, i).toLowerCase()
      }
      const triple = lang === 'py' && at(i, c + c + c)
      const quote = triple ? c + c + c : c
      const interp = (lang === 'js' && c === '`') || prefix.includes('f')
      const multiline = triple || (lang === 'js' && c === '`')
      let j = i + quote.length
      const parts = []
      let buf = ''
      let closed = false
      while (j < n) {
        const ch = chars[j]
        if (ch === '\\' && j + 1 < n) { buf += ch + chars[j + 1]; j += 2; continue }
        if (at(j, quote)) { closed = true; break }
        if (ch === '\n' && !multiline) break
        if (interp && ((lang === 'js' && at(j, '${')) || (lang === 'py' && ch === '{' && !at(j, '{{')))) {
          const start = j + (lang === 'js' ? 2 : 1)
          let depth = 1
          let k = start
          while (k < n && depth) {
            if (chars[k] === '{') depth++
            else if (chars[k] === '}') depth--
            k++
          }
          if (depth) break
          parts.push([false, buf])
          buf = ''
          parts.push([true, slice(j, k)])
          j = k
          continue
        }
        if (interp && lang === 'py' && at(j, '{{')) { buf += '{{'; j += 2; continue }
        buf += ch
        j++
      }
      if (!closed) {
        // Raw up to where the scan stopped: its text is not read again as code (a `//` in it is no comment).
        out.push(slice(i, j))
        i = j
        continue
      }
      parts.push([false, buf])
      const prose = parts.some(([code, s]) => !code && Array.from(s).some(isSpace))
      out.push(quote)
      for (const [code, s] of parts) out.push(code || !prose ? s : blankText(s))
      out.push(quote)
      i = j + quote.length
      continue
    }
    out.push(c)
    i++
  }
  return out.join('')
}
// The masking language of an interpreter: python, a JS runtime, else none.
const langOf = (prog) => (PYTHON.test(basename(prog)) ? 'py' : NODEISH.test(basename(prog)) ? 'js' : null)
const codeStringSends = (code, lang = null) => {
  const masked = maskProseLiterals(code, lang)
  return CODE_SEND.test(masked) || CODE_SEND_MODULE.test(masked) || webMailSends(masked) ||
    (CODE_EXECISH.test(masked) && CODE_SENDER_LIT.test(code))
}

// Unquoted newline / backtick / `$(` become segment separators; quoted text is
// untouched (it is content). Tracks quote state by hand -- no shell involved.
export function maskSubshellMarkers(cmd) {
  let out = ''
  let q = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) { out += cmd[i] + cmd[i + 1]; i++; continue }
      if (ch === q) q = null
      out += ch
      continue
    }
    if (ch === "'" || ch === '"') { q = ch; out += ch; continue }
    if (ch === '\\' && i + 1 < cmd.length) { out += cmd[i] + cmd[i + 1]; i++; continue }
    if (ch === '\n' || ch === '`') { out += ';'; continue }
    if (ch === '$' && cmd[i + 1] === '(') { out += ';'; i++; continue }
    out += ch
  }
  return out
}

// Quote-aware tokenizer -> [[token, ...], ...] per segment. Throws on an
// unbalanced quote (the caller falls back to the legacy content patterns).
const PROC_SUBST_OPENERS = ['<', '>', '=']
const PROC_SUBST_WORD = '$__SUBST__' // the undecidable word flattenSubstitutions writes for a substitution

export function segmentsTokens(cmd) {
  const s = maskSubshellMarkers(heredocIntros(cmd))
  const segments = []
  let cur = []
  let tok = ''
  let hasTok = false
  let q = null
  const pushTok = () => { if (hasTok) { cur.push(tok); tok = ''; hasTok = false } }
  const pushSeg = () => { pushTok(); if (cur.length) { segments.push(cur); cur = [] } }
  // ISSUE3049 (twin of _segments_tokens): a process substitution is ONE WORD of the command around it. Its command is
  // a segment of its own, and the outer command goes on after its `)` with the undecidable word in its place. Each
  // entry: [the outer segment so far, the open plain ( inside].
  const procs = []
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < s.length) { tok += s[++i]; continue }
      if (ch === q) { q = null; continue }
      tok += ch
      continue
    }
    if (ch === "'" || ch === '"') { q = ch; hasTok = true; continue }
    if (ch === '\\' && i + 1 < s.length) { tok += s[++i]; hasTok = true; continue }
    if (ch === ' ' || ch === '\t') { pushTok(); continue }
    if (ch === '(') {
      pushTok()
      if (cur.length && PROC_SUBST_OPENERS.includes(cur[cur.length - 1])) {
        procs.push([cur.slice(0, -1).concat([PROC_SUBST_WORD]), 0])
        cur = []
        continue
      }
      if (procs.length) procs[procs.length - 1][1]++
    } else if (ch === ')' && procs.length) {
      if (procs[procs.length - 1][1] === 0) {
        pushSeg()
        cur = procs.pop()[0]
        continue
      }
      procs[procs.length - 1][1]--
    }
    if ('|&;()'.includes(ch)) { pushSeg(); continue }
    tok += ch
    hasTok = true
  }
  if (q) throw new Error('unbalanced quote')
  pushSeg()
  // an unclosed substitution: its outer command is still judged, as a segment of its own
  for (const [outer] of procs.reverse()) if (outer.length) segments.push(outer)
  return segments
}

const basename = (t) => t.split('/').pop()

// SENDWRAP924: a wrapper in front of the sender is stepped over WITH its own
// flags -- see the full rationale at _WRAPPERS in outgoing-copy-gate.py (the
// python twin). An unknown long flag without `=` is read both ways, so it errs
// toward auditing. send-invocation-cases.json binds the two copies.
const WRAPPERS = new Map([
  ['time', ['fo', ['format', 'output'], 0]],
  ['sudo', ['ughpCUrtDRT', ['user', 'group', 'host', 'prompt', 'close-from', 'other-user',
    'role', 'type', 'chdir', 'chroot', 'command-timeout'], 0]],
  // ENVOPTHEAD1104: env is read by envHeads (a structural parser); the entry keeps env a wrapper for the depth bound
  ['env', ['uCSPaLU', ['unset', 'chdir', 'split-string', 'argv0'], 0]],
  ['nohup', ['', [], 0]],
  ['nice', ['n', ['adjustment'], 0]],
  ['exec', ['a', [], 0]],
  ['command', ['', [], 0]],
  ['xargs', ['ILJnPsdEa', ['arg-file', 'delimiter', 'eof', 'max-lines', 'max-args',
    'max-procs', 'max-chars', 'process-slot-var'], 0]],
  ['timeout', ['sk', ['signal', 'kill-after'], 1]],
  ['setsid', ['', [], 0]],
  // ENVOPTHEAD1104 (Bence 69481): launchers whose value options were read as the program (see the python twin)
  ['stdbuf', ['ioe', ['input', 'output', 'error'], 0]],
  ['ionice', ['cnpPu', ['class', 'classdata', 'pid', 'pgid', 'uid'], 0]],
  ['chrt', ['TPD', ['sched-runtime', 'sched-period', 'sched-deadline'], 1]],
  ['caffeinate', ['tw', [], 0]],
])
// JSCDSEND1104 (Bence 69588, Samu 69591): the homebrew g-prefixed GNU launchers read as their pair (see the python twin)
const G_PREFIXED = ['env', 'timeout', 'nohup', 'nice', 'stdbuf']
for (const n of G_PREFIXED) WRAPPERS.set('g' + n, WRAPPERS.get(n))
const HEAD_DEPTH = 8

// MAILGATEUV1020: a project launcher's `run` subcommand in front of the sender --
// see the full rationale at _LAUNCHERS in outgoing-copy-gate.py (the python twin).
// name -> [subcommand, short flags taking a value, long flags taking a value,
// module flags, flag lists measured as complete].
const UV_RUN_LONG_VAL = ['extra', 'no-extra', 'group', 'no-group', 'only-group', 'env-file', 'with',
  'with-editable', 'with-requirements', 'package', 'python-platform', 'index', 'default-index',
  'index-url', 'extra-index-url', 'find-links', 'index-strategy', 'keyring-provider',
  'upgrade-package', 'resolution', 'prerelease', 'fork-strategy', 'exclude-newer',
  'exclude-newer-package', 'no-sources-package', 'reinstall-package', 'link-mode',
  'config-setting', 'config-settings-package', 'no-build-isolation-package', 'no-build-package',
  'no-binary-package', 'cache-dir', 'refresh-package', 'python', 'color', 'allow-insecure-host',
  'directory', 'project', 'config-file']
const LAUNCHERS = new Map([
  ['uv', ['run', 'wifPCp', UV_RUN_LONG_VAL, ['-m', '--module'], true]],
  ['pipx', ['run', '', ['index-url', 'pip-args', 'python', 'spec', 'with'], [], true]],
  ...['poetry', 'pdm', 'hatch', 'pipenv', 'rye', 'conda', 'mamba', 'micromamba']
    .map((n) => [n, ['run', '', [], [], false]]),
])

function launcherHeads(toks, spec, d) {
  const [sub, shortVal, longVal, moduleFlags, complete] = spec
  // The subcommand may follow the launcher's global options (`uv --directory d run`):
  // every word before it is an option or the value right after one.
  let j = -1
  for (let x = 1; x < toks.length; x++) {
    if (toks[x] === sub) { j = x; break }
    if (!toks[x].startsWith('-') && !(x > 1 && toks[x - 1].startsWith('-'))) break
  }
  if (j < 0) return [toks]
  const heads = []
  if (!complete) {
    // An unmeasured launcher's options are unknown, so every word in its option
    // run that could be the program is judged as the program: the word after an
    // option may be that option's value, or the command (Dani's #2086 review:
    // `conda run --no-capture-output -n base python send.py` mixes a flag and a
    // value option, which no single reading of all options fits).
    for (let x = j + 1; x < toks.length; x++) {
      if (toks[x] === '--') { heads.push(toks.slice(x + 1)); break }
      if (toks[x].startsWith('-') && toks[x].length > 1) continue
      heads.push(toks.slice(x))
      if (!(x > j + 1 && toks[x - 1].startsWith('-') && toks[x - 1].length > 1)) break
    }
    if (!heads.length) heads.push([])
    return heads.flatMap((h) => commandHeads(h, d + 1))
  }
  let i = j + 1
  let head = null
  while (i < toks.length) {
    const t = toks[i]
    if (t === '--') { i++; break }
    if (moduleFlags.includes(t)) { head = ['python3', '-m', ...toks.slice(i + 1)]; break }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      if (eq > 0 && moduleFlags.includes(t.slice(0, eq))) { head = ['python3', '-m', t.slice(eq + 1), ...toks.slice(i + 1)]; break }
      i += eq < 0 && longVal.includes(t.slice(2)) ? 2 : 1
      continue
    }
    if (t.startsWith('-') && t.length > 1) {
      let k = -1
      for (let x = 1; x < t.length; x++) if (shortVal.includes(t[x])) { k = x; break }
      i += k === t.length - 1 ? 2 : 1
      continue
    }
    break
  }
  heads.push(head ?? toks.slice(i))
  return heads.flatMap((h) => commandHeads(h, d + 1))
}

// ENVOPTHEAD1104: `env -S STRING` splits STRING into words and runs them (the words after it appended), so the
// real command is inside the value; see the python twin. A value that does not split counts as a send (null).
function envSplitHeads(value, rest, d) {
  let segs
  try { segs = segmentsTokens(value) } catch { return [null] }
  if (!segs || !segs.length) segs = [[]]
  segs[segs.length - 1] = [...segs[segs.length - 1], ...rest]
  // Bence 69552: GNU env parses the options at the START of the split words too; the first segment goes back
  // through env's own option parser (see the python twin)
  return segs.flatMap((s, k) => commandHeads(k === 0 ? ['env', ...s] : s, d + 1))
}

// Samu 69521: env's options read STRUCTURALLY (see the python twin): the known no-value ones are stepped over, a
// known value option takes its value (exact or a unique long prefix), anything else is undecidable (null: a send).
const ENV_SHORT_NOVALUE = 'i0v'
const ENV_LONG_NOVALUE = ['ignore-environment', 'null', 'debug', 'list-signal-handling', 'help', 'version', 'block-signal',
  'default-signal', 'ignore-signal']
const ENV_SHORT_VALUE = 'uCSPaLU'
const ENV_LONG_VALUE = ['unset', 'chdir', 'split-string', 'argv0']
function envHeads(toks, d) {
  let i = 1
  while (i < toks.length) {
    const t = toks[i]
    if (ENV_ASSIGN.test(t)) { while (i < toks.length && ENV_ASSIGN.test(toks[i])) i++; break } // NAME=VALUE ends the options
    if (t === '--') { i++; break }
    if (t === '-') { i++; continue } // the old spelling of -i
    if (t.startsWith('--')) {
      const name = envLongName(t)
      if (name === 'split-string') {
        const eq = t.indexOf('=')
        return eq >= 0 ? envSplitHeads(t.slice(eq + 1), toks.slice(i + 1), d) : envSplitHeads(toks[i + 1] ?? '', toks.slice(i + 2), d)
      }
      if (ENV_LONG_VALUE.includes(name)) { i += t.includes('=') ? 1 : 2; continue }
      if (ENV_LONG_NOVALUE.includes(name)) { i++; continue }
      return [null]
    }
    if (t.startsWith('-')) {
      let step = 1
      for (let x = 1; x < t.length; x++) {
        const ch = t[x]
        if (ENV_SHORT_NOVALUE.includes(ch)) continue
        if (ENV_SHORT_VALUE.includes(ch)) {
          const joined = x < t.length - 1
          if (ch === 'S') return joined ? envSplitHeads(t.slice(x + 1), toks.slice(i + 1), d) : envSplitHeads(toks[i + 1] ?? '', toks.slice(i + 2), d)
          step = joined ? 1 : 2
          break
        }
        return [null]
      }
      i += step
      continue
    }
    break
  }
  return commandHeads(toks.slice(i), d + 1)
}

function commandHeads(toksIn, d = 0) {
  let toks = toksIn
  while (toks.length && (ENV_ASSIGN.test(toks[0]) || CMD_POSITION_KEYWORDS.has(toks[0]))) toks = toks.slice(1)
  if (!toks.length) return [toks]
  const w = basename(toks[0])
  // Still a wrapper at the depth bound: counts as a send (null), see the python twin.
  if (d >= HEAD_DEPTH) return (WRAPPERS.has(w) || LAUNCHERS.has(w) || w === 'function' || w === 'coproc') ? [null] : [toks]
  if (w === 'function') return commandHeads(toks.slice(2), d + 1)
  if (w === 'coproc') return [...commandHeads(toks.slice(1), d + 1), ...commandHeads(toks.slice(2), d + 1)]
  if (w === 'env' || w === 'genv') return envHeads(toks, d)
  const launcher = LAUNCHERS.get(w)
  if (launcher) return launcherHeads(toks, launcher, d)
  const spec = WRAPPERS.get(w)
  if (!spec) return [toks]
  const [shortVal, longVal, positionals] = spec
  let i = 1
  const starts = []
  while (i < toks.length) {
    const t = toks[i]
    if (t === '--') { i++; break }
    if (t.startsWith('--')) {
      if (!t.includes('=') && longVal.includes(t.slice(2))) { i += 2; continue }
      if (!t.includes('=')) starts.push(i + 2)
      i++
      continue
    }
    if (t.startsWith('-') && t.length > 1) {
      if (w === 'command' && (t.includes('v') || t.includes('V'))) return []
      let k = -1
      for (let j = 1; j < t.length; j++) if (shortVal.includes(t[j])) { k = j; break }
      i += k === t.length - 1 ? 2 : 1
      continue
    }
    break
  }
  starts.unshift(i)
  const heads = starts.flatMap((s) => commandHeads(toks.slice(s + positionals), d + 1))
  return w === 'xargs' ? xargsHeads(toks, heads) : heads // EVALXARGSMAIL1126
}

// EVALXARGSMAIL1126: xargs appends the words it reads to an HTTP client template (or puts them where its replace string
// stands): that word stands in as one undecidable word, see _xargs_heads in the python twin
const XARGS_ARG = '$XARGS_ARG'
const XARGS_VALUE_SHORT = 'adELnPsRS' // xargs short options that take a separate value (I / J handled below)
const XARGS_VALUE_LONG = ['arg-file', 'delimiter', 'max-lines', 'max-args', 'max-procs', 'max-chars', 'process-slot-var']
function xargsReplaceString(toks) {
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]
    if (t === '--') break
    if ((t === '-I' || t === '-J') && i + 1 < toks.length) return toks[i + 1]
    if ((t.startsWith('-I') || t.startsWith('-J')) && t.length > 2) return t.slice(2)
    if (t === '-i' || t === '--replace') return '{}'
    if (t.startsWith('-i') && t.length > 2) return t.slice(2)
    if (t.startsWith('--replace=')) return t.slice('--replace='.length) || '{}'
    if (!t.startsWith('-')) break
    if ((t.length === 2 && XARGS_VALUE_SHORT.includes(t[1])) || XARGS_VALUE_LONG.includes(t.slice(2))) i++ // its value
  }
  return null
}

// EVALXARGSMAIL1126: past the depth bound of 3 an eval line or a shell -c program counts as a send when its text carries
// a send marker (_deeper_sends / _DEPTH_SEND_MARK in the python twin)
let depthSendMark = null // built on first use: MAIL_MARKER is defined further down
function depthMark() {
  depthSendMark ??= new RegExp(MAIL_MARKER.source + String.raw`|\bsend\.py\b|\bsendmail\b|\bmsmtp\b|\bswaks\b|\bsmtplib\b|\bsmtps?:\/\/`, 'i')
  return depthSendMark
}
function deeperSends(text, depth) {
  if (depth < 3) return isSendInvocation(text, depth + 1)
  return depthMark().test(text)
}
// the template as written, plus (HTTP client) the added word at the end, plus (a replace string) every template with it
// replaced: these only ADD heads (_xargs_heads in the python twin)
function xargsHeads(toks, heads) {
  const repl = xargsReplaceString(toks)
  const out = []
  for (const h of heads) {
    out.push(h)
    if (!h || !h.length) continue
    if (HTTP_CLIENT.test(basename(h[0]))) out.push([...h, XARGS_ARG])
    if (repl) {
      const hr = [h[0], ...h.slice(1).map((w) => w.split(repl).join(XARGS_ARG))]
      if (hr.some((w, i) => w !== h[i])) out.push(hr)
    }
  }
  return out
}

// SUBAGENTMAILGATE1016 (measured on the sub-agent gate, 2026-10-16): the
// support-mail sender was recognised only as `python3 <path>/send.py --to ...`,
// that is, with the script as the FIRST argument and the exact `--to` flag. Six
// spellings ran the same sender past this gate: an interpreter option first
// (`python3 -u`, `python3 -X utf8`), a version-suffixed interpreter, a glob or a
// variable as the script path (`s?nd.py`, `$P`), and the program read from
// stdin (`python3 - --to ... < send.py`). argparse also takes `--t` for `--to`.
// The boundary, fail-closed where the command cannot be read statically:
//   - the script operand is found past the interpreter's own options (a
//     separate argument for -X / -W / --check-hash-based-pycs);
//   - a recipient flag is `--to` or any argparse abbreviation of it (`--t`),
//     with or without `=value` (the sender's --to is required, so every
//     delivering call carries one of these);
//   - send.py by basename + a recipient flag: a send (as before, now from any
//     operand position, interpreter spelling and flag spelling);
//   - a script operand that cannot be resolved statically (glob or brace
//     characters, or a `$` expansion) + a recipient flag: a send, because what
//     runs is undecidable here (until MAILGATEVARARGS1020 also "or another `$`
//     token", see below);
//   - a program read from stdin (`-`, or no script operand and a `<` redirect)
//     + a recipient flag: a send (a heredoc-fed program is judged by its body,
//     heredocProgramSends, as before).
// Anything else stays allowed: `python3 -u other.py`, `python3 -c "print(1)"`,
// `for f in *.py; do python3 $f; done`, `python3 x.py --to-date ...`,
// `python3 "$DIR/gen.py" "$OUT"`.
// Mirrors _python_head_sends in hooks/outgoing-copy-gate.py; the shared
// send-invocation-cases.json binds the two.
//
// MAILGATEVARARGS1020 (measured on a production install, 2026-10-19): the
// "or another `$` token" half denied ordinary scripted work. In one day 26
// sub-agent Bash calls, across four agents, were denied as mail sends; none
// of them was one (no recipient flag, no sender, no mail program). Each was a
// script run from a variable path with a variable argument:
// `python3 "$SP/gen.py" "$SP/out.json"`, `python3 "$L" /dev/null "$SP/o.txt"`,
// `python3 $A/check.py $S/x.json && python3 $A/stamp.py --note-file "$A/n.json"`.
// The agents lost turns on rewrites and workarounds. The extra `$` rule also
// guarded nothing the rest of the gate guards: a literal sender path with a
// variable argument (`python3 scripts/support-mail/send.py $ARGS`) has always
// passed, because a recipient flag inside a variable is not visible statically
// on ANY branch. So this branch now asks what the send.py and the stdin
// branches ask: is there a recipient flag. A variable path WITH one
// (`python3 $P --to ...`) is still a send; `python3 $SENDER $ARGS` passes,
// pinned as a documented limit in send-invocation-cases.json.
const RECIPIENT_FLAG = /^--to?(=|$)/
const UNDECIDABLE_PATH = /[*?[{$]/

// FLEETTOFLAG1025 v4 (Merlin 34827; the python twin: _FLEET_EXEMPT_BLOCK / _known_agents / _fleet_to_exempt): no tokenizer reading
// of the recipient value any more. On an UNDECIDABLE program or script the recipient flag is a send, EXCEPT when every --to / --to=
// value is a KNOWN agent name (the install's agents/ directories and its MAIN_AGENT_ID) AND the WHOLE command line has no `@`, no `~`
// word other than a `~/` path and no --cc / --bcc. Every other shape is a send (fail-closed).
const FLEET_EXEMPT_BLOCK = /@|(?:^|[\s='"(])~(?!\/)|--b?cc\b/
const FLEET_TOKEN_BLOCK = /^(?:--(?:cc?|bc{0,2})(?:=|$)|~(?!\/))/ // on the DEQUOTED words: `--c""c`, `--\cc` are `--cc` to the program;
// (v4.1, Merlin 34962) an argparse abbreviation (--c, --b, --bc) is --cc / --bcc to a default-argparse script: a send
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]*$/
let knownAgentsOverride = null // the shared conformance list sets it (send-invocation-cases.json known_agents); null = the install
let lineExemptOk = false // set per top-level isSendInvocation call from the WHOLE command line
export function setKnownAgentsOverride(list) { knownAgentsOverride = list == null ? null : new Set(list) }
const tok = (t) => t.replace(/^\n+|\n+$/g, '')
const recipientFlag = (t) => RECIPIENT_FLAG.test(tok(t))
// the agent names of THIS install: <root>/agents/* directories and MAIN_AGENT_ID in <root>/.env (root = one level above this
// file). Any read error = an empty set, i.e. no exception (fail-closed).
function knownAgents() {
  if (knownAgentsOverride !== null) return knownAgentsOverride
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const names = new Set()
  try {
    const d = join(root, 'agents')
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && AGENT_NAME.test(e.name)) names.add(e.name)
  } catch { /* no agents/ directory: only the main agent can be known */ }
  try {
    const m = readFileSync(join(root, '.env'), 'utf-8').match(/^\s*MAIN_AGENT_ID\s*=\s*['"]?([^'"\s#]+)/m)
    if (m && AGENT_NAME.test(m[1])) names.add(m[1])
  } catch { /* no .env: the main agent is not known (fail-closed) */ }
  return names
}
// FLEETTOFLAG1025 v4 (Codex 0dd77c650df7): no address marker in the line -- neither in the raw text nor in any DEQUOTED word of any
// segment, the substitution-flattened form included. An unparseable line is not clean (fail-closed).
function lineClean(cmd) {
  if (FLEET_EXEMPT_BLOCK.test(cmd)) return false
  let words
  try {
    words = [cmd, flattenSubstitutions(cmd)].flatMap((c) => segmentsTokens(c).flat())
  } catch { return false }
  return !words.some((w) => w.includes('@') || FLEET_TOKEN_BLOCK.test(tok(w)))
}
// true (not a letter) only if the whole line passed the address check and every --to / --t value -- the very next token, or the
// part after `=` -- is a known agent name. A missing or empty value is not a name.
function fleetToExempt(rest) {
  if (!lineExemptOk) return false
  const vals = []
  for (let i = 0; i < rest.length; i++) {
    const t = tok(rest[i])
    if (t === '--to' || t === '--t') vals.push(i + 1 < rest.length ? tok(rest[i + 1]) : '')
    else if (t.startsWith('--to=') || t.startsWith('--t=')) vals.push(t.slice(t.indexOf('=') + 1))
  }
  if (!vals.length) return false
  const known = knownAgents()
  return vals.every((v) => known.has(v))
}
// an undecidable program / script with a recipient flag is a send unless the fleet-agent exception holds
const undecidableRecipientSends = (rest) => rest.some((t) => recipientFlag(t)) && !fleetToExempt(rest)
// EMAILGATEOPT1207: CPython's own command line (`python3 --help`): the letters that take no value, the ones that take
// one (in the same word or the next: -W, -X), and -c / -m, which end the options and may close a cluster (`-Ic CODE`,
// `-um MOD`). Before, a cluster that ended in a value letter (`-uX utf8`, `-uW ignore`) left its value as the script,
// and `-Ic CODE` was not read as code. A letter or long option outside these cannot be read: undecidable (a send).
// -W's category and -X presite name a module python imports at start: they are judged like `-m MOD`.
const PY_NOVALUE_LETTERS = new Set('bBdEhiIOPqRsSuvVx?'.split(''))
const PY_VALUE_LETTERS = new Set(['W', 'X'])
const PY_LONG_NOVALUE = new Set(['--help', '--version', '--help-env', '--help-xoptions', '--help-all'])
const PY_LONG_VALUE = new Set(['--check-hash-based-pycs'])
function pyOptionImports(letter, val) {
  if (letter === 'W') {
    const category = val.split(':')[2] ?? ''
    const dot = category.lastIndexOf('.')
    return dot > 0 ? [category.slice(0, dot)] : []
  }
  const m = /^presite=(.+)$/.exec(val)
  return m ? [m[1]] : []
}
export function pythonArgs(rest) {
  const out = { script: null, stdin: false, stdinRedirect: false, code: null, module: null, imports: [], undecidable: false }
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    if (t.startsWith('<')) { out.stdinRedirect = true; if (t === '<') i++; continue }
    if (/^\d*>/.test(t)) { if (/^\d*>>?$/.test(t)) i++; continue }
    if (t === '--') { out.script = rest[i + 1] ?? null; return out }
    if (t === '-') { out.stdin = true; return out }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      const name = eq > 0 ? t.slice(0, eq) : t
      if (PY_LONG_NOVALUE.has(name) && eq < 0) continue
      if (PY_LONG_VALUE.has(name)) { if (eq < 0) i++; continue }
      out.undecidable = true
      return out
    }
    if (t.startsWith('-') && t.length > 1) {
      for (let x = 1; x < t.length; x++) {
        const ch = t[x]
        if (PY_NOVALUE_LETTERS.has(ch)) continue
        if (ch === 'c' || ch === 'm' || PY_VALUE_LETTERS.has(ch)) {
          let val
          if (x < t.length - 1) val = t.slice(x + 1)
          else { val = rest[i + 1] ?? null; i++ }
          if (ch === 'c') { out.code = val; return out }
          if (ch === 'm') { out.module = val; return out }
          if (val !== null) out.imports.push(...pyOptionImports(ch, val))
          break
        }
        out.undecidable = true
        return out
      }
      continue
    }
    out.script = t
    return out
  }
  return out
}
function pythonScriptOperand(rest) {
  const { script, stdin, stdinRedirect } = pythonArgs(rest)
  return { script, stdin, stdinRedirect }
}
// A command or process substitution as a word of the command (`$(...)`, a
// backtick pair, `<(...)`, `>(...)`), with the substitution replaced by one
// placeholder word that carries a `$`. maskSubshellMarkers splits these into
// their own segments, which is right for judging the INNER command, but it
// leaves the outer one without the word: `python3 $(echo .../send.py) --to x`
// became `python3` and `--to x`. Judged on this form as well, the word is an
// undecidable script path (or interpreter) like a variable. Quoted text is left
// alone: a quoted `"$(...)"` already reaches the tokenizer as a `$` word.
export function flattenSubstitutions(cmd) {
  let out = ''
  let q = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) { out += ch + cmd[++i]; continue }
      if (ch === q) q = null
      out += ch
      continue
    }
    if (ch === "'" || ch === '"') { q = ch; out += ch; continue }
    if (ch === '\\' && i + 1 < cmd.length) { out += ch + cmd[++i]; continue }
    const opens = (ch === '$' || ch === '<' || ch === '>') && cmd[i + 1] === '('
    if (opens || ch === '`') {
      let depth = 1
      let j = i + (opens ? 2 : 1)
      let iq = null
      for (; j < cmd.length && depth > 0; j++) {
        const c = cmd[j]
        if (iq) { if (c === iq) iq = null; continue }
        if (c === "'" || c === '"') { iq = c; continue }
        if (ch === '`') { if (c === '`') depth = 0; continue }
        if (c === '(') depth++
        else if (c === ')') depth--
      }
      out += ' $__SUBST__ '
      i = j - 1
      continue
    }
    out += ch
  }
  return out
}

function pythonHeadSends(rest) {
  const recipient = rest.some((t) => recipientFlag(t))
  const { script, stdin, stdinRedirect } = pythonScriptOperand(rest)
  if (script !== null && SENDPY.test(basename(script))) return recipient
  if (script !== null && UNDECIDABLE_PATH.test(script)) return undecidableRecipientSends(rest) // MAILGATEVARARGS1020, FLEETTOFLAG1025 v4
  if (stdin || (script === null && stdinRedirect)) return recipient
  return false
}

function segmentIsSend(toksIn, depth) {
  return commandHeads(toksIn).some((h) => headIsSend(h, depth))
}

// Revizor 5972 I07: a redirection word before the program; see _strip_lead_redirects in the python twin
const LEAD_REDIR_OP = /^\d*(?:<<<|<<-?|<>|<&|>&|&>>?|>>|>\||[<>])$/
const LEAD_REDIR_ATTACHED = /^\d*(?:<<<|<<-?|<>|<&|>&|&>>?|>>|>\||[<>])\S/
function stripLeadRedirects(toks) {
  let i = 0
  while (i < toks.length) {
    if (LEAD_REDIR_OP.test(toks[i])) i += 2
    else if (LEAD_REDIR_ATTACHED.test(toks[i])) i += 1
    else break
  }
  return toks.slice(i)
}

function headIsSend(toks, depth) {
  if (toks === null) return true // the depth bound was hit on a wrapper: audit it
  if (!toks.length) return false
  const lead = stripLeadRedirects(toks) // Revizor 5972 I07: an added reading; the original one below still decides too
  if (lead.length < toks.length && headIsSend(lead, depth)) return true
  const prog = basename(toks[0])
  const rest = toks.slice(1)
  if (SENDER_PROG.test(prog)) return true
  if (MAIL_PROG.test(prog) && mailProgSends(rest)) return true
  if (muaHeadSends(prog, rest)) return true // KNOWNLIMITS1127
  // MAILGATEAPIB1027: curl speaks SMTP too (an smtp:// or smtps:// URL, --mail-rcpt, --mail-from)
  if (CURLISH.test(prog) && rest.some((t) => CURL_SMTP.test(t))) return true
  // EVALXARGSMAIL1126: eval runs its words, joined with blanks, as a command line (`builtin eval` too); past the depth
  // bound the command is out of sight and counts as a send
  let p = prog
  let r = rest
  while ((p === 'builtin' || p === 'command') && r.length) {
    while (r.length && (r[0] === '--' || r[0] === '-p')) r = r.slice(1)
    if (!r.length) break
    p = basename(r[0])
    r = r.slice(1)
  }
  if (p !== prog && (muaHeadSends(p, r) || (MAIL_PROG.test(p) && mailProgSends(r)))) return true // Revizor 5994 M2
  let evalRest = p === 'eval' ? r : null
  if (evalRest !== null) {
    if (evalRest[0] === '--') evalRest = evalRest.slice(1)
    if (evalRest.length && deeperSends(evalRest.join(' '), depth)) return true
  }
  if (WRAPPER_SHELL.test(prog)) {
    for (let i = 0; i < rest.length; i++) {
      // EVALXARGSMAIL1126: -c in a cluster (bash -lc, sh -ec) takes the program as well
      // past the bound the marker reads every word of the shell call, its arguments too
      if ((rest[i] === '-c' || SHELL_C_FLAG.test(rest[i])) && rest[i + 1] && deeperSends(depth >= 3 ? rest.join(' ') : rest[i + 1], depth)) return true
    }
  }
  if (PYTHON.test(prog) || NODEISH.test(prog)) {
    for (let i = 0; i < rest.length; i++) {
      if ((rest[i] === '-c' || rest[i] === '-e' || rest[i] === '--eval') &&
          rest[i + 1] && codeStringSends(rest[i + 1], langOf(prog))) return true
    }
    // EMAILGATEOPT1207: the code string as the interpreter reads it (`-Ic CODE`, `--eval=CODE`, `-p CODE`, `-pe CODE`)
    if (PYTHON.test(prog)) {
      const code = pythonArgs(rest).code
      if (code && codeStringSends(code, 'py')) return true
    } else {
      let a = runtimeArgs(prog, rest)
      if (a.inner) a = { ...a, code: [...a.code, ...runtimeArgs(a.inner.prog, a.inner.rest, 1).code] }
      if (a.code.some((c) => codeStringSends(c, 'js'))) return true
    }
  }
  if (PKG_RUNNER.test(prog)) {
    const p = pkgRunnerArgs(prog, rest)
    if (p.inner) {
      const a = runtimeArgs(p.inner.prog, p.inner.rest, 1)
      const codes = [...a.code, ...(a.inner ? runtimeArgs(a.inner.prog, a.inner.rest, 2).code : [])]
      if (codes.some((c) => codeStringSends(c, 'js'))) return true
    }
  }
  const candidates = [prog]
  if ((PYTHON.test(prog) || NODEISH.test(prog)) && rest.length) candidates.push(basename(rest[0]))
  // Issue #1853: `python3 -m send` (or -m pkg.send) is the same sender by module name.
  if (PYTHON.test(prog)) {
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i] === '-m' && rest[i + 1].split('.').pop() === 'send') candidates.push('send.py')
    }
  }
  if (candidates.some((c) => SENDPY.test(c)) && rest.some((t) => recipientFlag(t))) return true
  if (PYTHON.test(prog) && pythonHeadSends(rest)) return true
  // An interpreter or program that cannot be resolved statically ($PY, a glob,
  // a substitution) with a recipient flag: what runs is undecidable here.
  // FLEETTOFLAG1025: the address rule -- but a send.py run by it (`$PY scripts/support-mail/send.py --to x`) keeps the bare flag rule
  const scriptTok = pythonScriptOperand(rest).script // the script position (interpreter options, redirections skipped), not a data argument
  if (UNDECIDABLE_PATH.test(toks[0]) && (undecidableRecipientSends(rest)
      || (scriptTok != null && SENDPY.test(basename(scriptTok)) && rest.some((t) => recipientFlag(t))))) return true
  // an install's own mail script with the `send` subcommand (REPOMAILSEND930)
  if (candidates.some((c) => REPO_MAILPY.test(c))) {
    let positional = rest.filter((t) => !t.startsWith('-'))
    // After a runner the first positional is the script itself, not the subcommand.
    if (positional.length && REPO_MAILPY.test(basename(positional[0]))) positional = positional.slice(1)
    if (positional.length && positional[0].toLowerCase() === 'send') return true
  }
  if (toks.some((t) => GRAPHMAIL.test(basename(t))) && rest.includes('send')) return true
  // RESENDGETTWIN1010: only an actual send (POST/PUT/..., or a body) fires; a
  // read-only GET/HEAD passes; an undecidable method stays fail-closed.
  if (CURLISH.test(prog) && rest.some((t) => RESEND_TARGET.test(t))) {
    return curlResendVerdict(prog, rest) !== 'read'
  }
  if (HTTP_CLIENT.test(prog)) {
    // MAILURLFILE1118: the words a URL file of the client adds are judged with the line's own
    const { alternatives, undecidable } = urlFileWords(prog, rest)
    if (undecidable && urlFileMarker()) return true
    if (alternatives.some((words) => inlineMailApiSends(prog, words))) return true
  }
  return false
}

// MAILCURLSEND1118: an HTTP mail API send written inline on the command line (curl, wget, httpie, xh) is judged like
// the same send in a script; the rule and its boundary (the inverted default on a mail-only API host, the host and path
// normalisation, Graph's send paths, the provider send paths deciding a host that is not literal) are written out at
// _inline_mail_api_sends in hooks/outgoing-copy-gate.py (the python twin); the `inline` cases of
// hooks/mail-api-send-cases.json bind the two.
const HTTP_CLIENT = /^(?:curl|wget|https?|xhs?)$/i
// [host pattern on the normalised host, path prefix a shared host needs, read pattern, send pattern]
const SEG = String.raw`(?:\/[^/]+)`
const GMAIL_READ = new RegExp(String.raw`^\/gmail\/v1\/users\/[^/]+` + SEG + '*$')
const GMAIL_SEND = /\/users\/[^/]+\/(?:messages|drafts)\/send$|\/batch\/gmail(?:\/v1)?$/
const MAIL_API_HOSTS = [
  [/^gmail\.googleapis\.com$/, null, GMAIL_READ, GMAIL_SEND],
  [/^(?:www\.)?googleapis\.com$/, /^\/(?:upload\/|batch\/)?gmail(?:\/|$)/, GMAIL_READ, GMAIL_SEND],
  [/^api\.resend\.com$/, null, new RegExp('^' + SEG + '+$'), /\/emails(?:\/batch)?$/],
  [/^api(?:\.[a-z0-9-]+)?\.sendgrid\.com$/, null, new RegExp(String.raw`^\/v3` + SEG + '*$'), /\/v3\/mail\/send$/],
  [/^(?:[a-z0-9-]+\.)*mailgun\.net$/, null, new RegExp(String.raw`^\/v[345]` + SEG + '*$'), /\/v3\/[^/]+\/messages(?:\.mime)?$/],
  [/^api\.postmarkapp\.com$/, null, new RegExp('^' + SEG + '+$'), /\/email(?:\/batch|\/withTemplate|\/batchWithTemplates)?$/],
  [/^email(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com$/, null, new RegExp(String.raw`^\/v2\/email` + SEG + '*$'),
    /\/v2\/email\/outbound-(?:bulk-)?emails$/],
  [/^api\.mailjet\.com$/, null, new RegExp(String.raw`^\/v3(?:\.1)?` + SEG + '*$'), /\/v3(?:\.1)?\/send$/],
  [/^api\.(?:brevo|sendinblue)\.com$/, null, new RegExp(String.raw`^\/v3` + SEG + '*$'), /\/v3\/smtp\/email$/],
]
const GRAPH_HOST = new RegExp(`^(?:${GRAPH_HOSTS})$`)
const GRAPH_SEND_PATH = /\/(?:me|users\/[^/]+)\/(?:microsoft\.graph\.)?(?:sendMail|messages\/[^/]+\/(?:microsoft\.graph\.)?(?:send|reply|replyAll|forward))$/i
// the line carries a mail-only API host (Graph is not one)
const MAIL_API_HOST = /gmail\.googleapis\.com|googleapis\.com(?::[0-9]+)?\/(?:upload\/|batch\/)?gmail(?:\/|\b)|api\.resend\.com|api\.(?:[a-z0-9-]+\.)?sendgrid\.com|mailgun\.net|api\.postmarkapp\.com|email(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com|api\.mailjet\.com|api\.(?:brevo|sendinblue)\.com/i
// CURLMAILAPI1118: :/ :/// :\\ after http or https; any other word needs :// (a schemeless host:/path keeps its host)
const URL_WORD = /^(?:((?:[Hh][Tt][Tt][Pp][Ss]?(?=:[/\\]))|(?:[A-Za-z][A-Za-z0-9+.-]*(?=:\/\/))):[/\\]+)?([^/?#]*)([^?#]*)([\s\S]*)$/
const URL_START = /^(?:[Hh][Tt][Tt][Pp][Ss]?:[/\\]|[A-Za-z][A-Za-z0-9+.-]*:\/\/|[$`])/
const HOST_HEADER = /^\s*host\s*:\s*(\S+)/i
const URL_VALUE_SHORT = 'AbcCdDeEFHKmoQrTuUwxXYyz' // CURLMAILAPI1118: -O and -a take no value (man curl)
const URL_VALUE_LONG = new Set([
  '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '--form',
  '--form-string', '--upload-file', '--user', '--output', '--output-document', '--user-agent', '--referer',
  '--cookie', '--cookie-jar', '--config', '--write-out', '--max-time', '--connect-timeout', '--request',
  '--method', '--oauth2-bearer', '--proxy', '--cacert', '--cert', '--key', '--post-data', '--post-file',
  '--body-data', '--body-file', '--auth', '--password', '--http-user', '--http-password'])
let lineMailHost = false // set per top-level isSendInvocation call from the WHOLE command line
// CURLMAILAPI1118: options that take a value differ per client (_option_value_word in the python twin)
const WGET_VALUE_LONG = new Set([
  '--output-document', '--output-file', '--append-output', '--post-data', '--post-file', '--body-data', '--body-file',
  '--input-file', '--directory-prefix', '--tries', '--timeout', '--wait', '--execute', '--base', '--header',
  '--user-agent', '--method', '--referer', '--user', '--password', '--http-user', '--http-password', '--load-cookies',
  '--save-cookies', '--ca-certificate', '--certificate', '--private-key'])
const HTTPIE_VALUE_SHORT = 'aAops'
const HTTPIE_VALUE_LONG = new Set([
  '--auth', '--auth-type', '--output', '--print', '--pretty', '--style', '--session', '--session-read-only',
  '--timeout', '--max-redirects', '--cert', '--cert-key', '--verify', '--proxy', '--format-options',
  '--response-charset', '--response-mime', '--boundary', '--ssl', '--ciphers', '--default-scheme'])
// MAILURLFILE1118: a mail marker for a URL file that cannot be read and for an unparseable command: a mail-only API host
// or a Microsoft Graph host (of any cloud) anywhere in the text
const MAIL_MARKER = new RegExp(MAIL_API_HOST.source + '|' + GRAPH_HOSTS, 'i')
let lineCtx = { cwd: undefined, texts: [] } // MAILURLFILE1118: the cwd of the top-level isSendInvocation call and every text it judged

// the word after `prev` is that option's value (a header, a body, a user, an output file), not a URL
// CURLMAILAPI1118: for wget, httpie and xh a word is a value only when BOTH the shared (curl) list and the client's own
// list say so (_option_value_word in the python twin)
function optionValueWord(prev, prog = 'curl') {
  const p = (prog || 'curl').toLowerCase()
  const shared = valueWordIn(prev, URL_VALUE_LONG, URL_VALUE_SHORT)
  if (p === 'wget') return shared && valueWordIn(prev, WGET_VALUE_LONG, WGET_VALUE_SHORT)
  if (HTTPIE.test(p)) return shared && valueWordIn(prev, HTTPIE_VALUE_LONG, HTTPIE_VALUE_SHORT)
  return shared
}

function valueWordIn(prev, longs, shorts) {
  if (prev.startsWith('--')) return longs.has(prev)
  if (prev.length < 2 || !prev.startsWith('-')) return false
  // a short cluster: the first letter that takes a value takes the rest of the word (-XPOST) or, last, the next word
  let k = -1
  for (let j = 1; j < prev.length; j++) if (shorts.includes(prev[j])) { k = j; break }
  return k === prev.length - 1
}

// CURLMAILAPI1118: the host as the client resolves it (_norm_host in the python twin); blanks trimmed (EVALXARGSMAIL1126)
const normHost = (auth) => auth.replace(/%([0-9A-Fa-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/[\u3002\uff0e\uff61]/g, '.').replace(/\u00ad/g, '').normalize('NFKC')
  .split('@').pop().trim().replace(/:[0-9]*$/, '').toLowerCase().replace(/\.+$/, '')

const GLOB_LIMIT = 64

// CURLMAILAPI1118: ['ok', urls] | ['bad', null] | ['big', null] (_curl_glob_expand in the python twin)
function curlGlobExpand(t) {
  const parts = [['']]
  let i = 0
  while (i < t.length) {
    const ch = t[i]
    if (ch === '{') {
      const j = t.indexOf('}', i)
      if (j < 0) return ['bad', null]
      parts.push(t.slice(i + 1, j).split(','))
      i = j + 1
      continue
    }
    if (ch === '[') {
      const j = t.indexOf(']', i)
      if (j < 0) return ['bad', null]
      const inner = t.slice(i + 1, j)
      if (inner.includes(':') && /^[0-9A-Fa-f:.]*$/.test(inner)) { parts.push([t.slice(i, j + 1)]); i = j + 1; continue }
      const m = /^(?:([0-9]+)-([0-9]+)|([A-Za-z])-([A-Za-z]))$/.exec(inner.split(':')[0])
      if (!m) return ['bad', null]
      const num = m[1] !== undefined
      const lo = num ? parseInt(m[1], 10) : m[3].charCodeAt(0)
      const hi = num ? parseInt(m[2], 10) : m[4].charCodeAt(0)
      if (hi < lo) return ['bad', null]
      if (hi - lo >= GLOB_LIMIT) return ['big', null]
      const alts = []
      for (let x = lo; x <= hi; x++) alts.push(num ? String(x) : String.fromCharCode(x))
      parts.push(alts)
      i = j + 1
      continue
    }
    parts.push([ch])
    i++
  }
  let urls = ['']
  for (const alts of parts) {
    const next = []
    for (const u of urls) for (const a of alts) next.push(u + a)
    urls = next
    if (urls.length > GLOB_LIMIT) return ['big', null]
  }
  return ['ok', urls]
}

// CURLMAILAPI1118: a curl glob in the scheme, host or path whose expansion reaches a mail-only API host, or a Graph host
// on a send path (_glob_mail_host in the python twin)
function globMailHost(u) {
  const head = u.split(/[?#]/)[0]
  if (!/[{[]/.test(head.replace(/\[[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*\]/g, ''))) return false
  const [status, alts] = curlGlobExpand(head)
  if (status !== 'ok') return false
  for (const a of alts) {
    const [, , auth, path] = URL_WORD.exec(a)
    if (nonliteralValue(auth)) continue
    const host = normHost(auth)
    const npath = normPath(path)
    if (mailApiProvider(host, npath) !== null) return true
    if (GRAPH_HOST.test(host) && GRAPH_SEND_PATH.test(npath)) return true
  }
  return false
}

// %-escapes decoded once, empty and `.` segments dropped, `..` resolved
function normPath(path) {
  const decoded = path.replace(/%([0-9A-Fa-f]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)))
  const segs = []
  for (const s of decoded.split('/')) {
    if (s === '..') segs.pop()
    else if (s !== '' && s !== '.') segs.push(s)
  }
  return '/' + segs.join('/')
}

// [read pattern, send pattern] of the mail-only API on this normalised host and path, or null
function mailApiProvider(host, path) {
  for (const [hostRx, gate, read, send] of MAIL_API_HOSTS) {
    if (hostRx.test(host) && (gate === null || gate.test(path))) return [read, send]
  }
  return null
}

// the normalised host of a `Host:` header option, or null
function hostHeader(rest) {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]
    let val = null
    if ((t === '-H' || t === '--header') && i + 1 < rest.length) val = rest[i + 1]
    else if (t.startsWith('--header=')) val = t.slice('--header='.length)
    else if (t.startsWith('-H') && t.length > 2) val = t.slice(2)
    const m = val === null ? null : HOST_HEADER.exec(val)
    if (m) return normHost(m[1])
  }
  return null
}

function inlineMailApiSends(prog, rest) {
  const plainRead = curlResendVerdict(prog, rest) === 'read'
  const headerHost = hostHeader(rest)
  let cannotTell = false
  for (let i = 0; i < rest.length; i++) {
    if (i && optionValueWord(rest[i - 1], prog)) continue
    const t = rest[i]
    const u = t.startsWith('--url=') ? t.slice('--url='.length) : t
    if (/\s/.test(u) && !URL_START.test(u)) continue // a header or a sentence; a URL or a variable word may hold a substitution with a space
    if (globMailHost(u)) return true
    const [, scheme, auth, path, query] = URL_WORD.exec(u)
    const npath = normPath(path)
    if (nonliteralValue(auth)) {
      if ((scheme || u.startsWith('$') || u.startsWith('`')) && (
        lineMailHost || GRAPH_SEND_PATH.test(npath) || MAIL_API_HOSTS.some((row) => row[3].test(npath)))) cannotTell = true
      continue
    }
    const host = normHost(auth)
    if (GRAPH_HOST.test(host)) {
      if (nonliteralValue(path) || path.includes('{') || path.includes('[')) cannotTell = true
      else if (GRAPH_SEND_PATH.test(npath)) return true
      continue
    }
    let provider = mailApiProvider(host, npath)
    if (provider === null && headerHost && scheme) provider = mailApiProvider(headerHost, npath)
    if (provider === null) continue
    const [read] = provider
    if (!plainRead || nonliteralValue(path) || /[{[]/.test(path + query) || !read.test(npath)) return true
  }
  return cannotTell && !plainRead
}

// MAILURLFILE1118: a curl config file (-K / --config) or a wget input file (-i / --input-file) the line only names is read
// and its words join the client's own; the rule, its "cannot tell" cases and its stated limits are written out at
// _url_file_words in hooks/outgoing-copy-gate.py (the python twin); the `url_file` cases of
// hooks/mail-api-send-cases.json bind the two.
const WGET_VALUE_SHORT = 'oaeiBtOTwQPUlARDIXn' // wget's short options that take a value (-n takes its letter)
const URL_FILE_ALTERNATIVES = 16

// [the client's words without its URL-file options, the files they name (null for a missing operand)]
function urlFileSplit(prog, rest) {
  const [short, long] = prog === 'curl' ? ['K', '--config'] : ['i', '--input-file']
  const values = prog === 'curl' ? URL_VALUE_SHORT : WGET_VALUE_SHORT
  const words = []
  const files = []
  for (let i = 0; i < rest.length;) {
    const t = rest[i]
    const nxt = i + 1 < rest.length ? rest[i + 1] : null
    if (t === long) { files.push(nxt); i += 2; continue }
    if (t.startsWith(long + '=')) { files.push(t.slice(long.length + 1)); i++; continue }
    let k = -1
    if (/^-[^-]/.test(t)) for (let j = 1; j < t.length; j++) if (values.includes(t[j])) { k = j; break }
    if (k !== -1 && t[k] === short) {
      if (k > 1) words.push(t.slice(0, k))
      if (t.slice(k + 1)) { files.push(t.slice(k + 1)); i++ } else { files.push(nxt); i += 2 }
      continue
    }
    words.push(t)
    i++
  }
  return [words, files]
}

const CONFIG_ESCAPES = { t: '\t', n: '\n', r: '\r', v: '\v' }

// a curl config file as command-line words
function curlConfigWords(text) {
  const words = []
  for (const line of text.split(/\r\n|\r|\n/)) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const [, name, val] = /^([^\s=:]+)[\s=:]*([\s\S]*)$/.exec(s)
    words.push(name.startsWith('-') ? name : '--' + name)
    if (val.startsWith('"')) {
      let out = ''
      let i = 1
      while (i < val.length && val[i] !== '"') {
        if (val[i] === '\\' && i + 1 < val.length) { out += CONFIG_ESCAPES[val[i + 1]] ?? val[i + 1]; i += 2 } else { out += val[i]; i++ }
      }
      words.push(out)
    } else if (val) words.push(val.split(/\s+/)[0])
  }
  return words
}

// the file a `< FILE` redirect among the words names, or null
function stdinFile(words) {
  for (let i = 0; i < words.length; i++) {
    const t = words[i]
    if (t === '<' && i + 1 < words.length) return words[i + 1]
    if (t.startsWith('<') && t.length > 1 && !'<(&'.includes(t[1])) return t.slice(1)
  }
  return null
}

function wgetForceHtml(words) {
  for (const t of words) {
    if (t === '--force-html') return true
    if (/^-[^-]/.test(t)) {
      let k = t.length
      for (let j = 1; j < t.length; j++) if (WGET_VALUE_SHORT.includes(t[j])) { k = j; break }
      if (t.slice(1, k).includes('F')) return true
    }
  }
  return false
}

const isRegularFile = (p) => { try { return statSync(p).isFile() } catch { return false } }

// [the readable texts the file operand can name, undecidable]
function urlFileBodies(f) {
  if (f === null || f === '-' || f.startsWith('<') || f.startsWith('(') || nonliteralValue(f) || URL_START.test(f)) return [[], true]
  let cwd = lineCtx.cwd
  if (typeof cwd !== 'string') { try { cwd = process.cwd() } catch { cwd = null } }
  let words = []
  for (const text of lineCtx.texts) {
    try { words.push(...segmentsTokens(text).flat()) } catch { /* an unparseable text adds no cd */ }
  }
  words = [...words, ...envChdirDirs(words).flatMap((d) => ['cd', d])]
  const bodies = []
  let undecidable = false
  for (const p of resolveScriptPaths(f, cwd, words)) {
    const body = isRegularFile(p) ? readScriptHead(p) : null
    if (body !== null) {
      bodies.push(body)
      undecidable ||= Buffer.byteLength(body) >= SCRIPT_READ_LIMIT
    }
  }
  const relative = !(isAbsolute(f) || f === '~' || f.startsWith('~/'))
  return [bodies, undecidable || !bodies.length || (relative && cdBases(cwd, words).undecidable)]
}

// {alternatives, undecidable}: the client's words as written, and with every URL file read in
function urlFileWords(progIn, rest) {
  const prog = basename(progIn).toLowerCase()
  if (prog !== 'curl' && prog !== 'wget') return { alternatives: [rest], undecidable: false }
  const [words, files] = urlFileSplit(prog, rest)
  if (!files.length) return { alternatives: [rest], undecidable: false }
  let alternatives = [words]
  let undecidable = false
  for (const f of files) {
    const [bodies, undec] = urlFileBodies(f === '-' ? stdinFile(words) : f)
    undecidable ||= undec
    if (!bodies.length) continue
    const added = []
    for (const body of bodies) {
      if (MAIL_API_HOST.test(body)) { lineMailHost = true; lineCtx.texts.push(body) }
      let fw
      if (prog === 'curl') {
        const [w, nested] = urlFileSplit(prog, curlConfigWords(body))
        fw = w
        undecidable ||= nested.length > 0
      } else if (wgetForceHtml(words)) {
        fw = []
        undecidable = true
      } else {
        fw = body.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean)
      }
      added.push(...alternatives.map((a) => [...a, ...fw]))
    }
    undecidable ||= added.length > URL_FILE_ALTERNATIVES // a cut alternative is not judged
    alternatives = added.slice(0, URL_FILE_ALTERNATIVES)
  }
  // a file that cannot be read keeps the line as written in play too (its URL-file option is undecidable there)
  return { alternatives: [...(undecidable ? [rest] : []), ...alternatives], undecidable }
}

const urlFileMarker = () => lineMailHost || lineCtx.texts.some((t) => MAIL_MARKER.test(t))

// True when some segment is still a wrapper at the depth bound (HEADDEPTH924),
// so the deny says WHY -- see wrapper_depth_hit in outgoing-copy-gate.py.
export function wrapperDepthHit(cmd) {
  let segments
  try {
    segments = segmentsTokens(cmd)
  } catch {
    return false
  }
  // Only when the bound is the WHOLE reason: a visible send in another segment wins.
  const heads = segments.flatMap((toks) => commandHeads(toks))
  return heads.some((h) => h === null) && !heads.some((h) => h !== null && headIsSend(h, 0))
}

// JSCDSEND1104 (Samu 69516): a script run counts as a send when the script (found under the cwd or a cd / env -C
// target) imports a mail library or names a mail API, and ALSO when it cannot be read: a missing script, an
// undecidable path or cd. Then the way out of a false denial is a script that exists at run time, named so the gate
// can find it.
export function buildScriptSendMsg(botName, ownerName) {
  return (
    'TILTVA (governance hard-gate): a futtatott szkript levelet kuldhet, vagy a kapu nem tudja elolvasni. ' +
    'Kuldesnek szamit, ha a szkript UTJA VALTOZOBOL JON, es a kapu nem tudja eldonteni, mi az erteke (ISSUE2582). ' +
    'Kuldesnek szamit az is, ha egy cd / env -C celkonyvtara nem dontheto el, es utana relativ uttal fut szkript. ' +
    'Cimzettet vivo futasnal (--to/--cc/--bcc vagy e-mail-cim a parancsban), es egy cd $(...) utan mindig, kuldesnek ' +
    'szamit az is, ha a szkript a futas pillanataban NEM LETEZIK. ' +
    'Ha a szkriptnek nincs koze levelhez: ellenorizd, hogy a fajl letezik, es literalis uttal (vagy literalis cd utan) ' +
    'futtasd. Valtozoval is mehet, ha UGYANEBBEN a parancsban, blokkon kivul, egyszer, literalis ertekkel allitod be ' +
    '(D=/abszolut/ut; python3 $D/x.py), es nem $(...), $HOME vagy egy elozo hivas adja az erteket. ' +
    'Kuldesnek szamit az is, ha az ertelmezo (node, python3, tsx, ts-node, deno, bun, npx) egy kapcsolojat a kapu nem ' +
    'ismeri, mert akkor nem dontheto el, melyik szkript fut; a szkript elott betoltott modult (-r, --import, --preload, ' +
    'NODE_OPTIONS) is vizsgalja. Ha nem levelkuldes: hagyd el az ismeretlen kapcsolot. ' + buildGateMsg(botName, ownerName)
  )
}

// EMAILGATESUBST1116: the wording for a send command built by process substitution, a here-string, a stdin heredoc or
// xargs (unverifiableSendConstruction): the envelope cannot be verified in that form.
export function buildUnverifiableConstructionMsg(botName, ownerName) {
  return (
    'TILTVA (governance hard-gate): ezt a kuldo parancsot folyamat-behelyettesites (<(...)), here-string (<<<), ' +
    'stdin-heredoc vagy xargs epiti, igy a level boritekja (cimzett, torzs) ebben az alakban nem ellenorizheto. ' +
    'Ha nem levelkuldes: futtasd a programot kozvetlenul, literalis argumentumokkal. ' + buildGateMsg(botName, ownerName)
  )
}

export function buildWrapperDepthMsg() {
  return (
    'TILTVA (governance hard-gate): a parancs valodi fejet nem latom. ' +
    `A parancs a burkolo-korlatnal (${HEAD_DEPTH} egymasba agyazott burkolo: sudo, time, env, nohup, nice, timeout...) ` +
    'is meg burkolo, tehat nem tudom eldonteni, hogy levelkuldes-e, es a kapu ilyenkor fail-closed. ' +
    `Ha ez NEM levelkuldes: csokkentsd a burkolok szamat ${HEAD_DEPTH} vagy kevesebb ala. ` +
    'Ha levelkuldes: sub-agentkent Bash-bol amugy sem kuldhetsz, a kimeno emailt a fo-agens kuldi.'
  )
}

// Issue #1853, the heredoc form: the segmenter drops heredoc BODIES, but when the
// command that opens one is an interpreter (`python3 - <<'PY'`, `node <<EOF`) the body
// IS the program. Mirrors _heredoc_program_sends in hooks/outgoing-copy-gate.py.
// NARROWED (Geri's #1855 review): inside a heredoc body the exec + sender-literal half takes
// the literal only as a lowercase, QUOTED command word (an argv item or an os.system command),
// so a card id like SENDMAIL... in a report's prose no longer matches. Mirrors
// _HEREDOC_SENDER_ARGV / _heredoc_body_sends in hooks/outgoing-copy-gate.py.
// NOT COVERED, named: a program the classifier never reads -- `python3 /tmp/x.py`,
// `python3 < /tmp/x.py`, `cat /tmp/x.py | python3 -`, `python3 -c "exec(open('/tmp/x.py').read())"`;
// also a here-string fed to an interpreter (`python3 <<<'import send'`) and a CommonJS
// destructuring rename of the Graph sender (`const { sendMail: s } = require(...)`).
// A heredoc fed to a SHELL (`bash <<EOF`) is a shell program: its body is judged with
// isSendInvocation itself, one level deeper (Geri/Samu, #1855).
// WRITTEN, THEN RUN IN THE SAME COMMAND (#1855): `cat > P <<TAG` / `cat <<TAG > P`, then an
// interpreter or a shell on the same path token P: the body is judged as if fed directly.
// Exact token match; a file run by ANOTHER Bash call stays out of reach.
// PIPED (#1855): `cat <<'EOF' | bash` or `| python3 -` hands the body over the pipe on the
// heredoc's opening line; it is judged the same way.
const HEREDOC_SENDER_ARGV = /['"](?:[^'"\s]*\/)?(?:sendmail|msmtp|swaks|send\.py)(?=['"\s])/
const heredocBodySends = (body, lang = null) => {
  const masked = maskProseLiterals(body, lang)
  return CODE_SEND.test(masked) || CODE_SEND_MODULE.test(masked) || (CODE_EXECISH.test(masked) && HEREDOC_SENDER_ARGV.test(body))
}
const HEREDOC_SHELL = /(?:^|[\s;&|(])(?:\S*\/)?(?:bash|sh|zsh|dash)\b[^\n<]*$/i
const HEREDOC_INTERP = /(?:^|[\s;&|(])(?:\S*\/)?(python3?(?:\.\d+)?|node|tsx|ts-node|deno|bun)\b[^\n<]*$/i
const HEREDOC_PIPE = /\|\s*(?:\S*\/)?(python3?(?:\.\d+)?|node|tsx|ts-node|deno|bun|bash|sh|zsh|dash)\b/i
const HEREDOC_REDIRECT = /(?:^|[\s;&|(])(?:cat|tee)\b[^\n]*?(?:>>?|\btee(?:\s+-a)?)\s*(['"]?)([^\s'"<>;&|]+)\1/
function writtenThenRun(cmd, written, depth) {
  if (!written.size) return false
  let segments
  try { segments = segmentsTokens(cmd) } catch { return false }
  for (const toks of segments) {
    for (const head of commandHeads(toks)) {
      if (!head || !head.length) continue
      const prog = basename(head[0])
      let args = head.slice(1).filter((t) => !t.startsWith('-'))
      if (prog.toLowerCase() === 'npx' && args.length) args = args.slice(1) // npx <runner> <file>
      if (!args.length || !written.has(args[0])) continue
      const body = written.get(args[0])
      if ((PYTHON.test(prog) || NODEISH.test(prog)) && heredocBodySends(body, langOf(prog))) return true
      if (WRAPPER_SHELL.test(prog) && depth < 3 && isSendInvocation(body, depth + 1)) return true
    }
  }
  return false
}
function heredocProgramSends(cmd, depth = 0) {
  const written = new Map()
  for (const m of heredocMatches(cmd)) {
    const opener = cmd.slice(cmd.lastIndexOf('\n', m.index - 1) + 1, m.index) + m[1]
    const w = HEREDOC_REDIRECT.exec(opener)
    if (w) written.set(w[2], cmd.slice(m.index + m[1].length + 1, m.index + m[0].length - m[2].length))
    const piped = HEREDOC_PIPE.exec(m[1])
    if (piped) {
      const pbody = cmd.slice(m.index + m[1].length + 1, m.index + m[0].length - m[2].length)
      if (WRAPPER_SHELL.test(piped[1])) {
        if (depth < 3 && isSendInvocation(pbody, depth + 1)) return true
      } else if (heredocBodySends(pbody, langOf(piped[1]))) return true
    }
    const lineStart = cmd.lastIndexOf('\n', m.index - 1) + 1
    const head = cmd.slice(lineStart, m.index)
    const bodyStart = m.index + m[1].length + 1
    const body = cmd.slice(bodyStart, m.index + m[0].length - m[2].length)
    const interp = HEREDOC_INTERP.exec(head)
    if (interp) {
      if (heredocBodySends(body, langOf(interp[1]))) return true
    } else if (HEREDOC_SHELL.test(head) && depth < 3) {
      if (isSendInvocation(body, depth + 1)) return true
    }
  }
  return writtenThenRun(cmd, written, depth)
}

// EVALXARGSMAIL1126: a mail-only API host in a shell word of the line once quotes are resolved (_words_mail_host)
function wordsMailHost(cmd) {
  try { return segmentsTokens(cmd).some((seg) => seg.some((w) => MAIL_API_HOST.test(w))) } catch { return false }
}

export function isSendInvocation(cmd, depth = 0, cwd = undefined) {
  // ANSICQUOTE1127 (card 41df3b8a, Revizor 5788 M1): the command is judged in three readings, as written and with every
  // unquoted bash $'...' as the single-quoted text bash makes of it (decodeAnsiC, and decodeAnsiCSh, which skips comments
  // and heredoc bodies as bash does; Revizor 5852 J2: both stay); a send when ANY reading sends, and the line state is the
  // strictest of them. See the python twin (is_send_invocation) for the shapes it closes.
  const plain = [...new Set([cmd, decodeAnsiC(cmd), decodeAnsiCSh(cmd)])]
  const extras = [...new Set(plain.flatMap((p) => extraReadings(p)))]
  const texts = [...new Set([...plain, ...extras])]
  // MAILURLFILE1118: cwd is where a relative URL file of an HTTP client is looked up (default: this process's)
  if (depth === 0) lineCtx = { cwd, texts: [] }
  lineCtx.texts.push(...texts)
  // FLEETTOFLAG1025 v4: the fleet-agent exception is decided on the WHOLE line; a wrapper body (depth > 0) can only tighten it.
  // A module-level flag is enough: the hook is one process per tool call, and the evaluation is single-threaded.
  lineExemptOk = (depth === 0 || lineExemptOk) && texts.every((t) => lineClean(t))
  lineMailHost = (depth > 0 && lineMailHost) || texts.some((t) => MAIL_API_HOST.test(t) || wordsMailHost(t)) // MAILCURLSEND1118
  if (ansiCSendMark(cmd)) return true // round 4: a $' and a send mark is a send outright
  for (const bare of ansiCBares(cmd)) { // round 5 (J4 b): the bare texts judged by the existing recognition too
    if (texts.includes(bare)) continue
    lineCtx.texts.push(bare)
    lineExemptOk = lineExemptOk && lineClean(bare)
    texts.push(bare)
  }
  if (texts.some((t) => readingSends(t, depth, plain.includes(t) || !extras.includes(t)))) return true
  // KNOWNLIMITS1127 (M1): a $( ) or `...` inside double quotes runs too; its body is judged like a -c program
  if (depth < 3 && substBodies(plain).some((b) =>
    [...new Set([b, undoDquoteEscapes(b)])].some((x) => isSendInvocation(x, depth + 1)))) return true
  return dynamicHeadMark(texts)
}

// ANSICQUOTE1127 round 4 (Revizor 5858 J3, Marveen 5862): a command with a $' in it is a send when it also carries a send
// mark anywhere: the depth mark (mail host, sender literal), an address flag or an e-mail address, the last two with the
// quote and backslash characters taken out. See _ansi_c_send_mark in the python twin for why.
const ANSI_C_ADDRESS_FLAG = /--(?:to?|cc?|b(?:cc?)?)(?![\w-])/
const ANSI_C_EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/
// ANSICQUOTE1127 round 5 (Revizor 5865 J4, Marveen 5870): null when there is no $'...' even with the backslash-newlines
// removed; else that text with every $'...' decoded with no quote reading and every quote, backslash and `#` taken out.
// See _ansi_c_bare in the python twin.
function ansiCBare(cmd) {
  const flat = cmd.replaceAll('\\\n', '')
  if (!flat.includes("$'")) return null
  let out = ''
  for (let i = 0; i < flat.length;) {
    if (flat.startsWith("$'", i)) {
      let j = i + 2
      while (j < flat.length && flat[j] !== "'") j += flat[j] === '\\' ? 2 : 1
      out += ansiCBody(flat.slice(i + 2, Math.min(j, flat.length)))
      i = j + 1
      continue
    }
    out += flat[i]
    i++
  }
  return out.replace(/["'\\#]/g, '')
}
// Revizor 5892 J5: the decoded bare text and the same text not decoded; see _ansi_c_bares in the python twin
function ansiCBares(cmd) {
  const decoded = ansiCBare(cmd)
  if (decoded === null) return []
  const plain = cmd.replaceAll('\\\n', '').replace(/["'\\#]/g, '')
  return [...new Set([decoded, plain])]
}
// Revizor 5907 J6: every $' decoded on its own, up to its own closing quote; only for the mark search (see _ansi_c_each)
function ansiCEach(cmd) {
  const flat = cmd.replaceAll('\\\n', '')
  const each = []
  for (let i = flat.indexOf("$'"); i >= 0; i = flat.indexOf("$'", i + 2)) {
    let j = i + 2
    while (j < flat.length && flat[j] !== "'") j += flat[j] === '\\' ? 2 : 1
    each.push(ansiCBody(flat.slice(i + 2, Math.min(j, flat.length))))
  }
  return each.join(' ').replace(/["'\\#]/g, '')
}
// KNOWNLIMITS1127 (Revizor 5919 M1): the $'...' words decoded in place, the pairing restarted at each $'; see _ansi_c_inplace
function ansiCInplace(cmd) {
  const flat = cmd.replaceAll('\\\n', '')
  const starts = []
  for (let i = flat.indexOf("$'"); i >= 0 && starts.length < 128; i = flat.indexOf("$'", i + 1)) starts.push(i)
  const out = []
  const n = flat.length
  for (const k of starts) {
    let res = flat.slice(0, k)
    for (let i = k; i < n;) {
      if (flat.startsWith("$'", i)) {
        let j = i + 2
        while (j < n && flat[j] !== "'") j += flat[j] === '\\' ? 2 : 1
        res += ansiCBody(flat.slice(i + 2, Math.min(j, n)))
        i = j + 1
        continue
      }
      res += flat[i]
      i++
    }
    out.push(res.replace(/["'\\#]/g, ''))
  }
  return out
}
function ansiCSendMark(cmd) {
  const found = ansiCBares(cmd)
  if (!found.length) return false
  const bares = [...found, ansiCEach(cmd), ...ansiCInplace(cmd)]
  // the union (Marveen 5902): raw, raw without quote and backslash characters (the round-4 input), after the
  // backslash-newlines are removed, and the bare texts
  const looked = [...new Set([cmd, cmd.replace(/["'\\]/g, ''), cmd.replaceAll('\\\n', ''), ...bares])]
  return looked.some((s) => depthMark().test(s)) || looked.some((s) => ANSI_C_ADDRESS_FLAG.test(s) || ANSI_C_EMAIL.test(s) || OSA_BARE.test(s))
}

// KNOWNLIMITS1127 (card 2104b499): more readings, each only ADDED: backslash-newlines removed (K04), simple brace
// words expanded (K03), comments dropped by the develop rule (M2), a `#` inside ${...} escaped (M4). See _extra_readings.
const BRACE_WORD = /([^\s'"{}]*)\{([^\s'"{}]*(?:,[^\s'"{}]*)+)\}([^\s'"]*)/g
function braceExpand(cmd) {
  let out = cmd
  for (let k = 0; k < 4; k++) {
    const next = out.replace(BRACE_WORD, (_, pre, alts, post) => alts.split(',').map((a) => pre + a + post).join(' '))
    if (next === out) break
    out = next
  }
  return out
}
// a backslash-newline removed outside quotes and inside double quotes, not inside single quotes; see _remove_continuations
function removeContinuations(cmd) {
  let out = ''
  let q = null
  const n = cmd.length
  for (let i = 0; i < n;) {
    const ch = cmd[i]
    if (q === "'") { if (ch === "'") q = null; out += ch; i++; continue }
    if (ch === '\\' && i + 1 < n) {
      if (cmd[i + 1] === '\n') { i += 2; continue }
      out += cmd.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '"') q = q === '"' ? null : '"'
    else if (ch === "'" && q === null) q = "'"
    out += ch
    i++
  }
  return out
}
// every backslash pair outside single quotes written as `__`; see _escape_neutral in the python twin
function escapeNeutral(cmd) {
  let out = ''
  let q = null
  const n = cmd.length
  for (let i = 0; i < n;) {
    const ch = cmd[i]
    if (q === "'") { if (ch === "'") q = null; out += ch; i++; continue }
    if (ch === '\\' && i + 1 < n) { out += q === null ? '__' : cmd.slice(i, i + 2); i += 2; continue }
    if (ch === '"') q = q === '"' ? null : '"'
    else if (ch === "'" && q === null) q = "'"
    out += ch
    i++
  }
  return out
}
// the comments dropped by bash's own rule; see _strip_comments_bash in the python twin
function stripCommentsBash(cmd, drop = true) {
  let out = ''
  let q = null
  const n = cmd.length
  const parens = []
  let wordStart = true
  for (let i = 0; i < n;) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < n) { out += cmd.slice(i, i + 2); i += 2; continue }
      if (ch === q) q = null
      out += ch
      i++
      continue
    }
    if (ch === '\\' && i + 1 < n) { out += cmd.slice(i, i + 2); i += 2; wordStart = false; continue }
    if (ch === "'" || ch === '"') { q = ch; out += ch; i++; wordStart = false; continue }
    const top = parens.length ? parens[parens.length - 1] : null
    if (ch === '#' && wordStart && top !== 'b') {
      let j = cmd.indexOf('\n', i)
      if (j < 0) j = n
      if (!drop) out += cmd.slice(i, j)
      i = j
      continue
    }
    if (ch === '#') { out += '_'; i++; wordStart = false; continue }
    if (cmd.startsWith('${', i)) { parens.push('b'); out += '${'; i += 2; wordStart = false; continue }
    if (top === 'b') {
      if (ch === '}') parens.pop()
      out += ch
      i++
      wordStart = false
      continue
    }
    if (ch === '(') {
      const prev = i ? cmd[i - 1] : ''
      parens.push(prev === '$' ? 's' : '<>='.includes(prev) && prev !== '' ? 'x' : 'p')
      out += ch
      i++
      wordStart = true
      continue
    }
    if (ch === ')') {
      const kind = parens.length ? parens.pop() : null
      out += ch
      i++
      wordStart = kind === 'p'
      continue
    }
    out += ch
    i++
    wordStart = ' \t\n;&|'.includes(ch)
  }
  return out
}
// Revizor 5927 L1-L3: heredoc bodies out and bash's comments dropped before any other added scanner; see _bash_pre
function bashPre(cmd) {
  const pre = cmd.includes('<<') ? heredocIntros(cmd, HEREDOC_TABS_OPEN) : cmd
  return pre.includes('#') ? stripCommentsBash(pre) : pre
}
function extraReadings(cmd) {
  const out = []
  for (const src of new Set([cmd, bashPre(cmd)])) {
    let base = src.includes('\\') ? escapeNeutral(removeContinuations(src)) : src
    if (base.includes('#')) base = stripCommentsBash(base, false)
    out.push(base)
    if (base.includes('{') && base.includes(',')) out.push(braceExpand(base))
    if (base.includes('#')) out.push(stripCommentsBash(base))
  }
  for (const o of [cmd, ...out]) { // Revizor 5994 J1: the leading redirections dropped at every command start
    if (o.includes('<') || o.includes('>')) out.push(o.replace(LEAD_REDIR_TEXT, (m, a, b) => a + b))
  }
  return [...new Set(out)].filter((o) => o !== cmd)
}
// Revizor 5994 J1: see _LEAD_REDIR_TEXT in the python twin
const LEAD_REDIR_TEXT = /(^|[;&|\n({])([ \t]*)(?:\d*(?:<<<|<<-?|<>|<&|>&|&>>?|>>|>\||[<>])[ \t]*(?:\d+|-|[^\s;&|<>(){}]+)?[ \t]*)+/gm
// KNOWNLIMITS1127: the substitution bodies bash runs that the tokenizer keeps as text; see _subst_bodies
function substBodies(plain) {
  const out = []
  // F21 (Samu 49796): with the case patterns read, and with every `)` counted; a send in either reading is a send
  for (const readCases of [true, false]) {
    for (const p of plain) {
      for (const src of new Set([p, bashPre(p)])) out.push(...dqSubstBodies(src, readCases))
      out.push(...heredocSubstBodies(p, readCases))
    }
  }
  return [...new Set(out)]
}
const HEREDOC_QUOTED = /<<-?\s*['"\\]/
// Revizor 5927 M2 (J14): $( ) and `...` in an unquoted heredoc body; see _heredoc_subst_bodies
function heredocSubstBodies(cmd, readCases) {
  if (!cmd.includes('<<')) return []
  const out = []
  for (const m of heredocMatches(cmd)) {
    if (HEREDOC_QUOTED.test(m[1])) continue
    const body = m[0].slice(m[1].length + 1)
    const n = body.length
    for (let i = 0; i < n;) {
      if (body[i] === '\\') { i += 2; continue }
      if (body.startsWith('$(', i)) {
        const j = dqCloseParen(body, i + 2, readCases)
        out.push(body.slice(i + 2, j))
        i = j + 1
        continue
      }
      if (body[i] === '`') {
        let j = i + 1
        while (j < n && body[j] !== '`') j += body[j] === '\\' ? 2 : 1
        out.push(body.slice(i + 1, j))
        i = j + 1
        continue
      }
      i++
    }
  }
  return out
}
// F21: a `)` that ends a case pattern does not end the substitution (the rule of caseTracker in self-pace-gate.mjs; the
// python twin is _dq_close_paren). A case opens in command position; `in` closes at an `esac`, zsh's `{` at its `}`.
const DQ_CASE_WORD = /(?<![^\s;&|()`])(?:case(?=\s)|(?:in|esac|\{|\})(?![^\s;&|()`]))/y
const DQ_CMD_POS = /(?:^|[;&|({!\n)]|(?:^|[\s;&|(){}])(?:if|then|else|elif|do|while|until|time|coproc|always|\{)|(?:^|[\s;&|(){}])[A-Za-z_]\w*\+?=\S*)[ \t]*$/
const DQ_ESAC_AFTER = /(?:^|[\s;&|()])(?:in|\}|fi|done|esac)\s*$/
function dqCaseWord(cmd, i, depth, open) {
  DQ_CASE_WORD.lastIndex = i
  const w = DQ_CASE_WORD.exec(cmd)?.[0]
  if (!w) return
  const top = open.at(-1)?.depth === depth ? open.at(-1) : null
  const before = cmd.slice(Math.max(0, i - 4096), i)
  if (w === 'case') { if (DQ_CMD_POS.test(before)) open.push({ depth, end: null, groups: 0 }) }
  else if (!top) return
  else if (!top.end) { if (w === 'in') top.end = 'esac'; else if (w === '{') top.end = '}' }
  else if (w === 'esac') { if (top.end === w && (DQ_CMD_POS.test(before) || DQ_ESAC_AFTER.test(before))) open.pop() }
  else if (top.end === '}' && w === '{') { if (DQ_CMD_POS.test(before)) top.groups++ }
  else if (top.end === '}' && w === '}' && --top.groups < 0) open.pop()
}
function dqCloseParen(cmd, i, readCases) {
  let depth = 1
  let q = null
  const n = cmd.length
  const cases = []
  while (i < n) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"') { i += 2; continue }
      if (ch === q) q = null
      i++
      continue
    }
    if (ch === '\\') { i += 2; continue }
    if (ch === "'" || ch === '"') q = ch
    else if (ch === '(') depth++
    else if (ch === ')') {
      while (cases.length && cases.at(-1).depth > depth) cases.pop()
      if (!cases.at(-1)?.end || cases.at(-1).depth !== depth) {
        depth--
        if (depth === 0) return i
      }
    } else if (readCases) dqCaseWord(cmd, i, depth, cases)
    i++
  }
  return n
}
// KNOWNLIMITS1127 (M1): the $( ) and `...` bodies inside double quotes; see _dq_subst_bodies in the python twin
function dqSubstBodies(cmd, readCases) {
  if (!cmd.includes('"') || (!cmd.includes('$(') && !cmd.includes('`'))) return []
  const out = []
  let q = null
  const n = cmd.length
  for (let i = 0; i < n;) {
    const ch = cmd[i]
    if (q === "'") { if (ch === "'") q = null; i++; continue }
    if (ch === '\\') { i += 2; continue }
    if (q === null) { if (ch === "'" || ch === '"') q = ch; i++; continue }
    if (ch === '"') { q = null; i++; continue }
    if (cmd.startsWith('$(', i)) { // `$((` too, see the python twin
      const j = dqCloseParen(cmd, i + 2, readCases)
      out.push(cmd.slice(i + 2, j))
      i = j + 1
      continue
    }
    if (ch === '`') {
      let j = i + 1
      while (j < n && cmd[j] !== '`') j += cmd[j] === '\\' ? 2 : 1
      out.push(cmd.slice(i + 1, j))
      i = j + 1
      continue
    }
    i++
  }
  return out
}
const sendMarkText = (s) => depthMark().test(s) || ANSI_C_ADDRESS_FLAG.test(s) || ANSI_C_EMAIL.test(s) || OSA_BARE.test(s)
// KNOWNLIMITS1127 (Marveen 5924): an eval or variable / substitution head plus a send mark in any reading is a send
// an eval head whose words hold an expansion: any send mark; a variable / substitution head: only a mail host
// (FLEETTOFLAG1025 decides a recipient flag, an address or a send.py word on an undecidable program)
const DYNAMIC_HEAD = /^(?:\$[A-Za-z_][A-Za-z_0-9]*|\$\{[^{}]*\}|\$\(|`|\$__SUBST__)/ // see _DYNAMIC_HEAD
function dynamicHeadMark(texts) {
  const kinds = new Set()
  for (const t of texts) {
    let segs
    try { segs = segmentsTokens(t) } catch { continue }
    for (const toks of segs) {
      for (const h of commandHeads(toks)) {
        let w = [...(h || [])]
        while (w.length && (w[0] === 'builtin' || w[0] === 'command')) w = w.slice(1)
        if (w.length && w[0] === 'eval' && w.slice(1).some((x) => x.includes('$') || x.includes('`'))) kinds.add('eval') // a static eval line: EVALXARGSMAIL1126
        else if (w.length && DYNAMIC_HEAD.test(w[0])) kinds.add('var')
        else if (w.length && WRAPPER_SHELL.test(basename(w[0])) && w.some((x, k) => (x === '-c' || SHELL_C_FLAG.test(x)) &&
          k + 1 < w.length && (w[k + 1].startsWith('$') || w[k + 1].startsWith('`')))) kinds.add('var') // Revizor 5927 M3 (J41)
      }
    }
  }
  if (!kinds.size) return false
  const looked = texts.flatMap((t) => [t, t.replace(/["'\\]/g, '')])
  if (kinds.has('eval') && looked.some((s) => sendMarkText(s))) return true
  return looked.some((s) => MAIL_MARKER.test(s))
}

// isSendInvocation for ONE reading of the command (ANSICQUOTE1127); the line state is set by the caller. KNOWNLIMITS1127:
// fallback=false for an added bash-faithful reading (see _reading_sends)
function readingSends(cmd, depth, fallback = true) {
  if (heredocProgramSends(cmd, depth)) return true
  let segments
  try {
    segments = segmentsTokens(cmd)
  } catch {
    // Unparseable command: fall back to the LEGACY content patterns, so on
    // this path the gate is exactly as strict as before -- never weaker.
    return fallback && (SEND_PATTERNS.some((re) => re.test(cmd)) || MAIL_MARKER.test(cmd)) // MAILURLFILE1118: a mail host too
  }
  if (segments.some((toks) => segmentIsSend(toks, depth))) return true
  // The same command with every substitution as one undecidable word (see
  // flattenSubstitutions): the outer command keeps the word it would run.
  const flat = flattenSubstitutions(cmd)
  if (flat === cmd) return false
  try {
    return segmentsTokens(flat).some((toks) => segmentIsSend(toks, depth))
  } catch {
    return fallback && (SEND_PATTERNS.some((re) => re.test(cmd)) || MAIL_MARKER.test(cmd))
  }
}

// EMAILGATESUBST1116: a send command built by process substitution, a here-string, a stdin heredoc or xargs is
// refused as unverifiable. Twin of unverifiable_send_construction in hooks/outgoing-copy-gate.py, where the boundary
// is written out; unverifiable-construction-cases.json binds the two. gateDecision calls it before the send checks.
// EMAILGATEPIPESH1116: a send whose command text a producer pipes or hands to a shell is refused the same way (the
// producers are listed at the python twin).
const UNVERIFIABLE_HINT = /<<|<\(|=\(|xargs|parallel|\||\$\(|`/
const UV_PIPE_OUT = '__GATEPIPEOUT__'
const UV_PIPE_IN = '__GATEPIPEIN__'
const UV_GROUP_OPEN = '__GATEGROUPOPEN__'
const UV_GROUP_CLOSE = '__GATEGROUPCLOSE__'
const UV_CMDSUBST = /^__GATECMDSUBST(\d+)__$/
const UV_SUBST_ARG = /[\s;&|(](?:eval|-[a-zA-Z]*c[a-zA-Z]*)[ \t]+$/ // an unquoted `$(` right after it
const UV_PAR_REPL = /\{[^{}\s]*\}/g // parallel's replacement strings ({}, {.}, {1}, ...)
const UV_PAR_ARGS = [':::', '::::', ':::+', '::::+']
const UV_WORDSUBST = /__GATEWORDSUBST(\d+)__/g // EMAILGATEPIPESH1116 R1: a substitution in a producer word
const UV_PRODUCER_SKIP = ['{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', 'command', 'builtin',
  'nohup', 'exec', 'env']
const UV_SUBST_SCANS = 64 // substitutions after eval / -c read per command; one more cannot be told (bounds the time)
const UV_COPIERS = ['cat', 'tee'] // a program whose standard output is its standard input
const UV_MARK = /^__GATE(HEREDOC|PROCSUBST)(\d+)__$/
const UV_STDIN_PATHS = ['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']
const UV_FD_PATH = /^\/(?:dev\/fd|proc\/self\/fd)\/\d+$/
const UV_WHOLE_EXPANSION = /^\s*(?:\$(?:\w+|\{[^}]*\}|\([\s\S]*\)|[@*#?$!-])|`[\s\S]*`)\s*$/
const UV_PROBE_ADDR = 'x@unverifiable.invalid'
const UV_RCPT_FLAG = /^--(?:to?|cc?|bcc?|b|mail-rcpt)$/ // with argparse prefixes; curl's recipient
const UV_RCPT_GLUED = /^--(?:to?|cc?|bcc?|b|mail-rcpt)=/
const UV_POSITIONAL = /\$(?:[0-9@*]|\{[0-9@*]\})/g
const XARGS_SHORT_VAL = 'adEIJLnPRsS'
const XARGS_SHORT_OPT = 'eil'
const XARGS_SHORT_FLAG = '0oprtx'
const XARGS_LONG_VAL = ['arg-file', 'delimiter', 'max-args', 'max-procs', 'max-chars', 'process-slot-var']
const XARGS_LONG_FLAG = ['null', 'no-run-if-empty', 'interactive', 'verbose', 'exit', 'open-tty', 'show-limits', 'help',
  'version', 'eof', 'max-lines', 'replace']
const uvTokens = (cmd) => segmentsTokens(stripShellComments(cmd))

function uvMark(cmdIn, texts) {
  let cmd = ''
  let last = 0
  for (const g of heredocMatches(cmdIn, UV_HEREDOC_OPEN, 4)) {
    const [g0, g1, tag] = g
    texts.push(['heredoc', g0.slice(g1.length + 1, g0.length - tag.length)])
    const head = /<<-?\s*(['"]?)\w+\1/.exec(g1)
    const sep = /(?:^|[\s;&|(])\d+$/.test(cmdIn.slice(0, g.index)) ? '' : ' ' // `0<<TAG` keeps its fd
    cmd += cmdIn.slice(last, g.index) + `${sep}<< __GATEHEREDOC${texts.length - 1}__` + g1.slice(head.index + head[0].length)
    last = g.index + g0.length
  }
  cmd += cmdIn.slice(last)
  const out = [] // pieces as in the python twin: slicing the tail off one growing string copies all of it each time
  let q = null
  const parens = [] // 's' for an open `$(`, 'g' for a group `(`: which `)` closes a group
  let scans = 0 // substitution scans after eval / -c, each up to the end of the command: bounded
  let cmdStart = 0 // where the current simple command starts in `out` (R1)
  const starts = []
  const first = new Map()
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) { out.push(ch + cmd[++i]); continue }
      if (ch === q) q = null
      out.push(ch)
      continue
    }
    if (ch === '"' && cmd.slice(i + 1, i + 3) === '$(' && uvSubstArg(out)) {
      // EMAILGATEPIPESH1116: a whole `"$(...)"` right after eval / a -c flag (python twin)
      const end = ++scans <= UV_SUBST_SCANS ? uvCloseParen(cmd, i + 3) : -2
      if (end > 0 && end < cmd.length && cmd[end] === '"') {
        texts.push(['cmdsubst', cmd.slice(i + 3, end - 1)])
        out.push(` __GATECMDSUBST${texts.length - 1}__ `)
        i = end
        continue
      }
      if (end === -2) { // past the scan bound: cannot be told
        texts.push(['cmdsubst', null])
        out.push(` __GATECMDSUBST${texts.length - 1}__ `)
      }
    }
    if (ch === "'" || ch === '"') { q = ch; out.push(ch); continue }
    if (ch === '\\' && i + 1 < cmd.length) { out.push(ch + cmd[++i]); continue }
    if (ch === '`') {
      // EMAILGATEPIPESH1116 R1: an unquoted backquote pair after eval / a -c flag, or in a producer's word
      const kind = uvSubstArg(out) ? 'cmdsubst' : uvProducerContext(out, cmdStart, first) ? 'wordsubst' : null
      if (kind) {
        let j = i + 1
        while (j < cmd.length && cmd[j] !== '`') j += cmd[j] === '\\' ? 2 : 1
        texts.push([kind, j < cmd.length ? cmd.slice(i + 1, j) : null])
        out.push(kind === 'cmdsubst' ? ` __GATECMDSUBST${texts.length - 1}__ ` : `__GATEWORDSUBST${texts.length - 1}__`)
        i = j
        continue
      }
      out.push(ch)
      cmdStart = out.length
      continue
    }
    if (ch === '&' && ((i > 0 && '<>'.includes(cmd[i - 1])) || cmd[i + 1] === '>')) continue // R1: `2>&1`, `&>f`
    if (ch === ';' || ch === '&' || ch === '\n') { out.push(ch); cmdStart = out.length; continue }
    if (ch === '#' && (i === 0 || ' \t\n;&|('.includes(cmd[i - 1]))) {
      while (i < cmd.length && cmd[i] !== '\n') out.push(cmd[i++]) // a comment: an apostrophe in it opens no quote
      i--
      continue
    }
    if (ch === '|' && !(i > 0 && cmd[i - 1] === '>')) {
      if (cmd[i + 1] === '|') { out.push('||'); i++; cmdStart = out.length; continue }
      // a pipe: the segment before it ends in UV_PIPE_OUT, the one after it starts with UV_PIPE_IN
      out.push(` ${UV_PIPE_OUT} | ${UV_PIPE_IN} `)
      if (cmd[i + 1] === '&') i++
      cmdStart = out.length
      continue
    }
    if (cmd[i + 1] === '(' && (ch === '<' || (ch === '=' && (i === 0 || ' \t\n;&|(<'.includes(cmd[i - 1]))))) {
      let depth = 1
      let j = i + 2
      let iq = null
      while (j < cmd.length && depth > 0) {
        const c = cmd[j++]
        if (iq) { if (c === iq) iq = null; continue }
        if (c === "'" || c === '"') iq = c
        else if (c === '(') depth++
        else if (c === ')') depth--
      }
      texts.push(['procsubst', depth === 0 ? cmd.slice(i + 2, j - 1) : null])
      out.push(` __GATEPROCSUBST${texts.length - 1}__ `)
      i = j - 1
      continue
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      // EMAILGATEPIPESH1116: right after eval / a -c flag the substitution's inner command is recorded (python twin)
      if (uvSubstArg(out)) {
        const end = ++scans <= UV_SUBST_SCANS ? uvCloseParen(cmd, i + 2) : -1 // past the bound: cannot tell
        texts.push(['cmdsubst', end > 0 ? cmd.slice(i + 2, end - 1) : null])
        out.push(` __GATECMDSUBST${texts.length - 1}__ `)
      } else if (uvProducerContext(out, cmdStart, first)) {
        // EMAILGATEPIPESH1116 R1: an unquoted substitution in an echo / printf word (python twin)
        const end = uvCloseParen(cmd, i + 2)
        texts.push(['wordsubst', end > 0 ? cmd.slice(i + 2, end - 1) : null])
        out.push(`__GATEWORDSUBST${texts.length - 1}__`)
        i = end > 0 ? end - 1 : cmd.length
        continue
      }
      parens.push('s')
      starts.push(cmdStart)
      out.push('$(')
      i++
      cmdStart = out.length
      continue
    }
    if (ch === '(') { parens.push('g'); out.push(`( ${UV_GROUP_OPEN} `); cmdStart = out.length; continue }
    if (ch === ')' && parens.length) {
      if (parens.pop() === 'g') { out.push(`) ${UV_GROUP_CLOSE} `); cmdStart = out.length; continue }
      cmdStart = starts.length ? starts.pop() : out.length
    }
    out.push(ch)
  }
  return out.join('')
}

// EMAILGATEPIPESH1116 R1: see _uv_producer_context in hooks/outgoing-copy-gate.py
function uvProducerContext(out, start, cache) {
  if (cache.has(start)) return cache.get(start)
  const text = out.slice(start).join('')
  let words = text.split(/\s+/).filter(Boolean)
  while (words.length && (UV_PRODUCER_SKIP.includes(words[0]) || /^[A-Za-z0-9_]+=/.test(words[0]))) words = words.slice(1)
  // the substitution in the command name itself (no complete name before it) makes no producer
  cache.set(start, words.length > 0 && (words.length > 1 || /\s$/.test(text)) && ['echo', 'printf'].includes(basename(words[0])))
  return cache.get(start)
}

function uvSubstArg(out) {
  const tail = out.slice(-64).join('')
  return UV_SUBST_ARG.test((out.length <= 64 && tail.length <= 64 ? ' ' : 'x') + tail.slice(-64))
}

function uvCloseParen(s, jIn) {
  let depth = 1
  let j = jIn
  let iq = null
  while (j < s.length && depth > 0) {
    const c = s[j++]
    if (iq) { if (c === iq) iq = null; continue }
    if (c === "'" || c === '"') iq = c
    else if (c === '(') depth++
    else if (c === ')') depth--
  }
  return depth === 0 ? j : -1
}

function uvProducedText(inner) {
  if (inner == null) return null
  let segs
  try { segs = uvTokens(inner) } catch { return null }
  if (segs.length !== 1 || !segs[0].length) return null
  const printed = uvPrinted(segs[0])
  return printed ? printed.text : null
}

// EMAILGATEPIPESH1116: { text } an echo / printf command prints (text null: cannot be computed); null when the
// command is no echo / printf or prints nothing (`printf -v`). Twin of _uv_printed.
function uvPrinted(all) {
  const prog = basename(all[0])
  let words = all.slice(1)
  if (prog === 'echo') {
    while (words.length && /^-[neE]+$/.test(words[0])) words = words.slice(1)
    const text = words.join(' ')
    return { text: text.includes('\\') ? null : text }
  }
  if (prog !== 'printf') return null
  if (words.length && words[0] === '--') words = words.slice(1)
  if (!words.length || words[0].startsWith('-v')) return null
  const fmt = words[0].replaceAll('\\n', '\n').replaceAll('\\t', '\t')
  const specs = [...fmt.matchAll(/%([\s\S]|$)/g)].map((m) => m[1])
  if (fmt.includes('\\') || specs.some((s) => s !== 's' && s !== '%')) return { text: null }
  const args = words.slice(1)
  const n = specs.filter((s) => s === 's').length
  const fill = (chunk) => {
    let k = 0
    return fmt.replace(/%([s%])/g, (_m, c) => (c === '%' ? '%' : (chunk[k++] ?? '')))
  }
  if (n === 0 || !args.length) return { text: fill([]) }
  // the format repeated far beyond the command's own length: not computed (time bound)
  const total = (ws) => ws.reduce((a, w) => a + w.length, 0)
  if (Math.ceil(args.length / n) * (fmt.length - 2 * n) + total(args) > 2 * total(words) + 4096) return { text: null }
  let text = ''
  for (let k = 0; k < args.length; k += n) text += fill(args.slice(k, k + n))
  return { text }
}

function uvText(word, texts) {
  const m = UV_MARK.exec(word ?? '')
  if (!m) return { marked: false, text: null }
  const [kind, text] = texts[Number(m[2])]
  return { marked: true, text: kind === 'procsubst' ? uvProducedText(text) : text }
}

function uvStdinAndArgs(rest, texts, pipeFeed = null) {
  let feed = pipeFeed // what a pipe brings in; a redirection overrides it
  const args = []
  for (let i = 0; i < rest.length;) {
    const t = rest[i]
    const nxt = rest[i + 1] ?? ''
    const m = /^(\d*)(<<<)([\s\S]*)$/.exec(t) || /^(\d*)(<<-?)([\s\S]*)$/.exec(t) || /^(\d*)(<)([\s\S]*)$/.exec(t)
    if (m) {
      const target = m[3] || nxt
      if (m[1] === '' || m[1] === '0') {
        if (m[2] === '<<<') feed = { text: target }
        else {
          const r = uvText(target, texts)
          feed = (r.marked || m[2] !== '<') ? { text: r.text } : { file: true }
        }
      }
      i += m[3] ? 1 : 2
      continue
    }
    const o = /^(\d*|&)>>?\|?([\s\S]*)$/.exec(t)
    if (o) { i += o[2] ? 1 : 2; continue }
    args.push(t)
    i++
  }
  return { feed, args }
}

function uvProgramSource(kind, prog, args) {
  if (kind === 'sh') {
    let i = 0
    let forced = false
    while (i < args.length) {
      const t = args[i]
      if (t === '--' || t === '-') { i++; break }
      if (t === '--rcfile' || t === '--init-file') { i += 2; continue }
      if (t.startsWith('--')) { i++; continue }
      if ((t[0] === '-' || t[0] === '+') && t.length > 1) {
        if (t[0] === '-' && t.slice(1).includes('c')) return { src: 'string', word: args[i + 1] ?? '' }
        forced = forced || (t[0] === '-' && t.slice(1).includes('s'))
        i += /[oO]/.test(t.slice(1)) ? 2 : 1
        continue
      }
      break
    }
    return forced || i >= args.length ? { src: 'stdin' } : { src: 'file', word: args[i] }
  }
  if (kind === 'src') {
    const words = args.filter((t) => t !== '--')
    return words.length ? { src: 'file', word: words[0] } : { src: null }
  }
  if (kind === 'py') {
    const { script, stdin } = pythonScriptOperand(args)
    if (script != null) return { src: 'file', word: script }
    if (stdin || !args.some((t) => /^-[cm]/.test(t))) return { src: 'stdin' }
    return { src: null }
  }
  if (args.some((t) => ['-e', '-p', '--eval', '--print'].includes(t) || t.startsWith('--eval=') || t.startsWith('--print='))) {
    return { src: null }
  }
  const script = nodeScriptOperand(prog, args)
  return script != null ? { src: 'file', word: script } : { src: 'stdin' }
}

function uvProgramTextSends(kind, text, cwd, depth, texts) {
  if (text == null || UV_WHOLE_EXPANSION.test(text)) return true // cannot be told: counts as a send
  if (kind === 'sh' || kind === 'src') {
    return isSendInvocation(text) || scriptRunSends(text, cwd) || (depth < SHELL_C_DEPTH && uvSends(text, cwd, depth + 1, texts))
  }
  return heredocBodySends(text, kind)
}

// Dani's #2842 review B1: see _uv_copier_output in hooks/outgoing-copy-gate.py.
// EMAILGATEPIPESH1116: a copier also passes on the text a producer pipes in.
function uvCopierOutput(head, texts, pipeFeed = null) {
  const prog = basename(head[0])
  if (!UV_COPIERS.includes(prog)) return null
  const { feed, args } = uvStdinAndArgs(head.slice(1), texts, pipeFeed)
  if (!feed || feed.file) return null
  if (prog === 'cat' && args.some((a) => !a.startsWith('-'))) return null // a file operand: the output is not only the stdin
  return feed
}

// EMAILGATEPIPESH1116: see _uv_head_output, _uv_join and _uv_subst_sends in hooks/outgoing-copy-gate.py.
function uvHeadOutput(head, texts, pipeFeed = null) {
  let prog = basename(head[0])
  let rest = head.slice(1)
  while (prog === 'builtin' && rest.length) { prog = basename(rest[0]); rest = rest.slice(1) }
  if (prog === 'echo' || prog === 'printf') {
    const words = uvResolveWords(uvStdinAndArgs(rest, texts).args, texts)
    return words == null ? { text: null } : uvPrinted([prog, ...words])
  }
  return uvCopierOutput(head, texts, pipeFeed)
}

// EMAILGATEPIPESH1116 R1: see _uv_resolve_words and _uv_wordsubst_sends in hooks/outgoing-copy-gate.py
function uvResolveWords(words, texts) {
  const out = []
  for (const w of words) {
    const ks = [...w.matchAll(UV_WORDSUBST)].map((m) => Number(m[1]))
    if (!ks.length) { out.push(w); continue }
    const vals = ks.map((k) => (texts[k].length > 2 ? texts[k][2].text : null))
    if (vals.some((v) => v == null)) return null
    let x = 0
    const r = w.replace(UV_WORDSUBST, () => vals[x++].replace(/\n+$/, '').replace(/\s+/g, ' '))
    if (/^__GATEWORDSUBST\d+__$/.test(w)) out.push(...r.split(/\s+/).filter(Boolean))
    else out.push(r)
  }
  return out
}

function uvWordsubstSends(k, cwd, depth, texts) {
  const entry = texts[k]
  if (entry.length > 2) return false
  if (entry[1] == null) { texts[k] = ['wordsubst', null, { text: null }]; return false }
  if (depth >= SHELL_C_DEPTH) { texts[k] = ['wordsubst', entry[1], { text: null }]; return true } // nested beyond the bound
  const outs = []
  if (uvSends(entry[1], cwd, depth + 1, texts, outs)) return true
  texts[k] = ['wordsubst', entry[1], uvJoin(outs) ?? { text: null }]
  return false
}

function uvJoin(feeds) {
  if (!feeds.length) return null
  if (feeds.some((f) => f.text == null)) return { text: null }
  return { text: feeds.map((f) => f.text).join('\n') }
}

function uvSubstSends(words, cwd, depth, texts) {
  const m = UV_CMDSUBST.exec(words[0])
  if (!m && words.length !== 1) return false
  const s = words[0].trim()
  let inner
  if (m) inner = texts[Number(m[1])][1]
  else if (s.length > 1 && s[0] === '`' && s[s.length - 1] === '`' && !s.slice(1, -1).includes('`')) inner = s.slice(1, -1)
  else if (s.startsWith('$(') && s.endsWith(')') && uvCloseParen(s, 2) === s.length) inner = s.slice(2, -1)
  else return false
  if (inner == null) return true // an unbalanced substitution: cannot be told
  const outs = []
  if (uvSends(inner, cwd, depth + 1, texts, outs)) return true
  const out = uvJoin(outs)
  return out != null && uvProgramTextSends('sh', out.text, cwd, depth, texts)
}

function uvHead(head, cwd, depth, texts, pipeFeed = null) {
  let prog = basename(head[0])
  let rest = head.slice(1)
  while (prog === 'builtin' && rest.length) { prog = basename(rest[0]); rest = rest.slice(1) }
  if (prog === 'eval') {
    return depth < SHELL_C_DEPTH && rest.length > 0 && (uvSubstSends(rest, cwd, depth, texts) ||
      uvSends(rest.join(' '), cwd, depth + 1, texts))
  }
  const kind = WRAPPER_SHELL.test(prog) ? 'sh' : (prog === 'source' || prog === '.') ? 'src'
    : PYTHON.test(prog) ? 'py' : (NODEISH.test(prog) && prog.toLowerCase() !== 'npx') ? 'js' : null
  if (!kind) return false
  const { feed, args } = uvStdinAndArgs(rest, texts, pipeFeed)
  let { src, word } = uvProgramSource(kind, prog, args)
  if (src === 'file') {
    const r = uvText(word, texts)
    if (r.marked) return uvProgramTextSends(kind, r.text, cwd, depth, texts)
    if (UV_FD_PATH.test(word) && !UV_STDIN_PATHS.includes(word)) return true // another descriptor: its feed is not read here
    if (!UV_STDIN_PATHS.includes(word)) return false
    src = 'stdin'
  }
  if (src === 'string') {
    return kind === 'sh' && depth < SHELL_C_DEPTH && (uvSubstSends([word], cwd, depth, texts) ||
      uvSends(word, cwd, depth + 1, texts))
  }
  if (src !== 'stdin' || !feed || feed.file) return false
  return uvProgramTextSends(kind, feed.text, cwd, depth, texts)
}

const uvShellWord = (w) => (/^[A-Za-z0-9_@%+=:,./$-]+$/.test(w) ? w : "'" + w.replaceAll("'", "'\\''") + "'")

// memoized on (index, replace string): a run of unknown options costs linear time (Dani's #2842 review R1)
function uvXargsTemplates(words, replIn = null, jIn = 0, memo = new Map()) {
  const key = `${jIn}\u0000${replIn}`
  if (memo.has(key)) return memo.get(key)
  const out = []
  let repl = replIn
  let j = jIn
  while (j < words.length) {
    const t = words[j]
    if (t === '--') { j++; break }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      const name = eq < 0 ? t.slice(2) : t.slice(2, eq)
      if (name === 'replace') repl = eq < 0 ? '{}' : t.slice(eq + 1)
      if (eq < 0 && XARGS_LONG_VAL.includes(name)) { j += 2; continue }
      if (eq < 0 && !XARGS_LONG_FLAG.includes(name)) out.push(...uvXargsTemplates(words, repl, j + 2, memo))
      j++
      continue
    }
    if (t.startsWith('-') && t.length > 1) {
      let step = 1
      for (let k = 1; k < t.length; k++) {
        const c = t[k]
        if (XARGS_SHORT_VAL.includes(c) || XARGS_SHORT_OPT.includes(c)) {
          let val = t.slice(k + 1)
          if (!val && XARGS_SHORT_VAL.includes(c)) { val = words[j + 1] ?? ''; step = 2 }
          if (c === 'I' || c === 'J' || c === 'i') repl = val || '{}'
          break
        }
        if (!XARGS_SHORT_FLAG.includes(c)) { out.push(...uvXargsTemplates(words, repl, j + 2, memo)); break }
      }
      j += step
      continue
    }
    break
  }
  const seen = new Map()
  for (const [t, r] of [...out, [words.slice(j), repl]]) seen.set(JSON.stringify([t, r]), [t, r])
  memo.set(key, [...seen.values()])
  return memo.get(key)
}

function uvXargsSends(words, cwd, texts, parallel = false) {
  for (const [raw, replIn] of uvXargsTemplates(words)) {
    let template = uvStdinAndArgs(raw, texts).args // a redirection there is xargs' own
    let repl = replIn
    if (parallel) { // EMAILGATEPIPESH1116: see _uv_xargs_sends
      const cut = template.findIndex((w) => UV_PAR_ARGS.includes(w))
      template = (cut < 0 ? template : template.slice(0, cut)).map((w) => w.replace(UV_PAR_REPL, '{}'))
      if (!repl && template.some((w) => w.includes('{}'))) repl = '{}'
    }
    if (!template.length) continue
    if (isSendInvocation(template.map(uvShellWord).join(' '))) return true // the template program is itself a send
    let hit
    let filled
    if (repl) {
      hit = template.some((w, i) => (w.includes(repl) && i > 0 && UV_RCPT_FLAG.test(template[i - 1])) || (UV_RCPT_GLUED.test(w) && w.includes(repl)))
      filled = template.map((w) => w.replaceAll(repl, UV_PROBE_ADDR))
    } else {
      hit = UV_RCPT_FLAG.test(template[template.length - 1])
      filled = [...template, UV_PROBE_ADDR]
    }
    if (hit) {
      const line = filled.map(uvShellWord).join(' ')
      if (isSendInvocation(line) || scriptRunSends(line, cwd)) return true
    }
    for (const h of commandHeads(template)) {
      if (!h || !h.length || !WRAPPER_SHELL.test(basename(h[0]))) continue
      let k = -1
      for (let x = 1; x < h.length; x++) if (SHELL_C_FLAG.test(h[x])) { k = x; break }
      if (k < 0) continue
      if (k === h.length - 1) {
        if (!repl) return true // the -c program itself comes from the input: cannot be told
        continue
      }
      let text = h[k + 1]
      if (repl && text.trim() === repl) return true // the -c program is the input line: cannot be told
      if (repl) text = text.replaceAll(repl, UV_PROBE_ADDR)
      text = text.replace(UV_POSITIONAL, UV_PROBE_ADDR)
      if (isSendInvocation(text) || scriptRunSends(text, cwd)) return true
    }
  }
  return false
}

// `outs` (EMAILGATEPIPESH1116), when given, collects the producer outputs written at the command's top level
function uvSends(cmd, cwd, depth, texts, outs = null) {
  let segments
  try { segments = uvTokens(uvMark(cmd, texts)) } catch { return false } // unparseable: isSendInvocation's legacy fallback judges it
  let pipeFeed = null // what the previous segment writes into the pipe, when it is a producer
  const frames = [] // the producer outputs of each open group, innermost last
  let carry = null // a pipe into a `( ... )` group reaches its first command
  for (let toks of segments) {
    let feedIn = toks[0] === UV_PIPE_IN ? pipeFeed : null
    pipeFeed = null
    const pipesOut = toks[toks.length - 1] === UV_PIPE_OUT
    let closed = false
    let groupOut = null
    if (toks[0] === UV_GROUP_OPEN) { frames.push([]); feedIn = carry }
    carry = null
    if (toks[0] === UV_GROUP_CLOSE) { closed = true; groupOut = frames.length ? uvJoin(frames.pop()) : null }
    toks = toks.filter((t) => t !== UV_PIPE_IN && t !== UV_PIPE_OUT && t !== UV_GROUP_OPEN && t !== UV_GROUP_CLOSE)
    if (toks.length && toks[0] === '{') { frames.push([]); toks = toks.slice(1) }
    if (toks.length && toks[0] === '}' && !closed) {
      closed = true
      groupOut = frames.length ? uvJoin(frames.pop()) : null
      toks = toks.slice(1)
    }
    let out = null
    if (toks.length) {
      if (toks.some((t) => [...t.matchAll(UV_WORDSUBST)].some((m) => uvWordsubstSends(Number(m[1]), cwd, depth, texts)))) return true
      if (toks[toks.length - 1] === '<' || toks[toks.length - 1] === '=') {
        // a `<(` / `=(` the scanner did not mark (a quote opened in a comment before it): its text is unknown
        texts.push(['procsubst', null])
        toks = [...toks.slice(0, -1), `__GATEPROCSUBST${texts.length - 1}__`]
      }
      for (let i = 0; i < toks.length; i++) {
        const b = basename(toks[i])
        if ((b === 'xargs' || b === 'gxargs' || b === 'parallel') &&
          uvXargsSends(toks.slice(i + 1).filter((w) => !UV_CMDSUBST.test(w)), cwd, texts, b === 'parallel')) return true
      }
      const heads = commandHeads(toks).filter((h) => h && h.length)
      if (heads.some((h) => uvHead(h, cwd, depth, texts, feedIn))) return true
      out = heads.map((h) => uvHeadOutput(h, texts, feedIn)).find((f) => f) ?? null
    } else if (feedIn != null && !closed) {
      carry = feedIn // `x | ( ...`: the pipe ends at the group's `(`
    }
    if (closed) out = groupOut // what is left of the closing segment are redirections
    if (pipesOut) pipeFeed = out
    else if (out != null) {
      if (frames.length) frames[frames.length - 1].push(out)
      else if (outs != null) outs.push(out)
    }
  }
  return false
}

export function unverifiableSendConstruction(cmd, cwd = process.cwd(), depth = 0) {
  if (typeof cmd !== 'string' || !UNVERIFIABLE_HINT.test(cmd)) return false
  return uvSends(cmd, cwd, depth, [])
}

// SCRIPTSENDGATE1020: a sender script under any name. isSendInvocation knows a
// Python sender only by the file name send.py, so `python3 helden_send.py --to
// x@y.hu < body.txt` -- a self-written SMTP script, the usual way a mail goes
// out on this fleet -- was no send for this gate (measured 2026-10-20). Cheap,
// local signals close it for the sub-agents. A run is a send when:
//   1. an interpreter (python, node, tsx, bun, deno) or a directly executed
//      script is given an e-mail address after --to / --cc / --bcc. This holds
//      with no script file too (`python3 -m pkg`, `python3 -c ...`);
//   2. the script file IMPORTS a mail library: an import statement of the
//      python SMTP modules (smtplib, aiosmtplib, yagmail), or a require /
//      import of nodemailer for a node script. A bare mention (a comment, a
//      mock, a regex like this file's own) is no import and passes;
//   3. one level of local helper modules imported by the script, resolved
//      next to it, imports one (`from mailhelper import send_mail`);
//   4. a shell `-c` string (sh, bash, zsh, dash) runs one of the above.
// A directly executed file (`./x`, `/abs/x`, `x.py`) is read as python or node
// by its #! line, else by its extension; an extensionless file without a
// python/node #! line is not judged.
// Deliberately NOT part of isSendInvocation: that function is the shared
// contract with the main agent's python gates (send-invocation-cases.json),
// and on the main agent the owner's single approval in the chat is the rule
// (owner decision, 2026-10-20). This narrowing is for the sub-agent hard gate
// only, where every recognised Bash send is denied anyway.
// Not seen, on purpose (docs/security-hardening.md lists them): mail sent
// without one of these libraries (Gmail API client, an HTTP mail API, raw
// socket SMTP, perl/ruby), a script read from stdin or named through a
// variable, a script reached after `cd dir &&` (resolved against the session
// cwd), helpers past the first level, an import after the first 1 MiB, and
// code assembled at runtime.
const PY_MAIL_MODULE = String.raw`(?:(?:aio)?smtplib|yagmail)`
const PY_MAIL_IMPORT = new RegExp(
  String.raw`^[ \t]*(?:import[ \t]+[^\n#]*\b${PY_MAIL_MODULE}\b|from[ \t]+${PY_MAIL_MODULE}\b[^\n]*\bimport\b)` +
  String.raw`|\bimport_module\(\s*['"]${PY_MAIL_MODULE}['"]`,
  'm',
)
const NODE_MAIL_MODULE = String.raw`['"]nodemailer['"]`
const NODE_MAIL_IMPORT = new RegExp(
  String.raw`\brequire\s*\(\s*${NODE_MAIL_MODULE}\s*\)|^[ \t]*import\b[^\n]*${NODE_MAIL_MODULE}|\bimport\s*\(\s*${NODE_MAIL_MODULE}\s*\)`,
  'm',
)
// MAILGATESCRIPT1027 R2: groups: 1 = X and 2 = NAMES of `from X import NAMES`, 3 = NAMES of `import NAMES`
const PY_LOCAL_IMPORT = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b(?:[ \t]*\(?[ \t]*([\w., \t]+))?|import[ \t]+([\w., \t]+))/gm
// MAILGATESCRIPT1027 R1: `export ... from './x'` (an ESM re-export) loads the helper too
// MAILGATESCRIPT1027 R2: a type-only import or export loads nothing
const NODE_LOCAL_IMPORT = /(?:^[ \t]*export(?![ \t]+type[ \t]*(?:\{|\*|[A-Za-z_$][\w$]*[ \t]+from\b))\b[^\n]*?\bfrom\s*|\brequire\s*\(\s*|^[ \t]*import(?![ \t]+type[ \t]*(?:\{|\*|[A-Za-z_$][\w$]*[ \t]+from\b))\b[^\n]*?\bfrom\s*|^[ \t]*import\s*|\bimport\s*\(\s*)['"](\.{1,2}\/[^'"\n]+)['"]/gm
const NODE_EXTS = ['', '.js', '.mjs', '.cjs', '.ts', '/index.js', '/index.mjs', '/index.ts']
const HELPER_LIMIT = 40
const ADDRESS_FLAG = /^--(?:to|cc|bcc)(?:=(.*))?$/
const SCRIPT_FILE = /\.(?:py|mjs|cjs|js|ts)$/i
const SHELL_C_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/
const SCRIPT_READ_LIMIT = 1024 * 1024
const SHEBANG_READ_LIMIT = 512
const SHELL_C_DEPTH = 3

function readScriptHead(path, limit = SCRIPT_READ_LIMIT) {
  let fd = null
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(limit)
    const n = readSync(fd, buf, 0, limit, 0)
    return buf.subarray(0, n).toString('utf-8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
  }
}

// JSCDSEND1104 (Bence 69475, Samu 69478): the python twin's cd handling (outgoing-copy-gate.py _cd_bases,
// MAILGATESCRIPT1027 R1/R2), ported. This twin resolved a relative script under the cwd only, so
// `cd <dir> && python3 send.py` read the cwd's file and a sender in <dir> was no send. The directories a relative
// script may be under: the cwd, and every literal `cd DIR` target of the command (cumulative over chained cds, and
// DIR alone under the cwd). undecidable: some `cd` names a directory that cannot be known here.
const CD_OPTIONS = new Set(['-P', '-L', '-e', '-@'])

function cdBases(cwd, cmdWords) {
  const cwdAbs = typeof cwd === 'string' && isAbsolute(cwd)
  let cur = cwdAbs ? cwd : null
  const bases = cwdAbs ? [cwd] : []
  let undecidable = false
  let i = 0
  while (i < cmdWords.length) {
    const word = cmdWords[i]
    if (word !== 'cd' && word !== 'pushd') { i++; continue }
    i++
    // Samu 69538: pushd DIR changes the directory like cd (its -n is stepped over: a DIR read as a target only adds a
    // candidate); pushd +N / -N rotates the stack, which cannot be known here
    while (i < cmdWords.length && (CD_OPTIONS.has(cmdWords[i]) || (word === 'pushd' && cmdWords[i] === '-n'))) i++
    if (i < cmdWords.length && cmdWords[i] === '--') i++ // `--` ends the options: the next word is DIR
    const d = i < cmdWords.length ? cmdWords[i] : null
    const tilde = d !== null && (d === '~' || d.startsWith('~/'))
    if (!d || d === '-' || (d.startsWith('~') && !tilde) || UNDECIDABLE_PATH.test(d)
      || (word === 'pushd' && /^[+-]\d+$/.test(d))) { undecidable = true; cur = null; continue }
    let next
    if (tilde) next = join(homedir(), d.slice(1))
    else if (isAbsolute(d)) next = d
    else if (cur !== null) next = join(cur, d)
    else {
      // after an undecidable cd: where DIR is cannot be known, but DIR under the cwd is still one candidate (Samu 69648)
      if (cwdAbs) bases.push(join(cwd, d))
      undecidable = true; cur = null; continue
    }
    bases.push(next)
    if (!tilde && !isAbsolute(d) && cwdAbs) bases.push(join(cwd, d))
    cur = next
  }
  return { bases: [...new Set(bases.map((b) => resolve(b)))], undecidable }
}

// A relative script-shaped operand and a cd that cannot be resolved: what runs cannot be known (a send).
function relativeUnderUndecidableCd(script, cwd, cmdWords) {
  if (!script || isAbsolute(script) || script === '~' || script.startsWith('~/')) return false
  if (!(SCRIPT_FILE.test(script) || script.includes('/'))) return false
  return cdBases(cwd, cmdWords).undecidable
}

// Every absolute path the script operand can name: itself when absolute, `~` expanded, a relative one under the
// cwd and under every literal `cd DIR` target of the command. May be empty.
function resolveScriptPaths(script, cwd, cmdWords) {
  if (!script || UNDECIDABLE_PATH.test(script)) return []
  let p = script
  if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1))
  if (isAbsolute(p)) return [p]
  return [...new Set(cdBases(cwd, cmdWords).bases.map((b) => resolve(b, p)))]
}

// EMAILGATEOPT1207: a JS runtime's own options, read per runtime, so the script (and every file or code string the
// runtime loads BEFORE it) is found past them. Before, the first word that started with `-` ended the search for
// node/tsx/ts-node/deno/bun/npx, and a script after any option ran unread. Each runtime's table names the options that
// take no value (b), a value in the same word or the next (v), an optional value after `=` (o), a V8 value that must
// follow `=` (eq), code to scan (code), -p's first operand as code (print), a
// module to load first (pre), an env file whose NODE_OPTIONS loads more (env), a package script to run (run), a file
// this gate does not read that loads code (deny, denyb without a value), and node --test's every-word-is-a-file (multi).
// An option outside the table cannot be read (does it take the next word?), so where the script is cannot be told:
// the run is a send (undecidable). node's lists are its own --help (v22); V8 flags take a value only after `=`
// (measured: `node --stack-size 900 x.js` stops with "illegal value", nothing runs).
function optTable(rows) {
  const m = new Map()
  for (const [kind, names] of rows) for (const n of names.split(/\s+/).filter(Boolean)) m.set(n, kind)
  return m
}
const NODE_OPTS = optTable([
  ['b', `--abort-on-uncaught-exception --allow-addons --allow-child-process --allow-wasi --allow-worker --build-snapshot
    --completion-bash --cpu-prof --disable-sigusr1 --disable-wasm-trap-handler
    --disallow-code-generation-from-strings --enable-etw-stack-walking --enable-fips --enable-network-family-autoselection
    --enable-source-maps --entry-url --experimental-addon-modules --experimental-async-context-frame
    --experimental-eventsource --experimental-import-meta-resolve --experimental-inspector-network-resource
    --experimental-network-inspection --experimental-permission --experimental-print-required-tla
    --experimental-require-module --experimental-test-coverage --experimental-test-module-mocks
    --experimental-transform-types --experimental-vm-modules --experimental-webstorage --experimental-worker-inspection
    --expose-gc --force-context-aware --force-fips --force-node-api-uncaught-exceptions-policy --frozen-intrinsics
    --heap-prof --help --huge-max-old-generation-size --insecure-http-parser --interactive
    --interpreted-frames-native-stack --jitless --no-addons --no-deprecation --no-experimental-detect-module
    --no-experimental-fetch --no-experimental-global-customevent --no-experimental-global-navigator
    --no-experimental-global-webcrypto --no-experimental-repl-await --no-experimental-require-module
    --no-experimental-sqlite --no-experimental-strip-types --no-experimental-websocket
    --no-extra-info-on-fatal-exception --no-force-async-hooks-checks --no-global-search-paths
    --no-network-family-autoselection --no-warnings --node-memory-debug --openssl-legacy-provider
    --openssl-shared-config --pending-deprecation --permission --preserve-symlinks --preserve-symlinks-main --prof
    --prof-process --report-compact --report-exclude-env --report-exclude-network --report-on-fatalerror
    --report-on-signal --report-uncaught-exception --test-force-exit --test-only --test-update-snapshots
    --throw-deprecation --tls-max-v1.2 --tls-max-v1.3 --tls-min-v1.0 --tls-min-v1.1 --tls-min-v1.2 --tls-min-v1.3
    --trace-atomics-wait --trace-deprecation --trace-env --trace-env-js-stack --trace-env-native-stack --trace-exit
    --trace-promises --trace-sigint --trace-sync-io --trace-tls --trace-uncaught --trace-warnings --track-heap-objects
    --use-bundled-ca --use-env-proxy --use-openssl-ca --use-system-ca --v8-options --version --watch
    --watch-preserve-output --zero-fill-buffers --experimental-strip-types --experimental-detect-module
    --experimental-sqlite --experimental-websocket --experimental-fetch --experimental-repl-await
    --expose-internals --allow-natives-syntax --harmony --no-opt --trace-gc -h -i -v`],
  // --check parses the script without running it; the modules it preloads DO run (measured, node 22)
  ['check', '-c --check'],
  ['v', `--allow-fs-read --allow-fs-write --conditions --cpu-prof-dir --cpu-prof-interval --cpu-prof-name
    --diagnostic-dir --disable-proto --disable-warning --dns-result-order --experimental-default-type
    --experimental-sea-config --experimental-test-isolation --heap-prof-dir --heap-prof-interval --heap-prof-name
    --heapsnapshot-near-heap-limit --heapsnapshot-signal --icu-data-dir --input-type --inspect-port --debug-port
    --inspect-publish-uid --localstorage-file --max-http-header-size --max-old-space-size-percentage
    --network-family-autoselection-attempt-timeout --redirect-warnings --report-dir --report-directory
    --report-filename --report-signal --secure-heap --secure-heap-min --test-concurrency --test-coverage-branches
    --test-coverage-exclude --test-coverage-functions --test-coverage-include --test-coverage-lines --test-name-pattern
    --test-reporter-destination --test-shard --test-skip-pattern --test-timeout --title --tls-cipher-list --tls-keylog
    --trace-event-categories --trace-event-file-pattern --trace-require-module --unhandled-rejections
    --use-largepages --v8-pool-size --watch-kill-signal --watch-path -C`],
  ['o', '--inspect --inspect-brk --inspect-wait'],
  ['eq', '--max-old-space-size --max-semi-space-size --stack-size --stack-trace-limit'],
  ['code', '-e --eval'],
  ['print', '-p --print'],
  ['printcode', '-pe'],
  ['pre', '-r --require --import --loader --experimental-loader --test-reporter'],
  ['env', '--env-file --env-file-if-exists'],
  ['run', '--run'],
  ['deny', '--experimental-config-file --snapshot-blob --build-snapshot-config --openssl-config'],
  ['denyb', '--experimental-default-config-file'],
  ['multi', '--test'],
])
// tsx hands every option it does not own to node
const TSX_OPTS = new Map([...NODE_OPTS, ...optTable([['b', '--no-cache --no-clear-screen'], ['v', '--tsconfig --include --exclude --ignore'], ['o', '--clear-screen']])])
const TS_NODE_OPTS = optTable([
  ['b', `-h --help -v --version -i --interactive -T --transpile-only -H --compiler-host --files --pretty --skip-project
    --skip-ignore --prefer-ts-exts --log-error --esm --swc --show-config --emit --cwd-mode --script-mode --type-check
    --scope --no-experimental-repl-await`],
  ['v', `-I --ignore -P --project -C --compiler -D --ignore-diagnostics -O --compiler-options --cwd --dir --scope-dir
    --transpiler --experimental-specifier-resolution`],
  ['code', '-e --eval'],
  ['b', '-p --print'], // ts-node's -p only prints the result of --eval
  ['pre', '-r --require'],
])
// deno's lists are `deno run|test|eval --help` (2.9.5); --allow-* / --deny-* take an optional `=` value (read below)
const DENO_OPTS = optTable([
  ['b', `-A --allow-all -q --quiet --unstable --cached-only --no-remote --no-npm --no-config --no-lock --no-prompt
    --no-clear-screen --no-code-cache --use-env-proxy --cpu-prof --cpu-prof-flamegraph --cpu-prof-md -V --version
    --hide-stacktraces --parallel --clean --coverage-raw-data-only --doc --no-run --permit-no-files --sanitize-ops
    --sanitize-resources --trace-leaks -u --update-snapshots -p --print --hmr --open`],
  ['o', `-h --help --check --no-check --reload -r --watch --watch-hmr --watch-exclude --node-modules-dir --vendor --frozen
    --inspect --inspect-brk --inspect-wait --env-file --allow-scripts --permission-set -P --coverage --fail-fast
    --shuffle --changed --v8-flags --ignore-env --ignore-read -R -W -I -N -E -S
    --unsafely-ignore-certificate-errors`],
  ['v', `-c --config --import-map --cert --location --seed --ext --log-level -L --conditions --ignore --filter --reporter
    --junit-path --repeats --retry --shard --related --coverage-threshold --minimum-dependency-age --node-modules-linker
    --cpu-prof-dir --cpu-prof-interval --cpu-prof-name --port --host`],
  ['ov', '--lock'], // measured (deno 2.9.5): the next word is its value unless it is an option
  ['denyb', '--tunnel -t'], // a Deno Deploy tunnel: not measurable offline, its arity is unknown
  ['pre', '--preload --require'],
  ['code', '--eval'],
  ['pre', '--eval-file'],
])
// bun's lists are `bun run --help` and `bun test --help` (1.3.11)
const BUN_OPTS = optTable([
  ['b', `--silent --workspaces --parallel --sequential --no-exit-on-error --watch --hot --no-clear-screen --smol -b --bun
    --cpu-prof --cpu-prof-md --heap-prof --heap-prof-md --if-present --no-install --prefer-offline --prefer-latest
    --expose-gc --no-deprecation --throw-deprecation --zero-fill-buffers --use-system-ca --use-openssl-ca
    --use-bundled-ca --redis-preconnect --sql-preconnect --no-addons --preserve-symlinks --preserve-symlinks-main
    --no-macros --jsx-side-effects --ignore-dce-annotations --no-env-file -h --help -v --version --revision -i
    -u --update-snapshots --todo --only --pass-with-no-tests --concurrent --randomize --coverage --dots --only-failures`],
  ['o', '--inspect --inspect-wait --inspect-brk --bail'],
  ['v', `--elide-lines -F --filter --shell --cpu-prof-name --cpu-prof-dir --cpu-prof-interval --heap-prof-name
    --heap-prof-dir --install --port --conditions --fetch-preconnect --max-http-header-size --dns-result-order --title
    --unhandled-rejections --console-depth --user-agent --cron-title --cron-period --main-fields --extension-order
    --tsconfig-override -d --define --drop --feature -l --loader --jsx-factory --jsx-fragment --jsx-import-source
    --jsx-runtime --env-file --timeout --rerun-each --retry --seed --coverage-reporter --coverage-dir
    -t --test-name-pattern --reporter --reporter-outfile --max-concurrency --path-ignore-patterns`],
  ['pre', '-r --preload --require --import'],
  ['code', '-e --eval -p --print'],
  ['cfg', '-c --config'], // measured (bun 1.3.11): a value only after `=` (its preload runs); alone it takes no word
  ['cwd', '--cwd'],
])
const NPX_OPTS = optTable([
  ['b', `-y --yes --no --no-install --ignore-existing -q --quiet --silent --offline --prefer-offline --prefer-online
    --workspaces --include-workspace-root --legacy-peer-deps --no-audit --no-fund -v --version -h --help`],
  ['v', '-p --package --prefix --registry --cache --userconfig --loglevel -w --workspace'],
  ['sh', '-c --call'],
  ['deny', '--node-options'],
])
const BUN_TEST_ONLY = new Set(['--timeout', '--rerun-each', '--retry', '--seed', '--coverage-reporter', '--coverage-dir', '-t',
  '--test-name-pattern', '--reporter', '--reporter-outfile', '--max-concurrency', '--path-ignore-patterns'])
const BUN_RUN_ONLY = new Set(['--elide-lines', '-F', '--filter', '--shell'])
export const RUNTIME_OPTS = { node: NODE_OPTS, nodejs: NODE_OPTS, tsx: TSX_OPTS, 'ts-node': TS_NODE_OPTS, deno: DENO_OPTS, bun: BUN_OPTS, npx: NPX_OPTS }
const DENO_SCRIPT_SUBS = new Set(['run', 'serve'])
const DENO_FILES_SUBS = new Set(['test', 'bench'])
const DENO_QUIET_SUBS = new Set(['compile', 'check', 'fmt', 'lint', 'info', 'doc', 'install', 'uninstall', 'upgrade',
  'cache', 'completions', 'types', 'coverage', 'init', 'jupyter', 'publish', 'add', 'remove', 'outdated', 'clean', 'help'])
const BUN_QUIET_SUBS = new Set(['install', 'i', 'add', 'a', 'remove', 'rm', 'update', 'pm', 'build', 'init', 'create',
  'upgrade', 'link', 'unlink', 'outdated', 'publish', 'patch', 'patch-commit', 'info', 'why', 'audit', 'completions', 'repl'])
const NPX_RUNNERS = new Set(['tsx', 'ts-node', 'node'])
// -i / --interactive makes these run the first script word instead of the -e / -p code (node 22.22.2, ts-node 10.9.2)
const INTERACTIVE_RUNNERS = new Set(['node', 'nodejs', 'tsx', 'ts-node'])

// A package script name, not a path: `bun run dev`, `bun dev`.
const scriptNameWord = (w) => !w.includes('/') && !SCRIPT_FILE.test(w) && !/\.[cm]?[jt]sx?$/i.test(w) && w !== '.'

// What a JS runtime command line loads and runs:
//   { scripts, multi, code, shell, preloads, envFiles, runNames, inner: {prog, rest} | null, undecidable, why }
const REDIR_OP = /^(?:\d*|&)(?:>>?|<|>&|<&|>\||&>>?)$/
const REDIR_ATTACHED = /^(?:\d*|&)(?:>>?|<|>&|<&|>\||&>>?)\S/
// The words of a command with its redirections taken out (`> out.log`, `2>&1`, `2>/dev/null`): they are no operand.
function withoutRedirections(words) {
  const out = []
  for (let i = 0; i < words.length; i++) {
    if (REDIR_OP.test(words[i])) { i++; continue }
    if (REDIR_ATTACHED.test(words[i])) continue
    out.push(words[i])
  }
  return out
}

// node and nodejs drop the value of --print=<value> and read the option as a bare --print (measured on node 22.22.2):
// the next word is then its code unless it is an option, and the options after that word are read too. The older
// reading (the value is the code, the next word ends the options) is judged as well, so no verdict gets laxer: the
// result is the union of both, and a disagreement on test mode (it changes how scripts are judged) is undecidable.
export function runtimeArgs(progIn, restIn, nested = 0) {
  const a = runtimeArgsReading(progIn, restIn, nested, true)
  const prog = basename(progIn)
  if ((prog !== 'node' && prog !== 'nodejs') || !restIn.some((w) => w.startsWith('--print='))) return a
  const b = runtimeArgsReading(progIn, restIn, nested, false)
  for (const k of ['scripts', 'code', 'shell', 'preloads', 'envFiles', 'runNames', 'configs']) a[k].push(...b[k])
  if (b.undecidable && !a.undecidable) { a.undecidable = true; a.why = b.why }
  if (a.multi !== b.multi && !a.undecidable) { a.undecidable = true; a.why = 'the readings of --print=<value> disagree on --test' }
  return a
}

function runtimeArgsReading(progIn, restIn, nested, valueAsCode) {
  const prog = basename(progIn)
  const rest = withoutRedirections(restIn)
  const out = { scripts: [], multi: false, code: [], shell: [], preloads: [], envFiles: [], runNames: [], configs: [], cwdOpt: null,
    inner: null, undecidable: false, why: '' }
  const table = RUNTIME_OPTS[prog]
  if (!table) return out
  const stop = (why) => { out.undecidable = true; out.why = why; return out }
  let sub = null
  let evalGiven = false
  let printMode = false
  let checkOnly = false
  let interactive = false
  let printCode = false
  let i = 0
  const positionals = []
  while (i < rest.length) {
    const t = rest[i]
    if (t === '--') { i++; positionals.push(...rest.slice(i)); break }
    if (t === '-' || !t.startsWith('-')) {
      if (sub === null && positionals.length === 0) {
        // a subcommand word, read before the script; its own options follow it
        if (prog === 'tsx' && t === 'watch') { sub = t; i++; continue }
        if (prog === 'deno' && (DENO_SCRIPT_SUBS.has(t) || DENO_FILES_SUBS.has(t) || ['eval', 'repl', 'task', 'x'].includes(t))) { sub = t; i++; continue }
        if (prog === 'deno' && DENO_QUIET_SUBS.has(t)) return out
        if (prog === 'bun' && (t === 'run' || t === 'test' || t === 'x' || t === 'exec')) { sub = t; i++; continue }
        if (prog === 'bun' && BUN_QUIET_SUBS.has(t)) return out
      }
      // node stops reading options at its first operand; the words after it are the script's own
      positionals.push(...rest.slice(i))
      break
    }
    const eq = t.startsWith('--') ? t.indexOf('=') : -1
    let name = eq > 0 ? t.slice(0, eq) : t
    if ((prog === 'node' || prog === 'nodejs' || prog === 'tsx') && name.startsWith('--')) name = '--' + name.slice(2).replace(/_/g, '-')
    let kind = table.get(name)
    if (kind === undefined && name.startsWith('--no-') && table.get('--' + name.slice(5)) === 'b') kind = 'b'
    if (kind === undefined && prog === 'deno' && /^--(?:unstable-[\w-]+)$/.test(name)) kind = 'b'
    if (kind === undefined && prog === 'deno' && /^--(?:allow|deny)-[\w-]+$/.test(name)) kind = 'o'
    if (kind === undefined && (prog === 'node' || prog === 'nodejs' || prog === 'tsx') && /^--no-[\w-]+$/.test(name) && table.get('--' + name.slice(5)) !== undefined) kind = 'b'
    if (kind === undefined) return stop(`unknown option ${name}`)
    if ((name === '-i' || name === '--interactive') && INTERACTIVE_RUNNERS.has(prog)) interactive = true
    // a V8 flag reads its value only after `=`; without one node stops before anything runs, so nothing is lost
    if (kind === 'eq') { if (eq < 0) return stop(`${name} without =`); i++; continue }
    // measured (bun 1.3.11): a test option's value is read only by `bun test`, a run option's only outside it; elsewhere
    // the option takes no word, so the gate cannot tell which word is the script
    if (prog === 'bun' && (sub === 'test' ? BUN_RUN_ONLY : BUN_TEST_ONLY).has(name)) return stop(`${name} outside its bun subcommand`)
    if (kind === 'ov') { i += eq < 0 && rest[i + 1] !== undefined && !rest[i + 1].startsWith('-') ? 2 : 1; continue }
    if (kind === 'cfg' && eq < 0) { i++; continue }
    if (kind === 'b' || kind === 'o' || kind === 'multi' || kind === 'print' || kind === 'denyb' || kind === 'check') {
      if (kind === 'multi') out.multi = true
      if (kind === 'check') checkOnly = true
      if (kind === 'print') {
        printMode = true
        // measured (tsx 4.21.0): tsx takes the value of --print=<value> as its code (the only reading runtimeArgs asks
        // of it); node and nodejs drop it and read a bare --print (see runtimeArgs). The value is judged as code in both
        // readings.
        if (eq > 0) out.code.push(t.slice(eq + 1))
        if (eq > 0 && valueAsCode) evalGiven = true
        // measured (node 22.22.2): -p / --print takes the next word as its code unless that word is an option
        else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('-')) { out.code.push(rest[i + 1]); printCode = true; i++ }
      }
      if (kind === 'denyb') return stop(`${name} loads a file this gate does not read`)
      i++
      continue
    }
    let val
    if (eq > 0) { val = t.slice(eq + 1); i++ } else { val = rest[i + 1]; i += 2 }
    if (val === undefined) break
    if (kind === 'code' || kind === 'printcode') { out.code.push(val); evalGiven = true; if (kind === 'printcode') printMode = true }
    else if (kind === 'pre') out.preloads.push(...(name === '--eval-file' ? val.split(',') : [val]))
    else if (kind === 'env') out.envFiles.push(val)
    else if (kind === 'run') out.runNames.push(val)
    else if (kind === 'sh') out.shell.push(val)
    else if (kind === 'cfg') out.configs.push(val)
    else if (kind === 'cwd') out.cwdOpt = val
    else if (kind === 'deny') return stop(`${name} loads a file this gate does not read`)
  }
  if (prog === 'npx') {
    const pkg = positionals[0]
    if (pkg === undefined) return out
    const bin = pkg.replace(/^(@?[^@]+)@.*$/, '$1')
    if (NPX_RUNNERS.has(bin) && nested < 2) out.inner = { prog: bin, rest: positionals.slice(1) }
    return out
  }
  if (prog === 'deno' && sub === 'eval') { if (positionals.length) out.code.push(positionals[0]); return out }
  if (prog === 'deno' && (sub === 'task' || sub === 'x')) { if (sub === 'task' && positionals.length) out.runNames.push(positionals[0]); return out }
  if (prog === 'deno' && sub === 'repl') return out
  if (prog === 'bun' && sub === 'exec') { if (positionals.length) out.shell.push(positionals[0]); return out }
  if (prog === 'bun' && sub === 'x') {
    const bin = (positionals[0] ?? '').replace(/^(@?[^@]+)@.*$/, '$1')
    if (NPX_RUNNERS.has(bin) && nested < 2) out.inner = { prog: bin, rest: positionals.slice(1) }
    return out
  }
  // -e / --eval and -p <code>: the words after them are the code's arguments, nothing more runs
  // with -i / --interactive the first script word runs instead of the code (measured on node 22.22.2, ts-node 10.9.2)
  if (checkOnly || (evalGiven && !interactive)) return out
  // a bare -p / --print (an option or `--` follows it) has no code: node, nodejs and tsx run the first script word as
  // a script, as without it (measured on node 22.22.2), so only -p <code> stops here; the word is still judged as code
  // too, as before, so no verdict gets laxer
  if (printMode && printCode && !interactive) return out
  if (printMode && !interactive && positionals.length) out.code.push(positionals[0])
  const files = out.multi || (prog === 'deno' && DENO_FILES_SUBS.has(sub)) || (prog === 'bun' && sub === 'test')
  if (files) { out.multi = true; out.scripts.push(...positionals.filter((w) => w !== '-' && !w.startsWith('-'))); return out }
  const first = positionals[0]
  if (first === undefined || first === '-') return out
  if (prog === 'bun' && scriptNameWord(first)) { out.runNames.push(first); return out }
  out.scripts.push(first)
  return out
}

// The first script a runtime runs, or null (kept for the uv reader).
function nodeScriptOperand(prog, rest) {
  let a = runtimeArgs(prog, rest)
  if (a.inner) a = runtimeArgs(a.inner.prog, a.inner.rest, 1)
  return a.undecidable ? null : (a.scripts[0] ?? null)
}

// A module a runtime loads first: a path is judged like the script; a package name is an installed module, not read
// here (as `python -m`); a data: URL is code; a variable is undecidable (a send).
function dataUrlCode(spec) {
  const m = /^data:([^,]*),([\s\S]*)$/i.exec(spec)
  if (!m) return null
  try {
    return /;base64$/i.test(m[1]) ? Buffer.from(m[2], 'base64').toString('utf-8') : decodeURIComponent(m[2])
  } catch {
    return null
  }
}
function preloadSends(spec, prog, cwd, readScript, cmdWords, addressed) {
  if (/^data:/i.test(spec)) {
    const code = dataUrlCode(spec)
    return code === null || codeStringSends(code, 'js')
  }
  let p = spec
  if (/^file:/i.test(p)) {
    try { p = fileURLToPath(p) } catch { return true }
  } else if (!(p === '.' || p === '..' || p.startsWith('./') || p.startsWith('../') || isAbsolute(p) || p === '~'
      || p.startsWith('~/') || UNDECIDABLE_PATH.test(p))) {
    return false
  }
  return scriptOperandSends(p, prog, 'node', cwd, readScript, cmdWords, addressed)
}

// --env-file: a NODE_OPTIONS line in it is read like the command line's own options
const ENV_NODE_OPTIONS = /^[ \t]*(?:export[ \t]+)?NODE_OPTIONS[ \t]*=[ \t]*(.*)$/gm
function unquoteEnvValue(v) {
  const s = v.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1)
  return s.replace(/[ \t]+#.*$/, '')
}
function nodeOptionsSends(value, cwd, readScript, depth, cmdWords, addressed) {
  const words = value.split(/\s+/).filter(Boolean)
  if (!words.length) return false
  const a = runtimeArgs('node', words)
  // NODE_OPTIONS holds options only: an operand in it cannot be read as one
  if (a.undecidable || a.scripts.length || a.runNames.length) return true
  return optionLoadsSend(a, 'node', cwd, readScript, depth, cmdWords, addressed)
}
function envFileSends(file, cwd, readScript, depth, cmdWords, addressed) {
  if (UNDECIDABLE_PATH.test(file)) return true
  for (const path of resolveScriptPaths(file, cwd, cmdWords)) {
    const text = readScript(path)
    if (text === null) continue
    for (const m of text.matchAll(ENV_NODE_OPTIONS)) {
      if (depth >= SHELL_C_DEPTH || nodeOptionsSends(unquoteEnvValue(m[1]), cwd, readScript, depth + 1, cmdWords, addressed)) return true
    }
  }
  return false
}

// --run / bun run NAME / deno task NAME: the package script's command line is judged like a typed one
function packageScriptSends(name, cwd, readScript, depth, cmdWords) {
  if (UNDECIDABLE_PATH.test(name)) return true
  for (const base of cdBases(cwd, cmdWords).bases) {
    for (const [file, field] of [['package.json', 'scripts'], ['deno.json', 'tasks']]) {
      const text = readScript(join(base, file))
      if (text === null) continue
      let line
      try {
        const v = JSON.parse(text)?.[field]?.[name]
        line = typeof v === 'string' ? v : typeof v?.command === 'string' ? v.command : null
      } catch {
        return true // a manifest that cannot be read names a script that cannot be known
      }
      if (line === null) continue
      if (depth >= SHELL_C_DEPTH) return true
      if (isSendInvocation(line, depth + 1, base) || scriptRunSends(line, base, readScript, depth + 1)) return true
    }
  }
  return false
}

// Everything a runtime loads besides its script: code strings, shell commands, preloaded modules, env files, scripts.
function optionLoadsSend(a, prog, cwd, readScript, depth, cmdWords, addressed) {
  if (a.code.some((c) => codeStringSends(c, 'js'))) return true
  for (const s of a.shell) {
    if (depth >= SHELL_C_DEPTH) return true
    if (isSendInvocation(s, depth + 1, cwd) || scriptRunSends(s, cwd, readScript, depth + 1, cmdWords)) return true
  }
  if (a.preloads.some((p) => preloadSends(p, prog, cwd, readScript, cmdWords, addressed))) return true
  if (a.envFiles.some((f) => envFileSends(f, cwd, readScript, depth, cmdWords, addressed))) return true
  return a.runNames.some((n) => packageScriptSends(n, cwd, readScript, depth, cmdWords))
}

const NODE_OPTIONS_WORD = /^NODE_OPTIONS=([\s\S]*)$/
const BUN_OPTIONS_WORD = /^BUN_OPTIONS=([\s\S]*)$/

// EMAILGATEOPT1207 (Dani 91432 F1): NODE_OPTIONS set on this command line (VAR=.. cmd, env VAR=.., export VAR=..) is read
// by every node process the command starts, also one a package manager, npx or a tool starts (measured: npx runs the
// preload in its own process and in the child). Its modules are judged whatever program heads the command.
function envOptionsSend(cwd, readScript, depth, cmdWords) {
  const addressed = !FAIL_CLOSED_NEEDS_ADDRESS || cmdWords.includes(SUBST_MARK) || runIsAddressed([], cmdWords)
  for (const w of cmdWords) {
    const m = NODE_OPTIONS_WORD.exec(w)
    if (m && nodeOptionsSends(m[1], cwd, readScript, depth, cmdWords, addressed)) return true
  }
  return false
}

// EMAILGATEOPT1207 (Dani 91432 F2): bun's own preloads besides -r / --preload: BUN_OPTIONS on the command line (read
// like bun's options), and the `preload` list of a bunfig.toml (--config FILE, else ./bunfig.toml where bun runs, and
// the user's $XDG_CONFIG_HOME/.bunfig.toml / ~/.bunfig.toml). Measured on bun 1.3.11: both run before the script.
// The one shape read (Dani 38742): a bare `preload` key whose value is a "..." string or an array of them, the strings
// without a backslash or "]", the array without a comment. Measured on bun 1.3.11: a comment holding "]", a quoted key,
// a triple-quoted literal, a \u escape and a "]" in a string all ran. A `preload` word left outside this shape (a
// whole-line comment aside) is code this reader cannot know: a send.
// Round 4 (Samu 91612, Dani 91614): a key can be spelled without the word, only through a \ escape in a quoted key
// ("pre\u006coad"). Measured on bun 1.3.11, every one ran the preload: top level, under [test], as a dotted key, in a
// one-line or multi-line inline table (test = { "pre\u006coad" = [...] }, the key AFTER the first =), and with the
// = on the next line. So a backslash anywhere outside a whole-line comment is a send too, checked before the word.
// The shape read above holds no backslash, so nothing this reader reads is lost by it.
const BUNFIG_PRELOAD = /^[ \t]*preload[ \t]*=[ \t]*("[^"\\\]\n]*"|\[(?:[ \t\r\n,]|"[^"\\\]\n]*")*\])/gm
function bunfigSends(file, cwd, readScript, cmdWords, addressed) {
  const text = readScript(file)
  if (text === null) return false
  // Round 5 (Dani): a multi-line string hides lines from the whole-line comment rule and a triple-quoted value
  // from the shape read; bun 1.3.11 ran both. A triple quote anywhere is a send.
  if (/"""|'''/.test(text)) return true
  if (!/\bpreload\b|\\/.test(text)) return false
  let rest = text
  for (const m of text.matchAll(BUNFIG_PRELOAD)) {
    rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length)
    for (const q of m[1].matchAll(/"([^"\n]*)"/g)) {
      const p = q[1].startsWith('./') || q[1].startsWith('../') ? join(dirname(file), q[1]) : q[1]
      if (preloadSends(p, 'bun', cwd, readScript, cmdWords, addressed)) return true
    }
  }
  return /\bpreload\b|\\/.test(rest.replace(/^[ \t]*#.*$/gm, ''))
}
function bunLoadsSend(a, cwd, readScript, depth, cmdWords, addressed) {
  for (const w of cmdWords) {
    const m = BUN_OPTIONS_WORD.exec(w)
    if (!m) continue
    const o = runtimeArgs('bun', m[1].split(/\s+/).filter(Boolean))
    // BUN_OPTIONS holds options only: an operand in it cannot be read as one
    if (o.undecidable || o.scripts.length || o.runNames.length) return true
    if (optionLoadsSend(o, 'bun', cwd, readScript, depth, cmdWords, addressed)) return true
    a = { ...a, configs: [...a.configs, ...o.configs] }
  }
  if (a.configs.length) {
    return a.configs.some((c) => UNDECIDABLE_PATH.test(c)
      || resolveScriptPaths(c, cwd, cmdWords).some((p) => bunfigSends(p, cwd, readScript, cmdWords, addressed)))
  }
  const { bases } = cdBases(cwd, cmdWords)
  const home = [process.env.XDG_CONFIG_HOME, homedir()].filter(Boolean).map((d) => join(d, '.bunfig.toml'))
  return [...bases.map((b) => join(b, 'bunfig.toml')), ...home].some((p) => bunfigSends(p, cwd, readScript, cmdWords, addressed))
}

// EMAILGATEOPT1207 (Dani 91432 F3): package-manager runners. bunx is `bun x`; npm exec / npm x read npx's options;
// pnpm exec / dlx read pnpm's own (pnpm help exec / dlx, pnpm 10.32.1), -c (shell mode) runs the words as a shell line;
// yarn is not installed here, so it has no option table: any yarn option with exec / dlx is undecidable. An option a table does not know hides
// which program runs: undecidable (a send).
const PKG_RUNNER = /^(bunx|pnpm|yarn|npm)$/i
export const PNPM_OPTS = optTable([
  ['b', `--color --no-color --aggregate-output -h --help --no-reporter-hide-prefix --parallel -r --recursive
    --report-summary -c --shell-mode --stream --use-stderr -w --workspace-root --fail-if-no-match -s --silent
    -v --version`],
  ['v', `-C --dir --loglevel --resume-from -F --filter --filter-prod --changed-files-ignore-pattern --test-pattern
    --allow-build --package --reporter --workspace-concurrency`],
])
export function pkgRunnerArgs(progIn, rest) {
  const prog = basename(progIn).toLowerCase()
  const out = { inner: null, shell: [], undecidable: false, why: '' }
  const stop = (why) => { out.undecidable = true; out.why = why; return out }
  const runs = (words) => words.some((w) => ['exec', 'dlx', 'x'].includes(w))
  if (prog === 'bunx') {
    const a = runtimeArgs('bun', ['x', ...rest])
    return { inner: a.inner, shell: [], undecidable: a.undecidable, why: a.why }
  }
  const words = withoutRedirections(rest)
  const table = prog === 'npm' ? NPX_OPTS : prog === 'pnpm' ? PNPM_OPTS : new Map()
  // pnpm and npm take options before and after their command; collect them, find the command and its operands
  const opts = []
  const positionals = []
  let shellMode = false
  for (let i = 0; i < words.length; i++) {
    const t = words[i]
    if (t === '--') { positionals.push(...words.slice(i + 1)); break }
    if (!t.startsWith('-') || t === '-') {
      positionals.push(t)
      // past the command and the program word, the rest belongs to the program
      if (positionals.length >= 2 && ['exec', 'dlx', 'x'].includes(positionals[0])) { positionals.push(...words.slice(i + 1)); break }
      continue
    }
    const eq = t.startsWith('--') ? t.indexOf('=') : -1
    const name = eq > 0 ? t.slice(0, eq) : t
    const kind = table.get(name)
    if (kind === undefined) return runs(words) ? stop(`unknown ${prog} option ${name}`) : out
    if (prog === 'pnpm' && (name === '-c' || name === '--shell-mode')) shellMode = true
    if (kind === 'v' && eq < 0) { opts.push(t); if (words[i + 1] !== undefined) opts.push(words[i + 1]); i++; continue }
    if (kind === 'sh') { if (eq > 0) out.shell.push(t.slice(eq + 1)); else { out.shell.push(words[i + 1] ?? ''); i++ } continue }
    if (kind === 'deny') return stop(`${name} loads code this gate does not read`)
    opts.push(t)
  }
  const sub = positionals[0]
  const runWords = positionals.slice(1)
  if (prog === 'npm') {
    if (sub !== 'exec' && sub !== 'x') return out
    const a = runtimeArgs('npx', [...opts, ...(runWords.length ? ['--', ...runWords] : [])])
    return { inner: a.inner, shell: [...out.shell, ...a.shell], undecidable: a.undecidable, why: a.why }
  }
  if (prog === 'pnpm' && sub !== 'exec' && sub !== 'dlx') return out
  if (prog === 'yarn') {
    if (sub !== 'exec' && sub !== 'dlx') return out
    if (sub === 'exec') { out.shell.push(runWords.join(' ')); return out }
  }
  if (shellMode) { out.shell.push(runWords.join(' ')); return out }
  const bin = (runWords[0] ?? '').replace(/^(@?[^@]+)@.*$/, '$1')
  if (NPX_RUNNERS.has(bin)) out.inner = { prog: bin, rest: runWords.slice(1) }
  return out
}
function pkgRunSends(prog, rest, cwd, readScript, depth, cmdWords, addressed) {
  const p = pkgRunnerArgs(prog, rest)
  if (p.undecidable) return true
  if (optionLoadsSend({ code: [], shell: p.shell, preloads: [], envFiles: [], runNames: [] }, 'node', cwd, readScript, depth, cmdWords, addressed)) return true
  if (!p.inner) return false
  if (addressFlagGiven(rest)) return true
  return runtimeRunSends(p.inner.prog, p.inner.rest, cwd, readScript, depth, cmdWords, addressed, 1)
}

// The NODEISH branch of headRunsSenderScript.
function runtimeRunSends(prog, rest, cwd, readScript, depth, cmdWords, addressed, nested = 0) {
  const a = runtimeArgs(prog, rest, nested)
  if (a.undecidable) return true
  // NODE_OPTIONS on the command line is judged in scriptRunSends, for every program (Dani 91432 F1)
  if (a.cwdOpt !== null) cmdWords = [...cmdWords, 'cd', a.cwdOpt] // bun --cwd DIR: the script and bunfig.toml are read there
  if (optionLoadsSend(a, prog, cwd, readScript, depth, cmdWords, addressed)) return true
  // a bun command that runs code (a script, a package script, code, tests, a runner) loads bun's preloads first
  const bunRuns = a.scripts.length || a.runNames.length || a.code.length || a.shell.length || a.preloads.length || a.multi || a.inner
  if (prog === 'bun' && bunRuns && bunLoadsSend(a, cwd, readScript, depth, cmdWords, addressed)) return true
  if (a.inner) {
    if (addressFlagGiven(rest)) return true
    return runtimeRunSends(a.inner.prog, a.inner.rest, cwd, readScript, depth, cmdWords, addressed, nested + 1)
  }
  // MAILGATESCRIPT1027 R1: npx with another package than the tsx / ts-node / node runner form is no script run
  if (prog === 'npx') return false
  if (addressFlagGiven(rest)) return true
  return a.scripts.some((s) => (a.multi && UNDECIDABLE_PATH.test(s) && !s.includes('$')
    ? addressed // a test-file pattern the runner expands itself: as a missing script
    : scriptOperandSends(s, prog, 'node', cwd, readScript, cmdWords, addressed)))
}

// COPYSUBST1116 (Marveen 4114): a recipient value the gate cannot read as text (a substitution, also the flattened
// $__SUBST__ word, a variable, an ANSI-C $'..' string, a backtick) may be any address; see the python twin
const nonliteralValue = (val) => val.includes('$') || val.includes('`')
// argparse takes any unambiguous prefix of a long option, so `--bc x@y` is --bcc to the program
const ADDRESS_FLAG_ABBREV = /^--(to?|cc?|b(?:cc?)?)(?:=([\s\S]*))?$/
const FLAT_SUBST_WORD = '$__SUBST__'
function addressFlagGiven(rest) {
  for (let i = 0; i < rest.length; i++) {
    const m = ADDRESS_FLAG_ABBREV.exec(rest[i])
    if (!m) continue
    const nxt = rest[i + 1] ?? ''
    let val = m[2] ?? nxt
    if (m[2] === '' && nxt === FLAT_SUBST_WORD) val = nxt // `--to=$(..)` flattened: the word is set apart by a space
    // the one-letter prefixes count an address only: `--c "$CFG"` is too often no recipient
    if (val.includes('@') || (m[1].length > 1 && nonliteralValue(val))) return true
  }
  return false
}

// ENVOPTHEAD1104: the program an `env` #! line runs; -u, -C and -P take a value, NAME=VALUE is skipped.
// Bence 69552: a #! line's env words go through the same env option parser as a command line's (see the python twin)
function shebangEnvProgram(words) {
  const progs = commandHeads(['env', ...words.filter(Boolean)]).filter((h) => h && h.length).map((h) => basename(h[0]))
  return progs.find((p) => PYTHON.test(p) || (NODEISH.test(p) && p !== 'npx')) ?? progs[0] ?? ''
}

// 'py' | 'node' | null from a #! line (`#!/usr/bin/python3`, `#!/usr/bin/env -S node`).
function shebangKind(text) {
  const m = /^#!\s*(\S+)([^\n]*)/.exec(text ?? '')
  if (!m) return null
  let prog = basename(m[1])
  if (prog === 'env' || prog === 'genv') prog = basename(shebangEnvProgram(m[2].trim().split(/\s+/)))
  if (PYTHON.test(prog)) return 'py'
  if (NODEISH.test(prog) && prog !== 'npx') return 'node'
  return null
}

// One level of local helpers: modules the script imports, resolved next to it.
function localHelperPaths(path, text, kind) {
  // MAILGATESCRIPT1027 R1: next to the script and, for a symlinked entry, next to its real path
  const dirs = [dirname(path)]
  try {
    const real = dirname(realpathSync(path))
    if (!dirs.includes(real)) dirs.push(real)
  } catch { /* lexical directory only */ }
  // MAILGATESCRIPT1027 R2: the limit applies per directory, so a symlinked entry's real-path helpers are looked at
  const lists = []
  for (const dir of dirs) {
    const out = []
    if (kind === 'py') {
      for (const m of text.matchAll(PY_LOCAL_IMPORT)) {
        if (m[1] && m[1].startsWith('.')) {
          const rest = m[1].replace(/^\.+/, '')
          let base = dir
          for (let i = 0; i < m[1].length - rest.length - 1; i++) base = dirname(base)
          const rels = rest ? [rest.split('.').join('/')] : (m[2] ?? '').split(',').map((n) => n.trim().split(/\s+/)[0])
          for (const rel of rels) {
            if (rel) out.push(join(base, `${rel}.py`), join(base, rel, '__init__.py'))
          }
          continue
        }
        const names = m[1] ? [m[1]] : (m[3] || '').split(',').map((n) => n.trim().split(/\s+/)[0])
        for (const name of names) {
          if (!name || name.startsWith('.')) continue
          const rel = name.split('.').join('/')
          out.push(join(dir, `${rel}.py`), join(dir, rel, '__init__.py'))
        }
      }
    } else {
      for (const m of text.matchAll(NODE_LOCAL_IMPORT)) {
        for (const ext of NODE_EXTS) out.push(resolve(dir, m[1] + ext))
      }
    }
    lists.push([...new Set(out)].filter((p) => p !== path).slice(0, HELPER_LIMIT))
  }
  return [...new Set(lists.flat())]
}

// MAILGATEAPIB1027: a script file's (or helper's) text: the mail imports, the web mail APIs, and a CALL that runs a
// mail program (a process-starting call whose first argument, a string or a list's first item, starts with
// sendmail, msmtp or swaks; read on the raw text). See _FILE_EXEC_SENDER in hooks/outgoing-copy-gate.py for why
// not the looser code-string rule. Mirrors _text_sends there.
// Samu 50995 N1: the call is found on the MASKED text (a call shape quoted inside a prose literal is blanked there),
// its first argument is read from the RAW text at the same position. The masker keeps the length in code points,
// not in UTF-16 units, so the position is carried over in code points.
const FILE_EXEC_CALL = new RegExp(
  String.raw`(?:\bsubprocess\.(?:run|call|check_call|check_output|Popen)|\bos\.(?:system|popen)|\bexec(?:File)?(?:Sync)?|\bspawn(?:Sync)?)\s*\(`, 'g')
const FILE_EXEC_ARG = new RegExp(
  String.raw`^\s*\[?\s*['"` + '`' + String.raw`](?:[^'"` + '`' + String.raw`\s]*\/)?(?:sendmail|msmtp|swaks)(?=['"` + '`' + String.raw`\s])`)
function fileExecSends(raw, masked) {
  // not expected; the raw text is then judged alone, which errs toward a send
  if (Array.from(raw).length !== Array.from(masked).length) masked = raw
  const width = (s, i) => (s.codePointAt(i) > 0xffff ? 2 : 1)
  let at = 0 // the same code point in the masked text and
  let rawAt = 0 // in the raw one
  for (const m of masked.matchAll(FILE_EXEC_CALL)) {
    for (const end = m.index + m[0].length; at < end;) {
      at += width(masked, at)
      rawAt += width(raw, rawAt)
    }
    if (FILE_EXEC_ARG.test(raw.slice(rawAt))) return true
  }
  return false
}
const textSends = (raw, masked, imports) =>
  imports.test(masked) || webMailSends(masked) || fileExecSends(raw, masked)
function fileSends(path, text, kind, readScript) {
  const imports = kind === 'py' ? PY_MAIL_IMPORT : NODE_MAIL_IMPORT
  const lang = kind === 'py' ? 'py' : 'js'
  if (textSends(text, maskProseLiterals(text, lang), imports)) return true
  // The helpers are found on the raw text: a helper named only in a docstring is read too, which errs toward a send.
  return localHelperPaths(path, text, kind).some((h) => {
    const t = readScript(h)
    return t !== null && textSends(t, maskProseLiterals(t, lang), imports)
  })
}

// python runs a directory's __main__.py, and a zip app's __main__.py from inside the archive
// (MAILGATEDIRZIP1027). The archive is not unpacked here, so a zip run by python is a send.
const ZIP_MAGIC = 'PK\u0003\u0004'
// JSCDSEND1104: { readable, sends } like the python twin's _judge_candidates for one path.
function judgeScript(path, kind, readScript) {
  let p = path
  let text = readScript(p)
  if (text === null && kind === 'py') {
    p = join(path, '__main__.py')
    text = readScript(p)
  }
  // node runs DIR/package.json "main", else DIR/index.js; a main that cannot be read as named is a send
  if (text === null && kind === 'node') {
    const pkg = readScript(join(path, 'package.json'))
    let main = null
    if (pkg !== null) {
      try { main = JSON.parse(pkg)?.main ?? null } catch { return { readable: true, sends: true } }
    }
    const declared = typeof main === 'string' && main !== ''
    p = declared ? resolve(path, main) : join(path, 'index.js')
    text = readScript(p)
    if (text === null && declared) return { readable: true, sends: true }
  }
  if (text === null) return { readable: false, sends: false }
  if (kind === 'py' && text.includes(ZIP_MAGIC)) return { readable: true, sends: true }
  return { readable: true, sends: fileSends(p, text, kind, readScript) }
}

function scriptFileSends(path, kind, readScript) {
  return judgeScript(path, kind, readScript).sends
}

// Any readable candidate that sends is a send; the candidates are where the script may be (the cwd, each cd target).
function judgeCandidates(paths, kind, readScript) {
  let readable = false
  for (const path of paths) {
    const r = judgeScript(path, kind, readScript)
    if (!r.readable) continue
    readable = true
    if (r.sends) return { readable: true, sends: true }
  }
  return { readable, sends: false }
}

// MAILGATEDIRZIP1027: MOD of `-m MOD` / `-mMOD` among the interpreter options, else null (the Python twin's
// _python_module). `python -m MOD` runs MOD.py or MOD/__main__.py under cwd; an installed module cannot be
// read here, so with no readable candidate it is not a send.
function pythonModule(rest) {
  return pythonArgs(rest).module
}
// JSCDSEND1104 (Samu 69538 / 69623): a run is ADDRESSED when the command names a recipient: --to / --cc / --bcc (any
// value) or an e-mail address anywhere in it. This gate (a hard deny) calls the fail-closed branches (a missing or
// unreadable script) a send ONLY on an addressed run: without an address, a script the gate cannot read is no send (a
// script written and run in one command). MAILGATEBASHC1209: an undecidable cd is no longer among them: after it a
// relative script or -m is a send, addressed or not, as on the main gate. ISSUE2582
// (Samu 72403): an undecidable SCRIPT PATH is no longer among them, it is a send on every run, as on the main gate.
// A READABLE sender is a send either way, as it takes the address from inside. The main agent's approval gate (the
// python twin) keeps the fail-closed branches on every run (its _FAIL_CLOSED_NEEDS_ADDRESS is false): this is the one
// place the two gates differ, and script-run-cases.json holds both verdicts per row (main / sub).
const FAIL_CLOSED_NEEDS_ADDRESS = true
const EMAIL_IN_WORD = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/
function runIsAddressed(rest, cmdWords) {
  return [...rest, ...cmdWords].some((w) => ADDRESS_FLAG.test(w) || EMAIL_IN_WORD.test(w))
}

function pythonModuleSends(module, cwd, readScript, cmdWords = [], addressed = false) {
  if (!/^[\w.]+$/.test(module)) return false
  const rel = module.split('.').join('/')
  const { bases, undecidable } = cdBases(cwd, cmdWords)
  if (undecidable) return true // MAILGATEBASHC1209: a cd that cannot be resolved: a send, addressed or not (as on the main gate)
  const paths = bases.flatMap((b) => [resolve(b, rel + '.py'), resolve(b, rel, '__main__.py')])
  return judgeCandidates(paths, 'py', readScript).sends
}

function headRunsSenderScript(toks, cwd, readScript, depth, cmdWords = []) {
  if (!toks || !toks.length) return false
  const prog = basename(toks[0])
  const rest = toks.slice(1)
  if (WRAPPER_SHELL.test(prog)) {
    if (depth >= SHELL_C_DEPTH) return false
    for (let i = 0; i < rest.length - 1; i++) {
      if (!SHELL_C_FLAG.test(rest[i])) continue
      // COPYSUBST1116: the body as written AND with the double-quote escapes undone (this only adds a verdict)
      const body = rest[i + 1]
      if ([...new Set([body, undoDquoteEscapes(body)])].some((b) => scriptRunSends(b, cwd, readScript, depth + 1, cmdWords))) return true
    }
    return false
  }
  let evalRest = rest
  let isEval = prog === 'eval'
  if (prog === 'builtin' || prog === 'command') {
    // Revizor 4123 L2, 4138 L8: `builtin eval ...`, `builtin command eval ...`, `command -p eval ...`
    let k = 0
    while (k < rest.length && (['builtin', 'command', '--'].includes(rest[k]) || /^-[pvV]+$/.test(rest[k]))) k++
    if (k < rest.length && basename(rest[k]) === 'eval') {
      isEval = true
      evalRest = rest.slice(k + 1)
    }
  }
  if (isEval) {
    // COPYSUBST1116: eval runs its joined words as a command line
    if (evalRest[0] === '--') evalRest = evalRest.slice(1) // Revizor 4123 L2: `eval -- ...`
    if (depth >= SHELL_C_DEPTH || !evalRest.length) return false
    const line = evalRest.join(' ')
    return [...new Set([line, undoDquoteEscapes(line)])].some((b) => scriptRunSends(b, cwd, readScript, depth + 1, cmdWords))
  }
  let script
  let kind
  // the fail-closed branches below fire when `addressed` (see FAIL_CLOSED_NEEDS_ADDRESS)
  // Samu 69648 (3a): after a command-substitution cd, what runs is out of sight even without an address
  const addressed = !FAIL_CLOSED_NEEDS_ADDRESS || cmdWords.includes(SUBST_MARK) || runIsAddressed(rest, cmdWords)
  if (PYTHON.test(prog)) {
    if (addressFlagGiven(rest)) return true // also under -m / -c, where no file is named
    const pa = pythonArgs(rest)
    if (pa.undecidable) return true // EMAILGATEOPT1207: an option this gate cannot read hides where the script is
    // -W category / -X presite modules: python imports them from the script's folder (or the cwd) before the script
    const scriptDirs = pa.script !== null ? resolveScriptPaths(pa.script, cwd, cmdWords).map((p) => dirname(p)) : []
    const importWords = [...cmdWords, ...scriptDirs.flatMap((d) => ['cd', d])]
    if (pa.imports.some((m) => pythonModuleSends(m, cwd, readScript, importWords, addressed))) return true
    if (pa.module) return pythonModuleSends(pa.module, cwd, readScript, cmdWords, addressed)
    script = pa.script
    kind = 'py'
  } else if (NODEISH.test(prog)) {
    // EMAILGATEOPT1207: the runtime's own options are read, so the script is found past them
    return runtimeRunSends(prog, rest, cwd, readScript, depth, cmdWords, addressed)
  } else if (PKG_RUNNER.test(prog)) {
    // EMAILGATEOPT1207 (Dani 91432 F3): bunx / pnpm exec|dlx / yarn dlx|exec / npm exec|x run a runner like npx
    return pkgRunSends(prog, rest, cwd, readScript, depth, cmdWords, addressed)
  } else if (substArtefact(toks[0])) {
    return false // Samu 69682: a piece of a cut command substitution, not a file that runs
  } else if (SCRIPT_FILE.test(toks[0]) || toks[0].includes('/')) {
    // a directly executed file: its #! line picks the interpreter, else its extension; every candidate on its own
    const extKind = /\.py$/i.test(toks[0]) ? 'py' : SCRIPT_FILE.test(toks[0]) ? 'node' : null
    if (relativeUnderUndecidableCd(toks[0], cwd, cmdWords)) return true // MAILGATEBASHC1209: addressed or not
    const addr = addressFlagGiven(rest)
    let readable = false
    for (const path of resolveScriptPaths(toks[0], cwd, cmdWords)) {
      const head = readScript(path, SHEBANG_READ_LIMIT)
      if (head === null) continue
      const k = shebangKind(head) ?? extKind
      if (!k) continue
      if (addr) return true
      readable = true
      if (scriptFileSends(path, k, readScript)) return true
    }
    if (readable) return false
    if (!extKind) return false // no candidate with a kind is readable: a #! line cannot be known, the extension gives none
    // the kind is known and no candidate is readable: fail-closed when addressed (JSCDSEND1104); an undecidable path
    // (`$D/x.py`) always (ISSUE2582, Samu 72403, the same tightening as above)
    return addressed || UNDECIDABLE_PATH.test(toks[0])
  } else {
    return false
  }
  if (script === null) return false
  return scriptOperandSends(script, prog, kind, cwd, readScript, cmdWords, addressed)
}

// The script operand of an interpreter run (also a module a JS runtime preloads by path, EMAILGATEOPT1207).
function scriptOperandSends(script, prog, kind, cwd, readScript, cmdWords, addressed) {
  // ISSUE2582 (Samu 72403): an undecidable SCRIPT PATH (`python3 $X`, `node $D/x.js`, a variable the command does not
  // provably set) is a send on this gate too, addressed or not, as on the main gate. A TIGHTENING: before, an unaddressed
  // one passed here, so `D=$(..); python3 $D/send.py` ran unread. An undecidable cd before a relative script or -m
  // is a send on every run too (MAILGATEBASHC1209).
  if (UNDECIDABLE_PATH.test(script)) return true
  if (relativeUnderUndecidableCd(script, cwd, cmdWords)) return true // MAILGATEBASHC1209: addressed or not
  let paths = resolveScriptPaths(script, cwd, cmdWords)
  if ((prog === 'node' || prog === 'nodejs') && !/\.[^/]*$/.test(basename(script))) {
    // Samu 69538: node loads an extensionless script as X, X.js or X.json; a native X.node addon cannot be read here
    // nodejs is the same runtime as node, so the extensionless-load rule applies to it too.
    if (addressed && paths.some((p) => readScript(p + '.node', SHEBANG_READ_LIMIT) !== null)) return true
    paths = paths.flatMap((p) => [p, p + '.js', p + '.json'])
  }
  const { readable, sends } = judgeCandidates(paths, kind, readScript)
  if (readable) return sends
  // JSCDSEND1104: a missing script is a send when addressed; `bun test` is not
  return addressed && (SCRIPT_FILE.test(script) || script.includes('/'))
}

// Samu 69538: the tokenizer cuts a command substitution out of its word, so `cd $(git rev-parse --show-toplevel)` and a
// backtick cd reach cdBases as a bare `cd` (and the next segment's first word looked like its DIR). Read on the raw
// command: such a cd or pushd is an undecidable cd.
const SUBST_CD = /(?:^|[\s;&|(!{])(?:cd|pushd)(?:\s+-\S*)*\s+["']?[^\s;&|"']*(?:\$\(|`)/
// the undecidable cd word handed on for it; also what tells headRunsSenderScript a substitution cd was seen
const SUBST_MARK = '$CMD_SUBST_CD'

// Samu 69682 (1): the tokenizer does not nest quotes inside a command substitution, so `H="$(cd "$(...)" && pwd)/x"`
// comes out in pieces, and ` && pwd)/x` stood at a segment's head like a file run by path. A head that starts with
// whitespace, or has more `)` than `(`, is such a piece: no file runs under that name. The python twin agrees.
function substArtefact(t) {
  if (/^\s/.test(t)) return true
  let open = 0, close = 0
  for (const ch of t) { if (ch === '(') open++; else if (ch === ')') close++ }
  return close > open
}

// Samu 69682 (2): substitutions whose value is known from a literal path are resolved on the raw command before it is
// tokenized: $(dirname P), $(basename P), $(realpath P), P a literal (quoted or not), nested too. A cd after one is a
// literal cd. With a variable argument ("$0", $VAR, ${VAR}) the substitution becomes an outside variable: the cd is
// undecidable, but no command-substitution mark (a script's own `cd "$(dirname "$0")"` must not be a deny). Any other
// substitution, or one with options, stays as it is.
const DET_SUBST = /\$\(\s*(dirname|basename|realpath)\s+(?:"([^"$`\\]*)"|'([^']*)'|([^\s$`'"()|;&<>*?[\]{}\\]+)|("?)(\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*|[0-9]))\5)\s*\)/
const OUTSIDE_PATH_VAR = '$GATE_OUTSIDE_PATH'
const SAFE_LITERAL = /^[^\s$`'"()|;&<>*?[\]{}\\]+$/
function detSubstValue(fn, p, cwd) {
  if (fn === 'dirname') {
    const s = p.replace(/\/+$/, '') || '/'
    if (s === '/') return '/'
    const i = s.lastIndexOf('/')
    if (i < 0) return '.'
    return s.slice(0, i).replace(/\/+$/, '') || '/'
  }
  if (fn === 'basename') {
    const s = p.replace(/\/+$/, '')
    return s === '' ? '/' : s.split('/').pop()
  }
  const abs = isAbsolute(p) ? p : (typeof cwd === 'string' && isAbsolute(cwd) ? join(cwd, p) : null)
  if (abs === null) return null
  try { return realpathSync(abs) } catch { return resolve(abs) }
}
function resolveDeterministicSubst(cmd, cwd) {
  let s = cmd
  for (let n = 0; n < 16; n++) {
    const m = DET_SUBST.exec(s)
    if (!m) break
    let v
    if (m[6] !== undefined) v = OUTSIDE_PATH_VAR
    else {
      const p = m[2] ?? m[3] ?? m[4]
      v = p === OUTSIDE_PATH_VAR ? OUTSIDE_PATH_VAR : detSubstValue(m[1], p, cwd)
      if (v === null || !(v === OUTSIDE_PATH_VAR || SAFE_LITERAL.test(v))) break
    }
    s = s.slice(0, m.index) + v + s.slice(m.index + m[0].length)
  }
  return s
}

// Samu 69648 (2): a shell comment is no recipient and runs nothing. The python twin's shlex drops an unquoted `#...`;
// this tokenizer kept it, so `cd $WT && python3 -m pytest # ask a@x.hu` was an addressed run here only. Dropped as bash
// does: an unquoted `#` at the start of a word, up to the newline (kept, so the next line is still a command); a
// quoted `#` is text. Run on the command after its heredoc bodies are cut (a body is data, not shell).
function stripShellComments(cmd) {
  let out = ''
  let q = null
  const parens = [] // Bence 69701: 's' for an open $( , 'p' for a plain ( -- which ) closes a command substitution
  let substCloseAt = -1
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) { out += ch + cmd[++i]; continue }
      if (ch === q) q = null
      out += ch
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) { out += ch + cmd[++i]; continue }
    if (ch === "'" || ch === '"') { q = ch; out += ch; continue }
    // a ) that closes a $( ends no word: `$(echo a)#x` is one word (Bence 69701, as the python twin's mask)
    if (ch === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]) || (cmd[i - 1] === ')' && substCloseAt !== i - 1))) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++
      continue
    }
    if (ch === '$' && cmd[i + 1] === '(') { parens.push('s'); out += '$('; i++; continue }
    if (ch === '(') parens.push('p')
    else if (ch === ')' && parens.length && parens.pop() === 's') substCloseAt = i
    out += ch
  }
  return out
}

// Samu 69648 (3a): `D=dir; cd $D` (also `export D=dir`) names a directory the command itself sets. That literal dir is
// handed on as one more cd word, so a script there is read; the `cd $D` itself stays undecidable (the variable may be
// set elsewhere when the assignment does not run). A VAR set only outside the command is not resolved.
const VAR_REF = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/
function assignedCdDirs(segments) {
  const vars = new Map()
  const out = []
  for (const toks of segments) {
    const assigns = toks[0] === 'export' ? toks.slice(1) : toks
    if (assigns.length && assigns.every((t) => ENV_ASSIGN.test(t))) {
      for (const t of assigns) {
        const eq = t.indexOf('=')
        const v = t.slice(eq + 1)
        if (v === '' || UNDECIDABLE_PATH.test(v)) vars.delete(t.slice(0, eq))
        else vars.set(t.slice(0, eq), v)
      }
      continue
    }
    for (let i = 1; i < toks.length; i++) {
      if (toks[i - 1] !== 'cd' && toks[i - 1] !== 'pushd' && !(toks[i - 1] === '--' && (toks[i - 2] === 'cd' || toks[i - 2] === 'pushd'))) continue
      const m = VAR_REF.exec(toks[i])
      const v = m ? vars.get(m[1] ?? m[2]) : undefined
      if (v !== undefined) out.push(v)
    }
  }
  return out
}

// ISSUE2582 (A): `D=/x; python3 $D/a.py` -- a variable the command itself sets to a literal is filled in where its value
// at run time is certain; everything else keeps the variable (today's verdict). The full proof is at the python twin's
// _bind_literal_vars (outgoing-copy-gate.py); the two agree, script-run-cases.json binds them.
// Samu 72415: a block keyword opens / closes a block (an assignment inside one does not bind). Dani (review of #2586):
// the NAME may appear nowhere in the command but in its one assignment and its plain uses; eval / source / `.` / alias /
// autoload / trap in command position (also behind command / builtin / exec / ...) switch the binding off.
const BIND_GLOBAL_BLOCK = new Set(['eval', 'source', '.', 'alias', 'autoload', 'trap'])
const BIND_PRECMD = new Set(['command', 'builtin', 'exec', 'noglob', 'nocorrect', '-', 'nohup', 'nice', 'time'])
const BIND_OPEN = new Set(['if', 'while', 'until', 'case', '{', 'for', 'select'])
const BIND_CLOSE = new Set(['fi', 'done', 'esac', '}'])
const BIND_LEAD = new Set(['then', 'do', 'else', 'elif', '!', 'time'])
function substEnd(cmd, i) {
  // the index just past the `$(...)` or backtick substitution that starts at i (inside double quotes), else -1
  if (cmd[i] === '`') {
    for (let j = i + 1; j < cmd.length; j++) {
      if (cmd[j] === '\\') { j++; continue }
      if (cmd[j] === '`') return j + 1
    }
    return -1
  }
  let depth = 0
  let q = null
  for (let j = i + 1; j < cmd.length; j++) {
    const c = cmd[j]
    if (q) {
      if (c === '\\' && q === '"') { j++; continue }
      if (c === q) q = null
    } else if (c === '\\') j++
    else if (c === "'" || c === '"') q = c
    else if (c === '(') depth++
    else if (c === ')') { depth--; if (depth === 0) return j + 1 }
  }
  return -1
}
const BIND_NAME = /[A-Za-z_][A-Za-z_0-9]*/y
const BIND_LITERAL = /^[^\s$`'"()|;&<>*?[\]{}\\!~#]+$/
const BIND_ASSIGN = /^([A-Za-z_][A-Za-z_0-9]*)(\[[^\]]*\])?(\+?)=/
function bindName(s, at) {
  BIND_NAME.lastIndex = at
  const m = BIND_NAME.exec(s)
  return m ? { name: m[0], end: at + m[0].length } : null
}
function heredocBodySpans(cmd) {
  return heredocMatches(cmd).map((m) => [m.index + m[1].length + 1, m.index + m[0].length - m[2].length])
}
function bindScan(cmd) {
  const spans = heredocBodySpans(cmd)
  const segs = []
  const stack = []
  let depth = 0
  let cur = { words: [], sepBefore: null, depth: 0 }
  let word = null
  let q = null
  const newWord = (pos) => ({ text: '', quoted: false, escaped: false, refs: [], start: pos })
  const endWord = () => { if (word !== null) { cur.words.push(word); word = null } }
  const endSeg = (sep) => {
    endWord()
    cur.sepAfter = sep
    if (cur.words.length) segs.push(cur)
    cur = { words: [], sepBefore: sep, depth }
  }
  const n = cmd.length
  let i = 0
  while (i < n) {
    const span = spans.find(([s]) => s === i)
    if (span) { i = span[1]; continue } // a heredoc body: data, not shell
    const ch = cmd[i]
    if (q === "'") {
      if (ch === "'") q = null
      else word.text += ch // a single-quoted `$D` is the literal text: no ref is recorded, nothing is filled in
      i++
      continue
    }
    if (ch === '\\' && i + 1 < n) { // an escaped `\$D` is literal text too: no ref
      if (word === null) word = newWord(i)
      word.escaped = true // inside "..." a backslash may stay: the value is not certain, never bound
      word.text += cmd[i + 1]
      i += 2
      continue
    }
    if (ch === '$' && i + 1 < n && (cmd[i + 1] === '{' || bindName(cmd, i + 1))) {
      if (word === null) word = newWord(i)
      if (cmd[i + 1] === '{') {
        const m = bindName(cmd, i + 2)
        if (m && cmd[m.end] === '}') {
          if (!':[('.includes(cmd[m.end + 1] ?? 'x')) word.refs.push([m.name, i, m.end + 1]) // zsh modifier / subscript
          word.text += cmd.slice(i, m.end + 1)
          i = m.end + 1
          continue
        }
        word.text += ch // ${D%x}, ${D:-x}, ...: not filled in (and ${D=x} cannot change a D set before)
        i++
        continue
      }
      const m = bindName(cmd, i + 1)
      if (!':[('.includes(cmd[m.end] ?? 'x')) word.refs.push([m.name, i, m.end]) // zsh `$D:h` modifier, `$D[1]` subscript
      word.text += cmd.slice(i, m.end)
      i = m.end
      continue
    }
    if (q === '"') {
      if (ch === '"') q = null
      else if (ch === '`' || cmd.startsWith('$(', i)) {
        const end = substEnd(cmd, i)
        if (end < 0) return null // an unclosed substitution: not read here
        // a quoted "$(...)" runs in a subshell: nothing in it is filled in (a name in it is one more occurrence)
        word.text += cmd.slice(i, end)
        i = end
        continue
      } else word.text += ch
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      if (word === null) word = newWord(i)
      word.quoted = true
      q = ch
      i++
      continue
    }
    if (ch === '#' && word === null) {
      while (i < n && cmd[i] !== '\n') i++
      continue
    }
    if (ch === ' ' || ch === '\t') { endWord(); i++; continue }
    if (ch === '\n' || ch === ';') { endSeg(';'); i++; continue }
    if (ch === '`') {
      if (stack.length && stack[stack.length - 1] === 'b') stack.pop()
      else stack.push('b')
      depth = stack.length
      endSeg('(')
      i++
      continue
    }
    if (cmd.startsWith('$(', i)) { stack.push('s'); depth = stack.length; endSeg('('); i += 2; continue }
    if (ch === '(') { stack.push('p'); depth = stack.length; endSeg('('); i++; continue }
    if (ch === ')') { if (stack.length) stack.pop(); depth = stack.length; endSeg(')'); i++; continue }
    if (ch === '&' || ch === '|') {
      const prev = i ? cmd[i - 1] : ''
      const nxt = i + 1 < n ? cmd[i + 1] : ''
      if (ch === '&' && (prev === '<' || prev === '>' || nxt === '>')) {
        if (word === null) word = newWord(i)
        word.text += ch // a redirect (2>&1, &>), not a background run
        i++
        continue
      }
      if (ch === '|' && prev === '>') { word.text += ch; i++; continue } // >| is a redirect
      if (cmd.startsWith('&&', i) || cmd.startsWith('||', i)) { endSeg(cmd.slice(i, i + 2)); i += 2; continue }
      const pipeAmp = cmd.startsWith('|&', i)
      endSeg(pipeAmp ? '|&' : ch)
      i += pipeAmp ? 2 : 1
      continue
    }
    if (word === null) word = newWord(i)
    word.text += ch
    i++
  }
  if (q) return null
  endSeg(null)
  return segs
}
export function bindLiteralVars(cmd) {
  if (!cmd.includes('$') || !cmd.includes('=')) return cmd
  const scanned = bindScan(cmd)
  if (scanned === null) return cmd
  const segs = scanned
  const outside = outsideBodies(cmd, 0, cmd.length)
  if (/(?<![A-Za-z0-9_])IFS(?![A-Za-z0-9_])/.test(outside)) return cmd
  let block = 0 // how many blocks are open at the segment
  for (const seg of segs) {
    const words = seg.words
    let k = 0
    while (k < words.length && !words[k].quoted) {
      const t = words[k].text
      if (BIND_OPEN.has(t)) {
        block++
        if (t === 'for' || t === 'select' || t === 'case') { k = words.length; break } // the rest is a word list
        k++
        continue
      }
      if (BIND_CLOSE.has(t)) { block = Math.max(0, block - 1); k++; continue }
      if (BIND_LEAD.has(t)) { k++; continue }
      break
    }
    seg.block = block // eval / source / `.` ... in command position: boundIsPlain, quoted or not
  }
  const refCount = new Map()
  for (const seg of segs) for (const w of seg.words) for (const [name] of w.refs) refCount.set(name, (refCount.get(name) ?? 0) + 1)
  const binds = new Map() // name -> [segment index, value, conditional]
  segs.forEach((seg, idx) => {
    const words = seg.words
    const assigns = words.length && words[0].text === 'export' && !words[0].quoted ? words.slice(1) : words
    if (!assigns.length || !assigns.every((w) => BIND_ASSIGN.test(w.text))) return
    if (seg.depth !== 0 || seg.block !== 0 || ![null, ';', '&&', '||'].includes(seg.sepAfter)) return
    let conditional
    if (seg.sepBefore === null || seg.sepBefore === ';') conditional = false
    else if (seg.sepBefore === '&&') conditional = true
    else return
    for (const w of assigns) {
      const eq = w.text.indexOf('=')
      const name = w.text.slice(0, eq)
      const value = w.text.slice(eq + 1)
      if (w.escaped || !BIND_LITERAL.test(value) || name === 'IFS') continue
      const occurrences = (outside.match(new RegExp(String.raw`(?<![A-Za-z0-9_])` + name + String.raw`(?![A-Za-z0-9_])`, 'g')) || []).length
      if (occurrences !== 1 + (refCount.get(name) ?? 0)) continue // the name is named somewhere else: it may be set another way
      binds.set(name, [idx, value, conditional])
    }
  })
  if (!binds.size) return cmd
  const edits = []
  segs.forEach((seg, idx) => {
    const words = seg.words
    words.forEach((w, k) => {
      const prev = k ? words[k - 1].text : null
      const prev2 = k > 1 ? words[k - 2].text : null
      const atCd = prev === 'cd' || prev === 'pushd' || (prev === '--' && (prev2 === 'cd' || prev2 === 'pushd'))
      for (const [name, start, end] of w.refs) {
        const b = binds.get(name)
        if (b === undefined || idx <= b[0]) continue
        // CDABSBIND: a cd target only when the value is absolute (no CDPATH) and the use starts the word
        if (atCd && !(b[1].startsWith('/') && new RegExp(`^"?\\$\\{?${name}(?![A-Za-z0-9_])`).test(w.text))) continue
        if (b[2] && segs.slice(b[0], idx).some((s) => s.sepAfter !== '&&')) continue
        edits.push([start, end, b[1], name])
      }
    })
  })
  let bound = cmd
  for (const [start, end, value] of [...edits].sort((a, b) => b[0] - a[0])) bound = bound.slice(0, start) + value + bound.slice(end)
  // each bound name stands once in the bound command plus its uses left as they were (see the python twin)
  const expected = new Map([...binds.keys()].map((n) => [n, 1 + (refCount.get(n) ?? 0) - edits.filter((e) => e[3] === n).length]))
  return boundIsPlain(bound, expected) ? bound : cmd
}

// Dani (review of #2586, the computed name): the BOUND command is read once more; a variable-setting builtin anywhere,
// a dynamic or quoted command name, arithmetic, an assigning ${...}, a subscript or [[ ... -eq ... ]] keep today's
// verdict for the whole command (see the python twin's _bound_is_plain for the list and the shapes).
const BIND_SETTERS = new Set(['read', 'declare', 'typeset', 'local', 'readonly', 'mapfile', 'readarray', 'getopts', 'let',
  'unset', 'vared', 'zparseopts', 'zstyle', 'integer', 'float'])
const BIND_DYNAMIC_TEXT = /\(\(|\$\[|\$\{[^}]*=|\$\{?[A-Za-z_][A-Za-z_0-9]*\[/
const BIND_ARITH_TEST = /-(?:eq|ne|lt|le|gt|ge)\b/
function boundIsPlain(bound, expected = new Map()) {
  const outside = outsideBodies(bound, 0, bound.length)
  for (const [name, count] of expected) {
    if ((outside.match(new RegExp(String.raw`(?<![A-Za-z0-9_])` + name + String.raw`(?![A-Za-z0-9_])`, 'g')) || []).length !== count) return false
  }
  if (BIND_DYNAMIC_TEXT.test(outside)) return false
  if (outside.includes('[[') && BIND_ARITH_TEST.test(outside)) return false
  const segs = bindScan(bound)
  if (segs === null) return false
  for (const seg of segs) {
    const words = seg.words
    const texts = words.map((w) => w.text)
    for (let i = 0; i < texts.length; i++) {
      const t = texts[i]
      const rest = texts.slice(i + 1)
      if (BIND_SETTERS.has(t)) return false
      if (t === 'export' && !rest.every((x) => BIND_ASSIGN.test(x))) return false
      if ((t === 'printf' || t === 'print') && rest.some((x) => x.startsWith('-v'))) return false
      if (t === 'set' && rest.some((x) => x.startsWith('-A') || x.startsWith('+A'))) return false
    }
    let k = 0
    while (k < words.length && (BIND_OPEN.has(words[k].text) || BIND_CLOSE.has(words[k].text) || BIND_LEAD.has(words[k].text))) {
      if (words[k].text === 'for' || words[k].text === 'select' || words[k].text === 'case') { k = words.length; break }
      k++
    }
    while (k < words.length && BIND_ASSIGN.test(words[k].text)) k++
    while (k < words.length && BIND_PRECMD.has(words[k].text)) k++
    if (k < words.length) {
      const head = words[k]
      if (BIND_GLOBAL_BLOCK.has(head.text) || head.refs.length || head.text.includes('$') || head.text.includes('`')) return false
    }
  }
  return true
}

// ISSUE2582 (B): a script written by a heredoc and then run in the same command is judged by its body (see the python
// twin's _written_scripts for the exact conditions); every other case reads the disk as before.
// MAILGATEWRITTENAND1123: the one provable conditional write (see the python twin's _written_and_chain_ok). The run
// is python only: node resolves a missing P to P.js, P.json, P.node or P/index.js (Dani, review of #3090).
const WRITTEN_AND_CHAIN = /^(?:(?:mkdir(?:[ \t]+-p)?|cd)[ \t]+[A-Za-z0-9_./-]+[ \t]*&&[ \t]*)+$/
function writtenAndChainOk(pre, lineStart, rest, path) {
  if (lineStart !== 0 || !WRITTEN_AND_CHAIN.test(pre)) return false
  return new RegExp(String.raw`^[ \t]*\n[ \t]*python3?[ \t]+` + reEscape(path) + String.raw`(?=[ \t\n;&|]|$)`).test(rest)
}
const WRITTEN_OPENER = new RegExp(
  String.raw`^(?<pre>[^\n'"\x60\\]*(?:;|&&)[ \t]*)?[ \t]*(?:cat[ \t]+>[ \t]*(?<p1>[^\s'"<>;&|$\x60]+)[ \t]+<<-?[ \t]*(?<q1>'?)(?<t1>\w+)\k<q1>` +
  String.raw`|cat[ \t]+<<-?[ \t]*(?<q2>'?)(?<t2>\w+)\k<q2>[ \t]+>[ \t]*(?<p2>[^\s'"<>;&|$\x60]+)` +
  String.raw`|tee[ \t]+(?<p3>[^\s'"<>;&|$\x60-][^\s'"<>;&|$\x60]*)(?:[ \t]+>[ \t]*\/dev\/null)?[ \t]+<<-?[ \t]*(?<q3>'?)(?<t3>\w+)\k<q3>` +
  String.raw`)[ \t]*$`)
function lexists(p) { try { lstatSync(p); return true } catch { return false } } // a dangling symlink counts too
function outsideBodies(cmd, lo, hi) {
  let out = ''
  let pos = lo
  for (const [s, e] of heredocBodySpans(cmd)) {
    if (e <= lo || s >= hi) continue
    out += cmd.slice(pos, Math.max(s, lo))
    pos = Math.min(e, hi)
  }
  return out + cmd.slice(pos, hi)
}
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Dani (review of #2586): the write must happen: only commands before it that cannot leave P there unnamed (a control
// word is none), and a P that exists now is judged on disk too, which covers noclobber (see the python twin)
const WRITTEN_SAFE_BEFORE = new Set(['mkdir', 'echo', 'printf', 'true', ':', 'test', '[', 'sleep', 'date', 'pwd', 'ls', 'cd',
  'pushd', 'rm', 'cat', 'tee', 'export', 'set'])
function writtenSafeBefore(text) {
  let segments
  try { segments = segmentsTokens(text) } catch { return false }
  for (const toks of segments) {
    const head = toks.find((t) => !ENV_ASSIGN.test(t))
    if (head !== undefined && !WRITTEN_SAFE_BEFORE.has(head)) return false
  }
  return true
}
export function writtenScripts(cmd, cwd) {
  const out = new Map()
  // a control word anywhere (outside the bodies) can make the write conditional: `if x; then :; cat > P <<TAG`
  const hasCd = /(?:^|[\s;&|(])(?:cd|pushd)(?:\s|$)|(?:^|[\s;&|(])(?:g?env)\s[^\n]*(?:-C|--chdir)/.test(cmd)
  for (const m of heredocMatches(cmd)) {
    const lineStart = cmd.lastIndexOf('\n', m.index - 1) + 1
    const openerEnd = m.index + m[1].length
    const opener = cmd.slice(lineStart, openerEnd)
    const w = WRITTEN_OPENER.exec(opener)
    if (!w) continue
    const g = w.groups
    const path = g.p1 ?? g.p2 ?? g.p3
    const quoted = Boolean(g.q1 || g.q2 || g.q3)
    const bodyEnd = m.index + m[0].length - m[2].length
    const body = cmd.slice(openerEnd + 1, bodyEnd)
    if (!quoted && (body.includes('$') || body.includes('`'))) continue
    let abs
    if (isAbsolute(path)) abs = normalize(path)
    else if (!hasCd && typeof cwd === 'string' && isAbsolute(cwd)) abs = normalize(join(cwd, path))
    else continue
    // the write runs unconditionally: the line before does not continue into it (&&, ||, |, a backslash)
    if (/(?:&&|\|\||\||\\)\s*$/.test(cmd.slice(0, lineStart))) continue
    // MAILGATEWRITTENAND1123: a write after `&&` counts only in the one shape that is provable
    if ((g.pre ?? '').trimEnd().endsWith('&&') && !writtenAndChainOk(g.pre, lineStart, cmd.slice(m.index + m[0].length), path)) continue
    // nothing before the write can have left P there unnamed (so the write does not fail on it)
    if (!writtenSafeBefore(outsideBodies(cmd, 0, lineStart) + (g.pre ?? ''))) continue
    // counted by the FILE NAME, so `./x.py`, `$D/x.py` and `/abs/x.py` are all mentions of x.py
    const mention = new RegExp(String.raw`(?<![\w.-])` + reEscape(basename(path)) + String.raw`(?![\w.-])`, 'g')
    const count = (s) => (s.match(mention) || []).length
    if (count(outsideBodies(cmd, 0, lineStart)) || count(opener) !== 1 || count(outsideBodies(cmd, bodyEnd, cmd.length)) !== 1 ||
        out.has(abs)) {
      out.delete(abs)
      continue
    }
    out.set(abs, body)
  }
  return out
}

export function scriptRunSends(cmdIn, cwd = process.cwd(), readScript = readScriptHead, depth = 0, cdWords = []) {
  // ANSICQUOTE1127 round 5 (J4 b): a script run behind a $'...' form, on the bare texts too
  for (const bare of ansiCBares(cmdIn)) if (bare !== cmdIn && scriptRunSends(bare, cwd, readScript, depth, cdWords)) return true
  const bound = bindLiteralVars(decodeAnsiC(cmdIn)) // Revizor 4123 L1, L3: `$'--to'`, `bash -c $'...'`
  const allWritten = writtenScripts(bound, cwd)
  // Dani (review of #2586): a P that exists now may survive the write: its body is judged next to the file on disk
  for (const [path, body] of allWritten) {
    if (!lexists(path)) continue
    const kind = shebangKind(body.slice(0, SHEBANG_READ_LIMIT)) ?? (/\.py$/.test(path) ? 'py' : SCRIPT_FILE.test(path) ? 'node' : null)
    const reader = (q, lim) => (normalize(q) === path ? body.slice(0, lim) : readScript(q, lim))
    if (kind && judgeCandidates([path], kind, reader).sends) return true
  }
  const written = new Map([...allWritten].filter(([p]) => !lexists(p)))
  if (written.size) {
    const diskRead = readScript
    readScript = (path, limit = SCRIPT_READ_LIMIT) => {
      const body = typeof path === 'string' ? written.get(normalize(path)) : undefined
      return body !== undefined ? body.slice(0, limit) : diskRead(path, limit)
    }
  }
  const cmd = resolveDeterministicSubst(bound, cwd)
  let segments
  try {
    segments = segmentsTokens(stripShellComments(heredocIntros(cmd)))
  } catch {
    return false // unparseable: isSendInvocation's legacy fallback already judged it
  }
  // JSCDSEND1104: every word of the command, so a `cd DIR` before the run is seen; ENVOPTHEAD1104 (Bence 69475):
  // `env -C DIR` runs its command in DIR, handed on as a `cd DIR` word (an undecidable DIR then makes it a send).
  const flat = [...cdWords, ...segments.flat()]
  const cmdWords = [...flat, ...envChdirDirs(flat).flatMap((d) => ['cd', d]), ...assignedCdDirs(segments).flatMap((d) => ['cd', d]),
    ...(SUBST_CD.test(cmd) ? ['cd', SUBST_MARK] : [])]
  if (segments.some((toks) => commandHeads(toks).some((h) => headRunsSenderScript(h, cwd, readScript, depth, cmdWords)))) return true
  if (envOptionsSend(cwd, readScript, depth, cmdWords)) return true
  return flatAddressedRunSends(cmd, cwd, readScript, depth, cmdWords)
}

const ANSI_C_SIMPLE = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
// the text of a bash $'...' string: its backslash escapes decoded (an unknown one keeps its backslash); see the python twin
function ansiCBody(body) {
  let out = ''
  for (let i = 0; i < body.length;) {
    const ch = body[i]
    if (ch !== '\\' || i + 1 >= body.length) { out += ch; i++; continue }
    const e = body[i + 1]
    if (Object.hasOwn(ANSI_C_SIMPLE, e)) { out += ANSI_C_SIMPLE[e]; i += 2; continue }
    const tail = body.slice(i + 1)
    let m = /^[0-7]{1,3}/.exec(tail)
    let code = m ? parseInt(m[0], 8) : null
    if (!m) {
      m = /^x([0-9A-Fa-f]{1,2})/.exec(tail) || /^u([0-9A-Fa-f]{1,4})/.exec(tail) || /^U([0-9A-Fa-f]{1,8})/.exec(tail)
      if (m) code = parseInt(m[1], 16)
    }
    if (m) {
      try { out += String.fromCodePoint(code) } catch { out += '�' }
      i += 1 + m[0].length
      continue
    }
    if (e === 'c' && i + 2 < body.length) { out += String.fromCharCode(body.charCodeAt(i + 2) & 0x1f); i += 3; continue }
    out += ch + e
    i += 2
  }
  return out
}

// COPYSUBST1116 (Revizor 4123 L1, L3): every unquoted bash $'...' word as the single-quoted text it stands for
function decodeAnsiC(cmd) {
  if (!cmd.includes("$'") && !cmd.includes('$"')) return cmd
  let out = ''
  let q = null
  for (let i = 0; i < cmd.length;) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) { out += cmd.slice(i, i + 2); i += 2; continue }
      if (ch === q) q = null
      out += ch
      i++
      continue
    }
    if (ch === '\\' && i + 1 < cmd.length) { out += cmd.slice(i, i + 2); i += 2; continue }
    if (ch === '$' && cmd[i + 1] === "'") {
      let j = i + 2
      while (j < cmd.length && cmd[j] !== "'") j += cmd[j] === '\\' ? 2 : 1
      const text = ansiCBody(cmd.slice(i + 2, Math.min(j, cmd.length)))
      out += "'" + text.replaceAll("'", "'\\''") + "'"
      i = j + 1
      continue
    }
    if (ch === '$' && cmd[i + 1] === '"') { i++; continue } // Revizor 4138 L7: a locale $"..." string is "..."
    if (ch === "'" || ch === '"') q = ch
    out += ch
    i++
  }
  return out
}

const HEREDOC_OP = /<<(-?)[ \t]*((?:[^\s;&|()<>'"\\]|\\.|'[^']*'|"[^"]*")+)/y
// ANSICQUOTE1127 (Revizor 5843 J1): decodeAnsiC as bash scans the line: a comment is dropped and a heredoc body is copied
// as it is (their quotes open nothing), a $$ is the pid. Revizor 5852 J2: `<<<` is a here-string, `<<` in arithmetic a
// shift, a comment in backticks ends at the backtick, a backslash-newline keeps the word state, `#` in ${...} is no comment. Only isSendInvocation reads it; see _decode_ansi_c_sh in the python twin.
function decodeAnsiCSh(cmd) {
  if (!cmd.includes("$'") && !cmd.includes('$"')) return cmd
  let out = ''
  let q = null
  const n = cmd.length
  // open constructs, innermost last: 's' $( , 'p' plain ( , 'a' arithmetic (( / $(( , 'b' ${ , 't' a backtick
  const parens = []
  let substCloseAt = -1
  let wordStart = true
  let pending = []
  for (let i = 0; i < n;) {
    const ch = cmd[i]
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < n) { out += cmd.slice(i, i + 2); i += 2; continue }
      if (ch === q) q = null
      out += ch
      i++
      continue
    }
    const top = parens.length ? parens[parens.length - 1] : null
    if (ch === '\\' && i + 1 < n) {
      // a backslash-newline is removed by bash: the word state goes on as before it (Revizor 5852 J2 d)
      out += cmd.slice(i, i + 2)
      i += 2
      if (cmd[i - 1] !== '\n') wordStart = false
      continue
    }
    if (ch === '#' && wordStart && top !== 'a' && top !== 'b') {
      // a comment ends at the newline, or inside backticks at the closing backtick (Revizor 5852 J2 c, e)
      let j = i
      while (j < n && cmd[j] !== '\n' && !(cmd[j] === '`' && parens.includes('t'))) j++
      i = j // dropped, as bash drops it (the JS tokenizer knows no comment)
      continue
    }
    if (ch === '\n') {
      out += ch
      i++
      wordStart = true
      for (const [delim, strip] of pending) {
        while (i < n) {
          let j = cmd.indexOf('\n', i)
          j = j < 0 ? n : j + 1
          const line = cmd.slice(i, j)
          out += line
          i = j
          const bare = line.replace(/\n$/, '')
          if ((strip ? bare.replace(/^\t+/, '') : bare) === delim) break
        }
      }
      pending = []
      continue
    }
    if (ch === '`') {
      if (top === 't') { parens.pop(); wordStart = false } else { parens.push('t'); wordStart = true }
      out += ch
      i++
      continue
    }
    if (cmd.startsWith('<<<', i)) { out += '<<<'; i += 3; wordStart = false; continue } // a here-string (Revizor 5852 J2 a)
    if (cmd.startsWith('<<', i) && !parens.includes('a')) { // in (( )) / $(( )) it is a shift (J2 b)
      HEREDOC_OP.lastIndex = i
      const m = HEREDOC_OP.exec(cmd)
      if (m) {
        const delim = m[2].replace(/'([^']*)'|"([^"]*)"/g, (_, a, b) => a ?? b ?? '').replace(/\\(.)/g, '$1')
        pending.push([delim, m[1] === '-'])
        out += m[0]
        i += m[0].length
        wordStart = false
        continue
      }
    }
    if (ch === '$' && cmd.startsWith('$$', i)) { out += '$$'; i += 2; wordStart = false; continue }
    if (ch === '$' && cmd[i + 1] === "'") {
      let j = i + 2
      while (j < n && cmd[j] !== "'") j += cmd[j] === '\\' ? 2 : 1
      const text = ansiCBody(cmd.slice(i + 2, Math.min(j, n)))
      out += "'" + text.replaceAll("'", "'\\''") + "'"
      i = j + 1
      wordStart = false
      continue
    }
    if (ch === '$' && cmd[i + 1] === '"') { i++; continue } // a locale $"..." string is the "..." string
    if (cmd.startsWith('$((', i)) { parens.push('a'); out += '$(('; i += 3; wordStart = false; continue }
    if (cmd.startsWith('((', i) && wordStart) { parens.push('a'); out += '(('; i += 2; wordStart = false; continue }
    if (top === 'a' && cmd.startsWith('))', i)) { parens.pop(); out += '))'; i += 2; wordStart = false; continue }
    if (cmd.startsWith('${', i)) { parens.push('b'); out += '${'; i += 2; wordStart = false; continue }
    if (ch === '}' && top === 'b') { parens.pop(); out += ch; i++; wordStart = false; continue }
    // Revizor 5852 J2 e: no comment inside ${...}; written escaped (the same word to bash) for the tokenizer's comment rule
    if (ch === '#' && top === 'b' && i > 0 && ' \t\n;&|('.includes(cmd[i - 1])) { out += '\\#'; i++; continue }
    if (ch === '$' && cmd[i + 1] === '(') { parens.push('s'); out += '$('; i += 2; wordStart = true; continue }
    if (ch === '(') parens.push('p')
    else if (ch === ')' && (top === 's' || top === 'p') && parens.pop() === 's') substCloseAt = i
    if (ch === "'" || ch === '"') q = ch
    out += ch
    i++
    wordStart = top !== 'a' && top !== 'b' && (' \t;&|('.includes(ch) || (ch === ')' && substCloseAt !== i - 1))
  }
  return out
}

// the shell's double-quote escapes undone: \$ \` \" \\ -> the character, backslash-newline -> nothing
function undoDquoteEscapes(s) {
  return s.replace(/\\([$`"\\\n])/g, (_, c) => (c === '\n' ? '' : c))
}

// COPYSUBST1116: the tokenizer cuts an unquoted $(...), backtick or <(...) out of its word and splits the command there,
// so a --to / --cc / --bcc AFTER it fell into a segment of its own and no run was addressed. The command is judged once
// more with every substitution as one undecidable word, on the base the segmenter reads (no heredoc bodies, no
// comments), but ONLY the runs that carry an address. See _flat_addressed_run_sends in the python twin.
function flatAddressedRunSends(cmd, cwd, readScript, depth, cmdWords) {
  const base = stripShellComments(heredocIntros(cmd))
  const flat = flattenSubstitutions(base)
  if (flat === base) return false
  let segments
  try {
    segments = segmentsTokens(flat)
  } catch {
    return false
  }
  return segments.some((toks) => commandHeads(toks).some((h) => h && h.length && addressFlagGiven(h.slice(1))
    && headRunsSenderScript(h, cwd, readScript, depth, cmdWords)))
}

// Bence 69517: GNU env reads a long option by any unique prefix (getopt_long); see the python twin.
const ENV_LONG_OPTIONS = ['argv0', 'block-signal', 'chdir', 'debug', 'default-signal', 'ignore-environment', 'ignore-signal',
  'list-signal-handling', 'null', 'split-string', 'unset', 'help', 'version']
function envLongName(t) {
  if (!t.startsWith('--') || t === '--') return null
  const word = t.slice(2).split('=')[0]
  if (ENV_LONG_OPTIONS.includes(word)) return word
  const hits = ENV_LONG_OPTIONS.filter((o) => word && o.startsWith(word))
  return hits.length === 1 ? hits[0] : null
}

// (value, index after it) when the env word t at j is -S / --split-string (also a prefix or a cluster); else null
function envSplitValue(t, words, j) {
  if (t.startsWith('--')) {
    if (envLongName(t) !== 'split-string') return null
    const eq = t.indexOf('=')
    return eq >= 0 ? [t.slice(eq + 1), j + 1] : [words[j + 1] ?? '', j + 2]
  }
  if (t.startsWith('-')) {
    let k = -1
    for (let x = 1; x < t.length; x++) if (ENV_SHORT_VALUE.includes(t[x])) { k = x; break }
    if (k > 0 && t[k] === 'S') return k < t.length - 1 ? [t.slice(k + 1), j + 1] : [words[j + 1] ?? '', j + 2]
  }
  return null
}

// JSCDSEND1104: sudo -D/--chdir DIR, the same class as env -C; see the python twin.
const SUDO_LONG_OPTIONS = ['askpass', 'auth-type', 'background', 'bell', 'chdir', 'chroot', 'close-from', 'command-timeout',
  'edit', 'group', 'help', 'host', 'list', 'login', 'non-interactive', 'other-user', 'preserve-env', 'preserve-groups',
  'prompt', 'remove-timestamp', 'reset-timestamp', 'role', 'set-home', 'shell', 'type', 'user', 'validate', 'version']
const SUDO_LONG_VALUES = ['auth-type', 'chdir', 'chroot', 'close-from', 'command-timeout', 'group', 'host', 'other-user',
  'prompt', 'role', 'type', 'user']
function longName(t, names) {
  if (!t.startsWith('--') || t === '--') return null
  const word = t.slice(2).split('=')[0]
  if (names.includes(word)) return word
  const hits = names.filter((o) => word && o.startsWith(word))
  return hits.length === 1 ? hits[0] : null
}
const CHDIR_SPECS = new Map([
  ['env', [ENV_SHORT_VALUE, 'C', ENV_LONG_OPTIONS, ENV_LONG_VALUE]],
  ['genv', [ENV_SHORT_VALUE, 'C', ENV_LONG_OPTIONS, ENV_LONG_VALUE]],
  ['sudo', ['ughpCUrtDRT', 'D', SUDO_LONG_OPTIONS, SUDO_LONG_VALUES]],
])

// ENVOPTHEAD1104 / JSCDSEND1104: the directories `env -C DIR` and `sudo -D DIR` (also `--chdir DIR`, `--chdir=DIR`,
// joined, in a cluster, by a unique prefix, and for env also inside an -S value) run their command in.
function envChdirDirs(words, d = 0) {
  const out = []
  for (let i = 0; i < words.length; i++) {
    const spec = CHDIR_SPECS.get(basename(words[i]))
    if (!spec) continue
    const [shortVal, chdirCh, longNames, longVals] = spec
    let j = i + 1
    while (j < words.length) {
      const t = words[j]
      if (t === '--' || !(t.startsWith('-') || ENV_ASSIGN.test(t))) break
      if (basename(words[i]) === 'env' || basename(words[i]) === 'genv') {
        const split = envSplitValue(t, words, j)
        if (split) {
          // Bence 69552: env parses the options at the start of the -S value (and the words after it) again
          let splitWords = []
          try { splitWords = segmentsTokens(split[0]).flat() } catch { /* an unsplittable value is a send already */ }
          if (d < HEAD_DEPTH) out.push(...envChdirDirs(['env', ...splitWords, ...words.slice(split[1])], d + 1))
          break
        }
      }
      const long = t.startsWith('--') ? longName(t, longNames) : null
      if (t === '-' + chdirCh || (long === 'chdir' && !t.includes('='))) { if (j + 1 < words.length) out.push(words[j + 1]); j += 2; continue }
      if (long === 'chdir') out.push(t.slice(t.indexOf('=') + 1))
      else if (long && !t.includes('=') && longVals.includes(long)) j++ // its value
      else if (t.startsWith('-') && !t.startsWith('--')) {
        let k = -1
        for (let x = 1; x < t.length; x++) if (shortVal.includes(t[x])) { k = x; break }
        if (k > 0 && t[k] === chdirCh) {
          if (k < t.length - 1) out.push(t.slice(k + 1))
          else if (j + 1 < words.length) { out.push(words[j + 1]); j++ }
        } else if (k === t.length - 1) j++
      }
      j++
    }
  }
  return out
}

// Outbound-shaped operations of the multiplexed manage_email tool. Each of
// these sends for real unless the call explicitly asks for a draft.
const MANAGE_EMAIL_SEND_OPS = new Set(['send', 'reply', 'replyall', 'forward'])

// --- tool-name classification ------------------------------------------------
// JS twin of email_extract.classify_mail_tool (scripts/hooks/email_extract.py,
// the main agent's gates). Both are bound by the shared case list
// scripts/hooks/mail-tool-name-cases.json, which
// src/__tests__/email-gate-matcher-drift.test.ts runs through BOTH copies; the
// full rationale is at the python twin.
//
// Classified by the base-name SUFFIX, never by what precedes it:
// vendor/gmail-mcp-fork prepends its tool prefix to every tool name verbatim
// (v2_, v2, work-, ...), so `(^|__)draft_email$`, `(^|__)manage_email$` and
// `gmail__reply_all$` missed every prefixed form: a prefixed draft skipped the
// recipient ledger, and a prefixed (or non-"gmail"-server) reply_all was no
// send at all. send_draft is a send this gate never knew. The classifier is a
// superset of the patterns this gate carried: send_email and the draft names
// keep a substring match, manage_email is the suffix (a look-alike such as
// manage_emails_bulk stays out); the generic connector words count only with
// "gmail" in the qualified name (the Telegram tool is `..._telegram__reply`).
// Kinds: 'send_email' | 'connector_send' | 'send_draft' | 'manage_email' |
// 'draft' | null (reads, search, labels, delete: not outbound).
const CONNECTOR_GENERIC_SUFFIXES = ['send_message', 'reply', 'forward']
const DRAFT_NAMES = ['draft_email', 'create_draft', 'update_draft', 'draft_gmail_message']
// The harder-mail MCP's sends (HARDERMAILGATES1019): connector_send, so the
// thread-reply narrowing (send_email only) can never release one.
const MAILBOX_SEND_SUFFIXES = ['send_mail', 'send_mail_auto']
// The Microsoft Graph MCP's names, hyphens normalized (MS365MAIL1024): the
// server names its tools with hyphens (send-mail, create-draft-email, ...),
// which no underscore-shaped suffix ever matched.
const MS365_SEND_SUFFIXES = ['send_mail', 'send_shared_mailbox_mail', 'reply_mail_message',
  'reply_all_mail_message', 'forward_mail_message', 'reply_shared_mailbox_mail',
  'reply_all_shared_mailbox_mail', 'forward_shared_mailbox_mail', 'forward_calendar_event',
  'reply_to_group_thread']
const MS365_DRAFT_SEND_SUFFIXES = ['send_draft_message', 'send_shared_mailbox_draft']
const MS365_DRAFT_SUFFIXES = ['create_draft_email', 'create_shared_mailbox_draft', 'create_reply_draft',
  'create_reply_all_draft', 'create_forward_draft', 'create_shared_mailbox_reply_draft',
  'create_shared_mailbox_reply_all_draft', 'create_shared_mailbox_forward_draft',
  'update_mail_message', 'update_shared_mailbox_message']

// CONNMAILGATE1224: the connectors.hu letter senders, twin of connectors_letter_kind and mail_server_name in
// email_extract.py. The prefixed names are letters on a server of any name; a bare send_message is one when the
// SERVER name (between the first mcp__ and the last __) holds "mail".
function isConnectorsLetter(toolName) {
  const raw = String(toolName ?? '').toLowerCase()
  const n = raw.replaceAll('-', '_')
  if (n.endsWith('send_outlook_message') || n.endsWith('icloud_mail_send_message')) return true
  const start = raw.indexOf('mcp__')
  const end = raw.lastIndexOf('__')
  return n.endsWith('send_message') && start >= 0 && end >= start + 5 && raw.slice(start + 5, end).includes('mail')
}

// CONNMAILGATE1224: a `raw` field (any case, an empty value too) holds a whole encoded letter no gate reads, and a
// server that takes it may send it INSTEAD of the visible fields. A multiplexer call counts only when it writes a
// letter: a read names every one of its operations, and none of them is a send or a draft.
const RAW_LETTER_OPS = new Set(['send', 'new', 'reply', 'reply_all', 'replyall', 'forward'])
function hasRawLetter(mailKind, toolInput) {
  if (mailKind === null || !toolInput || typeof toolInput !== 'object') return false
  if (!Object.keys(toolInput).some((k) => k.trim().toLowerCase() === 'raw')) return false
  if (mailKind !== 'manage_email') return true
  const ops = [toolInput.operation, toolInput.action]
    .filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim().toLowerCase().replaceAll('-', '_'))
  return !ops.length || ops.some((op) => RAW_LETTER_OPS.has(op) || op.includes('draft'))
}

export function buildRawLetterMsg() {
  return (
    'EMAIL-KAPU: TILTVA. A hivasban raw mezo van: ebben egy teljes, kodolt level mehet, amit a kapu nem olvas, es a ' +
    'szerver a lathato mezok helyett ezt kuldheti ki. Ez minden szinten tiltott, jovahagyassal is. Irj piszkozatot ' +
    'olvashato mezokkel (to, subject, body), raw mezo nelkul (peldaul draft_email vagy create_draft).'
  )
}

export function classifyMailTool(toolName) {
  const n = String(toolName ?? '').toLowerCase().replaceAll('-', '_')
  if (!n || n === 'bash') return null
  // send_gmail_message: the Google Workspace MCP's Gmail send tool
  if (n.includes('send_email') || n.includes('send_gmail_message')) return 'send_email'
  if (n.endsWith('reply_all')) return 'connector_send'
  if (n.includes('gmail') && CONNECTOR_GENERIC_SUFFIXES.some((b) => n.endsWith(b))) return 'connector_send'
  if (isConnectorsLetter(toolName)) return 'connector_send'
  if (MAILBOX_SEND_SUFFIXES.some((b) => n.endsWith(b))) return 'connector_send'
  if (MS365_SEND_SUFFIXES.some((b) => n.endsWith(b))) return 'connector_send'
  if (MS365_DRAFT_SEND_SUFFIXES.some((b) => n.endsWith(b))) return 'send_draft'
  if (n.endsWith('send_draft')) return 'send_draft'
  if (n.endsWith('manage_email')) return 'manage_email'
  if (MS365_DRAFT_SUFFIXES.some((b) => n.endsWith(b))) return 'draft'
  if (DRAFT_NAMES.some((d) => n.includes(d))) return 'draft'
  return null
}

// --- Microsoft Graph letters (MS365MAIL1024) ----------------------------------
// The ms365 MCP server carries the letter Graph-shaped: body.Message.{subject,
// body:{contentType, content}, toRecipients/ccRecipients/bccRecipients:
// [{emailAddress:{address, name?}}]}, a reply's Comment, a forward's
// ToRecipients. The server reads keys in ANY case (so a key twice in different
// case is ambiguous -> reason), and moves a stray top-level field into body
// (so a stray is read wherever it sits). Reading is STRICT for the recipient
// checks (an unreadable list fails closed, like the Python gate's copy).
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

const MS365_TOP_GRAPH_KEYS = new Set(['torecipients', 'ccrecipients', 'bccrecipients'])

export function isMs365Shaped(toolInput) {
  if (!isPlainObject(toolInput)) return false
  for (const [k, v] of Object.entries(toolInput)) {
    const lk = String(k).toLowerCase()
    if (isPlainObject(v) && (lk === 'body' || lk === 'message' || lk === 'post')) return true
    if (Array.isArray(v) && MS365_TOP_GRAPH_KEYS.has(lk)) return true
  }
  return false
}

// A Microsoft Graph MCP mail tool, decided by NAME (MS365MAIL1024 round 2): the
// Graph server names its tools with hyphens, and the last segment of the
// qualified name must contain one -- so the harder-mail server's underscored
// send_mail is never Graph, however its payload looks. Same rule as
// ms365_tool_kind in email_extract.py; the suffix lists are classifyMailTool's.
export function ms365ToolKind(toolName) {
  const raw = String(toolName ?? '').toLowerCase()
  const last = raw.split('__').pop()
  if (!last.includes('-')) return null
  const n = raw.replaceAll('-', '_')
  if (MS365_SEND_SUFFIXES.some((s) => n.endsWith(s))) return 'send'
  if (MS365_DRAFT_SEND_SUFFIXES.some((s) => n.endsWith(s))) return 'draft_send'
  if (MS365_DRAFT_SUFFIXES.some((s) => n.endsWith(s)) || n.endsWith('create_draft_email')) return 'draft'
  return null
}

export function isMs365Tool(toolName) {
  return ms365ToolKind(toolName) !== null
}

// Does the call carry Graph MATERIAL at all: an object body/Message/Post, or a
// top-level Graph recipient key in ANY shape (a non-list toRecipients is
// Graph material -- it must be read strictly, and fails there)? A Graph-named
// draft with flat-only fields has none and keeps the flat checks, which is the
// pinned contract for the ledger-checked drafts; a non-Graph tool with an
// object body never enters the Graph block.
function ms365HasGraphFields(toolInput) {
  if (!isPlainObject(toolInput)) return false
  for (const [k, v] of Object.entries(toolInput)) {
    const lk = String(k).toLowerCase()
    if (isPlainObject(v) && (lk === 'body' || lk === 'message' || lk === 'post')) return true
    if (MS365_TOP_GRAPH_KEYS.has(lk)) return true
  }
  return false
}

// A Graph-shaped call that ALSO carries flat to/cc/bcc is ambiguous: one reader
// would hide the other's addresses (SECURITY review on MS365MAIL1024).
export function ms365FlatConflict(toolInput) {
  if (!isPlainObject(toolInput)) return null
  const flat = Object.entries(toolInput)
    .filter(([k, v]) => ['to', 'cc', 'bcc'].includes(String(k).toLowerCase())
      && !(v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)))
    .map(([k]) => k)
  return flat.length
    ? `a hivas lapos (${flat.sort().join(', ')}) es Graph-alaku cimzettet is visz -- nem egyertelmu`
    : null
}

// (the object with lowercased keys, reason). A key twice in a different case is
// ambiguous.
export function ms365Lower(d, where) {
  const out = {}
  for (const [k, v] of Object.entries(d)) {
    const lk = String(k).toLowerCase()
    if (lk in out) {
      return [null, `${where}: a(z) '${lk}' mezo ketszer szerepel (kis/nagybetu) -- nem egyertelmu`]
    }
    out[lk] = v
  }
  return [out, null]
}

// Python-style sorted set repr, so the deny reasons read the same as the
// Python gate's: ['a', 'b'].
function ms365FieldRepr(keys) {
  const sorted = [...new Set(keys)].sort()
  return `['${sorted.join("', '")}']`
}

// Python-style repr of one short string (the quote Python's repr would pick),
// so an address named in a deny reason reads the same on both gates.
function ms365StrRepr(s) {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'"
  return q + s.replace(/\\/g, '\\\\').split(q).join(`\\${q}`) + q
}

// [{emailAddress: {address, name?}}] -> (addresses, reason). Strict: nothing
// else is accepted.
export function ms365RecipientList(value, where) {
  if (value === null || value === undefined) return [[], null]
  if (!Array.isArray(value)) return [[], `${where}: nem lista`]
  const out = []
  for (let i = 0; i < value.length; i++) {
    const here = `${where}[${i}]`
    const item = value[i]
    if (!isPlainObject(item)) return [[], `${here}: nem objektum`]
    const [it, reason] = ms365Lower(item, here)
    if (reason) return [[], reason]
    const extra = Object.keys(it).filter((k) => k !== 'emailaddress')
    if (extra.length) return [[], `${here}: ismeretlen mezo ${ms365FieldRepr(extra)}`]
    const ea = it.emailaddress
    if (!isPlainObject(ea)) return [[], `${here}.emailAddress: nem objektum`]
    const [e, reason2] = ms365Lower(ea, `${here}.emailAddress`)
    if (reason2) return [[], reason2]
    const extra2 = Object.keys(e).filter((k) => k !== 'address' && k !== 'name')
    if (extra2.length) return [[], `${here}.emailAddress: ismeretlen mezo ${ms365FieldRepr(extra2)}`]
    const addr = e.address
    if (typeof addr !== 'string' || !addr.trim()) {
      return [[], `${here}.emailAddress.address: hianyzik vagy nem szoveg`]
    }
    if (!MS365_ADDR_RE.test(addr.trim())) {
      return [[], `${here}.emailAddress.address: nem egyetlen puszta cim (${ms365StrRepr(addr.slice(0, 60))})`]
    }
    if ('name' in e && typeof e.name !== 'string') {
      return [[], `${here}.emailAddress.name: nem szoveg`]
    }
    out.push(addr.trim())
  }
  return [out, null]
}

const MS365_RECIPIENT_FIELDS = ['torecipients', 'ccrecipients', 'bccrecipients']

// One bare address, nothing around it: a '"owner@x" <stranger@y>' entry would
// let a recipient check find the owner while the letter goes to the stranger.
const MS365_ADDR_RE = /^[^\s<>,;:"'()\[\]@]+@[^\s<>,;:"'()\[\]@]+$/

// {to, cc, bcc, reason} of a Graph-shaped call, for the recipient checks: only
// the recipient fields are read, each strictly, wherever the server would take
// them from -- the top level and the top-level message object (strays the server
// moves into body), body itself (create-draft-email, update-mail-message),
// body.Message, and body.ToRecipients (a forward). A flat to/cc/bcc next to the
// Graph shape is a reason first: one reader would hide the other's addresses.
// A port of ms365_recipients in email_extract.py (same logic, same reason
// texts), so the two gates cannot drift.
export function ms365Recipients(toolInput) {
  if (!isPlainObject(toolInput)) return { to: [], cc: [], bcc: [], reason: 'a hivas: nem objektum' }
  const flat = ms365FlatConflict(toolInput)
  if (flat) return { to: [], cc: [], bcc: [], reason: flat }
  const [top, topReason] = ms365Lower(toolInput, 'a hivas')
  if (topReason) return { to: [], cc: [], bcc: [], reason: topReason }
  const places = [['a hivas', top]]
  if (top.message !== null && top.message !== undefined) {
    if (!isPlainObject(top.message)) return { to: [], cc: [], bcc: [], reason: 'a hivas.Message: nem objektum' }
    const [m, msgReason] = ms365Lower(top.message, 'a hivas.Message')
    if (msgReason) return { to: [], cc: [], bcc: [], reason: msgReason }
    places.push(['a hivas.Message', m])
  }
  const body = top.body
  if (isPlainObject(body)) {
    const [b, bodyReason] = ms365Lower(body, 'body')
    if (bodyReason) return { to: [], cc: [], bcc: [], reason: bodyReason }
    places.push(['body', b])
    if (b.message !== null && b.message !== undefined) {
      if (!isPlainObject(b.message)) return { to: [], cc: [], bcc: [], reason: 'body.Message: nem objektum' }
      const [m, msgReason] = ms365Lower(b.message, 'body.Message')
      if (msgReason) return { to: [], cc: [], bcc: [], reason: msgReason }
      places.push(['body.Message', m])
    }
  }
  const to = [], cc = [], bcc = []
  const buckets = [to, cc, bcc]
  for (const [where, d] of places) {
    for (let f = 0; f < MS365_RECIPIENT_FIELDS.length; f++) {
      const field = MS365_RECIPIENT_FIELDS[f]
      const [got, reason] = ms365RecipientList(d[field], `${where}.${field}`)
      if (reason) return { to: [], cc: [], bcc: [], reason }
      const bucket = buckets[f]
      for (const x of got) if (!bucket.includes(x)) bucket.push(x)
    }
  }
  return { to, cc, bcc, reason: null }
}

// RECOVERYPATH920: the recovery command in the deny message used to be the
// relative `node scripts/recipient-ledger.mjs`. Sub-agents run with cwd
// agents/<name>/, which has NO scripts/ directory, so from a gated agent the
// command died with "Cannot find module .../agents/<name>/scripts/
// recipient-ledger.mjs" -- the one path the gate offers was unreachable from
// the only place it is ever read. Resolve it from this file's own location:
// the gate script and the ledger CLI ship in the same directory, so this is
// correct from any cwd.
const LEDGER_CLI = join(dirname(fileURLToPath(import.meta.url)), 'recipient-ledger.mjs')

// Tool-input fields that carry recipient addresses across the mail tools we
// have. A reply that only names a messageId has none of these -- it is
// addressed by the thread, not by us, so there is nothing to invent.
const RECIPIENT_FIELDS = ['to', 'cc', 'bcc', 'recipients', 'recipient', 'recipient_email']

// Every address in this call that the ledger does not know. Pure: the lookup is
// injected so tests never touch the real ledger file.
export function unverifiedRecipients(toolInput, isVerified) {
  const out = []
  for (const field of RECIPIENT_FIELDS) {
    const value = toolInput?.[field]
    if (value === undefined || value === null || value === '') continue
    for (const addr of parseAddresses(value).addresses) {
      if (!isVerified(addr) && !out.includes(addr)) out.push(addr)
    }
  }
  return out
}

// Every recipient piece of this call that is not exactly ONE address
// (recipient-ledger.mjs parseAddresses): two addresses in one array item, an
// address in the display name, two <...> pairs, an object value. The ledger
// cannot vouch for what it cannot read as one address, and the mail tool may
// still deliver to it, so the gate denies on any such piece.
export function unparseableRecipients(toolInput) {
  const out = []
  for (const field of RECIPIENT_FIELDS) {
    const value = toolInput?.[field]
    if (value === undefined || value === null || value === '') continue
    for (const piece of parseAddresses(value).unparseable) {
      if (!out.includes(piece)) out.push(piece)
    }
  }
  return out
}

// Default lookup for the live hook: read the ledger once per invocation. A
// missing or corrupt ledger means nothing is verified, so the gate blocks --
// an evidence store that cannot be read must never open the gate silently.
function ledgerLookup() {
  const ledger = loadLedger()
  return (addr) => isVerifiedIn(ledger, addr)
}

// Pure decision: does this tool call send (or attempt to send) email?
// Returns { deny, kind? }. `kind` selects the deny wording at the hook
// entrypoint: 'draft-required' is the manage_email case (drafting is fine,
// only the actual send is refused), 'send_email' is the direct MCP send tool
// (the only path the thread-reply capability below can narrow),
// 'unverified-recipient' is a draft/manage_email address with no recorded
// source, and everything else is the sub-agent governance block.
export function gateDecision(toolName, toolInput, isVerified = null, cwd = process.cwd(), agentName = null, readExceptionConfig = readAgentSendExceptions, readEmailLevel = readEmailSendLevel) {
  const name = String(toolName ?? '')
  // Lazy: only build the ledger lookup when a call actually carries addresses,
  // so a read-shaped tool call never pays a file read.
  const verify = isVerified ?? (() => {
    let cached = null
    return (addr) => (cached ??= ledgerLookup())(addr)
  })()
  // Any MCP send_email tool, name-agnostic (gmail or a differently-named
  // server in a customer install -> the matcher + this both key on send_email).
  // Deliberately NOT ledger-checked. This branch is either an unconditional
  // deny, or -- with --allow-thread-reply -- a narrowing that only passes
  // recipients read back from the live thread the reply belongs to. A
  // participant of a thread we can read IS a sourced address in the same sense
  // the ledger means it (the From header of a mail they sent us), so gating it
  // against the file would refuse a legitimately sourced reply. The ledger
  // guards the paths where an address can be typed from memory: drafting and
  // manage_email.
  const mailKind = classifyMailTool(name)
  // Before every grant and narrowing below: none of them reads the raw field.
  if (hasRawLetter(mailKind, toolInput)) return { deny: true, kind: 'raw-letter' }
  if (mailKind === 'send_email') {
    // MCPSENDGRANT3581: an owner grant for exactly this tool and agent narrows the deny to a per-letter approved send
    // (mcpSendDecision); every other send_email tool keeps the unconditional deny (and the thread-reply narrowing).
    const grant = agentMcpSendGrant(name, agentName, readExceptionConfig())
    if (grant) return mcpSendDecision(grant, toolInput, agentName, verify, readEmailLevel)
    return { deny: true, kind: 'send_email' }
  }
  // The claude.ai Gmail connector (mcp__claude_ai_Gmail__*) has no send_email:
  // its sends are send_message / reply / forward. Drafts stay allowed and the
  // reads are not sends, only the three send-shaped tools are denied
  // (GMAILCONNECTOR914 -- before this line a sub-agent could send through the
  // connector with no gate at all).
  // Kind is NOT 'send_email' on purpose: the thread-reply narrowing at the
  // entrypoint reads send_email-shaped fields (threadId/to), which a connector
  // reply does not carry, so the connector stays fully gated for every agent.
  // reply_all is a send on a server of any name, and a tool prefix does not
  // hide any of the four (classifyMailTool).
  if (mailKind === 'connector_send') return { deny: true, kind: 'connector-send' }
  // send_draft sends an existing draft by draftId: a send like any other, and
  // one whose recipients this gate cannot even see. Sub-agents may not send,
  // so it gets the governance deny, with no narrowing.
  if (mailKind === 'send_draft') return { deny: true, kind: 'send-draft' }
  // Draft-creating MCP tools. Drafting is allowed (that is the whole point of
  // the draft-required rule), but the ADDRESS in a draft still has to be
  // verified: the owner presses send on what we typed, so an invented address
  // reaches the outside world through a draft just as surely as through a send.
  if (mailKind === 'draft') {
    // MS365MAIL1024, round 2: the Graph read is decided by the tool NAME, not
    // by the payload's shape -- a non-Graph tool with an object body keeps the
    // flat checks below, and a Graph draft carries its recipients as
    // toRecipients/ccRecipients/bccRecipients items, read the same strict way;
    // an unreadable recipient list fails closed. A Graph-named draft with no
    // Graph material at all (flat to/cc/bcc only) keeps the flat checks too:
    // that is the pinned draft contract, and it errs toward the flat read,
    // which checks every field it can see.
    if (isMs365Tool(name) && ms365HasGraphFields(toolInput)) {
      const r = ms365Recipients(toolInput)
      if (r.reason) return { deny: true, kind: 'unparseable-recipient', addresses: [r.reason] }
      const all = [...r.to, ...r.cc, ...r.bcc]
      const unparseable = unparseableRecipients({ to: all })
      if (unparseable.length) return { deny: true, kind: 'unparseable-recipient', addresses: unparseable }
      const bad = unverifiedRecipients({ to: all }, verify)
      if (bad.length) return { deny: true, kind: 'unverified-recipient', addresses: bad }
      return { deny: false }
    }
    const unparseable = unparseableRecipients(toolInput)
    if (unparseable.length) return { deny: true, kind: 'unparseable-recipient', addresses: unparseable }
    const bad = unverifiedRecipients(toolInput, verify)
    if (bad.length) return { deny: true, kind: 'unverified-recipient', addresses: bad }
    return { deny: false }
  }
  // @aaronsb/google-workspace-mcp multiplexes read, draft and send behind one
  // manage_email tool, so the tool NAME cannot decide this one -- the operation
  // plus the draft flag can. This is what replaces the server's own
  // draft-only-email safety policy, which blocks drafting too: that policy keys
  // on ctx.operation alone and never looks at draft:true, so with it enabled the
  // mailbox is effectively read-only (verified live, 2026-08-10).
  if (mailKind === 'manage_email') {
    const op = String(toolInput?.operation ?? '').toLowerCase()
    if (!MANAGE_EMAIL_SEND_OPS.has(op)) return { deny: false }
    // The address check runs before the draft rule, so it applies to the send
    // AND to the draft the deny message would send us back to write.
    const unparseable = unparseableRecipients(toolInput)
    if (unparseable.length) return { deny: true, kind: 'unparseable-recipient', addresses: unparseable }
    const bad = unverifiedRecipients(toolInput, verify)
    if (bad.length) return { deny: true, kind: 'unverified-recipient', addresses: bad }
    // Fail safe: only an explicit draft request passes. A missing/ambiguous
    // flag is treated as a real send, even though the server would itself
    // force a draft when attachments are present.
    const draft = toolInput?.draft
    if (draft === true || draft === 'true') return { deny: false }
    return { deny: true, kind: 'draft-required' }
  }
  if (name === 'Bash') {
    const cmd = String(toolInput?.command ?? '')
    const exceptionConfig = readExceptionConfig()
    const ex = agentScriptException(cmd, agentName, exceptionConfig)
    // SELFGATED: the pinned script is itself the approval gate (see validSelfGatedException), so there is
    // no recipient or approval-binding check here; an "agents" grant for the same name excludes this one.
    // SELFGATEDLEVEL1: the grant follows the email_send autonomy level like an "agents"
    // grant does (owner decision 2026-11-17): at level 1 (signal-only autonomy) there
    // is no send, however self-gated the script is.
    const selfGated = !ex && agentSelfGatedException(cmd, agentName, exceptionConfig)
    if (selfGated && readEmailLevel() === 1) return { deny: true, kind: 'self-gated-level-1' }
    if (selfGated) return { deny: false, kind: 'self-gated-script' }
    if (ex) {
      // SENDAPPROVALBIND: a SEND-mode pass requires the py approval gate to be
      // bound in this agent's settings file, verified FIRST (before the
      // recipient checks): an unbound gate means no approval-level enforcement
      // exists at all. Drafts are deliberately untouched -- they put nothing on
      // the wire and never reach the approval gate.
      if (ex.mode === 'send' && !agentApprovalGateBound(agentName)) {
        return { deny: true, kind: 'approval-gate-unbound' }
      }
      const unparseable = unparseableRecipients({ to: ex.to, cc: ex.cc })
      if (unparseable.length) return { deny: true, kind: 'unparseable-recipient', addresses: unparseable }
      const bad = unverifiedRecipients({ to: ex.to, cc: ex.cc }, verify)
      if (bad.length) return { deny: true, kind: 'unverified-recipient', addresses: bad }
      return { deny: false, kind: 'script-exception' }
    }
    if (unverifiableSendConstruction(cmd, cwd)) return { deny: true, kind: 'unverifiable-construction' }
    if (isSendInvocation(cmd, 0, cwd)) return wrapperDepthHit(cmd) ? { deny: true, kind: 'wrapper-depth' } : { deny: true }
    if (scriptRunSends(cmd, cwd)) return { deny: true, kind: 'script-send' }
  }
  return { deny: false }
}

// Deny wording for the manage_email case. Unlike the sub-agent governance
// block this is not about who the agent is: drafting stays open, so the fix is
// to re-issue the same call with draft: true and hand the draft to the owner.
export function buildDraftOnlyMsg(ownerName) {
  return (
    'Kimeno email kuldese tiltott (draft-kapu). ' +
    'Ird meg ugyanezt draft: true kapcsoloval, es jelezd a tulajdonosnak ' +
    `(${ownerName}), hogy a Gmail piszkozatok kozott varja a jovahagyasat. ` +
    'Csak VERIFIKALT cimre. A kuldes gombot ember nyomja meg.'
  )
}

// Deny wording for an address the ledger does not know. This is the one deny
// the agent can clear on its own -- by going and finding where the address
// actually comes from. It names the exact command, so the cheap path is the
// correct path and not "write it anyway".
export function buildUnverifiedRecipientMsg(addresses) {
  const list = addresses.join(', ')
  const first = addresses[0] ?? 'cim@pelda.hu'
  return (
    `Nem igazolt cimzett: ${list}. ` +
    'Ez a kapu azert van, mert egy kitalalt cimre meno level neman elveszik ' +
    '(support@connectors.hu, 2026-08-14, 550 User doesn\'t exist). ' +
    'Ne talalgass es ne a support@/info@ szokast hasznald: keresd meg a cimet ' +
    'egy valodi forrasban -- a toluk kapott level From fejleceben ' +
    '(manage_email search: from:<domain> in:anywhere), az elo oldalukon, ' +
    'a Woo rendelesben vagy a Notion lapon. Aztan vedd fel a ledgerbe:\n' +
    `  node ${LEDGER_CLI} add ${first} --source <forras> --note "<honnan>"\n` +
    `  --source: ${SOURCE_HELP}\n` +
    'Ha nem talalsz forrast, a cim NINCS meg: mondd meg a gazdanak, ne kuldj levelet.'
  )
}

// Deny wording for a recipient piece that is not exactly one address. The fix
// is on the caller's side: one clean address per item.
export function buildUnparseableRecipientMsg(pieces) {
  return (
    `Nem ertelmezheto cimzett: ${pieces.join(' | ')}. ` +
    'A cimzett-mezo minden eleme (vesszovel vagy pontosvesszovel elvalasztva) ' +
    'pontosan EGY cim legyen: "cim@pelda.hu" vagy "Nev <cim@pelda.hu>". ' +
    'Ket cim egy elemben, cim a megjelenitett nevben vagy tobb <...> ' +
    'nem ellenorizheto a cimzett-ledgerrel, ezert a kapu tilt (fail-closed). ' +
    'Ird at a mezot tiszta cimekre, aztan kuldd ujra.'
  )
}

// Wording for a SEND-mode script-exception pass whose enabling approval gate is
// not bound in the agent's settings file (SENDAPPROVALBIND). The remedy is not a
// rewrite of the call: the agent must be restarted so the scaffold binds the
// email-approval-gate.py PreToolUse hook (it re-evaluates the grant on every
// spawn); until then every send under the exception stays denied (fail-closed).
export function buildApprovalGateUnboundMsg() {
  return (
    'EMAIL-KAPU: TILTVA. A script-kivetel engedelyezne a KULDEST, de az ugynok ' +
    'settings fajljaban nincs bekotve az email-approval-gate.py PreToolUse hook: ' +
    'a scaffold csak inditaskor koti be, es csak akkor, ha a kivetel mar akkor megvolt. ' +
    'Egy inditas utan adott kivetel mellett a jovahagyas (approval) nem is futna le, ' +
    'ezert a kapu fail-closed: a kuldes tiltva. Javitas: az ugynokot ujra kell inditani ' +
    '(respawn), hogy a scaffold bekotse az email-approval-gate.py hookot; a draft-mode ' +
    'hivasokat ez nem erinti.'
  )
}

// MCPSENDGRANT3581: the deny wording of a send through an mcpSend grant. Each names the fix the agent (or the owner)
// can make; none of them is lifted by rewording the same call.
export function buildMcpSendMsg(kind, details = []) {
  const d = details.join(', ')
  if (kind === 'mcp-send-level') {
    return 'EMAIL-KAPU: TILTVA. Az MCP-kuldesi kivetel csak levelenkenti jovahagyassal kuld, vagyis csak ' +
      `email_send = 2 szinten; most a szint ${d}. Javitas: a szintet a gazda allitja; addig irj piszkozatot.`
  }
  if (kind === 'mcp-send-field') {
    return 'EMAIL-KAPU: TILTVA. Az MCP-kuldesi kivetelnel a hivas csak a to, cc, bcc, subject, body, reply_to_uid es ' +
      `reply_to_folder mezot viheti (a jovahagyas horgonya ezeket fedi), es a to nem lehet ures. Gond: ${d}. ` +
      'Javitas: kuldd ugyanezt a levelet csak ezekkel a mezokkel.'
  }
  if (kind === 'mcp-send-pin') {
    return 'EMAIL-KAPU: TILTVA. Az MCP-kuldesi kivetel egy rogzitett szerver-definiciohoz kotott, es az MCP-konfig ' +
      `ettol elter vagy nem olvashato (${d}). Ezt nem te javitod: jelezd a fo ugynoknek, a gazda donti el.`
  }
  return buildApprovalGateUnboundMsg()
}

// SELFGATEDLEVEL1 (Szotasz #3369 review, point 3): mirror of the py gate's level-1
// hard deny, for the selfGated path the py gate never sees.
export function buildSelfGatedLevel1Msg() {
  return (
    'EMAIL-KAPU: TILTVA. A selfGated script-kivetel engedelyezne a kuldest, de az ' +
    'email_send autonomia-szint eppen 1 (csak jelzes): ezen a szinten sem az "agents", ' +
    'sem a selfGated kivetel nem kuldhet levelet (a script sajat jovahagyasa sem valt ' +
    'erre). Javitas: az email_send szintet 2-re vagy 3-ra allitja a gazda az ' +
    'autonomy-configban; a draft-mode hivasokat ez nem erinti.'
  )
}

// Wording for a call that needs the ledger while the ledger MODULE does not
// load (HOOKDEPLOAD1008). It goes to stderr with exit 2, not as the JSON deny:
// no rewrite of the call helps, the module has to be repaired, and that is the
// main agent's job -- this gate does not run in its session.
export function buildLedgerUnavailableMsg(err) {
  return (
    'EMAIL-KAPU: TILTVA. A kapu fuggosege (scripts/recipient-ledger.mjs) nem toltheto be ' +
    `(${err?.message ?? err}) -- fail-closed: a cimzett nem ellenorizheto, ezert a hivas nem mehet at. ` +
    'A modult a fo ugynok javitja (ez a kapu az o munkameneteben nem fut): jelezd neki.\n'
  )
}

// Pure builder for the deny message, so the brand/owner substitution is
// provable without spawning the hook. With the stock defaults (botName
// 'Marveen', ownerName 'Szabolcs') the wording is byte-identical to before.
export function buildGateMsg(botName, ownerName) {
  return (
    'Email-kuldes sub-agentkent tiltott (governance hard-gate). ' +
    `Kuldd a tervezett emailt (CIMZETT + TARGY + TELJES SZOVEG) ${botName}nek inter-agent uzenetben ` +
    `jovahagyasra; a kimeno emailt ${botName} kuldi. Csak VERIFIKALT cimre (soha nem nevbol talalt cim). ` +
    `Soha ne irj ala ${ownerName} nevevel, es soha ne kerj penzt senki neveben.`
  )
}

// Resolve the brand + owner display names for the deny message. The hook runs
// standalone (no config.ts), so read the install's .env directly, keyed off
// this file's own location (<root>/scripts/email-send-gate.mjs -> <root>/.env).
// Any failure falls back to the stock defaults, so the gate never breaks and a
// bare install keeps the original wording.
export function readBrandEnv(readFile = (p) => readFileSync(p, 'utf-8')) {
  const fallback = { botName: 'Marveen', ownerName: 'Szabolcs' }
  try {
    const envPath = join(dirname(fileURLToPath(import.meta.url)), '..', '.env')
    const raw = readFile(envPath)
    const pick = (key) => {
      const m = raw.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, 'm'))
      if (!m) return ''
      return m[1].trim().replace(/^["']|["']$/g, '').trim()
    }
    return {
      botName: pick('BOT_NAME') || fallback.botName,
      ownerName: pick('OWNER_NAME') || fallback.ownerName,
    }
  } catch {
    return fallback
  }
}

// --- thread-scoped reply (BONIMAIL910) --------------------------------------
// Owner decision 2026-09-10: ONE named agent may send outbound email, but ONLY
// into an EXISTING Gmail thread and ONLY to addresses that already appear in
// that thread's headers. The capability is granted per agent in code
// (agent-scaffold.ts appends --allow-thread-reply to this hook's command when
// the agent's capability list contains EMAIL_THREAD_REPLY_CAPABILITY); every
// other agent keeps the unconditional deny above.
//
// Why THREAD-MEMBERSHIP and not a topic rule: the 2026-06-25 incident that
// created this gate was a sub-agent mailing a FABRICATED address in the
// owner's name. Membership in an existing thread is checkable in code; "is
// this financial" is not. The narrowing closes exactly the failure shape that
// created the rule: a new address can never be introduced.
//
// Every branch below fails CLOSED: missing threadId, unparseable recipient,
// empty participant list, credential/fetch/HTTP error, timeout -> deny.

// One address token. Deliberately simple: it must match what appears both in
// the tool input and in Gmail's From/To/Cc header values.
const ADDR_TOKEN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi

// Parse one recipient entry ("addr" or "Name <addr>") to a bare lowercase
// address. Returns '' when the entry is not a single clean address -- the
// caller treats that as deny (an unparseable recipient must never slip past
// the membership check).
export function extractAddress(raw) {
  const s = String(raw ?? '').trim()
  // More than one '@' is ONE clean address only when the display name IS the
  // bracketed address ("jane@example.com" <jane@example.com>, a common client
  // form). "invented@example.org <known@example.com>" would otherwise pass the
  // trailing-bracket test as known@example.com, with a second address in the
  // display name the membership check never looked at.
  if ((s.match(/@/g) ?? []).length > 1) {
    const m = s.match(/^([^<>]*)<([^<>]+)>$/)
    if (!m) return ''
    const display = m[1].trim().replace(/^"(.*)"$/, '$1').trim()
    if (display.toLowerCase() !== m[2].trim().toLowerCase()) return ''
  }

  const angle = s.match(/<([^<>]+)>$/)
  const cand = (angle ? angle[1] : s).trim()
  return /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(cand) ? cand.toLowerCase() : ''
}

// Validate the send_email tool input as a thread-reply request. Pure.
// Returns { ok: true, threadId, recipients } or { ok: false, reason }.
export function threadReplyRequest(toolInput) {
  const threadId = toolInput?.threadId
  if (typeof threadId !== 'string' || !threadId.trim()) {
    return { ok: false, reason: 'threadId hianyzik (uj szal nyitasa tiltott)' }
  }
  const raw = [toolInput?.to, toolInput?.cc, toolInput?.bcc]
    .flatMap((v) => (Array.isArray(v) ? v : v == null ? [] : [v]))
  if (!raw.length) return { ok: false, reason: 'nincs cimzett' }
  const recipients = []
  for (const r of raw) {
    const addr = extractAddress(r)
    if (!addr) return { ok: false, reason: `ertelmezhetetlen cimzett: ${String(r)}` }
    recipients.push(addr)
  }
  return { ok: true, threadId: threadId.trim(), recipients }
}

// The membership decision itself. Pure. Empty participant list denies: a
// thread we could not read participants from authorizes nothing.
export function threadMembershipDecision(recipients, participants) {
  const set = new Set((participants ?? []).map((p) => String(p).toLowerCase()).filter(Boolean))
  if (!set.size) return { allow: false, reason: 'a szal resztvevo-listaja ures (fail-closed)' }
  for (const r of recipients) {
    if (!set.has(r)) return { allow: false, reason: `cimzett nincs a szalban: ${r}` }
  }
  return { allow: true }
}

// Collect every address that appears in the thread's From/To/Cc/Reply-To
// headers. Pure over the Gmail API thread payload (format=metadata).
export function extractParticipants(threadData) {
  const out = new Set()
  for (const msg of threadData?.messages ?? []) {
    for (const h of msg?.payload?.headers ?? []) {
      const n = String(h?.name ?? '').toLowerCase()
      if (n === 'from' || n === 'to' || n === 'cc' || n === 'reply-to') {
        for (const m of String(h?.value ?? '').matchAll(ADDR_TOKEN)) out.add(m[0].toLowerCase())
      }
    }
  }
  return [...out]
}

// Fetch the thread's participant addresses with the same credentials the Gmail
// MCP server uses (same mailbox the send would go through, so the gate and the
// send see the same thread). Path resolution mirrors the MCP server's own:
// GMAIL_CREDENTIALS_PATH / GMAIL_OAUTH_PATH env overrides, else ~/.gmail-mcp.
// Throws on ANY failure; per-request timeouts keep the whole check well under
// the hook's 10s budget (a hook timeout would be a NON-blocking error, i.e.
// fail-open -- the script must always decide first).
export async function fetchThreadParticipants(threadId, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch
  const readFile = opts.readFile ?? ((p) => readFileSync(p, 'utf-8'))
  const now = opts.now ?? (() => Date.now())
  const home = process.env.HOME || homedir()
  const credPath = process.env.GMAIL_CREDENTIALS_PATH || join(home, '.gmail-mcp', 'credentials.json')
  const keysPath = process.env.GMAIL_OAUTH_PATH || join(home, '.gmail-mcp', 'gcp-oauth.keys.json')
  // The MCP writes { tokens: {...}, scopes } and reads `tokens || file`; older files are flat.
  const stored = JSON.parse(readFile(credPath))
  const creds = stored?.tokens ?? stored
  let accessToken = creds.access_token
  const fresh = typeof creds.expiry_date === 'number' && creds.expiry_date > now() + 60_000
  if (!fresh) {
    const keys = JSON.parse(readFile(keysPath))
    const k = keys.installed ?? keys.web
    if (!k?.client_id || !k?.client_secret || !creds.refresh_token) {
      throw new Error('gmail credentials incomplete')
    }
    const res = await fetchImpl(k.token_uri || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: k.client_id,
        client_secret: k.client_secret,
        refresh_token: creds.refresh_token,
        grant_type: 'refresh_token',
      }).toString(),
      signal: AbortSignal.timeout(3500),
    })
    if (!res.ok) throw new Error(`token refresh failed: ${res.status}`)
    accessToken = (await res.json())?.access_token
  }
  if (!accessToken) throw new Error('no gmail access token')
  const url = 'https://gmail.googleapis.com/gmail/v1/users/me/threads/'
    + encodeURIComponent(threadId)
    + '?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Reply-To'
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(3500),
  })
  if (!res.ok) throw new Error(`thread fetch failed: ${res.status}`)
  return extractParticipants(await res.json())
}

// Deny wording for the thread-reply case: the agent HAS a send right, the
// specific call fell outside it. Says what the right covers and the way out.
export function buildThreadDenyMsg(botName, detail) {
  return (
    'Kimeno email ezzel a jogosultsaggal CSAK meglevo szalba mehet, es csak a ' +
    `szalban mar szereplo cimzettnek (szal-kapu). Elutasitva: ${detail}. ` +
    `Uj cimzetthez vagy uj szalhoz kuldd a tervezett emailt ${botName}nek ` +
    'inter-agent uzenetben jovahagyasra.'
  )
}

function allow() { process.exit(0) }

// GATEDEADLINE1222: the decision runs in a worker thread against a deadline, as in the self-pace, db-write and download gates: a
// decision that throws, never answers or outlives the deadline is a DENY, said by the main thread, which stays responsive.
// EMAIL_SEND_GATE_DEADLINE_MS can only lower it. The thread check that may follow asks the network: the whole run ends within
// RUN_DEADLINE_MS, inside the hook's own limit.
const DECISION_DEADLINE_MS = Math.min(5000, Math.max(100, Number(process.env.EMAIL_SEND_GATE_DEADLINE_MS) || 5000))
const RUN_DEADLINE_MS = DECISION_DEADLINE_MS + 3000

function decideInWorker(toolName, toolInput, cwd, agentName) {
  return new Promise((done, fail) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { emailSendGateWorker: true, toolName, toolInput, cwd, agentName } })
    const timer = setTimeout(() => {
      w.terminate()
      fail(new Error(`decision exceeded ${DECISION_DEADLINE_MS} ms`))
    }, DECISION_DEADLINE_MS)
    w.once('message', (m) => {
      clearTimeout(timer)
      w.terminate()
      if (typeof m?.decision?.deny === 'boolean') done(m.decision)
      else fail(new Error(m?.error ?? 'malformed verdict from the decision worker'))
    })
    w.once('error', (e) => { clearTimeout(timer); fail(e) })
    w.once('exit', (code) => { clearTimeout(timer); fail(new Error(`decision worker exited ${code} without a verdict`)) })
  })
}

function failClosed(err) {
  process.stderr.write(`Email-kapu: a hivas nem vizsgalhato (${String(err?.message ?? err).split('\n')[0].slice(0, 200)}), ezert TILTVA. `
    + 'Ha a parancs hosszu, bontsd kisebbre; a hosszu szoveget elobb ird fajlba a Write eszkozzel.\n')
  process.exit(2)
}

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }))
  process.exit(0)
}

// Run as the hook entrypoint only when invoked directly (not when imported by a
// test). Reads the PreToolUse payload from stdin and emits a deny decision for
// email-send tool calls. realpath both sides so a symlinked install path (the
// hook command is an absolute path that may traverse a symlink, e.g. /tmp ->
// /private/tmp on macOS, or a symlinked /home on Linux) still matches -- a raw
// url-vs-argv compare would silently no-op the gate (a security bypass).
function isInvokedDirectly() {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    const entry = process.argv[1] ? realpathSync(process.argv[1]) : ''
    return self === entry
  } catch {
    return false
  }
}
// MCPSENDGRANT3581: the read-only pin printer for the owner. It leaves no gate mark, so a hook run never ends here as
// an allow (the launcher denies an exit without the mark).
if (isMainThread && isInvokedDirectly() && process.argv[2] === '--print-mcp-pin') {
  const r = printMcpPin(process.argv[3], process.argv[4])
  if (!r.ok) { process.stderr.write(`MCP pin: ${r.reason}\n`); process.exit(1) }
  process.stdout.write(`${JSON.stringify(r.pin)}\n`)
  process.exit(0)
}
if (!isMainThread && workerData?.emailSendGateWorker) {
  try {
    const { deny: shouldDeny, kind, addresses } = gateDecision(workerData.toolName, workerData.toolInput, null, workerData.cwd, workerData.agentName)
    parentPort.postMessage({ decision: { deny: shouldDeny, kind, addresses } })
  } catch (err) {
    parentPort.postMessage({ error: String(err?.message ?? err) })
  }
} else if (isMainThread && isInvokedDirectly()) {
  process.on('uncaughtException', failClosed)
  process.on('unhandledRejection', failClosed)
  // HOOKVERDICT1202: the main branch ran. The launcher lets an exit 0 through only with this mark. Loaded here, not
  // statically: a missing helper leaves no mark (the launcher then denies), it never breaks the gate itself.
  try { (await import('./hooks/gate-verdict.mjs')).markGateEntered() } catch { /* no helper, no mark */ }
  let payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf-8'))
  } catch {
    allow() // malformed/empty input must never break the agent's tool calls
  }
  let decision
  try {
    const agentFlag = process.argv.indexOf('--agent')
    const agentName = agentFlag >= 0 ? process.argv[agentFlag + 1] : null
    decision = await decideInWorker(payload?.tool_name, payload?.tool_input, payload?.cwd || process.cwd(), agentName)
  } catch (err) {
    // HOOKDEPLOAD1008: the call needed the ledger, and the ledger module did
    // not load. Anything else that fails here is a deny too (GATEDEADLINE1222).
    if (!LEDGER_LOAD_ERROR) failClosed(err)
    process.stderr.write(buildLedgerUnavailableMsg(LEDGER_LOAD_ERROR))
    process.exit(2)
  }
  const { deny: shouldDeny, kind, addresses } = decision
  if (shouldDeny) {
    const { botName, ownerName } = readBrandEnv()
    // An address with no recorded source loses before every other branch,
    // including the thread-reply narrowing below: a verified thread cannot
    // vouch for an unsourced recipient.
    if (kind === 'unparseable-recipient') deny(buildUnparseableRecipientMsg(addresses ?? []))
    if (kind === 'unverified-recipient') deny(buildUnverifiedRecipientMsg(addresses ?? []))
    if (kind === 'raw-letter') deny(buildRawLetterMsg())
    if (kind === 'draft-required') deny(buildDraftOnlyMsg(ownerName))
    if (kind === 'wrapper-depth') deny(buildWrapperDepthMsg())
    if (kind === 'unverifiable-construction') deny(buildUnverifiableConstructionMsg(botName, ownerName))
    if (kind === 'script-send') deny(buildScriptSendMsg(botName, ownerName))
    if (kind === 'approval-gate-unbound') deny(buildApprovalGateUnboundMsg())
    if (kind === 'self-gated-level-1') deny(buildSelfGatedLevel1Msg())
    if (kind === 'mcp-send-level' || kind === 'mcp-send-field' || kind === 'mcp-send-pin') deny(buildMcpSendMsg(kind, addresses ?? []))
    // Thread-scoped narrowing: only when the scaffold wired this agent's hook
    // command with the flag (capability-driven, regenerated on every spawn),
    // and only for the direct send_email tool. Bash send routes and
    // manage_email stay fully gated even for the capable agent.
    if (kind === 'send_email' && process.argv.includes('--allow-thread-reply')) {
      const req = threadReplyRequest(payload?.tool_input)
      if (!req.ok) deny(buildThreadDenyMsg(botName, req.reason))
      let verdict
      try {
        const participants = await Promise.race([
          fetchThreadParticipants(req.threadId),
          new Promise((_, late) => { setTimeout(() => late(new Error('late')), RUN_DEADLINE_MS - performance.now()) }),
        ])
        verdict = threadMembershipDecision(req.recipients, participants)
      } catch {
        verdict = { allow: false, reason: 'a szal resztvevoi nem olvashatok (fail-closed)' }
      }
      if (verdict.allow) allow()
      deny(buildThreadDenyMsg(botName, verdict.reason))
    }
    deny(buildGateMsg(botName, ownerName))
  }
  allow()
}
