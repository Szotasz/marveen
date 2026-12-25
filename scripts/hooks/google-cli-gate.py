#!/usr/bin/env python3
"""PreToolUse gate on Bash: the Google command line tools may only read (GCALBASHROUTE1219).

A Calendar write and a Drive share need the owner's approval on the MCP tools (calendar-invite-gate.py). An approval is
bound to the exact input of a call, which a shell line cannot give, so from Bash there is no approved way: `gog`, `gws`
and the Google service of `connectors` may run only the read commands listed below, and everything else is denied, an
unknown command or option too. Letters (`gog send`, `gog gmail ...`) stay with the letter gates, except the mailbox
settings, which may only be read.

A name counts when it is the command that runs: behind a wrapper (env, xargs, find -exec, ...), in a shell's program text,
in a substitution, in a line typed into a tmux pane, or in inline interpreter code that starts a process. A word is only
data (a pattern, a text, a file name) when the program that gets it is certain and known to run none of its words, or is a
script file; behind an unknown program or an unknown option every word counts.

This gate reads no database and no setting. The hook command (googleCliGateCommand in src/web/agent-scaffold.ts) looks for
the names first and starts this file only when one is there, so a missing or broken gate stops only such a command.

LIMITS: it reads the command's text. A script file, a copy or link of the tool under another name, a name put together at
run time and a program without these gates are not seen.
"""
import json
import os
import re
import sys

NAMES = ("gog", "gws", "connectors")

# The read commands, by the names and aliases of the tool's own help (gog 0.12.0).
READERS = {
    "calendar": {"events", "list", "ls", "event", "get", "info", "show", "calendars", "freebusy", "conflicts", "search",
                 "find", "query", "colors", "time"},
    "drive": {"ls", "search", "get", "permissions", "url", "drives"},
    "docs": {"cat", "text", "read", "info", "get", "show", "list-tabs", "structure", "struct"},
    "sheets": {"get", "read", "show", "metadata", "info", "notes", "links", "hyperlinks", "read-format", "get-format",
               "format-read"},
    "auth": {"list", "status"},
}
COMMENT_READERS = {"list", "ls", "get", "info", "show"}
TOP_READERS = {"ls", "list", "search", "find", "status", "st", "version", "schema", "help-json", "helpjson"}
GROUPS = {"calendar": "calendar", "cal": "calendar", "drive": "drive", "drv": "drive", "docs": "docs", "doc": "docs",
          "sheets": "sheets", "sheet": "sheets", "auth": "auth"}
MAIL_GROUPS = {"gmail", "mail", "email"}
SETTINGS_READERS = {"list", "ls", "get", "info", "show"}
CONNECTORS_READERS = {"list_accounts", "list_calendars", "list_calendar_events", "get_calendar_event",
                      "get_calendar_freebusy"}
# the global options of gog that may stand before or between the command words
VALUE_OPTIONS = {"-a", "--account", "--client", "--color", "--enable-commands", "--select"}
FLAG_OPTIONS = {"--json", "--plain", "--results-only", "--dry-run", "--force", "--no-input", "--verbose"}
FLAG_CLUSTER_RX = re.compile(r"-[jpnyv]+\Z")

SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish"}
INTERPRETER_RX = re.compile(r"(?:python|pypy|node|nodejs|bun|deno|tsx|ts-node|ruby|perl|php|osascript|awk|gawk|mawk|nawk)[\d.]*t?\Z")
# wrappers whose program can be found for certain: the options that take no value, and how many words stand before the program
WRAPPERS = {name: (re.compile(flags), places) for names, flags, places in (
    ("env genv", r"-|-[0iv]+|--ignore-environment|--null|--debug", 0),
    ("xargs gxargs", r"-[0oprtx]+|--null|--no-run-if-empty|--verbose|--interactive|--exit", 0),
    ("sudo doas", r"-[AbEHnPSiskKB]+", 0),
    ("time gtime", r"-[ahlpv]+", 0),
    ("timeout gtimeout", r"-[fpv]+|--foreground|--preserve-status|--verbose", 1),
    ("stdbuf gstdbuf", r"-[ioe][L0]", 0),
    ("command", r"-p", 0),
    ("exec", r"-[cl]+", 0),
    ("setsid", r"-[cfw]+", 0),
    ("caffeinate", r"-[dimsu]+", 0),
    ("arch", r"-(?:arm64e?|x86_64h?|i386)", 0),
    ("script", r"-[aekqr]+", 1),
    ("flock", r"-[seunxoF]+", 1),
    ("watch", r"-[bdegtx]+", 0),
    ("npx", r"-[yq]|--yes|--no|--no-install|--quiet", 0),
    ("ssh", r"-[46AaCfGgKkMNnqsTtVvXxYy]+", 1),
    ("nice gnice nohup gnohup builtin ionice chrt unbuffer noglob nocorrect chronic coproc", r"(?!)", 0),
) for name in names.split()}
SHELL_FLAGS = r"[-+][abefhiklmnprstuvxBCDEHPT]+|--(?:login|norc|noprofile|posix|restricted|verbose|noediting)"
# the options that take a value, for the wrappers with a word before the program: there a wrong guess would skip the program
VALUES = {
    "ssh": re.compile(r"-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]"),
    "timeout": re.compile(r"-[fpv]*[ks]|--kill-after|--signal"),
    "flock": re.compile(r"-[seunxoF]*[wE]|--timeout|--conflict-exit-code"),
    "script": re.compile(r"-[aekqr]*t"),
}
VALUES["gtimeout"] = VALUES["timeout"]
SCRIPT_RX = re.compile(r"\.(?:sh|bash|zsh|py|[cm]?[jt]s|rb|pl)\Z")
# the front of a word that hands a command over: `--option=`, `NAME=`, `core.pager=`, `-x`, and the `!` of a git alias
# (not of `x=$(...)`: what stands in the substitution is read on its own)
HANDED_RX = re.compile(r"(?:-{0,2}[\w.-]+=(?![$`])|-[A-Za-z](?=[^\s-]))?!?")
# the lines with which the sqlite3 shell runs a program; a dot command may be shortened
SQLITE_RUNS_RX = re.compile(r"^\s*\.(?:(?:sh\w*|sy\w*)\s+(.+)|(?:o|im)\w*\s[^|\n]*\|(.+))", re.M)
# the command of a crontab line, behind its five time fields or its `@daily`
CRON_RUNS_RX = re.compile(r"^[ \t]*(?![#\s])(?:@\w+|\S+(?:[ \t]+\S+){4})[ \t]+(.+)", re.M)
TMUX_KEYS = {"Space": " ", "Tab": " ", "Enter": "\n", "KPEnter": "\n", "C-m": "\n", "C-j": "\n"}
# programs whose words are data: a name among them runs nothing
DATA = {"grep", "ggrep", "egrep", "fgrep", "rg", "ag", "ack", "echo", "printf", "print", "cat", "bat", "less", "more", "head",
        "tail", "ls", "stat", "file", "wc", "sort", "uniq", "cut", "tr", "sed", "gsed", "diff", "cmp", "which", "whereis", "type",
        "whence", "where", "man", "git", "gh", "brew", "touch", "mkdir", "rm", "mv", "cp", "ln", "chmod", "test", "[", "[[", "cd",
        "pushd", "sqlite3", "jq", "tee", "basename", "dirname", "realpath", "readlink", "du", "pgrep", "for", "select", "case",
        "curl", "vitest", "jest", "pytest", "export", "local", "declare", "typeset", "readonly", "unset"}
