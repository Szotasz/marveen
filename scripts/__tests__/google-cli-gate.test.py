#!/usr/bin/env python3
"""GCALBASHROUTE1219: from Bash the Google command line tools may only read (scripts/hooks/google-cli-gate.py).

The commands below are only judged, never run: no tool is started and nothing is sent.
Run: python3 scripts/__tests__/google-cli-gate.test.py
"""
import importlib.util
import json
import os
import subprocess
import sys
import time
import unittest

GATE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks", "google-cli-gate.py")
spec = importlib.util.spec_from_file_location("google_cli_gate", GATE)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

WRITE = "gog calendar create primary --summary x"
READ = "gog calendar list --all --from today --days 7 --account a@example.com"


def judge(command, tool="Bash"):
    return gate.verdict({"tool_name": tool, "tool_input": {"command": command}})


class Base(unittest.TestCase):
    def denied(self, *commands):
        for c in commands:
            with self.subTest(command=c):
                self.assertIsNotNone(judge(c))

    def passes(self, *commands):
        for c in commands:
            with self.subTest(command=c):
                self.assertIsNone(judge(c))


class Commands(Base):
    def test_the_listed_readers_pass(self):
        self.passes(READ, "gog", "gog --help", "gog --version", "gog version", "gog schema calendar", "gog status", "gog ls", "gog search report",
                    *("gog calendar " + c for c in ("events", "event primary e1", "get primary e1", "calendars", "freebusy", "conflicts",
                                                    "search lunch", "colors", "time")),
                    *("gog drive " + c for c in ("ls", "search x", "get f1", "permissions f1", "url f1", "drives", "comments list f1",
                                                 "comments get f1 c1")),
                    *("gog docs " + c for c in ("cat d1", "info d1", "list-tabs d1", "structure d1")),
                    *("gog sheets " + c for c in ("get s1 A1:B2", "metadata s1", "notes s1 A1", "links s1 A1", "read-format s1 A1")),
                    "gog auth list", "gog auth status")

    def test_the_other_names_of_the_groups_and_commands(self):
        self.passes("gog cal ls", "gog drv ls", "gog doc text d1", "gog sheet show s1 A1", "gog st", "gog find x")
        self.denied("gog cal add primary", "gog cal new primary", "gog cal edit primary e1", "gog cal set primary e1", "gog cal rm primary e1",
                    "gog cal rsvp primary e1", "gog cal ooo --from a --to b", "gog cal focus --from a --to b", "gog cal wl --from a --to b",
                    "gog drv rm f1", "gog doc new t", "gog sheet new t", "gog slide create t", "gog script run s1")

    def test_every_write_is_denied(self):
        self.denied(WRITE, *("gog calendar " + c for c in ("update primary e1", "delete primary e1", "respond primary e1 --status accepted",
                                                           "propose-time primary e1 --decline", "subscribe c1", "alias set a b", "acl c1",
                                                           "team g@example.com", "users")),
                    *("gog drive " + c for c in ("share f1 --anyone", "unshare f1 p1", "upload a.txt", "move f1", "delete f1", "mkdir x",
                                                 "rename f1 y", "copy f1 y", "download f1 --out /tmp/x", "comments create f1 hi",
                                                 "comments delete f1 c1", "comments reply f1 c1 hi", "comments")),
                    *("gog docs " + c for c in ("create t", "write d1", "insert d1 x", "find-replace d1 a b", "sed d1 s/a/b/", "clear d1",
                                                "export d1 --out /tmp/x")),
                    *("gog sheets " + c for c in ("update s1 A1 x", "append s1 A1 x", "clear s1 A1", "create t", "export s1", "add-tab s1 t")))

    def test_the_short_forms_and_the_other_groups(self):
        self.denied("gog upload a.txt", "gog up a.txt", "gog put a.txt", "gog download f1", "gog dl f1", "gog login a@example.com",
                    "gog logout a@example.com", "gog appscript run s1", "gog slides create t", "gog forms create t", "gog tasks add l t",
                    "gog contacts create", "gog classroom courses list", "gog admin users list", "gog chat send s hi", "gog chat dm u hi",
                    "gog keep list", "gog config set a b", "gog nosuchcommand")

    def test_the_sign_in_commands(self):
        self.denied("gog auth", "gog auth tokens export a@example.com --out /tmp/t", "gog auth tokens import /tmp/t", "gog auth add a@example.com",
                    "gog auth login", "gog auth manage", "gog auth service-account set k", "gog auth credentials set f", "gog auth keyring file",
                    "gog auth remove a@example.com", "gog --access-token=x calendar events", "gog calendar events --access-token x",
                    "GOG_ACCESS_TOKEN=x gog calendar events", "env GOG_ACCESS_TOKEN=x gog calendar events",
                    "export GOG_ACCESS_TOKEN=x; gog calendar events")

    def test_options_before_the_command(self):
        self.passes("gog -a a@example.com calendar events", "gog --account=a@example.com cal ls", "gog -j calendar events", "gog -jp calendar --no-input events",
                    "gog calendar --json events", "gog --color never drive ls")
        self.denied("gog -a a@example.com calendar create primary", "gog --account=a@example.com drive share f1", "gog -j -y calendar delete primary e1",
                    "gog calendar --json create primary", "gog --account events calendar create primary", "gog --nosuchoption calendar events")

    def test_letters_stay_with_the_letter_gates_but_the_mailbox_settings_do_not(self):
        self.passes("gog send --to a@example.com", "gog gmail search is:unread", "gog mail get m1", "gog gmail send --to a@example.com",
                    "gog gmail settings filters list", "gog gmail settings sendas get a@example.com")
        self.denied("gog gmail settings delegates add a@example.com", "gog gmail settings forwarding create a@example.com",
                    "gog email settings autoforward update", "gog gmail settings filters create", "gog gmail settings vacation update",
                    "gog gmail settings watch start", "gog gmail -a a@example.com settings delegates add b@example.com", "gog gmail settings")

    def test_the_help_of_a_command_passes_only_alone(self):
        self.passes("gog calendar --help", "gog calendar create --help", "gog drive share -h")
        self.denied("gog calendar create primary --summary --help", "gog drive share f1 --help x")

    def test_gws_has_no_known_readers(self):
        self.passes("gws --help", "gws gmail users messages list")
        self.denied("gws drive files list", "gws calendar events insert")

    def test_connectors_only_for_the_google_service(self):
        self.passes("connectors", "connectors --help", "connectors billingo list_partners", "connectors icloud_calendar create_event",
                    *("connectors google_workspace " + c for c in ("list_accounts", "list_calendars", "list_calendar_events", "get_calendar_event",
                                                                   "get_calendar_freebusy")))
        self.denied(*("connectors google_workspace " + c for c in ("create_calendar_event --summary x", "update_calendar_event", "delete_calendar_event",
                                                                   "send_gmail_message", "nosuchoperation")),
                    "connectors call google_workspace_create_calendar_event", "~/.local/bin/connectors --json google_workspace create_calendar_event",
                    "connectors $S create_calendar_event")


