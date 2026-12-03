import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { selectCodexProgressFiles } from '../web/delivery-progress-session.js'

const HEAD_CAP = 256 * 1024
const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'delivery-progress-'))
  tempDirs.push(dir)
  return dir
}

function metaLine(cwd: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'session_meta', payload: { cwd, ...extra } }) + '\n'
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('selectCodexProgressFiles', () => {
  it('selects a session whose own metadata matches workingDir', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const file = path.join(dir, 'rollout-own.jsonl')
    await writeFile(
      file,
      metaLine(workingDir) +
        JSON.stringify({ type: 'response_item', payload: { role: 'assistant' } }) +
        '\n',
    )

    await expect(selectCodexProgressFiles([file], workingDir)).resolves.toEqual([file])
  })

  it('rejects foreign cwd despite a matching msg_id and later assistant activity', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const file = path.join(dir, 'rollout-foreign.jsonl')
    await writeFile(
      file,
      metaLine(path.join(dir, 'other'), { msg_id: 'msg-42' }) +
        JSON.stringify({ type: 'assistant', msg_id: 'msg-42', text: 'done' }) +
        '\n',
    )

    await expect(selectCodexProgressFiles([file], workingDir)).resolves.toEqual([])
  })

  it('does not find workingDir in a later user prompt', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const file = path.join(dir, 'rollout-prompt.jsonl')
    await writeFile(
      file,
      metaLine(path.join(dir, 'other')) +
        JSON.stringify({
          type: 'user',
          text: `Please work in ${workingDir} ("cwd":"${workingDir}")`,
        }) +
        '\n',
    )

    await expect(selectCodexProgressFiles([file], workingDir)).resolves.toEqual([])
  })

  it('rejects malformed, wrong-type, and relative-cwd metadata', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const malformed = path.join(dir, 'malformed.jsonl')
    const wrongType = path.join(dir, 'wrong-type.jsonl')
    const relative = path.join(dir, 'relative.jsonl')
    const badPayload = path.join(dir, 'bad-payload.jsonl')
    await writeFile(malformed, '{"type":"session_meta","payload":\n')
    await writeFile(
      wrongType,
      JSON.stringify({ type: 'response_item', payload: { cwd: workingDir } }) + '\n',
    )
    await writeFile(relative, metaLine('agent'))
    await writeFile(
      badPayload,
      JSON.stringify({ type: 'session_meta', payload: [workingDir] }) + '\n',
    )

    await expect(
      selectCodexProgressFiles([malformed, wrongType, relative, badPayload], workingDir),
    ).resolves.toEqual([])
  })

  it('rejects symlinks, missing paths, directories, and oversized heads', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const target = path.join(dir, 'target.jsonl')
    const link = path.join(dir, 'link.jsonl')
    const missing = path.join(dir, 'missing.jsonl')
    const directory = path.join(dir, 'directory.jsonl')
    const oversized = path.join(dir, 'oversized.jsonl')
    await writeFile(target, metaLine(workingDir))
    await symlink(target, link)
    await mkdir(directory)
    // Complete JSON at the start, but no newline before the head cap is exceeded.
    await writeFile(
      oversized,
      JSON.stringify({ type: 'session_meta', payload: { cwd: workingDir } }) +
        ' '.repeat(HEAD_CAP),
    )

    await expect(
      selectCodexProgressFiles([link, missing, directory, oversized, target], workingDir),
    ).resolves.toEqual([target])
  })

  it('accepts a whole small file with no trailing newline', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const file = path.join(dir, 'no-newline.jsonl')
    await writeFile(
      file,
      JSON.stringify({ type: 'session_meta', payload: { cwd: workingDir } }),
    )

    await expect(selectCodexProgressFiles([file], workingDir)).resolves.toEqual([file])
  })

  it('accepts a large session when its first line is complete within the head', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const file = path.join(dir, 'large.jsonl')
    await writeFile(file, metaLine(workingDir) + 'x'.repeat(HEAD_CAP * 2))

    await expect(selectCodexProgressFiles([file], workingDir)).resolves.toEqual([file])
  })

  it('does not let duplicate paths consume the 64 distinct path bound', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const duplicate = path.join(dir, 'duplicate.jsonl')
    await writeFile(duplicate, metaLine(path.join(dir, 'other')))

    const others: string[] = []
    for (let i = 0; i < 62; i++) {
      const file = path.join(dir, `other-${i}.jsonl`)
      await writeFile(file, metaLine(path.join(dir, 'other')))
      others.push(file)
    }
    const match = path.join(dir, 'match.jsonl')
    await writeFile(match, metaLine(workingDir))

    const input = [
      duplicate,
      ...Array.from({ length: 100 }, () => duplicate),
      ...others,
      match,
    ]
    await expect(selectCodexProgressFiles(input, workingDir)).resolves.toEqual([match])
  })

  it('does not examine a matching 65th distinct path', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const input: string[] = []
    for (let i = 0; i < 64; i++) {
      const file = path.join(dir, `other-${i}.jsonl`)
      await writeFile(file, metaLine(path.join(dir, 'other')))
      input.push(file)
    }
    const match = path.join(dir, 'match.jsonl')
    await writeFile(match, metaLine(workingDir))
    input.push(match)

    await expect(selectCodexProgressFiles(input, workingDir)).resolves.toEqual([])
  })

  it('stops after 8 matches', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const input: string[] = []
    for (let i = 0; i < 10; i++) {
      const file = path.join(dir, `match-${i}.jsonl`)
      await writeFile(file, metaLine(workingDir))
      input.push(file)
    }

    await expect(selectCodexProgressFiles(input, workingDir)).resolves.toEqual(
      input.slice(0, 8),
    )
  })

  it('matches lexically normalized paths such as /a/../agent', async () => {
    const dir = await tempDir()
    const workingDir = path.join(dir, 'agent')
    const cwd = `${dir}${path.sep}a${path.sep}..${path.sep}agent`
    const file = path.join(dir, 'normalized.jsonl')
    await writeFile(file, metaLine(cwd))

    await expect(selectCodexProgressFiles([file], workingDir)).resolves.toEqual([file])
  })

  it('rejects a relative or empty workingDir', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'rollout.jsonl')
    await writeFile(file, metaLine(path.join(dir, 'agent')))

    await expect(selectCodexProgressFiles([file], 'agent')).resolves.toEqual([])
    await expect(selectCodexProgressFiles([file], '')).resolves.toEqual([])
  })
})