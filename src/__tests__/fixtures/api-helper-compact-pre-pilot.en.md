## Dashboard calls: the helper
- Every dashboard call goes through the helper: `{{HELPER}} <verb>` (verbs: `--help`). This overrides the token curl recipes in this file: do not run a token curl.
- Text goes only through a file (Write into your own folder's api-memoria.txt, api-naplo.txt, api-uzenet.txt); one file, one send: never prepare two in parallel.
- Common: `memory-save {{NAME}} <tier> "<keywords>" <file>`, `memory-search {{NAME}} KULCSSZO [--strict]`, `memory-move <ID> <tier> {{NAME}}`, `daily-log {{NAME}} <file>`, `message {{NAME}} <recipient> <file>`. The first line of a search is the `X-Memory-Search` header: `relaxed=true` is an approximation, not evidence; `MISSING`: the search never ran.
- Only the main agent writes schedules; there is no delete verb (owner's decision). Exit: 0 fine; 1 server error; 2 bad call or no token, nothing was sent; 3 unreachable (on a write, read back before retrying).
Full text: {{DETAILS}}, section "{{HEADING}}".