class Shapes(Base):
    def test_the_ways_a_command_can_stand(self):
        shapes = ("%s", "/opt/homebrew/bin/%s", "cd /tmp && %s", "ls; %s", "ls | %s", "ls\n%s", "( %s )", "{ %s; }", "if true; then %s; fi",
                  "while read a; do %s; done", "for a in 1 2; do %s; done", "case $a in x) %s;; esac", "f() { %s; }; f", "! %s", "A=1 B=2 %s", "%s &",
                  "x=$(%s)", "echo \"$(%s)\"", "echo `%s`", "cat <(%s)", "ls ${a:-$(%s)}", "cat <<E\n$(%s)\nE", "env A=1 %s", "env -i %s", "command %s", "exec %s",
                  "nohup %s &", "time %s", "time -p %s", "timeout 10 %s", "gtimeout -k 1 10 %s", "nice -n 5 %s", "sudo -u x %s", "xargs %s", "echo a | xargs -I{} %s",
                  "find . -name x -exec %s \\;", "find . -execdir %s +", "bash -c '%s'", "sh -lc \"%s\"", "/bin/zsh -c '%s'", "env bash -c '%s'",
                  "bash -c \"bash -c '%s'\"", "eval '%s'", "eval %s", "bash <<'E'\n%s\nE", "bash <<< '%s'", "echo '%s' | sh", "printf '%%s' \"%s\" | bash -s",
                  "cat <<'E' | sh\n%s\nE", "ssh host '%s'", "ssh host %s", "tmux send-keys -t a:0 '%s' Enter", "tmux new-session -d '%s'", "tmux run-shell \"%s\"",
                  "watch -n 5 '%s'", "env -S '%s'", "script -q /dev/null %s", "arch -arm64 %s", "2>/dev/null %s", "%s > /tmp/o 2>&1", "somewrapper %s",
                  "echo \"it's\" # it's\n%s", "git commit -m \"$(cat <<'E'\nit's\nE\n)\" && %s", "echo $((1<<2)); %s")
        for shape in shapes:
            self.denied(shape % WRITE)
        for shape in shapes:
            self.passes(shape % "gog calendar list")

    def test_a_name_written_in_pieces(self):
        self.denied('g"o"g calendar create primary', "g'o'g calendar create primary", "g\\og calendar create primary", "go\\\ng calendar create primary",
                    "$'gog' calendar create primary", "gog cal\"endar\" cre'ate' primary", "{gog,calendar,create,primary}", "GOG calendar create primary",
                    "gog calendar \\\n  create primary")

    def test_a_name_from_a_variable_or_under_another_name(self):
        self.denied("G=gog; $G calendar create primary", "G=gog; ${G} calendar create", "$(which gog) calendar create primary", "`which gog` calendar create",
                    "alias g=gog; g calendar create", "gog $C create primary", "gog calendar $C primary", "gog calendar $(echo create) primary")

    def test_interpreter_code_that_starts_it(self):
        self.denied("python3 -c \"import subprocess; subprocess.run(['gog','calendar','create'])\"", "python3 -c 'import os; os.system(\"gog calendar create x\")'",
                    "python3 - <<'E'\nimport subprocess\nsubprocess.run([\"gog\", \"drive\", \"share\"])\nE", "node -e \"require('child_process').execSync('gog drive share x')\"",
                    "osascript -e 'do shell script \"gog calendar create x\"'", "ruby -e 'system(\"gog calendar create\")'", "awk 'BEGIN{system(\"gog calendar create\")}'",
                    "perl -e 'exec(\"/opt/homebrew/bin/gog\", \"drive\", \"share\")'", "python3 -c \"import subprocess; subprocess.run(['connectors','google_workspace','create_calendar_event'])\"")
        self.passes("python3 -c \"print('gog calendar create')\"", "python3 - <<'E'\nimport subprocess\nsubprocess.run(['git', 'status'])\nprint('the connectors list')\nE",
                    "python3 -c \"import subprocess; subprocess.run(['connectors','billingo','list_partners'])\"", "python3 tool.py --title 'gog calendar create'")

    def test_the_name_as_text_a_pattern_or_a_file(self):
        self.passes("grep -rn 'gog calendar create' .", "rg gog", "grep gog calendar create", "echo gog calendar create", "echo 'use gog calendar create' > /tmp/note.txt",
                    "cat <<'E' > /tmp/note.txt\ngog calendar create primary\nE", "git commit -m 'gate: gog calendar create'", "git log --grep gog", "ls /opt/homebrew/bin/gog",
                    "which gog", "type gog", "command -v gog", "man gog", "gh pr create --title 'gog drive share' --body-file b.md", "sed -n '/gog/p' f",
                    "ls connectors", "cd connectors && npm test", "cat docs/connectors.md", "vim gog", "python3 gog.py create", "npx gog-tool create", "gogcli calendar create",
                    "echo a # gog calendar create", "find . -name gog", "curl https://connectors.hu/x", "ls ~/Library/gogcli", "pedagogus create")

    def test_a_text_it_cannot_read_is_denied_only_with_the_name(self):
        self.denied("gog calendar list 'x", "gog calendar list \"$(x", "echo $(gog calendar list")
        self.passes("echo 'x", "echo $(x")
        deep = "gog calendar list"
        for _ in range(9):
            deep = "eval " + deep
        self.denied(deep)


