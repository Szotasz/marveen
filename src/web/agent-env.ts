// A sub-agent's own, NON-SECRET environment variables: the "env" field of agents/<name>/agent-config.json.
//
// Why a field of its own: since #2497 the dashboard strips the `env` key from an agent's .claude/settings.json and
// settings.local.json on every start (agent-scaffold.ts, AGENT_SETTINGS_STRIPPED_KEYS), because an env there reaches the
// hook commands too, and a PATH or NODE_OPTIONS there could point the gates somewhere else. A per-agent value an
// install legitimately needs (an agent's git identity name, a tool's mode) had no supported place since.
//
// The rules (owner decision 2026-12-02):
//   - only the owner writes it (PUT /api/agents/:name, an owner-session field; an agent cannot write its own
//     agent-config.json either, that file is behind the write gate);
//   - the names a launch, a gate, a hook or Claude Code itself reads are refused, fail-closed: every name this
//     install's own code reads (CODE_RESERVED_ENV_NAMES, generated from the code), the prefixes and names below, and
//     the proxy variables in any letter case. A refused or invalid entry refuses the whole save, nothing is dropped
//     quietly;
//   - a value is one line (no line break, NUL or other control character), at most ENV_VALUE_MAX characters;
//   - a SECRET does not belong here: the value is stored in plain text in agent-config.json and is visible to the
//     agent. Secrets go into the Vault (an MCP server's env binds a vault:<id>); the field's errors say so. There is
//     deliberately no secret-shape detection: a heuristic would let through whatever it does not recognise.
//
// At launch the entries are exported right after the channel-state fence (whose names are reserved) and before every
// other fixed export of the launch command, so a name the list misses still loses to the launcher's own value. The stored map is validated again at launch, and an entry that
// fails (a hand-edited file, or a name reserved by a later version) is not exported.

import { CODE_RESERVED_ENV_NAMES } from './agent-env-reserved.js'

export const ENV_NAME_MAX = 128
export const ENV_VALUE_MAX = 1024
export const ENV_ENTRIES_MAX = 32

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Prefixes (upper case) of names the launch, the gates, the channel plugins, Claude Code or a runtime read. */
export const RESERVED_ENV_PREFIXES: readonly string[] = [
  // Claude Code, Anthropic, this install, and the older install names.
  'CLAUDE', 'ANTHROPIC_', 'MARVEEN_', 'CLAW_', 'MCP_', 'OTEL_', 'DISABLE_',
  // Channel plugins and their state dirs (the launch fences them per provider).
  'TELEGRAM_', 'SLACK_', 'DISCORD_', 'GOOGLECHAT_', 'TEAMS_', 'GROMZO_',
  // The dynamic loader: library injection.
  'LD_', 'DYLD_',
  // Runtimes and package managers that load code or options from the environment.
  'NODE_', 'NPM_', 'BUN_', 'DENO_', 'PYTHON', 'PIP_', 'UV_', 'RUBY', 'GEM_', 'BUNDLE_', 'PERL', 'JAVA_', '_JAVA_',
  // Shells, tmux and the XDG base dirs (where configs and hooks are looked up).
  'BASH_', 'ZSH', 'TMUX', 'XDG_',
  // Git, SSH and signing.
  'GIT_', 'SSH_', 'GPG_', 'GNUPG',
  // Other model and cloud credentials Claude Code or the fleet reads.
  'AWS_', 'VERTEX_', 'CLOUD_ML_', 'OPENAI_', 'OPENROUTER_', 'OLLAMA_', 'CODEX_', 'GH_', 'GITHUB_', 'VAULT_',
  // The locale (it changes how hooks match text).
  'LC_',
  // Build and container tools that load code, credentials or a remote target from the environment.
  'CARGO_', 'RUSTUP_', 'DOCKER_', 'HOMEBREW_', 'PYENV_', 'NVM_', 'GRADLE_', 'DOTNET_', 'YARN_', 'COREPACK_',
  // Read by a runtime at process start, before any code of ours: OpenSSL and Electron.
  'OPENSSL_', 'ELECTRON_',
]

