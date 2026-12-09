import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'

const MAX_DISTINCT = 64
const MAX_MATCHES = 8
const HEAD_CAP = 256 * 1024
const READ_CHUNK = 16 * 1024
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Select session files whose own first-line session_meta claims workingDir.
export async function selectCodexProgressFiles(
  paths: readonly string[],
  workingDir: string,
): Promise<string[]> {
  const matches: string[] = []
  if (typeof workingDir !== 'string' || !path.isAbsolute(workingDir)) return matches
  const wanted = path.resolve(workingDir)
  const seen = new Set<string>()
  const head = Buffer.allocUnsafe(HEAD_CAP)

  for (const candidate of paths) {
    if (seen.size >= MAX_DISTINCT || matches.length >= MAX_MATCHES) break
    if (typeof candidate !== 'string' || seen.has(candidate)) continue
    seen.add(candidate)
    try {
      const handle = await open(
        candidate,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) continue
        let total = 0
        let lineEnd = -1
        while (total < HEAD_CAP) {
          const { bytesRead } = await handle.read(
            head,
            total,
            Math.min(READ_CHUNK, HEAD_CAP - total),
            total,
          )
          if (bytesRead === 0) break
          const start = total
          total += bytesRead
          const newline = head.subarray(start, total).indexOf(0x0a)
          if (newline !== -1) {
            lineEnd = start + newline
            break
          }
        }
        // No newline in a truncated head means no complete first line.
        if (lineEnd === -1) {
          if (stat.size > HEAD_CAP) continue
          lineEnd = total
        }
        const meta: unknown = JSON.parse(head.toString('utf8', 0, lineEnd))
        if (!isObject(meta) || meta.type !== 'session_meta') continue
        const payload = meta.payload
        if (!isObject(payload)) continue
        const cwd = payload.cwd
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) continue
        if (path.resolve(cwd) !== wanted) continue
        matches.push(candidate)
      } finally {
        await handle.close().catch(() => {})
      }
    } catch {
      // Unreadable, non-regular, symlinked, or malformed candidates are skipped.
    }
  }
  return matches
}