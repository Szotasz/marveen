# Bash sandbox per agent (BASH_SANDBOX_AGENTS)

**Measured: 2026-10-22, Claude Code 2.1.306, macOS, on throwaway child sessions (kanban 79f60a8a).**

## What it closes

The `bash-egress-parser` hook reads the command line. If an agent writes its code into a file and runs it that way
(`python3 crawl.py`, `node x.mjs`), the hook does not see the script's network call. This happened in a real case
too: Soma's audit crawler.

Claude Code's built-in sandbox (macOS Seatbelt plus a filtering proxy) acts on every command of the Bash tool and
on every child process of those. The agents listed in the `BASH_SANDBOX_AGENTS` setting run inside it.

Outbound, they reach only:
- the hosts of `store/egress-vendor-hosts.json`, or its domains together with their subdomains;
- localhost and the local network.

Every other host is blocked without a prompt, raw sockets and proxy bypasses included.

## Open read posture (optional, off by default)

`store/egress-allowlist.json` may carry `"bash_read_posture": "open"` (the Bash counterpart of the quarantine-reader's
`quarantine_reader_posture`). Then `scripts/hooks/bash-egress-parser.mjs` lets ONE plain fetch of any public host
through, and nothing else: `curl -q [-sS -I -m N -H 'Accept: ...'] <http(s) URL>` or
`wget --no-config --max-redirect=0 -qO- <URL>` (`-q` / `--no-config` first, so `~/.curlrc` / `~/.wgetrc` cannot add a
body or a header). No body, no credential or cookie header (only fixed headers: Accept*, Cache-Control, a numeric Range;
no free-text header or user-agent), no `$var`, backtick,
`~`, pipe, `;`, `&` or redirection, no secret-store word (vault, `.env`, token, secret, credential, password, `key=`,
bearer, auth, cookie), no redirect follower (`-L`), no file written, no IP literal, port or userinfo, no `.local`,
`.internal`, `.lan`, `.localhost` or wildcard-DNS host, no token-shaped (32+ hex/base64) run in the URL. Every pass
is appended to `store/bash-egress-read.jsonl` (host, path, query length, never the query text); if that cannot be
written, the command is judged as with the posture off. A missing key, any other value or an unreadable file means
"off": the behaviour is unchanged. Not covered: a public DNS name that points at a private IP (no lookup is done),
and the token-shape test is a heuristic.

**Risk: with `"open"` the read is an outbound data channel.** Any agent, the main one included, can send arbitrary
data to any public host in the URL path or in a subdomain, for example after a prompt injection. The token-shape
test only stops a token copied as is: anything re-encoded (letters only), split into chunks or put in the host name
passes. The read log records where a request went, it does not prevent it. Turning it on is a risk the owner of the
install accepts.

## Turning it on

1. Settings: `BASH_SANDBOX_AGENTS = soma` (several agents can be given, separated by commas or spaces).
   Empty by default, so nobody is sandboxed. It does not act on the main agent.
   - Any caller can add an agent.
   - Only the owner can REMOVE one: the same rule as for handing out credentials
     (`mayActAsOwner`, #2163). The logged-in owner session can (even when the browser also sends the
     stored token next to it); the shared token alone cannot (403), and neither can a device key. The reason: the
     sandboxed agent reaches the dashboard on localhost, and it holds the same token that the owner's UI uses;
     the token does not tell who the caller is. On an install without a dashboard login (no user exists yet), the
     token can do the removal too, just as it can hand out credentials.
   - The rule is the registry's `loosens` field: any setting whose change loosens a security control can
     carry it.
2. If the agent has to write outside its own folder and the `~/worktrees/<id>` folder, the owner adds the place to
   the `store/bash-sandbox-write-paths.json` file:
   ```json
   {"agents": {"soma": ["~/Library/Mobile Documents/com~apple~CloudDocs/!seo/SEO Projects"]}}
   ```
3. Restart the agent. On every start the dashboard writes the
   `store/bash-sandbox/<id>.settings.json` file and passes it with the `--settings` flag.
   A `watchdog.sh` restart passes the same file, if it exists.

Fail-closed: if the file cannot be written (for example the vendor list is damaged), or the agent runs on a remote
machine, the agent does not start. Because of `sandbox.failIfUnavailable`, Claude Code also exits if the sandbox does
not come up, and does not run without it.

## Why these settings (all measured)