KEYWORDS = {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done", "esac"}
ASSIGN_RX = re.compile(r"[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=")
NAME_RX = re.compile(r"(?<![\w.-])(?:-S)?(?:gog|gws|connectors)(?![\w.-])", re.I)  # `env -Sgog ...` is one word
WORKSPACE_RX = re.compile(r"google[_-]?workspace", re.I)
TOKEN_VARIABLE_RX = re.compile(r"GOG_ACCESS_TOKEN\s*=")
STARTS_PROCESS_RX = re.compile(r"subprocess|child_process|\bpty\b|popen|\bopen3\b|do\s+(?:shell\s+)?script|\bDeno\.|\bBun\.|\bgetline\b|%x|\bqx\b|`|\|\s*\""
                               r"|(?:system|exec\w*|spawn\w*|fork\w*|passthru|proc_open|zx|\$)\s*[(\[`]"
                               # Ruby and Perl need no parentheses, and Perl's open takes a pipe
                               r"|\b(?:system|exec|spawn)\s+(?:[\"']|q[qw]?\b|%w)|\bopen\s*\(?\s*(?:my\s+)?[$\w]+\s*,[^\n;]*\|", re.I)
# in interpreter code the name starts a string or ends a path in it, or a command word of the tool follows it
CODE_NAME_RX = re.compile(r"""(?:["'`]|/|\b(?:env|exec|nohup|command)\s+)(gog|gws|connectors)(?=["'`\s\\])"""
                          r"""|\b(gog|gws)(?=\s+(?:-|cal|dr|doc|sheet|slide|send|upload|auth|gmail))|\b(connectors)(?=\s+google)""", re.I)
MAX_DEPTH = 6


class Unreadable(Exception):
    pass


class Word:
    __slots__ = ("text", "dynamic")

    def __init__(self, text, dynamic=False):
        self.text, self.dynamic = text, dynamic


class Command:
    __slots__ = ("words", "bodies", "piped")

    def __init__(self, piped=False):
        self.words, self.bodies, self.piped = [], [], piped


_ANSI = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b", "f": "\f", "v": "\v"}
_ANSI_CODE_RX = re.compile(r"x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})")
_BRACES_RX = re.compile(r"([^{}]*)\{([^{}]*,[^{}]*)\}([^{}]*)\Z", re.S)
_OPEN = "\x00"  # an unquoted brace while a word is read, so a quoted one is never expanded


class Reader:
    """Splits a shell text into its simple commands. A command inside a substitution joins the same list: it runs too."""

    def __init__(self, text):
        self.s, self.n, self.commands, self.pairs = text, len(text), [], None

    def read(self):
        self._block(0, False)
        return self.commands

    def _block(self, i, nested):
        """Reads commands from i; a nested block ends at its own `)`, and the index after it is returned."""
        s, n = self.s, self.n
        cmd, buf, dynamic, target, waiting, readers = Command(), None, False, None, [], []
        depth = cases = 0

        def end_word():
            nonlocal buf, dynamic, target
            if buf is None:
                return
            text = "".join(buf)
            if target is None:
                m = _BRACES_RX.match(text.replace(_OPEN + "{", "{")) if _OPEN in text else None
                parts = [m.group(1) + p + m.group(3) for p in m.group(2).split(",")] if m else [text.replace(_OPEN, "")]
                cmd.words.extend(Word(p, dynamic) for p in parts if p or not m)
            elif target == "<<<":
                cmd.bodies.append(text.replace(_OPEN, ""))
            buf, dynamic, target = None, False, None

        def end_command(piped=False):
            nonlocal cmd
            end_word()
            if cmd.words or cmd.bodies or any(c is cmd for c, *_ in waiting):
                self.commands.append(cmd)
                cmd = Command(piped)
            else:
                cmd.piped = piped
            self.commands.extend(readers)
            readers.clear()

        while i < n:
            c = s[i]
            two = s[i:i + 2]
            if c == "\\":
                if i + 1 < n and s[i + 1] != "\n":
                    buf = (buf or []) + [s[i + 1]]
                i += 2
            elif c == "'":
                j = s.find("'", i + 1)
                if j < 0:
                    raise Unreadable("quote")
                buf = (buf or []) + [s[i + 1:j]]
                i = j + 1
            elif two == "$'":
                text, i = self._ansi(i + 2)
                buf = (buf or []) + [text]
            elif c == '"' or two == '$"':
                text, i, dyn = self._double(i + (1 if c == '"' else 2))
                buf, dynamic = (buf or []) + [text], dynamic or dyn
            elif c == "`" or c == "$":
                text, i, dyn = self._expansion(i)
                buf, dynamic = (buf or []) + [text], dynamic or dyn
            elif two in ("<(", ">(") or (two == "=(" and buf is None):
                first = len(self.commands)
                i = self._block(i + 2, True)
                if two == ">(" and len(self.commands) > first:
                    # these read what this command writes, so they stand behind it
                    self.commands[first].piped = True
                    readers += self.commands[first:]
                    del self.commands[first:]
                buf, dynamic = (buf or []) + ["$()"], True
            elif two == "&>" or c in "<>":
                if buf is not None and "".join(buf).isdigit():
                    buf = None  # the descriptor's number
                end_word()
                m = re.compile(r"&>>?|<<<|<<-?|<>|[<>]&|>>|>\||[<>]").match(s, i)
                i = m.end()
                if m.group().startswith("<<") and m.group() != "<<<":
                    d = re.compile(r"[ \t]*((?:'[^'\n]*'|\"[^\"\n]*\"|\\.|[^\s;&|<>()'\"\\])+)").match(s, i)
                    if not d:
                        raise Unreadable("heredoc")
                    raw = d.group(1)
                    waiting.append((cmd, re.sub(r"['\"\\]", "", raw), m.group() == "<<-", not re.search(r"['\"\\]", raw)))
                    i = d.end()
                else:
                    target = m.group()
            elif c == "#" and buf is None:
                j = s.find("\n", i)
                i = n if j < 0 else j
            elif c == "\n":
                end_command()
                i += 1
                for owner, tag, tabs, expands in waiting:
                    lines = []
                    while i < n:
                        j = s.find("\n", i)
                        j = n if j < 0 else j
                        line, i = s[i:j], j + 1
                        line = line.lstrip("\t") if tabs else line
                        if line == tag:
                            break
                        lines.append(line)
                    body = "\n".join(lines)
                    owner.bodies.append(body)
                    if expands:
                        self._body(body)
                waiting = []
            elif c in " \t\r":
                end_word()
                i += 1
            elif c in ";&":
                end_command()
                i += 1
            elif c == "|":
                end_command(piped=True)
                i += 2 if two in ("||", "|&") else 1
                if two == "||":
                    cmd.piped = False
            elif two == "((" and buf is None and not cmd.words and (end := self._arithmetic(i)):
                i = end
            elif c == "(":
                # `f()` and an array `a=(...)` keep their word; the words inside are read as a command either way
                end_command()
                depth += 1
                i += 1
            elif c == ")":
                end_command()
                i += 1
                if depth:
                    depth -= 1
                elif cases:
                    pass  # the end of a case pattern
                elif nested:
                    if waiting:
                        raise Unreadable("heredoc")
                    return i
            elif c in "{}":
                buf = (buf or []) + ([_OPEN + "{"] if c == "{" else ["}"])
                i += 1
            else:
                j = i + 1
                while j < n and (s[j].isalnum() or s[j] in "_-./:@,=+%"):
                    j += 1
                piece = s[i:j]
                if buf is None and target is None:
                    if piece == "case" and not cmd.words:
                        cases += 1
                    elif piece == "esac" and cases:
                        cases -= 1
                buf = (buf or []) + [piece]
                i = j
        end_command()
        if nested:
            raise Unreadable("substitution")
        return i

    def _arithmetic(self, i):
        """The index behind the `((...))` that opens at i, or None when it is a group in a group. Its substitutions run."""
        if self.pairs is None:
            self.pairs, stack = {}, []
            for m in re.finditer(r"[()]", self.s):
                if m.group() == "(":
                    stack.append(m.start())
                elif stack:
                    self.pairs[stack.pop()] = m.start()
        end = self.pairs.get(i)
        if end is None or self.pairs.get(i + 1) != end - 1:
            return None
        j = i + 2
        while j < end - 1:
            if self.s[j] == "`" or (self.s[j] == "$" and self.s[j + 1:j + 2] in ("(", "{")):
                j = self._expansion(j)[1]
            else:
                j += 1
        return max(j, end + 1)

    def _ansi(self, i):
        out = []
        while i < self.n:
            c = self.s[i]
            if c == "'":
                return "".join(out), i + 1
            if c != "\\":
                out.append(c)
                i += 1
                continue
            m = _ANSI_CODE_RX.match(self.s, i + 1)
            if m:
                code = int(m.group(4), 8) & 255 if m.group(4) else int(m.group(1) or m.group(2) or m.group(3), 16)
                out.append(chr(code) if code < 0x110000 else "?")
                i = m.end()
            else:
                e = self.s[i + 1:i + 2]
                out.append(_ANSI.get(e, e))
                i += 2
        raise Unreadable("quote")

    def _double(self, i):
        out, dynamic = [], False
        while i < self.n:
            c = self.s[i]
            if c == '"':
                return "".join(out), i + 1, dynamic
            if c == "\\":
                e = self.s[i + 1:i + 2]
                out.append("" if e == "\n" else e if e in ("$", "`", '"', "\\") else c + e)
                i += 2
            elif c in "$`":
                text, i, dyn = self._expansion(i)
                out.append(text)
                dynamic = dynamic or dyn
            else:
                out.append(c)
                i += 1
        raise Unreadable("quote")

    def _expansion(self, i):
        """The text of the `$...` or backtick at i, the index after it, and whether the shell fills it in."""
        s = self.s
        if s[i] == "`":
            j = i + 1
            while j < self.n and s[j] != "`":
                j += 2 if s[j] == "\\" else 1
            if j >= self.n:
                raise Unreadable("backtick")
            self.commands.extend(Reader(re.sub(r"\\([\\`$])", r"\1", s[i + 1:j])).read())
            return "$()", j + 1, True
        if s.startswith("$((", i):
            end = self._arithmetic(i + 1)
            if end:
                return "$()", end, True
        if s.startswith("$(", i):
            return "$()", self._block(i + 2, True), True
        if s.startswith("${", i):
            j, quote = i + 2, None
            while j < self.n and (quote or s[j] != "}"):
                if s[j] == "\\":
                    j += 2
                elif s[j] in "`$" and quote != "'" and (s[j] == "`" or s[j + 1:j + 2] in ("(", "{")):
                    j = self._expansion(j)[1]
                else:
                    if s[j] in "'\"":
                        quote = None if quote == s[j] else quote or s[j]
                    j += 1
            if j >= self.n:
                raise Unreadable("expansion")
            return s[i:j + 1].replace("\n", " "), j + 1, True
        m = re.compile(r"\$(?:\w+|[@*#?$!-])").match(s, i)
        return (m.group(), m.end(), True) if m else ("$", i + 1, False)

    def _body(self, body):
        """The substitutions of an unquoted heredoc body run."""
        i, inner = 0, Reader(body)
        while i < inner.n:
            if body[i] == "\\":
                i += 2
            elif body[i] == "`" or body.startswith(("$(", "${"), i):
                i = inner._expansion(i)[1]
            else:
                i += 1
        self.commands.extend(inner.commands)


def base(text):
    """The program a word names. Lower case: the disk of a Mac finds `GOG` as well. In zsh `=gog` is the path of gog."""
    return text[text.startswith("="):].rsplit("/", 1)[-1].lower()


def mentions(text):
    return bool(NAME_RX.search(re.sub(r"\\\n|[\\\"'`]", "", text)))


def runs_name(code):
    """True when interpreter code names the tool and starts a process."""
    m = CODE_NAME_RX.search(code)
    return bool(m and STARTS_PROCESS_RX.search(code)
                and ((m.group(1) or m.group(2) or m.group(3)).lower() != "connectors" or WORKSPACE_RX.search(code)))


IN_CODE = "a Google-parancssort programkód indítja, ott nem látszik, mit futtat"


class Judge:
    """Each method returns the reason of a denial, or None.

    A word is data only where the program that gets it is proven (`words`). Everywhere else every word is looked at
    (`every`): a wrong guess about which word is the program must deny, not pass."""

    def __init__(self, text):
        self.token = bool(TOKEN_VARIABLE_RX.search(text))
        self.known = {}

    def text(self, text, depth=0, fed=(), filled=False):
        """Judges a shell text. `fed` is what stands on its input, `filled` says that the shell fills the text in."""
        if not (filled or fed or mentions(text)):
            return None
        if depth > MAX_DEPTH:
            return "a parancs túl sok rétegbe van csomagolva"
        key = (text, filled)
        if fed or key not in self.known:
            reason, said = None, []
            for cmd in Reader(text).read():
                own = [b for b in cmd.bodies if mentions(b)]
                # what a pipe or a substitution hands over may come from any command before it
                if said and (cmd.piped or any("$()" in w.text for w in cmd.words)):
                    own += said
                reason = self.words(cmd.words, own + list(fed), depth)
                if reason:
                    break
                line = " ".join(w.text for w in cmd.words[1:])
                said += [t for t in [line] + [w.text for w in cmd.words if w.text != line] + cmd.bodies if mentions(t)]
            if fed:
                return reason
            self.known[key] = reason
        return self.known[key]

    def words(self, words, fed, depth):
        """One command. Walks over the wrappers in one pass, as long as the place of the program is certain."""
        k, n, fills = 0, len(words), False  # fills: the program gets more words from its input (xargs)
        while k < n and (words[k].text in KEYWORDS or words[k].text == "function" or ASSIGN_RX.match(words[k].text)):
            k += 2 if words[k].text == "function" else 1
        while k < n:
            word, name = words[k], base(words[k].text)
            if name in NAMES:
                return self.tool(name, words, k + 1, fills)
            if word.dynamic:
                return "a futtatott program neve változóból jön, és a sorban ott van a Google-parancssor neve"
            if name == "command" and k + 1 < n and re.match(r"-[pvV]*[vV]", words[k + 1].text):
                return None
            if name not in WRAPPERS:
                break
            flags, places = WRAPPERS[name]
            fills = fills or name in ("xargs", "gxargs")
            k, certain = self.options(words, k + 1, flags, VALUES.get(name))
            while certain and places and k < n:
                k, places = k + 1, places - 1
            if name in ("ssh", "watch"):
                reason = None if certain else self.every(words, k, [], depth)
                # they join their words with a space and hand the line to a shell
                return reason or self.text(" ".join(w.text for w in words[k:]), depth + 1, fed) if k < n else self.each(fed, depth)
            if not certain:
                return self.every(words, k, fed, depth, fills)
            while k < n and ASSIGN_RX.match(words[k].text):
                k += 1
        if k >= n:
            return None
        if name in ("alias", "hash"):
            return "a Google-parancssor más nevet kapna" if any(mentions(w.text) for w in words[k + 1:]) else None
        if name in ("find", "gfind", "fd"):
            return self.find(words, k + 1, depth)
        if name == "eval":
            return self.program(" ".join(w.text for w in words[k + 1:]), any(w.dynamic for w in words[k + 1:]), fed, depth)
        if name in ("source", "."):
            return self.each(fed, depth)
        if name == "crontab":
            return self.each([line for t in fed for line in CRON_RUNS_RX.findall(t)], depth)
        if name in SHELLS:
            return self.shell(words, k + 1, fed, depth, fills)
        if INTERPRETER_RX.match(name):
            return self.interpreter(name, words, k + 1, fed, depth, fills)
        if name in DATA:
            return self.data(name, words, k + 1, fed, depth)
        if SCRIPT_RX.search(name):
            return None  # a script file: its words are its own
        if name == "tmux":
            reason = self.typed(words, k + 1, depth)
            if reason:
                return reason
        return self.every(words, k, fed, depth, fills)

    @staticmethod
    def options(words, k, flags, values=None):
        """The index of the first word behind the options, and whether every option was a known one.

        `flags` matches the options that take no value, `values` those that do. Without `values` a word without a letter
        behind an unknown option (`-n 5`, `-I {}`) is passed over: it is no program, whether the option takes it or not."""
        while k < len(words):
            t = words[k].text
            if t == "--":
                return k + 1, True
            if not t.startswith("-") or (len(t) == 1 and not flags.fullmatch(t)):
                break
            if any(mentions(w.text) for w in words[k:k + 1 + bool(values and values.fullmatch(t))]):
                return k, False  # the option itself may hold a command
            if flags.fullmatch(t) or re.fullmatch(r"-[A-Za-z]+[^A-Za-z]+|--[\w-]+=.*", t, re.S):
                k += 1
            elif values.fullmatch(t) if values else (k + 1 < len(words) and not words[k + 1].dynamic
                                                     and re.fullmatch(r"[^A-Za-z-][^A-Za-z]*", words[k + 1].text)):
                k += 2
            else:
                return k, False
        return k, True

    def every(self, words, k, fed, depth, fills=False):
        """The place of the program is not certain: a name with words behind it counts as a command, and so does a text."""
        n, shell, code = len(words), False, False
        token = max((i for i in range(k, n) if words[i].text.startswith("--access-token")), default=-1)
        if fills and fed and k < n and not re.search(r"[A-Za-z]", words[k].text):
            return "a futtatott program neve a bemenetről jön"  # `xargs -I{} {} ...`
        feeds = k < n and base(words[k].text) in ("parallel", "at", "batch", "su", "screen")
        for j in range(k, n):
            t = words[j].text
            split = re.match(r"-S|--split-string=", t)
            name = base(t[split.end():] if split else t)
            if name in NAMES and not re.search(r"\s", t):
                reason = self.tool(name, words, j + 1, fills, token > j, True) if j + 1 < n or fills else None
            elif mentions(t):
                reason = IN_CODE if code and runs_name(t) else self.handed(t, depth)
            else:
                reason = None
                shell, code = shell or name in SHELLS, code or bool(INTERPRETER_RX.match(name))
            if reason:
                return reason
        if code and any(runs_name(t) for t in fed):
            return IN_CODE
        return self.each(fed, depth) if shell or feeds else None

    def program(self, text, dynamic, fed, depth):
        """The text a shell gets as its program. What a substitution puts in it is among the fed texts."""
        reason = self.each(fed, depth) if "$()" in text else None
        # a substitution that stands alone names no program: `eval "$(brew shellenv)"`
        alone = re.sub(r"(?:\A|(?<=[;&|\n]))\s*\$\(\)\s*(?=\Z|[;&|\n])", ":", text)
        return reason or self.text(alone, depth + 1, fed, dynamic)

    def each(self, texts, depth):
        return next(filter(None, (self.text(t, depth + 1) for t in texts)), None)

    def handed(self, text, depth):
        """A word that may be a command line: as it stands, and without the option or the variable in front of it."""
        m = HANDED_RX.match(text)
        return self.text(text, depth + 1) or (self.text(text[m.end():], depth + 1) if m.end() else None)

    def find(self, words, k, depth):
        while k < len(words):
            k += 1
            if words[k - 1].text in ("-exec", "-execdir", "-ok", "-okdir", "-x", "-X", "--exec", "--exec-batch"):
                end = k
                while end < len(words) and words[end].text != ";" and (words[end].text, words[end - 1].text) != ("+", "{}"):
                    end += 1
                reason = self.words(words[k:end], [], depth)
                if reason:
                    return reason
                k = end
        return None

    def shell(self, words, k, fed, depth, fills):
        reads = False
        while k < len(words) and words[k].text[:1] in ("-", "+"):
            t = words[k].text
            if re.fullmatch(r"-[A-Za-z]*c[A-Za-z]*", t):
                k += 1
                while k < len(words) and re.fullmatch(SHELL_FLAGS, words[k].text):
                    k += 1
                if k < len(words) and words[k].text[:1] not in ("-", "+"):
                    reason = self.program(words[k].text, words[k].dynamic, fed, depth)
                    if reason:
                        return reason
                    k += 1
                # the words behind the program text count as well: `sh -c '"$@"' x gog ...` runs them
                return self.every(words, k, [], depth) or (self.each(fed, depth) if fills else None)
            reads = reads or t == "-" or bool(re.fullmatch(r"-[A-Za-z]*s[A-Za-z]*", t))
            k += 1
            if t in ("-", "--"):
                break
            if re.fullmatch(r"[-+][A-Za-z]*[oO]|--(?:rcfile|init-file)", t):
                k += 1
            elif not re.fullmatch(SHELL_FLAGS, t):
                return self.every(words, k - 1, fed, depth, fills) or self.each(fed, depth)
        if k < len(words) and not reads and words[k].text not in ("/dev/stdin", "/dev/fd/0", "$()"):
            return None  # a script file: its words are its own
        return self.each(fed, depth)

    def interpreter(self, name, words, k, fed, depth, fills):
        if name in ("bun", "deno"):
            return self.every(words, k - 1, fed, depth, fills)  # they run packages as well
        takes = r"-[A-Za-z]*c" if name.startswith("py") else r"-[A-Za-z]*[eEpr]|--(?:eval|print)"
        code, script = [], name == "osascript" or "awk" in name
        if script:
            code = [w.text for w in words[k:]] + (fed if name == "osascript" else [])
        while k < len(words) and not script:
            t = words[k].text
            k += 1
            if re.fullmatch(takes, t) and k < len(words):
                code.append(words[k].text)
                k += 1
            elif re.fullmatch(r"-[WX]|--(?:require|import)", t):
                k += 1
            elif re.match(r"-[WX]", t):
                pass
            elif t.startswith(("--eval=", "--print=")) or re.match(r"-[A-Za-z]*[ce].", t):
                code.append(t)
            elif t in ("-", "$()"):
                break
            elif re.fullmatch(r"-[bBdEhiIOPqRsSuvVxmnlaw]+|--|--[\w-]+=.*", t, re.S):
                pass
            elif t.startswith("-"):
                code += [w.text for w in words[k:]] + fed  # an unknown option: every word may be code
                break
            else:
                script = not code
                break
        if not (script or code):
            code = fed
        return IN_CODE if any(runs_name(c) for c in code) else None

    def data(self, name, words, k, fed, depth):
        """These programs take words as data, but some of them run a command of their own."""
        if name == "git":
            config = False
            for j in range(k, len(words)):
                t = words[j].text
                if config:
                    reason = self.handed(t, depth)
                    if reason:
                        return reason
                    continue
                config = t == "config"
                if t == "foreach" or (t == "run" and words[j - 1].text == "bisect"):
                    line = " ".join(w.text for w in words[j + 1:] if w.text != "--recursive")
                    return self.text(line, depth + 1)
                if t in ("-c", "--exec", "-x") or re.fullmatch(r"alias\.\S+|--[a-z]+-filter", t):
                    reason = self.handed(words[j + 1].text, depth) if j + 1 < len(words) else None
                elif t.startswith("--exec="):
                    reason = self.handed(t, depth)
                else:
                    continue
                if reason:
                    return reason
        elif name == "man" or (name == "gh" and [w.text for w in words[k:k + 2]] == ["alias", "set"]):
            return next(filter(None, (self.handed(w.text, depth) for w in words[k:])), None)
        elif name == "sqlite3":
            lines = [m for t in [w.text for w in words[k:]] + list(fed) for m in SQLITE_RUNS_RX.findall(t)]
            return self.each([a or b for a, b in lines], depth)
        return None

    def typed(self, words, k, depth):
        """tmux types the words of `send-keys` one after the other, with nothing between them."""
        while k < len(words):
            k += 1
            if words[k - 1].text not in ("send-keys", "send"):
                continue
            k = self.options(words, k, re.compile(r"-[FHKlMRX]+"), re.compile(r"-[cNt]"))[0]
            keys = []
            while k < len(words) and words[k].text != ";":
                keys.append(TMUX_KEYS.get(words[k].text, words[k].text))
                k += 1
            reason = self.text("".join(keys), depth + 1)
            if reason:
                return reason
        return None

    # -- the tools themselves

    def tool(self, name, words, k, fills, token=None, more=False):
        """The tool with the words from k on. `fills`: more words come from the input. `more`: another name may follow."""
        if name == "connectors":
            return self.connectors(words, k, fills, more)
        if token is None:
            token = any(w.text.startswith("--access-token") for w in words[k:])
        if self.token or token:
            return "külön megadott hozzáférési token"
        command, k, reason = self.path(words, k)
        if reason:
            return reason
        if not command:
            return "az alparancs a bemenetről jön" if fills else None  # else the help or the version
        if k >= len(words) and words[-1].text in ("--help", "-h") and not any(w.dynamic for w in words):
            return None
        shown = "%s %s" % (name, " ".join(command[:3]))
        top = command[0]
        if top == "send" or top in MAIL_GROUPS:
            if len(command) > 1 and command[1] == "settings":
                return None if len(command) > 3 and command[3] in SETTINGS_READERS else "nem olvasó parancs (%s)" % shown
            return None  # the letter gates judge it
        if name == "gws":
            return "nem olvasó parancs (%s)" % shown
        if top in TOP_READERS:
            return None
        group = GROUPS.get(top)
        if group == "drive" and command[1:2] == ["comments"]:
            return None if len(command) > 2 and command[2] in COMMENT_READERS else "nem olvasó parancs (%s)" % shown
        if group and len(command) > 1 and command[1] in READERS[group]:
            return None
        return "nem olvasó parancs (%s)" % shown

    @staticmethod
    def path(words, k):
        """The first four command words, the index behind them, and the reason when they cannot be read."""
        out = []
        while k < len(words) and len(out) < 4:
            t = words[k].text
            if t in ("-h", "--help", "--version"):
                k += 1
                continue
            if t.startswith("-") and len(t) > 1:
                # behind a command and its subcommand the options are that command's own
                if len(out) >= 2 or (out and (out[0] == "send" or out[0] in TOP_READERS)):
                    break
                if t in VALUE_OPTIONS:
                    k += 2
                elif t in FLAG_OPTIONS or FLAG_CLUSTER_RX.match(t) or t.split("=", 1)[0] in VALUE_OPTIONS | FLAG_OPTIONS \
                        or (t.startswith("-a") and len(t) > 2):
                    k += 1
                else:
                    return out, k, "ismeretlen kapcsoló a parancs előtt"
                continue
            if words[k].dynamic and len(out) < 2 and not (out and out[0] in TOP_READERS):
                return out, k, "az alparancs változóból jön"
            out.append(t)
            k += 1
        return out, k, None

    @staticmethod
    def connectors(words, k, fills, more):
        """Its own help knows no option but --help, so any other one before the operation is denied, and the help stands alone."""
        first = None
        for j in range(k, len(words)):
            t = words[j].text
            m = WORKSPACE_RX.search(t)
            if m:
                if any(w.text.startswith("-") for w in words[k:j]):
                    return "ismeretlen kapcsoló a művelet előtt"
                operation = t[m.end():].lstrip("_.:/-")
                if not operation:
                    after = [w.text for w in words[j + 1:]]
                    if after in ([], ["--help"], ["-h"]) and not fills and not any(w.dynamic for w in words[k:]):
                        return None
                    operation = after[0] if after else ""
                if operation in CONNECTORS_READERS:
                    return None
                return "nem olvasó parancs (connectors google_workspace)"
            if first is None and not t.startswith("-"):
                first = words[j]
            if more and base(t) == "connectors":
                break  # it is looked at on its own
        if first is None:
            return "a szolgáltatás neve a bemenetről jön" if fills else None
        return "a szolgáltatás neve változóból jön" if first.dynamic else None


MESSAGE = """google-cli-gate: a parancs TILTVA, mert {reason}.
Bash-ból a Google-parancssor (gog, gws, connectors google_workspace) csak olvashat.
Írni (esemény, megosztás, feltöltés, dokumentum) a Google MCP-eszközével lehet: a naptár- és megosztás-kapu ott kéri a gazda jóváhagyását.
Ami átmegy: gog calendar events | event | calendars | freebusy | conflicts | search | colors | time; gog drive ls | search | get | permissions | url | drives | comments list; gog docs cat | info | list-tabs | structure; gog sheets get | metadata | notes | links | read-format; gog auth list | status."""


def verdict(payload):
    """The reason of a denial, or None when the call may go on."""
    if not isinstance(payload, dict) or payload.get("tool_name") != "Bash":
        return None
    tool_input = payload.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    if not isinstance(command, str) or not mentions(command):
        return None
    try:
        return Judge(command).text(command)
    except (Unreadable, RecursionError):
        return "a parancs szövege nem olvasható végig, és a Google-parancssor neve áll benne"


def main():
    try:
        reason = verdict(json.loads(sys.stdin.buffer.read().decode("utf-8", "surrogatepass")))
    except Exception as exc:
        reason = "a kapu hibára futott (%s)" % type(exc).__name__
    if not reason:
        return 0
    sys.stderr.buffer.write((MESSAGE.format(reason=reason) + "\n").encode("utf-8", "replace"))
    sys.stderr.flush()
    return 2


if __name__ == "__main__":
    # HOOKVERDICT1202: the main branch ran; the launcher lets an exit 0 through only with this mark
    sys.path.append(os.path.dirname(os.path.realpath(__file__)))
    try:
        import gate_verdict
        gate_verdict.mark_entered()
    except Exception:
        pass
    sys.exit(main())