class Places(Base):
    """A word is data only where the program that gets it is certain; everywhere else every word counts."""

    def test_the_value_of_an_option_is_not_the_program(self):
        self.denied("env -u grep " + WRITE, "env -u file " + WRITE, "sudo -u test " + WRITE, "sudo -u git " + WRITE, "flock /tmp/test " + WRITE,
                    "ssh -l cat host " + WRITE, "timeout 5 " + WRITE, "timeout -s KILL 5 " + WRITE, "xargs -I grep gog < /tmp/a",
                    "nice -n 5 env -u ls " + WRITE, "exec -a grep " + WRITE, "tmux new-session -d -s test '%s'" % WRITE,
                    *("tmux send-keys -t %s '%s' Enter" % (pane, WRITE) for pane in ("work", "bash", "node", "git")))
        self.passes("env -u grep " + READ, "sudo -u test " + READ, "env X=1 grep gog a.txt", "env -i X=1 grep gog a.txt", "timeout 5 grep -rn gog src",
                    "nice -n 5 grep -rn gog src", "xargs grep gog < /tmp/a", "xargs -0 grep -n gog", "xargs -n 1 grep gog", "xargs -I {} grep gog {}",
                    "flock /tmp/test grep gog a.txt", "tmux send-keys -t bash 'gog calendar events' Enter")

    def test_a_word_that_must_stand_before_the_program(self):
        # `timeout` needs its time: an option taken for one with a value would make the tool that time
        self.denied("timeout --fore 5 " + WRITE, "timeout -f 5 " + WRITE, "timeout -fp 5 " + WRITE, "timeout -vk 1 5 " + WRITE, "timeout --nosuchoption 5 " + WRITE,
                    "flock -n 9 " + WRITE, "flock -w 5 /tmp/a " + WRITE, "flock --nosuchoption 9 " + WRITE, "script --nosuchoption 0 " + WRITE,
                    "script -t 0 /dev/null " + WRITE)
        self.passes("timeout -k 1 10 grep gog x", "timeout -f 5 grep gog x", "timeout -s KILL 5 grep gog x", "timeout --signal KILL 5 grep gog x",
                    "flock -w 5 /tmp/a grep gog x", "script -q -t 0 /dev/null grep gog x")

    def test_the_program_itself_from_the_input(self):
        self.denied("echo gog | xargs -tI{} {} calendar create x", "echo gog | xargs -I{} {} calendar create x", "echo gog | xargs -t -I {} {} calendar create x",
                    "echo gog | xargs -tI {} {} calendar create x")
        self.passes("echo a | xargs -tI{} grep gog {}", "echo a | xargs -tI {} grep gog {}")

    def test_the_options_of_a_shell(self):
        self.denied(*(shape % WRITE for shape in ("bash -o pipefail -c '%s'", "bash -euo pipefail -c '%s'", "bash --rcfile /dev/null -c '%s'",
                                                  "zsh -o extendedglob -c '%s'", "bash +O extglob -c '%s'", "bash --nosuchoption x -c '%s'",
                                                  "bash -c -e '%s'", "bash -s a <<'E'\n%s\nE", "bash <(echo '%s')", "sh -c '\"$@\"' x %s",
                                                  "C='%s'; bash -c \"$C\"", "C='%s'; eval \"$C\"", "echo '%s' | xargs -I{} sh -c '{}'")))
        self.passes("bash -o pipefail -c 'gog calendar events'", "bash -euo pipefail -c 'grep gog a.txt'", "bash -c 'x=$(gog calendar events); echo \"$x\"'",
                    "echo 'gog calendar create' | bash -c 'cat > /tmp/note'")

    def test_the_options_of_an_interpreter(self):
        code = "import os; os.system('%s')" % WRITE
        body = " <<'E'\nimport subprocess\nsubprocess.run(['gog', 'drive', 'share'])\nE"
        self.denied(*('%s "%s"' % (front, code) for front in ("python3 -c", "python3 -W ignore -c", "python3 -Wdefault -c", "python3 -X utf8 -c", "python3 -E -c",
                                                              "python3 --nosuchoption x -c", "uv run python -c", "docker exec x python3 -c")),
                    *(front + body for front in ("python3", "python3 -", "python3 -E -", "python3 -Wdefault -", "uv run python -")))
        self.passes("python3 -W ignore x.py 'gog calendar create'", "python3 -E x.py 'gog calendar create'", "node --test x.mjs 'gog calendar create'")

    def test_code_that_starts_a_process_without_parentheses(self):
        self.denied(*(shape % WRITE for shape in ("ruby -e 'system \"%s\"'", "ruby -e 'exec \"%s\"'", "ruby -e 'IO.popen(\"%s\")'", "ruby -e 'puts %%x{%s}'",
                                                  "ruby -e 'Open3.capture2(\"%s\")'", "perl -e 'system \"%s\"'", "perl -e 'exec \"%s\"'", "perl -e 'system qw(%s)'",
                                                  "perl -e 'print qx{%s}'", "perl -e 'open(F, q(%s |))'", "perl -e 'open(my $f, \"-|\", \"%s\")'",
                                                  "php -r 'passthru(\"%s\");'", "php -r 'proc_open(\"%s\", [], $p);'", "osascript -e 'do shell script \"%s\"'",
                                                  "osascript -e 'tell app \"Terminal\" to do script \"%s\"'")))
        self.passes("ruby -e 'print \"gog calendar create\"'", "perl -e 'print \"gog calendar create\"'", "php -r 'echo \"gog calendar create\";'",
                    "osascript -e 'display notification \"gog calendar create\"'", "python3 -c \"print({'system': 'gog calendar create'})\"")

    def test_a_crontab_from_the_input(self):
        self.denied("echo '* * * * * %s' | crontab -" % WRITE, "crontab - <<'E'\n* * * * * %s\nE" % WRITE, "echo '@daily %s' | crontab -" % WRITE,
                    "(crontab -l; echo '0 8 * * 1-5 cd /tmp && %s') | crontab -" % WRITE, "crontab <<'E'\nPATH=/bin\n\n*/5 * * * * %s\nE" % WRITE)
        self.passes("echo '0 8 * * * gog calendar events' | crontab -", "crontab -l | grep gog", "crontab -l | grep -v 'gog calendar create' | crontab -",
                    "crontab - <<'E'\n# at eight the gate denies gog calendar create\n0 8 * * * /a/x.sh\nE")

    def test_a_process_substitution_that_reads(self):
        self.denied("echo '%s' | tee >(bash)" % WRITE, "echo '%s' > >(bash)" % WRITE, "echo '%s' > >(cat | sh)" % WRITE)
        self.passes("echo '%s' | tee >(bash)" % READ, "echo 'gog calendar create' | tee >(cat)", "echo 'gog calendar create' > >(tee /tmp/x)")

    def test_more_places_of_a_command(self):
        self.denied(*(shape % WRITE for shape in ("coproc %s", "repeat 3 %s", "bash -c -- '%s'", "fish --command='%s'", "screen -S a -X stuff '%s'",
                                                  "tmux set-buffer '%s'", "find . -exec sh -c '%s' \\;", "if %s; then :; fi", "ls & %s", "sh <<< '%s'",
                                                  "git config core.pager '%s'", "git config --global core.editor '%s'", "man -P '%s' ls", "man --pager='%s' ls")),
                    "parallel gog calendar create ::: a", "echo calendar create | xargs -I{} gog {}", "printf 'gog %s' 'calendar create' | sh",
                    "\"$(which gog)\" calendar create x", "tmux send -t w gog Space calendar Space create Enter")
        self.passes("git config core.pager less", "git config --get alias.gog", "man gog",
                    "git commit -m \"$(cat <<'E'\ngog calendar create it's denied\nE\n)\"", "gh pr create --title x --body \"$(cat <<'E'\ngog calendar create\nE\n)\"",
                    "cat > /tmp/x.txt <<'E'\ngog calendar create\nE\nbash /a/api.sh message samu tomi /tmp/x.txt", "grep -rl gog src | xargs sed -n 1p",
                    "grep -rl gog src | xargs python3 x.py", "npm install gog", "cd ~/connectors && npm run dev", "pnpm --filter connectors build",
                    "node x.mjs 'gog calendar create'", "awk '/gog/ {print $1}' f", "gog calendar events --from today | jq .",
                    "for a in x y; do gog calendar events --account $a; done", "E=$(gog calendar events); echo \"$E\"", "ssh -i k host 'gog calendar events'",
                    "sqlite3 -readonly a.db \"SELECT * FROM m WHERE c LIKE '%gog calendar create%'\"", "npx vitest run src/__tests__/gog.test.ts",
                    "gog auth list 2>&1 | head", "test -x /opt/homebrew/bin/gog && gog version", "docker compose logs gog")

    def test_a_script_file_gets_its_words_as_text(self):
        self.passes("bash x.sh message samu tomi 'gog calendar create'", "bash -e x.sh 'gog calendar create'", "bash -o pipefail x.sh 'gog calendar create'",
                    "python3 x.py --text 'gog calendar create'", "/Users/a/scripts/notify.sh 'gog calendar create tilt'",
                    "/Users/a/scripts/notify.sh 'Kesz (gog calendar create tiltva)'", "timeout 5 ./notify.sh 'gog calendar create'")

    def test_an_unknown_program_may_run_any_of_its_words(self):
        self.denied(*(shape % WRITE for shape in ("npx -c '%s'", "hyperfine '%s'", "expect -c 'spawn %s'", "docker run x sh -c '%s'", "direnv exec . %s",
                                                  "parallel ::: '%s'", "somewrapper --command='%s'", "make x CMD='%s'", "trap '%s' EXIT", "env '-S%s'",
                                                  "env -S%s", "su x -c '%s'", "echo '%s' | at now", "echo '%s' | parallel", "lua -e \"os.execute('%s')\"",
                                                  "function f { %s; }; f", "case a in a) %s;; esac", "a=(%s); \"${a[@]}\"")),
                    "direnv exec . gog slides create x", "direnv exec . gog -a me calendar create x", "function f { gog slides create x; }; f")
        self.passes("direnv exec . gog calendar events", "docker run x sh -c 'gog calendar events'", "function f { gog calendar events; }; f",
                    "npx vitest run -t 'gog calendar create'", "curl -d 'gog calendar create' https://example.com", "export NOTE='gog calendar create'",
                    "systemctl status gog", "pip install connectors foo", "docker run x grep-tool gog")

    def test_an_option_that_holds_a_command(self):
        self.denied(*(shape % WRITE for shape in ("env --split-string='%s'", "ssh -o ProxyCommand='%s' host", "ssh -oProxyCommand='%s' host",
                                                  "flock /tmp/a --command='%s'", "xargs --nosuchoption='%s' ls")))
        self.passes("env --split-string='%s'" % READ, "ssh -o ProxyCommand='%s' host" % READ)

    def test_a_text_from_a_substitution(self):
        self.denied("eval \"$(echo '%s')\"" % WRITE, "bash -c \"$(echo '%s')\"" % WRITE, "bash -c \"true; $(echo '%s')\"" % WRITE,
                    "bash -c \"$(which gog) calendar create x\"", "eval \"$(which gog) calendar create x\"")
        self.passes("eval \"$(brew shellenv)\"; " + READ, "bash -c \"$(cat x)\"; " + READ)

    def test_words_that_come_from_the_input(self):
        self.denied("echo calendar create primary | xargs gog", "xargs gog < /tmp/a", "xargs -n3 gog < /tmp/a", "xargs -0 env gog < /tmp/a",
                    "echo create_calendar_event | xargs connectors google_workspace", "echo google_workspace create_calendar_event | xargs connectors",
                    "echo create | xargs -I{} gog calendar {} primary")
        self.passes("echo primary | xargs gog calendar events", "echo a | xargs connectors google_workspace list_calendar_events", "echo x | xargs connectors billingo",
                    "echo 'gog calendar create' | xargs")

    def test_data_programs_that_run_a_command_of_their_own(self):
        self.denied(*(shape % WRITE for shape in ("git bisect run %s", "git rebase --exec '%s' main", "git rebase -x '%s' main", "git rebase --exec='%s' main",
                                                  "git submodule foreach '%s'", "git submodule foreach --recursive %s", "git -c core.pager='%s' log",
                                                  "git -c alias.x='!%s' x", "git config alias.x '!%s'", "git filter-branch --tree-filter '%s'",
                                                  "sqlite3 x.db '.shell %s'", "sqlite3 x.db '.system %s'", "sqlite3 x.db \".once '|%s'\"",
                                                  "sqlite3 x.db <<'E'\nselect 1;\n.shell %s\nE", "gh alias set --shell x '%s'")))
        self.passes("git log --grep='gog calendar create'", "git commit -m 'gog calendar create tilt'", "git -c core.pager=cat log --grep 'gog calendar create'",
                    "git bisect run grep gog a.txt", "git submodule foreach 'gog calendar events'", "sqlite3 x.db \"SELECT 'gog calendar create'\"",
                    "sqlite3 x.db '.shell grep gog a.txt'", "gh pr create --title 'gog calendar create'")

    def test_one_command_in_more_than_one_word(self):
        self.denied("tmux send-keys gog Space calendar Space create Enter", "tmux send-keys 'gog ' 'calendar create x' Enter",
                    "tmux send-keys -t a:0 -l 'gog calendar cre' 'ate x' Enter", "ssh host 'gog ' 'calendar create x'", "ssh host \"bash -c 'gog calendar create x'\"",
                    "ssh host <<'E'\n%s\nE" % WRITE, "ssh -i k host 'bash -s' <<'E'\n%s\nE" % WRITE)
        self.passes("tmux send-keys 'gog ' 'calendar events' Enter", "ssh host 'gog ' 'calendar events'", "ssh -i k -o A=b -p 22 host 'grep gog a.txt'",
                    "ssh -i k -o A=b host grep gog a.txt", "watch -n 5 grep gog a.txt")

    def test_what_only_zsh_does(self):
        self.denied("=" + WRITE, "env =" + WRITE)
        self.passes("=" + READ)

    def test_two_parentheses(self):
        self.denied("((x=1<<2))\n" + WRITE, "((x=$(%s)))" % WRITE, "((echo a); (%s))" % WRITE, "echo $((echo a); (%s))" % WRITE, "((%s) )" % WRITE)
        self.passes("((x=1<<2))\n" + READ, "((echo a); (%s))" % READ)

    def test_the_help_with_a_word_from_a_variable(self):
        self.denied("gog calendar create $X --help", "gog calendar $X --help")
        self.passes("gog calendar create --help")

    def test_an_option_before_the_operation_of_connectors(self):
        self.denied("connectors google_workspace --account list_accounts create_calendar_event", "connectors google_workspace --json list_accounts",
                    "connectors --json google_workspace list_accounts")
        self.passes("connectors google_workspace --help", "connectors google_workspace list_calendar_events --calendar_id x")

    def test_the_help_of_the_google_service_stands_alone(self):
        self.passes("connectors google_workspace", "connectors google_workspace --help", "connectors google_workspace -h", "connectors --help",
                    "connectors google_workspace --help | head", "env connectors google_workspace -h")
        for flag in ("--help", "-h"):
            self.denied("connectors google_workspace %s x create_calendar_event --summary y --help=false" % flag,
                        "connectors google_workspace %s create_calendar_event" % flag, "connectors google_workspace %s list_accounts" % flag,
                        "connectors google_workspace %s %s" % (flag, flag), "connectors google_workspace %s $X" % flag, "connectors google_workspace %s \"$@\"" % flag,
                        "echo create_calendar_event | xargs connectors google_workspace %s" % flag)
        self.denied("connectors $X google_workspace --help", "connectors google_workspace create_calendar_event --summary --help")

    def test_an_empty_word_for_the_operation_of_connectors(self):
        for empty in ("''", '""', "$''", '$""', '"" ""', "'' \"\" $''"):
            self.denied("connectors google_workspace %s create_calendar_event" % empty, "connectors google_workspace %s list_accounts" % empty,
                        "connectors google_workspace --help %s create_calendar_event" % empty, "connectors google_workspace %s" % empty,
                        "bash -c 'connectors google_workspace \"\" create_calendar_event'")
        self.passes("connectors google_workspace list_calendar_events --calendar_id ''")

    def test_the_time_of_long_commands(self):
        # every word is walked over once, however the wrappers and the names follow each other
        for shape in (lambda n: "env " * n + READ, lambda n: "foo " + "bash " * n + READ, lambda n: "foo " + "gog calendar events " * n,
                      lambda n: "foo " + "connectors " * n, lambda n: "find . " + "-exec find . " * n + "-name gog", lambda n: "echo gog | " * n + "cat",
                      lambda n: "echo 'gog calendar events' | sh; " * n, lambda n: "foo " + "'gog calendar events' " * n,
                      lambda n: "echo gog " + "$((1+" * 60 + "1" + "))" * 60 + " x" * n, lambda n: "foo " + "gog --access-token " * n):
            command = shape(1000)
            with self.subTest(command=command[:40]):
                started = time.perf_counter()
                judge(command)
                self.assertLess(time.perf_counter() - started, 2)