| Setting | What we measured without it / with it |
|---|---|
| `network.strictAllowlist: true` | The agents run in `--dangerously-skip-permissions` mode, and in that mode a plain `allowedDomains` does NOT block: Claude Code approves the prompt for a new host on its own (example.com and github.com both went through). `strictAllowlist` blocks without a prompt (403, 0.01 s). In an unattended tmux session no prompt appears either, and the session does not get stuck. It works from user and from `--settings` sources, no machine-level (managed) setting is needed. |
| In a `--settings` file, not in the user settings | If the sandbox is in the user settings, a `.claude/settings.json` or `settings.local.json` in the cwd turns it off with a single `sandbox.enabled: false` line: the raw socket gets out, any host is reachable. The agent writes into its own folder, so it could do that. Given from `--settings`, a project file cannot turn the sandbox off, and it cannot add a host or a write location either. |
| `allowUnsandboxedCommands: false` | With `true`, a `dangerouslyDisableSandbox` request could leave the sandbox without a prompt in bypass mode. With `false`, it has no effect. |
| `network.allowLocalBinding: true` | The `localhost:3420` dashboard stays reachable. The sandbox's NO_PROXY also lets 127.0.0.1 and the private ranges through directly; the latter we did not measure. |
| `filesystem.allowWrite` | By default Bash writes only into the cwd and the temp folder. Writing `~/worktrees` is blocked, and so is `~/.npm` (npm gives a misleading "root-owned files, sudo chown" error for it). |

## What it does NOT cover (measured, or openly not measured)

- **Hooks and MCP servers**: they run outside the sandbox, and their network is free (measured: example.com
  HTTP 200 from both).
- **The agent can install a network path without the sandbox for its next start (a limit, NOT measured live;
  confirmed by reading the code).** The sandbox's `allowWrite` contains the agent's own folder
  (`agents/<name>`), and the project-level `.mcp.json` and the `.claude/settings.json` with the hooks are there.
  Claude Code runs these OUTSIDE the sandbox, with network (see the previous point), and
  `writeAgentSettingsFromProfile` builds on the existing `settings.json` at every start: it replaces its own
  gate entries and keeps foreign `PreToolUse` entries. So a listed agent can write an MCP server or a hook with its
  sandboxed Bash, and that runs without the sandbox, with network, from the next restart. Suggested separate step
  (not in this change): `.mcp.json` and `.claude/` leave `allowWrite` (as a write deny in the Seatbelt profile), or
  `writeAgentSettingsFromProfile` drops unknown hooks.
- **Write/Edit tool**: not sandboxed.
  - The generated files are protected by the 0555 `store/bash-sandbox` directory (and the 0444 files). In it,
    Write and Edit both fail with EACCES (measured), because they write through a temporary file. A 0444 file
    on its own, however, was overwritten (measured).
  - The sandboxed Bash cannot restore the directory: chmod and rename give EPERM (measured).
  - A process outside the sandbox running as the same user can, however: another, non-sandboxed agent's
    Bash, a hook or an MCP server.
- **Nothing protects `store/egress-vendor-hosts.json` against writes**: neither the self-pace gate nor the
  file mode (measured: Write and Edit ALLOW). A host written there by an agent would go on the sandbox's list at
  the next start, and would act in `bash-egress-parser` at once. This has been so since the hook, the sandbox does
  not make it worse. Suggested separate step: add it to the self-pace gate's protected files, like
  `egress-allowlist.json`.
- **Swapping mid-session**: Claude Code does not re-read the `--settings` file during the session (measured:
  after swapping in an extended file, example.com stayed blocked). A new session, however, let it through with the
  extended file.
- **Headless Chrome in the sandbox**: does not start. The Seatbelt profile narrows `sysctl` reads to a fixed list of
  names. hw.model, kern.hv_vmm_present, kern.boottime and 8 more give EPERM in the sandbox, are readable on the
  host, and no setting extends the list. That is why the dashboard renders the PDF, see below.
- **Known risk: truncated or broken responses from an allowed host.**
  - Through the sandbox's proxy, 3 of 30 dentalsalon.hu fetches failed, all on `sitemap.xml`: 2
    `IncompleteRead` at about 16 KB, 1 `RemoteDisconnected`. The same without the sandbox: 0 of 30.
    The home page and the prices page were 10/10 fine in both modes.
  - Earlier, in 2 of 13 runs, the home page and www also gave `RemoteDisconnected`.
  - We do not know the cause. A guess, not measured: the proxy closes certain responses (chunked transfer?) early.
  - The error comes as an exception, so it is not silent. Soma's scripts (`crawl.py`, `sitemaps.py`) get
    retries.
