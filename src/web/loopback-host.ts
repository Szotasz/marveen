// The one answer to "is this this machine?", with no imports: the launch helper of the main agent loads it too
// (through custom-providers.ts), and must not pull in the colleague login's modules.

export function isLoopbackAddress(a: string): boolean {
  const v = a.trim().toLowerCase()
  if (v === '::1' || v === 'localhost') return true
  const v4 = v.startsWith('::ffff:') ? v.slice(7) : v
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4)
}

/** Is the host a loopback one (127.0.0.0/8, ::1, localhost)? 0.0.0.0, :: or a LAN address is not. */
export function isLoopbackHost(host: string): boolean {
  return isLoopbackAddress(host)
}
