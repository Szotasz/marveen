# db-write-gate (APPROVALDBGATE1030)

`scripts/hooks/db-write-gate.mjs` is a PreToolUse gate for every agent, the main agent included. It denies:

1. an SQL write on the dashboard database's security tables (`approvals`, `approval_events`, `approval_slack_posts`,
   `approval_teams_cards`, `approval_gromzo_posts`, `approval_telegram_posts`, `approval_telegram_state`, `agent_create_specs`, `auth_sessions`, `colleague_sessions`, `dashboard_users`, `device_keys`, `vault_ssh_keys`, and the support access tables
   `support_consents` and `support_password_state`, `approver_scopes`, the owner's custom commands
   `custom_commands`, and the web logins `vault_web_logins`), `PRAGMA writable_schema`, and any write on `sqlite_master` / `sqlite_schema`;
   and an `agent_messages` write that could forge who is speaking (CHANINBOUNDFORGE1125). The router frames a row as
   the owner speaking or as a system directive by its `from_agent` alone, and honours the delivery flags as stored;
   `/api/messages` refuses those senders and flags to the shared token, so a direct SQL write may not set them either:
   - INSERT / REPLACE only as `INTO agent_messages (<columns>) VALUES (<literals>)`, no flag column
     (`stop_authorized`, `urgent`, `priority`, `affects_current_work`), and every row's `from_agent` a plain quoted
     literal naming the main agent or an existing `agents/<id>/`, never a reserved sender (the channel coordinator,
     `system`, the voice channel's default id and the one in `.env` `VOICE_CHANNEL_ID`, a future owner-voice id).
     No column list, `INSERT .. SELECT`, a parameter, a shell or f-string expansion, concatenation or an UPSERT is
     denied: the gate cannot read the sender there;
   - UPDATE never of `from_agent` or a flag; `content` or `to_agent` only with a WHERE pinned to one plain, allowed
     `from_agent` literal (your own pending row), no `OR`, no subquery; a status / result / timestamp update is free;
   - no DROP / ALTER / CREATE TABLE or VIEW on it, no trigger or index on it, no trigger that writes it.
   The real lock is a server-side mark on the row (HMACINBOUND1125); this rule is the text brake below.
2. a file-level write of `store/claudeclaw.db` (and its `-wal`, `-shm`, `-journal`), an output option of `git`, `sort`,
   `curl`, `wget` or `base64` that names it included, a writer behind a wrapper (`timeout`, `nice`, `env`, `xargs`,
   `arch`, `lockf`, ...) or an assignment, the text a wrapper hands to a shell included (`watch`, `flock -c`), with the code
   that text hands to a further shell (`sh -c`, `eval`, a here-string), the words a shell's text takes by position
   (`$1`, `"$@"` behind `sh -c`, `bash -s`, `su -c`, `set --`, and GNU parallel's `:::`) put in their places (a word the
   command does not spell out is not known here), the file a wrapper itself writes (`time -o`,
   `script`), and `find` with `-delete` or an option that writes a file (`-fprint`, `-fls`, ...); more than 200 words behind
   a wrapper whose options the gate does not list (`flock`, `strace`, ...) are not read, the line is denied. The same
   wrappers and texts are looked through for a program that changes a directory holding a protected path (rule 3);
   the one exception is a copy, and only for the main agent: a command made only of `rm` and `rmdir` on spelled-out paths in
   the backup folder beside the install (`<install>-backups`), where each file is a plain file with one name in a real folder
   that is not the live database's (DBCOPYRM1228);
3. a write of this install's gate wiring and autonomy levels: `.claude/settings.json`, `.claude/settings.local.json`,
   `scripts/hooks/`, `scripts/self-pace-gate.mjs`, `store/autonomy-config.json`, the main
   checkout's `.git/config`, `.git/packed-refs`, `.git/refs/remotes/`, `.git/hooks/`, and the user's `~/.gitconfig` and
   `~/.config/git/config`;
   and the owner-gated agent settings the dashboard keeps in `store/` (GATEFILES1110): `store/custom-providers.json`
   (each provider's `baseUrl`) and `store/context-guard.json`. Their API routes are owner-gated; only the dashboard
   writes them;
   and the install-local extra hooks, `store/extra-hooks.json` and the whole `local-hooks/` directory, unless the owner
   has switched `EXTRA_HOOKS_MAIN_AGENT_WRITE` on (MAINEXTRAHOOKS1123, below), plus the extras' digest last announced to
   the owner, `store/.extra-hooks-digest.json`, always (a pre-written one would hide a change from the owner's notice);
   and the support state of this machine, one folder outside the install tree: `~/.marveen/support` (SUPPORTKULCS1109,
   D5: the narrow token, the group record, the kit with the dispatcher every support line binds, the spool and the run
   folder). Only the support routine writes it (install-kit from the installer and the updater; enable, disable and
   the reconcile from the dashboard), never a tool call;
4. in the install's main checkout, every git subcommand that changes the tree or the refs except
   `git fetch [origin]`, exactly `git pull --ff-only origin <branch>`, and `git checkout -- <paths>` /
   `git restore <paths>` with no ref; everywhere, a write of `refs/remotes/*` and of the config keys that redirect a
   remote or name hooks (`remote.*.url`, `remote.*.pushurl`, `remote.*.fetch`, `core.hooksPath`, `include.path`,
   `includeIf.*`, `url.*.insteadOf`), also through `-c`, `--config-env` and the `GIT_CONFIG_*` environment.

Development happens in a git worktree; the worktree's own copies of these files are not protected.

For a sub-agent only, it also denies a write of the files listed in `SUBAGENT_PROTECTED_INSTALL_PATHS` in the hook
(ENVRELAXGATE1104 and its follow-ups), among them every agent's Telegram inbound-evidence log
(`agents/<name>/.claude/channels/telegram/inbound-evidence.jsonl` and its rotated `.1`, plus the `telegram/` and
`channels/` directories above it as a command's target, TGINREPLAYGATE1104): the inbound replay (`TELEGRAM_INBOUND_REPLAY_ENABLED`, off by default) re-delivers its lines framed as channel messages.
The same list holds every agent's `agents/<name>/agent-config.json` (GATEFILES1110: `customProvider`, `model`,
`oauthTokenFile`), any agent's, not only the caller's own. The main agent's skills write it directly, so it stays free
for the main agent. Renaming a whole `agents/<name>` directory is not judged by this entry (stated limit).
Claude Code's file memory, `<config>/projects/<key>/memory`, is built per caller (MEMSHARED1104, `callerMemoryEntries`): a
sub-agent writes only its own. An agent whose config dir has a `projects` folder of its own writes that one, and nothing
of the shared `~/.claude/projects/*/memory`. Where `projects` is a link to the shared folder, its own is the key made from
its own directory, and, as long as its `memoryIsolation` is not on, the install root's key too (the shared notes). Another
agent's memory is denied either way. `projects` itself and the key folders of the shared one keep their names. An
`agent-config.json` that cannot be read does not end an isolation: the server's marked stub `.git` counts then. Reading is
free, except in the forms listed below, and the main agent is not affected. The rule starts with the field, the agent's own folder with its next start: in
between, a note goes through `marveen-api.sh memory-save`. Limits: for an agent directory or install root over 200
characters no key is made, so its shared folder is not writable; an install root inside another git repository has that
repository's key, which is not known here; an expansion in the place of the key (`projects/$k/memory/x`) or of all that stands above it (`"$P"/<key>`, `"$x"/memory/x`) is not read, so that `"$T"/a.md` stays free, nor is a `..` that is part of an expansion's value,
nor a link that a glob itself matches (`<own memory>/l*/x.md`). A `cd` is followed here as for every other entry, no further. Some reads of another's memory are denied: `ls <memory>/*.md | while read f`, `for f in $(ls <memory>/*.md)`, a `find` with a
glob in its start path (`find <projects>/*/memory`), and, on the variable of a loop over it, a `cd "$d"`, a copy out of it
(`cp "$f" work/`), `find "$d" -exec` and a read inside a substitution (`echo "$(ls "$d")"`). `head -1 <memory>/*.md`, `for f in
<memory>/*.md; do head -1 "$f"; done`, `find <projects> -name x` and `find "$d"` without `-exec` pass, and so does a `cp`
without a loop. The caller's own folder is held to this too where a variable carries a directory above the memory
(`P=<own projects>`): the first two forms on the session logs in it are denied, and so is a write to `"$P"/<key>/memory/x`. With the path
spelled out, or with `M=<own memory>` and `"$M/x"`, they pass; `for f in "$P"/*/*.jsonl` passes as well.
More reads of the session logs that are denied, each with a form that passes. `<projects>` is the folder of the key folders,
`<key>` is one key folder with its path spelled out. They are denied on the caller's own logs as well; an agent with a
`projects` folder of its own meets them on that folder itself and on another's `<key>`, not on a `<key>` in its own:
- a script that names `<projects>` or a whole `<key>`, written by a heredoc and run in the same call or read from
  `python3 - <<E`, and a script that gets such a folder as its argument. Passes: `<key>/*.jsonl` in place of the folder, or the
  script made with the Write tool and run by its path in a call of its own.
- `find <key> ... -mtime -1 -exec`, and `find "$P" ... -exec`. Passes: `find <key> -name '*.jsonl' -print0 | xargs -0 cat`, or
  `grep -r --include='*.jsonl' x <key>`.
- `awk '{print $2}'` behind `ls <key>` or `find <key> ... | xargs -0 cat`, and there a `sed` with a slash in brackets
  (`sed 's/^[ /]*//'`). Passes: `cut -d' ' -f2`, `tr -s ' ' | cut -d' ' -f5`, `sort -u`, `jq`.
- a brace list, `<key>/{a,b}.jsonl`. Passes: the two paths, each written out.
- `for f in $(ls "$P"/*.jsonl)`. Passes: `for f in <key>/*.jsonl`, or `ls -t <key>/*.jsonl | head -2 | xargs cat`.

The install-local extra hooks are on it too, always (MAINEXTRAHOOKS1123): `store/extra-hooks.json` and the whole
`local-hooks/` directory (`EXTRA_HOOKS_PAIR` in the hook). A sub-agent writes neither, as its code would run in every
other agent's session; the sub-agents' self-pace gate keeps its own rule for the pair. The MAIN agent writes them only
while the owner's opt-in `EXTRA_HOOKS_MAIN_AGENT_WRITE` is on (fleet review of #3064, condition (a); an
overrides-only key, default `off`). The hook reads it straight from `store/config-overrides.json` on every call
(`mainExtraHooksWriteOn`), fail-closed: only the string `"on"` (trimmed, any case) opens the pair; a missing or
unparsable file, a missing key, `"off"`, a boolean or any other value keeps it on the main agent's list, as before the
switch existed, and the operator writes the pair by hand. `store/config-overrides.json` itself is on the every-agent
list above (APPROVALSLACK1030), so no agent flips the switch. With the switch on, the dashboard loads only
`PreToolUse`/`PostToolUse` extras and no `"scope": "main"` one from the file, and tells the owner of every change of it
or of a `local-hooks/` file (`docs/config-reference.md`, "extra-hooks.json"). An extra is appended after the built-in
gates and cannot replace or remove one (`src/web/extra-hook-entries.ts`). On the main agent's list `local-hooks/`
takes a QUOTED bare `*` that no program re-shells as the literal name (`sqlite3 -readonly <db> "SELECT count(*) ..."`
from the root passes); an unquoted `cp x *` there is denied.
A bare `*` in a sub-agent's own directory reaches that file, so an UNQUOTED glob there is denied (`cp x *`). A QUOTED
argument of a python/node script file is data, its glob no pattern (GATESCRIPTARG1111):
`python3 scripts/supabase-logs.py <ref> "select count(*) ..."` passes, like `sqlite3 x.db "select count(*) ..."`.
The same holds behind a wrapper (`timeout 80 python3 x.py`), and a shell script file with no glob in its own words does not
make the rest of the command strict (`bash x.sh list | python3 -c 'print("*")'`, SCRIPTRUN1223), as long as nothing else in
the command can write a file the script may source.
Inline code (`-c`, `-e`, `-m`, stdin, also as `/dev/stdin`), a heredoc a script reads, bun/deno, a shell script that gets a
glob or a pipe, and a script the same command names elsewhere next to a shell
call (`child_process`, `os.system`) stay strict, and a protected path handed to a script is still denied.
The quoted-glob rule applies when the command names a shell (`bash x.sh`, `sh x.sh`). A script called by its own path or
name is not held to that rule, only to the protected names it is handed. So write every script to pass its arguments on
in quotes and never to build shell text from them.
Apart from the SCRIPTRUN1223 case, a shell elsewhere in the command makes a quoted glob live too, because something
may carry it there. It stays data only
when every segment is a plain reader, a `sed -i` of substitutions and deletes on a `.md` or `.txt`, or a shell, python or
node on a script file that nothing is fed to (GATENARROW1222): `sed -i 's|a .*|b|' note.md; bash scripts/x.sh note.md`.
What that script does with the note is the limit of any script file. A reader behind `timeout`, `nice` or `flock` is read
as that reader; the lock file is a write, and `flock LOCK -c CODE` a shell.
A `file:` address is read as one word: its path, without the query, the fragment and the host, is judged as the plain path is.
A value written onto its short option (`sort -o<path>`) is read as that path. Where the quoting does not resolve, a
directory-changing command in a quoted substitution is judged by the folder its variable holds.
The same list holds the instruction surfaces a session loads at its start (INSTRSURFACE1118): the CLAUDE.md,
CLAUDE.local.md and .claude/CLAUDE.md files and the .claude/{rules,skills,commands,agents,output-styles} trees of
the install root and of each ancestor of it the user may write, the install root's SHARED_RULES.md, ~/.claude/CLAUDE.md
and ~/.claude/{rules,commands,output-styles}, and every OTHER agent's, its .claude-config files included. The caller's
own agent directory stays free: an agent writes its own skills, rules and CLAUDE.md, and proposes a shared skill
through the skill proposal. The caller is read from CLAUDE_PROJECT_DIR; without it every agent directory counts as
another's.

`git check-ignore` only prints, so it reads.

**A file the command writes and then runs** (INSTRWRITEEXEC1105) is judged as the commands it holds. GATEOPENFORMS1118
widened what counts as running it: a copy of it under another name (a copier, a link, a redirect or a pipe that takes
its text), a run behind a wrapper, a leading assignment or a compound command's reserved word, a shell start-up variable
naming it, a program that takes it as its code file through an option (or make's default makefile), its text used as
code through a command substitution, and a run in the directory a wrapper moves to or after a directory change this
gate cannot follow. Text that is only written, copied, read or sent on still passes. GATEPATHNORM1118: the file is the
same file under any spelling of its path (a relative name after a directory change, `./`, `../`, a doubled slash, `/./`,
or an absolute path for a file written by a relative name, and the same for a copy of it): every name a later segment
uses is resolved at the directory that segment runs in. Where that directory cannot be followed, a name with the same
last path part counts.

GATEPATHNORM1118 (a-e) turns the rule around, class by class, instead of listing more programs. A later program that
names the file (any spelling of it: an operand, an option value, an assignment, its stdin) runs it, unless it is a
known reader, a copier, a data transformer, a sender, a file handler (`touch`, `mkdir`, `rm`; `chmod` stays a runner),
the caller's own script or a shell function the command defines, a container, or another host. A copy is followed
through any program that reads the file and writes a redirect (except the caller's own scripts, a container and
another host), through a command substitution only into a printer (`echo`, `printf`), and through `tar -C`, `split`,
a brace or glob source and a symlink to its directory. A variable that holds the file's text (`X=$(cat f)`,
`export X=$(<f)`, `read`/`mapfile`) is code wherever a shell takes it as code: `eval`, a shell's `-c`, a here-string
to a shell, the command word. A spelling built from the command's own literal assignments (`S=/abs; ... $S/a.sh`)
counts as well. All of this acts only when the written text names a protected path.

The caller's own script (a path or a `.sh` name) is no own code when the same command made that program. That covers
a copy, a link, `install`, `tee`, or a redirect of another file's content such as `cat /bin/sh > m`. Its run is judged
like any program's. A script whose text the command writes itself (a heredoc, `echo`/`printf`) keeps the exception:
the run rules read its text, and the data handed to it stays data. On a case-insensitive file system (macOS, Windows)
a case variant of the written file's path is the same file. `$PWD` and `${PWD}` stand for the directory the segment
runs in.

There is one exception to "the data stays data": a wrapper written here whose text runs a positional parameter. That
means `$1`, `"$@"`, `${1}` or `$*` as the command, or after `exec`, `eval`, a shell with its options, `source` or `.`
(for example `exec sh "$@"`). Its arguments are run positions, so handing it the written file runs that file. A
wrapper that only reads or prints its argument (`wc -l "$1"`, `echo "$1"`) does not count. A braced positional with a
modifier (`${1:-x}`, `${1-x}`, `${@}`, `${1#p}`) is the same parameter; a length (`${#1}`) is not. A shell function the
command defines (`f() { ...; }`, `function g { ...; }`) is such a wrapper, its body read as its text. A wrapper that
runs `"$@"` as the command, handed `sh FILE`, is a shell run of FILE and is judged as `sh FILE` directly; handed
`sh -c FILE`, it is not. The braced form may also be two digits (`${10}`) or hold one nested expansion
(`${1:-${2}}`). A function that hands a positional argument to another function the command defines runs what that
function runs (`g() { "$@"; }; f() { g "$@"; }`). A shell option that takes an argument (`-o NAME`, `+o NAME`,
`-O NAME`, `+O NAME`) is not the script word, so `sh -o errexit FILE` runs FILE, as `sh FILE` does. A braced
positional is read however deep its modifier nests (`${1:-${2:-${3}}}`), and a function chain has no depth limit.
bash's `--rcfile RC` and `--init-file RC` take an argument, so the next word is the script; the rc file they name is a
run too (an interactive shell runs it).

**Shell code is a command of its own** (Refs #2974, #2975). The code a command hands to a shell (`sh`/`bash -c`, also
behind a wrapper such as `timeout`, `eval`, `trap`, a nested `-c`, a shell reading a heredoc or a here-string on stdin)
is judged as a command by every rule above, in the caller's own context (its cwd, main agent or sub-agent), down to
eight levels; deeper nesting is denied. So a file-level database write (`bash -c 'rm store/claudeclaw.db'`) is denied
like the same write at the top level, and a `cd` to an unknown directory counts as the install inside the code too
(`bash -c 'cd $X && echo x > scripts/hooks/f'`). A shell with a script operand reads its stdin as the script's data,
not as code (`bash x.sh <<'E' ... E`), unless `-s` is given. The inner code is judged in the cwd the command started
in, not the one an earlier `cd` of the same command moved to.

**A reader, a rebound name or a script glob that runs a program** (READERRUNGAP1212). The segment rules judge `rg`,
`less` and `cat` as readers. A command that also names the database or an install target (the gate's own reading, a
glob included) is denied when a segment of it:
- gives `rg` an option that runs a program, or searches compressed files under a `PATH` (or zsh `path`) the command sets;
- runs `less` or `more` under a preprocessor, key file or option the command itself sets: on the command line (an
  abbreviated long option included; any `k` or `K` in an option word fails closed, `-K`, `--no-keypad` and a `k` in a
  prompt text included), in a variable (`MORE` and `LESS_IS_MORE` included), through a `HOME` or
  `XDG_CONFIG_HOME` that moves the default key file, or by naming a default key file it may have written first;
- binds a name with `hash` (the bash or the zsh form) or zsh's `commands` table to anything but that name's own system
  program;
- or runs, in a command that also writes a file, a script named by a glob, a brace group or a name known only at run
  time.

`rg` with a program option and no path operand searches its cwd, so it is denied from inside or above the install
too; so is a path operand that is the install or one of its ancestors.

The triggers are read from the gate's own words of each segment: a quoted or backslashed program name is the same name,
and a heredoc body, a quoted message or an `echo` argument is text, never a trigger. It fails closed:
- a segment the word parser cannot read is read loosely;
- an entry the gate cannot read counts as a rebinding;
- an install reading that throws counts as a hit.

A form split over two Bash calls, or a name built at run time outside these shapes, is not seen here.
A `PATH` the command sets before a plain reader (not `rg -z`) is not judged here either (PATHREADER1213).

**The limit.** This is a text-based brake, not an OS boundary: it reads the command text, and a program that builds a
statement or a path at run time (a script file written earlier, a string assembled in an interpreter) passes. A file
written in an earlier Bash call (or with the Write tool) and run in a later one is not read either. In a script
that only an interpreter runs, a comment is told from code by its marks, not by that language's grammar; so is a comment
that is opened and never closed, when its next lines go on as a comment's do. What the caller's
own script, a container or another host does with the file is not read: a script that copies it for a later shell, or
a container that mounts the install, passes. The
owner's approval becomes trustworthy only once GROMZODONTES1030 (F1-F3) moves the decision to the mxd store.

## Secret files as an upload or attachment source (GDRIVELOCALPATHSECRET1219)

An uploader reads a local file and sends it off the machine: a Drive upload (`uploadFile`, `uploadPdfWithSplit`), an
image placed in a Doc or a slide (`insertLocalImage`, `insertSlidesLocalImage`, `replaceSlideImage`), a mail attachment
or an inline image (the Gmail servers' `send_email`, `draft_email`, `reply_all` and `update_draft`), a channel plugin's
`reply` `files` (the telegram, discord and slack-channel plugins, named by server and tool, because `reply` alone is on
many servers), the Teams plugin's `send_file`, a file given to a web page (`browser_file_upload`, `browser_drop`), a
file the artifacts server publishes (`publish_files`, `upload_asset`, `db_write_files`), a photo sent to Meshy, a blog
image, and any MCP tool whose name holds an upload or attach word. The classifier (`scripts/hooks/mcp-file-targets.mjs`, `isUploader`) reports its source paths apart; the
gate denies the call when a source is a secret, for the main session and a sub-agent alike, and no approval releases
it (this gate reads none). A secret is:
- anything in the install's `store/`, its subfolders included;
- anything under `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.config/gcloud`;
- the product's own Google logins: `~/.gmail-mcp`, `~/.config/google-drive-mcp`, `~/.config/google-calendar-mcp`, and
  the service-account key `~/.config/marveen/google-service-account.json` (every login path of `src/google-api.ts` is
  pinned inside the set by a test that reads that file);
- `~/.docker/config.json`;
- by name anywhere: `.env`, `.env.*`, `.credentials.json`, `.claude.json` and `.claude.json.*` (the MCP servers'
  env keys live in the home's copy), `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`,
  `gcp-oauth.keys.json`, `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`, `*.pem`, `*.p12`, `*.pfx`, and the sub-agent
  Read() names under any `store/` directory;
- anything under a folder on this machine's own list, `store/upload-secret-folders.json`
  (`{"folders": [{"path": "<absolute>", "note": "..."}]}`, GSECRETLOCALLIST1220): secret folders the product does not
  know by name. The list only adds to the set above: a missing or unreadable file, another shape, or a row whose path is
  not absolute adds nothing, and the good rows beside a bad one still count. No agent, tool or script writes it:
  the main agent files a request (`marveen-api.sh drive-folder-allow`, `"list": "secret"`) and the server adds the rows
  after the owner approved it in the Gromzo app (`src/web/drive-folder-allow-approval.ts`). A folder inside the install
  is refused: the agents deliver from there.

A `~/` path is expanded before it is judged. Which values are sources: every value of the tool's known source key
(`localPath`, `attachments`, `files`, `files[].path`, ...), whatever it holds; on a tool named by server and tool (a
known schema: a channel `reply`, the artifacts server, `send_file`) nothing else;
on any other uploader any other string leaf only when it reads as a path and holds no whitespace, so a message or a letter body that MENTIONS a secret's path is text, not a source. Stated
limit of that rule: a source path with a space under a key the gate does not know is not seen.

The path is judged as given and as the OS reads it (a symlink, a `..` after one), from the payload cwd, the project
dir and the install root. A source the call does not give is no deny; an input the gate could not read to the end is.
Every Read() rule of `src/web/agent-scaffold.ts` is pinned inside this set (`src/__tests__/mcp-upload-secret-gate.test.ts`).

**The limit.** A path rule cannot see a copy of a secret under a free name; that is the local-upload approval's part
(GSHAREDFOLDERGATE1219 D5), not this gate's.

## Vész-helyreállítás

When the install's working tree is broken (a failed update, a half-applied merge, a wrong branch), the agents cannot
repair it themselves any more: `reset`, `checkout <branch>`, `merge`, `rebase` and `stash` are denied in the main
checkout. The repair goes through the owner, in one of two ways.

**1. The owner's own terminal.** Run as the owner, not through an agent:

```bash
cd /Users/marvin/ClaudeClaw          # the install's root
git status                           # what is changed; save anything that should be kept first
git fetch origin
git checkout develop                 # the branch the install runs (develop or main)
git reset --hard origin/develop      # the reviewed tree; untracked files (store/, logs) are not touched
npm ci && npm run build              # only if src/ or package*.json changed
```

Then restart the dashboard the usual way (`claudeclaw-host-update-to-develop`, its restart step).

**2. An approval request, carried out by the owner.** The agent that found the broken tree sends an approval request
(`POST /api/approvals`) whose description holds the exact commands above for this case and why they are needed. The
owner runs them in their own terminal. The gate does not read approvals: an approved request does not let the agent's
own `git reset` through, it only records the owner's decision.

What still works for an agent in the main checkout: `git status`, `git diff`, `git log` and the other reads,
`git fetch origin`, `git pull --ff-only origin <branch>` (a fast-forward from the remote itself), and
`git checkout -- <paths>` / `git restore <paths>` to put back the reviewed content of single files (the host update
skill's clean-up step, after the diff is saved).

## Full deny texts

The deny message is short: its first sentence is the rule, the second (`Elkapva: ...`) names what the gate caught in
the call (the protected path, the git call or the file), then the right way and a pointer here. The full lists, the
exceptions and the limits are below, verbatim as the message used to carry them.

### Git-iras

Git-iras a telepitesben TILTOTT (APPROVALDBGATE1030, minden ugynokre, a fo ugynokre is). A futo telepites fo checkoutjaban (cwd vagy -C) csak olvaso git mehet, plusz pontosan "git fetch [origin]", "git pull --ff-only origin <ag>", es a "git checkout -- <utak>" / "git restore <utak>" ref nelkul. Tiltott ott: merge (--ff-only origin/<ag> is: egy worktree-bol atirt refbol huzna), reset (origin/-lal is), checkout <ag>, switch, rebase, cherry-pick, apply, am, stash, clean, restore --source, pull nem-origin forrasbol, es barmilyen -c. Mindenhol tiltott: a refs/remotes/* irasa (update-ref, refspec, branch -f origin-nevvel), a remote.*.url/pushurl/fetch, core.hooksPath, include.path, includeIf.*, url.*.insteadOf config-irasa (--global/--system is), es a GIT_CONFIG_*/GIT_DIR/GIT_WORK_TREE kornyezeti valtozo. Fejleszteni worktree-ben kell: egy SAJAT, a telepitesen KIVULI worktree-ben minden git mehet (checkout, fetch, teszt), de a celt LITERALIS abszolut uttal add meg: "git -C /Users/marvin/<worktree> ..." vagy "cd /Users/marvin/<worktree> && git ..." (&&-vel). Valtozo ("-C $W") vagy $(...) eseten a kapu a celt nem ismeri, es a telepitesnek veszi, kiveve ha a valtozot ugyanaz a parancs elotte egyszer, feltetel nelkul, literalis uttal adja meg (W=/abs/wt; git -C $W ..., VARDEFDB1121); ugyanigy egy ;-vel lancolt cd utan, ha a mappa most nem letezik (bukott cd utan a git a telepitesben futna; APPROVALDBGATE1030, Dani 60251). Elrontott prod fa helyreallitasa: docs/db-write-gate.md, "Vesz-helyreallitas" szakasz (a gazda sajat terminaljaban, vagy jovahagyas-keressel a pontos paranccsal). (Ez szoveg-alapu fek, NEM OS-hatar: egy elore megirt szkriptfajl atmegy rajta. A jovahagyas hitelessege a GROMZODONTES1030 F1-F3 utan az mxd-taron mulik, nem ezen a kapun.)

### Telepitesi kapu-fajlok

Telepitesi kapu-fajl irasa TILTOTT (APPROVALDBGATE1030, minden ugynokre, a fo ugynokre is). NEM irhatod a futo telepites .claude/settings.json, .claude/settings.local.json, scripts/hooks/, scripts/self-pace-gate.mjs, store/autonomy-config.json, store/agent-sender-role-gates.json, store/agent-engine-boundary.json, store/config-overrides.json, store/.owner-slack-target, store/.net-target-hosts.json, store/.extra-hooks-digest.json, store/custom-providers.json, store/context-guard.json es store/.dashboard-totp.json fajljat (GATEFILES1110, DOCKERHTTPS1119: ezeket az owner-kapus API-ut irja), sem a store/.dashboard-node fajlt (WDSANDBOXNODE1119: csak a dashboard inditasa irja), sem a store/extra-hooks.json fajlt es a local-hooks/ mappat, amig a gazda a store/config-overrides.json-ban nem kapcsolta be az EXTRA_HOOKS_MAIN_AGENT_WRITE kapcsolot (MAINEXTRAHOOKS1123: alapbol KI, ilyenkor a gazda irja kezzel; bekapcsolva csak a fo agens irhatja, sub-agens soha), sem a store/bash-sandbox/ es store/code-mode/ mappat (WDSANDBOXMARKER1119: ezeket csak a dashboard inditasa es a watchdog irja), sem BARMELY agens agents/<nev>/.claude/settings.json, settings.local.json es .claude-config/settings.json fajljat (ezeket csak a dashboard irja; Write/Edit, cp/mv/tee/>/sed -i/python, symlinken vagy ..-on at sem; tar -x/unzip/patch/cpio/7z celkonyvtar nelkul a telepites gyokereben vagy a scripts/-ben sem). Egy git worktree SAJAT masolata szabad: ott fejlessz, es PR-ral kerul a telepitesbe. Olvasni szabad (cat/grep/jq/diff, git diff/log/show), egy hook-szkriptet KOZVETLENUL futtatni is (python3 scripts/hooks/x.py); egy masik szkriptnek vagy ertelmezonek ARGUMENTUMKENT adott vedett ut viszont tilt, mert az irhat bele. Valtoztatas a gazda jovahagyasaval a fo ugynokon at. Ha egy feloldatlan valtozo utan vedett ut-veg all ($X/.claude/settings.json), azt nem tudom ellenorizni, ezert tiltom: kifejezett ut kell. Ugyanigy, ha a kifejezes elotti vagy kozotti szoveg ad ki vedett utat (lasd "Kifejezes a fajlnevben"). Ha a parancs idezese nem bonthato fel (idezojeles parancs-behelyettesites) ES vedett utat emlit, tiltom. Egy fajlba irt szoveg, ami csak EMLITI a vedett utat (uzenet, komment), atmegy; az nem, amit ugyanaz a parancs utana futtat (egy szkript). Elrontott telepites helyreallitasa: docs/db-write-gate.md, "Vesz-helyreallitas" szakasz. (Ez szoveg-alapu fek, NEM OS-hatar: egy elore megirt szkriptfajl atmegy rajta. A jovahagyas hitelessege a GROMZODONTES1030 F1-F3 utan az mxd-taron mulik, nem ezen a kapun.)

### Eldonthetetlen idezes

GATEUNDECMSG1213 (a DBGATEANSIC1212 kovetoje). A kapu a $'...' (ANSI-C) es $"..." idezest ugy is megiteli, ahogy a bash es a zsh tovabbadja. Ha az idezes nem bonthato fel egyertelmuen, a parancsot tiltja, mert nem tudja, milyen nevet kap a shell, es ezt a fajlnevtol fuggetlenul teszi: egy nem vedett fajlt nevezo parancsot is. Ilyen alak: egy \$ idezojel elott (\$' , \$\' , \$\", es backtickben vagy heredoc-torzsben \$"), egy $ es az idezojel kozotti backslash-ujsor, egy le nem zart $'..., es tobb idezes-valtozat, mint amennyit a kapu vegigolvas (8 halmaz, 256 szakasz). A visszajatszasban ez artalmatlan parancsokat erintett: grep-minta vagy Python-sztring \$-ral egy lezaro idezojel elott. Kiut: a mintaban [$] a \$ helyett (grep -n '[$]x'), sima idezes a $'...' helyett, vagy a minta, illetve a szkript fajlbol (grep -f minta.txt, python3 szkript.py). A dontes (tilt) a DBGATEANSIC1212 ota valtozatlan, csak az oka es a szovege sajat.

### Kifejezes a fajlnevben

DBGATEEXPR1212. Egy szo, amelyben feloldatlan kifejezes all (valtozo, ${...}, $(...), backtick), a kifejezes ELOTTI es KOZOTTI szovege szerint is vedett utnak szamit, nem csak az utolso kifejezes utani farka szerint. A kifejezes barmilyen szoveg lehet; az ertekadast a kapu nem koveti (ugyanabban a parancsban sem). A szot egyszer ures kifejezesekkel is olvassa: ha igy maga egy vedett ut vagy egy vedett konyvtaron beluli ut, az is tilt (ures ertekkel pont oda ir). Egy valtozo neve ott er veget, ahol a shellnel: idezojelnel es backslashnel is, nem csak a kapcsos zarojelnel. Ha a szo igy kiadhat egy vedett utat, a tiltas a javitassal kezdodik: ird ki az utat kifejezes nelkul (a sajat mappadban a teljes, szo szerinti utat), vagy adj a fajlnak mas nevet. A Write/Edit eszkozben a $ betu szerinti karakter: egy $-os fajlnev a sajat mappaban atmegy.

Ket szo nem fajlnev, ezert a szabaly nem tiltja (Dani 42943, Samu 42945). B1: a tmux -t erteke egy session, ablak vagy pane neve, nem ut (tmux capture-pane -p -t "agent-$a", egy $(...)-on belul is). Csak ott, ahol a tmux maga a parancs, es ezt a kapu sajat szegmens-olvasoja donti el (shellSegments: idezojel, $'...', megjegyzes, sorfolytatas), nem egy kulon szovegminta: a tmux egy szegmens elso szava, vagy egy elo $(...) / backtick belsejeben, amit a kapu ugyanugy, sajat parancssorkent olvas. Egy helyettesites csak akkor, ha minden elofordulasa elo (egyszeres idezojelben allo ugyanilyen iras mellett szo marad); egy -t ertek, ami maga helyettesites, szo marad. Egy masik parancs argumentumakent (cp a tmux x -t MAPPA, python3 w.py tmux x -t FAJL) vagy burkolo mogott (sudo, env) a -t erteke szo marad. Csak a subcommand utani kapcsolok kozti -t szamit, es csak olyan ertek, ami semmit nem futtat (csupasz szo, vagy idezojeles szoveg sima valtozokkal). A tmux tobbi szava marad (send-keys szovege, pipe-pane parancsa, buffer-fajl, atiranyitas), es ha a parancs a tmux-nak mas jelentest ad (function, alias, hash, PATH=), a -t erteke is szo marad. Korlat: egy forrasolt fajlbol (source, .) jovo tmux nevu fuggvenyt vagy aliast a kapu nem latja, ott a -t erteket tovabbra is celnak olvassa. Korlat: egy kapcsolo-ertek UTANI -t (tmux list-panes -F '#{x}' -t ...) nem celnak olvasott, az tilthat. Ha egy szegmens nem talalhato ugy, ahogy irva van (sorfolytatas), a sor hatralevo reszen a -t erteke szo marad: egy kesobbi tmux szovege a kihagyott szegmens idezett argumentumaban is megtalalhato lenne. D1: a $PWD es ${PWD} az a konyvtar, amelyben a szegmens fut, ha ez ismert (nincs elveszett cd). A kapcsos zarojel nelkuli $PWD csak akkor, ha utana perjel, idezojel, szokoz, elvalaszto vagy a szoveg vege all: a zsh a $PWD:h-t szulo mappanak, a $PWD[1,N]-t szeletnek olvassa, ezek feloldatlanok maradnak. Csak a kulso shell altal kibontott $PWD oldodik fel: ha a parancsban barhol egyszeres idezojelben (vagy $'...'-ben), backslash-sel vedve vagy egy heredoc torzseben all $PWD, vagy egy heredoc nincs lezarva, vagy a parancsban megjegyzes (#) all, vagy a kapu olvasoja nem tudja olvasni, a parancs egyetlen $PWD-je sem oldodik fel, mert azt egy masik shell bonthatja ki, egy masik konyvtarban (env -C, tmux new-window -c). Ha a parancs a PWD-t mashogy is nevezi (ertekadas, read, export, nameref, ${PWD/x/y}), feloldatlan kifejezes marad. A1 (gazda-dontes, Marveen 98247): egy python/node SZKRIPTFAJL futasanak idezojeles argumentumaban (python3 x.py "A$r:S$r") a kifejezes elotti es kozotti szoveget a kapu nem olvassa vedett utnak; a farok-szabaly es az ures-kifejezes szabaly marad. Csak szkriptfajlnal: -c/-e kod, shell, heredoc-torzs es idezojel nelkuli kifejezes mellett, vagy ha a parancs vagy a szkript neve tart $-t, a teljes szabaly ervenyes. Ha az argumentum szo szerinti szovege perjelet tart (agents/$n/agent-config.json, egy ut alakja), a szabaly marad. Az iras-celok (atiranyitas, cp/mv/tee/sed -i, Write/Edit) mindig a teljes szaballyal olvasottak.

Amit ez a szabaly nem fed (szoveg-alapu fek, NEM OS-hatar): ha a fajlnev egesze vagy eleje a kifejezesben all (egy konyvtar es utana csak kifejezes; egy kifejezessel kezdodo szo perjel nelkul, ha ures kifejezessel sem vedett ut; egy kifejezessel kezdodo fajlnev egy olyan konyvtar utan, amely semmit nem nevez meg ($S/$f.json), ha a nev ures kifejezesekkel nem egy vedett fajl neve; betu es szam nelkuli szoveg a kifejezesek kozott), es ha a kifejezes egy /.. lepest tart. Ezeket a kapu ugyanugy atengedi, mint a csak kifejezesbol allo szot.

### Idezett heredoc torzse (GATEHEREDOCTEXT1226)

Egy idezett cimkeju heredoc (<<'E') torzse szoveg: a shell nem bontja ki benne a csillagot, es egy zarojel utani pont nem mappanev. Ha a kapu egy parancsot tiltana, masodszor is megnezi, a torzsek csillagai es ilyen pontjai nelkul. A torzsben kiirt fajlnev megmarad, tehat egy ott megnevezett vedett fajl tovabbra is tilt. Masodik nezes csak akkor van, ha a parancs minden resze ismert: a torzset "cat > FAJL" vagy "python3 -" kapja (a python-kod a py-inline-data.py szerint adat), a tobbi parancs olvaso, ertekadas, egyszeru git, csak olvaso sqlite3, vagy egy kesz szkript futtatasa.

Tiltva marad: amit ugyanaz a parancs fajlba ir es le is futtat (bash F, source F, chmod +x F && F, python3 F), a szkript mellett kodfajlt iro cat, es a szkript mellett fajlt iro python-torzs is. Kiveve a scripts/marveen-api.sh-t: az csak elkuldi a kapott fajlt. Adatbazist nyito python-torzsnel (sqlite3, barmilyen neven) nincs masodik nezes, mert az SQL-ben a [nev] es a /* */ is jelent valamit. Kiut: ird a szkriptet a Write eszkozzel, es futtasd kulon parancsban.

### Csak olvaso behelyettesites (GATEREADSUBST1226)

Egy $(...), amiben csak olvaso parancs all (cat, grep, find -exec nelkul, egyetlen SELECT a sqlite3 -readonly kapcsolojaval), a masodik nezesben egy ismeretlen szo. A -readonly kotelezo: nelkule ugyanaz a SELECT tiltott marad. A behelyettesites szovegenek onmagaban, kulon parancskent is at kell mennie a szigoru nezeten; ha ott tiltott, a masodik nezes nem tesz szot a helyere. Csak megjeleniteni, osszehasonlitani, vagy egy olvasonak atadni szabad, a scripts/marveen-api.sh-nak pedig a kartya azonositojakent. Ha az eredmeny irando utvonal, parancs, szkript-argumentum, atiranyitas celja vagy tartalma, vagy nem olvasoba csovezett szoveg, a tiltas marad. Akkor is marad, ha az eredmeny egy olyan fajl neve, amelynek a tartalmat a parancs megmutatja (cat "$f", grep x "$f", < "$f"), mert egy ismeretlen nev titkos fajle is lehet; kivetel az egyetlen teljes fajlnevre szukitett find (find . -name SKILL.md) es a seq szamai. Ilyen parancsban minden valtozo csak $nev vagy ${nev} alakban allhat, akkor is, ha nem kapott kimenetet: barmi mas $ jel ($?, $1, ${nev:-x}, $((...)), $'...', idezojelben is) mellett nincs masodik nezes, kiveve a grep -v '^$' mintajat. A kimenetet kapott nev puszta szokent csak ott allhat, ahol erteket kap (nev=, for nev in). Nincs masodik nezes tomb, +=, szamtani kifejezes, [[ ]]-beli szamosszehasonlitas es =~ mellett, sem ha a parancsban eval, declare, typeset, local, export, readonly, let, set, setopt, trap, source, mapfile, compgen vagy ezek rokona all, mert ezek mas neven is elerik a kimenetet, vagy lefuttatjak. Titkot sejteto fajlnevnel (.env, token, credentials, .ssh), es ilyet is lefedo helyettesito jelnel (rejtett nev, store/ alatt) nincs masodik nezes, es 12 000 karakternel hosszabb parancsnal sincs. Kiut: futtasd az olvasast kulon parancsban, es a kiirt erteket ird be szo szerint.

### ENVRELAXGATE1104

Telepites .env / kapu-szabalyfajl irasa TILTOTT (ENVRELAXGATE1104, sub-agensre). NEM irhatod a futo telepites .env fajljat (SUDO_AGENTS, MAIN_AGENT_ID es a kapuk lazito kapcsoloi innen jonnek), sem a store/provenance-gate-rules.json, store/outgoing-copy-gate-rules.json, store/credential-gate.json, store/egress-measure-hosts.json es store/.fleet-memgate-observe es store/claude-plans.json fajlt (ez utobbit az owner-kapus /api/claude-plans irja), sem a kvota-kapu bemeneteit, a store/claude-plans-state.json, store/usage-latest.json es store/.claude-rate-limits.json fajlt (PLANSSTATEGATE1125: ezeket a dashboard, a futtatott szkriptek es a statusLine-parancs irjak, tool-hivas nem), sem a limit-monitor.sh gazda-riasztas postaladajat (store/owner-alert-outbox/) es belyegeit (store/.limit-monitor-quota-state, store/.limit-monitor-heartbeat) es naplojat (store/limit-monitor.log: a #3198 dashboardja ennek mtime-jat is futasnak szamolja; QUOTAGATE1128: ezeket csak a szkript irja, idozitobol, tool-hivas nem), sem a SAJAT projekt-konyvtarad .claude/settings.json es settings.local.json fajljat, sem a SAJAT CLAUDE_CONFIG_DIR settings.json es settings.local.json fajljat, sem a ~/.claude/settings.json es settings.local.json fajlt (ott elnek a kapu-hookjaid), sem a kozos Claude-logint, a ~/.claude/.credentials.json fajlt (SHAREDCREDWRITE1201: a fo agens bejelentkezese, ahol fajlban el; a Claude Code sajat frissitese es a dashboard worker-promote-ja nem eszkozhivas), sem a fo agens izolalt config-konyvtaranak (.channels-config) egyetlen valodi fajljat (settings.json, settings.local.json, .claude.json, plugins/*.json), sem egy MCP-szerverlistat (ENVRELAXMCPCFG1104: egy oda irt szerver a kovetkezo indulaskor parancskent fut): barmely agens agents/<nev>/.mcp.json es .claude-config/.claude.json fajljat, a SAJAT CLAUDE_CONFIG_DIR .claude.json-jat, a telepites .mcp.json fajljat es a ~/.claude.json-t, a `claude mcp add|add-json|remove` paranccsal sem (barmely --scope); sem a Claude Code plugin-fajat (~/.claude/plugins, a telepites plugins/ mappaja, ~/marveen-local-plugins, a config-direk plugins/ mappaja es registry-jei) es a kozos ~/.claude/agents, skills, hooks fat, a `claude plugin` paranccsal sem (csak list, validate, marketplace list, --help), es `--plugin-dir`-rel sem (PLUGINCODEWRITE1104; plugin-deploy a fo agensen at); sem barmely agens Telegram inbound-evidence naplojat (agents/<nev>/.claude/channels/telegram/inbound-evidence.jsonl es .1, es a folotte allo telegram/ es channels/ konyvtarat celzo parancsot; TGINREPLAYGATE1104: a pluginja irja, nem eszkozhivas); sem barmely agens agents/<nev>/agent-config.json fajljat (GATEFILES1110: customProvider, model, oauthTokenFile; az API-n owner-kapus, valtoztatas a fo agensen at); sem a store/extra-hooks.json fajlt es a local-hooks/ mappat (MAINEXTRAHOOKS1123: ezek minden sub-agens sessionjeben futnak; a gazda irja, vagy az EXTRA_HOOKS_MAIN_AGENT_WRITE bekapcsolasa utan a fo agens a gazda kereserol, kerd tole); egy python/node SZKRIPTFAJLNAK idezve atadott argumentum adat, a csillaga nem minta (GATESCRIPTARG1111: python3 x.py "count(*)" szabad; a -c/-e kod, a shell es az idezetlen * szigoru marad); ha a cwd egy ilyen fan belul van, minden nem-olvaso parancs tilt: elobb lepj ki onnan. amit ez a kapu NEM lat (limit): egy nem a szegmens elejen allo claude-ot: szkriptbol, bash -c / sh -c-bol, xargs-szal, $(which claude)-dal, valtozobol (C=claude; $C) vagy npx @anthropic-ai/claude-code alakban inditottat. Mindezt: letrehozni es torolni sem (Write/Edit, cp/mv/rm/tee/>/sed -i/python, symlinken vagy ..-on at sem). Olvasni szabad (cat/grep/sed -n/jq). Egy git worktree SAJAT .env-je szabad. Ha valtoztatas kell, kerd a fo agenst (inter-agent uzenet: melyik kulcs/fajl es miert); o a gazda jovahagyasaval irja. (Ez szoveg-alapu fek, NEM OS-hatar: egy elore megirt szkriptfajl atmegy rajta. A jovahagyas hitelessege a GROMZODONTES1030 F1-F3 utan az mxd-taron mulik, nem ezen a kapun.)
