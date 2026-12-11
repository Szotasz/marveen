import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/** Resolve the shipped recipe as an agent does, using only the inline bindings. */
export function apiHelperReference(body: string): string {
  const target = body.match(/`([^`]+\/docs\/rules\/api-helper\.(?:hu|en)\.md)`/)?.[1]
  if (!target) {
    if (body.includes('```bash') && body.includes('memory-save')) return body
    throw new Error('Missing shipped API helper reference or full inline recipe')
  }
  const bindings = Object.fromEntries([...body.matchAll(/([A-Z_]+) = `([^`]+)`/g)].map(m => [m[1], m[2]]))
  const doc = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'rules', basename(target)), 'utf-8')
  return doc.replace(/\b(?:HELPER|AGENT|MAIN_AGENT|MEMORY_FILE|LOG_FILE|MESSAGE_FILE)\b/g, key => {
    if (!bindings[key]) throw new Error(`Missing inline binding: ${key}`)
    return bindings[key]
  })
}
