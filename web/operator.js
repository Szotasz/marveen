// DASHOPERATOR1005: the IT operator's page. Talks to /api/operator/* only and
// relies on the HttpOnly operator cookie the login sets; nothing is kept in
// browser storage except the dashboard's language choice (marveen.lang), read,
// never written. Every value from the server goes in through textContent.
(function () {
  'use strict'

  const $ = (id) => document.getElementById(id)
  let me = null
  let paneSource = null

  // --- i18n: the dashboard's language files (window._i18n), the dashboard's lookup rule ---
  let lang = 'hu'
  try { const v = localStorage.getItem('marveen.lang'); if (v === 'en' || v === 'hu') lang = v } catch { /* storage blocked */ }
  document.documentElement.lang = lang
  function t(key, params) {
    const str = (window._i18n && window._i18n[lang] && window._i18n[lang][key]) ||
      (window._i18n && window._i18n.en && window._i18n.en[key]) || key
    const vals = params || {}
    return String(str).replace(/\{(\w+)\}/g, (_, k) => (vals[k] != null ? String(vals[k]) : `{${k}}`))
  }
  // A key the language files do not know falls back to the server's own text (OPSERVERTEXTEN1208).
  function tOr(key, fallback) {
    const s = t(key)
    return s === key ? fallback : s
  }
  function applyI18n() {
    for (const e of document.querySelectorAll('[data-i18n]')) e.textContent = t(e.dataset.i18n)
    for (const e of document.querySelectorAll('[data-i18n-placeholder]')) e.placeholder = t(e.dataset.i18nPlaceholder)
    for (const e of document.querySelectorAll('[data-i18n-aria]')) e.setAttribute('aria-label', t(e.dataset.i18nAria))
    for (const e of document.querySelectorAll('[data-i18n-title]')) e.title = t(e.dataset.i18nTitle)
  }

  async function api(method, path, body) {
    const opts = { method, headers: {} }
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json'
      opts.body = JSON.stringify(body)
    }
    const res = await fetch(path, opts)
    let data = null
    try { data = await res.json() } catch { /* empty or non-JSON body */ }
    return { status: res.status, ok: res.ok, data }
  }

  function el(tag, text, cls) {
    const e = document.createElement(tag)
    if (text !== undefined && text !== null) e.textContent = String(text)
    if (cls) e.className = cls
    return e
  }

  function show(id, on) { $(id).hidden = !on }

  // The page's own question, in place of the native confirm(): the same markup and classes as the
  // dashboard's confirmDialog (this page loads the same style.css). Resolves true on the OK button only;
  // Cancel, the close button, Escape and a click beside the dialog resolve false. Cancel holds the focus.
  function askConfirm({ title, message, okLabel, danger = false }) {
    return new Promise((resolve) => {
      const overlay = el('div', null, 'modal-overlay active')
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      const modal = el('div', null, 'modal')
      const header = el('div', null, 'modal-header')
      const closeBtn = el('button', '\u00d7', 'modal-close')
      closeBtn.type = 'button'
      header.append(el('h2', title), closeBtn)
      const body = el('div', null, 'modal-body confirm-dialog')
      const actions = el('div', null, 'confirm-dialog-actions')
      const cancelBtn = el('button', t('operator.confirm.cancel'), 'btn-secondary')
      cancelBtn.type = 'button'
      const okBtn = el('button', okLabel, danger ? 'btn-danger' : 'btn-primary')
      okBtn.type = 'button'
      actions.append(cancelBtn, okBtn)
      body.append(el('p', message), actions)
      modal.append(header, body)
      overlay.append(modal)
      const finish = (answer) => {
        document.removeEventListener('keydown', onKey)
        overlay.remove()
        resolve(answer)
      }
      const onKey = (e) => { if (e.key === 'Escape') finish(false) }
      document.addEventListener('keydown', onKey)
      overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false) })
      closeBtn.addEventListener('click', () => finish(false))
      cancelBtn.addEventListener('click', () => finish(false))
      okBtn.addEventListener('click', () => finish(true))
      document.body.append(overlay)
      cancelBtn.focus()
    })
  }

  function msg(id, text, kind) {
    const m = $(id)
    m.textContent = text || ''
    m.className = 'op-msg' + (kind ? ' ' + kind : '')
    m.hidden = !text
  }

  function fmtTime(sec) {
    if (!sec) return '–'
    return new Date(sec * 1000).toLocaleString(document.documentElement.lang === 'en' ? 'en-US' : 'hu-HU')
  }

  function fmtDuration(sinceSec) {
    if (!sinceSec) return '–'
    return fmtSpan(Math.floor(Date.now() / 1000) - sinceSec)
  }

  function fmtSpan(seconds) {
    let s = Math.max(0, Math.floor(seconds))
    const d = Math.floor(s / 86400); s -= d * 86400
    const h = Math.floor(s / 3600); s -= h * 3600
    const m = Math.floor(s / 60)
    if (d && h) return t('operator.duration.dhm', { d, h, m })
    if (d) return t('operator.duration.dm', { d, m })
    if (h) return t('operator.duration.hm', { h, m })
    return t('operator.duration.m', { m })
  }

  function kv(target, pairs) {
    const dl = $(target)
    dl.replaceChildren()
    for (const [k, v] of pairs) {
      dl.append(el('dt', k), el('dd', v === null || v === undefined || v === '' ? '–' : v))
    }
  }

  // --- login --------------------------------------------------------------

  function showLogin(text) {
    show('op-app', false)
    show('op-login', true)
    msg('op-login-msg', text || '', text ? 'err' : '')
  }

  $('op-login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const input = $('op-login-key')
    const r = await api('POST', '/api/operator/login', { key: input.value })
    input.value = ''
    if (r.ok) { await boot(); return }
    if (r.status === 429) showLogin(t('operator.login.throttled'))
    else if (r.status === 403) showLogin(t('operator.login.disabled'))
    else showLogin(t('operator.login.invalid'))
  })

  $('op-logout').addEventListener('click', async () => {
    stopPane()
    await api('POST', '/api/operator/logout')
    showLogin('')
  })

  // --- agents -------------------------------------------------------------

  function stateBadge(a) {
    if (a.runState === 'running') return el('span', t('operator.agents.state.running'), 'op-badge ok')
    if (a.runState === 'unreachable') return el('span', t('operator.agents.state.unreachable'), 'op-badge warn')
    return el('span', t('operator.agents.state.stopped'), 'op-badge off')
  }

  function actionButton(label, onClick, cls) {
    const b = el('button', label, 'op-btn' + (cls ? ' ' + cls : ''))
    b.type = 'button'
    b.addEventListener('click', async () => {
      b.disabled = true
      try { await onClick() } finally { b.disabled = false }
    })
    return b
  }

  async function agentAction(name, path, label) {
    msg('op-agents-msg', label + ': ' + name + '…')
    const r = await api('POST', path)
    if (r.ok) msg('op-agents-msg', t('operator.agents.action_done', { label, name }), 'ok')
    // OPERRESTART409_1018: a refused main restart carries a readable message; the raw code is no help here.
    else if (r.status === 409 && r.data && r.data.error === 'restart-blocked') msg('op-agents-msg', t('operator.agents.restart_blocked'), 'err')
    else msg('op-agents-msg', t('operator.agents.action_failed', { label, name, error: (r.data && r.data.error) || r.status }), 'err')
    setTimeout(refresh, 1500)
  }

  function renderAgents(agents) {
    const body = $('op-agents')
    body.replaceChildren()
    const caps = me.capabilities
    for (const a of agents) {
      const tr = document.createElement('tr')
      const nameCell = el('td', a.displayName || a.name)
      if (a.displayName && a.displayName !== a.name) nameCell.append(el('div', a.name, 'op-muted'))
      const state = document.createElement('td'); state.append(stateBadge(a))
      const reauth = document.createElement('td')
      reauth.append(a.needsReauth ? el('span', t('operator.agents.reauth_needed'), 'op-badge warn') : el('span', t('operator.agents.reauth_ok'), 'op-badge ok'))
      const actions = document.createElement('td')
      const row = el('div', null, 'op-row')
      const enc = encodeURIComponent(a.name)
      if (a.isMain) {
        if (caps.mainAgentRestart && a.running) {
          row.append(actionButton(t('operator.agents.restart'), async () => {
            // The owner route's gate refuses a busy main agent, and an operator cannot force it (OPERRESTART409_1018).
            const confirmed = await askConfirm({
              title: t('operator.confirm.restart_main.title'),
              message: t('operator.confirm.restart_main.message'),
              okLabel: t('operator.agents.restart'),
            })
            if (!confirmed) return
            return agentAction(a.name, `/api/operator/agents/${enc}/restart`, t('operator.agents.restart'))
          }))
        }
      } else if (caps.agentControl) {
        if (a.running) {
          row.append(actionButton(t('operator.agents.restart'), () => agentAction(a.name, `/api/operator/agents/${enc}/restart`, t('operator.agents.restart'))))
          row.append(actionButton(t('operator.agents.stop'), async () => {
            // A stop also takes the agent off the desired run-state: a restart refuses it, only Start runs it.
            const confirmed = await askConfirm({
              title: t('operator.confirm.stop.title'),
              message: t('operator.confirm.stop.message', { name: a.displayName || a.name }),
              okLabel: t('operator.agents.stop'),
              danger: true,
            })
            if (!confirmed) return
            return agentAction(a.name, `/api/operator/agents/${enc}/stop`, t('operator.agents.stop'))
          }, 'danger'))
        } else {
          row.append(actionButton(t('operator.agents.start'), () => agentAction(a.name, `/api/operator/agents/${enc}/start`, t('operator.agents.start'))))
        }
      }
      if (caps.commands && a.running) {
        for (const cmd of me.commands) {
          row.append(actionButton('/' + cmd, () => agentAction(a.name, `/api/operator/agents/${enc}/commands/${encodeURIComponent(cmd)}`, '/' + cmd)))
        }
      }
      if (caps.paneView && a.running) {
        row.append(actionButton(t('operator.agents.pane'), () => { openPane(a.name); return Promise.resolve() }))
      }
      actions.append(row)
      tr.append(
        nameCell,
        state,
        el('td', a.activeModel || a.model || '–'),
        el('td', a.contextTokens === null ? '\u2013' : t('operator.agents.context_tokens', { k: Math.round(a.contextTokens / 1000) })),
        el('td', a.running ? fmtDuration(a.runningSince) : '–'),
        reauth,
        actions,
      )
      body.append(tr)
    }
  }

  // --- pane view (read-only) ---------------------------------------------

  // eslint-disable-next-line no-control-regex
  const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)/g

  function stopPane() {
    if (paneSource) { paneSource.close(); paneSource = null }
    show('op-pane-card', false)
  }

  function openPane(name) {
    stopPane()
    $('op-pane-name').textContent = name
    $('op-pane').textContent = ''
    show('op-pane-card', true)
    paneSource = new EventSource(`/api/operator/agents/${encodeURIComponent(name)}/pane/stream`)
    paneSource.onmessage = (ev) => {
      let d
      try { d = JSON.parse(ev.data) } catch { return }
      const pre = $('op-pane')
      const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8
      pre.textContent = d.running ? String(d.pane || '').replace(ANSI, '') : t('operator.pane.not_running')
      if (atBottom) pre.scrollTop = pre.scrollHeight
    }
    paneSource.onerror = () => { $('op-pane').textContent += '\n' + t('operator.pane.disconnected') }
  }

  $('op-pane-close').addEventListener('click', stopPane)

  // --- status blocks ------------------------------------------------------

  function renderUpdate(u) {
    kv('op-update', [
      [t('operator.update.version'), u.version || u.current],
      [t('operator.update.branch'), u.branch],
      [t('operator.update.behind'), u.behind ? t('operator.update.behind_commits', { n: u.behind }) : t('operator.update.up_to_date')],
      [t('operator.update.last_checked'), fmtTime(u.lastChecked ? Math.floor(u.lastChecked / 1000) : 0)],
      [t('operator.update.check_state'), u.checkFailed ? t('operator.update.check_failed') : t('operator.update.check_ok')],
    ])
    show('op-update-actions', !!me.capabilities.update)
  }

  function quotaLine(w) {
    if (!w) return null
    if (w.resetsAt) return t('operator.quota.used_resets', { pct: Math.round(w.usedPercentage), when: fmtTime(w.resetsAt) })
    return Math.round(w.usedPercentage) + '%'
  }

  function renderQuota(q) {
    kv('op-quota', [
      [t('operator.quota.state'), q.status === 'ok' ? t('operator.quota.fresh') : q.status === 'stale' ? t('operator.quota.stale') : t('operator.quota.no_data')],
      [t('operator.quota.five_hour'), quotaLine(q.fiveHour)],
      [t('operator.quota.weekly'), quotaLine(q.sevenDay)],
      [t('operator.quota.source'), q.source],
    ])
  }

  function renderHost(h) {
    kv('op-host', [
      [t('operator.host.system'), h.platform + ' / ' + h.arch],
      ['CPU', t('operator.host.cpu', { cpus: h.cpus, load: h.loadAvg.join(' / ') })],
      [t('operator.host.memory'), t('operator.host.memory_value', { free: h.freeMemMb, total: h.totalMemMb })],
      [t('operator.host.uptime'), fmtDuration(Math.floor(Date.now() / 1000) - h.uptimeSec)],
    ])
  }

  function renderNetwork(n) {
    kv('op-network', [
      [t('operator.network.bind'), n.bindHost],
      ['LAN IP', n.lanIp],
      [t('operator.network.public_url'), n.publicUrlConfigured ? t('operator.network.public_url_set') : t('operator.network.public_url_none')],
      ['Tailscale', n.tailscale === 'not-measured' ? t('operator.network.not_measured') : n.tailscale],
    ])
  }

  // OPSERVERTEXTEN1208 part 2: a row's value by its code. Each entry returns the line, or null when it cannot write
  // it (an unknown outcome, a missing param): then the row shows the server's text, never a raw code.
  // need(): a key the language files do not know throws, so factText() gives up and the row shows the fixed line.
  function need(key, vars) {
    const s = t(key, vars)
    if (s === key) throw new Error('missing text ' + key)
    return s
  }
  function fmtMs(ms) {
    return new Date(ms).toLocaleString(document.documentElement.lang === 'en' ? 'en-US' : 'hu-HU',
      { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
  }
  function fmtSize(bytes) {
    if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1) + ' GB'
    return Math.round(bytes / 1024 ** 2) + ' MB'
  }
  function fmtTokens(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'm'
    if (n >= 1000) return Math.round(n / 1000) + 'k'
    return String(n)
  }
  const V = 'operator.health.value.'
  const FACT_TEXT = {
    collect_failed: () => need(V + 'collect_failed'),
    // MARVEEN
    version: (p) => p.commit && p.date
      ? need(V + 'version', { version: p.version, commit: p.commit, date: p.date })
      : need(V + 'version_no_commit', { version: p.version }),
    running_for: (p) => need(V + 'running_for', { duration: fmtSpan(p.seconds) }),
    session_missing: () => need(V + 'session_missing'),
    model: (p) => [
      p.measured ? need(V + 'model_measured', { model: p.measured })
        : p.measured_other ? need(V + 'model_measured_other') : need(V + 'model_unmeasured'),
      need(V + 'model_configured', { model: p.configured, source: need(V + 'model_source.' + p.source) }),
      ...(p.differs ? [need(V + 'model_differs')] : []),
    ].join(' · '),
    fallback: (p) => need(V + (p.enabled ? 'on' : 'off')) + ' · ' +
      [p.chain.join(' -> '), ...(p.hidden ? [need(V + 'fallback_hidden', { n: p.hidden })] : [])].filter(Boolean).join(' '),
    auth: (p) => need(V + 'auth.' + p.mode),
    context: (p) => (p.tokens === null ? need(V + 'context_unmeasured') : fmtTokens(p.tokens)) + ' · ' +
      (p.gate ? need(V + 'context_gate', { threshold: fmtTokens(p.threshold) }) : need(V + 'context_gate_off')),
    cache: (p) => need(V + 'cache', { percent: p.percent }),
    cache_no_transcript: () => need(V + 'cache_no_transcript'),
    cache_no_usage: () => need(V + 'cache_no_usage'),
    // KERET
    quota: (p) => p.resets_at === null
      ? need(V + 'quota', { percent: p.percent })
      : need(V + 'quota_resets', { percent: p.percent, at: fmtMs(p.resets_at) }),
    quota_window_missing: () => need(V + 'quota_window_missing'),
    quota_window_expired: () => need(V + 'quota_window_expired'),
    quota_missing: (p) => need(V + 'quota_missing.' + p.reason),
    quota_stale: (p) => need(V + 'quota_stale', { age: fmtSpan(p.age_s) }),
    plan_unknown: () => need(V + 'plan_unknown'),
    // ÜTEMEZŐ: every bucket name must have its text, or the whole line gives up (no raw name on the page)
    runs_empty: () => need(V + 'runs_empty'),
    runs: (p) => [
      need(V + 'runs_done', { n: p.done }),
      ...p.other.map((name, i) => need(V + 'runs_bucket.' + name, { n: p.other_n[i] })),
      need(V + 'runs_lost', { n: p.lost }),
    ].join(' · '),
    // CSATORNA
    traffic: (p) => need(V + 'traffic', {
      in: p.last_in === null ? need(V + 'none') : fmtMs(p.last_in),
      out: p.last_out === null ? need(V + 'none') : fmtMs(p.last_out),
    }),
    patch_no_state: () => need(V + 'patch_no_state'),
    patch_no_root: () => need(V + 'patch_no_root'),
    patch_no_plugin: () => need(V + 'patch_no_plugin'),
    patch_ok: (p) => need(V + 'patch_ok', { versions: p.versions.join(', ') }),
    patch_missing: (p) => p.patches.map((name) =>
      need(V + 'patch_missing', { patch: need(V + 'patch_name.' + name), effect: need(V + 'patch_effect.' + name) })).join('; '),
    error_log_none: () => need(V + 'error_log_none'),
    error_log_quiet: () => need(V + 'error_log_quiet'),
    error_log_new: (p) => need(V + 'error_log_new', { at: fmtMs(p.at) }),
    // RENDSZER
    claude_version: (p) => need(V + 'claude_version', { version: p.version }),
    storage: (p) => need(V + 'storage', {
      db: p.db_mb === null ? need(V + 'storage_db_unmeasured') : need(V + 'storage_mb', { mb: p.db_mb }),
      store: p.store_bytes === null ? need(V + 'storage_store_unmeasured') : fmtSize(p.store_bytes),
      free: fmtSize(p.free_bytes),
    }),
  }
  function factText(fact) {
    if (!fact || typeof fact.code !== 'string' || !Object.hasOwn(FACT_TEXT, fact.code)) return null
    try {
      const s = FACT_TEXT[fact.code](fact.params || {})
      return typeof s === 'string' && s !== '' ? s : null
    } catch { return null }
  }

  function renderHealth(health) {
    const root = $('op-health')
    root.replaceChildren()
    if (!Array.isArray(health)) {
      const text = (health && health.error) || t('operator.health.unknown_error')
      const reason = health && health.code ? tOr('operator.health.code.' + health.code, t('operator.health.unknown_error')) : text
      root.append(el('p', t('operator.health.unmeasurable', { error: reason }), 'op-msg err'))
      return
    }
    for (const block of health) {
      root.append(el('h3', block.key ? tOr('operator.health.block.' + block.key, block.title) : block.title, 'op-muted'))
      const dl = document.createElement('dl')
      dl.className = 'op-kv'
      for (const r of block.rows) {
        const label = r.key ? tOr('operator.health.row.' + r.key, r.label) : r.label
        // Part 2 (Dani 92470): the server sends no value sentence; a row without a fact the page can write gets the
        // page's own line. A server from before part 2 still sends value/error, shown as before.
        const shown = factText(r.fact) ?? (r.error ? t('operator.health.row_error', { error: r.error }) : (typeof r.value === 'string' ? r.value : t('operator.health.value_hidden')))
        dl.append(el('dt', label), el('dd', shown))
      }
      root.append(dl)
    }
  }

  // --- vault (write-only) -------------------------------------------------

  async function loadVault() {
    const r = await api('GET', '/api/operator/vault')
    const body = $('op-vault')
    body.replaceChildren()
    if (!r.ok) { msg('op-vault-msg', t('operator.vault.load_failed'), 'err'); return }
    for (const s of r.data.secrets) {
      const tr = document.createElement('tr')
      tr.append(el('td', s.id), el('td', s.label), el('td', s.updatedAt || s.createdAt))
      if (me.capabilities.vaultOverwrite) {
        tr.style.cursor = 'pointer'
        tr.title = t('operator.vault.click_to_overwrite')
        tr.addEventListener('click', () => { $('op-vault-id').value = s.id; $('op-vault-value').focus() })
      }
      body.append(tr)
    }
  }

  $('op-vault-form').addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const id = $('op-vault-id').value.trim()
    const valueInput = $('op-vault-value')
    const label = $('op-vault-label').value.trim()
    const body = { value: valueInput.value }
    if (label) body.label = label
    const r = await api('PUT', '/api/operator/vault/' + encodeURIComponent(id), body)
    valueInput.value = ''
    if (r.status === 403 && r.data && r.data.capability === 'vaultOverwrite') {
      msg('op-vault-msg', t('operator.vault.overwrite_denied'), 'err')
      return
    }
    if (r.ok) {
      msg('op-vault-msg', r.data.created ? t('operator.vault.created', { id }) : t('operator.vault.overwritten', { id }), 'ok')
      loadVault()
    } else {
      msg('op-vault-msg', t('operator.vault.save_failed', { error: (r.data && r.data.error) || r.status }), 'err')
    }
  })

  // --- updates ------------------------------------------------------------

  $('op-update-check').addEventListener('click', async () => {
    msg('op-update-msg', t('operator.update.checking'))
    const r = await api('POST', '/api/operator/updates/check')
    if (r.ok) { renderUpdate(r.data); msg('op-update-msg', r.data.behind ? t('operator.update.available') : t('operator.update.current'), 'ok') }
    else msg('op-update-msg', t('operator.update.check_error'), 'err')
  })

  $('op-update-apply').addEventListener('click', async () => {
    // update.sh restarts the dashboard and the channels; the operator session lives in memory only.
    const confirmed = await askConfirm({
      title: t('operator.confirm.update.title'),
      message: t('operator.confirm.update.message'),
      okLabel: t('operator.confirm.update.ok'),
    })
    if (!confirmed) return
    msg('op-update-msg', t('operator.update.apply_started'))
    const r = await api('POST', '/api/operator/updates/apply')
    if (r.ok) msg('op-update-msg', t('operator.update.apply_running'), 'ok')
    else msg('op-update-msg', t('operator.update.apply_failed', { error: (r.data && r.data.error) || r.status }), 'err')
  })

  // --- boot ---------------------------------------------------------------

  async function refresh() {
    const r = await api('GET', '/api/operator/status')
    if (r.status === 401 || r.status === 403) { showLogin(''); return }
    if (!r.ok) { msg('op-fatal', t('operator.status_failed', { status: r.status }), 'err'); return }
    msg('op-fatal', '')
    renderAgents(r.data.agents)
    renderUpdate(r.data.update)
    renderQuota(r.data.quota)
    renderHost(r.data.host)
    renderNetwork(r.data.network)
    renderHealth(r.data.health)
  }

  $('op-refresh').addEventListener('click', refresh)

  async function boot() {
    const r = await api('GET', '/api/operator/me')
    if (!r.ok) { showLogin(''); return }
    me = r.data
    show('op-login', false)
    show('op-app', true)
    $('op-who').textContent = me.expires_at ? t('operator.who_expires', { device: String(me.device), when: fmtTime(me.expires_at) }) : String(me.device)
    show('op-vault-card', !!me.capabilities.vaultWrite)
    await refresh()
    if (me.capabilities.vaultWrite) await loadVault()
  }

  applyI18n()
  boot()
  setInterval(() => { if (me && !$('op-app').hidden) refresh() }, 30000)
})()
