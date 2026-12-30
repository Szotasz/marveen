// GROMZOJOEDOCKER1208 A (Samu's decision): with WEB_HOST set to one non-loopback address (a LAN or Tailscale address),
// the dashboard listened only there, so everything on the machine that reaches it on 127.0.0.1 (the Marveen Bridge's
// SSH tunnel, whose key may open only 127.0.0.1:<port>; local tools) found nothing. Such a WEB_HOST now gets a second
// listener on 127.0.0.1 with the same handler: the machine's own view is the default install's again. A loopback
// WEB_HOST already is that, and a wildcard one (0.0.0.0, ::) covers 127.0.0.1 itself; both stay as they were.
import http from 'node:http'

export const LOOPBACK_COMPANION_HOST = '127.0.0.1'

/** Whether WEB_HOST needs the 127.0.0.1 companion listener: not for a loopback or a wildcard address. */
export function loopbackCompanionNeeded(webHost: string): boolean {
  const h = webHost.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
  if (h === '' || h === '0.0.0.0' || h === '::') return false
  if (h === 'localhost' || h === '::1' || /^127\./.test(h) || h === '::ffff:127.0.0.1') return false
  return true
}

type Log = { info: (o: object, msg: string) => void; error: (o: object, msg: string) => void }

/**
 * The companion listener for `main` (the dashboard's server, same handler), on 127.0.0.1:<port>, or null when WEB_HOST
 * needs none. Its failure (the port taken on 127.0.0.1) is logged; it never stops the dashboard.
 */
export function startLoopbackCompanion(main: http.Server, port: number, webHost: string, log: Log): http.Server | null {
  if (!loopbackCompanionNeeded(webHost)) return null
  const companion = http.createServer((req, res) => { main.emit('request', req, res) })
  companion.on('error', (err) => log.error({ err, port, host: LOOPBACK_COMPANION_HOST }, 'loopback listener error'))
  companion.listen(port, LOOPBACK_COMPANION_HOST, () => {
    log.info({ port, host: LOOPBACK_COMPANION_HOST, webHost }, 'Web dashboard: also on 127.0.0.1 (WEB_HOST is one non-loopback address)')
  })
  return companion
}