/** Exact names (upper case) beyond the prefixes and the generated list. */
export const RESERVED_ENV_NAMES: readonly string[] = [
  // Paths and the shell's own state.
  'PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'PWD', 'OLDPWD', 'TMPDIR', 'TMP', 'TEMP', 'IFS', 'ENV', 'SHELLOPTS',
  'BASHOPTS', 'PS1', 'PS2', 'PS3', 'PS4', 'PROMPT_COMMAND', 'CDPATH', 'FPATH', 'MANPATH', 'INFOPATH', 'CLASSPATH',
  'TERM', 'TERMINFO', 'LANG', 'LANGUAGE', 'TZ', 'SUDO_ASKPASS', 'HISTFILE',
  // Programs other programs start from the environment.
  'EDITOR', 'VISUAL', 'PAGER', 'MANPAGER', 'LESSOPEN', 'LESSCLOSE', 'BROWSER',
  // Shell and tool startup and options read from the environment (zsh reads its startup files from ZDOTDIR).
  'ZDOTDIR', 'GREP_OPTIONS', 'LESS', 'MAKEFLAGS', 'MFLAGS', 'GOFLAGS', 'GOPATH', 'GOROOT', 'RUSTC_WRAPPER', 'RUSTFLAGS',
  'KUBECONFIG', 'MAVEN_OPTS', 'GOPROXY', 'GOTOOLCHAIN',
  // The C library: character-set and message modules loaded from a path, and its tunables; a TLS key log file.
  'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'GLIBC_TUNABLES', 'SSLKEYLOGFILE',
  // TLS trust and name resolution.
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'CURL_HOME', 'WGETRC', 'HOSTALIASES',
  'RES_OPTIONS', 'LOCALDOMAIN',
  // Claude Code switches without one of the prefixes above.
  'MAX_THINKING_TOKENS', 'MAX_MCP_OUTPUT_TOKENS', 'API_TIMEOUT_MS', 'IS_SANDBOX', 'USE_BUILTIN_RIPGREP',
  'GOOGLE_APPLICATION_CREDENTIALS',
]

/** Proxy variables, refused in ANY letter case (curl reads the lower-case http_proxy). */
export const PROXY_ENV_NAMES: readonly string[] = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'FTP_PROXY', 'RSYNC_PROXY', 'GRPC_PROXY',
]

const EXACT = new Set<string>([...CODE_RESERVED_ENV_NAMES, ...RESERVED_ENV_NAMES, ...PROXY_ENV_NAMES].map((n) => n.toUpperCase()))

/** Whether a name may not be set through the field. Compared in upper case, so http_proxy and Path count too. */
export function isReservedEnvName(name: string): boolean {
  const upper = name.toUpperCase()
  return EXACT.has(upper) || RESERVED_ENV_PREFIXES.some((p) => upper.startsWith(p))
}

export type AgentEnvRefusal = { name: string; reason: 'invalid_name' | 'reserved' | 'not_a_string' | 'control_character' | 'too_long' }

export type AgentEnvCheck =
  | { ok: true; env: Record<string, string> }
  | { ok: false; error: string; rejected: AgentEnvRefusal[] }

const SECRET_HINT = 'A secret does not belong here (it is stored in plain text and the agent can read it): put it into the Vault.'

/** Validates a PUT body's env value. null and {} mean "no env" (clears the field). Nothing is dropped: one bad entry
 *  refuses the whole value. */
export function checkAgentEnv(value: unknown): AgentEnvCheck {
  if (value === null) return { ok: true, env: {} }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `env must be an object of NAME: "value" pairs. ${SECRET_HINT}`, rejected: [] }
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > ENV_ENTRIES_MAX) {
    return { ok: false, error: `env holds at most ${ENV_ENTRIES_MAX} variables.`, rejected: [] }
  }
  const rejected: AgentEnvRefusal[] = []
  const env: Record<string, string> = {}
  for (const [name, v] of entries) {
    if (!NAME_RE.test(name) || name.length > ENV_NAME_MAX) { rejected.push({ name, reason: 'invalid_name' }); continue }
    if (isReservedEnvName(name)) { rejected.push({ name, reason: 'reserved' }); continue }
    if (typeof v !== 'string') { rejected.push({ name, reason: 'not_a_string' }); continue }
    if (/[\u0000-\u001f\u007f]/.test(v)) { rejected.push({ name, reason: 'control_character' }); continue }
    if (Array.from(v).length > ENV_VALUE_MAX) { rejected.push({ name, reason: 'too_long' }); continue }
    env[name] = v
  }
  if (rejected.length) {
    const list = rejected.map((r) => `${r.name} (${r.reason})`).join(', ')
    return {
      ok: false,
      error: `env refused, nothing was saved: ${list}. A name this install, a gate, a channel plugin or Claude Code reads ` +
        `cannot be set here, and a value is one line of at most ${ENV_VALUE_MAX} characters. ${SECRET_HINT}`,
      rejected,
    }
  }
  return { ok: true, env }
}

/** POSIX single quote (the same escape as agent-process.ts shSingleQuote): any value is one inert shell word. */
function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * The launch command piece for a stored env map: `export NAME='value' && ` per valid entry, in name order. The map is
 * checked entry by entry again here; an entry that fails is left out and reported in `skipped` (names only, never a
 * value), so a hand-edited file or a name a newer version reserves is never exported.
 */
export function agentEnvLaunchExports(stored: unknown): { exports: string; skipped: string[] } {
  if (stored === null || stored === undefined || typeof stored !== 'object' || Array.isArray(stored)) {
    return { exports: '', skipped: [] }
  }
  const skipped: string[] = []
  const parts: string[] = []
  for (const [name, v] of Object.entries(stored as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) {
    const one = checkAgentEnv({ [name]: v })
    if (!one.ok) { skipped.push(name); continue }
    parts.push(`export ${name}=${quote(v as string)} && `)
  }
  if (parts.length > ENV_ENTRIES_MAX) return { exports: '', skipped: Object.keys(stored as object) }
  return { exports: parts.join(''), skipped }
}
