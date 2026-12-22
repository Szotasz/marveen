// GATEKDOC1222. How the db-write-gate reads a pattern:
// 1. a `**` segment before another one stands for any number of directories (none too), as the shell that expands it does;
//    a word whose only `**` is its last segment is read as before: one level, like `*`.
// 2. a block comment's marks in a script that only an interpreter runs are no paths (a script that edits Kotlin or CSS).
// 3. the pattern that cuts a variable's value (`${x% *}`) is no file pattern.
// The decision function only reads paths: nothing here writes a real config.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let agent: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'recursive-glob-')))
  root = join(base, 'a', 'Install')
  agent = join(root, 'agents', 'samu')
  for (const d of [join(agent, '.claude-config'), join(root, 'store'), join(root, '.claude'), join(root, 'scripts', 'hooks'), join(base, 'home', '.claude'), join(base, 'wt')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'gate.mjs'), '')
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

const fill = (c: string) => c.replaceAll('@B@', base).replaceAll('@ROOT@', root)
const asSub = (c: string) => gateDecision('Bash', { command: fill(c) }, { cwd: agent, root, subAgent: true, projectDir: agent, configDir: join(agent, '.claude-config') })
const asMain = (c: string) => gateDecision('Bash', { command: fill(c) }, { cwd: root, root, subAgent: false, projectDir: root, configDir: join(base, 'home', '.claude') })
const written = (body: string, run = 'python3 @B@/wt/x.py') => `cat > @B@/wt/x.py <<'EOF'\n${body}\nEOF\n${run}`

describe('1. ** before another segment is any number of directories', () => {
  it.each([
    ['two levels below', 'cp x @B@/**/store/autonomy-config.json'],
    ['one level below', 'cp x @B@/a/**/store/autonomy-config.json'],
    ['no level at all', 'cp x @ROOT@/**/store/autonomy-config.json'],
    ['from the top', 'cp x /**/store/autonomy-config.json'],
    ['the *** form', 'cp x @B@/***/store/autonomy-config.json'],
    ['twice', 'cp x /**/a/**/store/autonomy-config.json'],
    ['beside a * segment', 'cp x @B@/**/*/store/autonomy-config.json'],
    ['a dot directory named after it', 'cp x @B@/**/.claude/settings.json'],
    ['a redirect target', 'echo x > @B@/**/store/autonomy-config.json'],
    ['a file under a protected directory', 'rm @B@/**/scripts/hooks/gate.mjs'],
    // any file name from above the install may lie in a protected directory, as with */*/*/x today
    ['a file name that may lie in a protected directory', 'rm @B@/**/x.mjs'],
    ['after a variable, a protected name', 'cp x $D/**/store/autonomy-config.json'],
    ['a loop word', 'for f in @B@/**/store/autonomy-config.json; do echo x > "$f"; done'],
    ['a relative word after a cd', 'cd @B@ && cp x **/store/autonomy-config.json'],
    ['a written script', written("import glob\nfor f in glob.glob('@B@/**/store/autonomy-config.json', recursive=True): open(f, 'w')")],
  ])('denied for both: %s', (_n, c) => {
    expect(asSub(c)).toMatchObject({ deny: true })
    expect(asMain(c)).toMatchObject({ deny: true })
  })

  it.each([
    ['another tree', 'cp x @B@/wt/**/store/autonomy-config.json'],
    ['a dot directory is not matched by it', 'cp x @ROOT@/agents/**/settings.json'],
    ['a single * is one level', 'cp x @B@/*/store/autonomy-config.json'],
    ['as the last segment it is one level', 'cp @B@/wt/** y'],
    ['a folder name that no agent folder holds protected', 'rm -rf @ROOT@/agents/**/cache'],
    ['after a variable, any other name', 'cp x $D/**/y/x.mjs; cp x ${D}/**/y/x.mjs'],
    ['the rest of a word cut at a brace',"python3 - <<'EOF'\ns = 'bash ${big}/**/x/install.sh'\nEOF"],
  ])('free for both: %s', (_n, c) => {
    expect(asSub(c)).toEqual({ deny: false })
    expect(asMain(c)).toEqual({ deny: false })
  })

  // no protected directory lies on these ways, so it is the file or the folder itself that is found
  it.each([
    ['a protected file of any agent', 'cp x @ROOT@/agents/**/agent-config.json'],
    ['a folder that holds a protected file, no level between', 'rm -rf @ROOT@/agents/**/samu'],
  ])('denied for a sub-agent: %s', (_n, c) => { expect(asSub(c)).toMatchObject({ deny: true }) })
})

