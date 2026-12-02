// Pure `get` argument parsing for scripts/graph-files.ts, extracted into src/
// so the src test suite can exercise it without importing a file outside its
// rootDir. The CLI imports this same helper -- there is exactly one parser,
// and what the tests verify is what the command actually runs.

export interface GetArgs {
  path: string
  pdf: boolean
  /** `--sharepoint` given BEFORE `--`; a literal `--sharepoint` path is not a target switch. */
  sharepoint: boolean
}

/**
 * `get` argument parsing. `--pdf` and `--sharepoint` are booleans and never
 * eat the filename; `--` ends the options, so a remote name that begins with
 * `-` still reaches us. Options after `--` are LITERAL arguments: the correct
 * spelling is `get --pdf -- -weird.docx` (options must come before `--`,
 * because `get -- -weird.docx --pdf` would take `--pdf` as a second, literal
 * path and be refused as such). Unrecognized options are refused instead of
 * silently treated as a path.
 */
export function parseGetArgs(args: string[]): GetArgs {
  let path: string | undefined
  let pdf = false
  let sharepoint = false
  let endOfOptions = false
  for (const a of args) {
    if (!endOfOptions && a === '--') {
      endOfOptions = true
    } else if (!endOfOptions && a === '--pdf') {
      pdf = true
    } else if (!endOfOptions && a === '--sharepoint') {
      sharepoint = true
    } else if (!endOfOptions && a.startsWith('--')) {
      throw new Error(`graph-files: ismeretlen kapcsolo a get-hez: ${a}`)
    } else {
      if (path !== undefined) throw new Error('graph-files: get pontosan egy tavoli utvonalat fogad')
      path = a
    }
  }
  if (path === undefined || !path.trim()) throw new Error('graph-files: get requires a remote path')
  return { path, pdf, sharepoint }
}
