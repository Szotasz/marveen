import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

// #3462: the faster-whisper device and compute type come from MARVEEN_WHISPER_DEVICE and
// MARVEEN_WHISPER_COMPUTE_TYPE, with the old hard-coded cpu / int8 as defaults and a closed list
// of names. The python suite drives both WhisperModel call sites of _vtools.py through a stub;
// this wrapper makes it a CI gate (a .py test file alone is run by nothing).
const ROOT = join(__dirname, '..', '..')

describe('whisper device and compute type from the environment', () => {
  it('the python suite passes (defaults as before, documented names only, both call sites)', () => {
    const res = spawnSync('python3', [join(ROOT, 'scripts', '__tests__', 'voice-whisper-runtime.test.py')], {
      encoding: 'utf-8',
      timeout: 120_000,
    })
    if (res.status !== 0) {
      console.error(res.stdout)
      console.error(res.stderr)
    }
    expect(res.status).toBe(0)
  })
})
