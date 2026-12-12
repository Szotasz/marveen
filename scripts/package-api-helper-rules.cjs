// Refs #3486: git/source, native/WSL and Docker builds all ship these on-demand rules.
// References may contain user edits. Validate packaging without changing any
// file or directory permissions; the access-aware scaffold falls back to inline
// recipes whenever an agent cannot read a reference.
const { lstatSync, statSync } = require('node:fs')
const { dirname, join } = require('node:path')
const root = join(__dirname, '..')
for (let parent = join(root, 'docs', 'rules'); ; parent = dirname(parent)) {
  if (!(statSync(parent).mode & 0o001)) {
    console.warn(`API helper references may be inaccessible to agents running as separate Unix users: parent directory ${parent} is not traversable by other users. Directory permissions were left unchanged.`)
  }
  if (dirname(parent) === parent) break
}
for (const lang of ['hu', 'en']) {
  const path = join(root, 'docs', 'rules', `api-helper.${lang}.md`)
  if (!lstatSync(path).isFile()) throw new Error(`Missing or non-regular API helper reference: ${path}`)
}