class Endings(unittest.TestCase):
    def test_a_text_cut_anywhere_is_judged_without_an_error(self):
        whole = "A=1 x=$(gog cal ls ${a:-$(b)}) `c \\` d` $'e\\x41' \"f $((1+(2))) ${g}\" <<E | sh -c 'h' &>/i {j,k} <(l) # m\n$(n)\nE\ncase o in p) q;; esac"
        for k in range(len(whole) + 1):
            for text in (whole[:k], whole[k:]):
                try:
                    gate.Reader(text).read()
                except gate.Unreadable:
                    pass


class Process(unittest.TestCase):
    def run_gate(self, data):
        return subprocess.run([sys.executable, "-I", "-S", GATE], input=data, capture_output=True, timeout=30)

    def test_the_exit_code_and_the_message(self):
        r = self.run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": WRITE}}).encode())
        self.assertEqual((r.returncode, r.stdout), (2, b""))
        text = r.stderr.decode("utf-8")
        self.assertIn("TILTVA", text)
        self.assertIn("MCP", text)
        self.assertIn("gog calendar create", text)
        r = self.run_gate(json.dumps({"tool_name": "Bash", "tool_input": {"command": READ}}).encode())
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, b"", b""))

    def test_an_unreadable_input_is_denied_and_another_tool_is_not_judged(self):
        self.assertEqual(self.run_gate(b"gog {").returncode, 2)
        self.assertEqual(self.run_gate(json.dumps({"tool_name": "Write", "tool_input": {"command": WRITE}}).encode()).returncode, 0)
        self.assertEqual(self.run_gate(b"[]").returncode, 0)


if __name__ == "__main__":
    unittest.main()
