import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { agentDir } from './agent-config.js'
import { agentTextLang } from './agent-text-lang.js'
import { NEVER_REPLACED, SHARED_RULES_BLOCK, generatedBlockBody, replacesIds, writeGeneratedClaudeMd } from './generated-block-preserve.js'

const BEGIN = `<!-- BEGIN GENERATED: ${SHARED_RULES_BLOCK} (auto-generated, do not edit by hand) -->`
const END = `<!-- END GENERATED: ${SHARED_RULES_BLOCK} -->`

/** In the install root, next to the main agent's CLAUDE.md. */
const SHARED_RULES_FILE = 'SHARED_RULES.md'

/**
 * CLAUDEMD_SHARED_RULES: the operator's SHARED_RULES.md in place of several generated sections. An agent opts in by
 * the two markers in its CLAUDE.md; without them nothing is written. The block gets the file's text, with the agent's
 * id for `{AGENT}` and the folder of its CLAUDE.md for `{AGENT_DIR}` (the main agent's is the project root). The
 * file's `<!-- replaces: id, id -->` line names the sections it stands for, and writeGeneratedClaudeMd leaves those out,
 * except the NEVER_REPLACED ones. Runs before the section writers, so they see the list of this start, and again
 * 'after-writers': the block's last line names CLAUDE-details.md and the sections that are now left out.
 *
 * Switched off: the block is emptied and the sections come back. A file that cannot be read, holds no text besides
 * comments, or holds a generated-section marker: the block keeps its last text.
 *
 * The name is fixed, and the setting owner-gated: this text is an instruction source like CLAUDE.md, and db-write-gate.mjs
 * can only keep an agent from writing a file it knows by name.
 */
export function ensureSharedRulesSection(name: string, pass?: 'after-writers'): void {
  const claudeMdPath = join(name === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(name), 'CLAUDE.md')
  let existing: string
  try {
    existing = readFileSync(claudeMdPath, 'utf-8')
  } catch {
    return
  }
  const current = generatedBlockBody(existing, SHARED_RULES_BLOCK)
  if (current === null) return

  let body = ''
  if (['1', 'true', 'yes', 'on'].includes(String(getEffectiveSettingValue('CLAUDEMD_SHARED_RULES')).trim().toLowerCase())) {
    try {
      body = readFileSync(join(PROJECT_ROOT, SHARED_RULES_FILE), 'utf-8').trim()
        .replaceAll('{AGENT}', name).replaceAll('{AGENT_DIR}', dirname(claudeMdPath))
    } catch (err) {
      logger.warn({ err, name }, 'SHARED_RULES.md unreadable: the shared-rules block keeps its last text')
      return
    }
    if (!body.replace(/<!--[\s\S]*?-->/g, '').trim()) {
      logger.warn({ name }, 'SHARED_RULES.md holds no text: the shared-rules block keeps its last text')
      return
    }
    // The section writers look for these markers in the whole file: a copy in here would be taken for the section itself.
    if (/(BEGIN|END) GENERATED:/.test(body)) {
      logger.warn({ name }, 'SHARED_RULES.md holds a generated-section marker: the shared-rules block keeps its last text')
      return
    }
    const listed = replacesIds(body)
    const ignored = listed.filter((id) => NEVER_REPLACED.includes(id))
    if (ignored.length && !pass) {
      logger.warn({ name, ignored }, 'SHARED_RULES.md: these sections are never replaced; ignored on the replaces line')
    }
    // Read from the two files, not from the list: a section an agent keeps in full is not left out.
    const details = join(dirname(claudeMdPath), 'CLAUDE-details.md')
    let full = ''
    try {
      full = readFileSync(details, 'utf-8')
    } catch {
      // no details file yet: nothing is left out
    }
    const left = listed.filter((id) => generatedBlockBody(existing, id) === null && generatedBlockBody(full, id) !== null)
    if (left.length) {
      body += agentTextLang() === 'en'
        ? `\n\nFull text of the sections left out of this file: ${details}, sections ${left.join(', ')}.`
        : `\n\nA fájlból kihagyott szakaszok teljes szövege: ${details}, szakaszok: ${left.join(', ')}.`
    }
  }
  const start = existing.indexOf(`<!-- BEGIN GENERATED: ${SHARED_RULES_BLOCK}`)
  const end = existing.indexOf(END, start) + END.length
  const updated = existing.slice(0, start) + `${BEGIN}\n${body ? body + '\n' : ''}${END}` + existing.slice(end)
  writeGeneratedClaudeMd(claudeMdPath, existing, updated, SHARED_RULES_BLOCK)
}
