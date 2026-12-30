// GAPPROVALSUMMARY1223: what an approval card shows of a changed text. Only the changed lines, each with its place, never
// cut; the new text can be rebuilt byte for byte from the old one and what is shown (tested on the shown text itself).
import { oneLine } from '../approval-envelope.js'

type Lang = 'hu' | 'en'
const WORDS = {
  hu: { spaces: () => 'szóköz', empty: 'üres sor', from: (n: number) => `${n}. sortól:`, only: 'csak szóköz vagy tabulátor tér el', left: (n: number) => `Változatlan, itt nem mutatott sor: ${n}` },
  en: { spaces: (n: number) => (n === 1 ? 'space' : 'spaces'), empty: 'empty line', from: (n: number) => `From line ${n}:`, only: 'only spaces or tabs differ', left: (n: number) => `Unchanged lines not shown here: ${n}` },
}

/** Every line the server writes over quoted text starts with this; a quoted line starts with -, +, = or |. */
export const SERVER_MARK = '▸ '
/** A longer run of spaces is shown as its number: on a phone it would push the rest of a line onto a row of its own. */
const SPACES_SHOWN = 8
/** Above this many line pairs the whole differing part is shown as removed and added (the time stays bounded). */
export const MAX_LINE_PAIRS = 1_000_000

/** One line of quoted text: a hidden character as a visible code (oneLine, which doubles a real backslash, so no text can
 *  look like a code), a long or trailing run of spaces as its number. exact: every run that could be misread. */
export function quoted(line: string, lang: Lang, exact = false): string {
  if (line === '') return `\\{${WORDS[lang].empty}}`
  const count = (run: string): string => `\\{${run.length} ${WORDS[lang].spaces(run.length)}}`
  return oneLine(line)
    // The lookbehind keeps it linear: without it a long run in the middle of a line is tried from every space.
    .replace(/(?<! ) +$/, count)
    .replace(exact ? /^ +| {2,}/g : / {9,}/g, (run) => (exact || run.length > SPACES_SHOWN ? count(run) : run))
}

/** A whole text, line by line, each with the mark. */
export function quotedLines(text: string, mark: '-' | '+' | '=' | '|', lang: Lang): string[] {
  return text.split('\n').map((l) => `${mark} ${quoted(l, lang)}`)
}

interface Step { mark: '=' | '-' | '+'; line: string }

/** The steps from one list of lines to the other: the common start and end, and the longest common part between them. */
function steps(before: string[], after: string[]): Step[] {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  const a = before.slice(start, before.length - end)
  const b = after.slice(start, after.length - end)
  const same = (lines: string[]): Step[] => lines.map((line) => ({ mark: '=', line }))
  const middle: Step[] = []
  let i = 0
  let j = 0
  if (a.length * b.length <= MAX_LINE_PAIRS) {
    const w = b.length + 1
    const common = new Uint32Array((a.length + 1) * w)
    for (let x = a.length - 1; x >= 0; x--) {
      for (let y = b.length - 1; y >= 0; y--) {
        common[x * w + y] = a[x] === b[y] ? common[(x + 1) * w + y + 1]! + 1 : Math.max(common[(x + 1) * w + y]!, common[x * w + y + 1]!)
      }
    }
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { middle.push({ mark: '=', line: a[i]! }); i++; j++ }
      else if (common[(i + 1) * w + j]! >= common[i * w + j + 1]!) middle.push({ mark: '-', line: a[i++]! })
      else middle.push({ mark: '+', line: b[j++]! })
    }
  }
  while (i < a.length) middle.push({ mark: '-', line: a[i++]! })
  while (j < b.length) middle.push({ mark: '+', line: b[j++]! })
  return [...same(before.slice(0, start)), ...middle, ...same(before.slice(before.length - end))]
}

/** One run of changed lines with one unchanged line on each side; old, new: the number of its first line in either text. */
export interface ChangeBlock { old: number; new: number; spaces_only: boolean; lines: Array<[Step['mark'], string]> }
/** unchanged: every line both texts have; hidden: those of them no block shows. */
export interface TextChange { blocks: ChangeBlock[]; unchanged: number; hidden: number }

/** The changed lines of a text in blocks. Lines are split at \n only, so a last line break shows as an empty line and a \r
 *  as its code. */
export function textChange(before: string, after: string, lang: Lang): TextChange {
  const all = steps(before.split('\n'), after.split('\n'))
  const shown = all.map((s, i) => s.mark !== '=' || (i > 0 && all[i - 1]!.mark !== '=') || (i + 1 < all.length && all[i + 1]!.mark !== '='))
  const blocks: ChangeBlock[] = []
  let oldLine = 1
  let newLine = 1
  let hidden = 0
  for (let i = 0; i < all.length;) {
    if (!shown[i]) { hidden++; oldLine++; newLine++; i++; continue }
    const block: Step[] = []
    const first = { old: oldLine, new: newLine }
    for (; i < all.length && shown[i]; i++) {
      block.push(all[i]!)
      if (all[i]!.mark !== '+') oldLine++
      if (all[i]!.mark !== '-') newLine++
    }
    const bare = (mark: '-' | '+'): string => block.filter((s) => s.mark === mark).map((s) => s.line.replace(/[ \t]+/g, '')).join('\n')
    const spacesOnly = block.some((s) => s.mark === '-') && block.some((s) => s.mark === '+') && bare('-') === bare('+')
    blocks.push({ ...first, spaces_only: spacesOnly, lines: block.map((s) => [s.mark, quoted(s.line, lang, spacesOnly)]) })
  }
  return { blocks, unchanged: all.filter((s) => s.mark === '=').length, hidden }
}

/** The blocks as the card's text: each under the number of its first line in the OLD text, and at the end how many
 *  unchanged lines are not shown. */
export function changedLines(change: TextChange, lang: Lang): string[] {
  const words = WORDS[lang]
  const out = change.blocks.flatMap((b) => [
    `${SERVER_MARK}${words.from(b.old)}${b.spaces_only ? ` (${words.only})` : ''}`,
    ...b.lines.map(([mark, line]) => `${mark} ${line}`),
  ])
  return change.hidden ? [...out, `${SERVER_MARK}${words.left(change.hidden)}`] : out
}
