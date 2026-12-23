// TASKTEXTSIZE1223: a shipped task's text as the round reads it, each references/ file right after the line that points
// at it. For the tests that pin what the recipe says, or run its blocks, wherever the text lives.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export function taskRecipe(dir: string): string {
  return readFileSync(join(dir, 'SKILL.md'), 'utf-8')
    .replace(/^.*\/references\/([\w.-]+\.md).*$/gm, (line, file: string) => `${line}\n${readFileSync(join(dir, 'references', file), 'utf-8')}`)
}
