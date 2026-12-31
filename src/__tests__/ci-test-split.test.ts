// CITEST40PERC1229: the CI's test run is split over three jobs, and `test`, the required check, adds up their results.
// What the split could lose without a red run is pinned here: a file that no job runs, and a part that `test` does not ask.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const yml = readFileSync(join(__dirname, '..', '..', '.github', 'workflows', 'test.yml'), 'utf8')
// The jobs by name, each with its own lines.
const jobs = new Map(
  yml.slice(yml.indexOf('\njobs:\n')).split(/^  (?=[a-z0-9-]+:$)/m).slice(1).map((j) => [j.slice(0, j.indexOf(':')), j]),
)
const runs = (job: string) => [...(jobs.get(job) ?? '').matchAll(/^ {6}- run: (npm test.*)$/gm)].map((m) => m[1])

describe('the split CI test run', () => {
  it('runs every vitest file: one job names the file that the other leaves out, and nothing else is left out', () => {
    const file = 'src/__tests__/script-tests-runner.test.ts'
    expect(runs('test-scripts')).toEqual([`npm test -- ${file}`])
    expect(runs('test-vitest')).toEqual([`npm test -- --exclude=${file}`])
  })

  it('asks every part by name, always, and passes on success only', () => {
    const parts = [...jobs.keys()].filter((name) => name.startsWith('test-')).sort()
    expect(parts).toEqual(['test-scripts', 'test-steps', 'test-vitest'])
    const test = jobs.get('test') ?? ''
    expect(test).toContain('\n    if: always()\n')
    expect(/^ {4}needs: \[(.*)\]$/m.exec(test)?.[1].split(', ').sort()).toEqual(parts)
    for (const part of parts) {
      const name = new RegExp(`^ {10}([A-Z]+): \\$\\{\\{ needs\\.${part}\\.result \\}\\}$`, 'm').exec(test)?.[1]
      expect(test, part).toContain(`[ "$${name}" = success ]`)
    }
    expect(yml).not.toContain('continue-on-error')
  })
})
