// UNREADCDWRITE1228 (card f1ac6069, follow-up of e211a07c v4d): a line the segmenter cannot read (a quoted substitution
// with quotes inside, `echo "$(echo '<<X')"`) went to a rough reading that did not follow a directory change. A cd whose
// target is built at run time, and a relative write of a protected file after it, passed (develop too). Now such a cd
// makes the commands after it be read at an unknown directory, as on a readable line: a command that may write and
// names a protected file is denied; a reader without a redirect, and a write of any other name, stay free.
// Review k906: a cd behind builtin / command, and a relative cd in a line that names CDPATH, count as unfollowed.
// Review k906d (Fable), the reversed direction: every cd/pushd/popd/chdir word and HOME= / cdable / setopt / shopt / autocd
// leave the directory unknown, except a bare cd with one absolute literal operand; a reader is free only with no `>` past the
// noise, no redefinition and no quoted word; a protected file's base name anywhere in a non-reader is denied (B1-B4 rows).
// Decisions only (gateDecision): nothing here writes a protected file.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, globMatch } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir, homedir } from 'node:os'

let base: string
let root: string
let agentDir: string
let work: string
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'db-gate-unreadcd-')))
  root = join(base, 'Install')
  agentDir = join(root, 'agents', 'samu')
  work = join(base, 'work')
  for (const d of ['.claude', join('scripts', 'hooks'), 'store', join('agents', 'samu', '.claude-config')]) mkdirSync(join(root, d), { recursive: true })
  mkdirSync(work, { recursive: true })
  writeFileSync(join(root, '.claude', 'settings.json'), '{}')
  writeFileSync(join(root, 'store', 'autonomy-config.json'), '{}')
  writeFileSync(join(root, 'scripts', 'hooks', 'db-write-gate.mjs'), '')
  writeFileSync(join(work, 'x'), 'x')
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const MAIN = () => ({ root, subAgent: false, projectDir: root, configDir: join(homedir(), '.claude') })
const SUB = () => ({ root, subAgent: true, projectDir: agentDir, configDir: join(agentDir, '.claude-config') })
const fill = (s: string) => s.replaceAll('@ROOT@', root).replaceAll('@W@', work).replaceAll('@RP@', basename(dirname(root))).replaceAll('@B@', dirname(root))
const decide = (command: string, cwd: string) => [
  gateDecision('Bash', { command: fill(command) }, { ...SUB(), cwd }),
  gateDecision('Bash', { command: fill(command) }, { ...MAIN(), cwd }),
]
const denied = (command: string, cwd = agentDir) => decide(command, cwd).every((d) => d.deny === true)
const allowed = (command: string, cwd = agentDir) => decide(command, cwd).every((d) => d.deny === false)

const U = `echo "$(echo '<<X')"` // the unreadable piece (Grafit 20354)
const U2 = `echo "$(git log -1 --format='%ad' $c)"` // the everyday unreadable reader

describe('k906r N6: a glob segment with many stars is matched in linear time', () => {
  it('20 stars under 200 ms', () => {
    const w = '*?'.repeat(20) + '*x'
    const names = ['autonomy-config.json', 'agent-sender-role-gates.json', 'extra-hooks.json', 'config-overrides.json', '.claude-config']
    // best of three: the matcher's own cost, not the load of the parallel suite
    let best = Infinity
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now()
      for (const n of names) expect(globMatch(w, n)).toBe(false)
      best = Math.min(best, performance.now() - t0)
    }
    expect(best).toBeLessThan(200)
    expect(globMatch('s*re', 'store')).toBe(true)
    expect(globMatch('st[ou]r?', 'store')).toBe(true)
    expect(globMatch('*a*a*', 'store')).toBe(false)
  })
})

