// DESKTOPLEASE1206 phase 3a: the dashboard's MCP client towards a leased desktop (forwardToDesktop). The route
// (routes/desktops.ts) does every check before it calls this; this module only connects, does one operation and
// disconnects. It never throws and never hands out upstream error text: a failed desktop is a code, nothing more,
// so the endpoint (a secret with a token in its query) cannot leak through a message or a log line. It logs nothing.
// With opts.bearerKey every request carries Authorization: Bearer <key>, the SDK's same-origin redirect policy keeps
// it from another origin, and the key is in no outcome.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

export type DesktopOp = { kind: 'tools' } | { kind: 'call'; name: string; args: Record<string, unknown> }

/** A forwarded operation: the value on success (the tool list, or the tool result as the desktop sent it), else a code. */
export type ForwardOutcome =
  | { ok: true; value: unknown }
  | { ok: false; code: 'upstream_timeout' | 'upstream_error' | 'too_large' }

export const DESKTOP_FORWARD_TIMEOUT_MS = 60_000
export const DESKTOP_FORWARD_MAX_BYTES = 8 * 1024 * 1024

/**
 * Connects to the desktop's MCP endpoint, does one operation (list tools, or call one tool) and closes the client.
 * The whole thing is bounded by opts.timeoutMs (upstream_timeout) and the serialized answer by opts.maxBytes
 * (too_large); anything else that goes wrong (a bad URL, a refused connection, an HTTP or MCP error) is
 * upstream_error. Never throws.
 */
export async function forwardToDesktop(endpoint: string, op: DesktopOp, opts: { timeoutMs: number; maxBytes: number; bearerKey?: string }): Promise<ForwardOutcome> {
  const client = new Client({ name: 'desktop-forward', version: '1.0.0' })
  let timer: NodeJS.Timeout | undefined
  const work = (async (): Promise<ForwardOutcome> => {
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), opts.bearerKey ? { requestInit: { headers: { Authorization: `Bearer ${opts.bearerKey}` } } } : undefined))
    const value = op.kind === 'tools'
      ? (await client.listTools(undefined, { timeout: opts.timeoutMs + 1000 })).tools
      : await client.callTool({ name: op.name, arguments: op.args }, undefined, { timeout: opts.timeoutMs + 1000 })
    if (Buffer.byteLength(JSON.stringify(value)) > opts.maxBytes) return { ok: false, code: 'too_large' }
    return { ok: true, value }
  })()
  // When the timer wins, the work may still reject later: nobody awaits it then, so it must not go unhandled.
  work.catch(() => {})
  const timedOut = new Promise<ForwardOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, code: 'upstream_timeout' }), opts.timeoutMs)
  })
  try {
    return await Promise.race([work.catch((): ForwardOutcome => ({ ok: false, code: 'upstream_error' })), timedOut])
  } finally {
    clearTimeout(timer)
    try { await client.close() } catch { /* closing is best effort */ }
  }
}

/** Test seam: the route forwards through this, so tests replace it instead of a desktop. */
export const desktopForwardDeps: { forward: typeof forwardToDesktop } = { forward: forwardToDesktop }