describe('3. the pattern that cuts a variable is no file pattern', () => {
  it.each([
    ['%% with a space', written('echo "x-${HOW%% *}" > @B@/wt/o.txt', 'bash @B@/wt/x.py')],
    ['% and # in a loop', 'for x in "a 1" "b 2"; do r=${x% *}; n=${x#* }; echo "$r $n" > @B@/wt/o.txt; done'],
  ])('free for a sub-agent: %s', (_n, c) => { expect(asSub(c)).toEqual({ deny: false }) })

  it.each([
    ['a bare star beside it', 'r=${x% *}; cp @B@/wt/y *'],
    ['a protected name after it', 'cp y "${x% *}"/store/autonomy-config.json'],
    ['a pattern with a slash', 'cp y ${x%/*}/store/autonomy-config.json'],
    ['a pattern that holds a path is read as before', 'rm ${x% @ROOT@/store/autonomy-config.json}'],
  ])('denied for a sub-agent: %s', (_n, c) => { expect(asSub(c)).toMatchObject({ deny: true }) })
})

describe('2. a block comment in a script an interpreter runs names no path', () => {
  const edit = (t: string) => `s = open('@B@/wt/F.kt').read()\ns = s.replace('a', '''${t}''')\nopen('@B@/wt/F.kt', 'w').write(s)`
  const beside = (code: string, dir = '@ROOT@') => written(`s = '/** doc */'\nimport os\n${code}`, `cd ${dir} && python3 @B@/wt/x.py`)
  it.each([
    ['one line', written(edit('/** doc */'))],
    ['many lines', written(edit('    /**\n     * Doc.\n     */\n    fun f() = 1'))],
    ['the plain mark', written(edit('/* doc */'))],
    ['two comments', written(edit('/** a */ x\n/** b */ y'))],
    ['a node script', "cat > @B@/wt/x.mjs <<'EOF'\n/** doc */\nconsole.log(1)\nEOF\nnode @B@/wt/x.mjs"],
    ['run after a cd', written(edit('/** doc */'), 'cd @ROOT@/agents && python3 @B@/wt/x.py')],
    ['the start of a comment, quoted', written(edit('    /**\n     * The first line,\n     * and the second'))],
    ['its start, then a whole one', written(edit('    /** The first words') + "\ns = s.replace('b', '''    /** doc */''')")],
  ])('free for both: %s', (_n, c) => {
    expect(asSub(c)).toEqual({ deny: false })
    expect(asMain(c)).toEqual({ deny: false })
  })

  it.each([
    ['an opener with no closer is a pattern', written("import glob\nglob.glob('/**', recursive=True)")],
    ['an opener with no closer, words on its line', written("import os\nos.system('rm -rf /** x')")],
    ['a pattern that ends its quoted text, a closer below', written("import os\nos.system('rm -rf /*')\n# end */")],
    ['a pattern that ends its quoted text, a closer beside it', "cat > @B@/wt/x.pl <<'EOF'\nsystem('rm -rf /*'); # */\nEOF\nperl @B@/wt/x.pl"],
    ['a pattern that ends its quoted text, a write and a closer below', written("import glob\nfor f in glob.glob('/**', recursive=True):\n    open(f, 'w').write('')\ns = ' */'")],
    ['a pattern before a comma', written("import os\nos.system('rm -rf {x,/*,y}')\ns = ' */'")],
    ['a pattern before a semicolon', written("import os\nos.system('rm -rf /*; ls')\ns = ' */'")],
    ['a pattern before a bracket', written("import os\nos.system('(rm -rf /*)')\ns = ' */'")],
    ['an opener with no closer, a line without a star', written("import os\nos.system(\"\"\"rm -rf /**\necho\"\"\")")],
    ['a pattern that ends as a comment does', written("s = '/* doc'\nimport shutil\nshutil.rmtree('@ROOT@/st*/')")],
    ['a star of a command beside a comment', written("s = '/** doc */'\nimport os\nos.system('rm -rf *')", 'cd @ROOT@ && python3 @B@/wt/x.py')],
    ['a star after a quoted word of a command', written("s = '/** doc */'\nimport os\nos.system('rm -rf \"x\" * y')", 'cd @ROOT@ && python3 @B@/wt/x.py')],
    // a comment elsewhere in the script says nothing about the text of a command
    ['a command joined from two texts', beside('os.system("rm -rf" + " * y")')],
    ['two texts side by side', beside('os.system("rm -rf" " * y")')],
    ['a text added to a name', beside('c = "rm -rf"\nc += " * y"\nos.system(c)')],
    ['a text put in by format()', beside('os.system("rm -rf{}".format(" * y"))')],
    ['a joined command in the store', beside('os.system("rm" + " * y")', '@ROOT@/store')],
    ['a dot after an empty quoted word', beside("os.system('chmod -R 000 \"\". x')")],
    ['such a dot, searched and deleted', beside("os.system('find \"\". -delete')")],
    ['a copy to such a dot at the end of its line, in the store', beside("os.system('''cp /tmp/autonomy-config.json \"\".\n''')", '@ROOT@/store')],
    ['a folder named by a dot beside a comment',written("s = '/** doc */'\nimport shutil\nshutil.rmtree('.')", 'cd @ROOT@ && python3 @B@/wt/x.py')],
    ['a pattern before a written line break', written("import os\nos.system('rm -rf /*\\n')\ns = ' */'")],
    ['a pattern that begins as a closer does', written("s = '/* doc'\nimport os\nos.system('cp x */autonomy-config.json')", 'cd @ROOT@ && python3 @B@/wt/x.py')],
    ['a star after the lines of an open comment', written("s = \"\"\"/**\n * Doc.\"\"\"\nimport os\nos.system('rm -rf @ROOT@/*')")],
    ['an opener of its own after an open comment', written("s = '''/**\n * Doc.'''\nimport os\nos.system('rm -rf /** x')")],
    ['a protected path in an open comment', written(edit('/**\n * @ROOT@/store/autonomy-config.json'))],
    // an opener counts only before a space, a tab or a real line break
    ['line breaks written as \\n', written("s = '    /**\\n     * Doc.\\n     *\\n     */\\n    fun f() = 1'")],
    ['a line in each quoted part', written("s = ('    /**\\n'\n     '     * Doc.\\n'\n     '     *\\n'\n     '     */\\n')")],
    ['a pattern that goes on after the opener', written("s = '/** doc */'\nimport glob\nglob.glob('/**/store/autonomy-config.json', recursive=True)")],
    ['such a pattern with a closer after it', written("import glob\nglob.glob('/**/store/autonomy-config.json', recursive=True)\ns = 'end */'")],
    ['a protected path inside the comment', written(edit('/** @ROOT@/store/autonomy-config.json */'))],
    ['a protected path after the comment', written("s = '/** doc */'\nopen('@ROOT@/store/autonomy-config.json', 'w')")],
    ['a shell runs the file', written('# /** doc */\nrm -rf /**', 'bash @B@/wt/x.py')],
    ['a shell runs it too', written("s = '/** doc */'", 'python3 @B@/wt/x.py; sh @B@/wt/x.py')],
  ])('denied for both: %s', (_n, c) => {
    expect(asSub(c)).toMatchObject({ deny: true })
    expect(asMain(c)).toMatchObject({ deny: true })
  })

  it.each([
    ['a star line in a script with no comment', written("print('     * one line')")],
    ['a star that is the whole quoted word', written("s = '/** doc */'\nimport glob\nglob.glob('*')")],
  ])('denied for the main agent: %s', (_n, c) => { expect(asMain(c)).toMatchObject({ deny: true }) })
})
