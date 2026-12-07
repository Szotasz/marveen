// BRIDGESSHDSTREAMLOCAL1207: update.sh runs this after the build and prints one short line when sshd still lets this
// install's user open a unix-socket listener (sshd-streamlocal-status.ts). One word on stdout: none, closed, open,
// unknown or placed (update.sh speaks only for open and unknown). Always exits 0: a hint, never an update failure.
import { createSshdProbeDeps } from './support-access-sshd-run.js'
import { streamLocalStatus } from './sshd-streamlocal-status.js'

let status = 'unknown'
try {
  status = await streamLocalStatus(createSshdProbeDeps())
} catch {
  // a broken probe only loses the hint
}
process.stdout.write(status + '\n')
process.exit(0)
