// The colleague board page (docs/board-access.md, "Colleague login").
// Talks to /api/colleague/* and /api/board/* only, and relies on the HttpOnly
// colleague cookie the login sets; nothing is kept in browser storage except the
// dashboard's language choice (marveen.lang), read, never written, and this
// page's view choice (marveen.colleague.view: 'columns' or 'list') and order
// (marveen.colleague.sort: 'manual' or 'priority_due'), per-browser
// conveniences. Every value from the server goes in through textContent.
(function () {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const PRIORITIES = ['low', 'normal', 'high', 'urgent']
  let me = null
  let openCard = null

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
  function applyI18n() {
    for (const e of document.querySelectorAll('[data-i18n]')) e.textContent = t(e.dataset.i18n)
    for (const e of document.querySelectorAll('[data-i18n-placeholder]')) e.placeholder = t(e.dataset.i18nPlaceholder)
    for (const e of document.querySelectorAll('[data-i18n-aria]')) e.setAttribute('aria-label', t(e.dataset.i18nAria))
    for (const e of document.querySelectorAll('[data-i18n-title]')) e.title = t(e.dataset.i18nTitle)
  }
  const statusLabel = (s) => t(`kanban.status.${s}`)
  const priorityLabel = (p) => t(`kanban.priority.${p}`)

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' }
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

  function msg(id, text, kind) {
    const e = $(id)
    e.textContent = text || ''
    e.className = `cb-msg${kind ? ` ${kind}` : ''}`
    e.hidden = !text
  }

  function showLogin(text) {
    me = null
    $('cb-app').hidden = true
    $('cb-login').hidden = false
    msg('cb-login-msg', text || '', 'err')
    $('cb-login-user').focus()
  }

  /** A 401/403 from an API call means the session is gone (expired, disabled, reset): back to the login. */
  function sessionLost(r) {
    if (r.status === 401 || r.status === 403) { showLogin(t('colleague.err.session')); return true }
    return false
  }

  function dueText(due) {
    if (typeof due !== 'number') return ''
    // A date-only due date is UTC midnight (board.ts cardDueDay); show that calendar day.
    return new Date(due * 1000).toISOString().slice(0, 10)
  }

  // --- Ordering, project badge, due urgency: pure helpers (they read only their arguments) ---

  // Priority first, then the nearest due date (a card without one after those with one), then the manual
  // sort_order, so a drag still decides inside one priority + due bucket. The owner's kanban sorts the same way
  // (web/app.js kanbanPriorityDueCompare).
  const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 }
  function priorityDueCompare(a, b) {
    const rank = (c) => (PRIORITY_RANK[c.priority] ?? PRIORITY_RANK.normal)
    const byPriority = rank(a) - rank(b)
    if (byPriority) return byPriority
    const due = (c) => (typeof c.due_date === 'number' && Number.isFinite(c.due_date) && c.due_date > 0 ? c.due_date : null)
    const da = due(a), db = due(b)
    if (da !== null && db === null) return -1
    if (da === null && db !== null) return 1
    if (da !== null && db !== null && da !== db) return da - db
    return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  }
  function manualCompare(a, b) {
    return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  }

  // Where a drop puts the dragged card. column: the cards of the target column in their shown order (the ones a
  // filter hides too), without the dragged card; at: the index it is dropped at. Returns { sort_order, shifts }.
  // In 'manual' every card counts. In 'priority_due' only a neighbour of the dragged card's own priority + due
  // bucket counts: a foreign card's sort_order says nothing about this bucket, and a drop cannot lift a card over
  // priority or due date. Without a usable neighbour the card keeps its own sort_order.
  // Between two cards with the SAME sort_order there is no value to take, so the cards of that run on the shorter
  // side of the drop point move apart: shifts lists their new values ([] in every other case). They stay strictly
  // between the run and the next different value, so no card outside the run changes place.
  function dropPlan(mode, dragged, column, at) {
    const bucket = (c) => ({ priority: c.priority, due_date: c.due_date, sort_order: 0 })
    const usable = (c) => !!c && (mode === 'manual' || priorityDueCompare(bucket(c), bucket(dragged)) === 0)
    const so = (c) => Number(c.sort_order) || 0
    const prev = column[at - 1], next = column[at]
    if (!usable(prev) && !usable(next)) return { sort_order: so(dragged), shifts: [] }
    if (!usable(next)) return { sort_order: so(prev) + 1, shifts: [] }
    if (!usable(prev)) return { sort_order: so(next) - 1, shifts: [] }
    const p = so(prev), n = so(next)
    const mid = (p + n) / 2
    if (mid > p && mid < n) return { sort_order: mid, shifts: [] }
    let from = at, to = at
    while (usable(column[from - 1]) && so(column[from - 1]) === p) from--
    while (usable(column[to]) && so(column[to]) === n) to++
    const left = at - from <= to - at
    const run = left ? column.slice(from, at) : column.slice(at, to)
    const beyond = left ? column[from - 1] : column[to]
    const size = run.length + 1
    // The free interval next to the run: up to the next different value, or one per card at the end of the column.
    const lo = left ? (usable(beyond) ? so(beyond) : p - size - 1) : n
    const hi = left ? p : (usable(beyond) ? so(beyond) : n + size + 1)
    const value = (i) => lo + ((hi - lo) * (i + 1)) / (size + 1)
    return {
      sort_order: value(left ? size - 1 : 0),
      shifts: run.map((c, i) => ({ id: c.id, sort_order: value(left ? i : i + 1) })),
    }
  }

  // True when, under 'priority_due', the drop point is outside the dragged card's own priority + due group (below
  // a card that sorts after the group or above one that sorts before it): the card will not stay there.
  function dropLeavesBucket(mode, dragged, prev, next) {
    if (mode !== 'priority_due') return false
    const bucket = (c) => ({ priority: c.priority, due_date: c.due_date, sort_order: 0 })
    if (prev && prev.id !== dragged.id && priorityDueCompare(bucket(prev), bucket(dragged)) > 0) return true
    if (next && next.id !== dragged.id && priorityDueCompare(bucket(dragged), bucket(next)) > 0) return true
    return false
  }

  // The pieces of a text as plain strings and links: only http(s) URLs become links, and the punctuation that
  // usually closes a sentence after a URL stays text. Returns [{ text }] and [{ url }] in order.
  function linkParts(text) {
    const out = []
    if (typeof text !== 'string' || !text) return out
    const re = /https?:\/\/[^\s<>"']+/gi
    let last = 0
    let m
    while ((m = re.exec(text)) !== null) {
      let url = m[0]
      while (/[.,;:!?)\]]$/.test(url)) url = url.slice(0, -1)
      if (m.index > last) out.push({ text: text.slice(last, m.index) })
      out.push({ url })
      last = m.index + url.length
      re.lastIndex = last
    }
    if (last < text.length) out.push({ text: text.slice(last) })
    return out
  }

  // The first Google Drive or Docs link in a text, or null: the card shows it as a one-tap button.
  function driveLink(text) {
    for (const part of linkParts(text)) {
      if (!part.url) continue
      try {
        const host = new URL(part.url).hostname.toLowerCase()
        if (host === 'drive.google.com' || host === 'docs.google.com') return part.url
      } catch { /* not a URL after all */ }
    }
    return null
  }

  // A label colour from the server is used only when it reads as a CSS hex colour; anything else stays neutral.
  function labelColor(color) {
    return typeof color === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color.trim()) ? color.trim() : null
  }

  // The filter: when ('all', 'today' = the day view, 'week' = this Monday to Sunday), project, label and person
  // ('' = any). An open card due on or before the end of the window is shown (so an overdue one is never hidden
  // by the day or week view); a done card only when its due day falls inside the window. "Today" is the viewer's
  // local calendar day; the due day is the UTC day dueText shows.
  function cardMatches(c, f, nowMs) {
    if (f.project && (typeof c.project !== 'string' || c.project.trim() !== f.project)) return false
    if (f.label && !(Array.isArray(c.labels) && c.labels.some((l) => l && l.id === f.label))) return false
    if (f.person && c.assignee_name !== f.person) return false
    if (f.when !== 'today' && f.when !== 'week') return true
    const due = c.due_date
    if (typeof due !== 'number' || !Number.isFinite(due) || due <= 0) return false
    const now = new Date(nowMs)
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    const day = Date.parse(new Date(due * 1000).toISOString().slice(0, 10))
    let start = today
    let end = today
    if (f.when === 'week') {
      const fromMonday = (new Date(today).getUTCDay() + 6) % 7
      start = today - fromMonday * 86400000
      end = start + 6 * 86400000
    }
    if (c.status === 'done') return day >= start && day <= end
    return day <= end
  }

  // The people the cards belong to, by name. Fewer than two: there is nothing to tell apart, so the page shows
  // neither the person filter nor the name on the card.
  function cardPeople(cards) {
    const names = [...new Set(cards.map((c) => c.assignee_name).filter((n) => typeof n === 'string' && n))]
    return names.length > 1 ? names.sort((a, b) => a.localeCompare(b)) : []
  }

  // A project that looks like an offer or project number (letters, then a digit: ELSYS2026/P-281, PAB2026/A-12)
  // gets a colour picked by its leading letters, so every number of one company shares a colour without the page
  // knowing any company. A plain category (no digit) stays neutral. Returns 0..5, or -1 for neutral.
  const PROJECT_HUES = 6
  function projectHue(project) {
    if (typeof project !== 'string') return -1
    const m = project.trim().match(/^(\p{L}+)\d/u)
    if (!m) return -1
    let h = 0
    for (const ch of m[1].toUpperCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0
    return h % PROJECT_HUES
  }

  // 'overdue' (the due day is before today and the card is not done), 'soon' (today or tomorrow), 'normal',
  // or null without a due date. "Today" is the viewer's local calendar day; the due day is the UTC day dueText shows.
  function dueState(due, status, nowMs) {
    if (typeof due !== 'number' || !Number.isFinite(due) || due <= 0) return null
    if (status === 'done') return 'normal'
    const now = new Date(nowMs)
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    const days = (Date.parse(new Date(due * 1000).toISOString().slice(0, 10)) - today) / 86400000
    if (days < 0) return 'overdue'
    if (days <= 1) return 'soon'
    return 'normal'
  }

  async function start() {
    applyI18n()
    const sel = $('cb-new-priority')
    for (const p of PRIORITIES) {
      const o = el('option', priorityLabel(p))
      o.value = p
      if (p === 'normal') o.selected = true
      sel.append(o)
    }
    const r = await api('GET', '/api/colleague/me')
    if (!r.ok || !r.data) { showLogin(''); return }
    enter(r.data)
  }

  function enter(data) {
    me = data
    $('cb-login').hidden = true
    $('cb-app').hidden = false
    $('cb-new-project').required = $('cb-new-due').required = data.require_project_due === true
    $('cb-who').textContent = t('colleague.who', { name: (data.person && data.person.name) || data.username })
    if (!data.board_available) msg('cb-fatal', t('colleague.login.unavailable'), 'err')
    else { msg('cb-fatal', ''); load() }
    // Vault keys for the person's own agent (write-only; the server never sends a value back).
    $('cb-vault').hidden = !data.vault_agent
    if (data.vault_agent) {
      // Off until the agent reads with its own token: say so instead of promising a confinement that does not hold.
      const on = !!data.vault_enabled
      $('cb-vault-intro').textContent = on ? t('colleague.vault.intro', { agent: data.vault_agent }) : t('colleague.vault.disabled')
      $('cb-vault-form').hidden = !on
      $('cb-vault-mine').hidden = !on
      $('cb-vault-list').hidden = !on
      if (on) loadVault()
    }
  }

  function fmtTime(iso) {
    const d = new Date(iso)
    return isNaN(d.getTime()) ? '' : d.toLocaleString(document.documentElement.lang === 'en' ? 'en-US' : 'hu-HU', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  }

  async function loadVault() {
    const list = $('cb-vault-list')
    const r = await api('GET', '/api/colleague/vault')
    list.textContent = ''
    if (!r.ok || !r.data) { msg('cb-vault-msg', t('colleague.err.generic', { code: r.status }), 'err'); return }
    const keys = r.data.keys || []
    if (!keys.length) { list.append(el('li', t('colleague.vault.none'))); return }
    for (const k of keys) {
      const li = el('li', '')
      const name = el('strong', k.name)
      const meta = el('span', ' ' + t('colleague.vault.meta', { agent: k.agent, when: fmtTime(k.updatedAt), length: k.length }))
      meta.className = 'cb-muted'
      li.append(name, meta)
      list.append(li)
    }
  }

  $('cb-vault-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    msg('cb-vault-msg', '')
    const name = $('cb-vault-name').value.trim()
    const value = $('cb-vault-value').value
    const r = await api('POST', '/api/colleague/vault', { name, value })
    $('cb-vault-value').value = ''          // the value leaves the page right after the request
    if (!r.ok) {
      const code = r.data && r.data.code
      msg('cb-vault-msg', code ? t('colleague.vault.err.' + code) : t('colleague.err.generic', { code: r.status }), 'err')
      return
    }
    $('cb-vault-name').value = ''
    msg('cb-vault-msg', t(r.data.created ? 'colleague.vault.saved_new' : 'colleague.vault.saved_replaced', { name: r.data.key.name, agent: r.data.key.agent }), 'ok')
    loadVault()
  })

  async function load() {
    const r = await api('GET', '/api/board/cards')
    if (sessionLost(r)) return
    if (!r.ok || !r.data) { msg('cb-fatal', t('colleague.err.generic', { code: r.status }), 'err'); return }
    sharedLabels = Array.isArray(r.data.labels) ? r.data.labels : []
    render(r.data.cards || [])
  }

  // The labels the owner shares with this person (board-access.json): the only ones shown and the only ones
  // the person may put on or take off. The page never creates or recolours a label.
  let sharedLabels = []

  // A text with its links clickable: every piece goes in as a text node or an <a> with the URL as both
  // href and text, so nothing from the server is parsed as HTML.
  function linkified(tag, text, cls) {
    const e = el(tag, null, cls)
    for (const part of linkParts(text)) {
      if (part.text !== undefined) { e.append(document.createTextNode(part.text)); continue }
      const a = el('a', part.url)
      a.href = part.url
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      e.append(a)
    }
    return e
  }

  function labelPill(l) {
    const pill = el('span', l.name, 'cb-label')
    const color = labelColor(l.color)
    if (color) pill.style.borderColor = color
    return pill
  }

  // The card being dragged: its record and its status select, so a drop goes through the same move() as the select.
  let dragged = null

  // The view: 'columns' (the kanban, with drag) or 'list' (one section per status that has cards, select only).
  // An unreadable or unknown stored value is the column view.
  const VIEW_KEY = 'marveen.colleague.view'
  let view = 'columns'
  try { if (localStorage.getItem(VIEW_KEY) === 'list') view = 'list' } catch { /* storage blocked */ }
  let lastCards = []

  // The order inside a column: 'manual' (the default: the order the cards were dragged into, so an update does not
  // re-sort a board, as on the owner's kanban) or 'priority_due' (priority, then due date, then the manual order).
  // An unreadable or unknown stored value is the default.
  const SORT_KEY = 'marveen.colleague.sort'
  let sortMode = 'manual'
  try { if (localStorage.getItem(SORT_KEY) === 'priority_due') sortMode = 'priority_due' } catch { /* storage blocked */ }

  function setSort(v) {
    sortMode = v === 'priority_due' ? 'priority_due' : 'manual'
    try { localStorage.setItem(SORT_KEY, sortMode) } catch { /* storage blocked: the choice lasts for this page only */ }
    render(lastCards)
  }

  // The filter (cardMatches), kept per browser. An unreadable stored value is no filter; a choice that
  // is no longer on the board falls back to any when the choices are filled.
  const FILTER_KEY = 'marveen.colleague.filter'
  let filter = { when: 'all', project: '', label: '', person: '' }
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_KEY) || 'null')
    if (saved && typeof saved === 'object') {
      filter = {
        when: saved.when === 'today' || saved.when === 'week' ? saved.when : 'all',
        project: typeof saved.project === 'string' ? saved.project : '',
        label: typeof saved.label === 'string' ? saved.label : '',
        person: typeof saved.person === 'string' ? saved.person : '',
      }
    }
  } catch { /* storage blocked or unreadable */ }

  function setFilter(part) {
    filter = { ...filter, ...part }
    try { localStorage.setItem(FILTER_KEY, JSON.stringify(filter)) } catch { /* storage blocked: lasts for this page only */ }
    render(lastCards)
  }

  function fillFilterChoices(cards) {
    $('cb-f-when').value = filter.when
    const projects = [...new Set(cards.map((c) => (typeof c.project === 'string' ? c.project.trim() : '')).filter(Boolean))]
    projects.sort((a, b) => a.localeCompare(b))
    if (filter.project && !projects.includes(filter.project)) filter.project = ''
    const ps = $('cb-f-project')
    const anyP = el('option', t('colleague.filter.project_all'))
    anyP.value = ''
    ps.replaceChildren(anyP, ...projects.map((p) => { const o = el('option', p); o.value = p; return o }))
    ps.value = filter.project
    const ls = $('cb-f-label')
    if (filter.label && !sharedLabels.some((l) => l.id === filter.label)) filter.label = ''
    ls.hidden = sharedLabels.length === 0
    const anyL = el('option', t('colleague.filter.label_all'))
    anyL.value = ''
    ls.replaceChildren(anyL, ...sharedLabels.map((l) => { const o = el('option', l.name); o.value = l.id; return o }))
    ls.value = filter.label
    const people = cardPeople(cards)
    if (filter.person && !people.includes(filter.person)) filter.person = ''
    const pe = $('cb-f-person')
    pe.hidden = people.length === 0
    const anyone = el('option', t('colleague.filter.person_all'))
    anyone.value = ''
    pe.replaceChildren(anyone, ...people.map((n) => { const o = el('option', n); o.value = n; return o }))
    pe.value = filter.person
  }

  function sortedIn(cards, status) {
    return cards.filter((c) => c.status === status).sort(sortMode === 'priority_due' ? priorityDueCompare : manualCompare)
  }

  // The new-task form offers the projects already on the person's cards, so the same number is typed the same way.
  function fillProjectChoices(cards) {
    const list = $('cb-new-projects')
    const seen = [...new Set(cards.map((c) => (typeof c.project === 'string' ? c.project.trim() : '')).filter(Boolean))]
    seen.sort((a, b) => a.localeCompare(b))
    list.replaceChildren(...seen.map((p) => { const o = el('option'); o.value = p; return o }))
  }

  function setView(v) {
    view = v === 'list' ? 'list' : 'columns'
    try { localStorage.setItem(VIEW_KEY, view) } catch { /* storage blocked: the choice lasts for this page only */ }
    render(lastCards)
  }

  function render(cards) {
    lastCards = cards
    $('cb-view-columns').setAttribute('aria-pressed', String(view === 'columns'))
    $('cb-view-list').setAttribute('aria-pressed', String(view === 'list'))
    $('cb-sort').value = sortMode
    fillProjectChoices(cards)
    fillFilterChoices(cards)
    const now = Date.now()
    const shown = cards.filter((c) => cardMatches(c, filter, now))
    const filtered = shown.length !== cards.length
    $('cb-f-count').textContent = filtered ? t('colleague.filter.count', { shown: shown.length, total: cards.length }) : ''
    const root = $('cb-groups')
    root.replaceChildren()
    root.classList.toggle('cb-list', view === 'list')
    const statuses = (me && me.statuses) || ['planned', 'in_progress', 'testing', 'waiting', 'done']
    const empty = $('cb-empty')
    empty.textContent = t(cards.length && filtered ? 'colleague.filter.none' : 'colleague.empty')
    empty.hidden = shown.length > 0
    if (view === 'list') renderList(root, shown, statuses)
    else renderColumns(root, shown, statuses)
  }

  /** The list view: a section per status that has cards; moving is the select's job, there is no drag. */
  function renderList(root, cards, statuses) {
    for (const s of statuses) {
      const list = sortedIn(cards, s)
      if (list.length === 0) continue
      const sec = el('section', null, 'cb-card cb-group')
      const h = el('h2', statusLabel(s))
      h.append(el('span', String(list.length), 'cb-count'))
      sec.append(h)
      for (const c of list) sec.append(renderCard(c, statuses, false))
      root.append(sec)
    }
  }

  /** One column per status, side by side, the empty ones too: an empty column is still a drop target. */
  function renderColumns(root, cards, statuses) {
    for (const s of statuses) {
      const list = sortedIn(cards, s)
      const col = el('section', null, 'cb-col')
      const head = el('div', null, 'cb-col-head')
      head.append(el('h2', statusLabel(s)), el('span', String(list.length), 'cb-count'))
      const body = el('div', null, 'cb-col-body')
      body.dataset.status = s
      wireDrop(body, s)
      for (const c of list) body.append(renderCard(c, statuses, true))
      col.append(head, body)
      root.append(col)
    }
  }

  /**
   * The card a drop at height y lands before (the first card whose middle is below y), or null for the end of the
   * column. The dragged card itself is skipped.
   */
  function dropBefore(body, y) {
    for (const box of body.querySelectorAll('.cb-task:not(.dragging)')) {
      const r = box.getBoundingClientRect()
      if (y < r.top + r.height / 2) return box
    }
    return null
  }

  /**
   * A column body accepts a dragged card: from another column it is a status move, inside its own column a reorder.
   * Both go through the select's move(), with the sort_order of the drop point.
   */
  function wireDrop(body, status) {
    body.addEventListener('dragover', (e) => {
      if (!dragged) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      body.classList.add('drag-over')
    })
    body.addEventListener('dragleave', (e) => {
      if (!body.contains(e.relatedTarget)) body.classList.remove('drag-over')
    })
    body.addEventListener('drop', (e) => {
      e.preventDefault()
      body.classList.remove('drag-over')
      const d = dragged
      dragged = null
      if (!d) return
      const nextBox = dropBefore(body, e.clientY)
      // Dropped back where it was: nothing to send.
      if (d.card.status === status && d.box.nextElementSibling === nextBox) return
      const boxes = [...body.querySelectorAll('.cb-task:not(.dragging)')]
      const prevBox = nextBox ? boxes[boxes.indexOf(nextBox) - 1] || null : boxes[boxes.length - 1] || null
      // The whole column, with the cards a filter hides: right before the next shown card, or right after the last.
      const column = sortedIn(lastCards, status).filter((c) => c.id !== d.card.id)
      const indexOf = (box) => column.findIndex((c) => c.id === box.dataset.id)
      const at = nextBox ? indexOf(nextBox) : prevBox ? indexOf(prevBox) + 1 : column.length
      const prev = column[at - 1] || null, next = column[at] || null
      const { sort_order: so, shifts } = dropPlan(sortMode, d.card, column, at)
      // Under 'priority_due' a card cannot be dropped above a more urgent group or below a less urgent one: it goes
      // back to its own group. Say so, so the jump back does not look like a failed drag.
      const jumpsBack = dropLeavesBucket(sortMode, d.card, prev, next)
      if (jumpsBack) msg('cb-fatal', t('colleague.sort.jump_back'), 'ok')
      if (d.card.status === status && !shifts.length && so === Number(d.card.sort_order)) return
      d.sel.value = status
      move(d.card, status, d.sel, { sort_order: so, shifts }, jumpsBack ? t('colleague.sort.jump_back') : '')
    })
  }

  function renderCard(c, statuses, canDrag) {
    const box = el('div', null, 'cb-task')
    box.dataset.id = c.id
    // The project (offer or project number, or a category) first, so the card says what it belongs to at a glance.
    if (typeof c.project === 'string' && c.project.trim()) {
      const hue = projectHue(c.project)
      const badge = el('span', c.project.trim(), `cb-proj${hue >= 0 ? ` cb-proj-${hue}` : ''}`)
      badge.title = t('colleague.card.project')
      box.append(badge)
    }
    box.append(el('span', c.title, 'cb-task-title'))
    const labels = Array.isArray(c.labels) ? c.labels : []
    if (labels.length) {
      const row = el('div', null, 'cb-row cb-labels')
      for (const l of labels) row.append(labelPill(l))
      box.append(row)
    }
    const meta = el('div', null, 'cb-row cb-task-meta')
    if (c.assignee_name && !$('cb-f-person').hidden) {
      const who = el('span', c.assignee_name, 'cb-who')
      who.title = t('colleague.card.assignee')
      meta.append(who)
    }
    if (c.priority && c.priority !== 'normal') meta.append(el('span', priorityLabel(c.priority), `cb-badge ${c.priority}`))
    const due = dueText(c.due_date)
    if (due) {
      const state = dueState(c.due_date, c.status, Date.now())
      const key = state === 'overdue' ? 'colleague.card.overdue' : 'colleague.card.due'
      meta.append(el('span', t(key, { date: due }), `cb-due${state === 'overdue' || state === 'soon' ? ` ${state}` : ''}`))
    } else if (c.status !== 'done') {
      meta.append(el('span', t('colleague.card.no_due'), 'cb-due none'))
    }
    const drive = driveLink(c.description)
    if (drive) {
      const a = el('a', t('colleague.card.drive'), 'cb-drive')
      a.href = drive
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      meta.append(a)
    }
    if (meta.childElementCount) box.append(meta)
    const top = el('div', null, 'cb-row cb-task-actions')
    const sel = el('select', null, 'cb-input')
    sel.setAttribute('aria-label', t('colleague.card.move'))
    for (const s of statuses) {
      const o = el('option', statusLabel(s))
      o.value = s
      if (s === c.status) o.selected = true
      sel.append(o)
    }
    sel.addEventListener('change', () => move(c, sel.value, sel))
    const detailBtn = el('button', t(openCard === c.id ? 'colleague.card.close' : 'colleague.card.open'), 'cb-btn')
    detailBtn.type = 'button'
    top.append(sel, detailBtn)
    box.append(top)
    const detail = el('div', null, 'cb-detail')
    detail.hidden = true
    box.append(detail)
    detailBtn.addEventListener('click', () => {
      if (!detail.hidden) { detail.hidden = true; openCard = null; detailBtn.textContent = t('colleague.card.open'); return }
      openCard = c.id
      detailBtn.textContent = t('colleague.card.close')
      showDetail(c.id, detail)
    })
    if (openCard === c.id) showDetail(c.id, detail)
    if (canDrag) wireDrag(box, c, sel)
    return box
  }

  function wireDrag(box, c, sel) {
    // Drag by the card itself, but not from its controls: a draggable ancestor stops a select from opening and
    // text from being selected in the comment box in some browsers, so dragging is off while the pointer is on one.
    box.draggable = true
    box.addEventListener('pointerdown', (e) => {
      box.draggable = !(e.target instanceof Element && e.target.closest('select, input, textarea, button, a, .cb-detail'))
    })
    box.addEventListener('dragstart', (e) => {
      dragged = { card: c, sel, box }
      e.dataTransfer.effectAllowed = 'move'
      try { e.dataTransfer.setData('text/plain', c.id) } catch { /* some browsers refuse; the drag still works */ }
      box.classList.add('dragging')
    })
    box.addEventListener('dragend', () => {
      box.classList.remove('dragging')
      box.draggable = true
      dragged = null
      for (const b of document.querySelectorAll('.cb-col-body.drag-over')) b.classList.remove('drag-over')
    })
  }

  async function showDetail(id, detail) {
    detail.hidden = false
    detail.replaceChildren(el('p', t('common.loading'), 'cb-muted'))
    const r = await api('GET', `/api/board/cards/${encodeURIComponent(id)}`)
    if (sessionLost(r)) return
    if (!r.ok || !r.data) { detail.replaceChildren(el('p', t('colleague.err.generic', { code: r.status }), 'cb-msg err')); return }
    const card = r.data
    detail.replaceChildren()
    if (card.description) detail.append(linkified('p', card.description, 'cb-desc'))
    if (sharedLabels.length) {
      detail.append(el('strong', t('colleague.card.labels')))
      const on = new Set((Array.isArray(card.labels) ? card.labels : []).map((l) => l.id))
      const row = el('div', null, 'cb-row cb-labels')
      const lout = el('p', null, 'cb-msg err')
      lout.hidden = true
      for (const l of sharedLabels) {
        const b = el('button', null, 'cb-label-toggle')
        b.type = 'button'
        b.setAttribute('aria-pressed', String(on.has(l.id)))
        b.append(labelPill(l))
        b.addEventListener('click', async () => {
          b.disabled = true
          const path = `/api/board/cards/${encodeURIComponent(id)}/labels`
          const res = on.has(l.id)
            ? await api('DELETE', `${path}/${encodeURIComponent(l.id)}`)
            : await api('POST', path, { label_id: l.id })
          b.disabled = false
          if (sessionLost(res)) return
          if (!res.ok) { lout.textContent = t('colleague.err.generic', { code: res.status }); lout.hidden = false; return }
          // The list carries the labels too: reload it, and the open card is shown again by renderCard.
          load()
        })
        row.append(b)
      }
      detail.append(row, lout)
    }
    detail.append(el('strong', t('colleague.card.comments')))
    const comments = Array.isArray(card.comments) ? card.comments : []
    if (!comments.length) detail.append(el('p', t('colleague.card.no_comments'), 'cb-muted'))
    for (const cm of comments) {
      const p = el('p', null, 'cb-comment')
      const when = typeof cm.created_at === 'number' ? new Date(cm.created_at * 1000).toLocaleString(lang) : ''
      p.append(el('span', `${cm.author || ''} ${when}`.trim(), 'cb-muted'), linkified('span', cm.content || ''))
      detail.append(p)
    }
    const form = el('form', null, 'cb-row')
    const input = el('input', null, 'cb-input')
    input.placeholder = t('colleague.card.comment_placeholder')
    input.setAttribute('aria-label', t('colleague.card.comment_placeholder'))
    input.maxLength = 10000
    input.required = true
    input.style.flex = '1 1 240px'
    const btn = el('button', t('colleague.card.comment_submit'), 'cb-btn')
    btn.type = 'submit'
    form.append(input, btn)
    const out = el('p', null, 'cb-msg err')
    out.hidden = true
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const content = input.value.trim()
      if (!content) return
      btn.disabled = true
      const res = await api('POST', `/api/board/cards/${encodeURIComponent(id)}/comments`, { content })
      btn.disabled = false
      if (sessionLost(res)) return
      if (!res.ok) { out.textContent = t('colleague.err.generic', { code: res.status }); out.hidden = false; return }
      showDetail(id, detail)
    })
    detail.append(form, out)
  }

  // place: the position of a drop (dropPlan); without it (the select) the card keeps its own place.
  // note: shown after a successful move instead of clearing the message line.
  async function move(card, status, sel, place, note) {
    sel.disabled = true
    const body = { status }
    if (place && Number.isFinite(place.sort_order)) {
      body.sort_order = place.sort_order
      if (place.shifts.length) body.shifts = place.shifts
    }
    const r = await api('POST', `/api/board/cards/${encodeURIComponent(card.id)}/move`, body)
    sel.disabled = false
    if (sessionLost(r)) return
    if (r.status === 409) { msg('cb-fatal', t('colleague.err.conflict'), 'err'); load(); return }
    if (!r.ok) { msg('cb-fatal', t('colleague.err.generic', { code: r.status }), 'err'); sel.value = card.status; return }
    // A 200 can still be a soft refusal (ok: false): show the server's answer and keep the card where it was.
    if (r.data && r.data.ok === false) {
      msg('cb-fatal', r.data.note || t('colleague.err.refused', { status: r.data.status || card.status }), 'err')
      sel.value = card.status
      return
    }
    msg('cb-fatal', note || '', note ? 'ok' : undefined)
    load()
  }

  $('cb-login-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    msg('cb-login-msg', '')
    const r = await api('POST', '/api/colleague/login', { username: $('cb-login-user').value, password: $('cb-login-pass').value })
    $('cb-login-pass').value = ''
    if (r.status === 429) { msg('cb-login-msg', t('colleague.login.throttled', { s: (r.data && r.data.retry_after_s) || 30 }), 'err'); return }
    if (r.status === 403) { msg('cb-login-msg', t('colleague.login.unavailable'), 'err'); return }
    if (!r.ok) { msg('cb-login-msg', t('colleague.login.invalid'), 'err'); return }
    const m = await api('GET', '/api/colleague/me')
    if (!m.ok || !m.data) { msg('cb-login-msg', t('colleague.err.generic', { code: m.status }), 'err'); return }
    enter(m.data)
  })

  $('cb-logout').addEventListener('click', async () => {
    await api('POST', '/api/colleague/logout')
    showLogin('')
  })

  $('cb-refresh').addEventListener('click', () => load())
  $('cb-view-columns').addEventListener('click', () => setView('columns'))
  $('cb-view-list').addEventListener('click', () => setView('list'))
  $('cb-sort').addEventListener('change', (e) => setSort(e.target.value))
  $('cb-f-when').addEventListener('change', (e) => setFilter({ when: e.target.value }))
  $('cb-f-project').addEventListener('change', (e) => setFilter({ project: e.target.value }))
  $('cb-f-label').addEventListener('change', (e) => setFilter({ label: e.target.value }))
  $('cb-f-person').addEventListener('change', (e) => setFilter({ person: e.target.value }))

  $('cb-new-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    const body = { title: $('cb-new-title').value.trim(), priority: $('cb-new-priority').value }
    const desc = $('cb-new-desc').value.trim()
    if (desc) body.description = desc
    // Project and due date are optional, unless the owner asks for both (requireProjectAndDue in board-access.json;
    // enter() sets the form's required attributes). The API itself keeps both optional.
    const project = $('cb-new-project').value.trim()
    const due = $('cb-new-due').value
    if (!body.title) return
    if (me && me.require_project_due && (!project || !due)) { msg('cb-new-msg', t('colleague.new.required'), 'err'); return }
    if (project) body.project = project
    if (due) body.due_date = due
    const r = await api('POST', '/api/board/cards', body)
    if (sessionLost(r)) return
    if (!r.ok) { msg('cb-new-msg', (r.data && r.data.error) || t('colleague.err.generic', { code: r.status }), 'err'); return }
    $('cb-new-form').reset()
    $('cb-new-priority').value = 'normal'
    msg('cb-new-msg', t('colleague.new.created'), 'ok')
    load()
  })

  start()
})()
