// MAINCALLER1222: a real loopback server and real client processes; only the "main pane" is a stand-in shell.
import { it, expect, afterAll, beforeAll } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { calledFromMainSession } from '../web/main-session-caller.js'

let server: http.Server
let port = 0
let panePid: () => number | null = () => null
const kids: ChildProcess[] = []
const CLIENT = `require('http').get({host:'127.0.0.1',port:process.argv[1],headers:{'x-agent-id':'marveen'}},r=>r.pipe(process.stdout))`

beforeAll(async () => {
  server = http.createServer((req, res) => { res.end(String(calledFromMainSession(req, () => panePid()))) })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})
afterAll(() => { for (const k of kids) k.kill('SIGKILL'); server.close() })

/** A shell that runs one client under it (the client is a grandchild, as in a real pane) and stays. */
async function askFrom(pane: (shellPid: number) => number | null): Promise<string> {
  const sh = spawn('sh', ['-c', 'read go; "$0" -e "$1" "$2"; read stay', process.execPath, CLIENT, String(port)], { stdio: ['pipe', 'pipe', 'inherit'] })
  kids.push(sh)
  panePid = () => pane(sh.pid!)
  const answer = new Promise<string>((r) => sh.stdout.once('data', (d) => r(String(d))))
  sh.stdin.write('go\n')
  return answer
}

it.runIf(process.platform === 'linux')('a client under the main pane is the main session; one beside it, or with no pane, is not', async () => {
  const other = spawn('sleep', ['60'])
  kids.push(other)
  expect(await askFrom((shell) => shell)).toBe('true')
  expect(await askFrom(() => other.pid!)).toBe('false')
  expect(await askFrom(() => null)).toBe('false')
  expect(await askFrom(() => { throw new Error('no tmux') })).toBe('false')
})

it('a connection that is not in the table is not the main session', () => {
  expect(calledFromMainSession({ socket: { remotePort: 1, localPort: 1 } } as never, () => process.pid)).toBe(false)
  expect(calledFromMainSession({ socket: {} } as never, () => process.pid)).toBe(false)
})
