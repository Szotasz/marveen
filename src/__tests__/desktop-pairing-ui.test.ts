// DESKTOPPAIR1207: the "Pair a machine" panel and the pairing state on the desktop cards. Pinned: the panel posts the
// key line to the owner pair route and shows the returned bundle once (text and QR); the bundle and the key line leave
// the DOM when the panel closes; a paired card shows its status (online, offline, orphaned) with explicit keys, the
// listen port and an orphan hint, and offers one "withdraw pairing" action on the owner unpair route behind a confirm;
// the texts exist in both languages with no dash.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const HTML = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')
const HU = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
const EN = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')

const between = (src: string, from: string, to: string) => {
  const i = src.indexOf(from)
  const j = i < 0 ? -1 : src.indexOf(to, i)
  return i < 0 || j < 0 ? '' : src.slice(i, j)
}
const SECTION = between(HTML, '<!-- === Desktops section (DESKTOPLEASE1206) === -->', '<!-- === SSH Key Store section === -->')
const JS = between(APP, '// --- Desktops (DESKTOPLEASE1206) ---', '// --- Web logins (VAULTLOGIN1112) ---')
const keysOf = (lang: string) => new Map([...lang.matchAll(/^  '(vault\.desktop\.[^']+)':\s*'((?:[^'\\]|\\.)*)'/gm)].map((m) => [m[1]!, m[2]!]))

describe('pairing a machine from the Desktops section', () => {
  it('the panel has a name, a key line, an optional host and port, and a hidden result with bundle, QR and copy', () => {
    const panel = between(SECTION, 'id="desktopPairPanel"', 'id="desktopRestartNote"')
    expect(SECTION).toContain('id="desktopPairBtn"')
    for (const id of ['desktopPairName', 'desktopPairKey', 'desktopPairHost', 'desktopPairSshPort', 'desktopPairSubmit', 'desktopPairBundle', 'desktopPairQr', 'desktopPairCopy']) {
      expect(panel, id).toContain(`id="${id}"`)
    }
    expect(panel).toMatch(/<div[^>]*id="desktopPairResult" hidden>/)
    expect(panel).toMatch(/<textarea id="desktopPairBundle"[^>]*readonly/)
  })

  it('the submit posts the key line to the owner pair route and sends host and port only when typed', () => {
    const wire = between(JS, ';(function wireDesktopPairing()', '})()')
    expect(wire).toContain("fetch('/api/desktops/pair', { method: 'POST'")
    expect(wire).toContain('const body = { name, key_line: keyLine }')
    expect(wire).toContain('if (host) body.host = host')
    expect(wire).toContain('if (sshPort) body.ssh_port = Number(sshPort)')
    expect(wire).toContain("document.getElementById('desktopPairBundle').value = data.bundle || ''")
    expect(wire).toContain('qr.addData(data.bundle)')
  })

  it('the bundle, its QR and the key line leave the DOM when the panel closes', () => {
    const clear = between(JS, 'function _clearDesktopPairResult()', '\n}\n')
    expect(clear).toContain("bundle.value = ''")
    expect(clear).toContain("qr.innerHTML = ''")
    const close = between(JS, 'function closeDesktopPairPanel()', '\n}\n')
    expect(close).toContain('_clearDesktopPairResult()')
    expect(close).toContain("document.getElementById('desktopPairKey').value = ''")
  })

  it('a paired card shows its status with explicit keys, the port line and the orphan hint', () => {
    const render = between(JS, 'function renderDesktops()', '\n}\n')
    expect(render).toContain('_DESKTOP_PAIRING_LABEL[d.pairing.status]')
    expect(render).toContain("d.pairing.status === 'orphaned'")
    expect(render).toContain("t('vault.desktop.card.pairing.orphaned_hint')")
    expect(render).toContain('_desktopPairingLine(d.pairing)')
    // A card without a pairing renders none of it.
    expect(render).toMatch(/\$\{d\.pairing \? `<button class="btn-secondary btn-compact desktop-unpair-btn"/)
  })

  it('the pairing line names the port and the last time the machine was seen, or that it never was', () => {
    const src = between(JS, 'function _desktopTime(date)', '\n}\n') + '\n}\n' + between(JS, 'function _desktopPairingLine(p)', '\n}\n') + '\n}'
    const calls: Array<[string, Record<string, unknown> | undefined]> = []
    const t = (k: string, p?: Record<string, unknown>) => { calls.push([k, p]); return k === 'vault.desktop.card.pairing.never_seen' ? 'never' : `${k}:${JSON.stringify(p)}` }
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const fn = new Function('t', 'window', `${src}; return _desktopPairingLine`)(t, { _lang: 'en' }) as (p: unknown) => string
    const never = fn({ listenPort: 18101, lastSeenAt: null })
    expect(never).toContain('"port":18101')
    expect(never).toContain('"seen":"never"')
    const seen = fn({ listenPort: 18102, lastSeenAt: 1_800_000_000 })
    expect(seen).toContain('"port":18102')
    expect(seen).not.toContain('"seen":"never"')
  })

  it('review I: re-pairing a paired machine asks first, and only then sends replace: true', () => {
    const submit = between(JS, "getElementById('desktopPairSubmit')", "getElementById('desktopPairCopy')")
    const ask = submit.indexOf("data.code === 'already_paired'")
    expect(ask).toBeGreaterThan(-1)
    expect(submit).toContain("t('vault.desktop.pair.replace_title')")
    expect(submit.indexOf('if (!ok) return', ask)).toBeLessThan(submit.indexOf('body.replace = true'))
    expect(submit.indexOf('body.replace = true')).toBeGreaterThan(ask)
    expect(submit).not.toMatch(/replace:\s*true/)
  })

  it('withdrawing a pairing asks first and uses the owner unpair route', () => {
    const handler = between(JS, "if (btn.classList.contains('desktop-unpair-btn')) {", "if (btn.classList.contains('desktop-revoke-btn')) {")
    expect(handler).toContain("t('vault.desktop.confirm.unpair_title')")
    expect(handler).toContain('danger: true')
    expect(handler.indexOf('if (!confirmed) return')).toBeLessThan(handler.indexOf('fetch('))
    expect(handler).toContain("`/api/desktops/${encodeURIComponent(btn.dataset.id)}/pairing`, { method: 'DELETE' }")
  })

  it('every pairing text exists in both languages, the two sets are equal, and none has a dash', () => {
    const used = new Set([...(SECTION + JS).matchAll(/vault\.desktop\.(?:pair|card\.pairing|card\.unpair|confirm\.unpair|toast\.unpaired)[a-z0-9_.-]*/g)].map((m) => m[0]))
    expect(used.size).toBeGreaterThan(25)
    const hu = keysOf(HU)
    const en = keysOf(EN)
    for (const k of used) {
      expect(k.endsWith('.'), k).toBe(false)
      expect(hu.has(k), `hu ${k}`).toBe(true)
      expect(en.has(k), `en ${k}`).toBe(true)
    }
    const copy = [...used].flatMap((k) => [hu.get(k) ?? '', en.get(k) ?? '']).join('\n')
    expect(copy).not.toMatch(/[–—]/)
  })
})