- **`brctl` does not run in the sandbox** ("Trying to invoke brctl from a sandboxed process", rc=1). Reading an
  iCloud file that is already downloaded works, but the sandboxed agent cannot bring down an evicted (cloud-only)
  file. This is an open question.

## PDF in the sandbox: POST /api/pdf/render

Body: `{"agent": "soma", "html_path": "/abs/riport.html", "pdf_path": "/abs/riport.pdf"}`, with a Bearer token.

- The `agent` field is **self-declared, not authentication**: the fleet uses one shared token, so anyone can
  write any agent's name in it. The field allows only what follows from it:
  - the agent has to be on `BASH_SANDBOX_AGENTS`;
  - it reads the HTML and writes the PDF only under the agent's sandbox write roots, with realpath,
    so a symlink cannot get out either;
  - it does not overwrite an existing symlink or directory, and it re-checks the PDF's target directory before
    the write (measured: it does not write into a directory swapped for a symlink during the render).
- It reads the HTML once, into memory. Chrome gets it from a single-document 127.0.0.1 origin;
  every other path is 404, NOT a file.
  - Opened as a file, a `file://` page could pull other local files into the PDF (`<iframe>`/`<object>`),
    even one that a Read rule forbids the agent to read. From an http origin Chrome does not load `file://`.
  - Measured (`pdftotext`): the text of a secret file outside does not get into the PDF on the new path, while
    rendered as a file it does. That is the control.
  - The self-contained report (`data:` images and fonts, as Soma's renderer writes it) works unchanged. The
    endpoint does not serve a relative `src`/`href`.
- Limits: body at most 8 KB, HTML at most 10 MB, PDF at most 50 MB, 90 s, at most two renders at a time (the rest
  get 429).
- Chrome runs with a fixed argv, without a shell, with a throwaway profile, and it has no network:
  - every request goes to a dead proxy (127.0.0.1:9, loopback included), except the document's own origin;
  - every other host name resolves to NOTFOUND (127.0.0.1 has to be excluded, or the rule does not let even the
    document load);
  - non-proxied WebRTC UDP is blocked.
  - Measured: a page whose image, stylesheet and script all point at a local listening server reaches nothing.
    The same page without the flags reaches the server.
  - JavaScript runs: with `--blink-settings=scriptEnabled=false`, `--print-to-pdf` did not write a PDF.

Client pattern (for Soma's `render.py`: the endpoint in the sandbox, the old Chrome path outside it; the
`SANDBOX_RUNTIME` variable is set by the sandbox):

```python
def html_to_pdf(html_path, pdf_path, agent, endpoint='http://127.0.0.1:3420/api/pdf/render',
                token_file='/Users/you/marveen/store/.dashboard-token'):
    html_path, pdf_path = os.path.abspath(html_path), os.path.abspath(pdf_path)
    if not os.environ.get('SANDBOX_RUNTIME'):
        subprocess.run([CHROME, '--headless', '--disable-gpu', '--no-pdf-header-footer',
                        f'--print-to-pdf={pdf_path}', html_path], check=True, capture_output=True, timeout=180)
        return
    token = open(token_file).read().strip()
    req = urllib.request.Request(endpoint, method='POST',
                                 data=json.dumps({'agent': agent, 'html_path': html_path, 'pdf_path': pdf_path}).encode(),
                                 headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {token}'})
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            res = json.load(r)
    except urllib.error.HTTPError as e:
        raise SystemExit(f'PDF render refused ({e.code}): {e.read().decode(errors="replace")[:300]}')
    if not res.get('ok'):
        raise SystemExit(f'PDF render failed: {res}')
```

Measured in the sandbox, with the endpoint on a development port: `SANDBOX_RUNTIME` was set, and the PDF was
made with a `%PDF-` header.

## Measuring again

`bash scripts/bash-sandbox-e2e.sh store/bash-sandbox/soma.settings.json dentalsalon.hu example.com`

The script starts a throwaway child claude with the given file. In the session, a python3 script written into a
file runs. Exit 0 if the allowed host answers, the blocked one is unreachable, and the dashboard is reachable
too.

Counter-check: the same without `network.strictAllowlist` gives exit 1 (example.com HTTP 200).