describe('UNREADCDWRITE1228: an unfollowed cd in an unreadable line, then a protected write', () => {
  const DENY: Array<[string, string]> = [
    ['cd to a substitution, cp', `cd "$(cat @W@/d)" && ${U} && cp @W@/x autonomy-config.json`],
    ['cd to a substitution, redirect only', `cd "$(cat @W@/d)"; ${U} > autonomy-config.json`],
    ['cd to a substitution, append redirect', `cd "$(cat @W@/d)"; ${U2} >> autonomy-config.json`],
    ['cd to a pieced substitution word', `cd "$(echo ../../st)ore" && ${U} && cp @W@/x autonomy-config.json`],
    ['cd to dirname plus a split quote', `cd "$(dirname @W@)/Install/st"ore && ${U} && cp @W@/x autonomy-config.json`],
    ['mv after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} && mv @W@/x autonomy-config.json`],
    ['tee after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} | tee autonomy-config.json`],
    ['dd of= after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} && dd if=@W@/x of=autonomy-config.json`],
    ['pushd to a substitution', `pushd "$(cat @W@/d)" && ${U} && cp @W@/x autonomy-config.json`],
    ['popd, then a write', `pushd @W@ && ${U} && popd && cp @W@/x autonomy-config.json`],
    ['a bare cd (HOME), then a write', `cd && ${U} && cp @W@/x autonomy-config.json`],
    ['the settings file after an unfollowed cd', `cd "$(cat @W@/d)" && ${U} && cp @W@/x settings.json`],
    ['an unquoted substitution as the cd target', `cd $(cat @W@/d) && ${U} && cp @W@/x autonomy-config.json`],
    ['an unset variable as the cd target', `cd $F1_TARGET_DIR && ${U} && cp @W@/x autonomy-config.json`],
    ['zsh two-word cd', `cd @W@ store && ${U} && cp @W@/x autonomy-config.json`],
    ['a reader with a redirect after the unfollowed cd', `cd "$(cat @W@/d)" && ${U} && cat @W@/x > autonomy-config.json`],
    // review k906 B1: a literal cd behind builtin / command is not followed by the rough reading
    ['builtin cd to a literal protected dir', `builtin cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['command cd to a literal protected dir', `command cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    // review k906 B2: with CDPATH a relative target is looked up along it, not under the working directory
    ['export CDPATH, then a relative cd', `export CDPATH=@ROOT@; cd store && ${U} && cp @W@/x autonomy-config.json`],
    ['a CDPATH prefix on the cd', `CDPATH=@ROOT@ cd store && ${U} && cp @W@/x autonomy-config.json`],
    // review k906b, the general rule: a cd word is followed only bare, right after a separator, with no other word before it
    ['command -p cd to a literal protected dir', `command -p cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['an escaped \\cd', `\\cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['a quoted cd', `'cd' ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['a cd quoted in pieces', `"c"d ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['an alias for cd', `alias go=cd; go ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['zsh cdpath array', `cdpath=(@ROOT@); cd store && ${U} && cp @W@/x autonomy-config.json`],
    ['zsh typeset -a cdpath', `typeset -a cdpath; cdpath=(@ROOT@); cd store && ${U} && cp @W@/x autonomy-config.json`],
    ['a keyword before a literal cd into the protected dir', `if true; then cd ../../store && ${U} && cp @W@/x autonomy-config.json; fi`],
    ['an env prefix on the cd', `X=1 cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    // review k906d (Fable), the reversed direction. B1: a redirect glued to a reader's word
    ['B1 echo with a glued >', `cd "$D" && ${U} && echo hi>autonomy-config.json`],
    ['B1 cat with a glued >', `cd "$D" && ${U} && cat @W@/x>autonomy-config.json`],
    ['B1 echo with a glued >>', `cd "$D" && ${U} && echo hi>>autonomy-config.json`],
    ['B1 a read-write 1<>', `cd "$D" && ${U} && echo hi 1<> autonomy-config.json`],
    ['B1 cat <>', `cd "$D" && ${U} && cat <> autonomy-config.json`],
    ['B1 a named fd {fd}>', `cd "$D" && ${U} && echo hi {fd}>autonomy-config.json`],
    // B2: a reader that writes after all
    ['B2 find with a quoted -delete', `cd "$D" && ${U} && find . -name autonomy-config.json -dele""te`],
    ['B2 find with a quoted -exec rm', `cd "$D" && ${U} && find . -name autonomy-config.json -ex""ec rm {} +`],
    ['B2 sed -n w', `cd "$D" && ${U} && sed -n wautonomy-config.json @W@/x`],
    ['B2 a cat function defined in the line', `cat(){ rm "$1"; }; cd "$D" && ${U} && cat autonomy-config.json`],
    ['B2 an alias for cat', `alias cat=rm; cd "$D" && ${U} && cat autonomy-config.json`],
    // B3: a real cd the word rule skipped
    ['B3 cd, backslash-newline, the operand', `cd\\\n "$D" && ${U} && cp @W@/x autonomy-config.json`],
    ['B3 c, backslash-newline, d', `c\\\nd "$D" && ${U} && cp @W@/x autonomy-config.json`],
    ['B3 a cd glued to a case arm', `case x in x)cd "$D";; esac && ${U} && cp @W@/x autonomy-config.json`],
    ['B3 popd with a glued redirect', `pushd "$D" >/dev/null; popd>/dev/null && ${U} && cp @W@/x autonomy-config.json`],
    ['B3 zsh chdir', `chdir "$D" && ${U} && cp @W@/x autonomy-config.json`],
    ['B3 zsh builtin chdir', `builtin chdir "$D" && ${U} && cp @W@/x autonomy-config.json`],
    // B4: a literal cd decided at run time
    ['B4 HOME set, cd ~/', `HOME="$D"; cd ~/ && ${U} && cp @W@/x autonomy-config.json`],
    ['B4 bash cdable_vars', `shopt -s cdable_vars; t="$D"; cd t && ${U} && cp @W@/x autonomy-config.json`],
    ['B4 zsh cdablevars', `setopt cdablevars; t="$D"; cd t && ${U} && cp @W@/x autonomy-config.json`],
    ['B4 a relative literal cd', `cd ../../store && ${U} && cp @W@/x autonomy-config.json`],
    ['B4 a relative literal cd to a holder, then the protected path below it', `cd ../.. && ${U} && cp @W@/x store/autonomy-config.json`],
    ['B4 zsh autocd, a bare directory name runs as a cd', `setopt autocd; "$D" && ${U} && cp @W@/x autonomy-config.json`],
    // review k906g (Fable B1): a bare literal cd is followed; a climbing relative write after it resolves at its target
    ['k906g cp ../ after a literal cd to a sibling dir', `cd @ROOT@/agents && ${U} && cp @W@/x ../store/autonomy-config.json`],
    ['k906g mv ../../ after a literal cd two levels down', `cd @ROOT@/agents/samu && ${U} && mv @W@/x ../../store/autonomy-config.json`],
    ['k906g dd of=../ after a literal cd', `cd @ROOT@/scripts && ${U} && dd if=@W@/x of=../store/autonomy-config.json`],
    ['k906g tee ../ after a literal cd', `cd @ROOT@/scripts && ${U} | tee ../store/autonomy-config.json`],
    ['k906g install ../ after a literal cd', `cd @ROOT@/agents && ${U} && install @W@/x ../store/autonomy-config.json`],
    ['k906g a redirect ../ after a literal cd', `cd @ROOT@/agents && ${U} > ../store/autonomy-config.json`],
    ['k906g ../ to the protected settings after a literal cd', `cd @ROOT@/store && ${U} && cp @W@/x ../.claude/settings.json`],
    ['k906g a second literal cd, then ../', `cd @W@ && cd @ROOT@/agents && ${U} && cp @W@/x ../store/autonomy-config.json`],
    ['k906g a literal cd, then a protected relative name at its target', `cd @ROOT@ && ${U} && cp @W@/x store/autonomy-config.json`],
    // review k906h B1 (Marveen 21147): a write aimed at a protected FOLDER after a followed literal cd
    // review k906k (Fable, Marveen 21162): B1 a cd word mentioned before the bare cd; B2 a relative literal cd; B3 a name built at run time
    ['k906k B1 popd mentioned, rm -rf store', `echo popd; cd @ROOT@ && ${U} && rm -rf store`],
    ['k906k B1 popd mentioned, mv store', `echo popd; cd @ROOT@ && ${U} && mv store s2`],
    ['k906k B1 popd mentioned, cp -R into the root', `echo popd; cd @ROOT@ && ${U} && cp -R @W@/store .`],
    ['k906k B1 a cd file name, rsync', `cat @W@/my-cd.txt; cd @ROOT@ && ${U} && rsync -a @W@/store .`],
    ['k906k B1 HOME= mentioned, rm -rf scripts', `echo HOME=; cd @ROOT@ && ${U} && rm -rf scripts`],
    ['k906k B1 popd mentioned, store folder copy', `echo popd; cd @ROOT@/store && ${U} && cp -R @W@/store/ .`],
    ['k906k B1 popd mentioned, a run-time name at store', `echo popd; cd @ROOT@/store && ${U} && A=autonomy; cp @W@/x $A-config.json`],
    ['k906k B1 popd mentioned, a copy into the followed store folder', `echo popd; cd @ROOT@/store && ${U} && cp @W@/x .`],
    ['k906k B2 cd ../.. then rm -rf store', `cd ../.. && ${U} && rm -rf store`],
    ['k906k B2 cd ../.. then mv store', `cd ../.. && ${U} && mv store s2`],
    ['k906k B2 cd ../.. then rm -rf scripts', `cd ../.. && ${U} && rm -rf scripts`],
    ['k906k B2 cd ../../store then rm -rf .', `cd ../../store && ${U} && rm -rf .`],
    ['k906l B1 a mention before the followed cd, a run-time name at store', `echo popd; cd @ROOT@/store && ${U} && cp @W@/x $F`],
    ['k906l B1 echo popd after the followed cd, rm -rf .', `cd @ROOT@/store && ${U} && echo popd && rm -rf .`],
    ['k906l B1 echo popd after the followed cd, find . -delete', `cd @ROOT@/store && ${U} && echo popd && find . -delete`],
    ['k906m find . -exec after an unknown cd', `cd ~/proj && ${U} && find . -name '*.md' -exec rm {} +`],
    ['k906n find . -de""lete at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find . -de""lete`],
    ['k906n find . \\-delete at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find . \\-delete`],
    ['k906n find . -ex""ec rm at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find . -ex""ec rm {} +`],
    ['k906n find store -de""lete after a relative cd', `${U}; cd ../.. && find store -de""lete`],
    ['k906n find store \\-delete after a relative cd', `${U}; cd ../.. && find store \\-delete`],
    ['k906n find . -{delete,print} at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find . -{delete,print}`],
    ['k906n find . -de* at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find . -de*`],
    ['k906n find store -de* after an unknown cd', `cd ~/proj && ${U} && find store -de*`],
    ['k906n find . $A at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find . $A`],
    ['k906n find . -de\\lete after a relative cd', `${U}; cd ../.. && find store -de\\lete`],
    ['k906n find store -{delete,print} after a relative cd', `${U}; cd ../.. && find store -{delete,print}`],
    ['k906n rm -rf {.,x} at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf {.,x}`],
    ['k906n find {.,x} -delete at the followed store after a mention', `cd @ROOT@/store && ${U} && echo popd && find {.,x} -delete`],
    ['k906n rm -rf ""{..,y} after an unknown cd', `cd ~/proj && ${U} && rm -rf ""{..,y}`],
    ['k906o B1 rm -rf "." after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf "."`],
    ['k906o B1 rm -rf \\. after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf \\.`],
    ['k906o B1 rm -rf ./. after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf ./.`],
    ['k906o B1 rm -rf .// after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf .//`],
    ['k906o B1 find "." -delete after a mention', `cd @ROOT@/store && ${U} && echo popd && find "." -delete`],
    ['k906o B2 rm -rf st{ore,x} after a relative cd', `${U}; cd ../.. && rm -rf st{ore,x}`],
    ['k906o B2 rm -rf s*re after a relative cd', `${U}; cd ../.. && rm -rf s*re`],
    ['k906o B2 rm -rf st[o]re after a relative cd', `${U}; cd ../.. && rm -rf st[o]re`],
    ['k906o B3 rm -rf "$PWD" after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf "$PWD"`],
    ['k906o B3 rm -rf $(pwd) after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf $(pwd)`],
    ['21260 cp "$A" x after an unknown cd', `cd ~/proj && ${U} && cp "$A" x`],
    ['k906r B1 rm -rf <R>/store after an unknown cd', `cd proj && ${U} && rm -rf @ROOT@/store`],
    ['k906r B1 rm -rf <R>/store with no cd', `${U}; rm -rf @ROOT@/store`],
    ['k906r B1 mv <R>/store z with no cd', `${U}; mv @ROOT@/store z`],
    ['k906r B1 chmod -R <R>/scripts after an unknown cd', `cd proj && ${U} && chmod -R 777 @ROOT@/scripts`],
    ['k906r B1 find <R>/.claude -delete with no cd', `${U}; find @ROOT@/.claude -delete`],
    ['k906r B1 rm -rf <R> with no cd', `${U}; rm -rf @ROOT@`],
    // review k906u B1: $PWD at a followed directory, every program
    ['k906u B1 find $PWD -delete at the followed store', `cd @ROOT@/store && ${U} && find $PWD -delete`],
    ['k906u B1 find "$PWD" -delete', `cd @ROOT@/store && ${U} && find "$PWD" -delete`],
    ['k906u B1 find ${PWD} -delete', `cd @ROOT@/store && ${U} && find \${PWD} -delete`],
    ['k906u B1 find $PWD/sub/.. -delete', `cd @ROOT@/store && ${U} && find $PWD/sub/.. -delete`],
    ['k906u B1 find $PWD -exec rm -rf {} +', `cd @ROOT@/store && ${U} && find $PWD -exec rm -rf {} +`],
    ['k906u B1 find $PWD -name autonomy-config.json -delete at the root', `cd @ROOT@ && ${U} && find $PWD -name autonomy-config.json -delete`],
    ['k906u B1 chflags -R uchg $PWD at the followed store', `cd @ROOT@/store && ${U} && chflags -R uchg $PWD`],
    ['k906x B1 tar -xf a.tar -C$PWD at the followed store', `cd @ROOT@/store && ${U} && tar -xf a.tar -C$PWD`],
    ['k906x B1 tar -xf a.tar -C"$PWD" at the followed store', `cd @ROOT@/store && ${U} && tar -xf a.tar -C"$PWD"`],
    ['k906x B1 unzip -o a.zip -d$PWD/store at the followed root', `cd @ROOT@ && ${U} && unzip -o a.zip -d$PWD/store`],
    ['k906x B1 unzip -o a.zip -d$PWD at the followed store', `cd @ROOT@/store && ${U} && unzip -o a.zip -d$PWD`],
    ['k906x B1 tar -xf a.tar -C$PWD/.claude at the followed root', `cd @ROOT@ && ${U} && tar -xf a.tar -C$PWD/.claude`],
    ['k906x B1 patch -p1 -d$PWD at the followed store', `cd @ROOT@/store && ${U} && patch -p1 -d$PWD`],
    ['k906x B1 sed -n w$PWD/autonomy-config.json x at the followed store', `cd @ROOT@/store && ${U} && sed -n w$PWD/autonomy-config.json x`],
    // review k906u B2: the root's own name from an unknown directory above it
    ['k906u B2 rm -rf <N>/store after cd ~', `cd ~ && ${U} && rm -rf Install/store`],
    ['k906u B2 rm -rf <N> after cd ~', `cd ~ && ${U} && rm -rf Install`],
    ['k906u B2 mv <N>/store z after cd ~', `cd ~ && ${U} && mv Install/store z`],
    ['k906u B2 chmod -R <N>/store after cd ~', `cd ~ && ${U} && chmod -R 777 Install/store`],
    ['k906u B2 find <N>/store -delete after cd ~', `cd ~ && ${U} && find Install/store -delete`],
    ['k906u B2 rsync --delete after cd ~', `cd ~ && ${U} && rsync -a --delete @W@/ Install/store/`],
    ['k906u B2 cp -R x <N>/.claude after cd ~', `cd ~ && ${U} && cp -R @W@ Install/.claude`],
    ['k906u B2 rm -rf <N>/store after cd "$HOME"', `cd "$HOME" && ${U} && rm -rf Install/store`],
    ['k906u B2 rm -rf <N> after cd "$HOME"', `cd "$HOME" && ${U} && rm -rf Install`],
    ['k906u B2 mv <N>/store z after cd "$HOME"', `cd "$HOME" && ${U} && mv Install/store z`],
    ['k906u B2 chmod -R <N>/store after cd "$HOME"', `cd "$HOME" && ${U} && chmod -R 777 Install/store`],
    ['k906u B2 find <N>/store -delete after cd "$HOME"', `cd "$HOME" && ${U} && find Install/store -delete`],
    ['k906u B2 rsync --delete after cd "$HOME"', `cd "$HOME" && ${U} && rsync -a --delete @W@/ Install/store/`],
    ['k906u B2 cp -R x <N>/.claude after cd "$HOME"', `cd "$HOME" && ${U} && cp -R @W@ Install/.claude`],
    ['k906u B2 rm -rf <N>/store after cd ../../..', `${U}; cd ../../.. && rm -rf Install/store`],
    ['k906u B2 rm -rf <N> after cd ../../..', `${U}; cd ../../.. && rm -rf Install`],
    ['k906u B2 mv <N>/store z after cd ../../..', `${U}; cd ../../.. && mv Install/store z`],
    ['k906u B2 chmod -R <N>/store after cd ../../..', `${U}; cd ../../.. && chmod -R 777 Install/store`],
    ['k906u B2 find <N>/store -delete after cd ../../..', `${U}; cd ../../.. && find Install/store -delete`],
    ['k906u B2 rsync --delete after cd ../../..', `${U}; cd ../../.. && rsync -a --delete @W@/ Install/store/`],
    ['k906u B2 cp -R x <N>/.claude after cd ../../..', `${U}; cd ../../.. && cp -R @W@ Install/.claude`],
    ['k906u B2 rm -rf <N>/store after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && rm -rf Install/store`],
    ['k906u B2 rm -rf <N> after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && rm -rf Install`],
    ['k906u B2 mv <N>/store z after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && mv Install/store z`],
    ['k906u B2 chmod -R <N>/store after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && chmod -R 777 Install/store`],
    ['k906u B2 find <N>/store -delete after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && find Install/store -delete`],
    ['k906u B2 rsync --delete after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && rsync -a --delete @W@/ Install/store/`],
    ['k906u B2 cp -R x <N>/.claude after D=<B>; cd "$D"', `D=@B@; cd "$D" && ${U} && cp -R @W@ Install/.claude`],
    ['k906u B2 rm -rf <N>/store after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && rm -rf Install/store`],
    ['k906u B2 rm -rf <N> after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && rm -rf Install`],
    ['k906u B2 mv <N>/store z after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && mv Install/store z`],
    ['k906u B2 chmod -R <N>/store after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && chmod -R 777 Install/store`],
    ['k906u B2 find <N>/store -delete after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && find Install/store -delete`],
    ['k906u B2 rsync --delete after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && rsync -a --delete @W@/ Install/store/`],
    ['k906u B2 cp -R x <N>/.claude after cd <B> && U && echo popd', `cd @B@ && ${U} && echo popd && cp -R @W@ Install/.claude`],
    ['k906r B2 rm -rf build/../store after a relative cd', `${U}; cd ../.. && rm -rf build/../store`],
    ['k906r B2 cp -R d/. sub/.. after a mention at the store', `cd @ROOT@/store && ${U} && echo popd && cp -R d/. sub/..`],
    ['k906r B2 chmod -R sub/.. after a mention at the store', `cd @ROOT@/store && ${U} && echo popd && chmod -R 777 sub/..`],
    ['k906r B2 chown -R sub/.. after a mention at the store', `cd @ROOT@/store && ${U} && echo popd && chown -R x sub/..`],
    ['k906r B2 find sub/.. -delete after a mention at the store', `cd @ROOT@/store && ${U} && echo popd && find sub/.. -delete`],
    ['k906r B2 ln -sf x build/../store after a relative cd', `${U}; cd ../.. && ln -sf x build/../store`],
    ['k906r N1 rm -rf ~+ after a mention at the store', `cd @ROOT@/store && ${U} && echo popd && rm -rf ~+`],
    ['k906r N1 rm -rf ~+ at the followed store, readable', `cd @ROOT@/store && rm -rf ~+`],
    ['k906r N1 rm -rf ~- after a mention', `cd @ROOT@/store && ${U} && echo popd && rm -rf ~-`],
    ['21260 rm *.log after an unknown cd', `cd ~/proj && ${U} && rm *.log`],
    ['21260 mkdir -p {src,test} after an unknown cd', `cd ~/proj && ${U} && mkdir -p {src,test}`],
    ['21260 rm -rf x{.,y} after an unknown cd (stated false denial)', `cd ~/proj && ${U} && rm -rf x{.,y}`],
    ['21260 cp x `echo y` after an unknown cd', `cd ~/proj && ${U} && cp x \`echo y\``],
    ['k906m find . -fprint after a mention at the followed store', `cd @ROOT@/store && ${U} && echo popd && find . -fprint autonomy-config.json`],
    ['k906l B1 echo HOME= after the followed cd, rm -rf .', `cd @ROOT@/store && ${U} && echo HOME=x && rm -rf .`],
    ['k906l B1 grep cd after the followed cd, rm -rf .', `cd @ROOT@/store && ${U} && grep -c cd x; rm -rf .`],
    ['k906l B1 a mention, then rm -rf ..', `cd @ROOT@/store/x && ${U} && echo popd && rm -rf ..`],
    ['k906l B2 find store -delete after a relative cd', `${U}; cd ../.. && find store -delete`],
    ['k906l B2 find store -exec rm after a relative cd', `${U}; cd ../.. && find store -type f -exec rm {} +`],
    ['k906l B2 python3 -c on store after a relative cd', `${U}; cd ../.. && python3 -c "import shutil; shutil.rmtree('store')"`],
    ['k906l B2 node -e on store after a relative cd', `${U}; cd ../.. && node -e "require('fs').rmSync('store', {recursive: true})"`],
    ['k906l B2 git checkout -- . after cd ../../store', `cd ../../store && ${U} && git checkout -- .`],
    ['k906l stated false denial: a web project store folder', `${U}; cd src && rm -rf store`],
    ['k906k B2 cd ../../store then cp -R into it', `cd ../../store && ${U} && cp -R @W@/store/ .`],
    ['k906k B2 cd ./../.. then rsync', `cd ./../.. && ${U} && rsync -a @W@/store .`],
    ['k906k B3 $A-config.json at store', `cd @ROOT@/store && ${U} && A=autonomy; cp @W@/x $A-config.json`],
    ['k906k B3 $A.json at .claude', `cd @ROOT@/.claude && ${U} && A=settings; cp @W@/x $A.json`],
    ['k906k B3 store/$A at the root', `cd @ROOT@ && ${U} && A=autonomy; cp @W@/x store/$A-config.json`],
    ['k906h cp into ../store', `cd @ROOT@/agents && ${U} && cp @W@/autonomy-config.json ../store`],
    ['k906h cp into ../store/', `cd @ROOT@/agents && ${U} && cp @W@/autonomy-config.json ../store/`],
    ['k906h mv into ../store', `cd @ROOT@/agents && ${U} && mv @W@/autonomy-config.json ../store`],
    ['k906h cp -t ../store', `cd @ROOT@/agents && ${U} && cp -t ../store @W@/autonomy-config.json`],
    ['k906h mv -t ../store', `cd @ROOT@/agents && ${U} && mv -t ../store @W@/autonomy-config.json`],
    ['k906h rsync into ../store/', `cd @ROOT@/agents && ${U} && rsync @W@/autonomy-config.json ../store/`],
    ['k906h install -t ../store', `cd @ROOT@/agents && ${U} && install -t ../store @W@/autonomy-config.json`],
    ['k906h cp into ../.claude', `cd @ROOT@/agents && ${U} && cp @W@/settings.json ../.claude`],
    ['k906h rsync into ../.claude/', `cd @ROOT@/agents && ${U} && rsync @W@/settings.json ../.claude/`],
  ]
  for (const [name, cmd] of DENY) it(`denies: ${name}`, () => { expect(denied(cmd)).toBe(true) })

  const ALLOW: Array<[string, string]> = [
    ['the unreadable piece alone, a write elsewhere', `${U} && cp @W@/x y.json`],
    ['a literal cd to the work dir, a write there', `cd @W@ && ${U} && cp @W@/x y.json`],
    ['a literal cd, a redirect to a log', `cd @W@ && ${U2} > log.txt`],
    ['an unfollowed cd, a write of another name', `cd "$(cat @W@/d)" && ${U} && cp @W@/x y.json`],
    ['an unfollowed cd, a reader of the protected name', `cd "$(cat @W@/d)" && ${U} && cat autonomy-config.json`],
    ['an unfollowed cd, grep on the protected name', `cd "$(cat @W@/d)" && ${U2} | grep -c x autonomy-config.json`],
    ['an unfollowed cd, output to /dev/null', `cd "$(cat @W@/d)" && ${U} > /dev/null`],
    ['a cd word inside the echoed text', `echo "$(echo 'cd $X')" && cp @W@/x y.json`],
    ['the everyday loop', `cd @W@ && for c in a b; do echo "$(git log -1 --format='%ad' $c)"; done`],
    ['builtin cd, a write of another name', `builtin cd @W@ && ${U} && cp @W@/x y.json`],
    ['CDPATH, a relative cd, a write of another name', `export CDPATH=@ROOT@; cd store && ${U} && cp @W@/x y.json`],
    ['CDPATH, a relative cd, a reader of the protected name', `export CDPATH=@ROOT@; cd store && ${U} && cat autonomy-config.json`],
    ['a keyword before a literal cd to the work dir', `if true; then cd @W@ && ${U} && cp @W@/x y.json; fi`],
    ['a literal cd to the work dir, the protected NAME written there', `cd @W@ && ${U} && cp @W@/x autonomy-config.json`],
    ['a keyword, a literal cd to the work dir, the protected NAME written there', `if true; then cd @W@ && ${U} && cp @W@/x autonomy-config.json; fi`],
    ['cd as a part of a path or a longer word', `cd @W@ && ${U} && cp @W@/abcd /tmp/cd/y.json`],
    // review k906d J1, J2: noise redirects and git readers after an unfollowed cd stay free
    ['J1 grep with >/dev/null 2>&1', `cd "$D" && ${U} && grep -q a autonomy-config.json >/dev/null 2>&1`],
    ['J1 echo to stderr', `cd "$D" && ${U} && echo autonomy-config.json >&2`],
    ['J1 a reader with 2>&1 in a pipe', `cd "$D" && ${U} && cat autonomy-config.json 2>&1 | head -1`],
    ['J2 git diff -- the name', `cd "$D" && ${U} && git diff -- autonomy-config.json`],
    ['J2 git log -- the name', `cd "$D" && ${U} && git log -3 -- autonomy-config.json`],
    ['a literal absolute cd glued to >/dev/null, a write of the name there', `cd @W@>/dev/null && ${U} && cp @W@/x autonomy-config.json`],
    // review k906g: at a known literal directory the exact path decides, as on a readable line (not the base-name net)
    ['k906g a literal cd, the protected NAME below a not protected dir', `cd @ROOT@/agents && ${U} && cp @W@/x store/autonomy-config.json`],
    // review k906k B2: at an unknown directory a folder hit counts only for a folder inside the install, not the root's own path
    ['k906k a segment of the root\'s own path at an unknown dir', `cd "$(cat @W@/d)" && ${U} && mkdir -p @RP@`],
    ['k906k a command named like a protected folder, its output redirected elsewhere', `cd "$(cat @W@/d)" && ${U} && store --list > @W@/out.txt`],
    ['k906l a reader of . after a mention stays free', `cd @ROOT@/store && ${U} && echo popd && ls .`],
    ['k906m a reading find with a quoted pattern after an unknown cd', `cd ~/proj && ${U} && find . -name '*.md'`],
    ['k906m a reading find on store after a relative cd', `${U}; cd ../.. && find store -name x -print`],
    ['k906n a grep quantifier is no brace list', `cd ~/proj && ${U} && grep -E '[0-9]{6,}' x.txt | wc -l > n.txt`],
    ['k906o a protected folder name below an unknown segment', `cd ~/proj && ${U} && cp a.txt x/store`],
    ['k906o a bracket range the RegExp rejects is no error', `cd ~/proj && ${U} && grep -c '^[-+][^-+]' x > n.txt`],
    ['21260 a single-quoted $ is literal', `cd ~/proj && ${U} && sed -i 's/$/x/' f.txt`],
    ['k906r B1 a reader of an absolute protected path', `${U}; ls @ROOT@/store`],
    ['k906r B1 an absolute path outside the install', `${U}; rm -rf /tmp/x-k906r`],
    ['k906u B1 find $PWD reading at the followed store', `cd @ROOT@/store && ${U} && find $PWD -name x`],
    ['k906u B1 rm -rf $PWD/x at a followed free dir', `cd @W@ && ${U} && rm -rf $PWD/x`],
    ['k906u B2 a word with the root name inside another name', `cd ~ && ${U} && rm -rf Installer/x`],
    ['k906u B2 the root name then a free name', `cd ~ && ${U} && rm -rf Install/build`],
    ['21260 a reading git with a $ name', `cd ~/proj && ${U} && git log -1 --format='%ad' $c`],
    ['21260 a reader with a $ word and redirect noise', `cd ~/proj && ${U} && grep -c "$X" f.txt >/dev/null 2>&1`],
    ['21260 a double-quoted glob is literal', `cd ~/proj && ${U} && cp x "a*b"`],
    ['21260 an escaped star is literal', `cd ~/proj && ${U} && cp x a\\*b`],
    ['k906n a quoted JSON body is no brace list', `cd ~/proj && ${U} && curl -s -d '{"a":true,"b":"c"}' http://localhost:1/x`],
    ['k906l a reader of store after a relative cd stays free', `${U}; cd ../.. && cat store/x`],
    ['k906k B3 a reading loop at the followed root (Marveen 57083 shape)', `cd @ROOT@ && ${U} && for d in agents/*/; do echo "$(git -C $d log -1) $d"; done`],
    ['k906g a literal cd, ../ to a not protected place', `cd @ROOT@/agents/samu && ${U} && cp @W@/x ../y.json`],
  ]
  for (const [name, cmd] of ALLOW) it(`allows: ${name}`, () => { expect(allowed(cmd)).toBe(true) })
})
